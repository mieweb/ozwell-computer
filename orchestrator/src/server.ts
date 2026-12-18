// HTTP front: PSK bearer auth (Ozwell's workspace MCP config), Ozwell user headers,
// stateless Streamable-HTTP MCP at /mcp, and /health.
import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { context, propagation, trace } from '@opentelemetry/api';
import { buildMcpServer, type OrchestratorDeps } from './mcp.ts';
import { ComputerCache } from './computer-cache.ts';
import type { Requester } from './providers/types.ts';

const digest = (s: string) => createHash('sha256').update(s).digest();
export const tokenOk = (expected: string, given: string | undefined) =>
  typeof given === 'string' && given.length > 0 && timingSafeEqual(digest(expected), digest(given));

function header(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return s?.trim() || undefined;
}

export function requesterOf(req: FastifyRequest): Requester | null {
  const id = header(req, 'x-ozwell-user-id');
  if (!id) return null;
  return {
    id: id.slice(0, 256),
    email: header(req, 'x-ozwell-user-email')?.slice(0, 256),
    name: header(req, 'x-ozwell-user-name')?.slice(0, 128),
    agentName: header(req, 'x-ozwell-agent-name')?.slice(0, 64),
  };
}

export interface ServerOptions extends OrchestratorDeps {
  /** Pre-shared key Ozwell sends as `Authorization: Bearer <psk>`; null disables auth (dev only). */
  psk: string | null;
  logger?: boolean | object;
  /** The caller closes the lifecycle controller (it is shared with another server). */
  lifecycleOwned?: boolean;
}

export async function buildServer(opts: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 32 * 1024 * 1024 });
  // Inject and then bind logging so library users get the same lifecycle events
  // as CLI deployments, without logging instance credentials or request URLs.
  opts.lifecycle?.setLogger(app.log);
  app.addHook('onReady', async () => {
    void opts.lifecycle?.start().catch(err => app.log.warn({ err }, 'initial guest recovery deferred'));
  });
  // Stop saving before draining, but let accepted requests (which may wake a computer) finish first.
  app.addHook('preClose', async () => { await opts.lifecycle?.stop(); });
  // Tool-call logging goes to the app's logger unless the caller supplied one.
  const deps: OrchestratorDeps = {
    ...opts,
    log: opts.log ?? app.log.child({ component: 'mcp' }),
    // Shared by every request (each gets its own MCP server).
    // null turns it off (tests).
    cache: opts.cache === undefined ? new ComputerCache() : opts.cache,
  };

  app.get('/health', async (_req, reply) => reply.code(204).send());

  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health') return;
    if (opts.psk !== null) {
      const m = /^Bearer\s+(.+)$/i.exec(header(req, 'authorization') ?? '');
      if (!tokenOk(opts.psk, m?.[1])) {
        return reply.code(401).header('www-authenticate', 'Bearer').send({ error: { reason: 'unauthenticated', message: 'missing or invalid token' } });
      }
    }
    // Only meaningful once authenticated: the user headers are trusted from Ozwell.
    if (req.url.startsWith('/mcp') && !requesterOf(req)) {
      return reply.code(400).send({ error: { reason: 'invalid_request', message: 'X-Ozwell-User-Id header is required' } });
    }
  });

  const handle = async (req: FastifyRequest, reply: any) => {
    const user = requesterOf(req)!;
    const server = buildMcpServer(deps, user);
    // Stateless mode: no MCP session; each request stands alone. Responses are SSE, not
    // buffered JSON, so headers go out immediately: clients such as Ozwell abort if
    // headers take longer than 15 s, and tool calls (run_command, apps) often do.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: false });
    reply.hijack();
    reply.raw.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    // @fastify/otel (telemetry.ts) already continues an incoming traceparent; without it, do so here.
    const ctx = trace.getActiveSpan() ? context.active() : propagation.extract(context.active(), req.headers);
    await context.with(ctx, () => transport.handleRequest(req.raw, reply.raw, req.body));
  };
  app.post('/mcp', handle);
  // No server-initiated streams or sessions in stateless mode.
  app.get('/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST').send());
  app.delete('/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST').send());

  // The controller may be shared with the internal listener's /wake: its owner closes it once
  // every server has drained (cli.ts). Without an owner, close it here.
  app.addHook('onClose', async () => { if (!opts.lifecycleOwned) await opts.lifecycle?.close(); opts.client.close(); opts.operations?.stop(); });
  return app;
}
