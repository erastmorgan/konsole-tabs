"""Run through tests/run.sh, never directly: it closes every Konsole window it finds."""
import base64
import fcntl
import http.client
import importlib.machinery
import importlib.util
import json
import os
import pty
import signal
import socket
import struct
import subprocess
import sys
import termios
import time
import unittest
import warnings

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
assert "konsole-tabs-test" in os.environ["HOME"], "use tests/run.sh"
SID = "11111111-2222-3333-4444-55555555555%d"


def load(name):
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_"), os.path.join(REPO, name))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


kt = load("konsole-tabs")


def until(what, f, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        got = f()
        if got:
            return got
        time.sleep(0.1)
    raise AssertionError(f"timed out: {what}")


def close_all():
    for svc in kt.konsole_services():
        pid = kt.service_pid(svc)
        if pid > 1:               # 0 = has just exited, and kill(0) would hit this process
            os.kill(pid, signal.SIGKILL)
    until("windows closed", lambda: not kt.konsole_services())


def text(svc, sid):
    return kt.q(svc, f"/Sessions/{sid}", "getAllDisplayedText", "true") or ""


def make_claude():
    if not os.path.exists(kt.HOME + "/bin/claude"):
        subprocess.run(["cc", "-o", kt.HOME + "/bin/claude", f"{REPO}/tests/claude.c"], check=True)


class Browser:
    """The WebSocket side of the page."""

    def __init__(self, port, key):
        self.s = socket.create_connection(("127.0.0.1", port))
        self.s.settimeout(0.2)
        self.s.sendall((f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\n"
                        f"Upgrade: websocket\r\nConnection: Upgrade\r\n"
                        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n").encode())
        self.buf, self.state, self.out, self.done, self.sizes, self.texts, self.n = b"", None, {}, {}, {}, {}, 0
        until("handshake", lambda: self.fill() or b"\r\n\r\n" in self.buf)
        head, self.buf = self.buf.split(b"\r\n\r\n", 1)
        assert b"101" in head.split(b"\r\n")[0], head
        self.denied = self.closed = False
        self.send({"key": key})

    def fill(self):
        try:
            got = self.s.recv(1 << 20)
            self.closed = not got
            self.buf += got
        except TimeoutError:
            pass
        except OSError:
            self.closed = True

    def pump(self):
        self.fill()
        while len(self.buf) >= 2:
            n, at = self.buf[1], 2
            if len(self.buf) < {126: 4, 127: 10}.get(n, 2):
                return
            if n == 126:
                n, at = struct.unpack(">H", self.buf[2:4])[0], 4
            elif n == 127:
                n, at = struct.unpack(">Q", self.buf[2:10])[0], 10
            if len(self.buf) < at + n:
                return
            op, data, self.buf = self.buf[0] & 15, self.buf[at:at + n], self.buf[at + n:]
            if op != 1:
                continue
            m = json.loads(data)
            if m["t"] == "state":
                self.state = m
            elif m["t"] == "denied":
                self.denied = True
            elif m["t"] == "end":
                self.ended = m["ch"]
            elif m["t"] == "out":
                self.out[m["ch"]] = self.out.get(m["ch"], b"") + base64.b64decode(m["d"])
            elif m["t"] == "text":
                self.texts[m["ch"]] = "\n".join(m["lines"])
            elif m["t"] == "size":
                self.sizes[m["ch"]] = (m["cols"], m["rows"])
            elif m["t"] == "done":
                self.done[m["id"]] = m

    def send(self, m):
        d = json.dumps(m).encode()
        self.s.sendall(b"\x81" + (bytes([0x80 | len(d)]) if len(d) < 126 else b"\xfe" + struct.pack(">H", len(d)))
                       + b"\0\0\0\0" + d)

    def wait(self, what, f, timeout=15):
        return until(what, lambda: self.pump() or f(), timeout)

    def do(self, a, **args):
        self.n += 1
        self.send({"t": "do", "id": self.n, "a": a, "args": args})
        return self.wait(a, lambda: self.done.get(self.n), 40)

    def ok(self, a, **args):
        r = self.do(a, **args)
        assert "error" not in r, r
        return r["ok"]

    def open(self, ch, svc, sid):
        self.send({"t": "open", "ch": ch, "svc": svc, "sid": sid})

    def type(self, ch, s):
        self.send({"t": "in", "ch": ch, "d": base64.b64encode(s.encode()).decode()})

    def session(self, svc, sid):
        return next((w["sessions"][str(sid)] for w in self.state["windows"]
                     if w["svc"] == svc and str(sid) in w["sessions"]), None)

    def tab(self, svc, sid):
        return {"svc": svc, "sid": sid, "pid": self.session(svc, sid)["pid"]}


class Web(unittest.TestCase):
    PORT = 17000 + os.getpid() % 2000

    @classmethod
    def setUpClass(cls):
        cls.proc = subprocess.Popen([sys.executable, "-B", f"{REPO}/konsole-web", "--port", str(cls.PORT)])
        until("server", lambda: cls.http("GET", "/login")[0] == 200)
        cls.token = subprocess.check_output([f"{REPO}/konsole-web", "url"], text=True).strip().split("#")[1]
        cls.origin = {"Origin": f"http://127.0.0.1:{cls.PORT}"}
        code, head, key = cls.http("POST", "/login", f"token={cls.token}", cls.origin)
        assert code == 200 and "Set-Cookie" not in head, code
        cls.key = key.decode()
        cls.b = Browser(cls.PORT, cls.key)

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait()
        cls.b.s.close()
        close_all()

    @classmethod
    def http(cls, method, path, body=None, headers=None):
        c = http.client.HTTPConnection("127.0.0.1", cls.PORT, timeout=5)
        try:
            c.request(method, path, body, headers or {})
            r = c.getresponse()
            return r.status, r.headers, r.read()
        except OSError:
            return 0, {}, b""
        finally:
            c.close()

    def window(self):
        r = self.b.ok("new_window", cwd="/usr")
        self.b.wait("full mirror", lambda: (self.b.session(r["svc"], r["sid"]) or {}).get("live"))
        return r

    def test_access(self):
        self.assertEqual(self.http("GET", "/")[0], 200)
        self.assertEqual(self.http("GET", "/", headers={"Host": "evil.example"})[0], 403)
        self.assertEqual(self.http("POST", "/login", "token=wrong", self.origin)[0], 403)
        self.assertEqual(self.http("POST", "/login", f"token={self.token}", {"Origin": "http://evil.example"})[0], 403)
        self.assertEqual(self.http("GET", "/../konsole-web")[0], 404)
        ws = {"Sec-WebSocket-Key": "AAAA", "Upgrade": "websocket"}
        self.assertEqual(self.http("GET", "/ws", headers=ws)[0], 403)
        self.assertEqual(self.http("GET", "/ws", headers={**ws, "Origin": "http://evil.example"})[0], 403)
        for key in ("", "wrong", self.token):
            stranger = Browser(self.PORT, key)
            stranger.wait("denied", lambda: stranger.denied and stranger.closed)
            self.assertIsNone(stranger.state)
        self.assertEqual(os.stat(kt.HOME + "/.config/konsole-tabs/web-token").st_mode & 0o777, 0o600)

    def test_live_tab(self):
        r, b = self.window(), self.b
        b.open(1, r["svc"], r["sid"])
        busy = lambda: kt.q(r["svc"], f"/Sessions/{r['sid']}", "foregroundProcessId") != \
            kt.q(r["svc"], f"/Sessions/{r['sid']}", "processId")
        self.assertFalse(busy())
        b.type(1, "printf '\\033[31mкрасный\\033[0m\\n'; pwd\r")
        b.wait("colour", lambda: "\x1b[31mкрасный".encode() in b.out.get(1, b"") and b"/usr" in b.out[1])
        self.assertIn("красный", text(r["svc"], r["sid"]))   # the same in the real window
        # typed on the desktop -> seen in the browser; a late client gets the recent output
        kt.q(r["svc"], f"/Sessions/{r['sid']}", "sendText", "echo desk$((40+2))\n")
        b.wait("desktop input", lambda: b"desk42" in b.out[1])
        b.open(2, r["svc"], r["sid"])
        b.wait("history", lambda: b"desk42" in b.out.get(2, b""))
        self.assertGreater(b.sizes[2][0], 20)
        # directory and a running program are visible through the relay
        b.type(1, "cd /etc; sleep 50\r")
        b.wait("program", lambda: (lambda s: s["cwd"] == "/etc" and s["program"] == "sleep" and s["busy"])(b.session(r["svc"], r["sid"])))
        until("Konsole knows that a program runs and will ask before closing", busy)
        b.type(1, "\x03")
        until("idle again", lambda: not busy())
        b.wait("ctrl+c", lambda: not b.session(r["svc"], r["sid"])["busy"])
        # a large burst is not lost or reordered
        b.type(1, "seq 1 200000 | tail -c 1200000 | md5sum; seq 1 200000; echo fin$((1+1))\r")
        b.wait("burst", lambda: b"fin2" in b.out[1], 40)
        nums = [int(x) for x in b.out[1].replace(b"\r", b"").split(b"\n") if x.isdigit()]
        self.assertEqual(nums, list(range(1, 200001)))

    def test_text_tab_and_control(self):
        r, b = self.window(), self.b
        svc, win = r["svc"], r["win"]
        plain = int(kt.q(svc, f"/Windows/{win}", "newSession", "", "/usr"))
        b.wait("tab", lambda: b.session(svc, plain))
        self.assertFalse(b.session(svc, plain)["live"])
        b.open(5, svc, plain)
        b.wait("prompt", lambda: b.texts.get(5, "").strip())
        b.type(5, "echo текст$((1+1))\r")
        b.wait("text mirror", lambda: "текст2" in b.texts.get(5, ""))
        self.assertGreater(b.sizes[5][1], 5)

        b.ok("rename", **b.tab(svc, plain), title="Моя вкладка")
        b.wait("title", lambda: b.session(svc, plain)["title"] == "Моя вкладка")
        tab = b.ok("new_tab", svc=svc, win=win, cwd="/etc")["sid"]
        order = lambda: [t["items"][0] for w in b.state["windows"] if w["svc"] == svc for t in w["tabs"]]
        b.wait("three tabs", lambda: order() == [r["sid"], plain, tab])
        b.ok("select", win=win, **b.tab(svc, plain))
        b.ok("move", win=win, **b.tab(svc, tab), step=-1)
        b.wait("moved", lambda: order() == [r["sid"], tab, plain])
        self.assertEqual(kt.q(svc, f"/Windows/{win}", "currentSession"), str(plain))

        new = b.ok("split", win=win, **b.tab(svc, tab), side=True)["sid"]
        b.wait("split", lambda: any(sorted(t["items"]) == sorted([tab, new]) for w in b.state["windows"]
                                    if w["svc"] == svc for t in w["tabs"]))
        b.wait("live split", lambda: b.session(svc, new)["live"] and b.session(svc, new)["cwd"] == "/etc")
        b.send({"t": "cast", "svc": svc, "win": win, "d": base64.b64encode(b"echo all$((3+4))\r").decode()})
        for sid in (r["sid"], plain, tab, new):
            until(f"cast {sid}", lambda: "all7" in text(svc, sid))
        for sid in (new, plain):
            b.ok("close", **b.tab(svc, sid))
            b.wait(f"closed {sid}", lambda: not b.session(svc, sid))
        # numbers of closed sessions are used again, views and sessions no longer go in pairs
        again = b.ok("new_tab", svc=svc, win=win, cwd="/etc")["sid"]
        b.wait("listed", lambda: b.session(svc, again))
        half = b.ok("split", win=win, **b.tab(svc, again), side=False)["sid"]
        b.wait("split after closing", lambda: any(t["dir"] == "column" and sorted(t["items"]) == sorted([again, half])
                                                  for w in b.state["windows"] if w["svc"] == svc for t in w["tabs"]))
        self.assertIn("error", b.do("close", svc=svc, sid=again, pid=1))
        b.ok("close_window", svc=svc, win=win)
        b.wait("window closed", lambda: all(w["svc"] != svc for w in b.state["windows"]))
        until("process ended", lambda: svc not in kt.konsole_services())
        self.assertIn("error", b.do("new_tab", svc=svc, win=win))
        self.assertIn("error", b.do("new_window", cwd="/no/such"))


    def test_open_tab_goes_live(self):
        r, b = self.window(), self.b
        svc, w = r["svc"], f"/Windows/{r['win']}"
        make_claude()
        os.makedirs(kt.HOME + "/.claude/projects/p", exist_ok=True)
        known, unknown = SID % 8, SID % 9
        open(kt.HOME + f"/.claude/projects/p/{known}.jsonl", "w").close()

        def tab(command=None, program=None):
            sid = int(kt.q(svc, w, "newSession", "", "/usr"))
            if command:
                kt.runs_shell(int(kt.q(svc, f"/Sessions/{sid}", "processId")))
                kt.q(svc, f"/Sessions/{sid}", "runCommand", command)
            b.wait("tab", lambda: (b.session(svc, sid) or {}).get("program") == (program or "zsh"))
            return sid
        plain = tab()
        b.ok("go_live", **b.tab(svc, plain))
        b.wait("shell is live", lambda: b.session(svc, plain)["live"] and b.session(svc, plain)["cwd"] == "/usr")

        sleeper = tab("sleep 60", "sleep")
        self.assertIn("sleep", b.do("go_live", **b.tab(svc, sleeper))["error"])

        nameless = tab(f"claude --resume {unknown}", "claude")   # no such conversation on the disk
        until("screen", lambda: "auto mode" in text(svc, nameless))
        self.assertIn("error", b.do("go_live", **b.tab(svc, nameless)))
        self.assertEqual(b.session(svc, nameless)["program"], "claude")

        agent = tab(f"cd /etc && claude --resume {known}", "claude")
        kt.q(svc, f"/Sessions/{agent}", "setTabTitleFormat", 0, "Имя")
        until("screen", lambda: "auto mode" in text(svc, agent))
        pid = next(int(p) for p in os.listdir("/proc") if p.isdigit() and kt.cmdline(p)[-1:] == [known] and kt.is_claude(kt.cmdline(p)))
        kt.q(svc, f"/Sessions/{agent}", "sendText", "~")
        until("works", lambda: "esc to interrupt" in text(svc, agent))
        self.assertIn("работает", b.do("go_live", **b.tab(svc, agent))["error"])
        self.assertEqual(kt.cmdline(pid)[-1], known)
        kt.q(svc, f"/Sessions/{agent}", "sendText", "~")
        until("free", lambda: "esc to interrupt" not in text(svc, agent))
        b.ok("go_live", **b.tab(svc, agent))
        b.wait("agent is live", lambda: (lambda s: s["live"] and s["agent"] == "claude" and s["cwd"] == "/etc")(b.session(svc, agent)))
        self.assertFalse(kt.cmdline(pid))
        self.assertEqual(b.session(svc, agent)["title"], "Имя")
        self.assertEqual(1, sum(kt.cmdline(p)[-2:] == ["--resume", known] and kt.is_claude(kt.cmdline(p)) for p in os.listdir("/proc") if p.isdigit()))
        b.ok("go_live", **b.tab(svc, agent))   # again: nothing happens
        b.ok("close_window", svc=svc, win=r["win"])

    def test_new_tabs_of_konsole_are_live(self):
        b, rc, home = self.b, kt.HOME + "/.zshrc", kt.HOME
        with open(rc) as f:
            old = f.read()
        with open(f"{REPO}/shell/live-tabs.sh") as f:
            block = f.read()
        os.makedirs(home + "/.local/bin", exist_ok=True)
        os.symlink(f"{REPO}/konsole-live", home + "/.local/bin/konsole-live")
        os.makedirs(os.path.dirname(kt.LIVE_TABS), exist_ok=True)

        def restore():
            with open(rc, "w") as f:
                f.write(old)
            os.remove(kt.LIVE_TABS)
            os.remove(home + "/.local/bin/konsole-live")
        self.addCleanup(restore)
        with open(rc, "w") as f:
            f.write(block + old)
        open(kt.LIVE_TABS, "w").close()
        r = self.window()   # from the page: not started twice
        svc, w = r["svc"], f"/Windows/{r['win']}"
        sid = int(kt.q(svc, w, "newSession", "", "/etc"))   # as Konsole itself does it
        b.wait("live by itself", lambda: (lambda s: s and s["live"] and s["cwd"] == "/etc" and not s["busy"])(b.session(svc, sid)))
        self.assertNotIn("konsole-live", text(svc, sid))
        self.assertNotIn("konsole-live", text(svc, r["sid"]))
        b.open(31, svc, sid)
        b.type(31, "zsh -ic 'echo in$((1+1))ner'; echo done$((1+1))\r")   # a shell inside is an ordinary one
        b.wait("inner shell", lambda: b"in2ner" in b.out.get(31, b"") and b"done2" in b.out[31])
        # an agent is resumed in such a tab
        make_claude()
        os.makedirs(home + "/.claude/projects/p", exist_ok=True)
        open(home + f"/.claude/projects/p/{SID % 7}.jsonl", "w").close()
        n, _, _ = kt.restore_window({"tabs": [{"kind": "claude", "session_id": SID % 7, "cwd": "/usr", "title_local": "Агент"}]}, set(), False, True)
        self.assertEqual(n, 1)
        got = lambda: [s for x in b.state["windows"] for s in x["sessions"].values() if s["title"] == "Агент"]
        b.wait("agent in a live tab", lambda: any(s["live"] and s["agent"] == "claude" and s["cwd"] == "/usr" for s in got()))

    def test_phone_size(self):
        """A live tab has the size of the smallest page that shows it, whatever Konsole does, and that of Konsole again after that."""
        b, r = self.b, self.window()
        b.open(41, r["svc"], r["sid"])
        b.wait("shell", lambda: b.out.get(41))
        tab = int(kt.q(r["svc"], f"/Sessions/{r['sid']}", "processId"))
        shell = kt.tab_pids(tab, 0, kt.children_map())[0]

        def size():
            fd = os.open(f"/proc/{shell}/fd/0", os.O_RDONLY | os.O_NOCTTY)
            try:
                return tuple(os.get_terminal_size(fd))
            finally:
                os.close(fd)
        full = size()
        outer = os.open(f"/proc/{tab}/fd/0", os.O_RDWR | os.O_NOCTTY)
        self.addCleanup(os.close, outer)
        window = lambda cols, rows: termios.tcsetwinsize(outer, (rows, cols))   # as Konsole does when its window changes
        b.send({"t": "fit", "ch": 41, "cols": 30, "rows": 10})
        b.wait("small", lambda: size() == (30, 10))
        window(70, 20)
        time.sleep(1.5)
        self.assertEqual(size(), (30, 10))
        b.send({"t": "fit", "ch": 41, "cols": 200, "rows": 60})
        b.wait("larger than Konsole", lambda: size() == (200, 60))
        b.open(42, r["svc"], r["sid"])
        b.send({"t": "fit", "ch": 42, "cols": 50, "rows": 30})
        b.wait("the smallest page", lambda: size() == (50, 30))
        b.send({"t": "close", "ch": 42})
        b.wait("one page left", lambda: size() == (200, 60))
        kt.q(r["svc"], f"/Sessions/{r['sid']}", "sendText", "#")   # typed in Konsole itself
        b.wait("used in Konsole", lambda: size() == (70, 20))
        b.type(41, "#")
        b.wait("used on the page", lambda: size() == (200, 60))
        window(*full)
        b.send({"t": "close", "ch": 41})   # the phone is gone
        b.wait("as Konsole", lambda: size() == full)

    def test_broken_relay_leaves_a_shell(self):
        pid, fd = pty.fork()
        if pid == 0:
            env = {**os.environ, "XDG_RUNTIME_DIR": "/proc/no/such", "SHELL": "/bin/bash"}
            os.execve(f"{REPO}/konsole-live", ["konsole-live", "--", "bash", "--norc", "-c", "echo still$((1+1))"], env)
        self.addCleanup(os.close, fd)
        got = b""
        try:
            while part := os.read(fd, 4096):
                got += part
        except OSError:
            pass
        os.waitpid(pid, 0)
        self.assertIn(b"still2", got)

    def test_agent_that_asks_is_left_alone(self):
        web, line = load("konsole-web"), "─" * 30
        free = ["● ответ", "", line, "❯\xa0", line, "  ⏵⏵ auto mode on"]
        self.assertTrue(web.waits_for_input("claude", free))
        self.assertFalse(web.waits_for_input("claude", ["✻ Думаю… (12s · ↓ 1k tokens)", *free]))
        self.assertFalse(web.waits_for_input("claude", [line, " Можно выполнить команду?", " ❯ 1. Да", "   2. Нет"]))
        self.assertTrue(web.waits_for_input("codex", ["• ответ", "", "› Напиши", "", "  модель · каталог"]))
        self.assertFalse(web.waits_for_input("codex", ["Можно?", "› 1. Да", "  2. Нет"]))
        self.assertFalse(web.waits_for_input("codex", ["• Working (3s • esc to interrupt)", "", "› Напиши"]))

    def test_changes_made_in_konsole_are_seen_soon(self):
        r, b = self.window(), self.b
        svc, w = r["svc"], f"/Windows/{r['win']}"
        two = int(kt.q(svc, w, "newSession", "", "/usr"))
        b.wait("tab", lambda: b.session(svc, two))
        start = time.time()
        kt.q(svc, f"/Sessions/{two}", "setTabTitleFormat", 0, "Своё имя")
        b.wait("renamed", lambda: b.session(svc, two)["title"] == "Своё имя", 4)
        kt.q(svc, w, "setCurrentSession", two)
        kt.q(svc, w, "moveSessionLeft")
        b.wait("moved", lambda: [t["items"] for x in b.state["windows"] if x["svc"] == svc for t in x["tabs"]] == [[two], [r["sid"]]], 4)
        os.kill(b.session(svc, two)["pid"], signal.SIGHUP)
        b.wait("ended by itself", lambda: not b.session(svc, two), 6)
        b.ok("close_window", svc=svc, win=r["win"])

    def test_splits_at_once_and_bad_requests(self):
        r, b = self.window(), self.b
        pages = [Browser(self.PORT, self.key) for _ in range(3)]
        tab = {**b.tab(r["svc"], r["sid"]), "win": r["win"]}
        for p in pages:
            p.send({"t": "do", "id": 1, "a": "split", "args": tab})
        new = [p.wait("split", lambda: p.done.get(1), 30)["ok"]["sid"] for p in pages]
        self.assertEqual(len(set(new)), 3)
        b.wait("all live", lambda: all((b.session(r["svc"], s) or {}).get("live") for s in new))
        for args in ("text", [1], {**tab, "sid": 2 ** 40}, {**tab, "sid": float("inf")}):
            pages[0].done.clear()
            pages[0].send({"t": "do", "id": 7, "a": "select", "args": args})
            self.assertIn("error", pages[0].wait(f"answer to {args}", lambda: pages[0].done.get(7)))
        fds = lambda: len(os.listdir(f"/proc/{self.proc.pid}/fd"))
        pages[0].open(1, r["svc"], r["sid"])
        pages[0].wait("open", lambda: 1 in pages[0].out)
        before = fds()
        for _ in range(20):
            pages[0].open(1, r["svc"], r["sid"])
        until("replaced channels are closed", lambda: pages[0].pump() or fds() <= before + 3)
        for p in pages:
            p.s.close()
        b.ok("close_window", svc=r["svc"], win=r["win"])

    def test_closing_a_tab_that_is_just_starting(self):
        r, b = self.window(), self.b
        for pause in (0, 0.05, 0.1, 0.2, 0.4):
            sid = b.ok("new_tab", svc=r["svc"], win=r["win"], cwd="/usr")["sid"]
            time.sleep(pause)
            b.ok("close", svc=r["svc"], sid=sid, pid=int(kt.q(r["svc"], f"/Sessions/{sid}", "processId")))
            until("closed", lambda: kt.q(r["svc"], f"/Windows/{r['win']}", "sessionList") == str(r["sid"]))
        b.ok("close_window", svc=r["svc"], win=r["win"])

    def test_closing_a_shell_with_a_stopped_job(self):
        r, b = self.window(), self.b
        sid = int(kt.q(r["svc"], f"/Windows/{r['win']}", "newSession", "", "/usr"))
        kt.q(r["svc"], f"/Sessions/{sid}", "runCommand", "exec bash --norc")
        b.wait("bash", lambda: b.session(r["svc"], sid) and b.session(r["svc"], sid)["program"] == "bash")
        shell = b.session(r["svc"], sid)["pid"]
        kt.q(r["svc"], f"/Sessions/{sid}", "sendText", "sleep 300 & kill -STOP $!\n")
        until("stopped", lambda: any(kt.state_of(p)[0] == "T" for p in kt.descendants(shell, kt.children_map())))
        time.sleep(0.5)
        b.ok("close", **b.tab(r["svc"], sid))
        b.wait("closed", lambda: not b.session(r["svc"], sid))
        b.ok("close_window", svc=r["svc"], win=r["win"])

    def test_a_page_that_does_not_read_does_not_hold_up_the_others(self):
        r, b = self.window(), self.b
        lazy = Browser(self.PORT, self.key)
        lazy.wait("state", lambda: lazy.state)
        lazy.open(1, r["svc"], r["sid"])
        lazy.wait("prompt", lambda: lazy.out.get(1))
        kt.q(r["svc"], f"/Sessions/{r['sid']}", "sendText", "seq 1 3000000\n")
        time.sleep(3)
        b.wait("state", lambda: b.session(r["svc"], r["sid"]))
        kt.q(r["svc"], f"/Sessions/{r['sid']}", "setTabTitleFormat", 0, "новое")
        b.wait("news", lambda: b.session(r["svc"], r["sid"])["title"] == "новое", 6)
        lazy.s.close()
        b.do("close_window", svc=r["svc"], win=r["win"])

    def test_closing_never_types_into_a_program(self):
        r, b = self.window(), self.b
        svc = r["svc"]
        sid = int(kt.q(svc, f"/Windows/{r['win']}", "newSession", "", "/usr"))
        out = kt.HOME + "/typed"
        kt.q(svc, f"/Sessions/{sid}", "runCommand",
             f"exec bash --norc -c 'trap \"\" HUP; while read -r x; do echo \"$x\" >> {out}; done; :'")
        b.wait("tab", lambda: b.session(svc, sid) and b.session(svc, sid)["program"] == "bash")
        kt.q(svc, f"/Sessions/{sid}", "sendText", "one\n")
        until("reads", lambda: os.path.exists(out))
        b.do("close", **b.tab(svc, sid))
        time.sleep(1)
        with open(out) as f:
            self.assertEqual(f.read(), "one\n")
        os.kill(kt.service_pid(svc), signal.SIGKILL)

    def test_hung_window_does_not_block_the_others(self):
        one, two, b = self.window(), self.window(), self.b
        b.open(31, two["svc"], two["sid"])
        pid = kt.service_pid(one["svc"])
        os.kill(pid, signal.SIGSTOP)
        try:
            b.wait("marked", lambda: any(w["hung"] and w["svc"] == one["svc"] for w in b.state["windows"]))
            start = time.time()
            b.type(31, "echo quick$((1+1))\r")
            b.wait("typing elsewhere", lambda: b"quick2" in b.out.get(31, b""))
            self.assertLess(time.time() - start, 1.5)
            self.assertTrue(b.session(one["svc"], one["sid"]))
            start = time.time()
            three = b.ok("new_window", cwd="/usr")
            self.assertLess(time.time() - start, 8)
            b.wait("a new window next to a hung one", lambda: (b.session(three["svc"], three["sid"]) or {}).get("live"))
            b.ok("close_window", svc=three["svc"], win=three["win"])
        finally:
            os.kill(pid, signal.SIGCONT)
        b.wait("back", lambda: not any(w["hung"] for w in b.state["windows"]))
        for r in (one, two):
            b.ok("close_window", svc=r["svc"], win=r["win"])

    def test_reset_token_drops_open_pages(self):
        b = Browser(self.PORT, self.key)
        b.wait("state", lambda: b.state)
        subprocess.run([f"{REPO}/konsole-web", "reset-token"], check=True, capture_output=True)
        b.wait("dropped", lambda: b.closed)
        cls = type(self)
        cls.token = subprocess.check_output([f"{REPO}/konsole-web", "url"], text=True).strip().split("#")[1]
        cls.key = self.http("POST", "/login", f"token={self.token}", self.origin)[2].decode()
        cls.b = Browser(self.PORT, self.key)
        cls.b.wait("state", lambda: cls.b.state)


class Watchdog(unittest.TestCase):
    """What systemd sees with Type=notify and WatchdogSec."""

    def test_sign_of_life(self):
        path = kt.HOME + "/notify"
        heard = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        heard.bind(path)
        self.addCleanup(heard.close)
        proc = subprocess.Popen([sys.executable, "-B", f"{REPO}/konsole-web", "--port", str(23000 + os.getpid() % 2000)],
                                env={**os.environ, "NOTIFY_SOCKET": path, "WATCHDOG_USEC": "2000000"})
        self.addCleanup(lambda: (proc.kill(), proc.wait()))
        heard.settimeout(15)
        self.assertEqual(heard.recv(100), b"READY=1")
        heard.settimeout(3)
        for _ in range(3):
            self.assertEqual(heard.recv(100), b"WATCHDOG=1")
        os.kill(proc.pid, signal.SIGSTOP)
        time.sleep(0.3)
        heard.setblocking(False)
        try:
            while heard.recv(100):
                pass
        except BlockingIOError:
            pass
        heard.settimeout(2)
        with self.assertRaises(TimeoutError):
            heard.recv(100)


class OpenAccess(unittest.TestCase):
    """--no-token, --device"""

    def test_everyone_but_other_sites(self):
        port, ip = 21000 + os.getpid() % 2000, "127.0.0.2"
        proc = subprocess.Popen([sys.executable, "-B", f"{REPO}/konsole-web", "--listen", ip, "--port", str(port),
                                 "--no-token", "--device", "lo"])
        self.addCleanup(lambda: (proc.kill(), proc.wait()))

        def ask(host, origin):
            s = socket.create_connection((ip, port), timeout=10)
            self.addCleanup(s.close)
            s.sendall("\r\n".join(["GET /ws HTTP/1.1", f"Host: {host}", f"Origin: {origin}", "Upgrade: websocket",
                                   "Connection: Upgrade", "Sec-WebSocket-Key: AAAA", "", ""]).encode())
            return s

        def ready():
            try:
                socket.create_connection((ip, port), timeout=2).close()
                return True
            except OSError:
                return False
        until("server", ready)
        here = f"{ip}:{port}"
        self.assertIn(b"403", ask(here, "https://evil.example").recv(100))
        self.assertIn(b"403", ask(f"evil.example:{port}", f"http://evil.example:{port}").recv(100))   # DNS rebinding
        s = ask(here, f"http://{here}")
        self.assertIn(b"101", s.recv(20))
        s.sendall(b'\x81\x8a\0\0\0\0{"key":""}')
        got = b""
        while b'"state"' not in got:
            part = s.recv(1 << 16)
            self.assertTrue(part)
            got += part
        self.assertIn(b'"hello"', got)

    def test_only_given_sources(self):
        port = 23000 + os.getpid() % 2000
        proc = subprocess.Popen([sys.executable, "-B", f"{REPO}/konsole-web", "--listen", "0.0.0.0", "--port", str(port),
                                 "--no-token", "--from", "127.0.0.2", "--from", "127.0.1.0/24"])
        self.addCleanup(lambda: (proc.kill(), proc.wait()))

        def ask(source):
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=5, source_address=(source, 0)) as s:
                    s.sendall(f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n".encode())
                    return s.recv(20)
            except OSError:
                return b""
        until("server", lambda: b"200" in ask("127.0.0.2"))
        self.assertIn(b"200", ask("127.0.1.7"))
        self.assertEqual(b"", ask("127.0.0.1"))
        self.assertEqual(b"", ask("127.0.0.3"))


class Live(unittest.TestCase):
    """The relay must behave like the shell it wraps. No Konsole here, only a terminal pair."""

    def start(self, *args, size=(24, 80), relay=True, env=None):
        pid, fd = pty.fork()
        if pid == 0:
            signal.signal(signal.SIGINT, signal.SIG_DFL)   # ignored when the tests run in the background of a script
            time.sleep(0.2)
            attr = termios.tcgetattr(0)
            attr[0] |= termios.IUTF8
            termios.tcsetattr(0, termios.TCSANOW, attr)
            prog = [f"{REPO}/konsole-live", *args] if relay else list(args)
            os.environ.update(env or {})
            os.execvp(prog[0], prog)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", *size, 0, 0))
        os.set_blocking(fd, False)
        self.pid, self.fd, self.seen = pid, fd, b""
        self.addCleanup(self.stop, pid, fd)
        if relay:
            until("socket", lambda: self.read() or self.seen or os.path.exists(f"{kt.LIVE_DIR}/{pid}.sock"))
        return pid, fd

    def stop(self, pid, fd):
        os.close(fd)
        try:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        except OSError:
            pass

    def read(self):
        try:
            while data := os.read(self.fd, 1 << 16):
                self.seen += data
        except OSError:
            pass

    def expect(self, what, timeout=10):
        until(f"{what}", lambda: self.read() or what in self.seen, timeout)

    def ended(self, timeout=10):
        def gone():
            self.read()
            p, status = os.waitpid(self.pid, os.WNOHANG)
            return p and (os.waitstatus_to_exitcode(status),)
        return until("the relay ended", gone, timeout)[0]

    SH = ("--", "bash", "--norc", "--noprofile")

    def test_broken_pipe_is_silent(self):
        self.start("--", "bash", "--norc", "-c", "(while :; do echo y || break; done) | head -1; grep SigIgn /proc/self/status; echo end")
        self.expect(b"end")
        self.assertNotIn(b"roken", self.seen)
        ign = int(self.seen.split(b"SigIgn:")[1].split()[0], 16)
        self.assertFalse(ign & (1 << signal.SIGPIPE - 1 | 1 << signal.SIGXFSZ - 1))

    def test_backspace_removes_a_whole_letter(self):
        self.start("--", "bash", "--norc", "-c", "read x; printf %s \"$x\" | od -An -tx1; echo end")
        time.sleep(0.5)
        os.write(self.fd, "аб\x7f\n".encode())
        self.expect(b"end")
        self.assertIn(b" d0 b0\r\n", self.seen)

    def test_exit_with_a_program_in_the_background(self):
        self.start(*self.SH)
        os.write(self.fd, b"(trap '' HUP; exec sleep 8) & exit 5\n")
        self.assertEqual(self.ended(4), 5)
        self.assertFalse(os.path.exists(f"{kt.LIVE_DIR}/{self.pid}.sock"))

    def test_all_output_before_the_end(self):
        self.start("--", "bash", "--norc", "-c", "seq 1 100000; echo last")
        self.ended()
        self.assertTrue(self.seen.rstrip().endswith(b"last"), self.seen[-100:])
        self.assertEqual(self.seen.count(b"\r\n"), 100001)

    def client(self):
        s = socket.socket(socket.AF_UNIX)
        s.connect(f"{kt.LIVE_DIR}/{self.pid}.sock")
        self.addCleanup(s.close)
        return s

    def test_terminal_without_a_size_and_bad_clients(self):
        self.start(*self.SH, size=(0, 0))
        for data in (b"A\0\0\0\0", b"A\0", b"\xff" * 100, b"I\xff\xff\xff\xff", b""):
            self.client().sendall(data)
        slow = self.client()
        slow.sendall(b"A\0\0\0\0")   # and never reads
        os.write(self.fd, b"head -c 20000000 /dev/zero | tr '\\0' x | fold -w 99; echo al$((1))ve\n")
        self.expect(b"al1ve", 40)

    def test_hang_up_ends_the_programs(self):
        self.start(*self.SH)
        os.write(self.fd, b"sleep 54321\n")
        cmap = lambda: kt.descendants(self.pid, kt.children_map())
        find = lambda: [p for p in cmap() if kt.cmdline(p)[-1:] == ["54321"]]
        inner = until("sleep", find)[0]
        os.kill(self.pid, signal.SIGHUP)
        self.ended()
        until("sleep ended", lambda: not os.path.exists(f"/proc/{inner}"))

    def test_job_control_and_resize(self):
        self.start(*self.SH)
        self.expect(b"$ ")
        inner = kt.descendants(self.pid, kt.children_map())[-1]

        def step(keys, what):
            self.seen = b""
            os.write(self.fd, keys)
            self.expect(what)

        sleeping = lambda: kt.cmdline(kt.tab_pids(self.pid, self.pid, kt.children_map())[1])[-1:] == ["100"]
        os.write(self.fd, b"sleep 100\n")
        until("sleep runs", sleeping)
        step(b"\x1a", b"Stopped")
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", 33, 99, 0, 0))
        until("resized", lambda: os.get_terminal_size(os.open(f"/proc/{inner}/fd/0", os.O_RDONLY | os.O_NOCTTY)) == (99, 33))
        step(b"stty size\n", b"33 99")
        os.write(self.fd, b"fg\n")
        until("sleep runs again", sleeping)
        step(b"\x03", b"$ ")
        os.write(self.fd, b"exit 0\n")
        self.assertEqual(self.ended(), 0)

    def test_inside_another_tab_or_konsole(self):
        self.start(*self.SH)
        os.write(self.fd, f"exec {REPO}/konsole-live -- bash --norc -c 'echo same $KONSOLE_LIVE; tty; sleep 1'\n".encode())
        self.expect(b"same /dev/pts/")
        self.ended()
        self.start(*self.SH, env={"KONSOLE_LIVE": "/dev/pts/none"})   # start() has seen the socket: a relay of its own


class Restore(unittest.TestCase):
    """`claude` is a stub that keeps running under that name."""

    def setUp(self):
        close_all()
        subprocess.run(["rm", "-rf", kt.STATE])
        os.makedirs(kt.HOME + "/.claude/projects/p", exist_ok=True)
        os.makedirs(kt.HOME + "/bin", exist_ok=True)
        for i in range(1, 7):
            open(kt.HOME + f"/.claude/projects/p/{SID % i}.jsonl", "w").close()
        make_claude()

    tearDown = lambda self: close_all()

    def make(self, *tabs):
        svc, wpath, first = kt.open_window()
        for i, (title, n) in enumerate(tabs):
            sid = first if i == 0 else kt.q(svc, wpath, "newSession", "", "/usr")
            kt.q(svc, f"/Sessions/{sid}", "setTabTitleFormat", 0, title)
            if n:
                kt.q(svc, f"/Sessions/{sid}", "runCommand", f"claude --resume {SID % n}")
        return svc

    def shape(self):
        return sorted([(t["title_local"], (t.get("session_id") or "-")[-1]) for t in w["tabs"]] for w in kt.take_snapshot())

    def settle(self, want):
        until(f"{want}", lambda: self.shape() == want, 25)

    def run_cli(self, *args):
        r = subprocess.run([f"{REPO}/konsole-tabs", *args], capture_output=True, text=True, timeout=90)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stderr

    TWO = [[("A", "1"), ("sh", "-"), ("B", "2")], [("C", "3"), ("D", "4")]]

    def two_windows(self):
        one = self.make(("A", 1), ("sh", 0), ("B", 2))
        two = self.make(("C", 3), ("D", 4))
        self.settle(self.TWO)
        self.run_cli("save")
        return one, two

    def reboot(self):
        """Make everything saved so far look like the previous boot."""
        for p in kt.glob.glob(kt.SNAPS + "/*.json") + [kt.CURRENT, kt.ALIVE]:
            with open(p) as f:
                s = f.read()
            with open(p, "w") as f:
                f.write(s.replace(kt.boot_id(), "old-boot"))

    def test_restores_at_once_and_a_lost_starter(self):
        self.two_windows()
        close_all()
        self.reboot()
        r, w = os.pipe()
        os.close(r)   # like a server that was restarted: nobody reads the messages
        first = subprocess.Popen([f"{REPO}/konsole-tabs", "restore"], stderr=w)
        os.close(w)
        until("the first one works", lambda: kt.konsole_services())
        second = subprocess.run([f"{REPO}/konsole-tabs", "restore"], capture_output=True, text=True, timeout=60)
        self.assertEqual(second.returncode, 1)
        self.assertIn("another restore is running", second.stderr)
        self.assertEqual(first.wait(60), 0)
        self.assertIn("0 tab(s) opened", self.run_cli("restore"))
        self.settle(self.TWO)

    def test_nothing_is_typed_into_a_program(self):
        until("this shell", lambda: kt.runs_shell(self.child("zsh", "-i")))
        for argv in (["cat"], ["bash", "--norc", "-c", "cat; :"]):
            self.assertFalse(kt.runs_shell(self.child(*argv)), argv)

    def child(self, *argv):
        p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(lambda: (p.kill(), p.wait()))
        return p.pid

    def test_all_windows(self):
        self.two_windows()
        close_all()
        self.run_cli("restore")
        self.settle(self.TWO)
        self.run_cli("restore")   # twice is safe
        self.assertEqual(self.shape(), self.TWO)

    def test_window_lost_during_shutdown(self):
        _, two = self.two_windows()
        os.kill(kt.service_pid(two), signal.SIGKILL)
        self.settle(self.TWO[:1])
        time.sleep(1.1)           # snapshot names have a resolution of one second
        self.run_cli("save")
        close_all()
        self.reboot()
        self.run_cli("restore")
        self.settle(self.TWO)

    def test_agents_that_end_before_their_windows(self):
        self.two_windows()
        for t in [t for w in kt.take_snapshot() for t in w["tabs"] if t["title_local"] in "CD"]:
            for p in self.agents(t["session_id"]):
                os.kill(p, signal.SIGKILL)
        self.settle([self.TWO[0], [("C", "-"), ("D", "-")]])
        self.run_cli("save")
        close_all()
        self.reboot()
        self.run_cli("restore")
        self.settle(self.TWO)

    def agents(self, session):
        return [int(p) for p in os.listdir("/proc") if p.isdigit() and kt.cmdline(p)[-1:] == [session] and kt.is_claude(kt.cmdline(p))]

    SHELLS = [[("s1", "-"), ("s2", "-")], [("s3", "-")]]

    def test_windows_with_shells_only(self):
        self.make(("s1", 0), ("s2", 0))
        self.make(("s3", 0))
        self.settle(self.SHELLS)
        self.run_cli("save")
        close_all()
        self.run_cli("restore")
        self.settle(self.SHELLS)
        for _ in range(2):
            self.run_cli("restore")
        self.assertEqual(self.shape(), self.SHELLS)

    def test_window_with_shells_closed_first_by_the_shutdown(self):
        self.make(("A", 1))
        two = self.make(("s1", 0), ("s2", 0))
        want = [[("A", "1")], self.SHELLS[0]]
        self.settle(want)
        self.run_cli("save")
        os.kill(kt.service_pid(two), signal.SIGKILL)
        self.settle(want[:1])
        self.run_cli("save")
        close_all()
        self.reboot()
        self.run_cli("restore")
        self.settle(want)
        self.run_cli("restore")
        self.assertEqual(self.shape(), want)

    def test_window_lost_right_after_a_restore(self):
        self.two_windows()
        close_all()
        self.reboot()
        self.run_cli("restore")
        self.settle(self.TWO)
        os.kill(kt.service_pid(kt.konsole_services()[-1]), signal.SIGKILL)   # before the timer has saved anything
        until("gone", lambda: len(self.shape()) == 1)
        self.run_cli("restore")
        self.settle(self.TWO)

    def test_save_with_a_hung_window(self):
        _, two = self.two_windows()
        os.kill(kt.service_pid(two), signal.SIGSTOP)
        try:
            kt.q(kt.konsole_services()[0], "/Sessions/1", "setTabTitleFormat", 0, "A2")
            self.run_cli("save")
        finally:
            os.kill(kt.service_pid(two), signal.SIGCONT)
        with open(kt.CURRENT) as f:
            titles = sorted(t["title_local"] for w in json.load(f)["windows"] for t in w["tabs"])
        self.assertEqual(titles, ["A2", "B", "C", "D", "sh"])

    def test_damaged_state(self):
        self.make(("A", 1))
        self.settle([[("A", "1")]])
        self.run_cli("save")
        for path, junk in ((kt.ALIVE, "[]"), (kt.CURRENT, "[]"), (kt.RESTORED, "[]"), (kt.SNAPS + "/20990101-000000.json", "{}")):
            with open(path, "w") as f:
                f.write(junk)
        self.run_cli("save")
        close_all()
        self.run_cli("restore")
        self.settle([[("A", "1")]])

    def test_window_closed_by_user_stays_closed(self):
        _, two = self.two_windows()
        os.kill(kt.service_pid(two), signal.SIGKILL)
        self.settle(self.TWO[:1])
        time.sleep(1.1)
        self.run_cli("save")
        close_all()
        self.reboot()
        with open(kt.ALIVE) as f:
            alive = json.load(f)
        with open(kt.ALIVE, "w") as f:
            json.dump({k: v + 3600 for k, v in alive.items()}, f)  # Konsole went on for an hour
        self.run_cli("restore")
        self.settle(self.TWO[:1])

    def test_reopen_closed_window_next_to_a_running_one(self):
        _, two = self.two_windows()
        os.kill(kt.service_pid(two), signal.SIGKILL)
        self.settle(self.TWO[:1])
        time.sleep(1.1)
        self.run_cli("save")
        self.run_cli("restore")
        self.settle(self.TWO)

    def test_session_restored_elsewhere_is_not_lost(self):
        def snap(at, **windows):
            return "", {"saved_at": f"2026-01-01T10:{at:02}:00", "boot_id": kt.boot_id(), "windows": [
                {"id": n, "tabs": [{"kind": "claude", "session_id": s}]} for n, s in windows.items()]}
        snaps = [snap(4, Z="s9", Y="s2"), snap(3, Z="s9", Y="s1"), snap(2, Z="s9"), snap(1, Z="s9", X="s1")]
        self.assertEqual(kt.closed_windows(snaps, snaps[0][1]), [])
        self.assertEqual([w["id"] for _, w in kt.closed_windows(snaps[2:], snaps[2][1])], ["X"])

    def test_failed_restore_keeps_the_pinned_snapshot(self):
        self.make(("A", 1))
        self.settle([[("A", "1")]])
        self.run_cli("save")
        close_all()
        self.run_cli("hold")
        path = kt.HOME + "/bin/konsole"
        os.symlink("/usr/bin/false", path)
        try:
            r = subprocess.run([f"{REPO}/konsole-tabs", "restore"], capture_output=True, text=True, timeout=90)
        finally:
            os.remove(path)
        self.assertNotEqual(r.returncode, 0)
        self.assertTrue(os.path.exists(kt.HOLD))
        self.run_cli("restore")
        self.settle([[("A", "1")]])
        self.assertFalse(os.path.exists(kt.HOLD))

    def test_windows_of_one_process(self):
        """The setting "Run all Konsole windows in a single process"."""
        rc = kt.HOME + "/.config/konsolerc"
        with open(rc) as f:
            before = f.read()
        try:
            with open(rc, "w") as f:
                f.write(before.replace("[KonsoleWindow]\n", "[KonsoleWindow]\nUseSingleInstance=true\n"))
            one, two = self.two_windows()
            self.assertEqual(one, two)
            close_all()
            self.run_cli("restore")
            self.settle(self.TWO)
            self.assertEqual(len(kt.konsole_services()), 1)
        finally:
            with open(rc, "w") as f:
                f.write(before)

    def test_commands(self):
        tab = {"kind": "claude", "session_id": SID % 1, "cwd": "/a && b/it's"}
        for live in (False, True):
            words = kt.shlex.split(kt.tab_command(tab, live))
            self.assertIn(tab["cwd"], words)
        self.assertEqual(words[-1], f"claude --resume {SID % 1}")

    def test_live_restore_is_remembered(self):
        self.make(("A", 1), ("B", 2))
        want = [[("A", "1"), ("B", "2")]]
        self.settle(want)
        self.run_cli("save")
        close_all()
        self.run_cli("restore", "--live")
        self.settle(want)
        self.assertTrue(all(t.get("live") for t in kt.take_snapshot()[0]["tabs"]))
        time.sleep(1.1)
        self.run_cli("save")
        close_all()
        self.run_cli("restore")
        self.settle(want)
        self.assertTrue(all(t.get("live") for t in kt.take_snapshot()[0]["tabs"]))


if __name__ == "__main__":
    warnings.simplefilter("ignore", ResourceWarning)   # Konsole windows outlive the Popen that started them
    unittest.main(verbosity=2, warnings="ignore", durations=5)
