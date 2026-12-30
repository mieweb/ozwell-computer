import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { sessionId } from './device-browser.ts';
import type { DeviceHub } from './device-hub.ts';
import { DeviceError } from './device-store.ts';

const bootstrap = '/pair/:token', packageRoute = bootstrap + '/neb.tgz', download = '/downloads/neb.tgz';
const installerRoute = bootstrap + '/:file';
const routes = [bootstrap, packageRoute, download];
interface Target { route: string; label: string }
interface InstallerModule {
  installedDownloads: (dir: string) => Promise<Target[]>;
  pairingInstaller: (url: string, target: Target, dir: string) => Promise<{
    filename: string; contentType: string; length: number; stream: () => Readable;
  }>;
}

// An installed pilot can continue serving its signed installers with its own
// pairing code. Only administrator-configured absolute paths are loaded.
export async function nativeInstallers(env: NodeJS.ProcessEnv) {
  const dir = env.ORCHESTRATOR_NEB_INSTALLER_DIR, module = env.ORCHESTRATOR_NEB_INSTALLER_MODULE;
  if (!dir && !module) return;
  if (!dir || !module || !isAbsolute(dir) || !isAbsolute(module) || !env.ORCHESTRATOR_NEB_PACKAGE_PATH)
    throw Error('Configure absolute Neb installer paths alongside the Neb package');
  const plugin: InstallerModule = await import(pathToFileURL(module).href);
  const targets = await plugin.installedDownloads(dir);
  if (typeof plugin.pairingInstaller !== 'function' || !targets.length || targets.some(t => !/^[a-z0-9-]+$/.test(t.route)))
    throw Error('Invalid Neb installer configuration');
  return { targets, serve: (url: string, target: Target) => plugin.pairingInstaller(url, target, dir) };
}
export const isDownloadRoute = (route?: string) => !!route && (routes.includes(route) || route === installerRoute);

// Keep the pilot's terminal bootstrap compatible with existing curl commands.
const nodeHelp = 'Install Node.js 24 or newer with npm from https://nodejs.org/, then run setup again from a terminal.';
const interactiveHelp = 'Open a terminal on the device you want to share and run setup there.';
const npxArgs = '--yes ./neb.tgz --pairing-link-file ./pairing.txt';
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

// Load the configured release once. Serve the bytes that passed verification,
// even if the operator replaces the file while this process is running.
export function registerNebDownloads(app: FastifyInstance, hub: DeviceHub, origin: string, env: NodeJS.ProcessEnv, native?: Awaited<ReturnType<typeof nativeInstallers>>): boolean {
  const path = env.ORCHESTRATOR_NEB_PACKAGE_PATH;
  if (!path) return false;
  const base = new URL(origin);
  if (base.origin !== origin || !/^https?:\/\/(?:[a-z\d._-]+|\[[a-f\d:]+\])(?::\d+)?$/i.test(origin)
      || (base.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))
    throw Error('Invalid Neb pairing origin');
  const info = statSync(path);
  if (!info.isFile() || !info.size || info.size > 16 * 1024 * 1024) throw Error('Expected a local Neb .tgz of at most 16 MiB');
  const archive = readFileSync(path);
  const expected = env.ORCHESTRATOR_NEB_PACKAGE_SHA256;
  if (archive[0] !== 0x1f || archive[1] !== 0x8b || (expected !== undefined && createHash('sha256').update(archive).digest('hex') !== expected))
    throw Error('Invalid Neb archive or SHA-256 mismatch');

  for (const url of native ? [...routes, installerRoute] : routes) {
    app.route<{ Params: { token?: string; file?: string } }>({
      url, method: ['GET', 'HEAD'], exposeHeadRoute: false, config: { otel: false }, logLevel: 'silent',
      async handler(req, reply) {
        reply.headers({
          'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', vary: 'Cookie',
          'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff',
        });
        let body = archive, filename = 'neb.tgz', type = 'application/gzip';
        if (url === download) {
          const id = sessionId(req);
          if (!id || !await hub.store.getSession('session:' + id)) {
            if (env.ORCHESTRATOR_OIDC_ISSUER) return reply.redirect('/auth/login?returnTo=%2Fdownloads%2Fneb.tgz', 303);
            throw new DeviceError('unauthenticated', 'Sign in to download Neb.', 401);
          }
        } else {
          // Downloading, including a package manager's HEAD probe, never spends the key.
          const token = req.params.token;
          if (!token || !/^[a-zA-Z0-9_-]{43}$/.test(token) || !await hub.store.hasPendingEnrollment(token))
            throw new DeviceError('invalid_pairing_link', 'This setup link expired or was already used. Add the computer again.', 410);
          if (url === installerRoute) {
            const target = native?.targets.find(t => t.route === req.params.file);
            if (!native || !target) throw new DeviceError('not_found', 'Unknown installer.', 404);
            const file = await native.serve(origin + '/pair/' + token, target);
            reply.headers({ 'content-type': file.contentType, 'content-length': file.length,
              'content-disposition': 'attachment; filename="' + file.filename + '"' });
            return req.method === 'HEAD' ? reply.send() : reply.send(file.stream());
          }
          if (url === bootstrap) {
            body = Buffer.from(posixLauncher(origin + '/pair/' + token));
            filename = 'connect-neb.sh';
            type = 'text/x-shellscript; charset=utf-8';
          }
        }
        reply.headers({ 'content-type': type, 'content-length': body.length, 'content-disposition': `attachment; filename="${filename}"` });
        return req.method === 'HEAD' ? reply.send() : reply.send(body);
      },
    });
  }
  return true;
}
