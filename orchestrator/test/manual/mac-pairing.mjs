// Run on a developer Mac with Node 24 and the checkout's Orchestrator dependencies.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildDeviceServer } from '../../src/device-server.ts';
import { macPairingImage } from '../../src/mac-pairing-image.ts';

const run = promisify(execFile);
const owner = 'local-macos-test';
const osPath = '/usr/bin:/bin:/usr/sbin:/sbin';
const [release, option, ...extra] = process.argv.slice(2);
const candidate = release && basename(release) === 'Connect Neb.app';
if (process.platform !== 'darwin' || !release || (option && (option !== '--gui' || candidate)) || extra.length) {
  throw new Error('Usage on macOS: node --experimental-transform-types mac-pairing.mjs <release-directory> [--gui], or supply <Connect Neb.app> to check the signed CLI before packaging');
}

async function until(check, message, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= end) throw new Error(message);
    await delay(100);
  }
}

function inventory(server) {
  const devices = server.hub.list(owner);
  const device = devices[0];
  return { count: devices.length, online: device?.online ?? false, assets: device?.status?.shared_assets ?? null };
}

async function bundledCli(app, home, linkFile, server) {
  const node = join(app, 'Contents/Helpers/node');
  const cli = join(app, 'Contents/Resources/neb/dist/neb/cli.js');
  const env = {
    HOME: home, PATH: osPath, NEB_HOST: '127.0.0.1', NEB_PORT: '0',
    NEB_SHARING_FILE: join(home, 'sharing.json'), NEB_CONNECTOR_STATE_FILE: join(home, 'connector.json'),
    NEB_TOKEN_FILE: join(home, 'token'), NEB_DEVICE_NAME: 'Mac bundle test', NEB_UPDATE_URL: 'off', NEB_OPEN: 'false',
  };
  const version = (await run(node, ['--version'], { env })).stdout.trim();
  assert.match(version, /^v24[.]/);
  await run(node, [cli, 'configure', '--share', 'none', '--sharing-file', env.NEB_SHARING_FILE], { env, cwd: home });
  const daemon = spawn(node, [cli, '--pairing-link-file', linkFile, '--sharing-file', env.NEB_SHARING_FILE], {
    env, cwd: home, stdio: 'ignore',
  });
  let exit, launchError;
  daemon.on('exit', (code, signal) => { exit = { code, signal }; });
  daemon.on('error', error => { launchError = error; });
  try {
    await until(() => {
      if (launchError) throw launchError;
      if (exit) throw new Error('Bundled daemon exited before pairing (' + (exit.signal ?? exit.code) + ')');
      const state = inventory(server);
      return state.count === 1 && state.online && Array.isArray(state.assets);
    }, 'Timed out waiting for the bundled CLI to enroll');
    const [device] = server.hub.list(owner);
    assert.deepEqual(device.status.shared_assets, []);
    assert.deepEqual(device.status.tools, ['get_session']);
    assert.equal(device.status.desktop_available, false);
    assert.equal(device.status.shell_available, false);
    assert.equal(device.status.files_available, false);
    console.log('Bundled Node ' + version + ' paired over loopback and advertised only get_session.');
  } finally {
    if (daemon.pid && !exit) {
      daemon.kill('SIGTERM');
      try { await until(() => exit, 'Neb did not stop after SIGTERM', 10_000); }
      catch (error) {
        daemon.kill('SIGKILL');
        await until(() => exit, 'Neb cleanup failed');
        throw error;
      }
    }
  }
  await until(() => !inventory(server).online, 'Orchestrator did not observe the disconnection');
  console.log('The registry observed the daemon disconnect.');
}

async function nativeWindow(app, home, origin, server, work) {
  const status = join(work, 'registry-status.json');
  async function publish() {
    await writeFile(status + '.tmp', JSON.stringify(inventory(server)), { mode: 0o600 });
    await rename(status + '.tmp', status);
  }
  await publish();
  const script = fileURLToPath(new URL('./mac-launch.swift', import.meta.url));
  const child = spawn('/usr/bin/xcrun', ['swift', script, app, home, origin, status], { stdio: 'inherit' });
  let finished;
  const result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error('GUI smoke exited with ' + (signal ?? code))));
  }).finally(() => { finished = true; });
  try {
    while (!finished) {
      await Promise.race([result, delay(150)]);
      await publish();
    }
    await result;
  } finally { if (!finished) child.kill('SIGTERM'); }
}

const work = await mkdtemp(join(tmpdir(), 'ozwell-mac-pairing-'));
const mount = join(work, 'mounted');
const home = join(work, 'home');
const image = join(work, 'Connect Neb.dmg');
let server, mounted = false;
try {
  await Promise.all([mkdir(mount), mkdir(home, { mode: 0o700 })]);
  server = await buildDeviceServer({ token: randomBytes(32).toString('base64url'), databasePath: join(work, 'registry.sqlite'), version: 'acceptance' });
  const origin = await server.app.listen({ host: '127.0.0.1', port: 0 });
  const { token } = server.store.issueEnrollment(owner, 5 * 60_000);
  const link = origin + '/pair/' + token;
  let app = resolve(release), pairing = link;
  if (!candidate) {
    const download = await macPairingImage(link, app);
    await pipeline(download.stream(), createWriteStream(image, { flags: 'wx', mode: 0o600 }));
    await run('/usr/bin/hdiutil', ['verify', '-quiet', image]);
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-quiet', '-mountpoint', mount, image]);
    mounted = true;
    app = join(mount, 'Connect Neb.app');
    pairing = (await readFile(join(mount, '.ozwell-pairing'), 'ascii')).trimEnd();
    if (pairing !== link) throw new Error('Mounted image did not contain the exact invitation');
    const helper = join(mount, '.ozwell-helpers/CuaDriver.app');
    const vendor = '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and identifier "com.trycua.driver" and certificate leaf[subject.OU] = "YCK386LBJ7" and info[CFBundleVersion] = "0.38.0"';
    await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', '--all-architectures', '-R', vendor, helper]);
    await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', app]);
  }
  await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', app]);
  await run('/usr/bin/codesign', ['--verify', '-R', '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists', app]);
  assert.deepEqual(inventory(server), { count: 0, online: false, assets: null });
  if (option === '--gui') await nativeWindow(app, home, origin, server, work);
  else {
    const keyFile = join(work, 'invitation');
    await writeFile(keyFile, pairing, { mode: 0o600, flag: 'wx' });
    await bundledCli(app, home, keyFile, server);
  }
  assert.equal(server.store.hasPendingEnrollment(token), false);
} finally {
  try { if (server) await server.app.close(); }
  finally {
    // A failed detach leaves the mount and its private folder available for inspection.
    if (mounted) await run('/usr/bin/hdiutil', ['detach', '-quiet', mount]);
    await rm(work, { recursive: true, force: true });
  }
}
