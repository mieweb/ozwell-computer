import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyReply } from 'fastify';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { registerOidc } from '../src/device-oidc.ts';
import { DeviceStore } from '../src/device-store.ts';

const origin = 'https://control.example';
const issuer = 'https://identity.example/application/o/control/';
const client = 'browser-client';
const env = { ORCHESTRATOR_OIDC_ISSUER: issuer, ORCHESTRATOR_OIDC_CLIENT_ID: client,
  ORCHESTRATOR_OIDC_CLIENT_SECRET: 'test-secret', ORCHESTRATOR_OIDC_ID_TOKEN_SIGNED_RESPONSE_ALG: 'ES256' };
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = { ...keys.publicKey.export({ format: 'jwk' }), alg: 'ES256', kid: 'signing', use: 'sig' };

afterEach(() => vi.unstubAllGlobals());

async function fixture(url = ':memory:', overrides: NodeJS.ProcessEnv = {}) {
  const subject = randomUUID(), expires = Math.floor(Date.now() / 1000) + 300;
  const provider = { nonce: '', claims: {} as Record<string, unknown>, corrupt: false, offline: false };
  const exchanges: { authorization: string | null; body: URLSearchParams }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (endpoint === issuer + '.well-known/openid-configuration') return Response.json({
      issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'token', jwks_uri: issuer + 'jwks',
      response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['ES256'],
    }, { status: provider.offline ? 503 : 200 });
    if (endpoint === issuer + 'jwks') return Response.json({ keys: [jwk] });
    if (endpoint !== issuer + 'token') throw new Error('unexpected endpoint');
    exchanges.push({ authorization: new Headers(init?.headers).get('authorization'), body: new URLSearchParams(String(init?.body)) });
    const claims = { iss: issuer, sub: subject, aud: client, nonce: provider.nonce,
      exp: expires, iat: Math.floor(Date.now() / 1000), ...provider.claims };
    const inputJwt = [{ alg: jwk.alg, kid: jwk.kid }, claims].map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
    const signature = sign('sha256', Buffer.from(inputJwt), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' });
    if (provider.corrupt) signature[0] ^= 1;
    return Response.json({ access_token: 'private-token', token_type: 'Bearer', id_token: inputJwt + '.' + signature.toString('base64url') });
  });
  const a = await DeviceStore.open(url);
  onTestFinished(() => a.close());
  const b = url === ':memory:' ? a : await DeviceStore.open(url);
  if (a !== b) onTestFinished(() => b.close());
  const login = vi.fn(async (reply: FastifyReply, _owner: string, _expires?: number) => { reply.header('set-cookie', 'session=success'); });
  const apps = [a, b].map(store => {
    const app = Fastify();
    onTestFinished(async () => { await app.close(); });
    expect(registerOidc(app, store, origin, login, { ...env, ...overrides })).toBe(true);
    return app;
  });
  async function start(url = '/auth/oidc') {
    const response = await apps[0].inject({ url, headers: { host: 'untrusted.example' } });
    expect(response.statusCode).toBe(303);
    const params = new URL(response.headers.location!).searchParams;
    provider.nonce = params.get('nonce')!;
    const flow = response.cookies[0];
    const cookie = flow.name + '=' + flow.value;
    const callback = (state = params.get('state'), value = cookie, app = apps[1]) =>
      app.inject({ url: '/auth/callback?code=test-code&state=' + state, headers: { cookie: value, host: 'untrusted.example' } });
    return { response, params, flow, cookie, callback };
  }
  return { apps, start, subject, expires, login, exchanges, provider, a };
}

const backends: [string, string][] = [['SQLite', ':memory:']];
if (process.env.TEST_POSTGRES_URL) backends.push(['PostgreSQL', process.env.TEST_POSTGRES_URL]);
if (process.env.TEST_CHIMERA_URL) backends.push(['ChimeraDB', process.env.TEST_CHIMERA_URL]);

it.each(backends)('binds the callback to its browser and issues one session across replicas on %s', async (_, url) => {
  const { apps, start, subject, expires, login, exchanges, a } = await fixture(url);
  const owner = await a.resolveOidcOwner(issuer, subject);
  const { response, params, flow, cookie, callback } = await start();
  expect(Object.fromEntries(params)).toMatchObject({ response_type: 'code', redirect_uri: origin + '/auth/callback',
    client_id: client, code_challenge_method: 'S256', scope: 'openid' });
  expect(flow).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: 600 });
  expect(flow.value).not.toBe(params.get('state'));
  expect(response.headers['cache-control']).toContain('no-store');
  expect((await callback('wrong')).statusCode).toBe(401);
  expect((await callback(params.get('state') + '&state=other')).statusCode).toBe(401);
  expect((await callback(undefined, '')).statusCode).toBe(401);
  expect((await callback(undefined, cookie + '; ' + cookie)).statusCode).toBe(401);
  const results = await Promise.all([callback(), callback(undefined, cookie, apps[0])]);
  expect(results.map(r => r.statusCode).sort()).toEqual([303, 401]);
  expect(exchanges).toHaveLength(1);
  expect(exchanges[0].authorization).toMatch(/^Basic /);
  expect(exchanges[0].body.get('redirect_uri')).toBe(origin + '/auth/callback');
  expect(createHash('sha256').update(exchanges[0].body.get('code_verifier')!).digest('base64url')).toBe(params.get('code_challenge'));
  const accepted = results.find(r => r.statusCode === 303)!;
  expect(accepted.headers.location).toBe('/');
  expect(accepted.headers['referrer-policy']).toBe('no-referrer');
  expect(accepted.cookies).toMatchObject([{ name: flow.name, maxAge: 0 }, { name: 'session', value: 'success' }]);
  expect(login).toHaveBeenCalledExactlyOnceWith(expect.anything(), owner, expires * 1000);
});

it.each([{ iss: 'https://other.example' }, { nonce: 'wrong' }, { aud: 'other' }, { aud: [client, 'other'] },
  { azp: 'other' }, { exp: 1 }, { sub: '' }, { sub: 'invalid☺' }, { corrupt: true }])('rejects bad identity %j without leaking tokens', async edits => {
  const { start, provider, login, exchanges } = await fixture();
  const { callback } = await start();
  provider.corrupt = 'corrupt' in edits;
  provider.claims = edits;
  const res = await callback();
  expect(res.statusCode).toBe(401);
  expect(res.body).not.toMatch(/private-token|test-code|test-secret/);
  expect((await callback()).statusCode).toBe(401);
  expect(exchanges).toHaveLength(1);
  expect(login).not.toHaveBeenCalled();
});

it('retains the pilot sign-in link and limits return destinations to the local download', async () => {
  const { start } = await fixture();
  for (const value of ['/downloads/neb.tgz', 'https://other.example/', '//other.example/downloads/neb.tgz']) {
    const { callback } = await start('/auth/login?returnTo=' + encodeURIComponent(value));
    expect((await callback()).headers.location).toBe(value === '/downloads/neb.tgz' ? value : '/');
  }
});

it('retries discovery after an outage and supports public clients', async () => {
  const { apps, start, provider, exchanges } = await fixture(':memory:', { ORCHESTRATOR_OIDC_CLIENT_SECRET: undefined });
  provider.offline = true;
  expect((await apps[0].inject('/auth/oidc')).statusCode).toBe(503);
  provider.offline = false;
  expect((await (await start()).callback()).statusCode).toBe(303);
  expect(exchanges[0].authorization).toBeNull();
  expect(exchanges[0].body.get('client_secret')).toBeNull();
});

it('uses the configured client secret file and POST authentication', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'device-oidc-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'secret');
  await writeFile(file, 'file-secret\r\n', { mode: 0o600 });
  const { start, exchanges } = await fixture(':memory:', { ORCHESTRATOR_OIDC_CLIENT_SECRET: undefined,
    ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE: file, ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD: 'client_secret_post' });
  expect((await (await start()).callback()).statusCode).toBe(303);
  expect(exchanges[0].authorization).toBeNull();
  expect(exchanges[0].body.get('client_secret')).toBe('file-secret');
});

it('registers no routes unless configured and rejects unsafe settings before discovery', async () => {
  const store = await DeviceStore.open(':memory:');
  const app = Fastify();
  onTestFinished(async () => { await app.close(); await store.close(); });
  const register = (options: NodeJS.ProcessEnv, base = origin) => registerOidc(app, store, base, async () => {}, options);
  expect(register({})).toBe(false);
  expect(() => register({ ORCHESTRATOR_OIDC_CLIENT_ID: client })).toThrow();
  expect(() => register(env, 'http://control.example')).toThrow();
  for (const overrides of [{ ORCHESTRATOR_OIDC_ISSUER: 'http://identity.example' }, { ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE: 'extra' },
    { ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD: 'none' }, { ORCHESTRATOR_OIDC_ID_TOKEN_SIGNED_RESPONSE_ALG: 'HS256' }])
    expect(() => register({ ...env, ...overrides })).toThrow();
  expect((await app.inject('/auth/oidc')).statusCode).toBe(404);
});
