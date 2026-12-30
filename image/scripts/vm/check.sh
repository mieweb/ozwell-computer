#!/bin/sh
# Smoke test on the build VM: the desktop and server come up with the image's settings.
set -eu
systemctl restart ozwell-computer-desktop.service ozwell-computer.service
code=
for _ in $(seq 1 90); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/health || true)
  [ "$code" = 204 ] && break
  sleep 2
done
if [ "$code" != 204 ]; then
  echo "/health returned '$code' after 180 s" >&2
  systemctl --no-pager status ozwell-computer.service ozwell-computer-desktop.service >&2 || true
  exit 1
fi
echo "/health: 204"
ss -ltn 'sport = :8080' | grep -q '0.0.0.0:8080' || { echo "not listening on 0.0.0.0:8080" >&2; exit 1; }
failed=$(systemctl --failed --no-legend --plain | awk '{ print $1 }')
[ -z "$failed" ] || { echo "failed units: $failed" >&2; exit 1; }
swapon --show
grep -o 'resume=[^ ]* resume_offset=[^ ]*' /boot/grub/grub.cfg | head -1
