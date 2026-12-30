#!/bin/sh
# The package's dependencies (the desktop, nearly all of the image) and the sample apps
# agents drive. The list comes from .fpm, as in the Dockerfile and `make system-deps`.
# OZC_SRC: the staged inputs (.fpm, the .deb, files/); see ozwell-computer.pkr.hcl.
set -eu
SRC=${OZC_SRC:-/tmp/ozwell-computer}
deps=$(sed -n 's/^--depends "\{0,1\}\([^ "]*\).*/\1/p' "$SRC/.fpm" | grep -vx nodejs)
export DEBIAN_FRONTEND=noninteractive
apt-get -o DPkg::Lock::Timeout=600 update
# shellcheck disable=SC2086
apt-get -o DPkg::Lock::Timeout=600 install -y --no-install-recommends $deps \
  xterm zenity firefox-esr
