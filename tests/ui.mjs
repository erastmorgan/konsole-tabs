// Browser test of the page, started by `tests/run.sh ui`. Headless Chrome over CDP, real mouse and keyboard events.
import {spawn, execFileSync} from "node:child_process";
import fs from "node:fs";

const [url, shots, part] = process.argv.slice(2);   // the parts run at the same time, each in its own session
const profile = process.env.HOME + "/chrome";
const chrome = spawn(process.env.CHROME || "google-chrome-stable", ["--headless=new", "--no-first-run", "--disable-gpu",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1440,900", "about:blank"], {stdio: "ignore"});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (...a) => execFileSync("qdbus6", a).toString().trim();
let failed = 0, n = 0;
const problems = [], calls = new Map();
const check = (name, ok, more = "") => { console.log(ok ? "ok  " : "FAIL", name, ok ? "" : more); if (!ok) failed++; };

let target;
for (let i = 0; i < 100 && !target; i++) {
  await sleep(150);
  try {
    const port = fs.readFileSync(profile + "/DevToolsActivePort", "utf8").split("\n")[0];
    target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === "page");
  } catch { /* starting */ }
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id) calls.get(m.id)(m);
  else if (m.method === "Runtime.exceptionThrown") problems.push(m.params.exceptionDetails.exception?.description);
  else if (m.method === "Log.entryAdded" && m.params.entry.level === "error") problems.push(m.params.entry.text);
};
const cdp = (method, params = {}) => new Promise(r => { calls.set(++n, m => r(m.result ?? m)); ws.send(JSON.stringify({id: n, method, params})); });
const js = async e => {
  const r = await cdp("Runtime.evaluate", {expression: `(() => { const v = (${e}); return v instanceof Promise ? null : v; })()`, returnByValue: true});
  if (r.exceptionDetails) throw new Error(e + ": " + r.exceptionDetails.exception.description);
  return r.result.value;
};
const until = async (what, e, ms = 12000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(120)) if (await js(e).catch(() => false)) return;
  await shot("timeout");
  throw new Error("timed out: " + what);
};
const shot = async name => fs.writeFileSync(`${shots}/${name}.png`, Buffer.from((await cdp("Page.captureScreenshot")).data, "base64"));
const mouse = (type, x, y, more = {}) => cdp("Input.dispatchMouseEvent", {type, x, y, ...more});
const click = async (sel, button = "left") => {
  // like a person: the element must be on the screen and not covered
  const p = await js(`(() => { const e = typeof ${sel} === "string" ? document.querySelector(${sel}) : ${sel}; const r = e.getBoundingClientRect(),
    x = r.x + r.width / 2, y = r.y + r.height / 2, top = document.elementFromPoint(x, y); return {x, y, hit: !!top && (e.contains(top) || top.contains(e))}; })()`);
  if (!p.hit) { await shot("covered"); throw new Error("covered or off screen: " + sel); }
  await mouse("mouseMoved", p.x, p.y);
  await mouse("mousePressed", p.x, p.y, {button, clickCount: 1});
  await sleep(60);
  await mouse("mouseReleased", p.x, p.y, {button, clickCount: 1});
  await sleep(120);
};
const byText = (scope, text) => `[...document.querySelectorAll(${JSON.stringify(scope)})].find(e => e.textContent.includes(${JSON.stringify(text)}))`;
const press = async (key, code, vk, text, modifiers = 0) => {
  await cdp("Input.dispatchKeyEvent", {type: text ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode: vk, text, modifiers});
  await cdp("Input.dispatchKeyEvent", {type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers});
};
const type = async s => { for (const c of s) c === "\r" ? await press("Enter", "Enter", 13, "\r") : await cdp("Input.dispatchKeyEvent", {type: "char", text: c}); };
const clearField = async () => { await press("a", "KeyA", 65, undefined, 2); };
const size = (width, height = 900) => cdp("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor: 1, mobile: width < 700});
const SCREEN = `(() => { const b = current().term.buffer.active; let s = ""; for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + "\\n"; return s; })()`;
const has = t => `${SCREEN}.includes(${JSON.stringify(t)})`;

try {
  for (const d of ["Runtime", "Log", "Page"]) await cdp(d + ".enable");
  await size(1440);
  await cdp("Page.navigate", {url});
  await until("sign-in by link", `location.pathname === "/" && !!document.querySelector(".empty button")`);
  check("the token is gone from the address", !(await js("location.href")).includes("#"));
  await shot("empty");
  await click(`".empty button"`);
  await until("window opened", `find(active)?.w.sessions[active.sid].live && ${SCREEN}.trim().length > 1`);
  await sleep(400);
  await type("printf '\\e[1;31mкрасный\\e[0m 漢字 \\e[44mфон\\e[0m\\n'\r");
  await until("typed", has("красный 漢字 фон"));
  const svc = await js("active.svc");
  check("same text in Konsole", q(svc, "/Sessions/1", "getAllDisplayedText").includes("красный"));

  // only Konsole answers terminal queries
  await type("clear; printf '\\e[c'\r");
  await sleep(1500);
  const answers = (await js(SCREEN)).match(/\d[\d;]*c/g) || [];
  check("one answer to a terminal query", answers.length >= 1 && new Set(answers).size === 1 && !/(^|;)1;2c$/.test(answers[0]), JSON.stringify(answers));
  await press("u", "KeyU", 85, "\x15", 2);

  // scrolling with the wheel
  await type("clear; seq 1 300\r");
  await until("output", has("\n300\n"));
  const y0 = await js("current().term.buffer.active.viewportY");
  for (let i = 0; i < 5; i++) await mouse("mouseWheel", 800, 400, {deltaX: 0, deltaY: -300});
  await sleep(400);
  check("the wheel scrolls back", await js("current().term.buffer.active.viewportY") < y0);
  await type("\r");

  await click(`"#split-side"`);
  await until("split", `document.querySelectorAll("#stage .pane").length === 2 && active.sid === 2`);
  await until("split is live", `find(active).w.sessions[2].live`);
  await sleep(700);
  await type("echo pane$((1+1))\r");
  await until("typing goes to the new pane", has("pane2"));
  await shot("split");

  // new tab, long name
  await click(`".win button"`);
  await until("dialog", `document.getElementById("dialog").open`);
  await clearField(); await type("/no/such/dir"); await press("Enter", "Enter", 13, "\r");
  await until("a wrong directory is refused", `!document.getElementById("toast").hidden && document.getElementById("toast").textContent.length > 5`);
  await click(`".win button"`);
  await clearField(); await type("/usr/share");
  await click(`"#dialog-form [value=ok]"`);
  await until("second tab", `document.querySelectorAll(".tab").length === 2 && find(active)?.w.sessions[active.sid].cwd === "/usr/share"`);
  await click(`"#more"`);
  await shot("menu");
  await click(byText("#menu button", "Переименовать"));
  await clearField(); await type("Очень длинное название вкладки без сокращений ОченьДлинноеСловоБезПробеловВНазвании");
  await click(`"#dialog-form [value=ok]"`);
  await until("renamed", `document.getElementById("title").textContent.startsWith("Очень длинное")`);

  if (part === "tabs") {
  // a tab opened on the desktop: text mirror
  const sid = q(svc, "/Windows/1", "newSession", "", "/usr");
  await until("tab from the desktop", `!!document.querySelector('[data-id="${svc}#1${sid}"]')`);
  await click(`'[data-id="${svc}#1${sid}"]'`);
  await until("text mirror", `active.sid === ${sid} && ${SCREEN}.trim().length > 1`);
  check("selecting switches the desktop too", (await sleep(500), q(svc, "/Windows/1", "currentSession")) === sid);
  await type("seq 1 60; echo done$((1+1))\r");
  await until("typing into a text tab", has("done2"));
  await shot("text");
  // a busy tab asks before closing
  await type("sleep 77\r");
  await until("busy", `find(active).w.sessions[${sid}].busy`);
  await sleep(200);
  await click(`".tab.on .x"`);
  await until("question", `document.getElementById("dialog").open`);
  check("the question names the program", await js(`document.getElementById("dialog").textContent.includes("sleep")`));
  await shot("close");
  await click(byText("#dialog button", "Отмена"));
  await sleep(300);
  check("cancel keeps the tab", await js(`!!find({svc: ${JSON.stringify(svc)}, sid: ${sid}})`));
  await click(`".tab.on .x"`);
  await click(`"#dialog-form [value=ok]"`);
  await until("closed", `!find({svc: ${JSON.stringify(svc)}, sid: ${sid}})`);

  // an agent in the text mode: its input field, colours and a cursor; then the full mode
  const ag = q(svc, "/Windows/1", "newSession", "", "/usr");
  await until("tab for the agent", `!!document.querySelector('[data-id="${svc}#1${ag}"]')`);
  await click(`'[data-id="${svc}#1${ag}"]'`);
  await until("its prompt", `active.sid === ${ag} && ${SCREEN}.trim().length > 1`);
  await type("claude --resume 00000000-0000-4000-8000-000000000001\r");
  await until("the agent is recognised", `find(active).w.sessions[${ag}].agent === "claude" && ${has("auto mode")}`);
  await type("abcd");
  await until("typed", has("abcd"));
  await sleep(300);
  const up = await js("current().term.rows") - 12;   // the agent's 12 lines stand at the bottom
  const cell = (row, col) => js(`(() => { const c = current().term.buffer.active.getLine(${row} + ${up}).getCell(${col}); return {fg: c.isFgDefault() ? "" : c.getFgColor(), bg: c.isBgDefault() ? "" : c.getBgColor(), bold: !!c.isBold(), dim: !!c.isDim()}; })()`);
  const cur = () => js(`(() => { const t = current().term, b = t.buffer.active; return [b.cursorY - ${up}, b.cursorX, !t._core.coreService.isCursorHidden].join(); })()`);
  check("the cursor is after the typed text", await cur() === "9,6,true", await cur());
  await press("ArrowLeft", "ArrowLeft", 37);
  await sleep(300);
  check("the cursor follows the arrows", await cur() === "9,5,true", await cur());
  const [mode, hint, agents, edge, inside, far, note2, plus, minus, plainText] = [await cell(11, 5), await cell(11, 20), await cell(11, 44), await cell(8, 0), await cell(9, 3), await cell(9, 60), await cell(4, 5), await cell(5, 8), await cell(6, 8), await cell(2, 4)];
  check("the input field stands out", edge.fg === 0x888888 && inside.bg !== "" && far.bg === inside.bg && plainText.bg === "", JSON.stringify([edge, inside, far, plainText]));
  check("colours of the agent's text", note2.fg === 0xa8a8a8 && plainText.fg === 0xffffff && plus.fg === 2 && minus.fg === 1, JSON.stringify([note2, plus, minus]));
  check("the mode has its own colour, the rest of that line is grey", mode.fg === 0xffc107 && hint.fg === 0xa8a8a8 && agents.fg === 0xa8a8a8, JSON.stringify([mode, hint, agents]));
  await shot("agent-text");
  const [ex, ey] = await js(`(() => { const r = current().box.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  for (let i = 0; i < 3; i++) await mouse("mouseWheel", ex, ey, {deltaX: 0, deltaY: -100});
  await until("the wheel reaches the agent", `/прокрутка [1-9]/.test(${SCREEN})`);
  check("typed text stays while scrolling", await js(has("abcd")));
  const field = `(() => { const p = current(), b = p.term.buffer.active, l = b.getLine(b.baseY + b.cursorY); return {text: l.translateToString(true), x: b.cursorX, dim: !!l.getCell(3)?.isDim() || l.getCell(3)?.getFgColor() === 0xa8a8a8}; })()`;
  for (let i = 0; i < 4; i++) { await press("ArrowRight", "ArrowRight", 39); await press("Backspace", "Backspace", 8, "\b"); }
  await until("the agent suggests a message", has("Продолжай работу"));
  await sleep(300);
  const idea = await js(field);
  await press("ArrowLeft", "ArrowLeft", 37);
  await type("abcd"); await until("typed over it", `${has("abcd")} && !${has("Продолжай")}`);
  await sleep(300);
  const over = await js(field);
  check("a suggested message is not typed text", idea.x === 2 && idea.dim && over.x === 6 && !over.dim, JSON.stringify([idea, over]));
  await press("ArrowLeft", "ArrowLeft", 37); await sleep(200);
  const empty = [];
  for (const [w, h] of [[1440, 900], [1280, 1000], [1920, 1080], [390, 740]]) {
    await size(w, h); await sleep(400);
    const r = await js(`(() => { const p = current().box, s = p.querySelector(".xterm-screen"); return {free: p.getBoundingClientRect().bottom - s.getBoundingClientRect().bottom, row: s.clientHeight / current().term.rows, over: p.scrollHeight - p.clientHeight}; })()`);
    if (r.over > 1 || r.free > r.row + 12) empty.push([w, h, r]);
    if (h === 1000) await shot("high");
  }
  // phones: lines are broken to the width, nothing scrolls sideways
  const aside = `[...document.querySelectorAll("body, body *")].filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1 && !["hidden", "visible", "clip"].includes(getComputedStyle(e).overflowX)).map(e => (e.id || e.className) + " " + e.scrollWidth + ">" + e.clientWidth)
    .concat([...document.querySelectorAll(".xterm-screen, #keys button")].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.right > innerWidth + 1; }).map(e => "cut " + (e.className || e.textContent)))
    .concat(document.documentElement.scrollWidth > innerWidth ? ["page"] : [])`;
  const phones = [[320, 568], [360, 740], [375, 667], [390, 844], [412, 915], [430, 932], [600, 960], [768, 1024], [820, 1180], [667, 375], [844, 390], [915, 412]];
  const wrong = [];
  for (const [w, h] of phones) {
    await size(w, h); await sleep(350);
    const r = await js(`(() => { const p = current(), b = p.term.buffer.active, l = b.getLine(b.baseY + b.cursorY).translateToString(true); return {aside: ${aside}, font: p.term.options.fontSize, input: l, x: b.cursorX, low: p.box.scrollHeight - p.box.clientHeight - p.box.scrollTop, free: p.box.getBoundingClientRect().bottom - p.box.querySelector(".xterm-screen").getBoundingClientRect().bottom, last: b.getLine(b.length - 1).translateToString(true), stage: p.box.clientHeight}; })()`);
    if (r.aside.length || r.font < 9 || !/^❯\sabcd/.test(r.input) || r.x !== 5 || r.low > 2 || (!/mode|shell|hooks/.test(r.last) || r.free > 26) || r.stage < 120) wrong.push([w, h, r]);
    if ([320, 390, 844].includes(w)) await shot("phone-text-" + w);
  }
  check("text tab: every phone size fits", !wrong.length, JSON.stringify(wrong));
  check("the hint of an empty field is not typed text", await js(`(() => {
    const at = (line, agent) => { const p = Object.create(Pane.prototype); p.hint = decorate(agent === "codex" ? ["•", "", line, "", "  модель"] : ["●", "─".repeat(20), line, "─".repeat(20), "  auto mode on"], agent).hint; return [...p.typedText(line, agent, "").body].length; };
    const look = line => { const d = decorate(["• ответ", "", "", line, "", "  модель · каталог"], "codex"); return d.row === 3 && /\\x1b\\[2mAsk Codex to do anything/.test(d.out[3]); };
    return at("› Ask Codex to do anything   ", "codex") === 2 && at("› Ask Codex to do anything else", "codex") === 31 && at("› мой текст", "codex") === 11 && at("❯ Try \\"fix\\"", "claude") === 2
      && look("› Ask Codex to do anything") && !look("› Ask Codex to do anything else");
  })()`));
  check("long lines are broken", await js(`(() => {
    const show = (...a) => wrap(...a).map(x => x.replace(/\\x1b\\[[\\d;]*m/g, "")), text = "● " + "слово ".repeat(30).trim(), parts = show(text, 40);
    return parts.length > 4 && parts.every(p => p.length <= 40) && parts.slice(1).every(p => p.startsWith("  слово")) && parts.join(" ").replace(/\\s+/g, " ") === text
      && show("─".repeat(190), 40).join("") === "─".repeat(40) && show("\\x1b[31m" + "y".repeat(40) + " ".repeat(200) + "\\x1b[0m", 40).join("|") === "y".repeat(40)
      && show("x".repeat(95), 40).map(p => p.length).join() === "40,40,15"
      && show("漢".repeat(30), 41, true).map(p => p.length).join() === "20,10" && show("\\x1b[31m" + "ab ".repeat(20) + "\\x1b[0m", 10).every(p => p.length <= 10);
  })()`));
  await size(1440);
  check("the terminal reaches the bottom of the page", !empty.length, JSON.stringify(empty));
  // the size of the Konsole window does not matter to the page
  const look = () => js(`(() => { const p = current(); return [p.term.options.fontSize, p.term.cols, p.term.rows, Math.round(p.box.querySelector(".xterm-screen").getBoundingClientRect().bottom)].join(); })()`);
  const window = (id, cols, rows) => execFileSync("stty", ["-F", `/proc/${q(svc, "/Sessions/" + id, "processId")}/fd/0`, "cols", cols, "rows", rows]);
  const [oldCols, oldRows, was] = [await js("current().cols"), await js("current().rows"), await look()];
  for (const [cols, rows] of [[60, 20], [250, 70], [oldCols, oldRows]]) {
    window(ag, cols, rows);
    await until("Konsole has another size", `current().cols === ${cols} && current().rows === ${rows}`);
    await sleep(500);
    check(`text tab: Konsole ${cols}x${rows} changes nothing`, await look() === was, `${was} -> ${await look()}`);
  }
  check("broken paragraphs are put together", await js(`(() => {
    const text = "● " + "слово два ".repeat(20).trim(), narrow = wrap(text, 60), two = ["● раз", "  два", "", "  12 + код", "─".repeat(60)], all = unbreak([...narrow, ...two], 60, 100);
    return narrow.length > 3 && all[0] === text && all.length === 6 && all.slice(1, 5).join() === two.slice(0, 4).join() && all[5] === "─".repeat(100);
  })()`));
  await click(`"#more"`); await click(byText("#menu button", "Включить полный режим"));
  await until("question", `document.getElementById("dialog").open`);
  await shot("go-live");
  await click(`"#dialog-form [value=ok]"`);
  await until("the full mode is on", `find(active).w.sessions[${ag}].live && find(active).w.sessions[${ag}].agent === "claude" && ${has("auto mode")}`);
  // a live tab takes the size of the phone while the phone shows it
  const cramped = [], taken = `current().asked === current().cols + " " + current().rows`;
  for (const [w, h] of phones) {
    await size(w, h); await sleep(400);
    await until("the size is taken at " + w, taken);
    await sleep(200);
    const r = await js(`(() => { const p = current(), s = p.box.querySelector(".xterm-screen").getBoundingClientRect(), b = p.box.getBoundingClientRect(); return {aside: ${aside}, font: p.term.options.fontSize, cols: p.cols, rows: p.rows, over: p.box.scrollHeight - p.box.clientHeight, asked: p.asked, line: s.height / p.rows, h: p.box.clientHeight, termrows: p.term.rows}; })()`);
    if (r.aside.length || r.font < 9 || r.over > 1) cramped.push([w, h, r]);
    if ([320, 390, 844].includes(w)) await shot("phone-live-" + w);
  }
  check("live tab: every phone size fits", !cramped.length, JSON.stringify(cramped));
  await size(360, 740);
  await until("a smaller size on a phone", `current().cols < 60 && ${taken}`);
  await size(1440);
  await until("the size of the page again", `current().cols > 100 && ${taken}`);
  const wasLive = await look();
  for (const [cols, rows] of [[60, 20], [250, 70], [oldCols, oldRows]]) {
    window(ag, cols, rows); await sleep(1300);
    check(`live tab: Konsole ${cols}x${rows} changes nothing`, await look() === wasLive, `${wasLive} -> ${await look()}`);
  }
  await click(`"#more"`);
  check("the menu does not offer it again", !(await js(`document.getElementById("menu").textContent.includes("полный режим")`)));
  await press("Escape", "Escape", 27);
  await shot("agent-live");
  await click(`".tab.on .x"`);
  await until("question", `document.getElementById("dialog").open`);
  await click(`"#dialog-form [value=ok]"`);
  await until("agent closed", `!find({svc: ${JSON.stringify(svc)}, sid: ${ag}})`);

  }
  if (part === "page") {
  // open and close ten times
  for (let i = 0; i < 10; i++) {
    const count = await js("allTabs().length");
    await click(`".win button"`);
    await click(`"#dialog-form [value=ok]"`);
    await until("opened " + i, `allTabs().length === ${count + 1} && find(active)?.ids.includes(active.sid)`);
    await click(`".tab.on .x"`);
    await sleep(100);
    if (await js(`document.getElementById("dialog").open`)) await click(`"#dialog-form [value=ok]"`);   // the shell was still starting
    await until("closed " + i, `allTabs().length === ${count}`);
  }
  check("open and close ten times", true);

  // search
  await js(`select(${JSON.stringify(svc)}, 1)`);
  await sleep(600);
  await click(`"#find"`);
  await type("300"); await press("Enter", "Enter", 13, "\r");
  check("search finds", (await js("current().term.getSelection()")) === "300");
  await click(`"#search-close"`);

  // snapshots
  execFileSync("./konsole-tabs", ["save"]);
  await click(`"#restore"`);
  await until("snapshots", `document.getElementById("dialog").open && document.querySelectorAll(".snaps label").length > 1`);
  await shot("restore");

  // every width: nothing sticks out, with and without the dialog
  const over = `[...document.querySelectorAll("#bar button, #side header *, #title, dialog[open], #side, #dialog button")].filter(e => { const r = e.getBoundingClientRect();
    return r.width && (r.right > innerWidth + 1 || r.left < -1 || r.bottom > innerHeight + 1); }).map(e => e.id || e.textContent)`;
  const widths = [360, 375, 390, 768, 1024, 1280, 1366, 1440, 1470, 1600, 1920, 2560];
  const bad = [];
  for (const w of widths) {
    await size(w, w < 700 ? 740 : 900);
    await sleep(250);
    const out = [...await js(over), ...(await js("document.documentElement.scrollWidth > innerWidth") ? ["page scroll"] : [])];
    if (out.length) bad.push(w + " dialog: " + out);
    if (w === 360) await shot("restore-360");
  }
  await size(1440);
  await click(byText("#dialog button", "Отмена"));
  await js(`select(${JSON.stringify(svc)}, find(active).w.tabs.at(-1).items[0])`);
  for (const w of widths) {
    await size(w, w < 700 ? 740 : 900);
    await sleep(350);
    const out = [...await js(over), ...(await js("document.documentElement.scrollWidth > innerWidth") ? ["page scroll"] : [])];
    if (out.length) bad.push(w + ": " + out);
    await shot("w" + w);
  }
  check("nothing sticks out at any width", !bad.length, JSON.stringify(bad));
  await size(390, 740);
  await click(`"#toggle"`);
  await shot("list-390");
  await click(`".tab .go"`);
  check("choosing a tab closes the list", !(await js(`document.body.classList.contains("side")`)));
  await size(1440);

  // tabs on each side
  for (const [side, name] of [["right", "справа"], ["top", "сверху"], ["bottom", "снизу"], ["left", "слева"]]) {
    await click(`"#view"`);
    await click(byText("#menu button", "Вкладки " + name));
    for (const w of [1440, 768, 360]) {
      await size(w, w < 700 ? 740 : 900);
      await sleep(350);
      const flat = side === "top" || side === "bottom", phone = w <= 800;
      if (phone && !flat) await click(`"#toggle"`);
      const r = await js(`(() => { const a = document.getElementById("side").getBoundingClientRect(), m = document.querySelector("main").getBoundingClientRect();
        return {left: a.left <= 0 && (${phone} || a.right <= m.left + 1), right: a.right >= innerWidth - 1 && (${phone} || a.left >= m.right - 1),
          top: a.top <= 0 && a.bottom <= m.top + 1, bottom: a.bottom >= innerHeight - 1 && a.top >= m.bottom - 1, h: a.height, stage: document.getElementById("stage").clientHeight}; })()`);
      check(`tabs ${side} at ${w}`, r[side] && (!flat || r.h < (phone ? 145 : 70)) && r.stage > 300, JSON.stringify(r));
      const out = [...await js(over), ...(await js("document.documentElement.scrollWidth > innerWidth") ? ["page scroll"] : [])];
      check(`nothing sticks out, tabs ${side} at ${w}`, !out.length, JSON.stringify(out));
      await shot(`tabs-${side}-${w}`);
      await click(`".tab.on .go"`);
      await js(`select(${JSON.stringify(svc)}, 1)`);
    }
    await size(1440);
    await cdp("Page.reload");
    await until("reload", `typeof active === "object" && document.querySelectorAll(".tab").length > 1`);
    check(`tabs ${side} after a reload`, await js("document.body.dataset.tabs") === side);
  }

  // the keyboard goes back to the terminal after an action
  const focused = `document.activeElement === current().term.textarea`;
  for (const sel of ["#larger", "#smaller", "#fit"]) { await click(JSON.stringify(sel)); check("focus after " + sel, await js(focused)); }
  await click(`"#view"`);
  await press("ArrowDown", "ArrowDown", 40); await press("Enter", "Enter", 13, "\r");
  await sleep(200);
  check("the menu works from the keyboard", await js(`document.body.dataset.tabs === "right"`) && await js(focused));
  await click(`"#view"`); await click(byText("#menu button", "Вкладки слева"));
  check("focus after moving the tabs", await js(focused));

  // a new name is shown at once, also when the tab is silent
  await click(`"#more"`); await click(byText("#menu button", "Переименовать"));
  await clearField(); await type("Тихая"); await press("Enter", "Enter", 13, "\r");
  await until("rename of a silent tab", `document.getElementById("title").textContent === "Тихая"`, 4000);

  // several windows: a list next to the button that opens a new one, below it the tabs of the chosen window
  const first = await js("active.sid"), shownTabs = `document.querySelectorAll(".tab").length`, before = await js(shownTabs);
  await click(`"#new-window"`);
  await until("second window", `windows.length === 2 && document.getElementById("window").options.length === 2 && ${shownTabs} === 1`);
  check("the new window is chosen in the list", await js(`document.getElementById("window").selectedIndex === windows.findIndex(w => w === windowOf(active)) && !windowOf(active).sessions[${first}] || windowOf(active).svc !== ${JSON.stringify(svc)}`));
  await shot("windows");
  const choose = n => js(`(() => { const l = document.getElementById("window"); l.selectedIndex = ${n}; l.dispatchEvent(new Event("change")); })()`);
  const old = await js(`windows.findIndex(w => w.svc === ${JSON.stringify(svc)} && w.sessions[${first}])`);
  await choose(old);
  await until("back in the first window", `active.svc === ${JSON.stringify(svc)} && active.sid === ${first} && ${shownTabs} === ${before}`);
  check("focus after choosing a window", await js(focused));
  await size(390, 740); await sleep(300);
  await click(`"#toggle"`);
  await choose(1 - old);
  await sleep(300);
  check("on a phone the list of tabs stays open", await js(`document.body.classList.contains("side") && ${shownTabs} === 1`));
  await shot("windows-390");
  await size(1440);
  await click(`".win button:last-child"`); await click(byText("#menu button", "Закрыть окно"));
  await until("question", `document.getElementById("dialog").open`);
  await click(`"#dialog-form [value=ok]"`);
  await until("one window again", `windows.length === 1 && ${shownTabs} === ${before}`);
  await js(`select(${JSON.stringify(svc)}, ${first})`);

  // a double click on the cross closes one tab only
  for (let i = 0; i < 2; i++) { await click(`".win button"`); await click(`"#dialog-form [value=ok]"`); await sleep(1500); }
  const many = await js("allTabs().length");
  const x = await js(`(() => { const r = document.querySelector(".tab.on .x").getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; })()`);
  for (const clickCount of [1, 2]) { await mouse("mousePressed", x.x, x.y, {button: "left", clickCount}); await mouse("mouseReleased", x.x, x.y, {button: "left", clickCount}); await sleep(90); }
  await sleep(2000);
  check("double click on the cross", await js("allTabs().length") === many - 1 && !(await js(`document.getElementById("dialog").open`)));

  // a finger scrolls the output
  await js(`select(${JSON.stringify(svc)}, 1)`);
  await size(390, 740);
  await cdp("Emulation.setTouchEmulationEnabled", {enabled: true});
  await sleep(500);
  await type("clear; seq 1 200\r"); await sleep(1200);
  check("the end of the output is shown", await js(`(() => { const b = current().term.buffer.active; return b.baseY > 50 && b.viewportY === b.baseY; })()`));
  const top = await js("current().term.buffer.active.viewportY");
  await cdp("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x: 100, y: 200}]});
  for (let y = 215; y <= 420; y += 15) { await cdp("Input.dispatchTouchEvent", {type: "touchMove", touchPoints: [{x: 100, y}]}); await sleep(16); }
  await cdp("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
  await sleep(400);
  check("a finger scrolls the output", await js("current().term.buffer.active.viewportY") < top, JSON.stringify([top, await js("current().term.buffer.active.viewportY"), await js("[active, current().box.scrollTop]")]));
  check("the font is readable on a phone", await js("current().term.options.fontSize") >= 9);
  await shot("phone");
  await cdp("Emulation.setTouchEmulationEnabled", {enabled: false});
  await size(1440);

  // reload keeps the tab, a second page works at the same time
  await js(`select(${JSON.stringify(svc)}, 1)`);
  await cdp("Page.reload");
  await until("reload", `typeof active === "object" && active?.sid === 1 && ${has("200")}`);

  // the server is killed: the page says so, connects again and keeps the tab
  const serverPid = () => fs.readFileSync(process.env.HOME + "/server.pid", "utf8").trim();
  await until("note is hidden", `document.getElementById("note").hidden`);
  const killed = serverPid();
  process.kill(killed, "SIGKILL");
  await until("no connection is shown", `document.getElementById("note").textContent.includes("Нет связи")`, 5000);
  await until("connected again", `document.getElementById("note").hidden && active.sid === 1 && ${has("200")}`, 20000);
  check("the server was started anew", serverPid() !== killed);
  await js("current().term.focus()");
  await type("echo back$((40+2))\r");
  await until("typing after the restart", has("back42"));

  // the server hangs: the page notices without a closed connection, and at once when it is looked at again
  process.kill(serverPid(), "SIGSTOP");
  await js(`(document.dispatchEvent(new Event("visibilitychange")), 1)`);
  await until("a hang is noticed", `document.getElementById("note").textContent.includes("Нет связи")`, 8000);
  process.kill(serverPid(), "SIGCONT");
  await until("back after the hang", `document.getElementById("note").hidden && active.sid === 1`, 20000);

  // Konsole ends and is opened again with other numbers: the tab is found by its name
  await js(`run("rename", {...at(find(active).w, active.sid), title: "Приметная"})`);
  await until("name", `active.title === "Приметная"`);
  for (const s of q().split("\n").map(s => s.trim()).filter(s => /^org\.kde\.konsole-\d+$/.test(s))) process.kill(s.split("-")[1], "SIGKILL");
  await until("no windows", `windows.length === 0 && !!document.querySelector(".empty")`);
  const born = [];
  for (let i = 0; i < 2; i++) { spawn("konsole", ["--workdir", "/usr"], {stdio: "ignore"}); await sleep(2500); born.push(await js("windows.length")); }
  const last = await js("windows.at(-1).svc");
  for (const i of [0, 1]) q(last, "/Sessions/1", "setTabTitleFormat", i, "Приметная");
  await until("the tab with that name", `active.svc === ${JSON.stringify(last)} && active.title === "Приметная"`);
  }
  const real = problems.filter(p => !/ERR_CONNECTION|WebSocket/.test(p));
  check("no errors in the console", !real.length, JSON.stringify(real));
} catch (e) {
  check("run", false, e.message);
}
console.log("screenshots:", shots);
ws.close();
chrome.kill();
process.exit(failed ? 1 : 0);
