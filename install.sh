#!/usr/bin/env bash
# Install konsole-tabs for the current user.
#   ./install.sh                     script + save timer + restore at login
#   ./install.sh --desktop-shortcut  also put a "restore tabs" launcher on the desktop
#   ./install.sh --web               also the web page (konsole-web) on http://127.0.0.1:7690
#   ./install.sh --live-restore      restored tabs run through konsole-live (full mirror in the web page)
#   ./install.sh --live-tabs         every new Konsole tab runs through konsole-live (adds a block to ~/.zshrc or ~/.bashrc)
#   ./install.sh --uninstall         remove everything (snapshots in ~/.local/state are kept)
set -euo pipefail
cd "$(dirname "$0")"

shortcut= web= live= tabs= uninstall=
for arg in "$@"; do
    case "$arg" in
        --desktop-shortcut) shortcut=1 ;;
        --web) web=1 ;;
        --live-restore) live=" --live" ;;
        --live-tabs) tabs=1 ;;
        --uninstall) uninstall=1 ;;
        *) echo "unknown option: $arg" >&2; exit 2 ;;
    esac
done

BIN="$HOME/.local/bin/konsole-tabs"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
AUTOSTART="${XDG_CONFIG_HOME:-$HOME/.config}/autostart/konsole-tabs-restore.desktop"
DESKTOP_DIR="$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")"
SHORTCUT="$DESKTOP_DIR/konsole-tabs-restore.desktop"
SHARE="${XDG_DATA_HOME:-$HOME/.local/share}/konsole-tabs"
LIVE_TABS="${XDG_CONFIG_HOME:-$HOME/.config}/konsole-tabs/live-tabs"
HEAD="$(head -n 1 shell/live-tabs.sh)" TAIL="$(tail -n 1 shell/live-tabs.sh)"

without_block() { awk -v head="$HEAD" -v tail="$TAIL" '$0 == head {skip = 1} !skip {print} $0 == tail {skip = 0}' "$1"; }

if [[ -n "$uninstall" ]]; then
    systemctl --user disable --now konsole-tabs-save.timer 2>/dev/null || true
    systemctl --user disable --now konsole-web.service 2>/dev/null || true
    # konsole-live stays loaded in the tabs that use it, removing the file does not close them
    rm -f "$HOME/.local/bin/konsole-web" "$HOME/.local/bin/konsole-live" "$UNITS/konsole-web.service"
    for rc in "$HOME/.zshrc" "$HOME/.bashrc"; do
        if grep -qsxF "$HEAD" "$rc" && grep -qxF "$TAIL" "$rc"; then
            text="$(without_block "$rc"; echo .)" && printf '%s' "${text%.}" > "$rc"   # written in place: it may be a link
        fi
    done
    rm -f "$LIVE_TABS"
    conf="${XDG_CONFIG_HOME:-$HOME/.config}/konsole-tabs"
    rm -rf "$SHARE/web"
    rm -f "$conf/web-token"
    rmdir "$conf" 2>/dev/null || true
    [[ -d "$UNITS/konsole-web.service.d" ]] && echo "your own settings stay in $UNITS/konsole-web.service.d, a later install uses them again"
    rm -f "$BIN" "$UNITS/konsole-tabs-save.service" "$UNITS/konsole-tabs-save.timer" "$AUTOSTART" "$SHORTCUT"
    systemctl --user daemon-reload
    echo "uninstalled"
    exit 0
fi

# konsole-web uses konsole-tabs as a library, so an installed one is updated together with it
[[ -e "$HOME/.local/bin/konsole-web" ]] && web=1
install -Dm755 konsole-tabs "$BIN"
install -Dm755 konsole-live "$HOME/.local/bin/konsole-live"
install -Dm644 systemd/konsole-tabs-save.service "$UNITS/konsole-tabs-save.service"
install -Dm644 systemd/konsole-tabs-save.timer "$UNITS/konsole-tabs-save.timer"

if [[ -n "$tabs" ]]; then
    case "$(basename "${SHELL:-}")" in
        zsh) rc="$HOME/.zshrc" ;;
        bash) rc="$HOME/.bashrc" ;;
        *) echo "--live-tabs works with zsh and bash only" >&2; exit 2 ;;
    esac
    if ! grep -qsxF "$HEAD" "$rc"; then
        [[ -e "$rc" ]] && cp -p "$rc" "$rc.before-konsole-tabs"
        text="$(cat "$rc" 2>/dev/null; echo .)"
        { cat shell/live-tabs.sh
        printf '%s' "${text%.}"; } > "$rc"
    fi
    mkdir -p "$(dirname "$LIVE_TABS")"
    touch "$LIVE_TABS"
fi

mkdir -p "$(dirname "$AUTOSTART")"
cat > "$AUTOSTART" <<EOF
[Desktop Entry]
Type=Application
Name=Restore Konsole agent tabs
Exec=$BIN restore --auto$live
X-KDE-autostart-phase=2
NoDisplay=true
EOF

if [[ -n "$shortcut" ]]; then
    mkdir -p "$DESKTOP_DIR"
    cat > "$SHORTCUT" <<EOF
[Desktop Entry]
Type=Application
Name=Восстановить вкладки Konsole
Comment=Открыть вкладки Claude/Codex из последнего снимка (уже запущенные сессии пропускаются)
Icon=utilities-terminal
Exec=$BIN restore --notify$live
Terminal=false
EOF
    chmod +x "$SHORTCUT"
fi

# Plasma session restore would reopen Konsole as an empty window next to the restored one
if command -v kwriteconfig6 >/dev/null; then
    excl="$(kreadconfig6 --file ksmserverrc --group General --key excludeApps)"
    for app in konsole org.kde.konsole; do
        [[ ",$excl," == *",$app,"* ]] || excl="${excl:+$excl,}$app"
    done
    kwriteconfig6 --file ksmserverrc --group General --key excludeApps "$excl"
fi

systemctl --user daemon-reload
systemctl --user enable --now konsole-tabs-save.timer
echo "installed: $BIN"

if [[ -n "$web" ]]; then
    python3 -c 'import dbus' 2>/dev/null || { echo "konsole-web needs the Python module dbus (dbus-python)" >&2; exit 1; }
    if [[ "$(kreadconfig6 --file konsolerc --group KonsoleWindow --key EnableSecuritySensitiveDBusAPI 2>/dev/null)" != true ]]; then
        echo "NOTE: typing into tabs needs EnableSecuritySensitiveDBusAPI=true in the [KonsoleWindow] group of konsolerc" >&2
    fi
    install -Dm755 konsole-web "$HOME/.local/bin/konsole-web"
    rm -rf "$SHARE/web"
    mkdir -p "$SHARE"
    cp -r web "$SHARE/web"
    install -Dm644 systemd/konsole-web.service "$UNITS/konsole-web.service"
    systemctl --user daemon-reload
    systemctl --user enable konsole-web.service
    systemctl --user restart konsole-web.service
    if [[ -d "$UNITS/konsole-web.service.d" ]]; then
        echo "web page: installed with your own settings:"
        systemctl --user show -p ExecStart --value konsole-web.service | sed -n 's/.*argv\[\]=\([^;]*\);.*/  \1/p'
    else
        echo "web page: http://127.0.0.1:7690, the sign-in link is printed by: konsole-web url"
    fi
fi
