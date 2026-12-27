#!/bin/sh
# This header precedes a gzip archive. Orchestrator appends the pairing URL as data.
set -eu
umask 077
case "$(uname -m)" in
  @UNAME@) ;;
  *) echo 'This Neb download is for Linux @ARCH@. Choose the download for your processor.' >&2; exit 1 ;;
esac
work=$(mktemp -d "${TMPDIR:-/tmp}/ozwell-neb.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Orchestrator appends the credential after this exact archive.
tail -n +@ARCHIVE_LINE@ -- "$0" | head -c @SIZE@ > "$work/runtime.tgz"
if ! (cd "$work" && printf '%s  runtime.tgz\n' '@SHA256@' | sha256sum --check --status); then
  echo 'Incomplete Neb download. Download it again from Orchestrator.' >&2
  exit 1
fi
tail -c 2050 -- "$0" | tail -n 1 > "$work/pairing.txt"
tar -xzf "$work/runtime.tgz" -C "$work"
rm -- "$work/runtime.tgz"
"$work/node" "$work/neb/connect.mjs" --pairing-link-file "$work/pairing.txt"
exit $?
