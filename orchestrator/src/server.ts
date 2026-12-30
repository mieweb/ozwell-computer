// HTTP front: PSK bearer auth, trusted user headers,
// stateless Streamable-HTTP MCP at /mcp, and /health.
import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { context, propagation, trace } from '@opentelemetry/api';
import { buildMcpServer, type OrchestratorDeps } from './mcp.ts';
import { desktopRoutes, isDesktopRoute } from './desktop-viewer.ts';
import { isCredentialPath } from './request-privacy.ts';
import { isDownloadRoute, nativeInstallers, registerNebDownloads } from './neb-download.ts';
import { browserRoutes, isBrowserRoute } from './device-browser.ts';
import { peerPath, peerRoutes } from './relay-peers.ts';
import { buildDeviceMcp } from './device-tools.ts';
import { deviceRoutes, publicOrigin } from './device-routes.ts';
import type { DeviceHub } from './device-hub.ts';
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
  const identity = (key: string, max: number) => {
    const value = header(req, key), alias = header(req, 'x-ozwell-' + key);
    if (value && alias && value !== alias) return null;
    const field = value ?? alias;
    return field && field.length > max ? null : field;
  };
  const id = identity('user-id', 256), agentId = identity('agent-id', 256), agentName = identity('agent-name', 64);
  if (!id || agentId === null || agentName === null) return null;
  return {
    id, agentId, agentName,
    email: header(req, 'x-ozwell-user-email')?.slice(0, 256),
    name: header(req, 'x-ozwell-user-name')?.slice(0, 128),
  };
}

interface Common {
  version: string;
  devices?: DeviceHub;
  publicUrl?: string;
  deviceEnv?: NodeJS.ProcessEnv;
  /** Pre-shared key Ozwell sends as `Authorization: Bearer <psk>`; null disables auth (dev only). */
  psk: string | null;
  logger?: boolean | object;
}

export type ServerOptions = Common & (OrchestratorDeps | { provider?: undefined; devices: DeviceHub });

export async function buildServer(opts: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 32 * 1024 * 1024 });
  if (opts.devices) app.setChildLoggerFactory((logger, bindings, options, req) => logger.child(bindings,
    isCredentialPath(req.url) ? { ...options, level: 'silent' } : options));
  // Tool-call logging goes to the app's logger unless the caller supplied one.
  const deps: OrchestratorDeps | undefined = opts.provider ? {
    ...opts,
    log: opts.log ?? app.log.child({ component: 'mcp' }),
    // Shared by every request (each gets its own MCP server).
    // null turns it off (tests).
    cache: opts.cache === undefined ? new ComputerCache() : opts.cache,
  } : undefined;

  app.get('/health', async (_req, reply) => reply.code(204).send());

  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health') return;
    const route = req.routeOptions.url;
    if (route === peerPath || (isDesktopRoute(route) && req.headers['x-ozwell-generation'] !== undefined)) {
      if (!opts.devices?.peers || !tokenOk(opts.devices.peers.token, /^Bearer (.+)$/i.exec(header(req, 'authorization') ?? '')?.[1]))
        return reply.code(401).send({ error: { reason: 'unauthenticated', message: 'Invalid peer' } });
      return;
    }
    if (opts.devices && (isBrowserRoute(route) || isDownloadRoute(route) || isDesktopRoute(route) || route === '/device/v1/enroll' || route === '/device/v1/connect')) return;
    if (opts.psk !== null) {
      const m = /^Bearer\s+(.+)$/i.exec(header(req, 'authorization') ?? '');
      if (!tokenOk(opts.psk, m?.[1])) {
        return reply.code(401).header('www-authenticate', 'Bearer').send({ error: { reason: 'unauthenticated', message: 'missing or invalid token' } });
      }
    }
    // Only trust the user headers after authenticating the host.
    if ((route === '/mcp' || route?.startsWith('/api/v1/devices')) && !requesterOf(req)) {
      return reply.code(400).send({ error: { reason: 'invalid_request', message: 'User-Id is required. Check identity header lengths and conflicting X-Ozwell aliases.' } });
    }
  });

  if (opts.devices) {
    if (!opts.psk || !opts.publicUrl) throw Error('Device registration requires a token and public origin');
    const origin = publicOrigin(opts.publicUrl);
    await deviceRoutes(app, opts.devices, origin, requesterOf);
    const env = opts.deviceEnv ?? {};
    const native = await nativeInstallers(env);
    const bundled = registerNebDownloads(app, opts.devices, origin, env, native);
    const session = browserRoutes(app, opts.devices, origin, requesterOf, env, bundled, native?.targets ?? []);
    desktopRoutes(app, opts.devices, origin, session);
    if (opts.devices.peers) peerRoutes(app, opts.devices);
  }

  const handle = async (req: FastifyRequest, reply: any) => {
    const user = requesterOf(req)!;
    const server = deps ? buildMcpServer(deps, user) : buildDeviceMcp(opts.devices!, user, opts.version);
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

  app.addHook('onClose', async () => { deps?.client.close(); deps?.operations?.stop(); });
  return app;
}
