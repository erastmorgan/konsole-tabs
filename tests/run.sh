#!/usr/bin/env bash
# End-to-end tests against a real Konsole in a throw-away session: own D-Bus, home and runtime directory,
# no visible windows. The Konsole windows of the desktop are not touched.
#   tests/run.sh [test name...]   the server and restore
#   tests/run.sh ui               the page in headless Chrome (node 22+); screenshots stay in ~/.cache/konsole-tabs-shots
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$*" == ui ]]; then
    code=0
    tests/run.sh ui tabs & one=$!
    tests/run.sh ui page || code=$?
    wait $one || code=$?
    exit $code
fi
base="${XDG_CACHE_HOME:-$HOME/.cache}/konsole-tabs-test"
mkdir -p "$base"
dir="$(mktemp -d "$base/XXXXXX")"
cleanup() {
    local p
    for p in /proc/[0-9]*; do   # whatever still runs with this home directory
        if grep -qszx "HOME=$dir/home" "$p/environ"; then kill -9 "${p#/proc/}" 2>/dev/null || true; fi
    done
    fusermount3 -uqz "$dir/run/doc" 2>/dev/null || true   # the document portal of the session
    sleep 0.3
    rm -rf "$dir"
}
trap cleanup EXIT
mkdir -p "$dir/home/.config" "$dir/home/bin" "$dir/run"
chmod 700 "$dir/run"
printf '[KonsoleWindow]\nEnableSecuritySensitiveDBusAPI=true\n' > "$dir/home/.config/konsolerc"
printf 'PATH=$HOME/bin:$PATH\n' > "$dir/home/.zshrc"
if [[ "${1:-}" == ui ]]; then
    shots="${XDG_CACHE_HOME:-$HOME/.cache}/konsole-tabs-shots"
    mkdir -p "$shots"
    run=(bash tests/ui.sh "$shots" "${2:-page}")
else
    run=(python3 -B tests/e2e.py "$@")
fi
env -i PATH="$dir/home/bin:$PATH" HOME="$dir/home" XDG_RUNTIME_DIR="$dir/run" LANG=C.UTF-8 SHELL="$(command -v zsh || command -v bash)" \
    QT_QPA_PLATFORM=offscreen timeout 170 dbus-run-session -- "${run[@]}" 2> "$dir/err" \
    || { code=$?; grep -vE 'dbus-daemon|portal|Gtk-|^$' "$dir/err" | tail -40; exit $code; }
