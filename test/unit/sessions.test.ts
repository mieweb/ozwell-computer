import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaults } from '../../src/config.js';
import { Desktop } from '../../src/desktop.js';
import { ApiError } from '../../src/errors.js';
import { buildServer, type AppContext } from '../../src/server.js';
import { SessionRegistry, type Backend } from '../../src/sessions/registry.js';
import { checkDesktopLease } from '../../src/sessions/lease.js';

const auth = (id: string) => ({ authorization: 'Bearer host-token', 'x-ozwell-worker-id': id });
const cookie = { cookie: 'ozwell_computer_token=host-token', 'x-ozwell-viewer-id': randomUUID() };
const create = { type: 'shell', request_id: 'one' };
const log = pino({ level: 'silent' });
let app: FastifyInstance;
let ctx: AppContext;
const call = (worker: string, op: string, payload: object = {}) => app.inject({
  method: 'POST', url: '/api/v1/sessions/' + op, headers: auth(worker), payload,
});
const viewer = (action: string, session_id?: string) => app.inject({
  method: 'POST', url: '/api/v1/viewer/control', headers: cookie, payload: { action, session_id },
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fake(): Backend {
  return { start: async () => {}, close: async () => {}, execute: async args => ({ action: args.action, ref: randomUUID() }) };
}

describe('multi-agent computer', () => {
  beforeEach(async () => {
    const config = { ...defaults(), multiAgent: true, strictResponses: true };
    const desktop = new Desktop(config.display, log);
    ctx = { config, desktop, log, token: 'host-token', version: 'test', a11y: null, browser: null,
      updater: null, ptyAvailable: false, sessions: new SessionRegistry(fake, 4) };
    app = await buildServer(ctx);
    await app.ready();
  });
  afterEach(async () => { await app.close(); });

  it('scopes idempotent create, reconnect, jobs, explicit artifacts, quotas and closure by verified owner', async () => {
    const [a, retry, b] = await Promise.all(['a','a','b'].map(w => call(w, 'create_session', create)));
    const first = a.json().session_id;
    const second = b.json().session_id;
    expect(first).toBeTruthy();
    expect(first).toBe(retry.json().session_id);
    expect(first).not.toBe(second);
    expect((await call('a', 'list_sessions')).json().sessions).toHaveLength(1);
    expect((await call('a', 'get_session', { session_id: first })).json().session_id).toBe(first);
    expect((await call('a', 'create_session', { ...create, type: 'browser' })).statusCode).toBe(400);
    for (const op of ['get_session', 'close_session', 'shell_session']) {
      const args = op === 'shell_session' ? { action: 'output', cancel: true, job_id: 'other' } : {};
      expect((await call('b', op, { session_id: first, ...args })).statusCode).toBe(404);
    }
    const args = { session_id: first, action: 'run', command: 'echo test', request_id: 'command' };
    const run = await call('a', 'shell_session', args);
    expect(run.json().ref).toBeTruthy();
    expect((await call('a', 'shell_session', args)).json()).toEqual(run.json());
    expect((await call('a', 'shell_session', { ...args, command: 'other' })).statusCode).toBe(400);
    const { artifact_id } = (await call('a', 'share_artifact', { session_id: first, target_session_id: second, content: 'shared' })).json();
    const retryShare = await call('a', 'share_artifact', { session_id: first, target_session_id: second, content: 'shared' });
    expect(retryShare.json().artifact_id).toBe(artifact_id);
    expect((await call('b', 'read_artifact', { session_id: second, artifact_id })).json()).toEqual({ content: 'shared' });
    expect((await call('a', 'read_artifact', { session_id: first, artifact_id })).statusCode).toBe(404);
    await Promise.all(['c','d'].map(w => call(w, 'create_session', create)));
    expect((await call('e', 'create_session', create)).statusCode).toBe(429);
    await call('a', 'close_session', { session_id: first });
    expect((await call('a', 'get_session', { session_id: first })).statusCode).toBe(404);
    expect((await call('b', 'get_session', { session_id: second })).statusCode).toBe(200);
  });

  it('deduplicates reordered shell environment keys while rejecting changed values', async () => {
    const { session_id } = (await call('a', 'create_session', create)).json();
    const run = (env: Record<string, string>) => call('a', 'shell_session', {
      session_id, request_id: 'once', action: 'run', command: 'echo "$A $B"', env,
    });
    const [first, retry] = await Promise.all([run({ A: 'a', B: 'b' }), run({ B: 'b', A: 'a' })]);
    expect(first.json().ref).toBeTruthy();
    expect(retry.json()).toEqual(first.json());
    expect((await run({ B: 'changed', A: 'a' })).statusCode).toBe(400);
    expect((await run({ B: 'b', A: 'a' })).json()).toEqual(first.json());
  });

  it('retries a throttled operation with the same key but never replays an uncertain side effect', async () => {
    const execute = vi.fn()
      .mockRejectedValueOnce(new ApiError('rate_limited', 'Busy'))
      .mockResolvedValueOnce({ job_id: 'started' })
      .mockRejectedValueOnce(new ApiError('target_unavailable', 'Lost connection'));
    const registry = new SessionRegistry(() => ({ ...fake(), execute }));
    try {
      const { session_id } = await registry.create('owner', 'shell', 'create');
      const run = (key: string) => registry.execute('owner', session_id, 'shell', { action: 'run', command: 'test' }, key);
      await expect(run('one')).rejects.toMatchObject({ reason: 'rate_limited' });
      const retry = await Promise.all([run('one'), run('one')]);
      expect(retry).toEqual([{ job_id: 'started' }, { job_id: 'started' }]);
      expect(await run('one')).toEqual(retry[0]);
      for (let i = 0; i < 2; i++) await expect(run('two')).rejects.toMatchObject({ reason: 'target_unavailable' });
      expect(execute).toHaveBeenCalledTimes(3);
    } finally { await registry.dispose(); }
  });

  it('refreshes idle time for owner activity including artifacts and cached retries, but not passive access', async () => {
    vi.useFakeTimers();
    const registry = new SessionRegistry(fake);
    const minute = 60_000;
    try {
      const open = async (owner: string) => (await registry.create(owner, 'shell', 'create')).session_id;
      const [sender, reader, retryCreate, retryRun, idle] = await Promise.all(
        ['sender', 'reader', 'create', 'run', 'idle'].map(open));
      const run = () => registry.execute('run', retryRun, 'shell', { action: 'run', command: 'echo once' }, 'job');
      const result = await run();
      const { artifact_id } = registry.share('sender', sender, reader, 'copy');

      await vi.advanceTimersByTimeAsync(29 * minute);
      expect(registry.artifact('reader', reader, artifact_id).content).toBe('copy');
      const unsolicited = registry.share('sender', sender, idle, 'another copy');
      expect(await open('create')).toBe(retryCreate);
      expect(await run()).toEqual(result);
      expect(() => registry.artifact('sender', idle, unsolicited.artifact_id)).toThrow(/No such private session/);
      await registry.preview(idle, {});
      registry.list('idle');
      registry.list(null);

      await vi.advanceTimersByTimeAsync(minute);
      expect(registry.list(null).sessions.map(s => s.session_id)).toEqual([sender, reader, retryCreate, retryRun]);
      await vi.advanceTimersByTimeAsync(29 * minute);
      expect(registry.list(null).sessions).toHaveLength(0);
    } finally {
      await registry.dispose();
      vi.useRealTimers();
    }
  });

  it('reserves slots during teardown, clears crashed workers, and expires unattended sessions', async () => {
    const closing = barrier();
    const backends: Backend[] = [];
    const registry = new SessionRegistry(() => {
      const backend = fake();
      backends.push(backend);
      if (backends.length === 1) backend.close = () => closing.promise;
      return backend;
    }, 1, 100);
    try {
      const first = await registry.create('owner', 'shell', 'a');
      const stop = registry.close('owner', first.session_id);
      await expect(registry.create('owner', 'browser', 'b')).rejects.toMatchObject({ reason: 'rate_limited' });
      await expect(registry.inspect('owner', first.session_id)).rejects.toMatchObject({ reason: 'target_unavailable' });
      closing.resolve();
      await stop;
      await registry.create('owner', 'browser', 'b');
      backends[1].onExit!();
      await vi.waitFor(() => expect(registry.list('owner').sessions).toHaveLength(0));
      const idle = await registry.create('owner', 'shell', 'c');
      await registry.preview(idle.session_id, {});
      await vi.waitFor(() => expect(registry.list('owner').sessions).toHaveLength(0));
    } finally {
      closing.resolve();
      await registry.dispose();
    }
  });

  it('withdraws HTTP and MCP waiters on disconnect without releasing the active driver', async () => {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    await call('a', 'acquire_computer');
    for (const mcp of [false, true]) {
      const headers = { ...auth('b'), 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
      const controller = new AbortController();
      const url = base + (mcp ? '/mcp' : '/api/v1/sessions/wait_for_computer');
      let sid: string | null = null;
      if (mcp) {
        const init = await fetch(url, { method: 'POST', headers, body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize', params: {
            protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
          },
        }) });
        expect(init.headers.get('x-ozwell-multi-agent')).toBe('1');
        sid = init.headers.get('mcp-session-id');
        await init.text();
      }
      const pending = fetch(url, {
        method: 'POST', signal: controller.signal,
        headers: { ...headers, ...(sid && { 'mcp-session-id': sid }) },
        body: JSON.stringify(mcp ? { jsonrpc: '2.0', id: 2, method: 'tools/call',
          params: { name: 'wait_for_computer', arguments: {} } } : {}),
      }).then(res => res.text()).catch(() => undefined);
      try {
        await vi.waitFor(() => expect(ctx.lease!.status().waiting).toBe(1));
      } finally { controller.abort(); await pending; }
      await vi.waitFor(() => expect(ctx.lease!.status()).toMatchObject({ waiting: 0, driver: 'a' }));
    }
  });

  it('rejects identity, viewer and legacy shortcuts', async () => {
    const body = { method: 'POST' as const, url: '/api/v1/sessions/create_session', payload: create };
    for (const headers of [{ authorization: 'Bearer host-token' }, { ...cookie, 'x-ozwell-worker-id': 'a' }]) {
      expect((await app.inject({ ...body, headers })).statusCode).toBe(403);
    }
    expect((await call('a', 'create_session', { ...create, owner: 'b' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v1/viewer/control', headers: auth('a'), payload: { action: 'takeover' } })).statusCode).toBe(403);
    for (const url of ['/api/v1/fs', '/api/v1/exec/jobs', '/api/v1/pty', '/files/example']) {
      expect((await app.inject({ url, headers: auth('a') })).statusCode).toBeGreaterThanOrEqual(400);
    }
    expect((await app.inject({ method: 'POST', url: '/api/v1/apps/launch', headers: auth('a'), payload: { command: 'sh' } })).statusCode).toBe(403);
  });

  it('keeps independent jobs usable while a lease is held and another worker waits', async () => {
    const start = barrier(), unblock = barrier();
    const backend = fake();
    backend.execute = async args => {
      if (args.command === 'long') { start.resolve(); await unblock.promise; }
      return { done: true };
    };
    await ctx.sessions!.dispose();
    ctx.sessions = new SessionRegistry(() => backend);
    const { lease_id } = (await call('a', 'acquire_computer')).json();
    const pending = call('b', 'wait_for_computer', { timeout_ms: 5000 }).then(r => r.json());
    await vi.waitFor(() => expect(ctx.lease!.status().waiting).toBe(1));
    const createFor = async (worker: string, type: string) =>
      (await call(worker, 'create_session', { ...create, type })).json().session_id;
    const shell = await createFor('c', 'shell');
    const long = call('c', 'shell_session', { session_id: shell, action: 'run', command: 'long' }).then(r => r.json());
    await start.promise;
    try {
      const done = await Promise.all(['shell', 'browser', 'browser'].map(async (type, i) => {
        const worker = 'worker' + i;
        const session_id = await createFor(worker, type);
        return (await call(worker, type + '_session', { session_id, action: type === 'shell' ? 'run' : 'navigate' })).json();
      }));
      expect(done).toEqual([{ done: true }, { done: true }, { done: true }]);
      expect((await call('a', 'renew_computer_lease', { lease_id })).json().waiting).toBe(1);
    } finally { unblock.resolve(); }
    await long;
    await call('a', 'release_computer', { lease_id });
    expect((await pending).driver).toBe('b');
  });

  it('gates shared mutations at HTTP dispatch, enforces a fresh observation, and fences a queued action on human takeover', async () => {
    const reached = barrier(), resume = barrier();
    vi.spyOn(ctx.desktop, 'ctl').mockReturnValue({ windows: { list: async () => [] } } as any);
    vi.spyOn(ctx.desktop, 'keyboardAction').mockImplementation(async () => {
      reached.resolve();
      await resume.promise;
      checkDesktopLease();
      throw new Error('revoked input executed');
    });
    const { lease_id } = (await call('a', 'acquire_computer')).json();
    const type = (worker: string) => app.inject({ method: 'POST', url: '/api/v1/input/keyboard',
      headers: { ...auth(worker), 'x-ozwell-lease-id': lease_id }, payload: { action: 'type', text: 'A' } });
    expect((await type('a')).json().error.reason).toBe('observation_required');
    expect((await type('b')).json().error.reason).toBe('stale_lease');
    expect((await app.inject({ url: '/api/v1/windows', headers: auth('a') })).statusCode).toBe(200);
    const queued = type('a').then(r => r.json());
    await reached.promise;
    expect((await viewer('status')).json().controlling).toBe(false);
    expect((await viewer('takeover')).json().controlling).toBe(true);
    resume.resolve();
    expect((await queued).error.reason).toBe('stale_lease');
    expect((await call('a', 'acquire_computer')).json().error.reason).toBe('desktop_busy');
    await viewer('return');
    expect((await call('a', 'acquire_computer')).json().lease_id).not.toBe(lease_id);
  });

  it('binds MCP connections to the worker and keeps sessions across reconnects', async () => {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const connect = async (id: string) => {
      const client = new Client({ name: 'same-display-name', version: 'test' });
      const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: auth(id) } });
      await client.connect(transport);
      return { client, transport };
    };
    const a = await connect('a');
    const b = await connect('b');
    try {
      const names = (await a.client.listTools()).tools.map(t => t.name);
      expect(names).toContain('browser_session');
      expect(names).not.toContain('run_command');
      const result = await a.client.callTool({ name: 'create_session', arguments: create });
      const { session_id } = JSON.parse((result.content as any[])[0].text);
      expect(session_id).toBeTruthy();
      const bad = await fetch(base + '/mcp', { method: 'DELETE', headers: { ...auth('b'), 'mcp-session-id': a.transport.sessionId! } });
      expect(bad.status).toBe(403);
      expect((await b.client.callTool({ name: 'get_session', arguments: { session_id } })).isError).toBe(true);
      const grant = await a.client.callTool({ name: 'acquire_computer', arguments: {} });
      expect(JSON.parse((grant.content as any[])[0].text).lease_id).toBeTruthy();
      await a.transport.terminateSession();
      expect(ctx.lease!.status().driver).toBe(null);
      expect((await call('a', 'get_session', { session_id })).statusCode).toBe(200);
      expect((await viewer('preview', session_id)).json().action).toBe('list');
    } finally { await a.client.close(); await b.client.close(); }
  });
});
