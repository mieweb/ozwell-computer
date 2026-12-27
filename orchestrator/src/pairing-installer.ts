import { readFile } from 'node:fs/promises';
import { strToU8, zipSync } from 'fflate';

export const pairingPlatforms = ['windows', 'macos', 'linux'] as const;
type Platform = typeof pairingPlatforms[number];

const launcherNames = { windows: 'Connect Neb.cmd', macos: 'Connect Neb.command', linux: 'connect-neb.sh' };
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

function posixLauncher(origin: string): string {
  return `#!/bin/sh
set -eu
cd -P -- "$(dirname -- "$0")"
${posixPrerequisites}
if ! [ -f pairing.txt ] || ! [ -f neb.tgz ]; then
  echo 'Extract the entire Ozwell Neb ZIP before opening this launcher.' >&2
  exit 1
fi
echo 'Connecting Neb to ${origin}'
exec npx ${npxArgs}
`;
}

function windowsLauncher(origin: string): string {
  return `@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0" || exit /b 1
if not exist pairing.txt goto unpack
if not exist neb.tgz goto unpack
where.exe npx.cmd >nul 2>nul || goto nodehelp
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" 2>nul || goto nodehelp
node -e "process.exit(process.stdin.isTTY && process.stdout.isTTY ? 0 : 1)" || goto terminal
echo Connecting Neb to ${origin}
call npx.cmd ${npxArgs}
if errorlevel 1 goto failed
popd
exit /b 0
:unpack
echo Extract the entire Ozwell Neb ZIP before opening this launcher.
goto failed
:nodehelp
echo ${nodeHelp}
goto failed
:terminal
echo ${interactiveHelp}
:failed
pause
popd
exit /b 1
`.replaceAll('\n', '\r\n');
}

function curlLauncher(link: string): string {
  // Parse the entire function before starting setup when streamed into sh. Restore
  // terminal stdin for the owner's sharing checklist while the script arrives on a pipe.
  return `#!/bin/sh
set -eu
setup_neb() {
  ${posixPrerequisites}
  umask 077
  work=$(mktemp -d "\${TMPDIR:-/tmp}/ozwell-neb.XXXXXXXX")
  trap 'rm -f "$work/neb.tgz" "$work/pairing.txt"; rmdir "$work"' 0
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  cd "$work"
  if ! curl --disable --fail --silent --show-error --output neb.tgz --config - <<'OZWELL_DOWNLOAD'
url = "${link}/neb.tgz"
OZWELL_DOWNLOAD
  then
    echo 'Could not download Neb. If the link expired, choose Add device in Orchestrator to get a fresh link.' >&2
    exit 1
  fi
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

const start = {
  windows: 'Extract the whole ZIP, open the Ozwell Neb folder, and double-click Connect Neb.cmd.',
  macos: 'Extract the whole ZIP, open the Ozwell Neb folder, and double-click Connect Neb.command. You can also run sh "Connect Neb.command" from Terminal in that folder.',
  linux: 'Extract the whole ZIP. Open a terminal in the Ozwell Neb folder and run sh ./connect-neb.sh.',
};

export async function pairingInstaller(publicOrigin: string, token: string, platform: Platform | null, nebPackagePath: string) {
  // These values become setup data in shell/cmd artifacts. Use the configured origin
  // and the exact URL-safe alphabet of the 32-byte key issued by DeviceStore.
  const url = new URL(publicOrigin);
  if (publicOrigin !== url.origin || !/^https?:\/\/(?:[a-z\d._-]+|\[[a-f\d:]+\])(?::\d+)?$/i.test(publicOrigin) ||
      (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error('Invalid pairing origin or key.');
  const link = `${publicOrigin}/pair/${token}`;
  if (platform === null) return { body: Buffer.from(curlLauncher(link)), contentType: 'text/x-shellscript; charset=utf-8', filename: 'connect-neb.sh' };
  const launcher = platform === 'windows' ? windowsLauncher(publicOrigin) : posixLauncher(publicOrigin);
  const readme = `Ozwell Neb setup for ${publicOrigin}\n\n${start[platform]}\n\nRequires Node.js 24 or newer with npm and internet access for first-time installation. Review your sharing settings in the terminal and keep Neb running while the device is available.\n\nThis download contains your private one-time pairing link. If it expires before setup, choose Add device in Orchestrator and download a new copy.\n`;
  const zip = zipSync({
    ['Ozwell Neb/' + launcherNames[platform]]: [strToU8(launcher), { attrs: 0o100700 * 65536 }],
    'Ozwell Neb/pairing.txt': strToU8(link + '\n'),
    'Ozwell Neb/neb.tgz': await readFile(nebPackagePath),
    'Ozwell Neb/README.txt': strToU8(readme),
  }, { level: 0, os: 3, attrs: 0o100600 * 65536 });
  return { body: Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength), contentType: 'application/zip', filename: `ozwell-neb-${platform}.zip` };
}
