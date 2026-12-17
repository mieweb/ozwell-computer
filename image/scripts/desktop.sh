#!/bin/sh
# Image-level choices that aren't in the .deb, shared by every artifact:
# - Firefox without first-run pages, password prompts or telemetry (agent-friendly).
# - Passwordless sudo for the desktop user (see "Security: sudo and user namespaces" in
#   README.md): anyone holding the token is root on the computer.
set -eu
SRC=${OZC_SRC:-/tmp/ozwell-computer}
if ! command -v visudo >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 install -y --no-install-recommends sudo
fi
install -D -m 0644 "$SRC/files/firefox-policies.json" /etc/firefox/policies/policies.json
install -m 0440 "$SRC/files/sudoers" /etc/sudoers.d/ozwell-computer
visudo -cf /etc/sudoers.d/ozwell-computer
