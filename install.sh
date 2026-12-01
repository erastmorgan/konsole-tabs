#!/usr/bin/env bash
# Install konsole-tabs for the current user.
#   ./install.sh                     script + save timer + restore at login
#   ./install.sh --desktop-shortcut  also put a "restore tabs" launcher on the desktop
#   ./install.sh --uninstall         remove everything (snapshots in ~/.local/state are kept)
set -euo pipefail
cd "$(dirname "$0")"

BIN="$HOME/.local/bin/konsole-tabs"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
AUTOSTART="${XDG_CONFIG_HOME:-$HOME/.config}/autostart/konsole-tabs-restore.desktop"
DESKTOP_DIR="$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")"
SHORTCUT="$DESKTOP_DIR/konsole-tabs-restore.desktop"

if [[ "${1:-}" == "--uninstall" ]]; then
    systemctl --user disable --now konsole-tabs-save.timer 2>/dev/null || true
    rm -f "$BIN" "$UNITS/konsole-tabs-save.service" "$UNITS/konsole-tabs-save.timer" "$AUTOSTART" "$SHORTCUT"
    systemctl --user daemon-reload
    echo "uninstalled"
    exit 0
fi

install -Dm755 konsole-tabs "$BIN"
install -Dm644 systemd/konsole-tabs-save.service "$UNITS/konsole-tabs-save.service"
install -Dm644 systemd/konsole-tabs-save.timer "$UNITS/konsole-tabs-save.timer"

mkdir -p "$(dirname "$AUTOSTART")"
cat > "$AUTOSTART" <<EOF
[Desktop Entry]
Type=Application
Name=Restore Konsole agent tabs
Exec=$BIN restore --auto
X-KDE-autostart-phase=2
NoDisplay=true
EOF

if [[ "${1:-}" == "--desktop-shortcut" ]]; then
    mkdir -p "$DESKTOP_DIR"
    cat > "$SHORTCUT" <<EOF
[Desktop Entry]
Type=Application
Name=Восстановить вкладки Konsole
Comment=Открыть вкладки Claude/Codex из последнего снимка (уже запущенные сессии пропускаются)
Icon=utilities-terminal
Exec=$BIN restore --notify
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
