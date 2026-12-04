// /instances/:id/capabilities and /instances/:id/browser/cookies: owner-only access to a
// computer's browser cookie API, with cookie values kept out of the logs.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.ts';
import { InstanceClient } from '../src/instance-client.ts';
import type { Computer, Provider } from '../src/providers/types.ts';

const PSK = 'psk';
const COOKIE = 'synthetic-session-value-91c2';
const cookie = { name: 'db_session_id', value: COOKIE, domain: 'wc.example.com', path: '/webchart/' };

let inst: FastifyInstance, app: FastifyInstance, base: string;
let seen: Array<{ method: string; url: string; auth?: string; body?: any }> = [];
let instanceReply: { code: number; body: object } | null = null;
const logLines: string[] = [];
const computers = new Map<string, Computer>();

const provider: Provider = {
  scheme: 'memory',
  async list(owner) { return [...computers.values()].filter((c) => c.owner === owner); },
  async listAll() { return [...computers.values()]; },
  async get(id) { return computers.get(id) ?? null; },
  async create() { throw new Error('unused'); },
  async start(id) { return computers.get(id)!; },
  async destroy(id) { computers.delete(id); },
};

async function call(method: string, path: string, opts: { user?: string; psk?: string; body?: object } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${opts.psk ?? PSK}` };
  if (opts.user !== '') headers['x-ozwell-user-id'] = opts.user ?? 'alice';
  if (opts.body) headers['content-type'] = 'application/json';
  const r = await fetch(`${base}${path}`, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await r.text();
  return { status: r.status, cacheControl: r.headers.get('cache-control'), data: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  inst = Fastify();
  inst.all('/api/v1/*', async (req, reply) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: req.body });
    if (instanceReply) return reply.code(instanceReply.code).send(instanceReply.body);
    if (req.url === '/api/v1/capabilities') return { version: 't', features: { browser: { available: true } } };
    if (req.method === 'PUT') return { ...(req.body as object), host_only: true };
    return { deleted: [cookie] };
  });
  await inst.listen({ port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${(inst.server.address() as any).port}`;
  computers.set('ozc-alice', { id: 'ozc-alice', owner: 'alice', status: 'running', stopped: false, internalUrl: url, token: 'inst-token' });
  computers.set('ozc-bob', { id: 'ozc-bob', owner: 'bob', status: 'running', stopped: false, internalUrl: url, token: 'inst-token' });
  computers.set('ozc-asleep', { id: 'ozc-asleep', owner: 'alice', status: 'exited', stopped: true });

  app = await buildServer({
    provider, catalog: [], client: new InstanceClient(), version: 't', psk: PSK, readyTimeoutMs: 1000, cache: null,
    logger: { level: 'info', stream: { write: (s: string) => { logLines.push(s); } } },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as any).port}`;
});
afterAll(async () => { await app.close(); await inst.close(); });
beforeEach(() => { seen = []; instanceReply = null; });

describe('browser cookie routes', () => {
  it('forwards set, delete and capabilities to the owner\'s computer with its token', async () => {
    const caps = await call('GET', '/instances/ozc-alice/capabilities');
    expect(caps.data.features.browser.available).toBe(true);

    const set = await call('PUT', '/instances/ozc-alice/browser/cookies', { body: cookie });
    expect(set.status).toBe(200);
    expect(set.cacheControl).toBe('no-store');
    expect(set.data).toMatchObject({ name: 'db_session_id', value: COOKIE, host_only: true });

    const del = await call('DELETE', '/instances/ozc-alice/browser/cookies?name=db_session_id&domain=wc.example.com&path=%2Fwebchart%2F');
    expect(del.data.deleted).toHaveLength(1);

    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /api/v1/capabilities',
      'PUT /api/v1/browser/cookies',
      'DELETE /api/v1/browser/cookies?name=db_session_id&domain=wc.example.com&path=%2Fwebchart%2F',
    ]);
    expect(seen.every((r) => r.auth === 'Bearer inst-token')).toBe(true);
    expect(seen[1].body).toEqual(cookie);
  });

  it('requires the PSK and the user header', async () => {
    expect((await call('GET', '/instances/ozc-alice/capabilities', { psk: 'wrong' })).status).toBe(401);
    expect((await call('GET', '/instances/ozc-alice/capabilities', { user: '' })).status).toBe(400);
    expect(seen).toHaveLength(0);
  });

  it('hides other users\' and unknown computers, and refuses stopped ones', async () => {
    expect((await call('PUT', '/instances/ozc-bob/browser/cookies', { body: cookie })).data.error.reason).toBe('target_unavailable');
    expect((await call('PUT', '/instances/nope/browser/cookies', { body: cookie })).status).toBe(404);
    const asleep = await call('PUT', '/instances/ozc-asleep/browser/cookies', { body: cookie });
    expect(asleep.status).toBe(409);
    expect(asleep.data.error.reason).toBe('computer_stopped');
    expect(seen).toHaveLength(0);
  });

  it('requires name, domain and path to delete, and passes an empty path to the computer', async () => {
    const r = await call('DELETE', '/instances/ozc-alice/browser/cookies?name=db_session_id&domain=wc.example.com');
    expect(r.status).toBe(400);
    expect(seen).toHaveLength(0);

    instanceReply = { code: 400, body: { error: { reason: 'invalid_request', message: 'path must start with "/"' } } };
    const empty = await call('DELETE', '/instances/ozc-alice/browser/cookies?name=db_session_id&domain=wc.example.com&path=');
    expect(empty.status).toBe(400);
    expect(seen.map((s) => s.url)).toEqual(['/api/v1/browser/cookies?name=db_session_id&domain=wc.example.com&path=']);
  });

  it('passes the computer\'s errors through unchanged', async () => {
    instanceReply = { code: 403, body: { error: { reason: 'permission_denied', message: 'browser cookies are disabled' } } };
    const r = await call('PUT', '/instances/ozc-alice/browser/cookies', { body: cookie });
    expect(r.status).toBe(403);
    expect(r.data.error).toEqual({ reason: 'permission_denied', message: 'browser cookies are disabled' });

    instanceReply = { code: 501, body: { error: { reason: 'feature_unsupported', message: 'the browser bridge is not running', feature: 'browser' } } };
    const unsupported = await call('PUT', '/instances/ozc-alice/browser/cookies', { body: cookie });
    expect(unsupported.status).toBe(501);
    expect(unsupported.data.error).toEqual({ reason: 'feature_unsupported', message: 'the browser bridge is not running', feature: 'browser' });

    instanceReply = { code: 404, body: { error: { reason: 'target_unavailable', message: 'Chromium is not running' } } };
    expect((await call('PUT', '/instances/ozc-alice/browser/cookies', { body: cookie })).data.error.reason).toBe('target_unavailable');
  });

  it('never logs cookie values', async () => {
    await call('PUT', '/instances/ozc-alice/browser/cookies', { body: cookie });
    await call('DELETE', '/instances/ozc-alice/browser/cookies?name=db_session_id&domain=wc.example.com&path=%2Fwebchart%2F');
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join('\n')).not.toContain(COOKIE);
  });
});
