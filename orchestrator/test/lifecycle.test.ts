import { afterEach, describe, expect, it, vi } from 'vitest';
import { trace } from '@opentelemetry/api';
import Fastify from 'fastify';
import { createHash, createHmac } from 'node:crypto';
import { IdleController } from '../src/lifecycle.ts';
import { buildServer } from '../src/server.ts';
import { buildInternalServer } from '../src/internal-server.ts';
import { InstanceClient } from '../src/instance-client.ts';
import { Metrics } from '../src/metrics.ts';
import { viewerHost } from '../src/wake.ts';
import type { Computer, Provider } from '../src/providers/types.ts';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const LEASE_MS = 200;

/** A guest implementing the lifecycle API (src/routes/lifecycle.ts) and an in-memory provider. */
async function fixture() {
  const app = Fastify();
  let prepared = false;
  let healthy = true;
  let busy = false;
  let lastActivity = Date.now() - 10_000;
  const leases = new Map<string, number>();
  const calls: string[] = [];
  let failSave: 'before' | 'after' | undefined;
  let failResume = false;
  let restoreMissing = false;
  let saveWait: Promise<void> | undefined;
  const leased = () => [...leases.values()].some((until) => until > Date.now());
  const state = () => ({ last_activity_at: lastActivity, active_requests: 0, connections: 0, running_jobs: busy ? 1 : 0, busy, leases: leases.size, prepared, lease_id: prepared ? 'saved-reservation' : null });
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health') return;
    expect(req.headers.authorization).toBe(`Bearer ${computer.token}`);
    calls.push(`${req.method} ${req.url}`);
    // As src/lifecycle/admission.ts: lifecycle calls and update reads/checks pass while prepared.
    if (prepared && !req.url.startsWith('/api/v1/lifecycle') && req.url !== '/api/v1/update' && req.url !== '/api/v1/update/check') return reply.code(503).send();
  });
  app.get('/health', async (_req, reply) => reply.code(healthy ? 204 : 503).send());
  app.get('/api/v1/lifecycle', async () => state());
  app.post('/api/v1/lifecycle/prepare', async (req, reply) => {
    if (prepared) return reply.code(409).send({ error: { reason: 'already_prepared', message: 'prepared' } });
    if (busy || leased() || Date.now() - lastActivity < (req.body as { idle_ms: number }).idle_ms) return reply.code(409).send({ error: { reason: 'not_idle', message: 'busy' } });
    prepared = true;
    return state();
  });
  app.post('/api/v1/lifecycle/resume', async (_req, reply) => {
    if (failResume) return reply.code(500).send();
    prepared = false; lastActivity = Date.now(); return state();
  });
  app.put('/api/v1/lifecycle/leases/:id', async (req, reply) => {
    if (prepared) return reply.code(503).send();
    leases.set((req.params as { id: string }).id, Date.now() + (req.body as { ttl_ms: number }).ttl_ms);
    return state();
  });
  app.delete('/api/v1/lifecycle/leases/:id', async (req) => { leases.delete((req.params as { id: string }).id); return state(); });
  // Updates: off unless a test turns them on. Reading and checking are passive (allowed while prepared).
  const update = { supported: false, current: '1.0.0', latest: '1.0.0', checked_at: null as string | null, error: null as string | null, upgrade: { state: 'idle' } };
  const updateStatus = () => ({ ...update, available: update.latest !== update.current });
  app.get('/api/v1/update', async () => updateStatus());
  app.post('/api/v1/update/check', async () => { update.checked_at = new Date().toISOString(); return updateStatus(); });
  app.post('/api/v1/update/apply', async () => { update.upgrade = { state: 'requested' }; busy = true; return updateStatus(); });
  await app.listen({ port: 0, host: '127.0.0.1' });
  cleanups.push(() => app.close());
  let computer: Computer = { id: 'ozc-test', owner: 'alice', status: 'running', stopped: false, hibernated: false, internalUrl: `http://127.0.0.1:${(app.server.address() as any).port}`, token: 'guest-secret' };
  let queue: Promise<unknown> = Promise.resolve();
  const provider: Provider = {
    scheme: 'memory', list: async () => [{ ...computer }], listAll: vi.fn(async () => [{ ...computer }]), get: vi.fn(async () => ({ ...computer })),
    create: async () => ({ ...computer }), destroy: async () => {},
    withLock: async (_id, fn) => { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next; },
    start: vi.fn(async () => {
      calls.push('start');
      if (restoreMissing) throw new Error('saved state missing; refusing cold boot');
      computer = { ...computer, status: 'running', stopped: false, hibernated: false }; return { ...computer };
    }),
    hibernate: vi.fn(async () => {
      calls.push('save'); await saveWait;
      expect(prepared).toBe(true);
      if (failSave === 'before') throw new Error('save failed');
      computer = { ...computer, status: 'hibernated', stopped: true, hibernated: true };
      if (failSave === 'after') throw new Error('save response lost');
      return { ...computer };
    }),
  };
  const controller = new IdleController(provider, { idleMs: 1000, readyTimeoutMs: 200, requestTimeoutMs: 1000, wakeLeaseMs: LEASE_MS });
  cleanups.push(() => controller.close());
  return {
    provider, controller, calls, leases, state, update, computer: () => computer,
    /** Finish the requested upgrade (busy ends; the computer runs the new version). */
    upgraded: () => { update.current = update.latest; update.upgrade = { state: 'succeeded' }; busy = false; },
    /** The requested upgrade fails: busy ends, the old version stays installed. */
    upgradeFailed: () => { update.upgrade = { state: 'failed' }; busy = false; },
    busy: (v: boolean) => { busy = v; }, old: () => { lastActivity = Date.now() - 10_000; },
    prepared: (v: boolean) => { prepared = v; }, failedSave: (v: typeof failSave) => { failSave = v; },
    healthy: (v: boolean) => { healthy = v; },
    failedResume: (v: boolean) => { failResume = v; }, missing: () => { restoreMissing = true; },
    saveWait: (p: Promise<void>) => { saveWait = p; },
    stopped: () => { computer = { ...computer, stopped: true, status: 'shut-off', hibernated: false }; },
    recreate: (token: string) => { computer = { ...computer, token }; },
    /** Same guest, new address (as after a restart elsewhere). */
    moved: () => { computer = { ...computer, internalUrl: computer.internalUrl!.replace('127.0.0.1', 'localhost') }; },
    /** Let the wake lease (and the controller's memory of the wake) run out. */
    leaseExpired: async () => { await new Promise((r) => setTimeout(r, LEASE_MS + 20)); lastActivity = Date.now() - 10_000; },
  };
}

describe('idle hibernation controller', () => {
  it('saves an idle guest once, restores it once for concurrent wakes, and reuses a recent wake', async () => {
    const f = await fixture();
    await f.controller.sweep();
    expect(f.computer()).toMatchObject({ stopped: true, hibernated: true });
    // prepare is called directly, without reading the status first; updates are off here
    expect(f.calls).toEqual(['POST /api/v1/lifecycle/prepare', 'GET /api/v1/update', 'save']);
    const [a, b] = await Promise.all([f.controller.wake('ozc-test'), f.controller.wake('ozc-test')]);
    expect(a).toEqual(b);
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    expect(f.state().prepared).toBe(false);
    expect([...f.leases.keys()]).toEqual(['wake']);
    const asked = f.calls.length;
    await f.controller.wake('ozc-test');
    expect(f.calls.length).toBe(asked); // within half the lease: no guest calls
    await f.controller.sweep();
    expect(f.provider.hibernate).toHaveBeenCalledTimes(1); // the wake lease holds it
    await f.leaseExpired();
    await f.controller.sweep();
    expect(f.provider.hibernate).toHaveBeenCalledTimes(2);
  });

  it('installs an available update on an idle computer instead of saving it, then saves it once idle again', async () => {
    const f = await fixture();
    Object.assign(f.update, { supported: true, latest: '1.1.0' });
    await f.controller.sweep();
    // Prepared (so idle), checked the release source (never checked), reopened, applied; no save.
    expect(f.calls).toEqual(['POST /api/v1/lifecycle/prepare', 'GET /api/v1/update', 'POST /api/v1/update/check',
      'POST /api/v1/lifecycle/resume', 'POST /api/v1/update/apply']);
    expect(f.provider.hibernate).not.toHaveBeenCalled();
    expect(f.state().prepared).toBe(false);
    await f.controller.sweep(); // upgrading: the guest is busy and refuses to prepare
    expect(f.provider.hibernate).not.toHaveBeenCalled();
    f.upgraded(); f.old();
    f.calls.length = 0;
    await f.controller.sweep();
    expect(f.calls).toEqual(['POST /api/v1/lifecycle/prepare', 'GET /api/v1/update', 'save']); // checked recently: no new check
    expect(f.computer()).toMatchObject({ hibernated: true });
  });

  it('saves without updating when the release check fails, even with an earlier release known', async () => {
    const f = await fixture();
    // Found 1.1.0 earlier; the check now fails (the guest keeps latest, as src/update.ts does).
    Object.assign(f.update, { supported: true, latest: '1.1.0', error: 'release source unreachable' });
    await f.controller.sweep();
    expect(f.calls).toEqual(['POST /api/v1/lifecycle/prepare', 'GET /api/v1/update', 'POST /api/v1/update/check', 'save']);
    expect(f.computer()).toMatchObject({ hibernated: true });
  });

  it('saves a computer whose idle update failed, without retrying it, and logs an error', async () => {
    const f = await fixture();
    const errors: object[] = [];
    f.controller.setLogger({ info: () => {}, warn: () => {}, error: (o) => errors.push(o) });
    Object.assign(f.update, { supported: true, latest: '1.1.0' });
    await f.controller.sweep();
    expect(f.calls).toContain('POST /api/v1/update/apply');
    f.upgradeFailed(); f.old();
    f.calls.length = 0;
    await f.controller.sweep();
    expect(f.calls).not.toContain('POST /api/v1/update/apply');
    expect(f.computer()).toMatchObject({ hibernated: true });
    expect(errors).toEqual([expect.objectContaining({ instance: 'ozc-test', current: '1.0.0', latest: '1.1.0' })]);
  });

  it('saves without updating when asked to hibernate explicitly, when auto-update is off, or when the check fails', async () => {
    const f = await fixture();
    Object.assign(f.update, { supported: true, latest: '1.1.0', checked_at: new Date().toISOString() });
    await f.controller.hibernate('ozc-test');
    expect(f.calls).not.toContain('POST /api/v1/update/apply');
    await f.controller.wake('ozc-test');
    await f.leaseExpired();
    const off = new IdleController(f.provider, { idleMs: 1000, autoUpdate: false });
    cleanups.push(() => off.close());
    await off.sweep();
    expect(f.computer().hibernated).toBe(true);
    expect(f.calls).not.toContain('POST /api/v1/update/apply');
  });

  it('waits for a running provider snapshot when the guest already answers health after restore', async () => {
    const f = await fixture();
    const saved = await f.controller.hibernate('ozc-test');
    const running = { ...saved, stopped: false, hibernated: false, status: 'running' };
    const get = vi.fn(async (): Promise<Computer> => running).mockResolvedValueOnce(saved).mockResolvedValueOnce(saved);
    const start = vi.fn(async () => saved);
    const controller = new IdleController({ ...f.provider, get, start }, { readyTimeoutMs: 2000 });
    cleanups.push(() => controller.close());
    expect(await controller.wake(saved.id, false, saved)).toEqual(running);
    expect(get).toHaveBeenCalledTimes(3);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('returns a starting result without opening admission when the provider remains stopped', async () => {
    const f = await fixture();
    const saved = await f.controller.hibernate('ozc-test');
    const start = vi.fn(async () => saved);
    const controller = new IdleController({ ...f.provider, start }, { readyTimeoutMs: 30 });
    cleanups.push(() => controller.close());
    await expect(controller.wake(saved.id)).rejects.toMatchObject({ reason: 'computer_starting' });
    expect(start).toHaveBeenCalledTimes(1);
    expect(f.state().prepared).toBe(true);
    expect(f.leases.size).toBe(0);
  });

  it('revalidates the authorized owner and token under the lock before waking or destroying a reused ID', async () => {
    const f = await fixture();
    const saved = await f.controller.hibernate('ozc-test');
    const lock = vi.spyOn(f.provider, 'withLock');
    const destroy = vi.spyOn(f.provider, 'destroy');
    for (const stale of [{ ...saved, owner: 'previous-owner' }, { ...saved, token: 'previous-token' }]) {
      await expect(f.controller.wake(saved.id, true, stale)).rejects.toMatchObject({ reason: 'target_unavailable' });
      await expect(f.controller.destroy(stale)).rejects.toMatchObject({ reason: 'target_unavailable' });
      await expect(f.controller.allowIdle(saved.id, stale)).rejects.toMatchObject({ reason: 'target_unavailable' });
    }
    expect(f.provider.start).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    await f.controller.destroy(saved);
    expect(lock).toHaveBeenLastCalledWith(saved.id, expect.any(Function), 'destroy');
    expect(destroy).toHaveBeenCalledWith(saved.id);
  });

  it('refuses jobs and manual leases, then saves after release and the idle grace', async () => {
    const f = await fixture();
    f.busy(true); await f.controller.sweep();
    expect(f.provider.hibernate).not.toHaveBeenCalled();
    f.busy(false); await f.controller.keepAwake('ozc-test', 10_000);
    expect(f.leases.has('manual')).toBe(true);
    await f.leaseExpired(); await f.controller.sweep();
    expect(f.provider.hibernate).not.toHaveBeenCalled();
    await f.controller.allowIdle('ozc-test'); f.old(); await f.controller.sweep();
    expect(f.provider.hibernate).toHaveBeenCalledTimes(1);
    await expect(f.controller.keepAwake('ozc-test', 86_400_001)).rejects.toMatchObject({ reason: 'invalid_request' });
  });

  it('queues a wake behind an already started save, then restores before answering it', async () => {
    const f = await fixture();
    let finish!: () => void;
    f.saveWait(new Promise<void>((r) => { finish = r; }));
    const saving = f.controller.sweep();
    await vi.waitFor(() => expect(f.calls).toContain('save'));
    const waking = f.controller.wake('ozc-test');
    finish(); await saving;
    expect((await waking).stopped).toBe(false);
    expect(f.provider.hibernate).toHaveBeenCalledTimes(1);
    expect(f.calls.indexOf('start')).toBeGreaterThan(f.calls.indexOf('save'));
  });

  it('reopens admission after save failure without cold booting a completed save', async () => {
    const f = await fixture(); f.failedSave('before');
    await expect(f.controller.hibernate('ozc-test')).rejects.toThrow('save failed');
    expect(f.state().prepared).toBe(false); expect(f.provider.start).not.toHaveBeenCalled();
    f.old(); f.failedSave('after');
    await expect(f.controller.hibernate('ozc-test')).rejects.toThrow('save response lost');
    expect(f.state().prepared).toBe(true); expect(f.provider.start).not.toHaveBeenCalled();
    f.missing();
    await expect(f.controller.wake('ozc-test')).rejects.toThrow('refusing cold boot');
    expect(f.computer().hibernated).toBe(true);
  });

  it('recovers an interrupted save (already_prepared), and a prepared guest at startup', async () => {
    const f = await fixture(); f.prepared(true);
    await expect(f.controller.hibernate('ozc-test')).rejects.toMatchObject({ reason: 'not_idle' });
    expect(f.calls).toEqual(['POST /api/v1/lifecycle/prepare', 'POST /api/v1/lifecycle/resume']);
    expect(f.provider.hibernate).not.toHaveBeenCalled();
    f.prepared(true);
    await f.controller.start(); expect(f.state().prepared).toBe(false);
    f.old(); await f.controller.hibernate('ozc-test');
    const restarted = new IdleController(f.provider, { idleMs: 0 });
    cleanups.push(() => restarted.close());
    await restarted.start();
    expect(f.provider.start).not.toHaveBeenCalled(); // saved computers stay asleep
    await restarted.wake('ozc-test');
    expect(f.provider.start).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the guest resume handshake fails and keeps ordinary shutdown explicit', async () => {
    const f = await fixture(); f.failedResume(true);
    await expect(f.controller.wake('ozc-test')).rejects.toThrow('HTTP 500');
    expect(f.leases.size).toBe(0);
    f.failedResume(false); f.stopped();
    await expect(f.controller.wake('ozc-test')).rejects.toMatchObject({ reason: 'computer_stopped' });
    expect(f.provider.start).not.toHaveBeenCalled();
    await f.controller.wake('ozc-test', true);
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    // A computer that stops right after a wake: an explicit start checks again and starts it.
    f.stopped();
    expect(f.controller.awakeComputer('ozc-test')).toBeDefined();
    expect((await f.controller.wake('ozc-test', true)).stopped).toBe(false);
    expect(f.provider.start).toHaveBeenCalledTimes(2);
  });
});

describe('viewer wake check (GET /wake, behind Caddy forward_auth)', () => {
  async function setup() {
    const f = await fixture();
    const app = await buildInternalServer({ metrics: new Metrics({ defaultMetrics: false }), token: 'internal', wake: { lifecycle: f.controller, publicUrl: 'https://{id}.computers.test' } });
    cleanups.push(() => app.close());
    const ask = (host: string, uri: string, headers: Record<string, string> = {}, method = 'GET') => app.inject({ url: '/wake', headers: {
      'x-ozwell-gateway-token': 'internal', host, 'x-forwarded-uri': uri, 'x-forwarded-method': method, ...headers } });
    return { ...f, app, ask, upstream: new URL(f.computer().internalUrl!).host };
  }

  it('authenticates before any provider lookup, answering unknown and unauthorized ids alike', async () => {
    const f = await setup();
    expect((await f.app.inject({ url: '/wake', headers: { host: 'ozc-test.computers.test' } })).statusCode).toBe(401);
    expect((await f.app.inject({ url: '/wake', headers: { 'x-ozwell-gateway-token': 'internal', host: 'ozc-test.computers.test', authorization: 'Bearer guest-secret' } })).statusCode).toBe(400); // no forwarded method/URI
    // The computer is the one in Host, whatever X-Forwarded-Host says
    expect((await f.ask('ozc-nope.computers.test', '/', { 'x-forwarded-host': 'ozc-test.computers.test', authorization: 'Bearer guest-secret' })).statusCode).toBe(401);
    const unknown = await f.ask('ozc-nope.computers.test', '/api/v1/screenshot');
    const unauthorized = await f.ask('ozc-test.computers.test', '/api/v1/screenshot', { authorization: 'Bearer wrong' });
    expect([unknown.statusCode, unknown.body]).toEqual([unauthorized.statusCode, unauthorized.body]);
    expect(unknown.statusCode).toBe(401);
    const login = await f.ask('ozc-test.computers.test', '/', { accept: 'text/html' });
    expect([login.statusCode, login.headers['content-type']]).toEqual([401, 'text/html; charset=utf-8']);
    for (let i = 0; i < 20; i++) await f.ask(`ozc-guess-${i}.computers.test`, '/');
    expect(f.provider.get).not.toHaveBeenCalled();
    expect(vi.mocked(f.provider.listAll).mock.calls.length).toBeLessThanOrEqual(2); // a shared, rate-limited listing
    expect((await f.ask('ozc-test.other.test', '/', { authorization: 'Bearer guest-secret' })).statusCode).toBe(401);
    expect(f.calls).toEqual([]);
  });

  it('looks again (rate-limited) when a cached computer rejects a token, finding a recreated id', async () => {
    const f = await setup();
    const host = 'ozc-test.computers.test';
    expect((await f.ask(host, '/api/v1/windows', { authorization: 'Bearer guest-secret' })).statusCode).toBe(200);
    const listings = () => vi.mocked(f.provider.listAll).mock.calls.length;
    const before = listings();
    f.recreate('new-secret');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 2500);
      expect((await f.ask(host, '/api/v1/windows', { authorization: 'Bearer new-secret' })).statusCode).toBe(200);
      expect(listings()).toBe(before + 1);
      for (let i = 0; i < 20; i++) expect((await f.ask(host, '/', { authorization: `Bearer wrong-${i}` })).statusCode).toBe(401);
      expect(listings()).toBe(before + 1); // bad tokens within 2 s share no further listing
      expect((await f.ask(host, '/', { authorization: 'Bearer guest-secret' })).statusCode).toBe(401); // the old token is gone
      // A failing provider: one attempt per 2 s, and the last good listing still serves.
      vi.mocked(f.provider.listAll).mockRejectedValue(new Error('provider down'));
      vi.setSystemTime(Date.now() + 2500);
      for (let i = 0; i < 20; i++) expect((await f.ask(`ozc-guess-${i}.computers.test`, '/')).statusCode).toBe(401);
      expect(listings()).toBe(before + 2);
      expect((await f.ask(host, '/api/v1/windows', { authorization: 'Bearer new-secret' })).statusCode).toBe(200);
    } finally { vi.useRealTimers(); }
  });

  it('restores a hibernated computer for a viewer, but not for passive reads or lifecycle controls', async () => {
    const f = await setup();
    await f.controller.hibernate('ozc-test');
    const host = 'ozc-test.computers.test:443';
    expect((await f.ask(host, '/health', { cookie: 'ozwell_computer_token=guest-secret' })).statusCode).toBe(503);
    for (const stream of ['/api/v1/events', '/mcp', '/api/v1/exec/jobs/j-000000000000/stream']) {
      expect((await f.ask(host, stream, { cookie: 'ozwell_computer_token=guest-secret' })).statusCode).toBe(503); // an idle tab's stream doesn't wake it
    }

    expect((await f.ask(host, '/api/v1/lifecycle/resume', { authorization: 'Bearer guest-secret' }, 'POST')).statusCode).toBe(403);
    expect(f.provider.start).not.toHaveBeenCalled();
    const viewer = await f.ask(host, '/?token=guest-secret');
    expect([viewer.statusCode, viewer.headers['x-ozwell-upstream']]).toEqual([200, f.upstream]);
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    expect((await f.ask(host, '/websockify', { 'x-auth-token': 'guest-secret' })).headers['x-ozwell-upstream']).toBe(f.upstream);
    expect((await f.ask(host, '/mcp', { authorization: 'Bearer guest-secret' }, 'POST')).statusCode).toBe(200); // MCP calls aren't passive
    expect((await f.ask(host, '/health', { cookie: 'ozwell_computer_token=guest-secret' })).statusCode).toBe(200);
    // A signed file URL, made as the guest makes them (src/routes/exec.ts)
    const exp = Math.floor(Date.now() / 1000) + 60;
    const key = createHash('sha256').update('ozwell-computer:files:').update('guest-secret').digest();
    const sig = createHmac('sha256', key).update(`GET\n/tmp/a b.txt\n${exp}`).digest('base64url');
    expect((await f.ask(host, `/files/tmp/a%20b.txt?exp=${exp}&sig=${sig}`, {}, 'HEAD')).statusCode).toBe(200);
    expect((await f.ask(host, `/files/tmp/a%20b.txt?exp=${exp}&sig=${sig}`, {}, 'PUT')).statusCode).toBe(401);
  });

  it('lets a passive request through to a computer another replica has woken, without waking it', async () => {
    const f = await setup();
    const host = 'ozc-test.computers.test';
    await f.ask(host, '/health', { cookie: 'ozwell_computer_token=guest-secret' }); // listed
    await f.controller.hibernate('ozc-test');
    expect((await f.ask(host, '/api/v1/events', { cookie: 'ozwell_computer_token=guest-secret' })).statusCode).toBe(503);
    await f.provider.start('ozc-test'); // woken through another replica
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 2500);
      const events = await f.ask(host, '/api/v1/events', { cookie: 'ozwell_computer_token=guest-secret' });
      expect([events.statusCode, events.headers['x-ozwell-upstream']]).toEqual([200, f.upstream]);
    } finally { vi.useRealTimers(); }
    expect(f.provider.start).toHaveBeenCalledTimes(1); // only the other replica's start
  });

  it('asks a page load to retry while the computer is still starting', async () => {
    const f = await setup();
    await f.controller.hibernate('ozc-test');
    f.healthy(false);
    const page = await f.ask('ozc-test.computers.test', '/', { accept: 'text/html', cookie: 'ozwell_computer_token=guest-secret' });
    expect([page.statusCode, page.headers.refresh]).toEqual([503, '3']);
    expect((await f.ask('ozc-test.computers.test', '/api/v1/windows', { authorization: 'Bearer guest-secret' })).statusCode).toBe(503);
  });

  it('accepts only an http(s) origin with {id} as one DNS label', () => {
    const id = viewerHost('http://{id}.computers.localhost:8092');
    expect(id('ozc-a.computers.localhost:8092')).toBe('ozc-a');
    expect(id('OZC-A.Computers.localhost')).toBe('ozc-a');
    for (const host of ['computers.localhost', 'x.ozc-a.computers.localhost', 'ozc_a.computers.localhost']) expect(id(host)).toBeNull();
    for (const bad of ['https://ozc-{id}.example.test', 'https://{id}.example.test/path', 'https://{id}.example.test#frag', 'https://{id}.example.test?', 'https://{id}.example.test#', 'https://user@{id}.example.test', 'ftp://{id}.example.test', 'https://{id}.{id}.test']) expect(() => viewerHost(bad)).toThrow();
  });
});

describe('hibernation through orchestrator MCP', () => {
  async function setup() {
    const f = await fixture();
    const client = new InstanceClient();
    vi.spyOn(client, 'callTool').mockResolvedValue({ content: [{ type: 'text', text: 'desktop result' }] });
    const ops: string[] = [];
    const operations = {
      begin: (kind: string) => ({ link: () => ({ context: trace.wrapSpanContext({ traceId: '0'.repeat(31) + '1', spanId: '0'.repeat(15) + '1', traceFlags: 0 }).spanContext() }),
        enqueued: () => ops.push(`${kind} enqueued`), fail: () => ops.push(`${kind} failed`) }),
      inFlight: () => undefined, observe: () => undefined, stop: () => undefined, timed: (_k: string, fn: () => Promise<unknown>) => fn(),
    } as any;
    const app = await buildServer({ provider: f.provider, lifecycle: f.controller, client, psk: 'workspace-secret', version: 'test', readyTimeoutMs: 300, operations,
      catalog: [{ name: 'screenshot', inputSchema: { type: 'object', properties: {} } }] });
    await app.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(() => app.close());
    const url = `http://127.0.0.1:${(app.server.address() as any).port}/mcp`;
    const rpc = async (user: string, method: string, params: object) => {
      const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer workspace-secret', 'x-ozwell-user-id': user,
        'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const body = await response.text();
      const message = JSON.parse(body.startsWith('{') ? body : body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join(''));
      expect(message.error).toBeUndefined();
      return message.result;
    };
    const tool = async (user: string, name: string, args: object = {}) => {
      const result = await rpc(user, 'tools/call', { name, arguments: { instance_id: 'ozc-test', ...args } });
      let data: any = result.content[0].text;
      try { data = JSON.parse(data); } catch { /* Proxied plain text. */ }
      return { error: !!result.isError, data };
    };
    return { ...f, rpc, tool, client, ops, app };
  }

  it('enforces ownership before lifecycle operations and automatically wakes a desktop tool', async () => {
    const f = await setup();
    const hibernate = (await f.rpc('alice', 'tools/list', {})).tools.find((t: any) => t.name === 'hibernate_computer');
    expect(hibernate.description).toMatch(/open applications and unsaved work are lost/);
    (f.provider as { preservesMemory?: boolean }).preservesMemory = true;
    expect((await f.rpc('alice', 'tools/list', {})).tools.find((t: any) => t.name === 'hibernate_computer').description).toMatch(/preserving applications and unsaved work/);
    for (const name of ['hibernate_computer', 'keep_computer_awake', 'allow_computer_hibernation', 'screenshot']) {
      expect(await f.tool('bob', name)).toMatchObject({ error: true, data: { error: { reason: 'target_unavailable' } } });
    }
    expect(f.provider.hibernate).not.toHaveBeenCalled(); expect(f.provider.start).not.toHaveBeenCalled();
    expect(await f.tool('alice', 'keep_computer_awake', { ttl_ms: 5000 })).toMatchObject({ error: false, data: { ok: true } });
    expect(await f.tool('alice', 'hibernate_computer')).toMatchObject({ error: true, data: { error: { reason: 'not_idle' } } });
    await f.tool('alice', 'allow_computer_hibernation');
    await f.leaseExpired();
    expect(await f.tool('alice', 'hibernate_computer')).toMatchObject({ error: false, data: { stopped: true, hibernated: true } });
    expect(await f.tool('alice', 'get_computer')).toMatchObject({ error: false, data: { ready: false, hibernated: true } });
    expect(f.provider.start).not.toHaveBeenCalled();
    expect(await f.tool('alice', 'screenshot')).toEqual({ error: false, data: 'desktop result' });
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    expect(f.client.callTool).toHaveBeenCalledWith(expect.any(String), f.computer().internalUrl, 'guest-secret', 'agent', 'screenshot', {});
  });

  it('looks a cached computer up again when it was recreated under the same id', async () => {
    const f = await setup();
    expect(await f.tool('alice', 'screenshot')).toEqual({ error: false, data: 'desktop result' }); // now cached
    f.recreate('new-secret');
    await f.leaseExpired(); // past the recent-wake shortcut, so wake() checks the cached identity
    expect(await f.tool('alice', 'screenshot')).toEqual({ error: false, data: 'desktop result' });
    expect(f.client.callTool).toHaveBeenLastCalledWith(expect.any(String), f.computer().internalUrl, 'new-secret', 'agent', 'screenshot', {});
  });

  it('never retries a call the computer may have run, and retries an undelivered one at the new address', async () => {
    const f = await setup();
    const { InstanceError } = await import('../src/instance-client.ts');
    expect(await f.tool('alice', 'screenshot')).toEqual({ error: false, data: 'desktop result' }); // cached, recently woken
    vi.mocked(f.client.callTool).mockRejectedValueOnce(new InstanceError('target_unavailable', 'tool call failed (HTTP 500)'));
    const calls = vi.mocked(f.client.callTool).mock.calls.length;
    expect(await f.tool('alice', 'screenshot')).toMatchObject({ error: true, data: { error: { reason: 'target_unavailable' } } });
    expect(vi.mocked(f.client.callTool).mock.calls.length).toBe(calls + 1); // sent once, not replayed

    expect(await f.tool('alice', 'screenshot')).toEqual({ error: false, data: 'desktop result' }); // cached again
    f.moved();
    vi.mocked(f.client.callTool).mockRejectedValueOnce(new InstanceError('target_unavailable', 'cannot reach the computer', true));
    expect(await f.tool('alice', 'screenshot')).toEqual({ error: false, data: 'desktop result' });
    expect(f.client.callTool).toHaveBeenLastCalledWith(expect.any(String), f.computer().internalUrl, 'guest-secret', 'agent', 'screenshot', {});
  });

  it('finishes an accepted desktop call that wakes a computer while the server shuts down', async () => {
    const f = await setup();
    await f.controller.hibernate('ozc-test');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const get = f.provider.get;
    let entered!: () => void;
    const lookup = new Promise<void>((resolve) => { entered = resolve; });
    f.provider.get = async (id) => { entered(); await held; return get(id); }; // a slow provider lookup
    const call = f.tool('alice', 'screenshot');
    await lookup;
    const closing = f.app.close();
    await new Promise((r) => setTimeout(r, 50)); // preClose has run
    f.provider.get = get;
    release();
    expect(await call).toEqual({ error: false, data: 'desktop result' });
    await closing;
    vi.useFakeTimers({ toFake: ['Date'] });
    try { vi.setSystemTime(Date.now() + 60_000); await f.controller.sweep(); } finally { vi.useRealTimers(); }
    expect(f.provider.hibernate).toHaveBeenCalledTimes(1); // no new saves after shutdown
  });

  it('waits for a new computer as without hibernation, and reports a failed resume on start', async () => {
    const f = await setup(); f.healthy(false);
    expect(await f.tool('alice', 'create_computer')).toMatchObject({ error: false, data: { ready: false } });
    f.healthy(true); f.failedResume(true);
    expect(await f.tool('alice', 'start_computer')).toMatchObject({ error: true, data: { error: { reason: 'target_unavailable' } } });
    // A restore that outlasts the readiness wait is still starting, not a failed start.
    f.failedResume(false); await f.leaseExpired(); await f.controller.hibernate('ozc-test'); f.healthy(false);
    f.ops.length = 0;
    expect(await f.tool('alice', 'start_computer')).toMatchObject({ error: false, data: { ready: false } });
    expect(f.ops).toEqual(['start enqueued']);
  });
});
