// The orchestrator's MCP server: management tools plus every ozwell-computer tool with an
// added instance_id. Stateless: a fresh MCP server per HTTP request, the requester comes
// from Ozwell's headers on that request, and computers are looked up in the provider.
import { existsSync, readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, CancelledNotificationSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { observedUser, type Computer, type Provider, type Requester } from './providers/types.ts';
import { INVALID_REQUEST_CODES, InstanceClient, InstanceError } from './instance-client.ts';
import { SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { Metrics } from './metrics.ts';
import type { OpKind, Operation, OperationTracker } from './operations.ts';
import type { ComputerCache } from './computer-cache.ts';

const tracer = trace.getTracer('ozwell-computer-orchestrator');

export interface ToolDef { name: string; description?: string; inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown } }

export function loadCatalog(path: string | URL): ToolDef[] {
  return JSON.parse(readFileSync(path, 'utf8')).tools;
}

/** A custom legacy catalog may be an allowlist. Never supplement it with bundled worker tools. */
export function loadCatalogs(env: NodeJS.ProcessEnv, docs = new URL('../../docs/', import.meta.url)) {
  const catalog = loadCatalog(env.TOOL_CATALOG || new URL('mcp-tools.json', docs));
  const bundled = new URL('mcp-tools.multi-agent.json', docs);
  const workers = env.MULTI_AGENT_TOOL_CATALOG || (!env.TOOL_CATALOG && existsSync(bundled) ? bundled : undefined);
  return { catalog, multiAgentCatalog: workers ? loadCatalog(workers) : undefined };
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
    created_at: c.createdAt ?? null,
    viewer_url: base && c.token ? `${base.replace(/\/+$/, '')}/?token=${encodeURIComponent(c.token)}` : base ?? null,
  };
}

const managementTools = (maxInstances: number | undefined, worker = false): ToolDef[] => [
  {
    name: 'list_computers',
    description: worker ? 'List the user’s computers and their status.'
      : 'List your ozwell-computers (virtual Linux desktops) with their current status. Use an instance_id with the other tools; a computer with stopped: true must be started with start_computer first.',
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
    description: worker ? 'Check the status and readiness of a computer.'
      : 'Status, readiness and viewer_url of one of your computers. If it is still starting, waits up to ~40 s for it. If it is stopped, call start_computer.',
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

/** Computer tools with an instance_id parameter added. */
export function proxiedTools(catalog: ToolDef[], worker = false): ToolDef[] {
  const lookup = worker ? 'list_computers' : 'list_computers / create_computer';
  return catalog.map((t) => ({
    ...t,
    description: `${t.description ?? ''} (Runs on the computer given by instance_id; see ${lookup}.)`.trim(),
    inputSchema: {
      ...t.inputSchema,
      properties: { instance_id: { type: 'string', description: 'Which of your computers to use' }, ...(t.inputSchema.properties ?? {}) },
      required: ['instance_id', ...(t.inputSchema.required ?? []).filter((r) => r !== 'instance_id')],
    },
  }));
}

export interface OrchestratorDeps {
  provider: Provider;
  catalog: ToolDef[];
  /** A separately generated worker catalog. Omit to disable worker requests. */
  multiAgentCatalog?: ToolDef[];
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
  if (!c?.internalUrl) return { c, ready: false };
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

const sessionTools = new Set([
  'create_session', 'list_sessions', 'get_session', 'close_session', 'shell_session', 'browser_session',
  'share_artifact', 'read_artifact', 'acquire_computer', 'renew_computer_lease', 'release_computer',
  'computer_status', 'wait_for_computer',
]);
const unavailableToWorkers = new Set([
  'run_command', 'command_output', 'read_file', 'write_file', 'update_computer',
  ...managementTools(undefined).map(t => t.name),
]);

/** Never let a custom worker catalog reintroduce privileged tools or shadow lifecycle calls. */
export function checkWorkerCatalog(catalog: ToolDef[]) {
  const conflict = catalog.find(t => unavailableToWorkers.has(t.name));
  if (conflict) throw new Error(`Invalid worker catalog: ${conflict.name} is reserved.`);
}

/** Arguments that are credentials, per tool: kept out of logs and spans. */
const SECRET_ARGS = new Map<string, string[]>([['set_cookie', ['value']]]);

/** Tool arguments as logged and traced, with credentials replaced. */
export function observedArgs(name: string, args: Record<string, unknown>, workerId?: string): Record<string, unknown> {
  if (workerId || sessionTools.has(name) || 'lease_id' in args) return { instance_id: args.instance_id };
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

export function buildMcpServer(deps: OrchestratorDeps, user: Requester, workerCalls: Map<string, AbortController>): Server {
  const { provider, client } = deps;
  const worker = user.workerId;
  const view = (c: Computer) => worker ? { ...describe(c), viewer_url: null } : describe(c);
  const management = managementTools(deps.maxInstances, !!worker)
    .filter(t => !worker || ['list_computers', 'get_computer'].includes(t.name));
  const proxied = proxiedTools(worker ? deps.multiAgentCatalog ?? [] : deps.catalog, !!worker);
  const proxiedNames = new Set(proxied.map((t) => t.name));
  const server = new Server({ name: 'ozwell-computer-orchestrator', version: deps.version }, {
    capabilities: { tools: {} },
    instructions: worker ? 'Use private sessions for shell and browser work. Acquire, observe, interact and release for shared GUI work.' :
      'Manages per-user virtual Linux desktops (ozwell-computers). Call list_computers, or create_computer if you have none, ' +
      'then pass its instance_id to the desktop tools (screenshot, click, type_text, ...). Share viewer_url with the user so they can watch. ' +
      'Idle computers may be stopped: start them with start_computer.',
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
  const observed = (c: Computer, ready: boolean) => { ops?.observe(c, ready); return text({ ...view(c), ready }); };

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
        computers: existing.map(view),
      }),
      isError: true,
    };
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...management, ...proxied] }));

  // Keep numeric and string IDs distinct. Only the authenticated host can
  // select the user and worker for both the call and its cancellation.
  const callKey = (id: string | number) => JSON.stringify([user.id, worker, id]);
  if (worker) server.setNotificationHandler(CancelledNotificationSchema, ({ params }) => {
    if (params.requestId !== undefined) workerCalls.get(callKey(params.requestId))?.abort();
  });

  server.setRequestHandler(CallToolRequestSchema, (req, extra): Promise<any> => {
    const { name } = req.params;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    return tracer.startActiveSpan(`mcp.tools/call ${name}`, {
      attributes: {
        'mcp.method.name': 'tools/call', 'gen_ai.tool.name': name, 'enduser.id': observedUser(user),
        'ozwell.provider': provider.scheme, 'ozwell.tool.arguments': argsAttr(observedArgs(name, args, worker)),
        ...(typeof args.instance_id === 'string' ? { 'ozwell.instance_id': args.instance_id } : {}),
        ...(extra?.sessionId ? { 'mcp.session.id': extra.sessionId } : {}),
      },
    }, async (span) => {
      const t0 = performance.now();
      let end: { outcome: string; reason?: string } = { outcome: 'error', reason: 'internal' };
      try {
        const result = await dispatch(name, args, extra.requestId, extra.signal);
        end = finishToolSpan(span, result);
        return result;
      } finally {
        deps.metrics?.observeToolCall(name, end.outcome, (performance.now() - t0) / 1000, end.reason);
        span.end();
      }
    });
  });

  async function dispatch(name: string, args: Record<string, unknown>, id: string | number, signal: AbortSignal) {
    if (!worker) return callTool(name, args, signal);
    const key = callKey(id);
    if (workerCalls.has(key)) return fail('invalid_request', 'Worker request ID already in use.');
    const controller = new AbortController();
    workerCalls.set(key, controller);
    try {
      return await callTool(name, args, AbortSignal.any([signal, controller.signal]));
    } finally {
      workerCalls.delete(key);
    }
  }

  const callTool = async (name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<any> => {
    if (worker && !proxiedNames.has(name) && !management.some(t => t.name === name)) return fail('invalid_request', 'Tool unavailable to a worker.');
    // Private commands, browser data and lease IDs never belong in logs or traces.
    deps.log?.info({ tool: name, user: observedUser(user), instance: args.instance_id, args: observedArgs(name, args, worker) }, 'tool call');
    try {
      switch (name) {
        case 'list_computers':
          return text({ computers: (await timed('list', () => provider.list(user.id))).map(view) });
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
          const started = stopped ? await operation('start', c0.id, () => provider.start(c0.id)) : c0;
          deps.cache?.delete(c0.id); // its URL may change on start: the next desktop call looks it up
          if (!stopped) linkOp(ops?.inFlight(c0.id));
          const { c, ready } = await waitReady(provider, started, deps.readyTimeoutMs ?? CREATE_WAIT_MS, c0.stopped);
          return observed(c, ready);
        }
        case 'destroy_computer': {
          const c = await mine(args.instance_id);
          await operation('destroy', c.id, () => provider.destroy(c.id));
          deps.cache?.delete(c.id);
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
              (span) => client.callTool(`${c.id}\u0000${user.id}\u0000${agent}\u0000${worker ?? ''}`, url, token, agent, name, rest, worker, signal)
                // The computer answered: for a new one, that's the client seeing it ready.
                .then((r) => { ops?.observe(c, true); return r; })
                .catch((e) => { span.recordException(e); span.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error).message }); throw e; })
                .finally(() => span.end()));
          };
          // Failures where the request certainly didn't reach (or wasn't accepted by) the
          // computer: it may have stopped, moved, or been replaced. Safe to retry once.
          const notDelivered = (e: unknown) => e instanceof InstanceError && (e.unreachable || e.reason === 'unauthenticated');
          try {
            return await call(c);
          } catch (e) {
            if (!notDelivered(e)) throw e;
            deps.cache?.delete(c.id);
            if (hit) {
              // The cached entry may be stale: look it up again and retry once.
              cacheResult('revalidated');
              c = await mine(c.id);
              hit = false;
              return await call(c);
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
