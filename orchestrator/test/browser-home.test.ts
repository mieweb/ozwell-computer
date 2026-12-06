import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildDeviceServer, type DeviceServerOptions } from '../src/device-server.ts';

const options: DeviceServerOptions = {
  browserSessionCookie: '__Host-oauth2_proxy',
  publicUrl: 'https://orch.example',
  token: 'test',
  databasePath: ':memory:',
  version: 'test',
};
const cookie = '__Host-oauth2_proxy=session-ticket';
const fetchSession = vi.fn<typeof fetch>();

async function server(overrides: Partial<DeviceServerOptions> = {}) {
  const service = await buildDeviceServer({ ...options, ...overrides });
  onTestFinished(() => service.app.close());
  return service;
}

function expectOnboarding(html: string) {
  expect(html).toContain("--orchestrator 'https://orch.example'");
  expect(html).toContain('--enrollment-token-file');
  const links = Array.from(html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g), match => match[1]);
  const guides = [
    'docs/neb.md#macos',
    'docs/neb.md#windows',
    'docs/neb.md#linux',
    'docs/orchestrator.md#discover-targets-and-coordinate-agents',
    'docs/orchestrator.md#use-mcp-device-and-virtual-computer-catalogs',
  ];
  for (const guide of guides) expect(links.some(url => url.endsWith(guide)), guide).toBe(true);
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

  it('denies a missing or expired browser session even with identity headers', async () => {
    const { app } = await server();
    const headers = { 'x-user': 'subject-a', 'x-ozwell-user-id': 'subject-a' };
    const missing = await app.inject({ method: 'GET', url: '/', headers });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers['cache-control']).toContain('no-store');
    expect(fetchSession).not.toHaveBeenCalled();

    fetchSession.mockResolvedValue(new Response(null, { status: 401 }));
    const expired = await app.inject({ method: 'GET', url: '/', headers: { ...headers, cookie } });
    expect(expired.statusCode).toBe(401);
    expect(fetchSession).toHaveBeenCalledTimes(1);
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

  it('keeps the original bearer challenge when browser sessions are disabled', async () => {
    const { app } = await server({ browserSessionCookie: undefined });
    const reply = await app.inject({ method: 'GET', url: '/', headers: { cookie } });
    expect(reply.statusCode).toBe(401);
    expect(reply.headers['www-authenticate']).toBe('Bearer');
    expect(fetchSession).not.toHaveBeenCalled();
  });

  it('rejects browser session configuration without a fixed HTTPS origin', async () => {
    await expect(buildDeviceServer({ ...options, publicUrl: undefined })).rejects.toThrow(/HTTPS/);
    await expect(buildDeviceServer({ ...options, publicUrl: 'http://localhost' })).rejects.toThrow(/HTTPS/);
  });
});
