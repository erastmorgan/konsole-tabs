# konsole-tabs

Snapshot and restore KDE Konsole tabs that run **Claude Code** and **Codex** sessions —
after a reboot, a crash or an accidentally closed Konsole window.

What is restored, per window:

- tab order and the active tab;
- tab titles (local and remote title formats, including manually renamed tabs);
- profile and working directory;
- all windows, each with its position, size, virtual desktop and maximized / full screen / minimized state;
- the agent session itself: `claude --resume <id>` / `codex resume <id>`.

The **current** session id is captured, not the one the agent was started with, so `/clear`
and `/resume` inside a tab are followed:

- Claude Code — `~/.claude/sessions/<pid>.json`;
- Codex — open threads are the held `~/.codex/thread-writer-locks/<thread>.lock` files (sub-agent
  threads are filtered out via `state_5.sqlite`). Recent Codex versions run all threads in one shared
  `codex app-server` daemon, so the lock does not say which tab a thread belongs to. The tab is matched
  by the thread's recent prompts (`history.jsonl`) visible on its screen, then by the TUI's log records,
  the previous match of the same process, the `resume <id>` argument, the start time and the directory.
  Matches are kept in `~/.local/state/konsole-tabs/codex-tabs.json`.

Plain shell tabs are restored as a shell in the same directory.

## How it works

- `konsole-tabs save` reads all Konsole windows over D-Bus (`qdbus6`). A systemd user timer runs it
  every 30 s. A new snapshot file is written only when something changed; the last 300 are kept in
  `~/.local/state/konsole-tabs/snapshots/`. When Konsole is not running, nothing is written, so a crash
  or shutdown never overwrites the last good snapshot.
- `konsole-tabs restore --auto` runs from XDG autostart at login. It takes the latest snapshot from the
  **previous boot** (by `boot_id`), so an empty Konsole opened right after boot cannot win. It runs once
  per boot and does nothing if agent tabs were already open during this boot.
- Konsole windows are usually separate processes, so at shutdown or after a crash they disappear one by one
  and the latest snapshot may hold only some of them. Restore adds the missing ones: after a reboot, the
  windows that closed within 2 minutes of the end of the session; during a session, the windows closed
  last, up to an hour ago, whether they crashed or were closed by hand.
- Restore opens a new Konsole window for each saved one, creates the tabs in order, sets titles and runs the resume
  commands. Sessions already open in a live Konsole tab are skipped, so running it twice is safe.

## Install

Requirements: KDE Plasma, Konsole, `qdbus6` (or `qdbus`), Python 3, systemd user session,
`notify-send` (optional).

```sh
./install.sh                      # script, save timer, restore at login
./install.sh --desktop-shortcut   # + a "restore tabs" launcher on the desktop
./install.sh --web                # + the web page, see below
./install.sh --live-restore       # restored tabs get the full mirror in the web page
./install.sh --live-tabs          # every new Konsole tab gets the full mirror, also one opened in Konsole itself
./install.sh --uninstall
```

Options can be combined. `--live-restore` applies to the launchers written by the same run.

`--live-tabs` puts a marked block at the top of `~/.zshrc` or `~/.bashrc` (the old file is kept as
`*.before-konsole-tabs`): a shell started by Konsole itself continues inside `konsole-live`. When that program
fails at the start, the tab gets a plain shell. `--uninstall` removes the block.

The installer also adds Konsole to Plasma's session-restore exclusions (`excludeApps` in
`ksmserverrc`); otherwise Plasma reopens Konsole at login as an extra empty window.

The desktop launcher is only visible when the desktop uses the **Folder** layout
(Desktop → Configure Desktop → Layout: Folder).

## Usage

```
konsole-tabs save                    take a snapshot now
konsole-tabs restore                 restore the latest snapshot that has agent tabs
konsole-tabs restore --from N|FILE   restore a specific snapshot (N from `list`)
konsole-tabs restore --dry-run       print what would be done
konsole-tabs restore --notify        show a desktop notification with the result
konsole-tabs list                    list snapshots, newest first
konsole-tabs show [N]                print a snapshot
konsole-tabs hold N|FILE             pin a snapshot for the next restore and pause saving until then
```

Restore log: `~/.local/state/konsole-tabs/restore.log`.

## Web page

`konsole-web` shows the real Konsole windows of this desktop in a browser and controls them: both sides
see the same tabs and can type into them. It can open windows, tabs and splits, close, rename and move
tabs, switch profiles, watch for activity or silence, type into all tabs of a window, search, save the
output, and restore snapshots. Tabs can be on the left, right, top or bottom of the page. It works on a
phone too.

```sh
./install.sh --web     # systemd user service on http://127.0.0.1:7690
konsole-web url        # sign-in link; `konsole-web reset-token` makes old links and sign-ins invalid
```

**Whoever signs in can run any command as you.** The server listens on this machine only. From another
one use an SSH tunnel: `ssh -L 7690:127.0.0.1:7690 HOST`, or let it listen on an address of a VPN
(`systemctl --user edit konsole-web`):

```ini
[Service]
ExecStart=
ExecStart=%h/.local/bin/konsole-web --listen 10.0.0.5
```

The traffic is not encrypted by the server, so do that only inside a VPN or another protected network.
`konsole-web url` prints the link when it gets the same options. `--device NAME` accepts connections of one
network interface only, `--from NET` (can be repeated) of these addresses only. `--no-token` removes the sign-in: everyone who can reach the address controls your
account.

Requires the Python module `dbus` and, in `~/.config/konsolerc`:

```ini
[KonsoleWindow]
EnableSecuritySensitiveDBusAPI=true
```

The service starts with the desktop session and comes back by itself after a crash, a kill for lack of memory
or a hang (systemd restarts it, with a watchdog). The Konsole windows do not depend on it. An open page connects again
without a reload and returns to the same tab; after a reboot it finds the restored tab by its name.

There are two kinds of tabs:

- **Full mirror** (filled dot): colours, cursor, mouse and recent output. Konsole does not give this to
  other programs, so such a tab runs its shell through `konsole-live`, a small relay. Windows, tabs and
  splits opened from the page use it; in any other tab run `exec konsole-live`.
- **Text** (empty dot): any other tab. Konsole gives only its visible text, without colours, cursor and
  earlier output; typing works. The page guesses the input field, the cursor and the main colours of Claude
  Code and Codex from the text. "Включить полный режим" in the menu of the tab makes it a full mirror: a free
  agent is ended and resumed with the same conversation (its background tasks end, options such as `--model`
  are not repeated); an agent that works or asks something is left alone. The menu of a window does it for all tabs.

The page does not depend on the size of the Konsole window. A live tab gets the size of the page that shows it
(the smallest one when there are several), so in a smaller Konsole window it may look broken meanwhile; typing in
Konsole itself or leaving the page gives the tab the size of the window again. In the other tabs the page breaks
the text to its own width, but it has only as many lines as the Konsole window shows.
Konsole's own settings dialogs, profile editor and menus are not part of the page.

## Tests

`tests/run.sh` runs a real Konsole in a separate headless session; the open windows are not touched.

## Limitations

- Sessions are resumed as plain `claude --resume <id>` / `codex resume <id>`; other flags of the
  original command line are not carried over.
- A Codex tab whose thread could not be determined (e.g. a new session without messages) is restored
  as the `codex resume` session picker.
- Split views inside a tab are not preserved.
- The window position needs KWin. It is not saved while two Konsole windows have the same title.
- A brand-new Claude session with no messages has no transcript and is restored as a shell.

## License

MIT — see [LICENSE](LICENSE). `web/vendor` contains [xterm.js](https://xtermjs.org), also MIT.
