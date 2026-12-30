#!/bin/sh
# Last step of a VM image: stop what the build started and remove per-machine state, so
# every VM starts like a new container (empty home, no generated token, new machine id
# and cloud-init instance). Keeps /swapfile: its location is in the kernel command line.
set -eu
systemctl stop ozwell-computer.service ozwell-computer-desktop.service
loginctl terminate-user desktop 2>/dev/null || true
for _ in $(seq 1 30); do pgrep -u desktop >/dev/null || break; sleep 1; done
find /home/desktop -mindepth 1 -delete
find /var/lib/ozwell-computer -mindepth 1 -delete
rm -f /etc/ozwell-computer/instance.env
export DEBIAN_FRONTEND=noninteractive
apt-get -o DPkg::Lock::Timeout=600 clean
rm -rf /var/lib/apt/lists/* /tmp/ozwell-computer
cloud-init clean --logs --machine-id --seed
journalctl --rotate >/dev/null 2>&1 || true
journalctl --vacuum-time=1s >/dev/null 2>&1 || true
fstrim -av || true
