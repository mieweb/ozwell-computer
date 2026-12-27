import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDeviceServer } from '../src/device-server.ts';
import { createBrowserOidc, type BrowserOidcOptions } from '../src/browser-oidc.ts';

const issuer = 'https://identity.example/application/o/ozwell/';
const publicOrigin = 'https://control.example';
const clientId = 'browser-client';
const clientSecret = 'test-client-secret';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ecKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const flowCookie = '__Host-ozwell-oidc-flow';
const sessionCookie = '__Host-ozwell-session';

function fixture(options: Partial<BrowserOidcOptions> = {}) {
  const app = Fastify();
  const auth = createBrowserOidc(publicOrigin, { issuer, clientId, clientSecret, ...options });
  auth.register(app);
  const authServer = options.issuer ?? issuer;
  const algorithm = options.idTokenSignedResponseAlg ?? 'RS256';
  const signingKeys = algorithm === 'ES256' ? ecKeys : keys;
  const jwk = { ...signingKeys.publicKey.export({ format: 'jwk' }), alg: algorithm, kid: 'signing', use: 'sig' };
  const discovery = new URL(`${authServer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  const metadata = {
    issuer: authServer, authorization_endpoint: 'https://identity.example/authorize',
    token_endpoint: 'https://identity.example/token', jwks_uri: 'https://identity.example/jwks',
    response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: [algorithm],
  };
  const fake = { nonce: '', claims: {} as Record<string, unknown>, corruptSignature: false, discoveryUnavailable: false };
  const exchanges: { authorization: string | null; body: URLSearchParams }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url === discovery.href) return Response.json(metadata, { status: fake.discoveryUnavailable ? 503 : 200 });
    if (url === metadata.jwks_uri) return Response.json({ keys: [jwk] });
    if (url !== metadata.token_endpoint) throw new Error('unexpected endpoint');
    const body = new URLSearchParams(String(init?.body));
    exchanges.push({ authorization: new Headers(init?.headers).get('authorization'), body });
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: authServer, sub: 'subject-123', aud: clientId, nonce: fake.nonce,
      exp: now + 3600, iat: now, preferred_username: 'Operator', ...fake.claims };
    const header = { alg: algorithm, kid: 'signing' };
    const signingInput = [header, claims].map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
    const signature = sign('sha256', Buffer.from(signingInput), { key: signingKeys.privateKey, dsaEncoding: 'ieee-p1363' });
    if (fake.corruptSignature) signature[0] ^= 0xff;
    return Response.json({ access_token: 'private-access-token', token_type: 'Bearer',
      id_token: `${signingInput}.${signature.toString('base64url')}` });
  });
  vi.stubGlobal('fetch', fetch);
  async function login(returnTo = '/', server: FastifyInstance = app) {
    const res = await server.inject({ url: '/auth/login', query: { returnTo }, headers: { host: 'untrusted.example' } });
    expect(res.statusCode).toBe(303);
    const location = new URL(res.headers.location!);
    fake.nonce = location.searchParams.get('nonce')!;
    const flow = res.cookies.find(c => c.name === flowCookie)!;
    const cookieHeader = `${flow.name}=${flow.value}`;
    const callback = (query = `code=test-code&state=${location.searchParams.get('state')}`, cookies = cookieHeader) =>
      server.inject({ url: `/auth/callback?${query}`, headers: { host: 'untrusted.example', cookie: cookies } });
    return { res, location, flow, cookieHeader, callback };
  }
  return { app, auth, login, exchanges, fake, fetch, metadata };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('browser OIDC authorization code flow', () => {
  it('discovers the issuer, verifies signed identity and PKCE, and revokes the browser session at sign-out', async () => {
    const { auth, app, login, exchanges, fetch, metadata } = fixture();
    const { res, location, flow, callback } = await login('/downloads/neb.tgz');
    expect(location.origin + location.pathname).toBe(metadata.authorization_endpoint);
    const params = location.searchParams;
    expect(Object.fromEntries(params)).toMatchObject({ redirect_uri: publicOrigin + '/auth/callback', client_id: clientId,
      response_type: 'code', code_challenge_method: 'S256', scope: 'openid profile' });
    expect(params.get('state')).toBeTruthy();
    expect(params.get('nonce')).toBeTruthy();
    expect(flow).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: 600 });
    expect(flow.value).not.toBe(params.get('state'));
    expect(res.headers['cache-control']).toContain('no-store');
    const grant = await callback();
    expect(grant.statusCode).toBe(303);
    expect(grant.headers.location).toBe('/downloads/neb.tgz');
    expect(grant.headers['referrer-policy']).toBe('no-referrer');
    expect(fetch.mock.calls.some(([input]) => String(input) === metadata.jwks_uri)).toBe(true);
    const [exchange] = exchanges;
    expect(exchange.authorization).toMatch(/^Basic /);
    expect(decodeURIComponent(Buffer.from(exchange.authorization!.slice(6), 'base64').toString())).toBe(`${clientId}:${clientSecret}`);
    expect(exchange.body.get('redirect_uri')).toBe(publicOrigin + '/auth/callback');
    expect(createHash('sha256').update(exchange.body.get('code_verifier')!).digest('base64url')).toBe(params.get('code_challenge'));
    expect(grant.cookies.find(c => c.name === flowCookie)?.maxAge).toBe(0);
    const session = grant.cookies.find(c => c.name === sessionCookie)!;
    expect(session).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });
    expect(session.maxAge).toBeLessThanOrEqual(3600);
    expect(session.value).toMatch(/^[\w-]{43}$/);
    const cookie = `${sessionCookie}=${session.value}`;
    expect(auth.session(cookie)).toEqual({ issuer, subject: 'subject-123', displayName: 'Operator' });
    expect(auth.session(`${cookie}; ${cookie}`)).toBeNull();
    expect(auth.session(`${sessionCookie}=${'x'.repeat(43)}`)).toBeNull();
    for (const origin of [undefined, 'https://unrelated.example']) {
      const denied = await app.inject({ method: 'POST', url: '/auth/logout', headers: origin ? { cookie, origin } : { cookie } });
      expect(denied.statusCode).toBe(403);
      expect(auth.session(cookie)?.subject).toBe('subject-123');
    }
    const logout = await app.inject({ method: 'POST', url: '/auth/logout', headers: { origin: publicOrigin, cookie, 'content-type': 'text/plain' }, payload: '' });
    expect(logout.statusCode).toBe(200);
    expect(logout.cookies.every(c => c.maxAge === 0)).toBe(true);
    expect(auth.session(cookie)).toBeNull();
    await app.close();
  });

  it('binds state to its browser, consumes each exchange once and only returns to local paths', async () => {
    const { app, login, exchanges } = fixture();
    const { callback, location } = await login('//unrelated.example');
    const state = location.searchParams.get('state');
    expect((await callback('code=test&state=wrong')).statusCode).toBe(401);
    expect((await callback(`code=test&state=${state}&state=${state}`)).statusCode).toBe(401);
    expect((await callback(undefined, '')).statusCode).toBe(401);
    const responses = await Promise.all([callback(), callback()]);
    expect(responses.map(r => r.statusCode).sort()).toEqual([303, 401]);
    expect(exchanges).toHaveLength(1);
    expect(responses.find(r => r.statusCode === 303)?.headers.location).toBe('/');
    await app.close();
  });

  it.each(['bad signature', 'wrong issuer', 'wrong nonce', 'wrong audience', 'multiple audiences without azp', 'wrong azp', 'expired', 'empty subject', 'non-ASCII subject'])('rejects an ID token with %s', async issue => {
    const { app, fake, login } = fixture();
    const { callback } = await login();
    const edits: Record<string, Record<string, unknown>> = { 'wrong issuer': { iss: 'https://other.example' },
      'wrong nonce': { nonce: 'wrong' }, 'wrong audience': { aud: 'wrong' }, 'multiple audiences without azp': { aud: [clientId, 'other-client'] }, 'wrong azp': { azp: 'wrong' },
      expired: { exp: Math.floor(Date.now() / 1000) - 2 }, 'empty subject': { sub: '' }, 'non-ASCII subject': { sub: 'user\u00e9' } };
    fake.claims = edits[issue] ?? {};
    fake.corruptSignature = issue === 'bad signature';
    const result = await callback();
    expect(result.statusCode).toBe(401);
    expect(result.cookies.some(c => c.name === sessionCookie)).toBe(false);
    expect((await callback()).statusCode).toBe(401);
    await app.close();
  });

  it('consumes a provider cancellation, keeps provider errors private, and falls back from unsafe display text', async () => {
    const { auth, app, fake, login, exchanges } = fixture();
    const denied = await login();
    const response = await denied.callback(`state=${denied.location.searchParams.get('state')}&error=access_denied&error_description=private-provider-message`);
    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain('private-provider-message');
    expect(exchanges).toHaveLength(0);
    expect((await denied.callback()).statusCode).toBe(401);
    const { callback } = await login();
    fake.claims = { preferred_username: 'name\u202e', name: 'Full name', sub: ' opaque subject ' };
    const grant = await callback();
    const session = grant.cookies.find(c => c.name === sessionCookie)!;
    expect(auth.session(`${session.name}=${session.value}`)).toEqual({ issuer, subject: ' opaque subject ', displayName: 'Full name' });
    await app.close();
  });

  it('expires pending flows and signed-in sessions on the server', async () => {
    const { app, auth, login } = fixture();
    const pending = await login();
    const { callback } = await login();
    const result = await callback();
    const session = result.cookies.find(c => c.name === sessionCookie)!;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 601_000);
    expect((await pending.callback()).statusCode).toBe(401);
    vi.spyOn(Date, 'now').mockReturnValue(now + 3601_000);
    expect(auth.session(`${sessionCookie}=${session.value}`)).toBeNull();
    await app.close();
  });

  it.each(['none', 'client_secret_post'] as const)('supports a generic issuer with %s client authentication', async method => {
    const { app, login, exchanges } = fixture({ issuer: 'https://identity.example', clientSecret: method === 'none' ? undefined : clientSecret, tokenEndpointAuthMethod: method });
    const { callback } = await login();
    expect((await callback()).statusCode).toBe(303);
    expect(exchanges[0].authorization).toBeNull();
    expect(exchanges[0].body.get('client_id')).toBe(clientId);
    expect(exchanges[0].body.get('client_secret')).toBe(method === 'none' ? null : clientSecret);
    await app.close();
  });

  it('uses the full device server to sign into the owner catalog and protects management and MCP access', async () => {
    const browserOidc = { issuer, clientId, clientSecret, idTokenSignedResponseAlg: 'ES256' };
    const { login, app: providerHarness } = fixture(browserOidc);
    const { app, store } = await buildDeviceServer({ token: 'management-key', databasePath: ':memory:', publicUrl: publicOrigin, browserOidc, version: 'test', nebNpmPairingAvailable: true });
    const owner = store.resolveOidcOwner(issuer, 'subject-123');
    for (const [id, name] of [[owner, 'My desktop'], ['another owner', 'Private desktop']]) {
      const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
      store.enroll(store.issueEnrollment(id).token, key, name);
    }
    const landing = await app.inject('/');
    expect(landing.statusCode).toBe(200);
    expect(landing.body).toContain('href="/auth/login"');
    const { callback } = await login('/', app);
    const grant = await callback();
    expect(grant.statusCode).toBe(303);
    const session = grant.cookies.find(c => c.name === sessionCookie)!;
    const cookie = `${session.name}=${session.value}`;
    const home = await app.inject({ url: '/', headers: { cookie } });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('My desktop');
    expect(home.body).not.toContain('Private desktop');
    expect(home.body).toContain('/auth/logout');
    const paired = await app.inject({ method: 'POST', url: '/devices/pair', headers: { cookie, origin: publicOrigin, 'x-ozwell-user-id': 'another owner' } });
    expect(paired.statusCode).toBe(200);
    const token = /\/pair\/([A-Za-z0-9_-]{43})/.exec(paired.body)?.[1];
    const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const enrollment = await app.inject({ method: 'POST', url: '/device/v1/enroll', payload: { name: 'Paired laptop', token, public_key: key } });
    expect(enrollment.statusCode).toBe(200);
    expect(store.get(enrollment.json().device_id)?.owner).toBe(owner);
    expect((await app.inject({ url: '/api/v1/devices', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/mcp', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie, origin: publicOrigin } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/', headers: { cookie } })).body).toBe(landing.body);
    expect((await app.inject({ method: 'POST', url: '/devices/pair', headers: { cookie, origin: publicOrigin } })).statusCode).toBe(401);
    await app.close();
    await providerHarness.close();
  });

  it('requires HTTPS configuration and the exact issuer in discovery, and retries after failed discovery', async () => {
    expect(() => createBrowserOidc('http://control.example', { issuer, clientId })).toThrow();
    expect(() => createBrowserOidc(publicOrigin, { issuer: 'http://identity.example', clientId })).toThrow();
    for (const idTokenSignedResponseAlg of ['none', 'HS256'])
      expect(() => createBrowserOidc(publicOrigin, { issuer, clientId, idTokenSignedResponseAlg })).toThrow();
    const { app, fake, metadata } = fixture();
    fake.discoveryUnavailable = true;
    expect((await app.inject('/auth/login')).statusCode).toBe(503);
    fake.discoveryUnavailable = false;
    metadata.issuer = 'https://unexpected.example';
    expect((await app.inject('/auth/login')).statusCode).toBe(503);
    metadata.issuer = issuer;
    expect((await app.inject('/auth/login')).statusCode).toBe(303);
    await app.close();
  });
});
