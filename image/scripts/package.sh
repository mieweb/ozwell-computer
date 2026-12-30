#!/bin/sh
# ozwell-computer itself, from the .deb built from this checkout, then the GitHub
# release apt source for in-app updates (added after the install, so building doesn't
# depend on a published release).
# Where systemd is running (a VM build), postinst also starts the services; the target's
# cleanup script stops them and removes what they created.
set -eu
SRC=${OZC_SRC:-/tmp/ozwell-computer}
export DEBIAN_FRONTEND=noninteractive
apt-get -o DPkg::Lock::Timeout=600 install -y --no-install-recommends "$SRC"/ozwell-computer_*.deb
install -m 0644 "$SRC/files/ozwell-computer.sources" /etc/apt/sources.list.d/ozwell-computer.sources
