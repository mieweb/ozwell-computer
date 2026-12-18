import { chmod, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Agent, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { Socket } from 'node:net';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { WebSocket } from 'ws';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Lifecycle, MAX_LEASE_MS, systemInstance, type LifecycleStore } from '../../src/lifecycle/state.js';
import { registerLifecycle } from '../../src/lifecycle/admission.js';
import { toApiError } from '../../src/errors.js';
import { registerAuth } from '../../src/auth/plugin.js';
import { openSse } from '../../src/routes/sse.js';
import { makeApp } from '../helpers.js';
import type { UpdateStatus, Updater } from '../../src/update.js';

const idle = async () => ({ running_jobs: 0, busy: false });
const auth = { authorization: 'Bearer secret-token' };
const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

describe('guest hibernation admission', () => {
  it('requires a full idle grace after the last request finishes and counts persistent connections', async () => {
    let now = 1000;
    const lifecycle = new Lifecycle(idle, () => now);
    now += 100;
    const finish = lifecycle.enter(true);
    expect(await lifecycle.status()).toMatchObject({ active_requests: 1, connections: 1, last_activity_at: 1100 });
    now += 10_000;
    await expect(lifecycle.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' });
    finish(); finish(); // raw finish/close must not decrement twice
    expect(await lifecycle.status()).toMatchObject({ active_requests: 0, connections: 0, last_activity_at: 11100 });
    now += 499;
    await expect(lifecycle.prepare(500)).rejects.toMatchObject({ reason: 'not_idle' });
    now++;
    const saved = await lifecycle.prepare(500);
    expect(saved).toMatchObject({ prepared: true, lease_id: expect.any(String), active_requests: 0 });
    expect(() => lifecycle.enter()).toThrow(/preparing to hibernate/);
    await expect(lifecycle.prepare(0)).rejects.toMatchObject({ reason: 'already_prepared', status: 409 });
    now += 24 * 3600_000;
    expect((await lifecycle.status()).lease_id).toBe(saved.lease_id); // never silently thaws
    lifecycle.resume();
    lifecycle.enter()();
    expect(await lifecycle.status()).toMatchObject({ prepared: false, lease_id: null });
  });

  it('closes admission before an asynchronous workload check and rolls back on failure', async () => {
    let resolve!: (work: { running_jobs: number; busy: boolean }) => void;
    const lifecycle = new Lifecycle(() => new Promise((r) => { resolve = r; }));
    const preparing = lifecycle.prepare(0);
    expect(() => lifecycle.enter()).toThrow(/preparing to hibernate/);
    expect(() => lifecycle.keepAwake('late', 1000)).toThrow(/preparing to hibernate/);
    resolve({ running_jobs: 1, busy: false });
    await expect(preparing).rejects.toMatchObject({ reason: 'not_idle' });
    lifecycle.enter()();

    const broken = new Lifecycle(async () => { throw new Error('unreadable job state'); });
    await expect(broken.prepare(0)).rejects.toThrow('unreadable job state');
    broken.enter()(); // fail closed for the save, but retain normal service
  });

  it('refuses save for jobs and upgrades and detects concurrent recovery', async () => {
    const jobs = new Lifecycle(async () => ({ running_jobs: 1, busy: false }));
    await expect(jobs.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' });
    const update = new Lifecycle(async () => ({ running_jobs: 0, busy: true }));
    await expect(update.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' });
    let resolve!: (work: { running_jobs: number; busy: boolean }) => void;
    const race = new Lifecycle(() => new Promise((r) => { resolve = r; }));
    const preparing = race.prepare(0);
    race.resume();
    resolve({ running_jobs: 0, busy: false });
    await expect(preparing).rejects.toMatchObject({ reason: 'not_idle' });
    race.enter()();
  });

  it('supports bounded, renewable leases for arbitrary background applications', async () => {
    let now = 0;
    const lifecycle = new Lifecycle(idle, () => now);
    lifecycle.keepAwake('download', 1000);
    now = 500;
    lifecycle.keepAwake('download', 1000);
    now = 1000;
    await expect(lifecycle.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' });
    expect((await lifecycle.status()).leases).toBe(1);
    now = 1500;
    expect(await lifecycle.status()).toMatchObject({ leases: 0, last_activity_at: 1500 });
    await expect(lifecycle.prepare(1)).rejects.toMatchObject({ reason: 'not_idle' });
    lifecycle.keepAwake('build', 1000);
    lifecycle.release('build'); lifecycle.release('build');
    await expect(lifecycle.prepare(0)).resolves.toMatchObject({ prepared: true });
    lifecycle.resume();
    expect(() => lifecycle.keepAwake('bad/id', 100)).toThrow(/lease id/);
    for (const ttl of [0, -1, MAX_LEASE_MS + 1, Infinity, 1.2]) expect(() => lifecycle.keepAwake('bad', ttl)).toThrow(/ttl_ms/);
  });

  async function store(instance: string | null = 'boot-a:100'): Promise<LifecycleStore> {
    const dir = await mkdtemp(join(tmpdir(), 'oz-lifecycle-store-'));
    temporary.push(dir);
    return { dir: join(dir, 'lifecycle'), instance };
  }

  it('keeps leases across a server restart, and drops expired or damaged ones', async () => {
    let now = 1000;
    const s = await store();
    const first = new Lifecycle(idle, () => now, s);
    first.keepAwake('download', 60_000);
    first.keepAwake('short', 1000);
    first.keepAwake('released', 60_000);
    first.release('released');
    await writeFile(join(s.dir, 'leases', 'damaged'), 'not a time');
    await writeFile(join(s.dir, 'leases', 'bad.id'), String(now + 60_000));
    now += 5000;
    const restarted = new Lifecycle(idle, () => now, s);
    expect((await restarted.status()).leases).toBe(1);
    await expect(restarted.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' });
    expect((await readdir(join(s.dir, 'leases'))).sort()).toEqual(['download']);
    now += 60_000;
    expect((await restarted.status()).leases).toBe(0);
    expect(await readdir(join(s.dir, 'leases'))).toEqual([]);
  });

  it('keeps a preparation across a server restart in the same run of the system only', async () => {
    const s = await store();
    const saved = await new Lifecycle(idle, Date.now, s).prepare(0);
    const restarted = new Lifecycle(idle, Date.now, s);
    expect(await restarted.status()).toMatchObject({ prepared: true, lease_id: saved.lease_id });
    expect(() => restarted.enter()).toThrow(/preparing to hibernate/);
    await expect(restarted.prepare(0)).rejects.toMatchObject({ reason: 'already_prepared' });
    restarted.resume();
    expect((await new Lifecycle(idle, Date.now, s).status()).prepared).toBe(false);

    await new Lifecycle(idle, Date.now, s).prepare(0);
    const rebooted = new Lifecycle(idle, Date.now, { ...s, instance: 'boot-b:100' });
    expect((await rebooted.status()).prepared).toBe(false);
    rebooted.enter()();
    expect(await readdir(s.dir)).toEqual([]);

    // Where the run can't be identified, a preparation isn't kept at all.
    const unknown = { ...s, instance: null };
    await new Lifecycle(idle, Date.now, unknown).prepare(0);
    expect((await new Lifecycle(idle, Date.now, unknown).status()).prepared).toBe(false);
  });

  it('rolls back a preparation it cannot record, and forgets a failed one', async () => {
    const s = await store();
    await writeFile(join(s.dir, '..', 'blocker'), '');
    const blocked = new Lifecycle(idle, Date.now, { ...s, dir: join(s.dir, '..', 'blocker', 'lifecycle') });
    await expect(blocked.prepare(0)).rejects.toThrow();
    blocked.enter()();
    const busy = new Lifecycle(async () => ({ running_jobs: 1, busy: false }), Date.now, s);
    await expect(busy.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' });
    expect((await new Lifecycle(idle, Date.now, s).status()).prepared).toBe(false);
  });

  it('stays closed when it cannot remove a stored preparation, until a resume can', async () => {
    if (process.getuid?.() === 0) return; // root ignores directory permissions
    const s = await store();
    const lifecycle = new Lifecycle(idle, Date.now, s);
    await lifecycle.prepare(0);
    await chmod(s.dir, 0o500);
    try {
      expect(() => lifecycle.resume()).toThrow();
      expect((await lifecycle.status()).prepared).toBe(true);
      expect(() => lifecycle.enter()).toThrow(/preparing to hibernate/);
    } finally { await chmod(s.dir, 0o700); }
    lifecycle.resume();
    expect((await new Lifecycle(idle, Date.now, s).status()).prepared).toBe(false);

    let release!: (work: { running_jobs: number; busy: boolean }) => void;
    const gate = new Promise<{ running_jobs: number; busy: boolean }>((r) => { release = r; });
    let first = true;
    const busy = new Lifecycle(() => first ? (first = false, gate) : idle(), Date.now, s);
    const preparing = busy.prepare(0);
    await chmod(s.dir, 0o500);
    try {
      release({ running_jobs: 1, busy: false });
      await expect(preparing).rejects.toMatchObject({ reason: 'internal' });
      expect((await busy.status()).prepared).toBe(true);
    } finally { await chmod(s.dir, 0o700); }
    busy.resume();
    expect((await busy.status()).prepared).toBe(false);
  });

  it('identifies this run of the system from the boot ID and PID 1', () => {
    const id = systemInstance();
    if (id === null) return; // no /proc
    expect(id).toMatch(/^[0-9a-f-]{36}:\d*$/);
    expect(systemInstance()).toBe(id);
  });
});

describe('guest lifecycle HTTP API', () => {
  async function make(setup?: (root: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), 'oz-lifecycle-'));
    temporary.push(root);
    await setup?.(root);
    return { ...await makeApp({ tokenFile: join(root, 'token') }), root };
  }

  it('requires auth, preserves polling idleness, gates work, and explicitly resumes', async () => {
    const { app } = await make();
    try {
      expect((await app.inject('/api/v1/lifecycle')).statusCode).toBe(401);
      const request = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, headers: auth, ...(payload ? { payload } : {}) });
      const signed = await request('POST', '/api/v1/fs/sign', { path: '/tmp/lifecycle.txt' });
      expect(signed.statusCode).toBe(200);
      const before = (await request('GET', '/api/v1/lifecycle')).json();
      await new Promise((r) => setTimeout(r, 5));
      await app.inject('/health');
      expect((await request('GET', '/api/v1/metrics')).statusCode).toBe(200);
      expect((await request('GET', '/api/v1/traces?cursor=end')).statusCode).toBe(200);
      // An unsupported journal query avoids requiring systemd in the unit suite.
      expect((await request('GET', '/api/v1/logs/entries?follow=1')).statusCode).toBe(501);
      expect((await app.inject('/files/tmp/lifecycle.txt?sig=invalid')).statusCode).toBe(403);
      await app.inject('/api/v1/capabilities'); // denied attempts do not keep it awake
      // The orchestrator asks about updates before saving an idle computer: passive too.
      const updateRead = await request('GET', '/api/v1/update');
      const updateCheck = await request('POST', '/api/v1/update/check');
      const after = (await request('GET', '/api/v1/lifecycle')).json();
      expect(after.last_activity_at).toBe(before.last_activity_at);
      expect(after).toMatchObject({ active_requests: 0, connections: 0, running_jobs: 0, busy: false, leases: 0, prepared: false });
      expect((await request('GET', '/api/v1/capabilities')).statusCode).toBe(200);
      expect((await request('GET', '/api/v1/lifecycle')).json().last_activity_at).toBeGreaterThan(before.last_activity_at);
      expect((await request('PUT', '/api/v1/lifecycle/leases/download', { ttl_ms: 60_000 })).json().leases).toBe(1);
      expect((await request('POST', '/api/v1/lifecycle/prepare', { idle_ms: 0 })).statusCode).toBe(409);
      expect((await request('DELETE', '/api/v1/lifecycle/leases/download')).json().leases).toBe(0);
      expect((await request('PUT', '/api/v1/lifecycle/leases/download', { ttl_ms: MAX_LEASE_MS + 1 })).statusCode).toBe(400);
      const prepared = await request('POST', '/api/v1/lifecycle/prepare', { idle_ms: 0 });
      expect(prepared.statusCode).toBe(200);
      expect(prepared.json()).toMatchObject({ prepared: true, lease_id: expect.any(String) });
      const blocked = await request('GET', '/api/v1/capabilities');
      expect(blocked.statusCode).toBe(503);
      expect(blocked.headers['retry-after']).toBe('1');
      expect((await app.inject(signed.json().url)).statusCode).toBe(503);
      expect(blocked.json().error.reason).toBe('hibernating');
      // ...and allowed while prepared (whatever they answer without an updater here).
      expect((await request('GET', '/api/v1/update')).statusCode).toBe(updateRead.statusCode);
      expect((await request('POST', '/api/v1/update/check')).statusCode).toBe(updateCheck.statusCode);
      expect(updateRead.statusCode).not.toBe(503);
      expect((await request('POST', '/api/v1/lifecycle/resume', {})).json().prepared).toBe(false);
      expect((await request('GET', '/api/v1/capabilities')).statusCode).toBe(200);
    } finally { await app.close(); }
  });

  it('ends open event streams, GET /mcp included, when it prepares', async () => {
    const { app } = await make();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    try {
      const init = await fetch(base + '/mcp', { method: 'POST', headers: { ...auth, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) });
      await init.text();
      const session = { 'mcp-session-id': init.headers.get('mcp-session-id')!, 'mcp-protocol-version': '2025-06-18' };
      await (await fetch(base + '/mcp', { method: 'POST', headers: { ...auth, ...session, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).text();
      const events = await fetch(base + '/api/v1/events', { headers: auth });
      const mcp = await fetch(base + '/mcp', { headers: { ...auth, ...session, accept: 'text/event-stream' } });
      expect(mcp.status).toBe(200);
      const readers = [events.body!.getReader(), mcp.body!.getReader()];
      await readers[0].read(); // hello
      await vi.waitFor(async () => expect((await app.inject({ url: '/api/v1/lifecycle', headers: auth })).json()).toMatchObject({ active_requests: 0, connections: 0 }));
      expect((await app.inject({ method: 'POST', url: '/api/v1/lifecycle/prepare', headers: auth, payload: { idle_ms: 0 } })).statusCode).toBe(200);
      for (const reader of readers) {
        let done = false;
        while (!done) ({ done } = await reader.read());
      }
    } finally { await app.close(); }
  });

  it('holds an event stream until it has started, then lets go', async () => {
    const app = Fastify();
    registerAuth(app, { token: 'secret-token' });
    const lifecycle = new Lifecycle(idle);
    registerLifecycle(app, lifecycle, false);
    let setUp!: () => void;
    const ready = new Promise<void>((resolve) => { setUp = resolve; });
    // Like the job stream, which reads the job before opening the stream.
    app.get('/stream', async (_req, reply) => { await ready; openSse(reply, '/stream').send('hello', {}); });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const abort = new AbortController();
    try {
      const response = fetch(`http://127.0.0.1:${(app.server.address() as { port: number }).port}/stream`, { headers: auth, signal: abort.signal });
      await vi.waitFor(async () => expect((await lifecycle.status()).active_requests).toBe(1));
      await expect(lifecycle.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' });
      setUp();
      await (await response).body!.getReader().read();
      expect(await lifecycle.status()).toMatchObject({ active_requests: 0, connections: 0 });
      await expect(lifecycle.prepare(0)).resolves.toMatchObject({ prepared: true });
    } finally { setUp(); abort.abort(); await app.close(); }
  });

  it('finishes MCP session cleanup without extending the idle grace', async () => {
    let now = 1000;
    const app = Fastify();
    registerAuth(app, { token: 'secret-token' });
    const lifecycle = new Lifecycle(idle, () => now);
    registerLifecycle(app, lifecycle, false);
    let entered!: () => void, finish!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const pending = new Promise<void>((r) => { finish = r; });
    app.delete('/mcp', async () => { entered(); await pending; return {}; });
    // Use the same API error mapping as the guest.
    app.setErrorHandler((err, _req, reply) => reply.code(toApiError(err).status).send());
    try {
      now = 6000;
      const cleanup = app.inject({ method: 'DELETE', url: '/mcp', headers: auth }).then(r => r.statusCode);
      await started;
      await expect(lifecycle.prepare(5000)).rejects.toMatchObject({ reason: 'not_idle' });
      finish();
      expect(await cleanup).toBe(200);
      expect(await lifecycle.status()).toMatchObject({ active_requests: 0, last_activity_at: 1000 });
      await expect(lifecycle.prepare(5000)).resolves.toMatchObject({ prepared: true });
      expect((await app.inject({ method: 'DELETE', url: '/mcp', headers: auth })).statusCode).toBe(503);
    } finally { finish(); await app.close(); }
  });

  it('refuses to prepare until the updater has read the local upgrade state', async () => {
    let cached: UpdateStatus | null = null;
    const updater = { cached: () => cached, status: async () => cached, lastCompletedAt: 0 } as unknown as Updater;
    const { app } = await makeApp({ tokenFile: join(await mkdtemp(join(tmpdir(), 'oz-lifecycle-')), 'token') }, 'secret-token', updater);
    const prepare = () => app.inject({ method: 'POST', url: '/api/v1/lifecycle/prepare', headers: auth, payload: { idle_ms: 0 } });
    const upgrade = (state: UpdateStatus['upgrade']['state']): UpdateStatus => ({
      supported: true, url: null, current: '1.0.0', latest: null, available: false, checked_at: null, error: null, upgrade: { state, at: null, log: '' },
    });
    try {
      expect((await app.inject({ url: '/api/v1/lifecycle', headers: auth })).json().busy).toBe(true);
      expect((await prepare()).json().error.reason).toBe('not_idle');
      cached = upgrade('running');
      expect((await prepare()).json().error.reason).toBe('not_idle');
      cached = upgrade('succeeded');
      expect((await prepare()).statusCode).toBe(200);
    } finally { await app.close(); }
  });

  it('watches jobs left running by an earlier server and starts the grace when they finish', async () => {
    const lifecycle = '/api/v1/lifecycle';
    let dir = '';
    const { app } = await make(async (root) => {
      dir = join(root, 'jobs', 'j-000000000000');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'meta.json'), JSON.stringify({ command: 'persisted job', started: Date.now(), pid: process.pid }));
    });
    const prepare = (idle_ms: number) => app.inject({ method: 'POST', url: `${lifecycle}/prepare`, headers: auth, payload: { idle_ms } });
    try {
      expect((await app.inject({ url: lifecycle, headers: auth })).json().running_jobs).toBe(1);
      expect((await prepare(0)).statusCode).toBe(409);
      expect((await app.inject({ url: '/api/v1/capabilities', headers: auth })).statusCode).toBe(200);
      const exited = Date.now();
      await writeFile(join(dir, 'exit'), '0');
      // No polls while the job finishes: the job watcher records its completion.
      await new Promise((r) => setTimeout(r, 1500));
      expect((await prepare(60_000)).json().error.reason).toBe('not_idle');
      expect((await app.inject({ url: lifecycle, headers: auth })).json()).toMatchObject({ running_jobs: 0, prepared: false });
      expect((await app.inject({ url: lifecycle, headers: auth })).json().last_activity_at).toBeGreaterThanOrEqual(exited);
      expect((await prepare(0)).statusCode).toBe(200);
    } finally { await app.close(); }
  });

  it('drains idle control-plane TCP connections before checkpointing', async () => {
    const { app } = await make();
    const idleAgent = new Agent({ keepAlive: true }), prepareAgent = new Agent({ keepAlive: true });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    function call(path: string, agent: Agent, body?: object) {
      return new Promise<{ socket: Socket; headers: IncomingHttpHeaders; status: number }>((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = httpRequest(base + path, {
          method: payload ? 'POST' : 'GET', agent,
          headers: { ...auth, ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
        }, (res) => {
          const socket = res.socket;
          res.on('error', reject);
          res.on('end', () => resolve({ socket, headers: res.headers, status: res.statusCode! }));
          res.resume();
        });
        req.on('error', reject);
        req.end(payload);
      });
    }
    try {
      const idleConnection = await call('/health', idleAgent);
      expect(idleConnection.socket.destroyed).toBe(false);
      const prepared = await call('/api/v1/lifecycle/prepare', prepareAgent, { idle_ms: 0 });
      expect(prepared.status).toBe(200);
      expect(prepared.headers.connection).toBe('close');
      await vi.waitFor(() => {
        expect(idleConnection.socket.destroyed).toBe(true);
        expect(prepared.socket.destroyed).toBe(true);
      });
      for (const path of ['/health', '/api/v1/metrics', '/api/v1/lifecycle']) {
        const poll = await call(path, idleAgent);
        expect(poll.headers.connection).toBe('close');
        await vi.waitFor(() => expect(poll.socket.destroyed).toBe(true));
      }
    } finally { idleAgent.destroy(); prepareAgent.destroy(); await app.close(); }
  });

  it.each(['handler', 'early-handler', 'pre-handler', 'early-pre-handler', 'callback-pre-handler', 'inherited-pre-handler', 'handler-error', 'pre-handler-error'])(
    'retains disconnected %s work until its actual execution settles', async (kind) => {
      const app = Fastify();
      registerAuth(app, { token: 'secret-token' });
      const lifecycle = new Lifecycle(idle);
      registerLifecycle(app, lifecycle, false);
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const began = new Promise<void>((resolve) => { entered = resolve; });
      const work = async (reply: any) => {
        entered();
        if (kind.startsWith('early-')) reply.send({ early: true });
        await gate;
        if (kind.endsWith('-error')) throw new Error('work failed after disconnect');
      };
      if (kind.includes('inherited-pre-handler')) app.addHook('preHandler', async (_req, reply) => { await work(reply); });
      app.post('/work', {
        ...(kind.includes('pre-handler') && !kind.includes('inherited-pre-handler') ? {
          preHandler: kind === 'callback-pre-handler'
            ? function (_req: any, _reply: any, done: any) { entered(); void gate.then(() => done()); }
            : async (_req: any, reply: any) => { await work(reply); },
        } : {}),
      }, async (_req, reply) => {
        if (!kind.includes('pre-handler')) await work(reply);
        return { ok: true };
      });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const connected = once(app.server, 'connection');
      const req = httpRequest(`http://127.0.0.1:${(app.server.address() as any).port}/work`, { method: 'POST', headers: auth }, (res) => res.resume());
      req.on('error', () => {});
      req.end();
      const [socket] = await connected;
      try {
        await began;
        const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
        req.destroy();
        await closed;
        expect(await lifecycle.status()).toMatchObject({ active_requests: 1, connections: 0 });
        await expect(lifecycle.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' });
        release();
        await vi.waitFor(async () => expect((await lifecycle.status()).active_requests).toBe(0));
        await expect(lifecycle.prepare(0)).resolves.toMatchObject({ prepared: true });
      } finally { release(); req.destroy(); await app.close(); }
    },
  );

  it('retains route hooks registered in an encapsulated plugin after an early response', async () => {
    const app = Fastify(), lifecycle = new Lifecycle(idle);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    registerLifecycle(app, lifecycle, true);
    app.register(async child => {
      child.get('/nested', {
        preHandler: async (_req, reply) => {
          reply.code(202).send('accepted');
          await pending;
        },
      }, () => 'handler should not run');
    });
    try {
      const response = await app.inject('/nested');
      expect(response.statusCode).toBe(202);
      expect((await lifecycle.status()).active_requests).toBe(1);
      await expect(lifecycle.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' });
      release();
      await vi.waitFor(async () => expect((await lifecycle.status()).active_requests).toBe(0));
      await expect(lifecycle.prepare(0)).resolves.toMatchObject({ prepared: true });
    } finally { release(); await app.close(); }
  });

  it('releases admission after validation and prehandler errors without entering the handler', async () => {
    const app = Fastify();
    const lifecycle = new Lifecycle(idle);
    registerLifecycle(app, lifecycle, true);
    app.post('/validation', { schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } } }, async () => ({ ok: true }));
    app.get('/rejected', { preHandler: async () => { throw new Error('rejected'); } }, async () => ({ ok: true }));
    try {
      expect((await app.inject({ method: 'POST', url: '/validation', payload: {} })).statusCode).toBe(400);
      expect((await app.inject('/rejected')).statusCode).toBe(500);
      expect((await lifecycle.status()).active_requests).toBe(0);
    } finally { await app.close(); }
  });

  it.each(['synchronous', 'delayed'])('supports a %s callback-hook early reply without done', async (kind) => {
    const app = Fastify();
    const lifecycle = new Lifecycle(idle);
    registerLifecycle(app, lifecycle, true);
    const handler = vi.fn(async () => ({ shouldNotRun: true }));
    app.get('/early', { preHandler: function (_req, reply, _done) {
      if (kind === 'delayed') setImmediate(() => { reply.code(403).send({ denied: true }); });
      else reply.code(403).send({ denied: true });
    } }, handler);
    try {
      expect((await app.inject('/early')).statusCode).toBe(403);
      expect(handler).not.toHaveBeenCalled();
      expect((await lifecycle.status()).active_requests).toBe(0);
    } finally { await app.close(); }
  });

  it('releases an incomplete request body after disconnect without invoking the handler', async () => {
    const app = Fastify();
    const lifecycle = new Lifecycle(idle);
    registerLifecycle(app, lifecycle, true);
    let admitted!: () => void;
    const began = new Promise<void>((resolve) => { admitted = resolve; });
    app.addHook('onRequest', async () => { admitted(); });
    const handler = vi.fn(async () => ({ ok: true }));
    app.post('/body', handler);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const connected = once(app.server, 'connection');
    const req = httpRequest(`http://127.0.0.1:${(app.server.address() as any).port}/body`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '1000' } });
    req.on('error', () => {}); req.write('{"incomplete":');
    const [socket] = await connected;
    try {
      await began;
      expect((await lifecycle.status()).active_requests).toBe(1);
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve())); req.destroy(); await closed;
      await vi.waitFor(async () => expect((await lifecycle.status()).active_requests).toBe(0));
      expect(handler).not.toHaveBeenCalled();
    } finally { req.destroy(); await app.close(); }
  });

  it('keeps a disconnected synchronous exec command active until the child process finishes', async () => {
    const { app, root } = await make();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const started = join(root, 'started'), proceed = join(root, 'proceed'), finished = join(root, 'finished');
    const script = `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(started)},'ready'); const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(proceed)})){clearInterval(timer);fs.writeFileSync(${JSON.stringify(finished)},'done')}},10)`;
    const body = JSON.stringify({ cmd: process.execPath, args: ['-e', script], timeout_ms: 10_000 });
    const connected = once(app.server, 'connection');
    const req = httpRequest(`http://127.0.0.1:${(app.server.address() as any).port}/api/v1/exec`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
    req.on('error', () => {}); req.end(body);
    const [socket] = await connected;
    const status = async () => (await app.inject({ url: '/api/v1/lifecycle', headers: auth })).json();
    try {
      await vi.waitFor(async () => expect(await readFile(started, 'utf8')).toBe('ready'));
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve())); req.destroy(); await closed;
      expect(await status()).toMatchObject({ active_requests: 1, running_jobs: 0 });
      expect((await app.inject({ method: 'POST', url: '/api/v1/lifecycle/prepare', headers: auth, payload: { idle_ms: 0 } })).statusCode).toBe(409);
      await writeFile(proceed, 'go');
      await vi.waitFor(async () => expect(await readFile(finished, 'utf8')).toBe('done'));
      await vi.waitFor(async () => expect((await status()).active_requests).toBe(0));
    } finally { await writeFile(proceed, 'go'); req.destroy(); await app.close(); }
  });

  it('keeps a disconnected MCP tool active after its HTTP adapter has returned', async () => {
    const { app, desktop } = await make();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const began = new Promise<void>((resolve) => { entered = resolve; });
    let adapterReturned = false;
    const handleRequest = StreamableHTTPServerTransport.prototype.handleRequest;
    const adapter = vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementation(async function (this: StreamableHTTPServerTransport, ...args) {
      try { return await handleRequest.apply(this, args); }
      finally { if ((args[2] as { method?: string } | undefined)?.method === 'tools/call') adapterReturned = true; }
    });
    vi.spyOn(desktop, 'screenshot').mockImplementation(async () => { entered(); await gate; throw new Error('finished tool'); });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as any).port}`;
    const headers: Record<string, string> = { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const initial = await fetch(base + '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'lifecycle-test', version: '1' } } }) });
    await initial.text();
    headers['mcp-session-id'] = initial.headers.get('mcp-session-id')!;
    headers['mcp-protocol-version'] = '2025-06-18';
    const initialized = await fetch(base + '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    await initialized.text();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'screenshot', arguments: {} } });
    const connected = once(app.server, 'connection');
    const req = httpRequest(base + '/mcp', { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, agent: false }, (res) => res.resume());
    req.on('error', () => {}); req.end(body);
    const [socket] = await connected;
    const status = async () => (await app.inject({ url: '/api/v1/lifecycle', headers: auth })).json();
    try {
      await began;
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve())); req.destroy(); await closed;
      await vi.waitFor(() => expect(adapterReturned).toBe(true));
      expect(await status()).toMatchObject({ active_requests: 1, running_jobs: 0 });
      expect((await app.inject({ method: 'POST', url: '/api/v1/lifecycle/prepare', headers: auth, payload: { idle_ms: 0 } })).statusCode).toBe(409);
      release();
      await vi.waitFor(async () => expect((await status()).active_requests).toBe(0));
    } finally { release(); req.destroy(); await app.close(); adapter.mockRestore(); }
  });

  it('keeps an upgraded WebSocket active until it closes, but not an open event stream', async () => {
    let now = 1000;
    const app = Fastify();
    await app.register(websocket);
    registerAuth(app, { token: 'secret-token' });
    const lifecycle = new Lifecycle(idle, () => now);
    registerLifecycle(app, lifecycle, false);
    app.get('/api/v1/events', async (_req, reply) => { openSse(reply, '/api/v1/events').send('hello', {}); });
    // Like the MCP SDK's GET /mcp: the handler stays pending while the stream is open.
    let endMcp!: () => void;
    app.get('/mcp', async (_req, reply) => {
      const sse = openSse(reply, '/mcp');
      sse.send('hello', {});
      await new Promise<void>((resolve) => { endMcp = resolve; sse.signal.addEventListener('abort', () => resolve()); });
    });
    app.get('/ws', { websocket: true }, (socket) => { socket.send('hello'); });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const abort = new AbortController();
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws', { headers: auth });
    try {
      await once(ws, 'message');
      expect(await lifecycle.status()).toMatchObject({ active_requests: 1, connections: 1 });
      now = 5000;
      for (const path of ['/api/v1/events', '/mcp']) {
        const response = await fetch(base + path, { headers: auth, signal: abort.signal });
        expect(response.status).toBe(200);
        await response.body!.getReader().read(); // the stream has started
      }
      expect(await lifecycle.status()).toMatchObject({ active_requests: 1, connections: 1, last_activity_at: 5000 }); // opening counts as activity
      await expect(lifecycle.prepare(0)).rejects.toMatchObject({ reason: 'not_idle' }); // the WebSocket
      ws.close();
      await once(ws, 'close');
      await vi.waitFor(async () => expect(await lifecycle.status()).toMatchObject({ active_requests: 0, connections: 0 }));
      await expect(lifecycle.prepare(0)).resolves.toMatchObject({ prepared: true }); // with both streams still open
    } finally { endMcp?.(); abort.abort(); ws.terminate(); await app.close(); }
  });
});
