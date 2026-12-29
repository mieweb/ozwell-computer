import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { AppContext } from '../server.js';
import { ApiError, toApiError } from '../errors.js';
import type { Principal } from '../presence/index.js';
import { DEFAULT_WAIT_MS, MAX_WAIT_MS, jobsFor, present } from '../process/jobs.js';
import { safePath } from '../fs/index.js';
import { launchDetached } from '../routes/windows.js';
import { deleteCookies, getCookies, setCookie } from '../browser/cookies.js';
import { needBridge } from '../browser/bridge.js';
import { m } from '../metrics.js';
import { upgrading, type UpdateStatus } from '../update.js';
import { traceIdsOf } from '../trace-context.js';
import { tracer } from '../tracing.js';
import { hostWorker } from '../sessions/routes.js';
import { checkLauncher, isOperation, leaseOperations, operate, operationNames, operations } from '../sessions/tools.js';

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
interface ToolResult { content: Content[]; isError?: boolean; [k: string]: unknown }

const text = (v: unknown): ToolResult => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });

async function wrap(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    const err = toApiError(e);
    const hint: Record<string, string> = {
      stale_geometry: 'Take a new screenshot and use its screenshot_id.',
      stale_snapshot: 'Call get_ui_tree or find_element again.',
      stale_handle: 'Refresh the relevant window, session or page list.',
      stale_lease: 'Acquire desktop control and inspect the desktop again.',
      desktop_busy: 'Use a private session or call wait_for_computer.',
      observation_required: 'Call screenshot, list_windows, get_ui_tree or find_element.',
    };
    return { content: [{ type: 'text', text: JSON.stringify({ ...err.toBody(), ...(hint[err.reason] ? { hint: hint[err.reason] } : {}) }) }], isError: true };
  }
}

/** The `reason` of a wrap()ped error result, else "error". */
function errorReason(r: ToolResult): string {
  const t = r.content.find((c): c is Extract<Content, { type: 'text' }> => c.type === 'text')?.text;
  try { const reason = JSON.parse(t ?? '').error?.reason; return typeof reason === 'string' ? reason.slice(0, 64) : 'error'; } catch { return 'error'; }
}

const Coord = {
  x: z.number().describe('X coordinate'),
  y: z.number().describe('Y coordinate'),
  screenshot_id: z.string().optional().describe('Interpret x/y in the pixel space of this screenshot (recommended)'),
  space: z.enum(['screen', 'window', 'screenshot', 'normalized']).optional(),
  window: z.string().optional().describe('Window id for space=window|normalized'),
};
const Mods = z.array(z.string()).optional().describe('Modifiers held during the action: ctrl, shift, alt, super');

/** Added to every tool result while the last check found an update that isn't being installed yet. */
export function updateNotice(s: UpdateStatus | null): string | null {
  if (!s?.supported || !s.available || upgrading(s)) return null;
  return `Update available: ozwell-computer ${s.latest} (installed: ${s.current}). Call update_computer to install it. ` +
    'You may finish your current task first, but install it before you start your next turn that uses this computer.';
}

// HTTP disconnects do not necessarily send an MCP cancellation notification.
const connectionSignal = new AsyncLocalStorage<AbortSignal>();
const observeTools = new Set(['screenshot', 'list_windows', 'get_ui_tree', 'find_element']);
const legacyTools = new Set(['run_command', 'command_output', 'read_file', 'write_file', 'update_computer']);

function buildMcp(ctx: AppContext, principal: () => Principal, owner?: string): McpServer {
  const { desktop, config } = ctx;
  const mcp = new McpServer({ name: 'ozwell-computer', version: ctx.version }, {
    instructions: config.multiAgent
      ? 'Use create_session for independent shell and browser work. For the shared GUI, acquire_computer, inspect the current screen, pass lease_id with each mutation and release_computer when done.'
      : 'Controls a Linux X11 desktop. Typical loop: screenshot → act using coordinates from that screenshot (pass its screenshot_id) → screenshot to verify. ' +
      'Prefer find_element/ui_action for apps that expose accessibility. Errors carry a "reason"; on stale_geometry take a new screenshot. ' +
      'When a tool result says an update is available, call update_computer at the next break in your work.',
  });

  // Log every tool call by name (operational visibility; also used by the test-coverage check).
  const register = mcp.registerTool.bind(mcp) as (...a: any[]) => unknown;
  (mcp as any).registerTool = (name: string, definition: any, cb: (...a: any[]) => Promise<ToolResult>) => {
    if (config.multiAgent && legacyTools.has(name)) return;
    const controlled = !isOperation(name) && !observeTools.has(name) && !legacyTools.has(name);
    if (controlled && config.multiAgent) {
      definition.inputSchema = { ...definition.inputSchema, lease_id: z.uuid().describe('Current grant from acquire_computer') };
    }
    return register(name, definition, async (...a: any[]) => {
      const p = principal();
      const httpSignal = connectionSignal.getStore();
      if (httpSignal && owner) {
        const request = a.at(-1);
        a[a.length - 1] = { ...request, signal: AbortSignal.any([httpSignal, request.signal]) };
      }
      // The callback's last argument is the request context (params._meta, HTTP headers).
      const extra = a.at(-1) as { _meta?: unknown; requestInfo?: { headers?: Record<string, unknown> } } | undefined;
      const ids = traceIdsOf(extra?._meta, extra?.requestInfo?.headers);
      ctx.log.info({ tool: name, agent: p.name, session: p.id, ...ids }, 'mcp tool call');
      // A span per tool call, continuing params._meta.traceparent (the orchestrator's
      // instance.callTool span) or the HTTP request's span.
      const meta = extra?._meta as { traceparent?: unknown } | undefined;
      const r = await tracer.withSpan(`mcp.tool ${name}`, { 'mcp.tool.name': name }, async (span) => {
        const res = await wrap(async () => {
          const lease = ctx.lease;
          if (!config.multiAgent || isOperation(name)) return cb(...a);
          if (!lease || !owner) throw new ApiError('permission_denied', 'Missing desktop lease authority.');
          if (controlled) {
            const { lease_id, ...input } = a[0];
            if (name === 'launch_app') checkLauncher(input);
            return lease.run(owner, lease_id, async check => {
              const result = await cb(input, ...a.slice(1));
              check();
              return result;
            }, a.at(-1).signal);
          }
          const generation = lease.generation(owner);
          const result = await lease.observeContext(owner, () => cb(...a));
          if (!result.isError) lease.markObserved(owner, generation);
          return result;
        });
        // Only the error's reason: its message can quote tool arguments (a path, a command).
        if (res.isError) span?.failRedacted({ reason: errorReason(res) }, `tool ${name}`);
        return res;
      }, { traceparent: meta?.traceparent ?? extra?.requestInfo?.headers?.traceparent });
      m.mcpToolCalls.inc({ tool: name, outcome: r.isError ? 'error' : 'ok' });
      const notice = ctx.lease ? null : updateNotice(ctx.updater?.cached() ?? null);
      return notice ? { ...r, content: [...r.content, { type: 'text', text: notice }] } : r;
    });
  };

  if (config.multiAgent) {
    for (const name of operationNames) {
      if (!config.exec && !leaseOperations.has(name)) continue;
      const [description, inputSchema] = operations[name];
      mcp.registerTool(name, { description, inputSchema }, async (args: Record<string, unknown>, extra: { signal: AbortSignal }) => {
        const result = await operate(ctx, owner!, name, args, extra.signal);
        if (name === 'browser_session' && result?.mime_type === 'image/png')
          return { content: [{ type: 'image' as const, mimeType: 'image/png', data: result.data }] };
        return text(result);
      });
    }
  }

  mcp.registerTool('screenshot', {
    description: 'Capture the screen (or one window). Returns an image plus screenshot_id; pass that id with coordinates taken from this image. ' +
      'Set ocr to also get the text in the image as an extra text item.',
    inputSchema: {
      window: z.string().optional(), max_dimension: z.number().int().min(64).max(4096).optional().describe('Default 1280'),
      format: z.enum(['png', 'jpeg', 'webp']).optional(), cursor: z.boolean().optional(),
      ocr: z.boolean().optional().describe('Also return text extracted from the screenshot (OCR via tesseract)'),
    },
  }, async (a) => wrap(async () => {
    const r = await desktop.screenshot({ window: a.window, max_dimension: a.max_dimension ?? 1280, format: a.format ?? 'png', cursor: a.cursor ?? true, quality: 75, ocr: a.ocr });
    const e = r.entry;
    const content: Content[] = [
      { type: 'image', data: r.data.toString('base64'), mimeType: r.contentType },
      { type: 'text', text: JSON.stringify({ screenshot_id: e.id, width: e.imageSize.width, height: e.imageSize.height, native_width: e.nativeSize.width, native_height: e.nativeSize.height, scale: e.scale }) },
    ];
    return { content: r.text !== undefined ? [...content, { type: 'text', text: r.text }] : content };
  }));

  const pointer = (req: any) => wrap(async () => text(await desktop.pointerAction(req, principal())));

  mcp.registerTool('click', {
    description: 'Click at a point.',
    inputSchema: { ...Coord, button: z.enum(['left', 'right', 'middle']).optional(), count: z.number().int().min(1).max(3).optional(), modifiers: Mods },
  }, async (a) => pointer({ action: 'click', ...a }));

  mcp.registerTool('double_click', { description: 'Double-click at a point.', inputSchema: { ...Coord, modifiers: Mods } },
    async (a) => pointer({ action: 'click', count: 2, ...a }));

  mcp.registerTool('move', { description: 'Move the pointer.', inputSchema: { ...Coord } }, async (a) => pointer({ action: 'move', ...a }));

  mcp.registerTool('drag', {
    description: 'Press at (x,y), drag to (to_x,to_y), release. Both points use the same coordinate space.',
    inputSchema: { ...Coord, to_x: z.number(), to_y: z.number(), button: z.enum(['left', 'right', 'middle']).optional(), modifiers: Mods, duration_ms: z.number().int().min(0).max(5000).optional() },
  }, async (a) => pointer({ action: 'drag', ...a, to: { x: a.to_x, y: a.to_y } }));

  mcp.registerTool('scroll', {
    description: 'Scroll the wheel at a point. dy>0 scrolls down, dx>0 scrolls right; units are wheel clicks.',
    inputSchema: { ...Coord, dx: z.number().optional(), dy: z.number().optional(), modifiers: Mods },
  }, async (a) => pointer({ action: 'scroll', ...a }));

  const kb = (req: any) => wrap(async () => text(await desktop.keyboardAction(req, principal())));
  mcp.registerTool('type_text', {
    description: 'Type text into the focused window. mode=paste uses the clipboard (more robust for long or non-ASCII text).',
    inputSchema: { text: z.string(), mode: z.enum(['keystrokes', 'paste']).optional() },
  }, async (a) => kb({ action: 'type', ...a }));
  mcp.registerTool('press_key', {
    description: 'Press a key (e.g. Enter, Escape, Tab, ArrowDown, F5, a) optionally with modifiers.',
    inputSchema: { key: z.string(), modifiers: Mods, repeat: z.number().int().min(1).max(50).optional() },
  }, async (a) => kb({ action: 'press', ...a }));
  mcp.registerTool('hotkey', {
    description: 'Press a key combination, e.g. ["ctrl","shift","t"] or ["alt","F4"].',
    inputSchema: { keys: z.array(z.string()).min(1).max(6) },
  }, async (a) => kb({ action: 'hotkey', keys: a.keys }));

  mcp.registerTool('list_windows', { description: 'List top-level windows with ids, titles, bounds and focus.', inputSchema: {} },
    async () => wrap(async () => text({ windows: await desktop.ctl().windows.list() })));
  mcp.registerTool('activate_window', { description: 'Raise and focus a window.', inputSchema: { window: z.string() } },
    async (a) => wrap(async () => {
      const wm = desktop.ctl().windows;
      await wm.activate(await wm.resolve(a.window));
      return text({ ok: true });
    }));
  mcp.registerTool('launch_app', {
    description: config.multiAgent ? 'Launch chromium or thunar without arguments on the shared desktop.'
      : 'Launch a GUI application on the desktop (e.g. "xterm", "chromium").',
    inputSchema: { command: z.string(), args: z.array(z.string()).optional() },
  }, async (a) => wrap(async () => {
    if (!config.exec) throw new ApiError('permission_denied', 'launching apps is disabled');
    const r = await launchDetached(desktop.x.displayName, a.command, a.args);
    await new Promise((res) => setTimeout(res, 500));
    return text(r);
  }));

  const a11y = () => { if (!ctx.a11y) throw new ApiError('feature_unsupported', 'accessibility disabled', { feature: 'a11y' }); return ctx.a11y; };
  mcp.registerTool('get_ui_tree', {
    description: 'Accessibility tree (flat, pre-order) for a window or the whole desktop. Includes nonempty accessible descriptions (useful for icon controls). Use element_id + snapshot_id with ui_action.',
    inputSchema: { window: z.string().optional(), max_depth: z.number().int().optional(), max_nodes: z.number().int().max(5000).optional() },
  }, async (a) => wrap(async () => {
    const t = await a11y().tree({ window: a.window, max_depth: a.max_depth, max_nodes: a.max_nodes ?? 800 });
    return text({ ...t, nodes: t.nodes.map(({ description, app: _a, ...n }) => ({ ...n, ...(description ? { description } : {}) })) });
  }));
  mcp.registerTool('find_element', {
    description: 'Find accessible elements by role, name, description, value, or states. All supplied filters must match. Empty string filters are ignored; use name_empty: true to find unnamed controls.',
    inputSchema: {
      role: z.string().optional().describe('Normalized or AT-SPI role, e.g. button, text_field, menuitem'),
      name: z.string().optional().describe('Exact, case-sensitive accessible name; empty string is ignored'),
      name_contains: z.string().optional().describe('Case-insensitive substring of the accessible name'),
      name_empty: z.boolean().optional().describe('When true, only match controls with an empty accessible name; false adds no constraint'),
      description: z.string().optional().describe('Exact, case-sensitive accessible description; empty string is ignored'),
      description_contains: z.string().optional().describe('Case-insensitive substring of the accessible description, useful for icon controls'),
      value_contains: z.string().optional().describe('Case-insensitive substring of the value'),
      states: z.array(z.string()).optional().describe('States that must all be present'),
      window: z.string().optional(), max_results: z.number().int().max(200).optional(),
    },
  }, async (a) => wrap(async () => text(await a11y().find(a))));
  mcp.registerTool('ui_action', {
    description: 'Perform an accessibility action on an element: press, focus, set_value, or any action name it lists. Does not move the mouse.',
    inputSchema: { snapshot_id: z.string(), element_id: z.string(), action: z.string(), value: z.string().optional() },
  }, async (a) => wrap(async () => text(await a11y().act(a.snapshot_id, a.element_id, a.action, a.value))));

  mcp.registerTool('get_clipboard', { description: 'Read the clipboard.', inputSchema: {} },
    async () => wrap(async () => text(await desktop.ctl().clipboard.read())));
  mcp.registerTool('set_clipboard', { description: 'Set the clipboard text.', inputSchema: { text: z.string() } },
    async (a) => wrap(async () => text({ generation: await desktop.ctl().clipboard.write({ text: a.text }) })));

  mcp.registerTool('update_computer', {
    description: 'Install the ozwell-computer update that tool results announce. The server restarts while it installs ' +
      '(the desktop and its apps keep running), so tool calls fail for a short while, or several minutes when it builds from git: ' +
      'wait, then retry.',
    inputSchema: {},
  }, async () => wrap(async () => {
    if (!ctx.updater) throw new ApiError('feature_unsupported', 'update checks are not running', { feature: 'update' });
    const before = await ctx.updater.status();
    // latest is null until a check succeeds; then let the upgrade find out.
    if (before.supported && before.latest !== null && !before.available) return text({ upgrade: 'none', current: before.current, message: 'Already up to date.' });
    const s = await ctx.updater.apply();
    return text({ upgrade: s.upgrade.state, current: s.current, latest: s.latest, message: 'Update requested; the server restarts once it is installed. If a tool call fails meanwhile, wait and retry.' });
  }));

  if (config.exec) {
    const jobs = jobsFor(config, desktop);
    mcp.registerTool('run_command', {
      description: 'Run a shell command in the desktop environment (non-interactive). Waits up to wait_ms (default 25 s) ' +
        'and returns {state, exit_code, stdout, stderr}. If it is still going, state is "running" with a job_id: ' +
        'the command keeps running, and you call command_output to wait for it. Use this for long commands (installs, builds) too.',
      inputSchema: {
        command: z.string(), cwd: z.string().optional(),
        timeout_ms: z.number().int().min(1000).max(24 * 3_600_000).optional().describe('Kill the command after this long (default 1 h)'),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe(`How long to wait before handing off (default ${DEFAULT_WAIT_MS}, max ${MAX_WAIT_MS})`),
      },
    }, async (a) => wrap(async () => {
      const id = await jobs.start({ command: a.command, cwd: a.cwd, timeout_ms: a.timeout_ms });
      return text(present(await jobs.wait(id, a.wait_ms ?? DEFAULT_WAIT_MS)));
    }));
    mcp.registerTool('command_output', {
      description: 'Wait for a command started by run_command (by job_id) and return its state and output. ' +
        'Pass stdout_offset/stderr_offset from the previous result to get only new output. cancel=true kills it.',
      inputSchema: {
        job_id: z.string(),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe(`Default ${DEFAULT_WAIT_MS}`),
        stdout_offset: z.number().int().min(0).optional(), stderr_offset: z.number().int().min(0).optional(),
        cancel: z.boolean().optional(),
      },
    }, async (a) => wrap(async () => {
      if (a.cancel) return text(present(await jobs.cancel(a.job_id)));
      return text(present(await jobs.wait(a.job_id, a.wait_ms ?? DEFAULT_WAIT_MS, { stdout: a.stdout_offset, stderr: a.stderr_offset })));
    }));
    mcp.registerTool('read_file', {
      description: 'Read a text file (up to 1 MiB).',
      inputSchema: { path: z.string() },
    }, async (a) => wrap(async () => {
      const p = safePath(config.fsRoot, a.path);
      const st = await stat(p);
      if (st.size > 1 << 20) throw new ApiError('limit_exceeded', 'file larger than 1 MiB; use the HTTP fs API');
      return text(await readFile(p, 'utf8'));
    }));
    mcp.registerTool('write_file', {
      description: 'Write a text file (creates parent directories).',
      inputSchema: { path: z.string(), content: z.string() },
    }, async (a) => wrap(async () => {
      const p = safePath(config.fsRoot, a.path);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, a.content);
      return text({ ok: true, path: p, bytes: Buffer.byteLength(a.content) });
    }));

    // Cookies in the desktop's Chromium (e.g. credentials to sign it in), through its extension.
    const bridge = () => needBridge(ctx.browser);
    const running = 'Chromium must be running (launch_app "chromium"; a call waits up to 10 s for it to start). ';
    const domain = z.string().min(1).describe('".example.com" for a domain cookie (also sent to subdomains), "example.com" for a host-only cookie');
    mcp.registerTool('set_cookie', {
      description: 'Set a cookie in the desktop\'s Chromium, e.g. a session credential so its pages are signed in. Creates or replaces the ' +
        'cookie with this name, domain and path, and returns it as stored. ' + running +
        'Set it before opening the site, or reload pages that are already open.',
      inputSchema: {
        name: z.string().min(1), value: z.string(), domain,
        path: z.string().optional().describe('Default "/"'),
        secure: z.boolean().optional().describe('Send only over https (default false)'),
        http_only: z.boolean().optional().describe('Hide from page scripts (default false)'),
        same_site: z.enum(['none', 'lax', 'strict', 'unspecified']).optional().describe('"none" needs secure: true; unspecified (the default) leaves the attribute out'),
        expires: z.number().nullable().optional().describe('Expiry as Unix time in seconds; omit (or null) for a session cookie'),
        host_only: z.boolean().optional().describe('Optional; must agree with domain (lets a get_cookies result be passed back as is)'),
      },
    }, async (a) => wrap(async () => text(await setCookie(bridge(), a))));
    mcp.registerTool('get_cookies', {
      description: 'List cookies in the desktop\'s Chromium with their values, e.g. to check a credential is still set or pick up one the ' +
        'site renewed. Domains use the same form as set_cookie, so a result can be passed back to it. ' + running,
      inputSchema: {
        domain: z.string().optional().describe('Only cookies of this domain and its subdomains'),
        name: z.string().optional().describe('Only cookies with this name'),
        url: z.string().optional().describe('Only cookies Chromium would send to this http(s) URL'),
      },
    }, async (a) => wrap(async () => text({ cookies: await getCookies(bridge(), a) })));
    mcp.registerTool('delete_cookie', {
      description: 'Delete cookies from the desktop\'s Chromium by name and exact domain (on every path unless path is given); ' +
        'returns the deleted cookies. ' + running,
      inputSchema: { name: z.string().min(1), domain, path: z.string().optional() },
    }, async (a) => wrap(async () => text({ deleted: await deleteCookies(bridge(), a) })));
  }
  return mcp;
}

/** Discover the same definitions as a live client without opening a listening
 * socket, creating a session registry, or touching the user's desktop. */
export async function listMcpTools(ctx: AppContext) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = buildMcp(ctx, () => ({ kind: 'agent', name: 'catalog' }));
  const client = new Client({ name: 'catalog', version: '1' });
  try {
    await server.connect(remote);
    await client.connect(local);
    const { tools } = await client.listTools();
    // The SDK moves unknown schema keys to the end. Preserve the original
    // catalog's byte order for existing consumers and reproducible builds.
    return tools.map(({ name, description, inputSchema }) => ({
      name, description, inputSchema: { $schema: inputSchema.$schema, ...inputSchema },
    }));
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

const SESSION_IDLE_MS = 30 * 60_000;

export default async function mcpRoutes(app: FastifyInstance, ctx: AppContext) {
  type Connection = { transport: StreamableHTTPServerTransport; principal: Principal; lastUsed: number; owner?: string };
  const sessions = new Map<string, Connection>();
  const drop = (id: string) => {
    const e = sessions.get(id);
    if (!e) return;
    sessions.delete(id);
    if (e.owner && ![...sessions.values()].some(s => s.owner === e.owner)) ctx.lease?.releaseFor(e.owner);
    m.mcpSessions.dec();
    ctx.desktop.presence.leaveByKey(`mcp:${id}`);
    void e.transport.close().catch(() => undefined);
  };
  // Reap sessions whose client vanished without DELETE.
  const reaper = setInterval(() => {
    const now = Date.now();
    for (const [id, e] of sessions) if (now - e.lastUsed > SESSION_IDLE_MS) drop(id);
  }, 60_000);
  reaper.unref();

  const handler = async (req: any, reply: any) => {
    if (!ctx.lease && req.headers['x-ozwell-worker-id'])
      throw new ApiError('permission_denied', 'This computer has multi-agent mode disabled.');
    const owner = ctx.lease ? hostWorker(req) : undefined;
    const sid = req.headers['mcp-session-id'] as string | undefined;
    let entry = sid ? sessions.get(sid) : undefined;
    if (entry && entry.owner !== owner) throw new ApiError('permission_denied', 'MCP session belongs to another worker.');
    if (!entry) {
      if (sid) {
        return reply.code(404).send({ jsonrpc: '2.0', error: { code: -32001, message: 'unknown MCP session' }, id: null });
      }
      if (req.method !== 'POST') {
        return reply.code(400).send({ jsonrpc: '2.0', error: { code: -32000, message: 'missing mcp-session-id' }, id: null });
      }
      const principal: Principal = { kind: 'agent', name: 'agent' };
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id: string) => {
          principal.id = `mcp:${id}`;
          sessions.set(id, { transport, principal, lastUsed: Date.now(), owner });
          m.mcpSessions.inc();
        },
      } as any);
      const mcp = buildMcp(ctx, () => principal, owner);
      mcp.server.oninitialized = () => {
        const ci = mcp.server.getClientVersion();
        principal.name = ci?.name ? String(ci.name).slice(0, 64) : 'agent';
        if (principal.id) ctx.desktop.presence.join({ name: principal.name, kind: 'agent', key: principal.id });
      };
      transport.onclose = () => {
        const id = transport.sessionId;
        if (id && sessions.has(id)) drop(id);
      };
      await mcp.connect(transport);
      entry = { transport, principal, lastUsed: Date.now(), owner };
    }
    entry.lastUsed = Date.now();
    if (owner) reply.raw.setHeader('X-Ozwell-Multi-Agent', '1');
    reply.hijack();
    const { transport } = entry;
    const handle = () => transport.handleRequest(req.raw, reply.raw, req.body);
    if (owner && req.method === 'POST') {
      const controller = new AbortController();
      reply.raw.once('close', () => { if (!reply.raw.writableFinished) controller.abort(); });
      await connectionSignal.run(controller.signal, handle);
    } else await handle();
    if (req.method === 'DELETE' && sid) drop(sid);
  };

  app.post('/mcp', { schema: { hide: true } }, handler);
  app.get('/mcp', { schema: { hide: true } }, handler);
  app.delete('/mcp', { schema: { hide: true } }, handler);
  app.addHook('onClose', async () => {
    clearInterval(reaper);
    for (const id of [...sessions.keys()]) drop(id);
  });
}
