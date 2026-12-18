#!/bin/sh
set -eu

wait_desktop() {
    for attempt in $(seq 100); do
        if [ -S /tmp/.X11-unix/X0 ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then return; fi
        sleep 0.1
    done
    echo 'desktop X11/D-Bus sockets did not become ready' >&2
    exit 1
}

case "${1-}" in
    dbus)
        exec /usr/bin/dbus-daemon --session --nofork --nopidfile --address="$DBUS_SESSION_BUS_ADDRESS"
        ;;
    session)
        # runuser opens the PAM session. The supervised user bus substitutes
        # for the systemd user manager in this single-cgroup container.
        exec /usr/bin/xinit /etc/X11/Xsession startxfce4 -- /usr/bin/Xvfb :0 \
            -screen 0 "$OZWELL_COMPUTER_SCREEN" -nolisten tcp +extension RANDR +extension DAMAGE -dpi 96
        ;;
    server)
        wait_desktop
        for attempt in $(seq 100); do
            if dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.xfce.SessionManager 2>/dev/null | grep -q 'boolean true'; then
                exec /usr/bin/node /opt/ozwell-computer/dist/cli.js
            fi
            sleep 0.1
        done
        echo 'desktop session did not become ready' >&2
        exit 1
        ;;
    *) echo 'expected dbus, session, or server' >&2; exit 2 ;;
esac
