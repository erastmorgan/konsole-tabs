#!/usr/bin/env bash
# Started by `tests/run.sh ui` inside the throw-away session.
port=$((19000 + $$ % 2000))
while :; do   # as systemd does it
    python3 -B konsole-web --port "$port" 2>> "$HOME/server.log" &
    echo $! > "$HOME/server.pid"
    wait $! 2>/dev/null
    sleep 1
done &
server=$!
for _ in {1..50}; do curl -s -o /dev/null "http://127.0.0.1:$port/login" && break; sleep 0.2; done
mkdir -p "$HOME/bin" "$HOME/.claude/projects/p"
cc -o "$HOME/bin/claude" tests/claude.c
touch "$HOME/.claude/projects/p/00000000-0000-4000-8000-000000000001.jsonl"
node tests/ui.mjs "$(python3 -B konsole-web url --port "$port")" "$1" "$2"
code=$?
grep -v 'sign-in link' "$HOME/server.log"
kill "$server" "$(cat "$HOME/server.pid")"
sleep 1   # Chrome is still writing its profile
for svc in $(qdbus6 | grep -o 'org.kde.konsole-[0-9]*'); do kill -9 "${svc##*-}"; done
exit $code
