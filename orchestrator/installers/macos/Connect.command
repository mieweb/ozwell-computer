#!/bin/sh
set -eu
resources=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
volume=$(CDPATH= cd -P -- "$resources/../../.." && pwd)
if ! command -v npx >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
  echo 'Install Node.js 24 or newer with npm from https://nodejs.org/, then open Connect Neb again.' >&2
  exit 1
fi
if ! [ -t 0 ] || ! [ -t 1 ]; then
  echo 'Open Connect Neb from the disk image to review sharing in Terminal.' >&2
  exit 1
fi
if ! [ -f "$volume/.ozwell-pairing" ]; then
  # A copied or Gatekeeper-translocated app can have a different parent directory.
  # Let the owner select the disk image for this invitation.
  volume=$(/usr/bin/osascript -e 'POSIX path of (choose folder with prompt "Select the mounted Connect Neb disk image for this device." default location (POSIX file "/Volumes/"))')
fi
if ! [ -f "$volume/.ozwell-pairing" ]; then
  echo 'Open the disk image downloaded from Add device, then run Connect Neb inside it.' >&2
  exit 1
fi
umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/ozwell-neb.XXXXXXXX")
trap 'rm -f "$work/pairing.txt"; rmdir "$work"' EXIT
cd "$work"
# Read only the first line; the rest of the fixed-size invitation slot is padding.
IFS= read -r link < "$volume/.ozwell-pairing"
printf '%s\n' "$link" > pairing.txt
unset link
origin=$(node -e '
  const text = require("node:fs").readFileSync("pairing.txt", "utf8").trimEnd();
  const u = URL.parse(text);
  if (!u || text !== u.origin + u.pathname || !/^\/pair\/[A-Za-z0-9_-]{43}$/.test(u.pathname) ||
      !(u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))) {
    console.error("This disk image does not contain a valid pairing link. Download it again from Add device."); process.exit(1);
  }
  console.log(u.origin);')
printf '\nConnect this Mac to %s? [y/N] ' "$origin"
IFS= read -r answer
case "$answer" in y|Y|yes|Yes|YES) ;; *) echo 'Cancelled.'; exit 0 ;; esac
# Use the trusted CLI in this app even when pairing with a self-hosted Orchestrator.
npx --yes --package="$resources/neb.tgz" neb --pairing-link-file "$work/pairing.txt"
