// Minimal MCP Streamable-HTTP client for calling an instance's tools.
//
// Plain JSON-RPC over fetch: no background SSE stream (the SDK client's stream abort
// surfaces as an unhandled error). Sessions are cached per instance+user as an
// optimisation only; a lost session (instance restarted) is simply re-initialised.
import { context, propagation } from '@opentelemetry/api';

const PROTOCOL = '2025-06-18';

/** W3C trace context of the active span (`traceparent`, maybe `tracestate`); empty when untraced. */
export function traceCarrier(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}
const IDLE_MS = 5 * 60_000;
// Longer than any tool's own limit (run_command allows timeout_ms up to 10 min).
const CALL_TIMEOUT_MS = 11 * 60_000;

interface Opening { promise: Promise<Session>; controller: AbortController; waiters: number }
interface Session { id: string; protocol: string; lastUsed: number; active: number; url: string; token: string; workerId?: string }

/** JSON-RPC codes for a malformed request (invalid request, unknown method, invalid params). */
export const INVALID_REQUEST_CODES = new Set([-32600, -32601, -32602]);

/** fetch failure codes meaning the connection was never made, so nothing was sent. */
export const NOT_SENT = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

export class InstanceError extends Error {
  readonly reason: string;
  /** A proxy 503 or a connection never made: the request didn't reach the computer, which may
   * have been stopped or moved. */
  readonly unreachable: boolean;
  constructor(reason: string, message: string, unreachable = false) { super(message); this.reason = reason; this.unreachable = unreachable; }
}

const cancelled = () => new InstanceError('target_unavailable', 'Tool call cancelled.');

/** Each caller may stop waiting independently of the shared initialization. */
async function waitForOpen(pending: Promise<Session>, signal?: AbortSignal) {
  if (!signal) return pending;
  if (signal.aborted) throw cancelled();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(cancelled());
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([pending, stopped]); }
  finally { signal.removeEventListener('abort', abort); }
}

export class InstanceClient {
  private sessions = new Map<string, Session>();
  private opening = new Map<string, Opening>();
  private seq = 0;
  private reaper: NodeJS.Timeout;

  constructor() {
    this.reaper = setInterval(() => {
      const now = Date.now();
      for (const [k, s] of this.sessions) if (!s.active && now - s.lastUsed > IDLE_MS) { this.sessions.delete(k); void this.end(s); }
    }, 60_000);
    this.reaper.unref();
  }

  close() {
    clearInterval(this.reaper);
    for (const entry of this.opening.values()) entry.controller.abort();
    this.opening.clear();
    for (const s of this.sessions.values()) void this.end(s);
    this.sessions.clear();
  }

  private async post(url: string, token: string, body: object, session?: Session, workerId = session?.workerId, signal?: AbortSignal) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(workerId && { 'x-ozwell-worker-id': workerId }),
      ...(session ? { 'mcp-session-id': session.id, 'mcp-protocol-version': session.protocol } : {}),
    };
    // No traceparent header here: the undici instrumentation (telemetry.ts) injects the one
    // for its HTTP client span, so the computer's request span nests under that span.
    // Setting it too sent two values ("a, b"), which the computer couldn't parse (#64).
    let res: Response;
    try {
      res = await fetch(`${url}/mcp`, { method: 'POST', headers, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]) : AbortSignal.timeout(CALL_TIMEOUT_MS) });
    } catch (e) {
      // Connection-phase failures: the request never reached the computer.
      throw new InstanceError('target_unavailable', `cannot reach the computer: ${(e as Error).message}`, NOT_SENT.has((e as any).cause?.code));
    }
    // Failed statuses are classified without the body: a proxy's 503 may be HTML or a JSON-RPC-looking error.
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 503) throw new InstanceError('target_unavailable', 'the computer is unavailable (HTTP 503)', true);
    }
    return res;
  }

  private async readMessage(res: Response) {
    if (!res.ok) return null;
    const text = await res.text();
    const json = text.trimStart().startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
    return json ? JSON.parse(json) : null;
  }

  private async open(url: string, token: string, clientName: string, workerId: string | undefined, signal: AbortSignal): Promise<Session> {
    const init = await this.post(url, token, {
      jsonrpc: '2.0', id: ++this.seq, method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: clientName, version: '1' } },
    }, undefined, workerId, signal);
    if (init.status === 401) throw new InstanceError('unauthenticated', 'the computer rejected its token');
    const id = init.headers.get('mcp-session-id');
    if (!init.ok || !id) {
      if (init.ok) await init.body?.cancel().catch(() => undefined);
      throw new InstanceError('target_unavailable', `MCP initialize failed (HTTP ${init.status})`);
    }
    // The server allocates a transport before the body arrives. Keep the
    // requested protocol for cleanup until the response confirms a version.
    const s: Session = { id, workerId, active: 0, protocol: PROTOCOL, lastUsed: Date.now(), url, token };
    try {
      const msg = await this.readMessage(init);
      if (!msg?.result) throw new InstanceError('target_unavailable', 'MCP initialize returned no result');
      s.protocol = msg.result.protocolVersion ?? PROTOCOL;
      // A legacy computer may have allocated a transport but ignored the worker header.
      if (workerId && init.headers.get('x-ozwell-multi-agent') !== '1')
        throw new InstanceError('target_unavailable', 'This computer does not support worker isolation.');
      const ready = await this.post(url, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, s, workerId, signal);
      if (!ready.ok) throw new InstanceError('target_unavailable', `MCP initialized notification failed (HTTP ${ready.status})`);
      await this.readMessage(ready);
      return s;
    } catch (err) {
      // This transport will never reach the cache or its idle reaper. Only
      // release a session issued by the original endpoint.
      if (!init.redirected) await this.end(s);
      throw err;
    }
  }

  private async end(s: Session) {
    await fetch(`${s.url}/mcp`, {
      method: 'DELETE', headers: { ...(s.workerId && { 'x-ozwell-worker-id': s.workerId }), authorization: `Bearer ${s.token}`, 'mcp-session-id': s.id, 'mcp-protocol-version': s.protocol },
      signal: AbortSignal.timeout(2000), redirect: 'error',
    }).then(res => res.body?.cancel()).catch(() => undefined);
  }

  /** Call a tool on an instance; returns the MCP CallToolResult. */
  async callTool(key: string, url: string, token: string, clientName: string, name: string, args: Record<string, unknown>, workerId?: string, signal?: AbortSignal): Promise<any> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw cancelled();
      let s = this.sessions.get(key);
      if (!s || s.url !== url || s.token !== token || s.workerId !== workerId) {
        // Parallel first calls from one worker must share a single transport.
        // Otherwise a discarded connection can hold a lease until the idle reaper runs.
        let pending = this.opening.get(key);
        if (!pending) {
          const controller = new AbortController();
          const promise = this.open(url, token, clientName, workerId, controller.signal).then(session => {
            // Own the completed transport here, even if the last caller just left.
            if (controller.signal.aborted) void this.end(session);
            else this.sessions.set(key, session);
            return session;
          }).finally(() => {
            if (this.opening.get(key) === pending) this.opening.delete(key);
          });
          pending = { promise, controller, waiters: 0 };
          this.opening.set(key, pending);
        }
        pending.waiters++;
        try { s = await waitForOpen(pending.promise, signal); }
        finally {
          if (--pending.waiters === 0 && this.opening.get(key) === pending) {
            this.opening.delete(key);
            pending.controller.abort();
          }
        }
        if (s.url !== url || s.token !== token || s.workerId !== workerId) continue;
      }
      s.lastUsed = Date.now();
      // Also in _meta: the instance can correlate even if a proxy drops the header.
      const { traceparent, tracestate } = traceCarrier();
      const _meta = traceparent ? { traceparent, ...(tracestate ? { tracestate } : {}) } : undefined;
      const params = { name, arguments: args, ...(_meta ? { _meta } : {}) };
      s.active++;
      const current = s;
      const r = await this.post(url, token, { jsonrpc: '2.0', id: ++this.seq, method: 'tools/call', params }, s, workerId, signal)
        .then(async res => ({ res, msg: await this.readMessage(res) }))
        .finally(() => { current.active--; current.lastUsed = Date.now(); });
      if (r.res.status === 404 || r.res.status === 400) { this.sessions.delete(key); continue; } // session gone: re-init once
      // Token rejected before anything ran (e.g. a different computer now at this address).
      if (r.res.status === 401) { this.sessions.delete(key); throw new InstanceError('unauthenticated', 'the computer rejected its token'); }
      if (!r.res.ok) throw new InstanceError('target_unavailable', `tool call failed (HTTP ${r.res.status})`);
      // A JSON-RPC error for a malformed call (unknown tool, invalid params) is the caller's mistake.
      if (r.msg?.error) throw new InstanceError(INVALID_REQUEST_CODES.has(r.msg.error.code) ? 'invalid_request' : 'internal', r.msg.error.message ?? 'tool call failed');
      if (!r.msg?.result) throw new InstanceError('target_unavailable', 'tool call returned no result');
      return r.msg.result;
    }
    throw new InstanceError('target_unavailable', 'the computer keeps dropping its MCP session');
  }
}
