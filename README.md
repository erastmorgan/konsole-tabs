# konsole-tabs

Snapshot and restore KDE Konsole tabs that run **Claude Code** and **Codex** sessions —
after a reboot, a crash or an accidentally closed Konsole window.

What is restored, per window:

- tab order and the active tab;
- tab titles (local and remote title formats, including manually renamed tabs);
- profile and working directory;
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
- Restore opens a new Konsole window, creates the tabs in order, sets titles and runs the resume
  commands. Sessions already open in a live Konsole tab are skipped, so running it twice is safe.

## Install

Requirements: KDE Plasma, Konsole, `qdbus6` (or `qdbus`), Python 3, systemd user session,
`notify-send` (optional).

```sh
./install.sh                      # script, save timer, restore at login
./install.sh --desktop-shortcut   # + a "restore tabs" launcher on the desktop
./install.sh --uninstall
```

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

## Limitations

- Sessions are resumed as plain `claude --resume <id>` / `codex resume <id>`; other flags of the
  original command line are not carried over.
- A Codex tab whose thread could not be determined (e.g. a new session without messages) is restored
  as the `codex resume` session picker.
- Split views inside a tab are not preserved.
- A brand-new Claude session with no messages has no transcript and is restored as a shell.

## License

MIT — see [LICENSE](LICENSE).
