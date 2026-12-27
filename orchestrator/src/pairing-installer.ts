import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export const pairingPlatforms = ['windows', 'macos', 'linux'] as const;
type Platform = typeof pairingPlatforms[number];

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

// Both direct launchers include the CLI as data, so the same file also works
// with a saved identity after the short-lived enrollment link has been used.
function saveArchive(digest: string): string {
  return `if (require('node:crypto').createHash('sha256').update(archive).digest('hex') !== '${digest}') throw new Error('Incomplete Neb download. Download it again.'); fs.writeFileSync('neb.tgz', archive, { flag: 'wx', mode: 0o600 });`;
}

function windowsDownload(link: string, digest: string, payload: string): string {
  // Keep the base64 after EXIT, outside cmd.exe's command/line-length limits.
  // Node writes it as a file. npm runs the same CLI as the other entry points.
  const unpack = "const fs=require('node:fs'); const data=fs.readFileSync(process.env.NEB_SETUP_SOURCE,'ascii').split(/\\r?\\n:NEB_CLI_ARCHIVE\\r?\\n/)[1]; " +
    "const archive=Buffer.from(data || '', 'base64'); " + saveArchive(digest);
  return `@echo off
setlocal DisableDelayedExpansion
set "NEB_SETUP_SOURCE=%~f0"
where.exe npx.cmd >nul 2>nul || goto nodehelp
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" 2>nul || goto nodehelp
node -e "process.exit(process.stdin.isTTY && process.stdout.isTTY ? 0 : 1)" || goto terminal
if not defined TEMP goto failed
set "nebwork="
for /f "delims=" %%D in ('node -p "const path=require('node:path'); path.basename(require('node:fs').mkdtempSync(path.join(process.env.TEMP,'ozwell-neb-')))"') do set "nebwork=%TEMP%\\%%D"
if not defined nebwork goto failed
pushd "%nebwork%" || goto failed
set "status=1"
node -e "${unpack}" || goto cleanup
>pairing.txt echo ${link}
if errorlevel 1 goto cleanup
echo Connecting Neb to ${new URL(link).origin}
call npx.cmd ${npxArgs}
set "status=%errorlevel%"
:cleanup
del /q pairing.txt neb.tgz 2>nul
popd
rmdir "%nebwork%" 2>nul
if not "%status%"=="0" goto failed
exit /b 0
:nodehelp
echo ${nodeHelp}
goto failed
:terminal
echo ${interactiveHelp}
:failed
echo Setup could not finish. If this pairing link expired, choose Add device again.
pause
exit /b 1
:NEB_CLI_ARCHIVE
${payload}
`.replaceAll('\n', '\r\n');
}

function posixLauncher(link: string, bundled?: { digest: string; payload: string }): string {
  const getArchive = bundled ? `node -e "const fs=require('node:fs'); const archive=Buffer.from(fs.readFileSync(0,'ascii'),'base64'); ${saveArchive(bundled.digest)}" <<'OZWELL_ARCHIVE'
${bundled.payload}
OZWELL_ARCHIVE` : `if ! curl --disable --fail --silent --show-error --output neb.tgz --config - <<'OZWELL_DOWNLOAD'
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

export async function pairingInstaller(publicOrigin: string, token: string, platform: Platform | null, nebPackagePath: string) {
  // These values become setup data in shell/cmd artifacts. Use the configured origin
  // and the exact URL-safe alphabet of the 32-byte key issued by DeviceStore.
  const url = new URL(publicOrigin);
  if (publicOrigin !== url.origin || !/^https?:\/\/(?:[a-z\d._-]+|\[[a-f\d:]+\])(?::\d+)?$/i.test(publicOrigin) ||
      (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error('Invalid pairing origin or key.');
  const link = `${publicOrigin}/pair/${token}`;
  if (platform === null) return { body: Buffer.from(posixLauncher(link)), contentType: 'text/x-shellscript; charset=utf-8', filename: 'connect-neb.sh' };
  if (platform === 'macos') {
    const { macPairingImage } = await import('./mac-pairing-image.ts');
    return { body: await macPairingImage(link), contentType: 'application/x-apple-diskimage', filename: 'ozwell-neb-macos.dmg' };
  }
  const archive = await readFile(nebPackagePath);
  const digest = createHash('sha256').update(archive).digest('hex');
  const payload = archive.toString('base64').replace(/.{76}/g, '$&\n').trimEnd();
  if (platform === 'windows') return {
    body: Buffer.from(windowsDownload(link, digest, payload)), contentType: 'application/octet-stream', filename: 'ozwell-neb-windows.cmd',
  };
  return {
    body: Buffer.from(posixLauncher(link, { digest, payload })), contentType: 'text/x-shellscript; charset=utf-8', filename: 'ozwell-neb-linux.sh',
  };
}
