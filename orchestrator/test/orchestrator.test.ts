import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.ts';
import { InstanceClient } from '../src/instance-client.ts';
import { Metrics } from '../src/metrics.ts';
import { loadCatalogs, observedArgs, proxiedTools, type ToolDef } from '../src/mcp.ts';
import { providerFromUri, registerProvider } from '../src/providers/index.ts';
import { generateId, type Computer, type Provider } from '../src/providers/types.ts';

const PSK = 'orchestrator-psk';
const catalog: ToolDef[] = [
  { name: 'screenshot', description: 'Capture', inputSchema: { type: 'object', properties: { max_dimension: { type: 'number' } } } },
  { name: 'slow', description: 'Slow', inputSchema: { type: 'object', properties: {} } },
  { name: 'click', description: 'Click', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] } },
];

/** Fake ozwell-computer MCP endpoint: records calls, checks its token. */
async function fakeInstance(token: string, port = 0, multiAgent = true, ready?: Promise<void>) {
  const workers = new Map<string, string | undefined>();
  const waiting = new Set<string>();
  const initialized: string[] = [], ended: string[] = [];
  const status = { initialized: 202, end: 200 };
  const calls: Array<{ name: string; args: any; client: string; worker?: string; sid?: string }> = [];
  const clients = new Map<string, string>();
  const app = Fastify();
  app.post('/mcp', async (req, reply) => {
    if (req.headers.authorization !== `Bearer ${token}`) return reply.code(401).send();
    const worker = req.headers['x-ozwell-worker-id'] as string | undefined;
    const m = req.body as any;
    if (m.method === 'initialize') {
      const sid = `sess-${clients.size + 1}`;
      clients.set(sid, m.params.clientInfo.name);
      workers.set(sid, worker);
      if (worker && multiAgent) reply.header('x-ozwell-multi-agent', '1');
      return reply.header('mcp-session-id', sid).send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
    }
    const sid = req.headers['mcp-session-id'] as string;
    if (worker !== workers.get(sid)) return reply.code(403).send();
    if (m.method === 'notifications/initialized') {
      initialized.push(sid);
      await ready;
      return reply.code(status.initialized).send();
    }
    if (m.method === 'tools/call') {
      if (m.params.name === 'wait_for_computer' && worker) {
        waiting.add(worker);
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 3000);
          reply.raw.once('close', () => { clearTimeout(timer); resolve(); });
        });
        waiting.delete(worker);
        if (reply.raw.destroyed) return;
      }
      if (m.params.name === 'slow') await new Promise((r) => setTimeout(r, 1500));
      calls.push({ name: m.params.name, args: m.params.arguments, client: clients.get(sid) ?? '', ...(worker && { worker, sid }) });
      return reply.send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `did ${m.params.name}` }] } });
    }
    return reply.code(400).send();
  });
  app.delete('/mcp', async (req, reply) => {
    const sid = req.headers['mcp-session-id'] as string;
    if (req.headers.authorization !== `Bearer ${token}` || !clients.has(sid) ||
        req.headers['x-ozwell-worker-id'] !== workers.get(sid) ||
        req.headers['mcp-protocol-version'] !== '2025-06-18') return reply.code(403).send();
    ended.push(sid);
    return reply.code(status.end).send();
  });
  app.get('/health', async (_r, reply) => reply.code(204).send());
  await app.listen({ port, host: '127.0.0.1' });
  return { app, calls, waiting, initialized, ended, status, url: `http://127.0.0.1:${(app.server.address() as any).port}` };
}

/** In-memory provider; every computer points at the fake instance. */
function memoryProvider(url: string, token: string): Provider & { all: Map<string, Computer> } {
  const all = new Map<string, Computer>();
  return {
    scheme: 'memory',
    all,
    async list(owner) { return [...all.values()].filter((c) => c.owner === owner); },
    async listAll() { return [...all.values()]; },
    async get(id) { return all.get(id) ?? null; },
    async create({ owner, displayName }) {
      const c: Computer = { id: generateId(), owner: owner.id, ownerName: owner.name, displayName, status: 'running', stopped: false, internalUrl: url, externalUrl: 'https://view.example', token };
      all.set(c.id, c);
      return c;
    },
    async start(id) {
      const c = { ...all.get(id)!, status: 'running', stopped: false, internalUrl: url };
      all.set(id, c);
      return c;
    },
    async destroy(id) { all.delete(id); },
  };
}

/** A stand-in for the site proxy answering 503; `onHit` runs on each request. */
async function unavailable(onHit: () => void) {
  const app = Fastify();
  app.all('/*', async (_r, reply) => { onHit(); return reply.code(503).type('text/html').send('<h1>503</h1>'); });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url: `http://127.0.0.1:${(app.server.address() as any).port}` };
}

/** Opens MCP sessions, then answers tools/call with a 503 carrying a JSON-RPC error body. */
async function rpcUnavailable(onHit: () => void) {
  const app = Fastify();
  app.post('/mcp', async (req, reply) => {
    const m = req.body as any;
    if (m.method === 'initialize') return reply.header('mcp-session-id', 's1').send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18' } });
    if (!m.id) return reply.code(202).send();
    onHit();
    return reply.code(503).send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Service Unavailable' } });
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url: `http://127.0.0.1:${(app.server.address() as any).port}` };
}

let instance: Awaited<ReturnType<typeof fakeInstance>>;
let provider: ReturnType<typeof memoryProvider>;
let app: FastifyInstance;
let base: string;

let sequence = 0;
async function rpc(user: string | null, method: string, params: object = {}, auth = PSK, extra: Record<string, string> = {}, id: number | string = ++sequence) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...(user ? { 'x-ozwell-user-id': user, 'x-ozwell-user-name': `Name of ${user}` } : {}),
      ...extra,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : id, method, params }),
  });
  const ct = r.headers.get('content-type') ?? '';
  const raw = await r.text();
  const sse = ct.includes('text/event-stream') ? raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('') : raw;
  let body: any = sse;
  try { body = JSON.parse(sse); } catch { /* text */ }
  return { status: r.status, body };
}
const tool = async (user: string, name: string, args: object = {}, extra: Record<string, string> = {}) => {
  const r = await rpc(user, 'tools/call', { name, arguments: args }, PSK, extra);
  const res = r.body.result;
  return { isError: !!res.isError, data: (() => { try { return JSON.parse(res.content[0].text); } catch { return res.content[0].text; } })() };
};

beforeAll(async () => {
  instance = await fakeInstance('inst-token');
  provider = memoryProvider(instance.url, 'inst-token');
  // No cache: these tests edit the provider's records directly while the old address keeps
  // answering, which a real stopped or moved computer can't (the cache is tested below).
  const multiAgentCatalog: ToolDef[] = [
    ...catalog.slice(0, 2),
    { name: 'click', inputSchema: { type: 'object', properties: { x: {}, y: {}, lease_id: {} }, required: ['x', 'y', 'lease_id'] } },
    { name: 'create_session', inputSchema: { type: 'object', properties: {} } },
    { name: 'wait_for_computer', inputSchema: { type: 'object', properties: {} } },
  ];
  app = await buildServer({ provider, catalog, multiAgentCatalog, client: new InstanceClient(), version: 't', psk: PSK, readyTimeoutMs: 5000, cache: null });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as any).port}`;
});
afterAll(async () => { await app.close(); await instance.app.close(); });

describe('auth and headers', () => {
  it('requires the PSK and the Ozwell user id', async () => {
    expect((await rpc('alice', 'tools/list', {}, '')).status).toBe(401);
    expect((await rpc('alice', 'tools/list', {}, 'wrong')).status).toBe(401);
    expect((await rpc(null, 'tools/list')).status).toBe(400);
    expect((await fetch(`${base}/health`)).status).toBe(204);
  });
});

describe('legacy and multi-agent catalogs', () => {
  const headers = { 'x-ozwell-worker-id': 'a' };
  const list = async (extra: Record<string, string> = {}): Promise<ToolDef[]> =>
    (await rpc('catalogs', 'tools/list', {}, PSK, extra)).body.result.tools;

  async function withCatalogs(files: ReturnType<typeof loadCatalogs>, fn: () => Promise<void>) {
    const server = await buildServer({ provider, ...files, client: new InstanceClient(), version: 't', psk: PSK });
    const previous = base;
    base = await server.listen({ port: 0, host: '127.0.0.1' });
    try { await fn(); } finally { base = previous; await server.close(); }
  }

  it('serves each bundled schema unchanged apart from instance routing, even with interleaved requests', async () => {
    const files = loadCatalogs({});
    const before = structuredClone(files);
    await withCatalogs(files, async () => {
      const [legacy, workers] = await Promise.all([list(), list(headers)]);
      expect(legacy.slice(5)).toEqual(proxiedTools(before.catalog));
      expect(workers.slice(2)).toEqual(proxiedTools(before.multiAgentCatalog!, true));
      expect(legacy.find(t => t.name === 'click')!.inputSchema.properties).not.toHaveProperty('lease_id');
      expect(workers.find(t => t.name === 'click')!.inputSchema.required).toContain('lease_id');
      expect(legacy.map(t => t.name)).toContain('run_command');
      expect(legacy.map(t => t.name)).not.toContain('create_session');
      expect(workers.map(t => t.name)).toContain('create_session');
      expect(workers.map(t => t.name)).not.toContain('run_command');
      const { instance_id } = (await tool('catalogs', 'create_computer')).data;
      const count = instance.calls.length;
      expect((await tool('catalogs', 'create_session', { instance_id })).isError).toBe(true);
      expect((await tool('catalogs', 'run_command', { instance_id }, headers)).isError).toBe(true);
      expect(instance.calls).toHaveLength(count);
      expect(await list()).toEqual(legacy);
      expect(files).toEqual(before);
    });
  });

  it('keeps a custom allowlist intact and requires a separate opt-in worker catalog', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oz-catalog-'));
    const legacy = join(dir, 'mcp-tools.json');
    const workers = join(dir, 'workers.json');
    const custom: ToolDef = { name: 'custom', inputSchema: { type: 'object', properties: { lease_id: { type: 'string' } }, required: ['lease_id'] } };
    try {
      writeFileSync(legacy, JSON.stringify({ tools: [custom] }));
      // An older installation may have only the bundled legacy file.
      expect(loadCatalogs({}, pathToFileURL(dir + sep)).multiAgentCatalog).toBeUndefined();
      await withCatalogs(loadCatalogs({ TOOL_CATALOG: legacy }), async () => {
        expect((await list()).slice(5)).toEqual(proxiedTools([custom]));
        for (const method of ['tools/list', 'tools/call']) {
          expect((await rpc('catalogs', method, { name: 'custom' }, PSK, headers)).status).toBe(403);
        }
      });
      writeFileSync(workers, JSON.stringify({ tools: [catalog[0]] }));
      await withCatalogs(loadCatalogs({ TOOL_CATALOG: legacy, MULTI_AGENT_TOOL_CATALOG: workers }), async () => {
        expect((await list(headers)).slice(2)).toEqual(proxiedTools([catalog[0]], true));
        expect((await list()).slice(5)).toEqual(proxiedTools([custom]));
        expect((await tool('catalogs', 'custom', {}, headers)).data.error.reason).toBe('invalid_request');
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects worker catalogs that would expose unrestricted or lifecycle tools', async () => {
    for (const name of ['run_command', 'destroy_computer']) {
      const client = new InstanceClient();
      try {
        const multiAgentCatalog = [{ ...catalog[0], name }];
        await expect(buildServer({ provider, catalog, multiAgentCatalog, client, version: 't', psk: PSK }))
          .rejects.toThrow(/Invalid worker catalog/);
      } finally { client.close(); }
    }
  });
});

describe('trusted workers', () => {
  const identity = (id: string) => ({ 'x-ozwell-agent-name': 'Reviewer', 'x-ozwell-worker-id': id });
  it('keeps workers with identical display names separate, and never exposes the host token', async () => {
    const user = 'workers';
    const { instance_id } = (await tool(user, 'create_computer')).data;
    const a = identity('a'), b = identity('b');
    const listed = (await rpc(user, 'tools/list', {}, PSK, a)).body.result.tools;
    expect(listed.map((t: any) => t.name)).toEqual(['list_computers', 'get_computer', 'screenshot', 'slow', 'click', 'create_session', 'wait_for_computer']);
    expect(listed.find((t: any) => t.name === 'click').inputSchema.required).toContain('lease_id');
    for (const name of ['get_computer', 'list_computers']) {
      const r = await tool(user, name, { instance_id }, a);
      expect(r.isError).toBe(false);
      expect(JSON.stringify(r.data)).not.toContain('inst-token');
    }
    for (const name of ['create_computer', 'start_computer', 'destroy_computer', 'run_command']) {
      expect((await tool(user, name, { instance_id }, a)).isError).toBe(true);
    }
    const before = instance.calls.length;
    for (const headers of [a, b, a]) {
      expect((await tool(user, 'create_session', { instance_id, type: 'shell' }, headers)).isError).toBe(false);
    }
    const calls = instance.calls.slice(before);
    expect(calls.map(c => c.worker)).toEqual(['a', 'b', 'a']);
    expect(calls[0].sid).toBe(calls[2].sid);
    expect(calls[0].sid).not.toBe(calls[1].sid);
    expect(calls[0].args).toEqual({ type: 'shell' });
    const fresh = identity('parallel');
    const parallel = await Promise.all([1, 2, 3].map(() => tool(user, 'screenshot', { instance_id }, fresh)));
    expect(parallel.every(r => !r.isError)).toBe(true);
    expect(new Set(instance.calls.slice(-3).map(c => c.sid)).size).toBe(1);
    expect((await tool('someone-else', 'create_session', { instance_id }, a)).isError).toBe(true);
    expect((await rpc(user, 'tools/list', {}, PSK, identity('a/b'))).status).toBe(400);
    expect((await rpc(user, 'tools/list', {}, 'wrong', a)).status).toBe(401);
  });

  it('cancels a desktop wait from a separate POST only for the matching user, worker and request ID', async () => {
    const user = 'cancel-owner';
    const { instance_id } = (await tool(user, 'create_computer')).data;
    const worker = identity('queued');
    const wait = () => rpc(user, 'tools/call', { name: 'wait_for_computer', arguments: { instance_id } }, PSK, worker, 0);
    const cancel = (owner: string, id: string, requestId: string | number) =>
      rpc(owner, 'notifications/cancelled', { requestId }, PSK, identity(id));
    const pending = wait();
    await expect.poll(() => instance.waiting.has('queued')).toBe(true);
    for (const response of await Promise.all([
      cancel('different-user', 'queued', 0), cancel(user, 'other', 0), cancel(user, 'queued', '0'),
    ])) expect(response.status).toBe(202);
    expect(instance.waiting.has('queued')).toBe(true);
    const duplicate = await rpc(user, 'tools/call', { name: 'screenshot', arguments: { instance_id } }, PSK, worker, 0);
    expect(duplicate.body.result.isError).toBe(true);
    expect((await cancel(user, 'queued', 0)).status).toBe(202);
    await expect.poll(() => instance.waiting.has('queued')).toBe(false);
    expect((await pending).body.result.isError).toBe(true);
    // A completed request must leave no cancellation state behind.
    const next = await rpc(user, 'tools/call', { name: 'screenshot', arguments: { instance_id } }, PSK, worker, 0);
    expect(next.body.result.content[0].text).toBe('did screenshot');
  });

  it.each([true, false])('cancels a call during handshake (another caller waiting: %s)', async (shared) => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const target = await fakeInstance('token', 0, true, gate);
    const client = new InstanceClient();
    const call = (signal?: AbortSignal) => client.callTool('key', target.url, 'token', 'example', 'screenshot', {}, 'a', signal);
    const cancel = new AbortController();
    try {
      let error: Error | undefined;
      const first = call(cancel.signal).catch(e => { error = e; });
      await expect.poll(() => target.initialized.length).toBe(1);
      const other = call(shared ? undefined : cancel.signal).catch(e => e);
      cancel.abort();
      // The cancelled caller should return while the instance is still blocked.
      await expect.poll(() => error?.message).toMatch(/cancel/i);
      expect(target.calls).toHaveLength(0);
      if (!shared) await expect.poll(() => target.ended).toEqual(['sess-1']);
      release();
      await first;
      if (shared) expect((await other).content[0].text).toBe('did screenshot');
      else {
        expect((await other).message).toMatch(/cancel/i);
        await call();
      }
      expect(target.calls.map(c => c.sid)).toEqual([shared ? 'sess-1' : 'sess-2']);
      expect(target.ended).toEqual(shared ? [] : ['sess-1']);
    } finally { release(); client.close(); await target.app.close(); }
  });

  it.each(['cancelled', 'malformed'])('releases the session from headers when the initialize body is %s', async mode => {
    const client = new InstanceClient();
    const cancel = new AbortController();
    const fetcher = vi.spyOn(globalThis, 'fetch');
    let reading = false;
    fetcher.mockImplementationOnce(async (_url, opts) => {
      const res = new Response('{"result":', {
        headers: { 'mcp-session-id': 'issued', 'x-ozwell-multi-agent': '1' },
      });
      if (mode === 'cancelled') {
        res.text = () => new Promise((_, reject) => {
          reading = true;
          opts!.signal!.addEventListener('abort', () => reject(new Error('interrupted')), { once: true });
        });
      }
      return res;
    }).mockResolvedValue(new Response(null, { status: 204 }));
    try {
      const result = client.callTool('key', 'http://fixture.invalid', 'token', 'example', 'click', {}, 'worker', cancel.signal);
      if (mode === 'cancelled') {
        await expect.poll(() => reading).toBe(true);
        cancel.abort();
      }
      await expect(result).rejects.toThrow();
      await expect.poll(() => fetcher.mock.calls.length).toBe(2);
      expect(fetcher.mock.calls[1]).toMatchObject(['http://fixture.invalid/mcp', {
        method: 'DELETE', redirect: 'error', headers: {
          authorization: 'Bearer token', 'mcp-session-id': 'issued',
          'mcp-protocol-version': '2025-06-18', 'x-ozwell-worker-id': 'worker',
        },
      }]);
    } finally { client.close(); fetcher.mockRestore(); }
  });

  it('closes each rejected transport without initializing or forwarding work when isolation is unconfirmed', async () => {
    const old = await fakeInstance('old', 0, false);
    const client = new InstanceClient();
    try {
      for (let i = 0; i < 2; i++) {
        if (i === 1) old.status.end = 503; // Cleanup failure must not mask the isolation error.
        await expect(client.callTool('one', old.url, 'old', 'example', 'click', {}, 'a')).rejects.toThrow(/isolation/);
      }
      expect(old.ended).toEqual(['sess-1', 'sess-2']);
      expect(old.initialized).toEqual([]);
      expect(old.calls).toHaveLength(0);
    } finally { await client.close(); await old.app.close(); }
  });

  it('cleans up an unsuccessful initialized notification and retries with a fresh transport', async () => {
    const target = await fakeInstance('token');
    const client = new InstanceClient();
    const call = () => client.callTool('one', target.url, 'token', 'example', 'click', {}, 'a');
    try {
      target.status.initialized = 400;
      await expect(call()).rejects.toThrow(/initialized notification failed/);
      expect(target.ended).toEqual(['sess-1']);
      expect(target.calls).toHaveLength(0);
      target.status.initialized = 202;
      await call();
      expect(target.initialized).toEqual(['sess-1', 'sess-2']);
      expect(target.calls).toMatchObject([{ sid: 'sess-2' }]);
    } finally { client.close(); await target.app.close(); }
  });

  it('redacts private and malformed worker requests before logging or tracing', () => {
    const secret = { instance_id: 'one', text: 'private', value: 'private' };
    for (const name of ['browser_session', 'shell_session', 'share_artifact']) {
      expect(observedArgs(name, secret)).toEqual({ instance_id: 'one' });
    }
    expect(observedArgs('type_text', secret, 'worker')).toEqual({ instance_id: 'one' });
    expect(observedArgs('click', { ...secret, lease_id: 'secret' })).toEqual({ instance_id: 'one' });
  });
});

describe('tools', () => {
  it('lists management tools and every computer tool with a required instance_id', async () => {
    const tools = (await rpc('alice', 'tools/list')).body.result.tools;
    expect(tools.map((t: any) => t.name)).toEqual(['list_computers', 'create_computer', 'get_computer', 'start_computer', 'destroy_computer', 'screenshot', 'slow', 'click']);
    const click = tools.find((t: any) => t.name === 'click');
    expect(click.inputSchema.required).toEqual(['instance_id', 'x', 'y']);
    expect(click.inputSchema.properties).toHaveProperty('instance_id');
  });

  it('creates per-user computers that other users cannot see or use', async () => {
    const a = (await tool('alice', 'create_computer', { display_name: 'Alice box' })).data;
    expect(a.instance_id).toMatch(/^ozc-[a-z2-7]{10}$/);
    expect(a.viewer_url).toBe('https://view.example/?token=inst-token');
    expect(a.ready).toBe(true);
    expect((await tool('alice', 'list_computers')).data.computers.map((c: any) => c.instance_id)).toEqual([a.instance_id]);
    expect((await tool('bob', 'list_computers')).data.computers).toEqual([]);
    for (const name of ['get_computer', 'start_computer', 'destroy_computer', 'screenshot']) {
      const r = await tool('bob', name, { instance_id: a.instance_id });
      expect(r.isError).toBe(true);
      expect(r.data.error.reason).toBe('target_unavailable');
    }
    expect((await tool('alice', 'get_computer', { instance_id: a.instance_id })).data.display_name).toBe('Alice box');
  });

  it('proxies calls to the instance with its token, minus instance_id', async () => {
    const a = (await tool('alice', 'list_computers')).data.computers[0];
    const r = await tool('alice', 'click', { instance_id: a.instance_id, x: 10, y: 20 });
    expect(r).toEqual({ isError: false, data: 'did click' });
    expect(instance.calls.at(-1)).toEqual({ name: 'click', args: { x: 10, y: 20 }, client: 'agent' });
    expect((await tool('alice', 'click', { x: 1, y: 2 })).data.error.reason).toBe('invalid_request');
  });

  it('names the agent on the computer by X-Ozwell-Agent-Name, never by the user name', async () => {
    const a = (await tool('alice', 'list_computers')).data.computers[0];
    await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 1 }, { 'x-ozwell-agent-name': 'Planner' });
    expect(instance.calls.at(-1)?.client).toBe('Planner');
    await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 1 });
    expect(instance.calls.at(-1)?.client).toBe('agent');
  });

  it('sends response headers before a slow tool finishes (clients enforce a header deadline)', async () => {
    const a = (await tool('alice', 'list_computers')).data.computers[0];
    const t0 = Date.now();
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${PSK}`, 'x-ozwell-user-id': 'alice', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'slow', arguments: { instance_id: a.instance_id } } }),
    });
    const headersAfter = Date.now() - t0;
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    expect(headersAfter).toBeLessThan(1000);
    expect(await r.text()).toContain('did slow');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
  });

  it('reports stopped computers and starts them', async () => {
    const a = (await tool('alice', 'list_computers')).data.computers[0];
    expect(a).toMatchObject({ status: 'running', stopped: false });
    provider.all.set(a.instance_id, { ...provider.all.get(a.instance_id)!, status: 'exited', stopped: true, internalUrl: undefined });
    expect((await tool('alice', 'list_computers')).data.computers[0]).toMatchObject({ status: 'exited', stopped: true });
    const r = await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 2 });
    expect(r.isError).toBe(true);
    expect(r.data.error.reason).toBe('computer_stopped');
    expect(r.data.error.message).toContain(`call start_computer with instance_id "${a.instance_id}"`);
    expect((await tool('alice', 'start_computer', { instance_id: a.instance_id })).data).toMatchObject({ stopped: false, ready: true });
    expect(await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 2 })).toEqual({ isError: false, data: 'did click' });
  });

  it('checks the provider when a computer answers 503 or refuses connections', async () => {
    const a = (await tool('alice', 'list_computers')).data.computers[0];
    const set = (patch: Partial<Computer>) => provider.all.set(a.instance_id, { ...provider.all.get(a.instance_id)!, ...patch });
    // the platform stopped it after the orchestrator looked it up
    const proxy = await unavailable(() => set({ status: 'offline', stopped: true }));
    set({ internalUrl: proxy.url });
    const stopped = await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 2 });
    expect(stopped.data.error.reason).toBe('computer_stopped');
    // still running per the provider: the original error, no start_computer advice
    const busy = await unavailable(() => undefined);
    set({ status: 'running', stopped: false, internalUrl: busy.url });
    const running = await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 2 });
    expect(running.data.error.reason).toBe('target_unavailable');
    expect(running.data.error.message).toContain('HTTP 503');
    expect(running.data.error.message).not.toContain('start_computer');
    await proxy.app.close();
    await busy.app.close();
    // connection refused (nothing listens there any more)
    set({ internalUrl: proxy.url });
    const refused = await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 2 });
    expect(refused.data.error.reason).toBe('target_unavailable');
    expect(refused.data.error.message).not.toContain('start_computer');
    const get = provider.get;
    let gets = 0;
    provider.get = async (id) => { const c = await get(id); return ++gets > 1 ? { ...c!, status: 'offline', stopped: true } : c; };
    expect((await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 2 })).data.error.reason).toBe('computer_stopped');
    provider.get = get;
    set({ stopped: true, status: 'offline' });
    expect((await tool('alice', 'start_computer', { instance_id: a.instance_id })).data.ready).toBe(true);
  });

  it('treats a 503 with a JSON-RPC error body like any 503, and keeps the error if the status check fails', async () => {
    const a = (await tool('alice', 'list_computers')).data.computers[0];
    const set = (patch: Partial<Computer>) => provider.all.set(a.instance_id, { ...provider.all.get(a.instance_id)!, ...patch });
    const proxy = await rpcUnavailable(() => set({ status: 'offline', stopped: true }));
    set({ internalUrl: proxy.url });
    expect((await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 2 })).data.error.reason).toBe('computer_stopped');
    set({ status: 'running', stopped: false });
    const get = provider.get;
    let gets = 0;
    provider.get = async (id) => { if (++gets > 1) throw new Error('provider API timed out'); return get(id); };
    const r = await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 2 });
    provider.get = get;
    await proxy.app.close();
    expect(r.data.error).toMatchObject({ reason: 'target_unavailable', message: expect.stringContaining('HTTP 503') });
    set({ status: 'running', stopped: false, internalUrl: instance.url });
  });

  it('releases the connection of a 503 that keeps streaming its body', async () => {
    const a = (await tool('alice', 'list_computers')).data.computers[0];
    const set = (patch: Partial<Computer>) => provider.all.set(a.instance_id, { ...provider.all.get(a.instance_id)!, ...patch });
    let closed = false;
    const proxy = Fastify();
    proxy.post('/mcp', async (req, reply) => {
      req.raw.socket.once('close', () => { closed = true; });
      reply.hijack();
      reply.raw.writeHead(503, { 'content-type': 'text/html' });
      const tick = setInterval(() => reply.raw.write('x'.repeat(16_384)), 10);
      reply.raw.once('close', () => clearInterval(tick));
    });
    await proxy.listen({ port: 0, host: '127.0.0.1' });
    set({ status: 'running', stopped: false, internalUrl: `http://127.0.0.1:${(proxy.server.address() as any).port}` });
    expect((await tool('alice', 'click', { instance_id: a.instance_id, x: 1, y: 2 })).data.error.message).toContain('HTTP 503');
    for (let i = 0; i < 50 && !closed; i++) await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(true);
    set({ internalUrl: instance.url });
    await proxy.close();
  });

  it('is not ready while the provider still reports it stopped', async () => {
    const a = (await tool('alice', 'list_computers')).data.computers[0];
    const c = provider.all.get(a.instance_id)!;
    const start = provider.start;
    // /health already answers, but the platform's status lags behind
    provider.start = async (id) => { const s = { ...c, status: 'offline', stopped: true, internalUrl: instance.url }; provider.all.set(id, s); return s; };
    provider.all.set(a.instance_id, { ...c, status: 'offline', stopped: true });
    setTimeout(() => provider.all.set(a.instance_id, { ...c, status: 'running', stopped: false }), 2000);
    const r = (await tool('alice', 'start_computer', { instance_id: a.instance_id })).data;
    provider.start = start;
    expect(r).toMatchObject({ stopped: false, ready: true });
  });

  it('destroys', async () => {
    const a = (await tool('alice', 'list_computers')).data.computers[0];
    expect((await tool('alice', 'destroy_computer', { instance_id: a.instance_id })).data.ok).toBe(true);
    expect((await tool('alice', 'list_computers')).data.computers).toEqual([]);
  });
});

describe('quota', () => {
  it('refuses create_computer at the per-user limit and lists the existing computers', async () => {
    const provider = memoryProvider(instance.url, 'inst-token');
    const q = await buildServer({ provider, catalog, client: new InstanceClient(), version: 't', psk: PSK, readyTimeoutMs: 5000, maxInstances: 1 });
    await q.listen({ port: 0, host: '127.0.0.1' });
    const prev = base;
    base = `http://127.0.0.1:${(q.server.address() as any).port}`;
    try {
      const tools = (await rpc('carol', 'tools/list')).body.result.tools;
      expect(tools.find((t: any) => t.name === 'create_computer').description).toMatch(/at most 1 computer/);
      const a = (await tool('carol', 'create_computer', { display_name: 'first' })).data;
      const r = await tool('carol', 'create_computer');
      expect(r.isError).toBe(true);
      expect(r.data.error.reason).toBe('quota_exceeded');
      expect(r.data.error.message).toMatch(/destroy_computer/);
      expect(r.data.computers.map((c: any) => [c.instance_id, c.display_name])).toEqual([[a.instance_id, 'first']]);
      expect((await provider.list('carol')).length).toBe(1);
      // Quota is per user.
      expect((await tool('dave', 'create_computer')).isError).toBe(false);
      // Destroying frees it up.
      await tool('carol', 'destroy_computer', { instance_id: a.instance_id });
      expect((await tool('carol', 'create_computer')).isError).toBe(false);
    } finally {
      base = prev;
      await q.close();
    }
  });

  it('is unlimited and unmentioned by default', async () => {
    const tools = (await rpc('alice', 'tools/list')).body.result.tools;
    expect(tools.find((t: any) => t.name === 'create_computer').description).not.toMatch(/at most/);
  });
});

describe('providers', () => {
  it('dispatches on the URI scheme', async () => {
    registerProvider('memtest', (uri) => ({ ...memoryProvider('x', 'y'), scheme: `memtest:${uri.hostname}` }));
    expect((await providerFromUri('memtest://abc')).scheme).toBe('memtest:abc');
    expect((await providerFromUri('docker:///var/run/docker.sock')).scheme).toBe('docker');
    await expect(providerFromUri('nope://x')).rejects.toThrow(/no provider for scheme "nope"/);
  });
  it('docker reports exited containers as stopped and starts them', async () => {
    const state = { Status: 'exited' };
    const started: string[] = [];
    const docker = Fastify();
    docker.get('/containers/:id/json', async (req) => ({
      Name: `/${(req.params as any).id}`, State: state,
      Config: { Labels: { 'org.mieweb.ozwell-computer.managed': 'true', 'org.mieweb.ozwell-computer.owner': 'u-1' }, Env: ['OZWELL_COMPUTER_TOKEN=t'] },
      NetworkSettings: { Networks: state.Status === 'running' ? { bridge: { IPAddress: '172.17.0.9' } } : {} },
    }));
    docker.post('/containers/:id/start', async (req, reply) => {
      started.push((req.params as any).id);
      const already = state.Status === 'running';
      state.Status = 'running';
      return reply.code(already ? 304 : 204).send();
    });
    await docker.listen({ port: 0, host: '127.0.0.1' });
    const p = await providerFromUri(`docker://127.0.0.1:${(docker.server.address() as any).port}`);
    expect(await p.get('ozc-x')).toMatchObject({ status: 'exited', stopped: true, internalUrl: undefined });
    expect(await p.start('ozc-x')).toMatchObject({ status: 'running', stopped: false, internalUrl: 'http://172.17.0.9:8080' });
    await p.start('ozc-x'); // 304
    expect(started).toEqual(['ozc-x', 'ozc-x']);
    await docker.close();
  });
  it('generates DNS-label ids', () => {
    for (let i = 0; i < 50; i++) expect(generateId()).toMatch(/^[a-z][a-z0-9-]{0,62}$/);
  });
  it('proxiedTools leaves the catalog untouched', () => {
    proxiedTools(catalog);
    expect(catalog.find((t) => t.name === 'click')!.inputSchema.required).toEqual(['x', 'y']);
  });
  it('docker applies optional multi-agent limits and passes through frame ancestors', async () => {
    const created: any[] = [];
    const docker = Fastify();
    docker.post('/containers/create', async (req) => { created.push(req.body); return { Id: 'x' }; });
    docker.post('/containers/:id/start', async (_req, reply) => reply.code(204).send());
    docker.get('/containers/:id/json', async () => ({ Name: '/c', Config: created[0], State: { Status: 'running' } }));
    await docker.listen({ port: 0, host: '127.0.0.1' });
    const port = (docker.server.address() as any).port;
    const p = await providerFromUri(`docker://127.0.0.1:${port}`, { COMPUTER_FRAME_ANCESTORS: 'https://app.ozwell.ai', COMPUTER_MULTI_AGENT: 'true' });
    const c = await p.create({ owner: { id: 'u' } });
    await docker.close();
    expect(created[0].Env).toContain('OZWELL_COMPUTER_FRAME_ANCESTORS=https://app.ozwell.ai');
    expect(created[0].Env).toContain('OZWELL_COMPUTER_MULTI_AGENT=true');
    expect(created[0].Env).toContain('OZWELL_BROWSER_TMPDIR=/ozwell-browser-tmp');
    expect(created[0].HostConfig.Tmpfs['/ozwell-browser-tmp']).toContain('size=512m');
    expect(created[0].HostConfig.Memory).toBe(4 * 1024 ** 3);
    expect(created[0].Env).toContain(`OZWELL_COMPUTER_TOKEN=${c.token}`);
  });
});

describe('logging', () => {
  it('logs tool calls with full arguments through the app logger by default', async () => {
    const lines: any[] = [];
    const stream = { write: (s: string) => { lines.push(JSON.parse(s)); } };
    const l = await buildServer({
      provider: memoryProvider(instance.url, 'inst-token'), catalog, client: new InstanceClient(), version: 't', psk: PSK,
      readyTimeoutMs: 5000, logger: { level: 'info', stream },
    });
    await l.listen({ port: 0, host: '127.0.0.1' });
    const prev = base;
    base = `http://127.0.0.1:${(l.server.address() as any).port}`;
    try {
      await tool('erin', 'list_computers', { extra: 1 });
      const line = lines.find((x) => x.msg === 'tool call');
      expect(line).toMatchObject({ component: 'mcp', tool: 'list_computers', user: 'erin', args: { extra: 1 } }); // no email: the id
      await tool('erin', 'list_computers', {}, { 'x-ozwell-user-email': 'erin@example.com' });
      expect(lines.filter((x) => x.msg === 'tool call').at(-1)).toMatchObject({ user: 'erin@example.com' });
    } finally {
      base = prev;
      await l.close();
    }
  });
});

describe('computers that report stopped while they are created (opensource-server)', () => {
  /** creating → offline (stopped) → running, one step per provider read after `offlineReads`. */
  function provisioningProvider(url: string, offlineReads: number) {
    const all = new Map<string, Computer>();
    const reads = new Map<string, number>();
    const created = new Set<string>();
    let starts = 0;
    const p: Provider & { starts: () => number; add: (c: Computer) => void } = {
      scheme: 'memory',
      starts: () => starts,
      add: (c) => { all.set(c.id, c); },
      async list(owner) { return [...all.values()].filter((c) => c.owner === owner); },
      async listAll() { return [...all.values()]; },
      async get(id) {
        const c = all.get(id);
        if (!c || !created.has(id)) return c ?? null; // added by the test: as stored
        const n = (reads.get(id) ?? 0) + 1;
        reads.set(id, n);
        return n <= offlineReads ? { ...c, status: 'offline', stopped: true } : { ...c, status: 'running', stopped: false };
      },
      async create({ owner }) {
        const c: Computer = { id: generateId(), owner: owner.id, status: 'creating', stopped: false, internalUrl: url, token: 'inst-token', createdAt: new Date().toISOString() };
        all.set(c.id, c);
        created.add(c.id);
        return c;
      },
      async start(id) { starts++; return all.get(id)!; },
      async destroy(id) { all.delete(id); },
    };
    return p;
  }

  async function withServer(p: Provider, readyTimeoutMs: number, fn: () => Promise<void>) {
    const s = await buildServer({ provider: p, catalog, client: new InstanceClient(), version: 't', psk: PSK, readyTimeoutMs });
    await s.listen({ port: 0, host: '127.0.0.1' });
    const prev = base;
    base = `http://127.0.0.1:${(s.server.address() as any).port}`;
    try { await fn(); } finally { base = prev; await s.close(); }
  }

  it('create_computer waits through the brief offline and comes back ready', async () => {
    const p = provisioningProvider(instance.url, 2);
    await withServer(p, 8000, async () => {
      const r = await tool('fay', 'create_computer');
      expect(r.data).toMatchObject({ ready: true, stopped: false, status: 'running' });
      expect(p.starts()).toBe(0);
    });
  });

  it('while still offline it reads as starting: no start job, and desktop tools say to wait', async () => {
    const p = provisioningProvider(instance.url, 1000);
    await withServer(p, 0, async () => {
      const r = await tool('gus', 'create_computer');
      expect(r.data).toMatchObject({ ready: false, stopped: false, status: 'starting' });
      const id = r.data.instance_id;
      expect((await tool('gus', 'start_computer', { instance_id: id })).data).toMatchObject({ stopped: false, status: 'starting' });
      expect(p.starts()).toBe(0);
      const click = await tool('gus', 'click', { instance_id: id, x: 1, y: 1 });
      expect(click.isError).toBe(true);
      expect(click.data.error.message).toMatch(/still starting; call get_computer/);
      // A new computer that exited (a Docker container that crashed) is stopped, not starting.
      p.add({ id: 'ozc-crashed', owner: 'gus', status: 'exited', stopped: true, internalUrl: instance.url, token: 'inst-token', createdAt: new Date().toISOString() });
      expect((await tool('gus', 'list_computers')).data.computers.find((c: any) => c.instance_id === 'ozc-crashed')).toMatchObject({ stopped: true, status: 'exited' });
      await tool('gus', 'start_computer', { instance_id: 'ozc-crashed' });
      expect(p.starts()).toBe(1);
      // A computer created long ago that is stopped is really stopped.
      p.add({ id: 'ozc-old', owner: 'gus', status: 'offline', stopped: true, internalUrl: instance.url, token: 'inst-token', createdAt: new Date(Date.now() - 3600_000).toISOString() });
      expect((await tool('gus', 'list_computers')).data.computers.find((c: any) => c.instance_id === 'ozc-old')).toMatchObject({ stopped: true, status: 'offline' });
      await tool('gus', 'start_computer', { instance_id: 'ozc-old' });
      expect(p.starts()).toBe(2);
    });
  });
});

describe('computer cache (desktop tools)', () => {
  /** Counts provider lookups; computers point at fake instances the test controls. */
  function countingProvider() {
    const all = new Map<string, Computer>();
    let gets = 0;
    return {
      all, gets: () => gets,
      p: {
        scheme: 'memory',
        async list(owner: string) { return [...all.values()].filter((c) => c.owner === owner); },
        async listAll() { return [...all.values()]; },
        async get(id: string) { gets++; return all.get(id) ?? null; },
        async create() { throw new Error('no'); },
        async start(id: string) { const c = { ...all.get(id)!, status: 'running', stopped: false }; all.set(id, c); return c; },
        async destroy(id: string) { all.delete(id); },
      } satisfies Provider,
    };
  }
  async function withServer(p: Provider, fn: (m: Metrics) => Promise<void>) {
    const metrics = new Metrics({ defaultMetrics: false });
    const s = await buildServer({ provider: p, catalog, client: new InstanceClient(), version: 't', psk: PSK, readyTimeoutMs: 2000, metrics });
    await s.listen({ port: 0, host: '127.0.0.1' });
    const prev = base;
    base = `http://127.0.0.1:${(s.server.address() as any).port}`;
    try { await fn(metrics); } finally { base = prev; await s.close(); }
  }
  const cacheCount = async (m: Metrics, result: string) => (await m.computerCache.get()).values.find((v) => v.labels.result === result)?.value ?? 0;
  const running = (id: string, url: string, token = 'inst-token'): Computer => ({ id, owner: 'hal', status: 'running', stopped: false, internalUrl: url, token });

  it('looks a computer up once, then serves desktop tools from the cache', async () => {
    const t = countingProvider();
    t.all.set('ozc-c1', running('ozc-c1', instance.url));
    await withServer(t.p, async (m) => {
      for (let i = 0; i < 3; i++) expect((await tool('hal', 'click', { instance_id: 'ozc-c1', x: 1, y: 1 })).isError).toBe(false);
      expect(t.gets()).toBe(1);
      expect(await cacheCount(m, 'miss')).toBe(1);
      expect(await cacheCount(m, 'hit')).toBe(2);
      // Ownership still holds for cached computers.
      expect((await tool('ivy', 'click', { instance_id: 'ozc-c1', x: 1, y: 1 })).data.error.reason).toBe('target_unavailable');
    });
  });

  it('revalidates when the cached address refuses (moved), and reports a stopped computer', async () => {
    const t = countingProvider();
    const first = await fakeInstance('inst-token');
    t.all.set('ozc-c2', running('ozc-c2', first.url));
    await withServer(t.p, async (m) => {
      await tool('hal', 'click', { instance_id: 'ozc-c2', x: 1, y: 1 }); // cached at first.url
      // It moved: the provider has the new address, and nothing answers at the old one.
      const moved = await fakeInstance('inst-token');
      t.all.set('ozc-c2', running('ozc-c2', moved.url));
      await first.app.close();
      expect(await tool('hal', 'click', { instance_id: 'ozc-c2', x: 1, y: 1 })).toEqual({ isError: false, data: 'did click' });
      expect(moved.calls.at(-1)?.name).toBe('click');
      expect(await cacheCount(m, 'revalidated')).toBe(1);
      // Then it's stopped: the address refuses and the provider says stopped.
      t.all.set('ozc-c2', { ...running('ozc-c2', moved.url), status: 'offline', stopped: true });
      await moved.app.close();
      expect((await tool('hal', 'click', { instance_id: 'ozc-c2', x: 1, y: 1 })).data.error.reason).toBe('computer_stopped');
      // A stopped computer isn't cached: the next call asks the provider again.
      const before = t.gets();
      await tool('hal', 'click', { instance_id: 'ozc-c2', x: 1, y: 1 });
      expect(t.gets()).toBe(before + 1);
    });
  });

  it('revalidates when a different computer at the cached address rejects the token', async () => {
    const t = countingProvider();
    const a = await fakeInstance('tok-a');
    const port = Number(new URL(a.url).port);
    t.all.set('ozc-c3', running('ozc-c3', a.url, 'tok-a'));
    await withServer(t.p, async (m) => {
      await tool('hal', 'click', { instance_id: 'ozc-c3', x: 1, y: 1 }); // cached with tok-a
      // Replaced by a new computer at the same address, with a new token.
      await a.app.close();
      const b = await fakeInstance('tok-b', port);
      t.all.set('ozc-c3', running('ozc-c3', b.url, 'tok-b'));
      try {
        expect(await tool('hal', 'click', { instance_id: 'ozc-c3', x: 1, y: 1 })).toEqual({ isError: false, data: 'did click' });
        expect(await cacheCount(m, 'revalidated')).toBe(1);
      } finally {
        await b.app.close();
      }
    });
  });

  it('forgets a destroyed computer', async () => {
    const t = countingProvider();
    t.all.set('ozc-c4', running('ozc-c4', instance.url));
    await withServer(t.p, async () => {
      await tool('hal', 'click', { instance_id: 'ozc-c4', x: 1, y: 1 });
      expect((await tool('hal', 'destroy_computer', { instance_id: 'ozc-c4' })).data.ok).toBe(true);
      expect((await tool('hal', 'click', { instance_id: 'ozc-c4', x: 1, y: 1 })).data.error.reason).toBe('target_unavailable');
    });
  });
});
