import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { macPairingImage } from './mac-pairing-image.ts';
import { standaloneInstaller } from './standalone-installer.ts';

export const downloadTargets = [
  { route: 'windows', platform: 'windows', arch: 'x64', file: 'neb-windows-x64.exe', label: 'Windows x64 (.exe)' },
  { route: 'windows-arm64', platform: 'windows', arch: 'arm64', file: 'neb-windows-arm64.exe', label: 'Windows ARM64 (.exe)' },
  { route: 'macos', platform: 'macos', arch: 'universal', file: 'neb-macos.dmg', label: 'macOS (.dmg)' },
  { route: 'linux', platform: 'linux', arch: 'x64', file: 'neb-linux-x64.sh', label: 'Linux x64 (.sh)' },
  { route: 'linux-arm64', platform: 'linux', arch: 'arm64', file: 'neb-linux-arm64.sh', label: 'Linux ARM64 (.sh)' },
] as const;
export type DownloadTarget = typeof downloadTargets[number];

export async function installedDownloads(dir?: string): Promise<DownloadTarget[]> {
  if (!dir) return [];
  const directory = dir;
  async function present(name: string) {
    return stat(join(directory, name)).then(s => s.isFile() && s.size > 0, (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    });
  }
  const found = await Promise.all(downloadTargets.map(async target =>
    await present(target.file) && (target.platform !== 'macos' || await present('neb-macos-layout.json'))));
  return downloadTargets.filter((_, i) => found[i]);
}

const nodeHelp = 'Install Node.js 24 or newer with npm from https://nodejs.org/, then run setup again from a terminal.';
const interactiveHelp = 'Open a terminal on the device you want to share and run setup there.';
const npxArgs = '--yes --package=./neb.tgz neb --pairing-link-file ./pairing.txt';
const posixPrerequisites = `if ! command -v npx >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
    echo '${nodeHelp}' >&2
    exit 1
  fi
  if ! [ -t 0 ] || ! [ -t 1 ]; then
    echo '${interactiveHelp}' >&2
    exit 1
  fi`;

function posixLauncher(link: string): string {
  const getArchive = `if ! curl --disable --fail --silent --show-error --output neb.tgz --config - <<'OZWELL_DOWNLOAD'
url = "${link}/neb.tgz"
OZWELL_DOWNLOAD
  then
    echo 'Could not download Neb. If the link expired, choose Add device in Orchestrator to get a fresh link.' >&2
    exit 1
  fi`;
  // Parse the whole function before running a downloaded or piped script. Reopen
  // the owner's terminal for the sharing checklist even when stdin carried curl.
  return `#!/bin/sh
set -eu
setup_neb() {
  ${posixPrerequisites}
  umask 077
  work=$(mktemp -d "\${TMPDIR:-/tmp}/ozwell-neb.XXXXXXXX")
  work=$(cd "$work" && pwd -P)
  trap 'rm -f "$work/neb.tgz" "$work/pairing.txt"; rmdir "$work"' 0
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  cd "$work"
  ${getArchive}
  cat >pairing.txt <<'OZWELL_PAIRING'
${link}
OZWELL_PAIRING
  echo 'Connecting Neb to ${new URL(link).origin}'
  npx ${npxArgs}
}
if ! ( : </dev/tty ) 2>/dev/null; then
  echo '${interactiveHelp}' >&2
  exit 1
fi
setup_neb </dev/tty
`;
}

export function pairingLink(publicOrigin: string, token: string) {
  const url = new URL(publicOrigin);
  if (publicOrigin !== url.origin || !/^https?:\/\/(?:[a-z\d._-]+|\[[a-f\d:]+\])(?::\d+)?$/i.test(publicOrigin) ||
      (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error('Invalid pairing origin or key.');
  return `${publicOrigin}/pair/${token}`;
}

export function cliBootstrap(link: string) {
  const script = Buffer.from(posixLauncher(link));
  return { filename: 'connect-neb.sh', contentType: 'text/x-shellscript; charset=utf-8', length: script.length, stream: () => Readable.from([script]) };
}

export async function pairingInstaller(link: string, target: DownloadTarget, dir: string) {
  const data = target.platform === 'macos'
    ? await macPairingImage(link, dir)
    : await standaloneInstaller(dir, target.platform, target.arch, link);
  const contentType = target.platform === 'macos' ? 'application/x-apple-diskimage' : 'application/octet-stream';
  return { ...data, filename: 'ozwell-' + target.file, contentType };
}
