// Phase 1: tool-call spans, metrics, the internal /metrics route, and trace propagation
// (header + params._meta.traceparent) to the instance.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { DeviceHub } from '../src/device-hub.ts';
import { DeviceStore } from '../src/device-store.ts';
import { enroll } from './connector.ts';
import { buildServer } from '../src/server.ts';
import { buildInternalServer } from '../src/internal-server.ts';
import { InstanceClient } from '../src/instance-client.ts';
import { instrumentProvider } from '../src/instrument-provider.ts';
import { readFileSync } from 'node:fs';
import { Metrics, TOOL_ERROR_REASONS } from '../src/metrics.ts';
import { LogPuller } from '../src/log-puller.ts';
import { OperationTracker } from '../src/operations.ts';
import type { ToolDef } from '../src/mcp.ts';
import { generateId, type Computer, type Provider } from '../src/providers/types.ts';

const exporter = new InMemorySpanExporter();
const tp = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
const cm = new AsyncLocalStorageContextManager().enable();
// As in telemetry.ts: fetch gets client spans, and they inject the traceparent header.
// The test's own calls to the orchestrator stay uninstrumented: they set traceparent by hand.
const undici = new UndiciInstrumentation({ ignoreRequestHook: (req) => req.origin === base });

const PSK = 'psk';
const COOKIE = 'synthetic-session-value-7f3a';
const cookieTool = (name: string): ToolDef => ({ name, inputSchema: { type: 'object' } });
const catalog: ToolDef[] = [
  { name: 'click', inputSchema: { type: 'object', properties: { x: { type: 'number' } } } },
  { name: 'shell_session', inputSchema: { type: 'object' } },
  { name: 'browser_tab', inputSchema: { type: 'object' } },
  cookieTool('set_cookie'), cookieTool('get_cookies'), cookieTool('delete_cookie'),
];
const logLines: string[] = [];

let seen: Array<{ method: string; traceparent?: string; meta?: any; args?: any }> = [];
let inst: FastifyInstance, app: FastifyInstance, base: string, instUrl: string;
const metrics = new Metrics({ defaultMetrics: false });

function memoryProvider(url: string): Provider {
  const all = new Map<string, Computer>();
  return {
    scheme: 'memory',
    async list(owner) { return [...all.values()].filter((c) => c.owner === owner); },
    async listAll() { return [...all.values()]; },
    async get(id) { return all.get(id) ?? null; },
    async create({ owner }) {
      const c: Computer = { id: generateId(), owner: owner.id, status: 'running', stopped: false, internalUrl: url, token: 't' };
      all.set(c.id, c);
      return c;
    },
    async start(id) { return all.get(id)!; },
    async destroy(id) { all.delete(id); },
  };
}

async function tool(name: string, args: object, headers: Record<string, string> = {}) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${PSK}`, 'x-ozwell-user-id': 'alice', 'x-ozwell-user-email': 'alice@example.com', 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const data = (await r.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
  const res = JSON.parse(data).result;
  let body: any; try { body = JSON.parse(res.content[0].text); } catch { body = res.content[0].text; }
  return { isError: !!res.isError, data: body };
}

const byName = (n: string) => exporter.getFinishedSpans().filter((s) => s.name === n);
const parentOf = (s: ReadableSpan) => s.parentSpanContext?.spanId;

beforeAll(async () => {
  context.setGlobalContextManager(cm);
  trace.setGlobalTracerProvider(tp);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  inst = Fastify();
  inst.post('/mcp', async (req, reply) => {
    const m = req.body as any;
    seen.push({ method: m.method, traceparent: req.headers.traceparent as string | undefined, meta: m.params?._meta, args: m.params?.arguments });
    if (m.method === 'initialize') return reply.header('mcp-session-id', 's1').send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18' } });
    if (!m.id) return reply.code(202).send();
    // Errors as computers report them, chosen by x (tool-call error reasons).
    const err = (text: string) => reply.send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }], isError: true } });
    const rpcErr = (code: number) => reply.send({ jsonrpc: '2.0', id: m.id, error: { code, message: `rpc ${code}` } });
    switch (m.params?.arguments?.x) {
      case -1: return err('MCP error -32602: Input validation error: Invalid arguments for tool click: x');
      case -2: return err('{"error":{"reason":"path_not_found","message":"no such file"}}');
      case -3: return rpcErr(-32602);
      case -4: return rpcErr(-32603);
      case -5: return err('something unexpected');
      case -6: return err('{"error":{"reason":"brand_new_reason","message":"?"}}');
    }
    const cookie = { name: 'db_session_id', value: COOKIE, domain: 'wc.example.com', path: '/' };
    if (m.params?.name === 'get_cookies') return reply.send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ cookies: [cookie] }) }] } });
    if (m.params?.name === 'delete_cookie') return reply.send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ deleted: [cookie] }) }] } });
    return reply.send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } });
  });
  inst.get('/health', async (_r, reply) => reply.code(204).send());
  await inst.listen({ port: 0, host: '127.0.0.1' });
  instUrl = `http://127.0.0.1:${(inst.server.address() as any).port}`;

  const provider = instrumentProvider(memoryProvider(instUrl), metrics.onProviderCall);
  const devices = new DeviceHub(await DeviceStore.open(':memory:'));
  await enroll(devices.store, 'alice');
  app = await buildServer({
    devices, publicUrl: 'https://relay.example',
    provider, catalog, client: new InstanceClient(), version: 't', psk: PSK, readyTimeoutMs: 5000, metrics,
    logger: { level: 'info', stream: { write: (s: string) => { logLines.push(s); } } },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as any).port}`;
});
afterAll(async () => {
  undici.disable();
  await app.close(); await inst.close(); await tp.shutdown();
  trace.disable(); context.disable(); propagation.disable();
});
beforeEach(() => { exporter.reset(); seen = []; });

describe('tool-call tracing', () => {
  it('lists registered devices alongside the provider and keeps nested device arguments out of spans', async () => {
    const { data } = await tool('list_devices', {});
    expect(data.devices).toMatchObject([{ name: 'Test machine' }]);
    await tool('device_call', { device_id: data.devices[0].device_id, name: 'set_cookie', arguments: { value: COOKIE } });
    const [call] = byName('mcp.tools/call device_call');
    expect(call.attributes['ozwell.tool.arguments']).toBe('{}');
    expect(JSON.stringify(logLines)).not.toContain(COOKIE);
  });

  it('nests provider, readiness and instance spans under the tool-call span', async () => {
    const created = await tool('create_computer', {});
    expect(created.data.ready).toBe(true);
    const [create] = byName('mcp.tools/call create_computer');
    expect(create.attributes).toMatchObject({ 'mcp.method.name': 'tools/call', 'gen_ai.tool.name': 'create_computer', 'enduser.id': 'alice@example.com', 'ozwell.provider': 'memory', 'ozwell.ready': true });
    const [pcreate] = byName('provider.create');
    expect(parentOf(pcreate)).toBe(create.spanContext().spanId);
    const [poll] = byName('readiness.poll');
    expect(parentOf(poll)).toBe(create.spanContext().spanId);
    expect(poll.events[0].name).toBe('attempt');

    exporter.reset();
    const id = created.data.instance_id;
    expect((await tool('click', { instance_id: id, x: 3 })).data).toEqual({ ok: true });
    const [call] = byName('mcp.tools/call click');
    expect(call.attributes['ozwell.instance_id']).toBe(id);
    expect(JSON.parse(call.attributes['ozwell.tool.arguments'] as string)).toEqual({ instance_id: id, x: 3 });
    const [ic] = byName('instance.callTool');
    expect(parentOf(ic)).toBe(call.spanContext().spanId);

    // traceparent reached the instance, as a header and in params._meta, in the same trace.
    // Exactly one header value, for the fetch's own HTTP client span (not a combined "a, b").
    const tc = seen.find((s) => s.method === 'tools/call')!;
    const traceId = call.spanContext().traceId;
    expect(tc.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    const http = exporter.getFinishedSpans().find((s) => s.spanContext().spanId === tc.traceparent!.split('-')[2])!;
    expect(http.instrumentationScope.name).toMatch(/undici/);
    expect(parentOf(http)).toBe(ic.spanContext().spanId);
    // Every request to the computer (initialize, notifications/initialized, tools/call).
    for (const r of seen) expect(r.traceparent ?? '').not.toContain(',');
    expect(tc.meta.traceparent).toMatch(new RegExp(`^00-${traceId}-`));
  });

  it('continues an incoming traceparent and marks error results', async () => {
    const parent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const r = await tool('get_computer', { instance_id: 'nope' }, { traceparent: parent });
    expect(r.isError).toBe(true);
    const [s] = byName('mcp.tools/call get_computer');
    expect(s.spanContext().traceId).toBe('0af7651916cd43dd8448eb211c80319c');
    expect(s.status.code).toBe(2);
    expect(s.attributes['error.type']).toBe('target_unavailable');
  });

  it('forwards terminal input without including it in logs or spans', async () => {
    const id = (await tool('create_computer', {})).data.instance_id;
    logLines.length = 0;
    exporter.reset();
    await tool('shell_session', { instance_id: id, action: 'write', text: 'sensitive-input' });
    expect(seen.find(r => r.method === 'tools/call')?.args).toMatchObject({ text: 'sensitive-input' });
    const [span] = byName('mcp.tools/call shell_session');
    expect(JSON.parse(span.attributes['ozwell.tool.arguments'] as string)).toMatchObject({ text: '[REDACTED]' });
    expect(logLines.join('')).not.toContain('sensitive-input');
  });

  it('redacts form values, selectors and navigation URLs in both logs and spans', async () => {
    const id = (await tool('create_computer', {})).data.instance_id;
    const args = { instance_id: id, action: 'fill', value: COOKIE, selector: '#private-field', url: 'https://secret.example' };
    await tool('browser_tab', args);
    expect(seen.find((r) => r.method === 'tools/call')?.args).toMatchObject({ value: COOKIE, selector: args.selector, url: args.url });
    const [span] = byName('mcp.tools/call browser_tab');
    expect(JSON.parse(span.attributes['ozwell.tool.arguments'] as string)).toMatchObject({
      action: 'fill', value: '[REDACTED]', selector: '[REDACTED]', url: '[REDACTED]',
    });
    for (const secret of [COOKIE, args.selector, args.url]) expect(logLines.join('')).not.toContain(secret);
  });

  it('keeps cookie values out of logs and spans', async () => {
    const id = (await tool('create_computer', {})).data.instance_id;
    logLines.length = 0;
    exporter.reset();
    await tool('set_cookie', { instance_id: id, name: 'db_session_id', value: COOKIE, domain: 'wc.example.com' });
    expect((await tool('get_cookies', { instance_id: id })).data.cookies[0].value).toBe(COOKIE);
    await tool('delete_cookie', { instance_id: id, name: 'db_session_id', domain: 'wc.example.com' });

    // The computer still gets the real value.
    expect(seen.find((r) => r.method === 'tools/call')?.args).toMatchObject({ value: COOKIE });
    const [set] = byName('mcp.tools/call set_cookie');
    expect(JSON.parse(set.attributes['ozwell.tool.arguments'] as string)).toMatchObject({ name: 'db_session_id', value: '[REDACTED]' });
    const logged = logLines.join('\n');
    expect(logged).toContain('"tool":"set_cookie"');
    expect(logged).not.toContain(COOKIE);
    const spans = JSON.stringify(exporter.getFinishedSpans().map((sp) => ({ name: sp.name, attributes: sp.attributes, events: sp.events, status: sp.status })));
    expect(spans).not.toContain(COOKIE);
  });

  it('answers unknown tool names that match Object.prototype keys', async () => {
    for (const name of ['constructor', 'toString', '__proto__']) {
      const r = await tool(name, {});
      expect(r.isError).toBe(true);
      expect(r.data.error.reason).toBe('invalid_request');
    }
  });
});

describe('background work is not traced', () => {
  it('creates no spans for the log puller or the readiness watcher, but operations still trace', async () => {
    const provider = instrumentProvider(memoryProvider(instUrl));
    const c = await provider.create({ owner: { id: 'zed' } });
    exporter.reset();
    const puller = new LogPuller({ provider, shipUrl: 'http://127.0.0.1:1/insert/journald/upload', discoverMs: 0 });
    await puller.tick();
    const ops = new OperationTracker({ provider: 'memory', probe: async (id) => ({ c: await provider.get(id), ready: true }) });
    const op = ops.begin('start', c.id);
    op.enqueued({ ...c, stopped: true });
    await ops.pollOnce();
    const names = exporter.getFinishedSpans().map((s) => s.name);
    expect(names).toEqual(['operation.start']); // no provider.listAll/get, no HTTP client spans
    expect(exporter.getFinishedSpans()[0].attributes['ozwell.kind']).toBe('operation');
  });
});

describe('tool-call error reasons', () => {
  it('labels tool_calls_total with a fixed set of reasons', async () => {
    const m = new Metrics({ defaultMetrics: false });
    m.observeToolCall('click', 'ok', 0.1);
    m.observeToolCall('click', 'error', 0.1, 'invalid_request');
    m.observeToolCall('click', 'error', 0.1, 'computer_stopped');
    m.observeToolCall('click', 'error', 0.1, 'stale_handle'); // a computer's own reason, passed through
    m.observeToolCall('click', 'error', 0.1, 'brand_new_reason'); // unknown: other
    m.observeToolCall('click', 'error', 0.1, 'tool_error');
    m.observeToolCall('click', 'error', 0.1); // no reason: an unexpected failure
    const body = await m.registry.metrics();
    expect(body).toContain('ozwell_orchestrator_tool_calls_total{tool="click",outcome="ok",reason="none"} 1');
    expect(body).toContain('ozwell_orchestrator_tool_calls_total{tool="click",outcome="error",reason="invalid_request"} 1');
    expect(body).toContain('ozwell_orchestrator_tool_calls_total{tool="click",outcome="error",reason="computer_stopped"} 1');
    expect(body).toContain('ozwell_orchestrator_tool_calls_total{tool="click",outcome="error",reason="stale_handle"} 1');
    expect(body).toContain('ozwell_orchestrator_tool_calls_total{tool="click",outcome="error",reason="other"} 2');
    expect(body).toContain('ozwell_orchestrator_tool_calls_total{tool="click",outcome="error",reason="internal"} 1');
    expect(body).not.toContain('brand_new_reason');
  });

  it('passes through every reason a computer can return (src/errors.ts)', () => {
    const src = readFileSync(new URL('../../src/errors.ts', import.meta.url), 'utf8');
    const union = /export type Reason =([^;]+);/.exec(src)![1];
    const reasons = [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(reasons.length).toBeGreaterThan(5);
    for (const r of reasons) expect(TOOL_ERROR_REASONS).toContain(r);
  });

  it('labels computers\' errors by reason; only real failures are internal', async () => {
    const id = (await tool('create_computer', {})).data.instance_id;
    const count = async (reason: string) => (await metrics.registry.getSingleMetric('ozwell_orchestrator_tool_calls_total')!.get())
      .values.find((v) => v.labels.tool === 'click' && v.labels.reason === reason)?.value ?? 0;
    const counted = async (x: number, reason: string) => {
      const before = await count(reason);
      expect((await tool('click', { instance_id: id, x })).isError).toBe(true);
      return (await count(reason)) - before;
    };
    expect(await counted(-1, 'invalid_request')).toBe(1); // the SDK's input validation error
    expect(await counted(-2, 'path_not_found')).toBe(1);
    expect(await counted(-3, 'invalid_request')).toBe(1); // JSON-RPC invalid params
    expect(await counted(-4, 'internal')).toBe(1); // JSON-RPC internal error
    expect(await counted(-5, 'other')).toBe(1); // unrecognised error text
    expect(await counted(-6, 'other')).toBe(1);
  });

  it('counts an unknown tool as invalid_request', async () => {
    expect((await tool('no_such_tool', {})).isError).toBe(true);
    expect(await metrics.registry.metrics()).toContain('ozwell_orchestrator_tool_calls_total{tool="no_such_tool",outcome="error",reason="invalid_request"} 1');
  });
});

describe('internal /metrics', () => {
  it('serves tool-call and provider metrics with trace exemplars', async () => {
    await tool('list_computers', {});
    const internal = await buildInternalServer({ metrics });
    try {
      const r = await internal.inject({ method: 'GET', url: '/metrics' });
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toMatch(/openmetrics/);
      expect(r.body).toMatch(/ozwell_orchestrator_tool_calls_total\{tool="list_computers",outcome="ok",reason="none"\} \d/);
      expect(r.body).toMatch(/ozwell_orchestrator_tool_calls_total\{tool="get_computer",outcome="error",reason="target_unavailable"\} 1/);
      expect(r.body).toMatch(/ozwell_orchestrator_provider_call_duration_seconds_count\{provider="memory",method="list",outcome="ok"\}/);
      expect(r.body).toMatch(/ozwell_orchestrator_tool_call_duration_seconds_bucket\{[^}]*\} \d+ # \{trace_id="[0-9a-f]{32}"\}/);
      expect((await internal.inject({ method: 'GET', url: '/health' })).statusCode).toBe(204);
    } finally {
      await internal.close();
    }
  });
});
