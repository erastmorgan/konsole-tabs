"use strict";
const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem("konsole." + k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem("konsole." + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

let ws, look = {font: "monospace", size: 15, theme: {}}, home = "", canLive = true;
let windows = null, active = store.get("active", null);   // {svc, sid}
let casting = null, zoom = store.get("zoom", null), nextId = 1, retry = 500, drawn = "";
const waiting = new Map(), panes = new Map();              // "svc/sid" -> Pane
const KEEP_PANES = 8;
const keyOf = (svc, sid) => svc + "/" + sid;

// ---------------------------------------------------------------- connection
const connected = () => ws?.readyState === WebSocket.OPEN && ws.greeted;   // before the greeting the server knows no tabs of this page
const send = m => connected() && (ws.send(JSON.stringify(m)), true);
const b64 = bytes => { let s = ""; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

function call(a, args = {}) {
  return new Promise((ok, no) => {
    const id = nextId++;
    if (!send({t: "do", id, a, args})) return no(new Error("нет связи с компьютером"));
    waiting.set(id, {ok, no});
  });
}
const run = (a, args) => call(a, args).catch(e => toast(e.message));

function connect() {
  ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
  ws.onopen = () => ws.send(JSON.stringify({key: localStorage.getItem("konsole.key") || ""}));
  ws.onmessage = e => { heard = Date.now(); receive(JSON.parse(e.data)); };
  ws.onclose = lost;
  heard = Date.now();
}

function lost() {
  ws.onopen = ws.onmessage = ws.onclose = null;
  ws.close();
  for (const w of waiting.values()) w.no(new Error("связь прервалась"));
  waiting.clear();
  note();
  clearTimeout(again);
  again = setTimeout(connect, retry);
  retry = Math.min(retry * 2, 10000);
}

// A phone that wakes up, or a server that hangs, leaves a connection that looks open. Ask, and connect again without an answer.
let heard = 0, again = 0, version = "";
function probe() {
  if (document.hidden) return;
  if (ws.readyState === WebSocket.CLOSED) { retry = 500; clearTimeout(again); connect(); return; }
  const asked = Date.now(), mine = ws;
  send({t: "ping"});
  setTimeout(() => { if (ws === mine && heard < asked) { retry = 500; lost(); } }, 5000);
}
setInterval(() => { if (ws.readyState !== WebSocket.CLOSED) probe(); }, 15000);
document.addEventListener("visibilitychange", probe);
for (const e of ["online", "pageshow"]) window.addEventListener(e, probe);

function receive(m) {
  if (m.t === "denied") {
    ws.onclose = null;
    location.replace("/login");
  } else if (m.t === "hello") {
    ws.greeted = true;
    retry = 500;
    if (version && version !== m.version) return location.reload();   // the server was updated, this page is the old one
    version = m.version;
    fresh = true;
    for (const p of panes.values()) p.open();
    ({look, home, canLive} = m);
    Object.assign(look.theme, {selectionBackground: "#2f5d8a", selectionForeground: "#ffffff", selectionInactiveBackground: "#2f5d8a"});
    $("host").textContent = m.host;
    document.documentElement.style.setProperty("--term", look.theme.background || "");
    for (const p of panes.values()) { p.term.options.theme = look.theme; p.term.options.fontFamily = family(); }
  } else if (m.t === "state") {
    windows = m.windows;
    render();
  } else if (m.t === "done") {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (w) "error" in m ? w.no(new Error(m.error)) : w.ok(m.ok);
  } else if (m.t === "error") {
    toast(m.text);
  } else {
    for (const p of panes.values()) if (p.ch === m.ch) p.receive(m);
  }
}

// ---------------------------------------------------------------- terminals
const family = () => `"${look.font}", "Hack", Menlo, Consolas, monospace`;

// Konsole gives a tab of the text mode without colours and cursor. The parts of an agent's screen are
// recognised by their look, so this is an approximation. Returns the lines and where the input is.
// The colours are those of Claude Code's dark theme; Codex uses the colours of the terminal.
const CLAUDE = {text: "38;2;255;255;255", grey: "38;2;168;168;168", edge: "38;2;136;136;136", busy: "38;2;215;119;87", done: "38;2;78;186;101",
  auto: "38;2;255;193;7", "accept edits": "38;2;175;135;255", plan: "38;2;72;150;140", bypass: "38;2;255;107;128"};
const PLAIN = {text: "39", grey: "2", edge: "36", busy: "33", done: "32", auto: "33", "accept edits": "35", plan: "36", bypass: "31"};

// What an agent shows in its empty input field. Without colours it differs from typed text by the words only
const HINTS = {claude: /^❯\s(Try "|Press )/,
  codex: /^›\s(Ask Codex to do anything|Ask a follow-up question|Explain this codebase|Summarize recent commits|Implement \{feature\}|Find and fix a bug in @filename|Write tests for @filename|Improve documentation in @filename|Run \/review on my current changes|Use \/skills to list available skills)\s*$/};

function decorate(lines, agent) {
  const out = lines.map(l => l.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")), bg = Array(lines.length).fill(""), last = out.findLastIndex(l => l.trim());
  if (!agent) return {out, bg, row: last};
  const light = parseInt((look.theme.background || "#000000").slice(1, 3), 16) > 128;
  const field = light ? "\x1b[48;5;254m" : "\x1b[48;5;237m", said = light ? "\x1b[48;5;255m" : "\x1b[48;5;236m";
  const c = agent === "claude" && !light ? CLAUDE : PLAIN, on = (sgr, s) => `\x1b[${sgr}m${s}\x1b[22;39m`;
  const paint = (i, sgr) => { out[i] = on(sgr, out[i]); };
  let row = -1, from = -1, to = -1;
  const rule = i => /^─{10}/.test(out[i]);
  if (agent === "claude") {
    for (let i = last; i > Math.max(0, last - 40) && from < 0; i--) if (rule(i)) { if (to < 0) to = i; else from = i; }
    if (from >= 0 && /^[❯>!]/.test(out[from + 1])) for (row = to - 1; row > from + 1 && !out[row].trim(); row--);
    else from = to = -1;
  } else {
    const at = out.findLastIndex(l => l.startsWith("›"));
    if (at >= 0 && last - at < 20) {
      from = at - 1;
      for (to = at + 1; to < last && out[to].trim(); to++);
      row = to - 1;
    }
  }
  // Claude Code also suggests the next message, in any words; it shows "← 2 agents" only while nothing is typed
  const hint = row >= 0 && (HINTS[agent].test(lines[row]) || agent === "claude" && row === from + 1 && lines.slice(to + 1).some(l => /[·)] ← /.test(l)));
  let mine = false;
  for (let i = 0; i <= last; i++) {
    const l = out[i];
    if (from >= 0 && i >= from && i <= to) {
      if (rule(i)) paint(i, c.edge); else { bg[i] = field; if (i === row && hint) out[i] = on(c.text, l.slice(0, 2)) + on(c.grey, l.slice(2)); else paint(i, c.text); }
      continue;
    }
    if (to >= 0 && i > to) {   // "⏵⏵ auto mode on" has the colour of the mode, the rest of the line is grey
      const m = l.match(/^(\s*(?:⏵⏵|⏸)\s+(auto|accept edits|plan|bypass)\b.*?\bon\b)(.*)$/);
      out[i] = m ? on(c[m[2]], m[1]) + on(c.grey, m[3]) : on(c.grey, l);
      continue;
    }
    mine = /^[❯›] \S/.test(l) || mine && /^ {2}\S/.test(l);
    if (mine) { bg[i] = said; paint(i, c.text); }
    else if (/^\s+\d+ \+/.test(l)) paint(i, "32");
    else if (/^\s+\d+ -/.test(l)) paint(i, "31");
    else if (/^\s*(⚠|■|✗|✘|Error\b)/.test(l)) paint(i, "33");
    else if (/^\S .*…/.test(l) && !/^[●•⏺]/.test(l)) out[i] = l.replace(/^(.*?…)(.*)$/, (_, a, b) => on(c.busy, a) + on(c.grey, b));
    else if (/^\s*[⎿※│└✻]/.test(l) && !/│.*│/.test(l) || /^ {2}(Ran|Read|Searched|Called|Edited|Wrote|Listed) .*\d/.test(l)) paint(i, c.grey);
    else if (/^[●•⏺] [\w-]+\(/.test(l)) out[i] = on(c.done, l[0]) + on(c.text, l.slice(1));   // a tool
    else paint(i, c.text);
  }
  return {out, bg, row, hint};
}

const widthOf = c => /\p{M}|[\u200b-\u200f\ufe0f]/u.test(c) ? 0 : /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u.test(c) ? 2 : 1;

// Breaks a line (it may hold colours) into parts not wider than cols; hard = at any character, not between words
function wrap(line, cols, hard) {
  line = line.replace(/\s+((?:\x1b\[[\d;]*m)*)$/, "$1");   // a space past the edge would replace the last letter
  const plain = line.replace(/\x1b\[[\d;]*m/g, "");
  let size = 0;
  for (const c of plain) size += widthOf(c);
  if (/^\s*[─━═╌]{10}/.test(plain)) {   // a rule stays one line
    let left = cols;
    return [line.replace(/\x1b\[[\d;]*m|./gu, c => c[0] === "\x1b" || (left -= widthOf(c)) >= 0 ? c : "")];
  }
  if (size <= cols) return [line];
  if (!hard) line = line.replace(/(\S) {4,}(?=\S)/g, "$1  ");
  const hang = hard ? 0 : Math.min(plain.match(/^\s*(?:(?:[●•⏺❯›⎿*-]|\d+[.)])\s+)?/)[0].length, cols >> 2);
  const out = [];
  let part = "", w = 0, space = -1, after = 0;   // where the last space of the part is, and the width up to it
  for (const c of line.match(/\x1b\[[\d;]*m|./gu) || []) {
    if (c[0] === "\x1b") { part += c; continue; }
    const n = widthOf(c);
    if (w + n > cols) {
      const at = !hard && space > 0 && c !== " " ? space : part.length;
      const rest = part.slice(at + (at < part.length ? 1 : 0));
      out.push(part.slice(0, at));
      part = " ".repeat(hang) + rest;
      w = hang + (at === space ? w - after : 0);
      space = -1;
      if (c === " " && !hard) continue;
    }
    part += c; w += n;
    if (c === " " && w > hang + 1) { space = part.length - 1; after = w; }
  }
  return [...out, part];
}

class Pane {
  constructor(svc, sid) {
    Object.assign(this, {svc, sid, used: Date.now(), lines: null, cols: 80, rows: 24, tab: [80, 24], narrow: 0, past: [], ch: 0});
    this.box = el("div", {className: "pane"});
    const t = this.term = new Terminal({
      allowProposedApi: true, scrollback: 20000, fontFamily: family(), fontSize: look.size,
      theme: look.theme, cursorBlink: false, macOptionIsMeta: true, rightClickSelectsWord: false,
    });
    this.finder = new SearchAddon.SearchAddon();
    t.loadAddon(this.finder);
    t.loadAddon(new Unicode11Addon.Unicode11Addon());
    t.unicode.activeVersion = "11";
    t.loadAddon(new WebLinksAddon.WebLinksAddon((_, url) => window.open(url, "_blank", "noopener")));
    this.silenceQueries();
    t.onData(d => this.input(new TextEncoder().encode(withCtrl(d)), d));
    t.onBinary(d => this.input(Uint8Array.from(d, c => c.charCodeAt(0)), d));
    t.attachCustomKeyEventHandler(e => this.key(e));
    this.box.addEventListener("focusin", () => { if (!same(active, this)) select(this.svc, this.sid, false); });
    this.box.addEventListener("click", e => { if (!e.target.closest(".xterm")) this.term.focus(); });
    this.touch();
    t.attachCustomWheelEventHandler(e => {
      const px = e.deltaMode ? e.deltaY * this.rowHeight() : e.deltaY, before = this.box.scrollTop;
      if (this.live) return true;
      this.box.scrollTop += px;
      if (this.box.scrollTop !== before) { e.preventDefault(); return false; }
      return !this.scrollAgent(e.deltaMode === 1 ? e.deltaY : e.deltaMode === 2 ? e.deltaY * this.rows : e.deltaY / this.rowHeight());
    });
    this.low = true;   // the end of the text is in sight, and stays so
    this.box.addEventListener("scroll", () => { this.low = this.box.scrollTop + this.box.clientHeight >= this.box.scrollHeight - 8; });
    this.resizer = new ResizeObserver(() => this.fit());
    this.resizer.observe(this.box);
    this.open();
  }

  // Konsole itself answers the questions programs ask the terminal; a second answer would be typed into the shell
  silenceQueries() {
    const p = this.term.parser, yes = () => true;
    for (const id of [{final: "c"}, {prefix: ">", final: "c"}, {prefix: "=", final: "c"}, {final: "n"},
      {prefix: "?", final: "n"}, {intermediates: "$", final: "p"}, {prefix: "?", intermediates: "$", final: "p"},
      {final: "t"}, {prefix: ">", final: "q"}, {prefix: "?", final: "u"}]) p.registerCsiHandler(id, yes);
    p.registerDcsHandler({intermediates: "$", final: "q"}, yes);
    p.registerDcsHandler({intermediates: "+", final: "q"}, yes);
    for (const n of [4, 10, 11, 12]) p.registerOscHandler(n, d => d.includes("?"));
  }

  rowHeight() { return (this.term.element?.querySelector(".xterm-screen").clientHeight || 1) / this.term.rows || 16; }

  // Text mode: Konsole gives no earlier output, but Claude Code scrolls its conversation itself when it gets the mouse wheel
  scrollAgent(lines) {
    if (this.live || this.info?.agent !== "claude") return false;
    this.wheel = (this.wheel || 0) + lines;
    const n = Math.max(-15, Math.min(15, Math.trunc(this.wheel)));
    if (!n) return true;
    this.wheel = 0;
    const turn = `\x1b[<${n < 0 ? 64 : 65};${this.cols >> 1};${this.rows >> 1}M`.repeat(Math.abs(n));
    if (this.ch) send({t: "in", ch: this.ch, d: b64(new TextEncoder().encode(turn))});
    return true;
  }

  // A finger moves the text like the wheel does
  touch() {
    let y = null, id = null, rest = 0;
    const find = e => [...e.changedTouches].find(t => t.identifier === id);
    this.box.addEventListener("touchstart", e => { if (e.touches.length === 1) { y = e.touches[0].clientY; id = e.touches[0].identifier; rest = 0; } else y = null; }, {passive: true});
    this.box.addEventListener("touchmove", e => {
      const t = find(e);
      if (y === null || !t) return;
      const d = y - t.clientY, before = this.box.scrollTop;
      if (Math.abs(d) < 4) return;
      y = t.clientY;
      this.box.scrollTop += d;
      if (this.box.scrollTop !== before) return;
      const t2 = this.term, screen = t2.element.querySelector(".xterm-screen"), row = this.rowHeight();
      rest += d;
      const lines = Math.trunc(rest / row);
      if (!lines) return;
      rest -= lines * row;
      if (this.scrollAgent(lines)) return;
      if (t2.buffer.active.type === "normal" && t2.modes.mouseTrackingMode === "none") t2.scrollLines(lines);
      else screen.dispatchEvent(new WheelEvent("wheel", {deltaY: lines, deltaMode: 1, clientX: t.clientX, clientY: t.clientY, bubbles: true, cancelable: true}));
    }, {passive: true});
  }

  get info() { return windows?.find(w => w.svc === this.svc && w.sessions[this.sid])?.sessions[this.sid]; }

  open() {
    if (this.ch) send({t: "close", ch: this.ch});
    this.ch = nextId++;
    this.lines = null;
    this.past = [];
    this.asked = "0 0";
    this.ended = false;
    this.live = !!this.info?.live;
    this.pid = this.info?.pid;
    this.term.reset();
    send({t: "open", ch: this.ch, svc: this.svc, sid: this.sid});
  }

  receive(m) {
    const t = this.term;
    if (m.t === "size") {
      this.cols = m.cols; this.rows = m.rows; this.tab = m.tab;
      if (this.live || !this.narrow) t.resize(m.cols, m.rows);
      this.fit();
    } else if (m.t === "out") {
      t.write(unb64(m.d));
    } else if (m.t === "text") {
      this.paint(m.lines);
    } else if (m.t === "end") {
      this.ended = true;
      this.ch = 0;
      setTimeout(note, 1500);
      // the tab may be alive: this page fell behind, or konsole-live has just started in it
      setTimeout(() => { if (this.ended && this.info && panes.get(keyOf(this.svc, this.sid)) === this) this.open(); }, 1000);
    }
  }

  // Plain text screens: redraw, and move what scrolled away into the history
  paint(lines) {
    const old = this.lines, rows = this.rows;
    this.lines = lines;
    const agent = this.info?.agent, shell = agent || /^(zsh|bash|fish)$/.test(this.info?.program || "");
    const {out: text, bg, row, hint} = decorate(lines.slice(0, rows), agent);
    this.hint = hint;
    if (hint) this.left = 0;
    if (lines[row] !== this.typedLine && !this.moved) this.left = 0;
    if (lines[row] !== this.typedLine) this.moved = false;
    this.typedLine = lines[row];
    let out = `\x1b[?25l\x1b[?7l\x1b[?2004${shell ? "h" : "l"}`;
    const k = old && agent !== "claude" ? shift(old, lines) : 0;   // Claude Code keeps its history itself, see scrollAgent
    if (k) this.past = [...this.past, ...old.slice(0, k)].slice(-300);
    if (this.narrow) return this.paintNarrow({text, bg, row, agent, shell, line: lines[row], out});
    if (k) out += `\x1b[${rows};1H` + "\n".repeat(k);
    for (let i = 0; i < rows; i++) out += `\x1b[${i + 1};1H\x1b[0m${bg[i] || ""}\x1b[2K` + (text[i] || "") + "\x1b[0m";
    if (shell && row >= 0) {   // the cursor stands after the typed text: this text once more, and it is there by itself
      const {body, left, colour} = this.typedText(lines[row], agent, bg[row]);
      out += `\x1b[${row + 1};1H${colour}${body}\x1b[0m` + (left ? `\x1b[${left}D` : "") + "\x1b[?25h";
    }
    this.term.write(out);
  }

  typedText(line, agent, bg) {
    const typed = agent ? line.replace(/\s+$/, "") : line, start = agent ? 2 : 0;
    const body = (this.hint ? line.slice(0, 2) : typed.padEnd(start)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
    const left = Math.min(this.left || 0, Math.max(0, [...body].length - start));
    return {body, left, colour: agent ? (bg || "") + `\x1b[${agent === "claude" && bg.endsWith(";237m") ? CLAUDE.text : "39"}m` : ""};
  }

  // The lines of Konsole are longer than the page is wide: they are broken, and the page scrolls down only
  paintNarrow({text, bg, row, agent, shell, line, out}) {
    const cols = this.narrow, last = text.findLastIndex(l => l.trim()), rows = [], add = (part, start) => rows.push([part, start]);
    for (const l of this.past) for (const part of wrap(l.replace(/[\x00-\x1f\x7f-\x9f]/g, " "), cols)) add(part, "\x1b[0m");
    let first = 0;
    for (let i = 0; i <= last; i++) {
      if (i === row) first = rows.length;
      wrap(text[i], cols, i === row).forEach((part, n) => add(part, n ? "" : "\x1b[0m" + (bg[i] || "")));
    }
    if (agent) {   // the input field stands at the bottom of the page, the free space is above the conversation
      const free = Math.max(0, this.pageRows - rows.length);
      rows.unshift(...Array(free).fill(["", "\x1b[0m"]));
      first += free;
    }
    let end = "";
    if (shell && row >= 0) {
      const {body, left} = this.typedText(line, agent, bg[row]), before = [...body].slice(0, [...body].length - left).join("");
      let y = first, x = 0;
      for (const c of before) { const n = widthOf(c); if (x + n > cols) { y++; x = 0; } x += n; }
      if (x >= cols) { y++; x = 0; }
      if (y >= rows.length) add("", "\x1b[0m");
      end = `\x1b[${y + 1};${x + 1}H\x1b[?25h`;
    }
    const t = this.term, box = this.box, height = Math.max(rows.length, this.pageRows);
    if (t.cols !== cols || t.rows !== height) t.resize(cols, height);
    out += "\x1b[H\x1b[3J";
    rows.forEach(([part, start], i) => { out += `\x1b[${i + 1};1H${start}\x1b[2K${part}`; });
    out += `\x1b[0m\x1b[${rows.length + 1};1H` + (rows.length < height ? "\x1b[J" : "") + end;
    t.write(out, () => { if (this.low) box.scrollTop = box.scrollHeight; });
  }

  input(bytes, raw) {
    if (raw === "\x1b[I" || raw === "\x1b[O") return;
    if (!this.live && this.lines) this.follow(raw);
    const w = casting && windows?.find(w => winKey(w) === casting && w.svc === this.svc && w.sessions[this.sid]);
    const ok = w ? send({t: "cast", svc: w.svc, win: w.id, d: b64(bytes)}) : send({t: "in", ch: this.ch, d: b64(bytes)});
    if (!ok || !this.ch) toast("Нет связи: ввод не отправлен");
  }

  // Text mode: Konsole does not tell where the cursor is, so the arrows are counted here
  follow(raw) {
    if (raw === "\r" || raw === "\x03" || raw === "\x15") { this.left = 0; return; }
    if (this.hint && raw.startsWith("\x1b")) return;   // nothing to move in
    const left = this.left || 0;
    if (/^\x1b[[O]D$/.test(raw)) this.left = left + 1;
    else if (/^\x1b[[O]C$/.test(raw)) this.left = Math.max(0, left - 1);
    else if (/^(\x01|\x1b[[O]H)$/.test(raw)) this.left = 1e4;
    else if (/^(\x05|\x1b[[O]F)$/.test(raw)) this.left = 0;
    else { this.moved = left > 0 && !raw.startsWith("\x1b"); return; }
    this.paint(this.lines);
  }

  key(e) {
    if (e.type !== "keydown") return true;
    const mod = e.ctrlKey && e.shiftKey && !e.altKey, stop = f => { e.preventDefault(); f(); return false; };
    if (mod && e.code === "KeyC") return stop(() => copy(this.term.getSelection()));
    if (mod && e.code === "KeyV") return false;             // the browser pastes
    if (mod && e.code === "KeyF") return stop(openSearch);
    if (e.metaKey && e.code === "KeyF") return stop(openSearch);
    if (e.metaKey) return false;
    if (e.shiftKey && !e.ctrlKey && !e.altKey) {
      if (e.key === "ArrowRight") return stop(() => step(1));
      if (e.key === "ArrowLeft") return stop(() => step(-1));
      if (e.key === "Enter") return stop(() => this.input(new TextEncoder().encode("\x1b\r"), ""));
    }
    if (e.ctrlKey && !e.altKey) {
      if (e.key === "+" || e.key === "=") return stop(() => setZoom(1));
      if (e.key === "-") return stop(() => setZoom(-1));
      if (e.key === "0") return stop(() => setZoom(0));
    }
    return true;
  }

  // The size in characters belongs to Konsole, so the font adapts to the page. Where it would be too small to read,
  // the lines get shorter instead: this page breaks them, and a live tab is asked for a smaller size
  fit() {
    const box = this.box;
    if (!box.isConnected || !box.clientWidth) return;
    const c = (Pane.canvas ||= document.createElement("canvas")).getContext("2d");
    c.font = `100px ${family()}`;
    const m = c.measureText("W"), w = m.width / 100, h = (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent) / 100 || 1.2;
    const phone = innerWidth <= 1000 || innerHeight <= 500, dpr = devicePixelRatio || 1, half = x => Math.floor(x * 2) / 2;
    const room = box.clientWidth - (phone ? 14 : 26), height = box.clientHeight - 10, [tabCols, tabRows] = this.tab;
    const wide = n => room / n / w, line = size => Math.ceil(size * h * dpr);
    const rest = () => { if (this.low) requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; }); };
    const natural = (cols, rows) => half(Math.min(wide(cols), Math.max(height / rows / h, phone ? 9 : 6), 22));
    let size = zoom || (wide(tabCols) < (phone ? 9 : 7.5) ? 12 : natural(tabCols, tabRows));
    const cols = Math.min(tabCols, Math.max(10, Math.floor(room / size / w))), room4 = Math.max(4, Math.floor(height * dpr / line(size)));
    let rows = this.rows;
    if (this.live) {
      const less = cols < tabCols || (zoom || phone) && room4 < tabRows;
      this.ask(less ? cols : 0, less ? Math.min(room4, tabRows) : 0);
      // until it has got the size, or when another page wants a smaller one
      size = less ? Math.max(3, Math.min(size, half(wide(this.cols)))) : this.cols < tabCols ? natural(this.cols, this.rows) : size;
    }
    if (this.term.options.fontSize !== size) this.term.options.fontSize = size;
    const narrow = !this.live && (cols < tabCols || (zoom || phone) && room4 < tabRows) ? cols : 0;
    const real = Math.ceil((this.term._core?._charSizeService?.height || size * h) * dpr);   // of a line, now that the font is set
    const pageRows = Math.max(4, Math.floor(height * dpr / real));
    if (narrow) rows = pageRows;
    // a page higher than the Konsole window: the lines move apart down to the bottom instead of leaving it empty
    const spread = narrow ? 1 : Math.max(1, Math.min(1.7, (Math.floor(height / rows * dpr) + 0.01) / real));
    if (this.term.options.lineHeight !== spread) this.term.options.lineHeight = spread;
    if (narrow !== this.narrow || narrow && pageRows !== this.pageRows) {
      this.narrow = narrow; this.pageRows = pageRows;
      if (!narrow) this.term.resize(this.cols, this.rows);
      if (this.lines) this.paint(this.lines);
    }
    rest();
  }

  // The most characters this page can show of a live tab; 0 = as many as Konsole has
  ask(cols, rows) {
    const want = `${cols} ${rows}`;
    if (!this.live || !this.ch || want === this.asked) return;
    this.asked = want;
    clearTimeout(this.asking);
    this.asking = setTimeout(() => { if (this.ch) send({t: "fit", ch: this.ch, cols, rows}); }, cols ? 150 : 0);
  }

  attach() {
    if (!this.term.element) this.term.open(this.box);
    this.used = Date.now();
    requestAnimationFrame(() => this.fit());
  }

  dispose() {
    if (this.ch) send({t: "close", ch: this.ch});
    this.resizer.disconnect();
    this.term.dispose();
    this.box.remove();
  }
}

document.addEventListener("visibilitychange", () => { for (const p of panes.values()) document.hidden ? p.ask(0, 0) : p.fit(); });

function shift(old, now) {
  for (let k = 1; k < old.length - 2; k++) {
    let hits = 0, i = 0;
    while (i + k < old.length && i < now.length && old[i + k] === now[i]) { if (now[i].trim()) hits++; i++; }
    if (hits >= 3 && old[0] !== now[0]) return k;
  }
  return 0;
}

function pane(svc, sid) {
  const k = keyOf(svc, sid);
  if (!panes.has(k)) panes.set(k, new Pane(svc, sid));
  return panes.get(k);
}
const current = () => active && panes.get(keyOf(active.svc, active.sid));

// ---------------------------------------------------------------- windows and tabs
const refocus = () => { if (!$("dialog").open && $("menu").hidden && !document.body.classList.contains("side")) current()?.term.focus(); };
const plural = (n, one, few, many) => n % 10 === 1 && n % 100 !== 11 ? one : n % 10 > 1 && n % 10 < 5 && (n % 100 < 12 || n % 100 > 14) ? few : many;
const same = (a, b) => !!a && !!b && a.svc === b.svc && a.sid === b.sid;
const at = (w, sid) => ({svc: w.svc, win: w.id, sid, pid: w.sessions[sid]?.pid});
const winKey = w => w.svc + "#" + w.id;
const leaves = n => typeof n === "number" ? [n] : n.items.flatMap(leaves);
const windowOf = a => a && (windows || []).find(w => w.svc === a.svc && w.sessions[a.sid]);
const allTabs = () => (windows || []).flatMap(w => w.tabs.map(tab => ({w, tab, ids: leaves(tab)})));
const find = a => a && allTabs().find(t => t.w.svc === a.svc && t.ids.includes(a.sid));

// Konsole was closed and opened again, perhaps with the computer: all numbers are new, and the windows come one by one.
// For two minutes the tab that was open here is looked for by its name.
let wanted = null, fresh = true;   // fresh: the first list after connecting
function comeBack() {
  if (!wanted && active?.title && (fresh || !windows.length) && !windows.some(w => w.svc === active.svc)) wanted = {...active, until: Date.now() + 120000};
  if (windows.length) fresh = false;
  if (!wanted || !windows.length) return;
  const named = allTabs().flatMap(t => t.ids.map(sid => ({svc: t.w.svc, sid, ...t.w.sessions[sid]}))).filter(s => s.title === wanted.title);
  const s = named.find(s => s.cwd === wanted.cwd) || named[0];
  if (s) active = {svc: s.svc, sid: s.sid};
  if (s || Date.now() > wanted.until) wanted = null;
}

function select(svc, sid, focus = true) {
  active = {svc, sid};
  wanted = null;
  store.set("active", active);
  const t = find(active);
  if (t && $("sync").checked) run("select", at(t.w, sid));
  document.body.classList.remove("side");
  render();
  if (focus) current()?.term.focus();
}

function step(d) {
  const here = windowOf(active), list = allTabs().filter(t => t.w === here), i = list.findIndex(t => t === undefined || (active && t.w.svc === active.svc && t.ids.includes(active.sid)));
  if (list.length) { const t = list[(i + d + list.length) % list.length]; select(t.w.svc, t.ids[0]); }
}

function render() {
  if (!windows) return;
  comeBack();
  let here = find(active);
  if (here) expected = 0;
  else if (Date.now() < expected) return;                // just created, the list with it is on its way
  if (!here && windows.length) {
    const w = windows.find(w => active && w.svc === active.svc) || windows[0];
    active = {svc: w.svc, sid: w.current};
    here = find(active);
  }
  if (casting && !windows.some(w => winKey(w) === casting)) casting = null;
  renderSide(here);
  renderStage(here);
  const s = here && here.w.sessions[active.sid];
  if (s && !wanted && (active.title !== s.title || active.cwd !== s.cwd)) {
    active = {svc: active.svc, sid: active.sid, title: s.title, cwd: s.cwd};
    store.set("active", active);
  }
  $("title").textContent = s ? s.title : "";
  document.title = s ? s.title + " — Konsole" : "Konsole";
  for (const id of ["cast", "split-side", "split-down", "find", "smaller", "fit", "larger", "more"]) $(id).disabled = !s;
  $("cast").classList.toggle("on", !!casting && !!here && casting === winKey(here.w));
  for (const [k, p] of panes) {
    const info = p.info;
    if (!info) { p.dispose(); panes.delete(k); }
    else if (info.pid !== p.pid) p.open();                // the number went to a new tab
    else if (info.live !== p.live) p.open();              // konsole-live was started or left in this tab
  }
  note();
}

// Tabs on the left, right, top or bottom
const PLACES = {left: "слева", right: "справа", top: "сверху", bottom: "снизу"};
let place = "left", shown = "";
const flat = () => place === "top" || place === "bottom";
function setPlace(p) {
  place = PLACES[p] ? p : "left";
  store.set("tabs", place);
  document.body.dataset.tabs = place;
  document.body.classList.remove("side", "noside");
  render();
  refocus();
}
new ResizeObserver(() => { shown = ""; render(); }).observe($("windows"));
$("windows").addEventListener("wheel", e => {            // an ordinary wheel moves a horizontal strip too
  if (flat() && !e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) { $("windows").scrollLeft += e.deltaY; e.preventDefault(); }
}, {passive: false});

let clicked = "", pressed = false;                                       // rebuilding the list under the pointer would lose the click
$("windows").addEventListener("pointerdown", () => pressed = true);
for (const type of ["pointerup", "pointercancel"]) addEventListener(type, () => { if (pressed) setTimeout(() => { pressed = false; render(); }); });

// The list of windows next to "+ Окно"; below it are the tabs of the chosen one
const lastTab = {};   // window -> its tab that was open here
function renderWindows(here) {
  const list = $("window"), names = windows.map((w, i) => [winKey(w), `${i + 1}. ${w.sessions[w === here?.w ? active.sid : w.current]?.title || "Окно"} (${w.tabs.length})`]);
  const sign = JSON.stringify(names);
  list.hidden = !windows.length;
  if (here) lastTab[winKey(here.w)] = active.sid;
  if (sign !== list.dataset.sign) {
    list.dataset.sign = sign;
    list.replaceChildren(...names.map(([value, name]) => new Option(name, value)));
  }
  const now = here ? winKey(here.w) : "";
  if (list.value !== now) list.value = now;
  list.title = list.selectedOptions[0]?.textContent || "";
}
$("window").onchange = e => {
  const w = windows.find(w => winKey(w) === e.target.value);
  if (!w) return;
  const side = document.body.classList.contains("side"), sid = lastTab[winKey(w)];
  select(w.svc, w.sessions[sid] ? sid : w.current);
  document.body.classList.toggle("side", side);           // on a phone the tabs of the window are chosen next
};

function renderSide(here) {
  if (pressed) return;
  renderWindows(here);
  const nav = $("windows"), top = nav.scrollTop, left = nav.scrollLeft;
  const focused = document.activeElement?.dataset?.id;
  nav.replaceChildren(...(here ? [here.w] : []).flatMap(w => [
    el("div", {className: "win"},
      el("span", {textContent: "Вкладки"}),
      el("button", {textContent: "+", title: "Новая вкладка", ariaLabel: "Новая вкладка", onclick: () => newTab(w)}),
      el("button", {textContent: "⋯", title: "Действия с окном", ariaLabel: "Действия с окном", onclick: e => windowMenu(e, w)})),
    ...w.tabs.map(tab => {
      const ids = leaves(tab), on = here && here.tab === tab;
      const s = w.sessions[on ? active.sid : ids[0]];
      const go = el("button", {className: "go", title: `${s.title}\n${s.cwd}`, onclick: e => {
        const again = e.detail === 2 && clicked === winKey(w) + ids[0];
        clicked = winKey(w) + ids[0];
        again ? rename(w, on ? active.sid : ids[0]) : select(w.svc, on ? active.sid : ids[0]);
      }},
        el("span", {className: "dot" + (s.live ? " live" : ""), title: s.live ? "Полный режим" : "Только текст"}),
        el("span", {className: "name", textContent: s.title}),
        el("span", {className: "kind", textContent: [ids.length > 1 ? `${ids.length} ${plural(ids.length, "панель", "панели", "панелей")}` : "", s.agent || (s.busy ? s.program : "")].filter(Boolean).join(" · ")}));
      go.dataset.id = winKey(w) + ids[0];
      const row = el("div", {className: "tab" + (on ? " on" : "")}, go,
        el("button", {className: "x", textContent: "✕", ariaLabel: "Закрыть вкладку", title: "Закрыть вкладку",
          onclick: e => { if (e.detail < 2) closeTab(w, ids); }}));   // the second click of a double one lands on a neighbour
      row.oncontextmenu = e => { e.preventDefault(); tabMenu(e, w, on ? active.sid : ids[0]); };
      return row;
    }),
  ]));
  nav.scrollTop = top;
  nav.scrollLeft = left;
  const sign = here ? winKey(here.w) + here.ids[0] + place : "";
  if (sign !== shown) { shown = sign; nav.querySelector(".tab.on")?.scrollIntoView({block: "nearest", inline: "nearest"}); }
  if (focused) nav.querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus();
}

function renderStage(here) {
  const sign = here ? here.w.svc + JSON.stringify(here.tab) : "none";
  if (sign !== drawn) {
    drawn = sign;
    if (!here) {
      $("stage").replaceChildren(el("div", {className: "empty"}, el("div", {textContent: "На компьютере нет открытых окон Konsole"}),
        el("button", {className: "primary", textContent: "Открыть окно", onclick: newWindow}),
        el("button", {textContent: "Восстановить вкладки…", onclick: restore})));
      return;
    }
    const build = n => {
      if (typeof n === "number") return pane(here.w.svc, n).box;
      return el("div", {className: "group " + n.dir}, ...n.items.map(build));
    };
    $("stage").replaceChildren(build(here.tab));
    for (const id of here.ids) pane(here.w.svc, id).attach();
    current()?.term.focus();
    const hidden = [...panes].filter(([, p]) => !p.box.isConnected).sort((a, b) => a[1].used - b[1].used);
    while (panes.size > KEEP_PANES && hidden.length) { const [k, p] = hidden.shift(); p.dispose(); panes.delete(k); }
  }
  for (const p of panes.values()) {
    p.box.classList.toggle("on", same(active, p));
    if (!p.box.isConnected) p.ask(0, 0);
  }
}

function note() {
  let text = "";
  if (!connected()) text = "Нет связи с компьютером, подключаюсь…";
  else if (current()?.ended) text = "Вкладка закрыта или не отвечает";
  else if (find(active)?.w.hung) text = "Konsole не отвечает: возможно, на компьютере открыт его диалог";
  else if (casting) text = "Ввод уходит во все вкладки окна";
  $("note").textContent = text;
  $("note").hidden = !text;
}

// ---------------------------------------------------------------- actions
let expected = 0;
function go(r) {
  if (!r) return;
  active = {svc: r.svc, sid: r.sid};
  wanted = null;
  store.set("active", active);
  drawn = "";
  expected = Date.now() + 4000;
  setTimeout(render, 4100);
  render();
}
const cwdNow = () => find(active)?.w.sessions[active.sid]?.cwd || home;

async function newWindow() {
  toast("Открываю окно…");
  const r = await run("new_window", {cwd: home});
  if (r) { toast(""); go(r); }
}

async function newTab(w) {
  const v = await ask("Новая вкладка", [
    {name: "cwd", label: "Каталог", value: cwdNow()},
    ...(w.profiles.length > 1 ? [{name: "profile", label: "Профиль", value: w.defaultProfile, options: w.profiles}] : []),
  ], "Открыть");
  if (v) go(await run("new_tab", {svc: w.svc, win: w.id, ...v}));
}

async function split(side) {
  const t = find(active);
  if (t) go(await run("split", {...at(t.w, active.sid), side}));
}

async function rename(w, sid) {
  const where = at(w, sid);
  const v = await ask("Переименовать вкладку", [{name: "title", label: "Название", value: w.sessions[sid].format}], "Сохранить",
    "Можно использовать подстановки Konsole: %d — каталог, %n — программа.");
  if (v) run("rename", {...where, title: v.title});
}

async function closeTab(w, ids) {
  const busy = ids.map(i => w.sessions[i]).filter(s => s.busy);
  if (busy.length && !await ask("Закрыть вкладку?", [], "Закрыть", `Работает: ${busy.map(s => s.agent || s.program).join(", ")}. Процесс будет завершён.`, true)) return;
  for (const sid of ids) await run("close", at(w, sid));
}

async function closeWindow(w) {
  const n = Object.keys(w.sessions).length, busy = Object.values(w.sessions).filter(s => s.busy).length;
  if (await ask("Закрыть окно?", [], "Закрыть окно", `Вкладок: ${n}, из них с работающими программами: ${busy}. Все они будут завершены.`, true))
    run("close_window", {svc: w.svc, win: w.id});
}

const LIVE_NOTE = "Агент во вкладке будет закрыт и сразу продолжит тот же разговор. Недописанное сообщение и фоновые задачи агента пропадут, а параметры запуска вроде --model вернутся к обычным.";

async function goLive(w, sid) {
  const s = w.sessions[sid];
  if (s.agent && !await ask("Включить полный режим?", [], "Включить", LIVE_NOTE + " Займёт несколько секунд.")) return;
  await run("go_live", at(w, sid));
}

async function goLiveAll(w) {
  const list = Object.keys(w.sessions).map(Number).filter(sid => !w.sessions[sid].live);
  if (!await ask("Полный режим для всех вкладок?", [], "Включить", `Вкладок: ${list.length}. ${LIVE_NOTE} Вкладки, где агент работает или ждёт ответа, останутся как есть.`)) return;
  let done = 0;
  for (const sid of list) {
    toast(`Полный режим: ${done} из ${list.length}…`);
    try { await call("go_live", at(w, sid)); done++; } catch { /* busy tabs stay */ }
  }
  toast(`Полный режим включён: ${done} из ${list.length}` + (done < list.length ? ". Остальные сейчас заняты" : ""));
}

async function restore() {
  const list = await run("snapshots");
  if (!list) return;
  if (!list.length) return toast("Снимков пока нет");
  const box = el("div", {className: "snaps"});
  const option = (value, head, sub, checked) => box.append(el("label", {}, el("input", {type: "radio", name: "file", value, checked}),
    el("span", {}, head, el("small", {textContent: sub}))));
  option("", "Последние", "Последний снимок и окна, закрытые вместе с ним", true);
  for (const s of list) {
    const all = s.windows.flat();
    option(s.file, new Date(s.saved).toLocaleString("ru") + (s.thisBoot ? "" : " · до перезагрузки"),
      `Окон: ${s.windows.length}, вкладок: ${all.length}, с агентами: ${s.agents}. ${all.slice(0, 6).join(", ")}${all.length > 6 ? "…" : ""}`);
  }
  const v = await ask("Восстановить вкладки", [box, ...(canLive ? [{name: "live", label: "Открыть в полном режиме (цвет, курсор, история)", value: true, check: true}] : [])],
    "Восстановить", "Сессии, которые уже открыты, пропускаются.");
  if (!v) return;
  toast("Восстанавливаю…");
  const r = await run("restore", v);
  if (r) toast(r);
}

function saveOutput() {
  const b = current().term.buffer.active, lines = [];
  for (let i = 0; i < b.length; i++) {
    const l = b.getLine(i), s = l.translateToString(true);
    if (l.isWrapped && lines.length) lines[lines.length - 1] += s; else lines.push(s);
  }
  const url = URL.createObjectURL(new Blob([lines.join("\n").trimEnd() + "\n"], {type: "text/plain"}));
  el("a", {href: url, download: "konsole.txt"}).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function copy(text) {
  if (!text) return;
  try { await navigator.clipboard.writeText(text); } catch {
    const t = el("textarea", {value: text});            // plain http has no clipboard API
    document.body.append(t); t.select(); document.execCommand("copy"); t.remove();
    current()?.term.focus();
  }
}

// ---------------------------------------------------------------- menus and dialogs
function openMenu(e, items) {
  const m = $("menu");
  m.replaceChildren(...items.map(i => i ? el("button", {role: "menuitem", textContent: i[0], onclick: () => { m.hidden = true; i[1](); refocus(); }}) : el("hr")));
  m.hidden = false;
  const r = e.type === "contextmenu" ? {left: e.clientX, bottom: e.clientY} : e.currentTarget.getBoundingClientRect();
  m.style.left = Math.max(4, Math.min(r.left, innerWidth - m.offsetWidth - 6)) + "px";
  m.style.top = Math.max(4, Math.min(r.bottom + 3, innerHeight - m.offsetHeight - 6)) + "px";
  m.querySelector("button").focus();
  e.stopPropagation();
}

function tabMenu(e, w, sid) {
  const s = w.sessions[sid], here = at(w, sid), t = allTabs().find(t => t.w === w && t.ids.includes(sid));
  openMenu(e, [
    ["Переименовать…", () => rename(w, sid)],
    [flat() ? "Переместить левее" : "Переместить выше", () => run("move", {...here, step: -1})],
    [flat() ? "Переместить правее" : "Переместить ниже", () => run("move", {...here, step: 1})],
    null,
    ["Разделить: слева и справа", () => { select(w.svc, sid); split(true); }],
    ["Разделить: сверху и снизу", () => { select(w.svc, sid); split(false); }],
    null,
    [(s.activity ? "✓ " : "") + "Следить за активностью", () => run("monitor", {...here, what: "activity", on: !s.activity})],
    [(s.silence ? "✓ " : "") + "Следить за тишиной", () => run("monitor", {...here, what: "silence", on: !s.silence})],
    ...(w.profiles.length > 1 ? w.profiles.map(p => [(p === s.profile ? "✓ " : "") + `Профиль: ${p}`, () => run("profile", {...here, profile: p})]) : []),
    [(casting === winKey(w) ? "✓ " : "") + "Вводить во все вкладки окна", () => { select(w.svc, sid); toggleCast(); }],
    null,
    ...(s.live || !canLive ? [] : [["Включить полный режим…", () => goLive(w, sid)]]),
    ["Сохранить вывод в файл", () => { select(w.svc, sid); setTimeout(saveOutput, 600); }],
    ...(t.ids.length > 1 ? [["Закрыть панель", () => closeTab(w, [sid])]] : []),
    ["Закрыть вкладку", () => closeTab(w, t.ids)],
  ]);
}

function windowMenu(e, w) {
  const plain = Object.values(w.sessions).some(s => !s.live) && canLive;
  openMenu(e, [["Новая вкладка…", () => newTab(w)], ...(plain ? [["Полный режим для всех вкладок…", () => goLiveAll(w)]] : []), ["Закрыть окно", () => closeWindow(w)]]);
}

function ask(title, fields, action, text = "", danger = false) {
  const d = $("dialog"), f = $("dialog-form");
  if (d.open) d.close("");
  f.replaceChildren(el("h2", {textContent: title}), ...(text ? [el("p", {textContent: text})] : []), ...fields.map(x => {
    if (x instanceof Node) return x;
    if (x.check) return el("label", {className: "check"}, el("input", {type: "checkbox", name: x.name, checked: x.value}), x.label);
    const i = x.options ? el("select", {name: x.name}, ...x.options.map(o => new Option(o, o, false, o === x.value))) : el("input", {name: x.name, value: x.value, autocomplete: "off"});
    return el("label", {}, x.label, i);
  }), el("div", {className: "buttons"}, el("button", {type: "button", textContent: "Отмена", onclick: () => d.close("")}),
    el("button", {value: "ok", textContent: action, className: danger ? "danger" : "primary"})));
  d.returnValue = "";
  d.showModal();
  const first = f.querySelector("input:not([type=radio]):not([type=checkbox])");
  first ? first.select() : f.querySelector("[value=ok]").focus();
  return new Promise(done => d.addEventListener("close", () => {
    const v = d.returnValue === "ok" ? Object.fromEntries(new FormData(f)) : null;
    if (v) for (const c of f.querySelectorAll("input[type=checkbox]")) v[c.name] = c.checked;
    current()?.term.focus();
    done(v);
  }, {once: true}));
}

let toastTimer;
function toast(text) {
  clearTimeout(toastTimer);
  $("toast").textContent = text;
  $("toast").hidden = !text;
  toastTimer = setTimeout(() => $("toast").hidden = true, 6000);
}

function setZoom(d) {
  zoom = d ? Math.max(6, Math.min(40, (current()?.term.options.fontSize || look.size) + d)) : null;
  store.set("zoom", zoom);
  for (const p of panes.values()) p.fit();
  refocus();
}

function openSearch() { $("search").hidden = false; $("query").select(); }
function search(back) {
  const q = $("query").value, p = current();
  if (!q || !p) return;
  if (!p.finder[back ? "findPrevious" : "findNext"](q)) toast("Не найдено");
}

// ---------------------------------------------------------------- on-screen keys
let ctrl = false;
function withCtrl(d) {
  if (!ctrl || d.length !== 1) return d;
  setCtrl(false);
  const c = d.toUpperCase().charCodeAt(0);
  return c >= 64 && c < 96 ? String.fromCharCode(c & 31) : d;
}
const setCtrl = on => { ctrl = on; $("keys").firstChild.classList.toggle("on", on); };
const arrow = c => () => (current()?.term.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") + c;
const KEYS = [["Esc", "\x1b"], ["Tab", "\t"], ["⇧Tab", "\x1b[Z"], ["↑", arrow("A")], ["↓", arrow("B")], ["←", arrow("D")], ["→", arrow("C")],
  ["^C", "\x03"], ["^D", "\x04"], ["Enter", "\r"], ["⇧Enter", "\x1b\r"], ["PgUp", "\x1b[5~"], ["PgDn", "\x1b[6~"]];
$("keys").append(el("button", {textContent: "Ctrl", onclick: () => { setCtrl(!ctrl); current()?.term.focus(); }}),
  ...KEYS.map(([name, seq]) => el("button", {textContent: name, onclick: () => {
    const p = current();
    if (p) { p.input(new TextEncoder().encode(typeof seq === "string" ? seq : seq()), ""); p.term.focus(); }
  }})));
$("keys").addEventListener("pointerdown", e => e.preventDefault());   // keep the phone keyboard open

// ---------------------------------------------------------------- wiring
$("toggle").onclick = () => document.body.classList.toggle(innerWidth > 800 || flat() ? "noside" : "side");
$("bar").addEventListener("click", e => { if (e.target.closest("#toggle")) refocus(); });
$("view").onclick = e => openMenu(e, [
  ...Object.entries(PLACES).map(([p, name]) => [(p === place ? "✓ " : "") + `Вкладки ${name}`, () => setPlace(p)]),
  null,
  ["Найти…", openSearch],
  [(zoom ? "" : "✓ ") + "Шрифт по размеру страницы", () => setZoom(0)],
  [($("sync").checked ? "✓ " : "") + "Переключать вкладку и на компьютере", () => $("sync").click()],
  ["Восстановить вкладки…", restore],
]);
$("stage").addEventListener("pointerdown", () => document.body.classList.remove("side"));
$("new-window").onclick = newWindow;
$("restore").onclick = restore;
$("sync").checked = store.get("sync", true);
$("sync").onchange = () => { store.set("sync", $("sync").checked); refocus(); };
$("split-side").onclick = () => split(true);
$("split-down").onclick = () => split(false);
$("find").onclick = openSearch;
$("smaller").onclick = () => setZoom(-1);
$("larger").onclick = () => setZoom(1);
$("fit").onclick = () => setZoom(0);
$("more").onclick = e => { const t = find(active); if (t) tabMenu(e, t.w, active.sid); };
async function toggleCast() {
  const t = find(active);
  if (casting) casting = null;
  else if (t && await ask("Отправлять ввод во все вкладки?", [], "Включить", `Каждое нажатие попадёт во все вкладки этого окна (${Object.keys(t.w.sessions).length}), включая вкладки с агентами.`, true)) casting = winKey(t.w);
  render();
  refocus();
}
$("cast").onclick = toggleCast;
$("search").onsubmit = e => { e.preventDefault(); search(false); };
$("prev").onclick = () => search(true);
$("search-close").onclick = () => { $("search").hidden = true; current()?.finder.clearDecorations(); current()?.term.focus(); };
$("query").onkeydown = e => { if (e.key === "Escape") $("search-close").click(); };
document.addEventListener("pointerdown", e => { if (!$("menu").contains(e.target)) $("menu").hidden = true; });
setPlace(store.get("tabs", "left"));
document.addEventListener("keydown", e => {
  const items = [...$("menu").querySelectorAll("button")], i = items.indexOf(document.activeElement);
  if ($("menu").hidden) {
    if (e.key === "Escape" && document.body.classList.contains("side")) { document.body.classList.remove("side"); refocus(); }
  } else if (e.key === "Escape" || e.key === "Tab") {
    $("menu").hidden = true;
    refocus();
  } else {
    const to = {ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: -1}[e.key];
    if (to === undefined) return;
    items.at(to % items.length).focus();
  }
  if (["Escape", "Tab", "ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) && i >= 0) e.preventDefault();
});
connect();
