# >>> konsole-tabs: new Konsole tabs are mirrored in the web page; KONSOLE_TABS_PLAIN=1 turns it off >>>
if [[ $- == *i* && -t 0 && -t 1 && -z "${KONSOLE_TABS_PLAIN-}" && -x "$HOME/.local/bin/konsole-live" \
      && "$(cat "/proc/$PPID/comm" 2>/dev/null)" == konsole && "${KONSOLE_LIVE-}" != "$(tty)" ]]; then
    exec "$HOME/.local/bin/konsole-live"
fi
# <<< konsole-tabs <<<
