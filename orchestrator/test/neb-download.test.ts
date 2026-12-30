import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { DeviceHub } from '../src/device-hub.ts';
import { DeviceStore } from '../src/device-store.ts';
import { isDownloadRoute, registerNebDownloads } from '../src/neb-download.ts';
import { identity } from './connector.ts';

it('only serves a configured package to signed-in users or pending invitations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'neb-download-'));
  const file = join(dir, 'test.tgz'), archive = gzipSync('fixture');
  const origin = 'https://relay.example', app = Fastify();
  let now = Date.now();
  const hub = new DeviceHub(await DeviceStore.open(':memory:', () => now));
  const opts = { ORCHESTRATOR_NEB_PACKAGE_PATH: file, ORCHESTRATOR_NEB_PACKAGE_SHA256: createHash('sha256').update(archive).digest('hex') };
  try {
    expect(registerNebDownloads(app, hub, origin, {})).toBe(false);
    expect(isDownloadRoute('/pair/:token/neb.tgz')).toBe(true);
    expect(isDownloadRoute('/pair/:token/:file')).toBe(true);
    writeFileSync(file, archive);
    expect(() => registerNebDownloads(app, hub, "https://example.org'foo", opts)).toThrow('origin');
    expect(() => registerNebDownloads(app, hub, origin, { ...opts, ORCHESTRATOR_NEB_PACKAGE_SHA256: 'bad' })).toThrow('SHA-256');
    expect(registerNebDownloads(app, hub, origin, opts)).toBe(true);
    writeFileSync(file, gzipSync('unexpected replacement'));
    const url = '/downloads/neb.tgz', id = randomBytes(32).toString('base64url');
    const headers = { cookie: 'oz_session=' + id };
    expect((await app.inject(url)).statusCode).toBe(401);
    await hub.store.putSession('session:' + id, { user: 'alice' }, now + 1000);
    expect((await app.inject({ url, headers })).rawPayload).toEqual(archive);
    const { token } = await hub.store.issueEnrollment('alice');
    const link = '/pair/' + token;
    const script = await app.inject({ url: link, headers: { host: 'untrusted.example' } });
    expect(script.headers['content-disposition']).toContain('connect-neb.sh');
    expect(script.body).toContain('url = "' + origin + link + '/neb.tgz"');
    expect(script.body).toContain('--pairing-link-file ./pairing.txt');
    if (process.platform !== 'win32') execFileSync('sh', ['-n'], { input: script.body });
    const head = await app.inject({ method: 'HEAD', url: link + '/neb.tgz' });
    expect(head.headers['content-length']).toBe(String(archive.length));
    expect(head.body).toBe('');
    const get = await app.inject(link + '/neb.tgz');
    expect(get.rawPayload).toEqual(archive);
    expect(get.headers['cache-control']).toContain('no-store');
    expect(get.headers['referrer-policy']).toBe('no-referrer');
    await hub.store.enroll(token, identity().publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'Test computer');
    expect((await app.inject(link)).statusCode).toBe(410);
    expect((await app.inject(link + '/neb.tgz')).statusCode).toBe(410);
    const pending = await hub.store.issueEnrollment('alice', 1000);
    now += 1001;
    expect((await app.inject('/pair/' + pending.token + '/neb.tgz')).statusCode).toBe(410);
    expect((await app.inject({ url, headers })).statusCode).toBe(401);
  } finally {
    await app.close();
    await hub.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('serves only installed platform downloads behind a valid one-time setup link', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'neb-native-'));
  const file = join(dir, 'test.tgz'), module = join(dir, 'pilot.mjs');
  const origin = 'https://relay.example', hub = new DeviceHub(await DeviceStore.open(':memory:'));
  writeFileSync(file, gzipSync('test'));
  writeFileSync(module, `
    import { Readable } from 'node:stream';
    export async function installedDownloads() { return [{ route: 'macos', label: 'macOS (.dmg)' }]; }
    export async function pairingInstaller(link, target) {
      const bytes = Buffer.from(link);
      return { filename: 'neb.dmg', contentType: 'application/octet-stream', length: bytes.length, stream: () => Readable.from([bytes]) };
    }
  `);
  const { buildServer } = await import('../src/server.ts');
  const app = await buildServer({ devices: hub, publicUrl: origin, psk: 'fixture', version: 'test',
    deviceEnv: { ORCHESTRATOR_NEB_PACKAGE_PATH: file, ORCHESTRATOR_NEB_INSTALLER_DIR: dir, ORCHESTRATOR_NEB_INSTALLER_MODULE: module } });
  try {
    const { token } = await hub.store.issueEnrollment('fixture');
    const link = '/pair/' + token;
    const r = await app.inject(link + '/macos');
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe(origin + link);
    expect((await app.inject(link + '/windows')).statusCode).toBe(404);
    expect((await app.inject('/pair/missing/macos')).statusCode).toBe(410);
    expect((await app.inject(link + '/neb.tgz')).rawPayload).toEqual(gzipSync('test'));
    await hub.store.enroll(token, identity().publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'Mac');
    expect((await app.inject(link + '/macos')).statusCode).toBe(410);
  } finally { await app.close(); rmSync(dir, { recursive: true, force: true }); }
});
