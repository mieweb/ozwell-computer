import { createHash, generateKeyPairSync } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildDeviceServer, type DeviceServerOptions } from '../src/device-server.ts';

const options: DeviceServerOptions = {
  browserSessionCookie: '__Host-oauth2_proxy',
  publicUrl: 'https://orch.example',
  token: 'test',
  databasePath: ':memory:',
  version: '0.0.0-dev.pair.g1f0ccfceaef5',
  nebNpmPairingAvailable: true,
};
const cookie = '__Host-oauth2_proxy=session-ticket';
const fetchSession = vi.fn<typeof fetch>();

async function server(overrides: Partial<DeviceServerOptions> = {}) {
  const service = await buildDeviceServer({ ...options, ...overrides });
  onTestFinished(() => service.app.close());
  return service;
}

function expectOnboarding(html: string) {
  expect(html).toMatch(/<form method="post" action="\/devices\/pair"[^>]*>/);
  expect(html).toContain('>Add device</button>');
  expect(html).not.toMatch(/neb\.tgz|--enrollment-token-file/);
  expect(html).not.toContain('id="npx-command"');
  const links = Array.from(html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g), match => match[1]);
  const guides = [
    'docs/neb.md#macos',
    'docs/neb.md#windows',
    'docs/neb.md#linux',
    'docs/orchestrator.md#discover-targets-and-coordinate-agents',
    'docs/orchestrator.md#use-mcp-device-and-virtual-computer-catalogs',
  ];
  for (const guide of guides) expect(links).toContain('https://github.com/mieweb/ozwell-computer/blob/1f0ccfceaef5/' + guide);
}

describe('Orchestrator browser home', () => {
  beforeEach(() => {
    fetchSession.mockReset();
    vi.stubGlobal('fetch', fetchSession);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('lists devices owned by the verified subject and escapes display names', async () => {
    const { app, store } = await server();
    const ownerId = 'subject-<a&b>';
    for (const [owner, name] of [[ownerId, 'Mine <scope>'], ['subject-b', 'Private laptop']] as const) {
      const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
      store.enroll(store.issueEnrollment(owner).token, key, name);
    }
    fetchSession.mockResolvedValue(Response.json({ user: ownerId, preferredUsername: '<Alice & Co>' }));
    const response = await app.inject({ method: 'GET', url: '/', headers: {
      cookie, 'x-user': 'subject-b', 'x-ozwell-user-id': 'subject-b', 'x-preferred-username': 'Private Owner',
    } });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body).toContain('&lt;Alice &amp; Co&gt;');
    expect(response.body).toContain('subject-&lt;a&amp;b&gt;');
    expect(response.body).not.toContain(ownerId);
    for (const [example] of response.body.matchAll(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi)) {
      expect(example).not.toContain('subject-&lt;a&amp;b&gt;');
    }
    expectOnboarding(response.body);
    expect(response.body).toContain('Mine &lt;scope&gt;');
    expect(response.body).not.toContain('Mine <scope>');
    expect(response.body).not.toContain('Private laptop');
    expect(response.body).not.toContain('Private Owner');
    expect(response.body).not.toContain('subject-b');
    expect(response.body).not.toContain('session-ticket');
  });

  it('shows Add device and continues serving the existing authenticated package download', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ozwell-neb-download-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const nebPackagePath = join(dir, 'neb.tgz');
    const archive = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff]);
    await writeFile(nebPackagePath, archive);
    const { app } = await server({ nebPackagePath });
    fetchSession.mockImplementation(async () => Response.json({ user: 'subject-a' }));

    const home = await app.inject({ url: '/', headers: { cookie } });
    expectOnboarding(home.body);
    const url = '/downloads/neb.tgz';
    const download = await app.inject({ url, headers: { cookie } });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload).toEqual(archive);
    expect(download.headers['content-disposition']).toBe('attachment; filename="neb.tgz"');
    expect(download.headers['content-type']).toBe('application/gzip');
    expect(download.headers['cache-control']).toContain('no-store');
    const head = await app.inject({ method: 'HEAD', url, headers: { cookie } });
    expect(head.statusCode).toBe(200);
    expect(Number(head.headers['content-length'])).toBe(archive.length);
    expect(head.rawPayload.length).toBe(0);
    expect(fetchSession).toHaveBeenCalledTimes(3);
  });

  it('requires browser authentication before handling downloads even with management credentials', async () => {
    const { app } = await server({ nebPackagePath: '/absent/neb.tgz' });
    const url = '/downloads/neb.tgz';
    const headers = { authorization: 'Bearer test', 'x-user': 'subject-a', 'x-ozwell-user-id': 'subject-a' };
    expect((await app.inject({ url, headers })).statusCode).toBe(401);
    expect(fetchSession).not.toHaveBeenCalled();
    fetchSession.mockResolvedValue(new Response(null, { status: 401 }));
    const expired = await app.inject({ method: 'HEAD', url, headers: { ...headers, cookie } });
    expect(expired.statusCode).toBe(401);
    expect(expired.headers['content-disposition']).toBeUndefined();
    expect(fetchSession).toHaveBeenCalledTimes(1);
  });

  it('shows a public landing page to signed-out visitors and ignores asserted identity headers', async () => {
    const { app, store } = await server();
    const headers = { 'x-user': 'subject-a', 'x-ozwell-user-id': 'subject-a' };
    const issue = vi.spyOn(store, 'issueEnrollment');
    const missing = await app.inject({ method: 'GET', url: '/', headers });
    expect(missing.statusCode).toBe(200);
    expect(missing.headers.location).toBeUndefined();
    expect(missing.headers['cache-control']).toContain('no-store');
    expect(missing.headers.vary).toContain('Cookie');
    expect(missing.body).toContain('href="/oauth2/start?rd=%2F"');
    expect(missing.body).not.toContain('action="/devices/pair"');
    expect(fetchSession).not.toHaveBeenCalled();

    fetchSession.mockResolvedValue(new Response(null, { status: 401 }));
    const expired = await app.inject({ method: 'GET', url: '/', headers: { ...headers, cookie } });
    expect(expired.statusCode).toBe(200);
    expect(expired.body).toBe(missing.body);
    expect(fetchSession).toHaveBeenCalledTimes(1);
    expect(issue).not.toHaveBeenCalled();
  });

  it('pairs one new device to the signed-in proxy owner using a single-use, expiring credential', async () => {
    const { app, store } = await server();
    const owner = 'verified-proxy-owner';
    fetchSession.mockImplementation(async () => Response.json({ user: owner }));
    const headers = { cookie, origin: options.publicUrl!, 'x-ozwell-user-id': 'other-owner', 'content-type': 'text/plain' };
    const issue = vi.spyOn(store, 'issueEnrollment');
    const pair = await app.inject({ method: 'POST', url: '/devices/pair', headers, payload: '' });
    expect(pair.statusCode).toBe(200);
    expect(pair.headers['content-type']).toContain('text/html');
    expect(pair.headers['cache-control']).toContain('no-store');
    expect(pair.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(issue).toHaveBeenCalledExactlyOnceWith(owner, 180_000);
    const token = /\/pair\/([A-Za-z0-9_-]{43})/.exec(pair.body)?.[1];
    expect(token).toBe(issue.mock.results[0].value.token);
    expect(issue.mock.results[0].value.expires_at).toBeLessThanOrEqual(Date.now() + 180_000);
    const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const redeem = () => app.inject({ method: 'POST', url: '/device/v1/enroll', payload: { token, public_key: key, name: 'My laptop' } });
    const redeemed = await redeem();
    expect(redeemed.statusCode).toBe(200);
    expect(store.get(redeemed.json().device_id)?.owner).toBe(owner);
    expect((await redeem()).statusCode).toBe(401);
    const dashboard = await app.inject({ url: '/', headers: { cookie } });
    expect(dashboard.body).toContain('My laptop');
    expect(dashboard.body).not.toContain(token!);
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it('offers downloads first, copies the displayed commands, and requires a pending link for every setup file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ozwell-neb-pair-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const nebPackagePath = join(dir, 'neb.tgz');
    const archive = Buffer.from('test release artifact');
    await writeFile(nebPackagePath, archive);
    const macFixture = new URL('./fixtures/mac-image/', import.meta.url);
    await writeFile(join(dir, 'neb-macos.dmg'), gunzipSync(await readFile(new URL('neb-macos.dmg.gz', macFixture))));
    await copyFile(new URL('neb-macos-layout.json', macFixture), join(dir, 'neb-macos-layout.json'));
    for (const file of ['neb-windows-x64.exe', 'neb-linux-x64.sh', 'neb-windows-arm64.exe', 'neb-linux-arm64.sh'])
      await writeFile(join(dir, file), 'standalone test fixture');
    const logs: string[] = [];
    const { app, store } = await server({ nebPackagePath, nebInstallerDir: dir, logger: { stream: { write(line: string) { logs.push(line); } } } });
    fetchSession.mockImplementation(async () => Response.json({ user: 'private-owner-id', preferredUsername: 'Private Name' }));
    const page = await app.inject({ method: 'POST', url: '/devices/pair', headers: { cookie, origin: options.publicUrl! } });
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    const path = /href="(\/pair\/[A-Za-z0-9_-]{43})\/windows"/.exec(page.body)![1];
    const token = path.split('/').pop()!;
    const url = options.publicUrl + path;
    const downloads = [
      ['/windows', 'ozwell-neb-windows-x64.exe', 'application/octet-stream'],
      ['/windows-arm64', 'ozwell-neb-windows-arm64.exe', 'application/octet-stream'],
      ['/macos', 'ozwell-neb-macos.dmg', 'application/x-apple-diskimage'],
      ['/linux', 'ozwell-neb-linux-x64.sh', 'application/octet-stream'],
      ['/linux-arm64', 'ozwell-neb-linux-arm64.sh', 'application/octet-stream'],
    ] as const;
    for (const [suffix, filename] of downloads)
      expect(page.body).toContain(`href="${path}${suffix}" download="${filename}"`);
    expect(page.body.indexOf('ozwell-neb-windows-x64.exe')).toBeLessThan(page.body.indexOf('id="npx-command"'));
    expect(page.body).toContain('sh ./ozwell-neb-linux-x64.sh');
    expect(page.body).not.toMatch(/\.zip|extract the/i);
    expect(page.body).toContain(`npx ozwell neb &#39;${url}&#39;`);
    expect(page.body).toContain(`curl -fsS &#39;${url}&#39; | sh`);
    expect(page.body).toContain('href="/#devices">OK</a>');
    const script = /<script>([\s\S]+?)<\/script>/.exec(page.body)![1];
    expect(page.headers['content-security-policy']).toContain(`script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`);
    expect(page.body).not.toMatch(/private-owner-id|Private Name|<script src=/);

    const setupFiles = [...downloads,
      ['', 'connect-neb.sh', 'text/x-shellscript; charset=utf-8'],
      ['/neb.tgz', 'neb.tgz', 'application/gzip'],
    ] as const;
    for (const [file, filename, type] of setupFiles) {
      const response = await app.inject(path + file);
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toContain('no-store');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-type']).toBe(type);
      expect(response.headers['content-disposition']).toBe(`attachment; filename="${filename}"`);
      if (file === '/neb.tgz') expect(response.rawPayload).toEqual(archive);
      const head = await app.inject({ method: 'HEAD', url: path + file });
      expect(head.statusCode).toBe(200);
      expect(head.body).toBe('');
      expect(head.headers['content-length']).toBe(response.headers['content-length']);
    }
    expect(fetchSession).toHaveBeenCalledTimes(1);
    expect((await app.inject(path + '/other')).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: path + '/bad/extra' })).statusCode).toBe(401);
    expect((await app.inject('/pair/invalid-key/neb.tgz')).statusCode).toBe(410);
    const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    store.enroll(token, key, 'My device');
    for (const [file] of setupFiles) expect((await app.inject(path + file)).statusCode).toBe(410);
    expect(logs.join('')).not.toContain(token);
  });

  it('offers only installed binaries and supports a standalone-only server', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'neb-windows-only-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'neb-windows-x64.exe'), 'MZ-test-template');
    const { app } = await server({ nebInstallerDir: dir, nebNpmPairingAvailable: false });
    fetchSession.mockImplementation(async () => Response.json({ user: 'owner' }));
    const page = await app.inject({ method: 'POST', url: '/devices/pair', headers: { cookie, origin: options.publicUrl! } });
    const path = /href="(\/pair\/[A-Za-z0-9_-]{43})\/windows"/.exec(page.body)![1];
    expect(page.body).not.toMatch(/macOS \(\.dmg\)|linux-x64\.sh|npx-command/);
    expect((await app.inject(path + '/windows')).body).toContain(options.publicUrl + path);
    expect((await app.inject(path + '/linux')).statusCode).toBe(404);
    expect((await app.inject(path + '/neb.tgz')).statusCode).toBe(404);
  });

  it('uses the bundled CLI as the npm source when the public registry lacks pairing support', async () => {
    const { app } = await server({ nebPackagePath: '/test/neb.tgz', nebNpmPairingAvailable: false });
    fetchSession.mockImplementation(async () => Response.json({ user: 'owner' }));
    const page = await app.inject({ method: 'POST', url: '/devices/pair', headers: { cookie, origin: options.publicUrl! } });
    expect(page.body).toMatch(/npx --package=&#39;https:\/\/orch[.]example\/pair\/[\w-]{43}\/neb[.]tgz&#39; ozwell neb/);
  });

  it('does not offer an unavailable installer when neither CLI source is configured', async () => {
    const { app, store } = await server({ nebNpmPairingAvailable: false });
    const issue = vi.spyOn(store, 'issueEnrollment');
    fetchSession.mockImplementation(async () => Response.json({ user: 'owner' }));
    const home = await app.inject({ url: '/', headers: { cookie } });
    expect(home.body).toContain('enable device setup');
    expect(home.body).not.toContain('action="/devices/pair"');
    const unavailable = await app.inject({ method: 'POST', url: '/devices/pair', headers: { cookie, origin: options.publicUrl! } });
    expect(unavailable.statusCode).toBe(503);
    expect(issue).not.toHaveBeenCalled();
  });

  it('expires setup downloads on the same deadline as enrollment', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { app, store } = await server({ nebPackagePath: '/unused/neb.tgz' });
      const entry = store.issueEnrollment('owner', 1000);
      clock.mockReturnValue(entry.expires_at);
      const url = '/pair/' + entry.token;
      expect((await app.inject(url)).statusCode).toBe(410);
      expect((await app.inject(url + '/linux')).statusCode).toBe(410);
      expect((await app.inject(url + '/neb.tgz')).statusCode).toBe(410);
    } finally { clock.mockRestore(); }
  });

  it('requires a verified browser session, same origin and parameter-free POST to mint a key', async () => {
    const { app, store } = await server();
    const issue = vi.spyOn(store, 'issueEnrollment');
    const headers = { authorization: 'Bearer test', 'x-ozwell-user-id': 'other-owner', origin: options.publicUrl! };
    expect((await app.inject({ method: 'POST', url: '/devices/pair', headers })).statusCode).toBe(401);
    for (const origin of ['', 'null', 'https://unrelated.example']) {
      const denied = await app.inject({ method: 'POST', url: '/devices/pair', headers: { ...headers, cookie, origin } });
      expect(denied.statusCode).toBe(403);
    }
    expect(fetchSession).not.toHaveBeenCalled();
    fetchSession.mockImplementation(async () => Response.json({ user: 'verified-proxy-owner' }));
    const signed = { ...headers, cookie };
    for (const method of ['GET', 'HEAD'] as const) {
      expect((await app.inject({ method, url: '/devices/pair', headers: { cookie } })).statusCode).toBe(401);
    }
    expect((await app.inject({ method: 'POST', url: '/devices/pair?user=somebody', headers: signed })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/devices/pair', headers: signed, payload: { user: 'somebody' } })).statusCode).toBe(400);
    expect(issue).not.toHaveBeenCalled();
  });

  it('requires management credentials for the registry and MCP even with a valid browser session', async () => {
    const { app } = await server();
    fetchSession.mockImplementation(async () => Response.json({ user: 'subject-a' }));
    const headers = { cookie, 'x-ozwell-user-id': 'subject-a' };
    const home = await app.inject({ method: 'GET', url: '/', headers });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('No devices enrolled yet');
    expectOnboarding(home.body);
    expect((await app.inject({ method: 'GET', url: '/api/v1/devices', headers })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/mcp', headers })).statusCode).toBe(401);
    expect(fetchSession).toHaveBeenCalledTimes(1);
  });

  it('serves a public landing page without a login link when browser sessions are disabled', async () => {
    const { app } = await server({ browserSessionCookie: undefined });
    const reply = await app.inject({ method: 'GET', url: '/', headers: { cookie } });
    expect(reply.statusCode).toBe(200);
    expect(reply.headers['www-authenticate']).toBeUndefined();
    expect(reply.body).not.toMatch(/href="(?:\/auth\/login|\/oauth2\/start)/);
    expect(reply.body).not.toContain('action="/devices/pair"');
    expect((await app.inject({ method: 'POST', url: '/devices/pair', headers: { cookie } })).statusCode).toBe(401);
    expect(fetchSession).not.toHaveBeenCalled();
  });

  it('rejects browser session configuration without a fixed HTTPS origin', async () => {
    await expect(buildDeviceServer({ ...options, publicUrl: undefined })).rejects.toThrow(/HTTPS/);
    await expect(buildDeviceServer({ ...options, publicUrl: 'http://localhost' })).rejects.toThrow(/HTTPS/);
  });
});

describe('native OIDC browser routes', () => {
  const browserOidc = { issuer: 'https://id.example/oidc/', clientId: 'ozwell' };

  it('offers native sign-in on the public home and protects downloads without consulting the proxy', async () => {
    const { app } = await server({ browserOidc, nebPackagePath: '/absent/neb.tgz' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const headers = { cookie, 'x-ozwell-user-id': 'other', authorization: 'Bearer test' };
      for (const method of ['GET', 'HEAD'] as const) {
        const home = await app.inject({ method, url: '/', headers });
        expect(home.statusCode).toBe(200);
        expect(home.headers.location).toBeUndefined();
        expect(home.headers['cache-control']).toContain('no-store');
        if (method === 'GET') expect(home.body).toContain('href="/auth/login"');
        const download = await app.inject({ method, url: '/downloads/neb.tgz', headers });
        expect(download.statusCode).toBe(303);
        expect(download.headers.location).toBe('/auth/login?returnTo=%2Fdownloads%2Fneb.tgz');
        expect(download.headers['cache-control']).toContain('no-store');
        expect(download.headers['content-disposition']).toBeUndefined();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });

  it('handles the callback and logout locally and keeps management and device routes independent', async () => {
    const logs: string[] = [];
    const { app } = await server({ browserOidc, logger: { stream: { write(line: string) { logs.push(line); } } } });
    const callback = await app.inject({ url: '/auth/callback?code=sample-sensitive-code&state=sample-sensitive-state' });
    expect(callback.statusCode).toBe(401);
    expect(callback.headers['www-authenticate']).toBeUndefined();
    expect(callback.headers['referrer-policy']).toBe('no-referrer');
    expect(logs.join('')).not.toMatch(/sample-sensitive/);
    const logout = await app.inject({ method: 'POST', url: '/auth/logout', headers: { origin: 'https://other.example' } });
    expect(logout.statusCode).toBe(403);
    for (const url of ['/auth/unknown', '/api/v1/devices', '/mcp']) {
      const response = await app.inject({ url, headers: { cookie, 'x-ozwell-user-id': 'other' } });
      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
    }
    const list = await app.inject({ url: '/api/v1/devices', headers: { authorization: 'Bearer test', 'x-ozwell-user-id': 'owner' } });
    expect(list.statusCode).toBe(200);
    expect((await app.inject({ url: '/health' })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/device/v1/enroll', payload: {} })).statusCode).toBe(400);
  });

  it('rejects OIDC configuration without a fixed HTTPS public URL', async () => {
    for (const publicUrl of [undefined, 'http://localhost']) {
      await expect(server({ browserOidc, browserSessionCookie: undefined, publicUrl })).rejects.toThrow(/HTTPS/);
    }
  });
});
