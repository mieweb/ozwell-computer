import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { MAX_FRAME_BYTES } from '../../src/device/protocol.ts';
import { DeviceHub } from './device-hub.ts';
import { DeviceError, DeviceStore } from './device-store.ts';
import { buildDeviceMcp, executeDeviceTool } from './device-tools.ts';
import { buildMcpServer, type OrchestratorDeps } from './mcp.ts';
import { requesterOf, tokenOk } from './server.ts';
import { createBrowserOidc, type BrowserOidcOptions } from './browser-oidc.ts';
import { browserHome, browserLanding } from './browser-home.ts';
import { readBrowserSession } from './browser-session.ts';

const pairingRoute = '/devices/pair';
const nebDownloadRoute = '/downloads/neb.tgz';

export interface DeviceServerOptions {
  token: string;
  databasePath: string;
  version: string;
  /** Fixed externally reachable origin; no forwarded/header-derived URL authority. */
  publicUrl?: string;
  /** Enables browser sign-in when oauth2-proxy serves /oauth2/userinfo on publicUrl. */
  browserSessionCookie?: string;
  browserOidc?: BrowserOidcOptions;
  /** The bundled release artifact, when this installation includes it. */
  nebPackagePath?: string;
  logger?: boolean | object;
  requestTimeoutMs?: number;
  legacy?: OrchestratorDeps;
}

export interface DeviceServer {
  app: FastifyInstance;
  hub: DeviceHub;
  store: DeviceStore;
}

/** Device transport, trusted management API and optional interactive browser home. */
export async function buildDeviceServer(opts: DeviceServerOptions): Promise<DeviceServer> {
  if (!opts.token) throw new DeviceError('invalid_request', 'device mode requires an orchestrator token');
  const publicUrl = opts.publicUrl ? new URL(opts.publicUrl) : undefined;
  if (publicUrl && (!['http:', 'https:'].includes(publicUrl.protocol) || publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash || publicUrl.pathname !== '/'))
    throw new DeviceError('invalid_request', 'public URL must be an HTTP(S) origin without credentials or a path');
  if (publicUrl?.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname))
    throw new DeviceError('invalid_request', 'remote public URL requires HTTPS');
  if (opts.browserOidc && publicUrl?.protocol !== 'https:')
    throw new DeviceError('invalid_request', 'browser OIDC requires a fixed HTTPS public URL');
  const oidc = opts.browserOidc ? createBrowserOidc(publicUrl!.origin, opts.browserOidc) : undefined;
  const browserCookie = oidc ? undefined : opts.browserSessionCookie;
  const nebPackagePath = opts.nebPackagePath;
  if (browserCookie !== undefined && (!/^[A-Za-z0-9_-]{1,128}$/.test(browserCookie) || publicUrl?.protocol !== 'https:'))
    throw new DeviceError('invalid_request', 'browser sessions require a cookie name and a fixed HTTPS public URL');
  const store = new DeviceStore(opts.databasePath);
  const hub = new DeviceHub(store, opts.requestTimeoutMs);
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: MAX_FRAME_BYTES });
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof DeviceError) return reply.code(error.statusCode).send({ error: { reason: error.reason, message: error.message } });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: { reason: 'invalid_request', message: error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') } });
    const status = (error as { statusCode?: number })?.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500)
      return reply.code(status).send({ error: { reason: 'invalid_request', message: 'malformed request' } });
    req.log.error({ err: error }, 'device request failed');
    return reply.code(500).send({ error: { reason: 'internal', message: 'device request failed' } });
  });
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    const route = req.routeOptions.url;
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (route === '/' && read) return;
    if ((oidc || browserCookie) && ((route === pairingRoute && req.method === 'POST') ||
        (nebPackagePath && route === nebDownloadRoute && read))) return;
    if (oidc && ((req.method === 'GET' && (req.routeOptions.url === '/auth/login' || req.routeOptions.url === '/auth/callback')) ||
        (req.method === 'POST' && req.routeOptions.url === '/auth/logout'))) return;
    if ((path === '/health' && req.method === 'GET') || (path === '/device/v1/enroll' && req.method === 'POST') || (path === '/device/v1/connect' && req.method === 'GET')) return;
    const auth = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
    if (!tokenOk(opts.token, auth?.[1])) return reply.code(401).header('www-authenticate', 'Bearer').send({ error: { reason: 'unauthenticated', message: 'missing or invalid token' } });
    if (!requesterOf(req)) return reply.code(400).send({ error: { reason: 'invalid_request', message: 'X-Ozwell-User-Id header is required' } });
  });
  await app.register(websocket, { options: { maxPayload: MAX_FRAME_BYTES } });
  const origin = () => {
    if (publicUrl) return publicUrl.origin;
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new DeviceError('target_unavailable', 'configure ORCHESTRATOR_PUBLIC_URL before enrollment', 503);
    return `http://127.0.0.1:${address.port}`;
  };
  app.get('/health', async (_req, reply) => reply.code(204).send());
  oidc?.register(app);
  function browserHeaders(reply: FastifyReply) {
    reply.headers({
      'cache-control': 'private, no-store', vary: 'Cookie', 'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
  }
  async function browserSession(req: FastifyRequest) {
    if (oidc) {
      const identity = oidc.session(req.headers.cookie);
      return identity ? { user: store.resolveOidcOwner(identity.issuer, identity.subject), displayName: identity.displayName } : null;
    }
    return browserCookie && publicUrl ? readBrowserSession(publicUrl.origin, browserCookie, req.headers.cookie) : null;
  }
  const loginPath = oidc ? oidc.loginPath('/') : browserCookie ? '/oauth2/start?rd=%2F' : null;
  app.get('/', async (req, reply) => {
    browserHeaders(reply);
    const session = await browserSession(req);
    return reply.type('text/html; charset=utf-8').send(session
      ? browserHome(session, hub.list(session.user), publicUrl!.origin, Boolean(oidc))
      : browserLanding(loginPath));
  });
  if ((oidc || browserCookie) && publicUrl) {
    app.post(pairingRoute, { bodyLimit: 1024 }, async (req, reply) => {
      browserHeaders(reply);
      if (req.headers.origin !== publicUrl.origin) throw new DeviceError('forbidden', 'Pair a device from this Orchestrator.', 403);
      const session = await browserSession(req);
      if (!session) throw new DeviceError('unauthenticated', 'Sign in to pair a device.', 401);
      if ((req.body !== undefined && req.body !== '') || Object.keys(req.query as object).length > 0)
        throw new DeviceError('invalid_request', 'Pairing does not accept any parameters.');
      const pairing = store.issueEnrollment(session.user);
      return reply.type('text/html; charset=utf-8')
        .send(browserHome(session, hub.list(session.user), publicUrl.origin, Boolean(oidc), pairing));
    });
    if (nebPackagePath) {
      app.route({
        method: ['GET', 'HEAD'], url: nebDownloadRoute, exposeHeadRoute: false,
        handler: async (req, reply) => {
          browserHeaders(reply);
          if (!await browserSession(req)) {
            if (oidc) return reply.redirect(oidc.loginPath(nebDownloadRoute), 303);
            throw new DeviceError('unauthenticated', 'A valid proxy sign-in session is required.', 401);
          }
          const info = await stat(nebPackagePath);
          reply.headers({
            'content-type': 'application/gzip',
            'content-disposition': 'attachment; filename="neb.tgz"',
            'content-length': info.size,
          });
          return req.method === 'HEAD' ? reply.send() : reply.send(createReadStream(nebPackagePath));
        },
      });
    }
  }
  app.get('/device/v1/connect', { websocket: true }, socket => hub.attach(socket));
  app.post('/device/v1/enroll', async req => {
    const body = z.object({ token: z.string().min(1).max(256), public_key: z.string().min(1).max(4096), name: z.string().min(1).max(128) }).strict().parse(req.body);
    const base = origin(); // validate return endpoint before consuming a one-time credential
    const device = store.enroll(body.token, body.public_key, body.name);
    return { device_id: device.device_id, connect_url: `${base.replace(/^http/, 'ws')}/device/v1/connect` };
  });
  app.post('/api/v1/devices/enrollment', async req => {
    const body = z.object({ ttl_ms: z.number().int().min(1000).max(900000).optional() }).strict().parse(req.body ?? {});
    const enroll_url = `${origin()}/device/v1/enroll`;
    return { ...store.issueEnrollment(requesterOf(req)!.id, body.ttl_ms), enroll_url };
  });
  app.get('/api/v1/devices', async req => ({ devices: hub.list(requesterOf(req)!.id) }));
  app.get<{ Params: { id: string } }>('/api/v1/devices/:id', async req => hub.status(requesterOf(req)!.id, req.params.id));
  app.delete<{ Params: { id: string } }>('/api/v1/devices/:id', async req => {
    hub.revoke(requesterOf(req)!.id, req.params.id);
    return { revoked: true, device_id: req.params.id };
  });
  for (const [path, tool] of [['acquire', 'acquire_device'], ['renew', 'renew_device'], ['release', 'release_device'], ['call', 'device_call']]) {
    app.post<{ Params: { id: string } }>(`/api/v1/devices/:id/${path}`, async req => {
      const body = z.record(z.string(), z.unknown()).parse(req.body ?? {});
      if ('device_id' in body) throw new DeviceError('invalid_request', 'device_id belongs in the request path');
      return executeDeviceTool(hub, requesterOf(req)!, tool!, { ...body, device_id: req.params.id });
    });
  }
  app.post('/mcp', async (req: FastifyRequest, reply) => {
    const user = requesterOf(req)!;
    const server = opts.legacy ? buildMcpServer({ ...opts.legacy, devices: hub }, user) : buildDeviceMcp(hub, user, opts.version);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: false });
    reply.hijack();
    reply.raw.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  app.get('/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST').send());
  app.delete('/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST').send());
  app.addHook('preClose', async () => hub.close());
  app.addHook('onClose', async () => { opts.legacy?.client.close(); opts.legacy?.operations?.stop(); store.close(); });
  return { app, hub, store };
}
