// The orchestrator's MCP server: management tools plus every ozwell-computer tool with an
// added instance_id. Stateless: a fresh MCP server per HTTP request, the requester comes
// from Ozwell's headers on that request, and computers are looked up in the provider.
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { observedUser, type Computer, type Provider, type Requester } from './providers/types.ts';
import { INVALID_REQUEST_CODES, InstanceClient, InstanceError } from './instance-client.ts';
import { SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { IdleController } from './lifecycle.ts';
import type { Metrics } from './metrics.ts';
import type { OpKind, Operation, OperationTracker } from './operations.ts';
import type { ComputerCache } from './computer-cache.ts';

const tracer = trace.getTracer('ozwell-computer-orchestrator');

export interface ToolDef { name: string; description?: string; inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown } }

export function loadCatalog(path: string | URL): ToolDef[] {
  return JSON.parse(readFileSync(path, 'utf8')).tools;
}

const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
const fail = (reason: string, message: string) => ({ ...text({ error: { reason, message } }), isError: true });

/** How long after creation a stopped computer is taken to be still starting. */
export const SETTLE_MS = 10 * 60_000;

/** A new computer can report stopped while its platform provisions it (opensource-server:
 * creating → offline → running). It isn't stopped: it's starting, and needs no start_computer.
 * Only that transient "offline": a Docker container that exited (crashed) is really stopped. */
export function settling(c: Computer | null | undefined, now = Date.now()): boolean {
  if (!c?.stopped || c.status !== 'offline' || !c.createdAt) return false;
  const t = Date.parse(c.createdAt);
  return Number.isFinite(t) && now - t >= -60_000 && now - t < SETTLE_MS;
}

/** What the user/LLM sees about a computer. The token only appears inside the viewer link. */
export function describe(c: Computer) {
  const base = c.externalUrl ?? c.internalUrl;
  const starting = settling(c);
  return {
    instance_id: c.id,
    display_name: c.displayName ?? null,
    status: starting ? 'starting' : c.status,
    stopped: starting ? false : c.stopped,
    ...(c.hibernated === undefined ? {} : { hibernated: c.hibernated }),
    created_at: c.createdAt ?? null,
    viewer_url: base && c.token ? `${base.replace(/\/+$/, '')}/?token=${encodeURIComponent(c.token)}` : base ?? null,
  };
}

const managementTools = (maxInstances: number | undefined, autoRestore = false): ToolDef[] => [
  {
    name: 'list_computers',
    description: 'List your ozwell-computers (virtual Linux desktops) with their current status. Use an instance_id with the other tools. ' +
      (autoRestore ? 'A hibernated computer restores automatically when a desktop tool or viewer connects; other stopped computers require start_computer.' : 'A computer with stopped: true must be started with start_computer first.'),
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_computer',
    description: 'Create a new ozwell-computer for you. Waits up to ~40 s for it to start and returns its instance_id and a viewer_url the user can open to watch or take over the screen. If ready is false it is still starting: call get_computer (which also waits) until ready is true.' +
      (maxInstances === undefined ? '' : ` Each user may have at most ${maxInstances} computer(s): prefer reusing an existing one from list_computers.`),
    inputSchema: { type: 'object', properties: { display_name: { type: 'string', description: 'Optional friendly label' } } },
  },
  {
    name: 'get_computer',
    description: 'Status, readiness and viewer_url of one of your computers. If it is still starting, waits up to ~40 s for it. ' +
      (autoRestore ? 'Status inspection leaves hibernated computers asleep; a desktop tool, viewer or start_computer restores them.' : 'If it is stopped, call start_computer.'),
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'] },
  },
  {
    name: 'start_computer',
    description: 'Start one of your computers that is stopped (computers may be stopped when idle; nothing on them is lost). Waits up to ~40 s for it like create_computer; if ready is false, call get_computer until ready is true.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'] },
  },
  {
    name: 'destroy_computer',
    description: 'Permanently delete one of your computers and everything on it.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'] },
  },
];

const hibernationTools = (preservesMemory: boolean): ToolDef[] => [
  {
    name: 'hibernate_computer',
    description: (preservesMemory
      ? 'Save a quiescent computer to disk and release its guest CPU and RAM, preserving applications and unsaved work. '
      : 'Stop a quiescent computer to release its CPU and RAM. Files on disk are kept, but open applications and unsaved work are lost: this provider does not save memory. ') +
      'Refuses while viewers, requests, command jobs, upgrades or keep-awake leases are active. The next authorized viewer or desktop tool starts it again automatically.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'] },
  },
  {
    name: 'keep_computer_awake',
    description: 'Prevent idle hibernation for application work outside Ozwell command jobs, such as a browser download. Restores a hibernated computer and sets or renews its manual keep-awake lease. ttl_ms defaults to one hour, maximum one day. Use allow_computer_hibernation when finished.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' }, ttl_ms: { type: 'integer', minimum: 1, maximum: 86_400_000 } }, required: ['instance_id'] },
  },
  {
    name: 'allow_computer_hibernation',
    description: 'Release the manual keep-awake lease so this computer can hibernate after its idle grace period. Does not close viewers, stop jobs or wake a saved computer.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'] },
  },
];

/** Computer tools with an instance_id parameter added. */
export function proxiedTools(catalog: ToolDef[]): ToolDef[] {
  return catalog.map((t) => ({
    ...t,
    description: `${t.description ?? ''} (Runs on the computer given by instance_id; see list_computers / create_computer.)`.trim(),
    inputSchema: {
      ...t.inputSchema,
      properties: { instance_id: { type: 'string', description: 'Which of your computers to use' }, ...(t.inputSchema.properties ?? {}) },
      required: ['instance_id', ...(t.inputSchema.required ?? []).filter((r) => r !== 'instance_id')],
    },
  }));
}

export interface OrchestratorDeps {
  provider: Provider;
  lifecycle?: IdleController;
  catalog: ToolDef[];
  client: InstanceClient;
  version: string;
  readyTimeoutMs?: number;
  /** Per-user limit on computers; undefined means unlimited. */
  maxInstances?: number;
  log?: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
  /** Tool-call metrics; omitted means none are recorded. */
  metrics?: Metrics;
  /** Operation timing (operations.ts); omitted means none is recorded. */
  operations?: OperationTracker;
  /** Computers for desktop tool calls (computer-cache.ts); omitted means a lookup per call. */
  cache?: ComputerCache | null;
}

/** Is the computer up? (Re-reads it: providers may only learn URLs while it starts.) */
export async function isReady(provider: Provider, id: string): Promise<{ c: Computer | null; ready: boolean }> {
  const c = await provider.get(id);
  if (!c?.internalUrl || c.hibernated) return { c, ready: false };
  try {
    return { c, ready: (await fetch(`${c.internalUrl}/health`, { signal: AbortSignal.timeout(3000) })).status === 204 };
  } catch {
    return { c, ready: false };
  }
}

/** Wait until ready or the budget runs out (wait, then hand off; see create_computer). While
 * `starting`, a stopped status is expected (the platform hasn't caught up) and not final. */
export function waitReady(provider: Provider, c: Computer, timeoutMs: number, starting = false, intervalMs = 1500) {
  return tracer.startActiveSpan('readiness.poll', { attributes: { 'ozwell.instance_id': c.id, 'ozwell.starting': starting } }, async (span) => {
    const end = Date.now() + timeoutMs;
    let last = { c: c as Computer | null, ready: false };
    try {
      for (let attempt = 1; ; attempt++) {
        last = await isReady(provider, c.id);
        if (last.c && (last.c.owner !== c.owner || (c.token && last.c.token !== c.token))) {
          throw new InstanceError('target_unavailable', `computer ${c.id} was replaced while becoming ready`);
        }
        // /health can answer before the provider stops reporting the computer as stopped.
        const ready = last.ready && !last.c?.stopped;
        const dead = last.c?.stopped ? !(starting || settling(last.c)) : ['failed', 'missing', 'dead'].includes(last.c?.status ?? '');
        span.addEvent('attempt', { attempt, 'ozwell.status': last.c?.status ?? 'missing', 'ozwell.health_ok': last.ready });
        if (ready || dead || Date.now() >= end) {
          span.setAttributes({ 'ozwell.ready': ready, 'ozwell.attempts': attempt, 'ozwell.dead': dead });
          return { c: last.c ?? c, ready };
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    } finally {
      span.end();
    }
  });
}

/** Under common 60 s MCP client request timeouts. */
export const CREATE_WAIT_MS = 40_000;

const stoppedError = (c: Computer) => settling(c)
  ? fail('target_unavailable', `computer ${c.id} is still starting; call get_computer with instance_id "${c.id}" (it waits until it's ready), then retry`)
  : fail('computer_stopped', `computer ${c.id} is stopped (status: ${c.status}); call start_computer with instance_id "${c.id}", then retry`);

/** Arguments that are credentials, per tool: kept out of logs and spans. */
const SECRET_ARGS = new Map<string, string[]>([['set_cookie', ['value']]]);

/** Tool arguments as logged and traced, with credentials replaced. */
export function observedArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const secret = SECRET_ARGS.get(name)?.filter((k) => k in args);
  if (!secret?.length) return args;
  return { ...args, ...Object.fromEntries(secret.map((k) => [k, '[REDACTED]'])) };
}

/** Span attribute size cap: larger arguments (e.g. pasted files) are truncated with their size. */
const MAX_ATTR = 8192;
const argsAttr = (args: Record<string, unknown>) => {
  const j = JSON.stringify(args);
  return j.length <= MAX_ATTR ? j : `${j.slice(0, MAX_ATTR)}…(${j.length} bytes)`;
};

/** The reason of an isError tool result: ours and the computer's are JSON
 * `{error:{reason}}`; the MCP SDK reports invalid arguments as "MCP error -32602: ...". */
export function errorReason(text: string | undefined): string {
  try {
    const r = JSON.parse(text ?? '')?.error?.reason;
    if (typeof r === 'string') return r;
  } catch { /* not JSON */ }
  const code = /^MCP error (-\d+)/.exec(text ?? '')?.[1];
  return code && INVALID_REQUEST_CODES.has(Number(code)) ? 'invalid_request' : 'tool_error';
}

/** End a tool-call span from its result: `isError` results are errors with their reason. */
function finishToolSpan(span: Span, result: any): { outcome: 'ok' | 'error'; reason?: string } {
  let reason: string | undefined;
  let ready: unknown;
  if (result?.isError) {
    reason = errorReason(result.content?.[0]?.text);
    span.setStatus({ code: SpanStatusCode.ERROR, message: reason });
    span.setAttribute('error.type', reason);
  } else {
    try { ready = JSON.parse(result?.content?.[0]?.text ?? '{}')?.ready; } catch { /* not JSON */ }
    if (typeof ready === 'boolean') span.setAttribute('ozwell.ready', ready);
  }
  return reason ? { outcome: 'error', reason } : { outcome: 'ok' };
}

export function buildMcpServer(deps: OrchestratorDeps, user: Requester): Server {
  const { provider, client } = deps;
  const proxied = proxiedTools(deps.catalog);
  const proxiedNames = new Set(proxied.map((t) => t.name));
  const server = new Server({ name: 'ozwell-computer-orchestrator', version: deps.version }, {
    capabilities: { tools: {} },
    instructions:
      'Manages per-user virtual Linux desktops (ozwell-computers). Call list_computers, or create_computer if you have none, ' +
      'then pass its instance_id to the desktop tools (screenshot, click, type_text, ...). Share viewer_url with the user so they can watch. ' +
      (deps.lifecycle ? 'Saved computers restore when you use a desktop tool or viewer.' : 'Idle computers may be stopped: start them with start_computer.'),
  });

  const ops = deps.operations;
  /** Link the current tool-call span to an operation's own trace. */
  const linkOp = (op: Operation | undefined) => { if (op) trace.getActiveSpan()?.addLink(op.link()); };
  /** Run a create/start/destroy provider call as (or joined to) an operation. */
  const operation = async <T extends Computer | void>(kind: OpKind, id: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const op = ops?.begin(kind, id);
    linkOp(op);
    try {
      const r = await fn();
      op?.enqueued(r || undefined);
      return r;
    } catch (e) {
      op?.fail(e);
      throw e;
    }
  };
  const timed = <T>(kind: 'list' | 'get', fn: () => Promise<T>) => (ops ? ops.timed(kind, fn, linkOp) : fn());
  const observed = (c: Computer, ready: boolean) => { ops?.observe(c, ready); return text({ ...describe(c), ready }); };

  /** A computer the requester owns, or a not-found error (others' computers are invisible). */
  const mine = async (id: unknown): Promise<Computer> => {
    if (typeof id !== 'string' || !id) throw new InstanceError('invalid_request', 'instance_id is required');
    const c = await timed('get', () => provider.get(id));
    deps.cache?.set(c, id); // every fresh lookup refreshes (or drops) the cached entry
    if (!c || c.owner !== user.id) throw new InstanceError('target_unavailable', `no computer ${id}; call list_computers`);
    return c;
  };

  /** For desktop tools: a cached running computer, else a fresh lookup. */
  const target = async (id: unknown): Promise<{ c: Computer; hit: boolean }> => {
    const cached = typeof id === 'string' ? deps.cache?.get(id) : undefined;
    if (cached && cached.owner === user.id) return { c: cached, hit: true };
    return { c: await mine(id), hit: false };
  };
  const cacheResult = (result: 'hit' | 'miss' | 'revalidated') => {
    if (!deps.cache) return;
    deps.metrics?.computerCache.inc({ result });
    trace.getActiveSpan()?.setAttribute('ozwell.cache', result);
  };

  /** The quota error when the requester is at the limit, else null. Counted from the provider so it survives restarts. */
  const overQuota = async () => {
    const max = deps.maxInstances;
    if (max === undefined) return null;
    const existing = await timed('list', () => provider.list(user.id));
    if (existing.length < max) return null;
    return {
      ...text({
        error: {
          reason: 'quota_exceeded',
          message: `You already have ${existing.length} computer(s); the limit is ${max}. ` +
            'Reuse one of the computers below by its instance_id. Only if the user explicitly agrees, ' +
            'call destroy_computer on one they choose to free up quota, then create_computer again. ' +
            'Never destroy a computer without asking the user first: everything on it is lost.',
        },
        computers: existing.map(describe),
      }),
      isError: true,
    };
  };

  /** start_computer with idle hibernation: restore or start it, and wait until it serves. */
  const wake = async (c: Computer, trackStart: boolean) => {
    let ready = true;
    // Outlasting the readiness wait isn't a failed start: the operation stays pending, and
    // the tracker keeps watching for readiness, as on the path without hibernation.
    const start = () => deps.lifecycle!.wake(c.id, true, c).catch(async (e) => {
      if (!(e instanceof InstanceError && e.reason === 'computer_starting')) throw e;
      ready = false;
      return mine(c.id);
    });
    deps.cache?.delete(c.id);
    const woken = trackStart ? await operation('start', c.id, start) : await start();
    return observed(woken, ready);
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...managementTools(deps.maxInstances, !!deps.lifecycle), ...(deps.lifecycle ? hibernationTools(!!provider.preservesMemory) : []), ...proxied] }));

  server.setRequestHandler(CallToolRequestSchema, (req, extra): Promise<any> => {
    const { name } = req.params;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    return tracer.startActiveSpan(`mcp.tools/call ${name}`, {
      attributes: {
        'mcp.method.name': 'tools/call', 'gen_ai.tool.name': name, 'enduser.id': observedUser(user),
        'ozwell.provider': provider.scheme, 'ozwell.tool.arguments': argsAttr(observedArgs(name, args)),
        ...(typeof args.instance_id === 'string' ? { 'ozwell.instance_id': args.instance_id } : {}),
        ...(extra?.sessionId ? { 'mcp.session.id': extra.sessionId } : {}),
      },
    }, async (span) => {
      const t0 = performance.now();
      let end: { outcome: string; reason?: string } = { outcome: 'error', reason: 'internal' };
      try {
        const result = await callTool(name, args);
        end = finishToolSpan(span, result);
        return result;
      } finally {
        deps.metrics?.observeToolCall(name, end.outcome, (performance.now() - t0) / 1000, end.reason);
        span.end();
      }
    });
  });

  const callTool = async (name: string, args: Record<string, unknown>): Promise<any> => {
    // Full arguments by decision (docs/observability-plan.md), except credentials such as
    // set_cookie's value. Results (get_cookies, delete_cookie) are never logged.
    deps.log?.info({ tool: name, user: observedUser(user), instance: args.instance_id, args: observedArgs(name, args) }, 'tool call');
    try {
      switch (name) {
        case 'list_computers':
          return text({ computers: (await timed('list', () => provider.list(user.id))).map(describe) });
        case 'create_computer': {
          const over = await overQuota();
          if (over) return over;
          const display = typeof args.display_name === 'string' ? args.display_name.slice(0, 64) : undefined;
          const created = await operation('create', undefined, () => provider.create({ owner: user, displayName: display }));
          // Still starting even if the platform briefly reports it stopped.
          const { c, ready } = await waitReady(provider, created, deps.readyTimeoutMs ?? CREATE_WAIT_MS, true);
          return observed(c, ready);
        }
        case 'get_computer': {
          const c0 = await mine(args.instance_id);
          linkOp(ops?.inFlight(c0.id));
          const { c, ready } = await waitReady(provider, c0, deps.readyTimeoutMs ?? CREATE_WAIT_MS);
          return observed(c, ready);
        }
        case 'start_computer': {
          const c0 = await mine(args.instance_id);
          // Only stopped ones: a provider's start may restart a running computer.
          // A start already in flight (another call) is joined, not counted twice.
          // A computer still being created isn't started again (on opensource-server that
          // would queue a restart job against it): it is waited for like get_computer.
          const stopped = c0.stopped && !settling(c0);
          if (deps.lifecycle) return await wake(c0, stopped);
          const started = stopped ? await operation('start', c0.id, () => provider.start(c0.id)) : c0;
          deps.cache?.delete(c0.id); // its URL may change on start: the next desktop call looks it up
          if (!stopped) linkOp(ops?.inFlight(c0.id));
          const { c, ready } = await waitReady(provider, started, deps.readyTimeoutMs ?? CREATE_WAIT_MS, c0.stopped);
          return observed(c, ready);
        }
        case 'destroy_computer': {
          const c = await mine(args.instance_id);
          await operation('destroy', c.id, () => deps.lifecycle ? deps.lifecycle.destroy(c) : provider.destroy(c.id));
          deps.cache?.delete(c.id);
          return text({ ok: true, instance_id: c.id });
        }
        case 'hibernate_computer': {
          if (!deps.lifecycle) return fail('feature_unsupported', 'this provider does not support hibernation');
          const c = await mine(args.instance_id);
          return text(describe(await deps.lifecycle.hibernate(c.id, 0, c)));
        }
        case 'keep_computer_awake': {
          if (!deps.lifecycle) return fail('feature_unsupported', 'this provider does not support hibernation');
          const c = await mine(args.instance_id);
          const ttl = args.ttl_ms ?? 3_600_000;
          if (typeof ttl !== 'number') return fail('invalid_request', 'ttl_ms must be an integer');
          await deps.lifecycle.keepAwake(c.id, ttl, c);
          return text({ ok: true, instance_id: c.id, ttl_ms: ttl });
        }
        case 'allow_computer_hibernation': {
          if (!deps.lifecycle) return fail('feature_unsupported', 'this provider does not support hibernation');
          const c = await mine(args.instance_id);
          await deps.lifecycle.allowIdle(c.id, c);
          return text({ ok: true, instance_id: c.id });
        }
        default: {
          if (!proxiedNames.has(name)) return fail('invalid_request', `unknown tool ${name}`);
          let { c, hit } = await target(args.instance_id);
          cacheResult(hit ? 'hit' : 'miss');
          const { instance_id: _drop, ...rest } = args;
          // The computer shows this as the agent's name, so never the user's.
          const agent = user.agentName ?? 'agent';
          const call = (c: Computer) => {
            if (c.stopped) return stoppedError(c);
            if (!c.internalUrl || !c.token) return fail('target_unavailable', `computer ${c.id} is ${c.status} and not reachable`);
            const url = c.internalUrl, token = c.token;
            return tracer.startActiveSpan('instance.callTool', { attributes: { 'ozwell.instance_id': c.id, 'gen_ai.tool.name': name } },
              (span) => client.callTool(`${c.id}\u0000${user.id}\u0000${agent}`, url, token, agent, name, rest)
                // The computer answered: for a new one, that's the client seeing it ready.
                .then((r) => { ops?.observe(c, true); return r; })
                .catch((e) => { span.recordException(e); span.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error).message }); throw e; })
                .finally(() => span.end()));
          };
          // With idle hibernation, restore the computer first; it tracks the call once it arrives.
          // A wake() that refuses the cached identity (target_unavailable) sent nothing yet.
          let refused = false;
          const attempt = async (c: Computer) => {
            refused = false;
            if (!deps.lifecycle) return call(c);
            const woken = await deps.lifecycle.wake(c.id, false, c).catch((e) => {
              refused = e instanceof InstanceError && e.reason === 'target_unavailable';
              throw e;
            });
            return call(woken);
          };
          // Failures where the request certainly didn't reach (or wasn't accepted by) the
          // computer: it may have stopped, moved, or been replaced. Safe to retry once.
          const notDelivered = (e: unknown) => refused || (e instanceof InstanceError && (e.unreachable || e.reason === 'unauthenticated'));
          try {
            return await attempt(c);
          } catch (e) {
            if (deps.lifecycle) deps.cache?.delete(c.id);
            if (!notDelivered(e)) throw e;
            deps.cache?.delete(c.id);
            deps.lifecycle?.forget(c.id); // its address may have changed since the last wake
            if (hit) {
              // The cached entry may be stale: look it up again and retry once.
              cacheResult('revalidated');
              c = await mine(c.id);
              hit = false;
              return await attempt(c);
            }
            if (!(e instanceof InstanceError && e.unreachable)) throw e;
            // Best effort: a failed lookup keeps the original error.
            const now = await provider.get(c.id).catch(() => null);
            if (now?.stopped) return stoppedError(now);
            throw e;
          }
        }
      }
    } catch (e) {
      if (e instanceof InstanceError) return fail(e.reason, e.message);
      deps.log?.warn({ tool: name, err: (e as Error).message }, 'tool failed');
      return fail('internal', (e as Error).message);
    }
  };
  return server;
}
