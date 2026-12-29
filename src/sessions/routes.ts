import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../errors.js';
import { errors, prop } from '../routes/schemas.js';
import type { AppContext } from '../server.js';
import { checkLauncher, isOperation, operate, operationNames, worker } from './tools.js';

const observations = new Set(['/api/v1/screenshot', '/api/v1/windows', '/api/v1/windows/:id', '/api/v1/a11y/tree', '/api/v1/a11y/find']);
const passive = new Set(['/api/v1/capabilities', '/api/v1/displays', '/api/v1/cursor', '/api/v1/desktop/theme', '/api/v1/update', '/api/v1/metrics']);
const viewer = (req: FastifyRequest) => {
  const id = req.headers['x-ozwell-viewer-id'];
  if (req.authSource !== 'cookie' || typeof id !== 'string' || !z.uuid().safeParse(id).success)
    throw new ApiError('permission_denied', 'An authenticated viewer is required.');
  return id;
};

export function hostWorker(req: FastifyRequest) {
  if (req.authSource !== 'bearer') throw new ApiError('permission_denied', 'Worker requests require host bearer authentication.');
  return worker(req.headers['x-ozwell-worker-id']);
}

export function sessionRoutes(app: FastifyInstance, ctx: AppContext) {
  const lease = ctx.lease!, sessions = ctx.sessions!;
  const completionChecks = new WeakMap<FastifyRequest, () => void>();
  const observed = new WeakMap<FastifyRequest, { owner: string; generation?: string }>();
  app.addHook('preHandler', (req, reply, done) => {
    const path = req.routeOptions.url ?? '';
    if (!path.startsWith('/api/v1/') || path.startsWith('/api/v1/sessions/') || path.startsWith('/api/v1/viewer/')) return done();
    if (path.startsWith('/api/v1/presence') || path === '/api/v1/events') return done();
    if (passive.has(path) && ['GET', 'HEAD'].includes(req.method)) return done();
    if (observations.has(path)) {
      if (req.authSource === 'cookie') {
        const id = req.headers['x-ozwell-viewer-id'];
        return typeof id === 'string' && lease.viewerControls(id) ? lease.withViewer(id, () => done()) : done();
      }
      const owner = hostWorker(req);
      observed.set(req, { owner, generation: lease.generation(owner) });
      return lease.observeContext(owner, done);
    }
    if (path === '/api/v1/apps/launch') checkLauncher(req.body);
    if (path === '/api/v1/open' || path.startsWith('/api/v1/update') || path.startsWith('/api/v1/logs') || path === '/api/v1/traces')
      throw new ApiError('permission_denied', 'Unavailable in multi-agent mode.');
    const admit = (check: () => void) => {
      completionChecks.set(req, check);
      done();
    };
    if (req.authSource === 'cookie') return lease.withViewer(viewer(req), admit);
    const abort = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) abort.abort(); });
    return lease.run(hostWorker(req), req.headers['x-ozwell-lease-id'] as string, admit, abort.signal);
  });
  app.addHook('onSend', async (req, reply) => {
    if (reply.statusCode >= 300) return;
    completionChecks.get(req)?.();
    const obs = observed.get(req);
    if (obs) lease.markObserved(obs.owner, obs.generation);
  });

  app.post('/api/v1/sessions/:operation', {
    schema: {
      tags: ['sessions'], summary: 'Run a worker session or shared desktop lease operation',
      description: 'Use bearer authentication and X-Ozwell-Worker-Id. The JSON body matches the named MCP tool arguments.',
      params: { type: 'object', properties: { operation: prop('string', 'Session operation', { enum: operationNames }) } },
      body: { type: 'object', additionalProperties: true },
      response: { 200: { type: 'object', description: 'Operation result', additionalProperties: true }, ...errors },
    },
  }, async (req, reply) => {
    const op = (req.params as { operation: string }).operation;
    if (!isOperation(op)) throw new ApiError('invalid_request', 'Unknown session operation');
    const signal = new AbortController();
    reply.raw.once('close', () => signal.abort());
    reply.header('cache-control', 'no-store');
    return operate(ctx, hostWorker(req), op, req.body, signal.signal);
  });

  // The computer owner can observe private sessions. This interface never accepts
  // commands, cookie queries or arbitrary worker operations from the viewer.
  app.post('/api/v1/viewer/control', { schema: { hide: true } }, async (req, reply) => {
    const id = viewer(req);
    const body = z.strictObject({
      action: z.enum(['status', 'takeover', 'return', 'preview']), session_id: z.uuid().optional(),
      page_id: z.string().max(256).optional(), job_id: z.string().max(256).optional(),
    }).safeParse(req.body);
    if (!body.success) throw new ApiError('invalid_request', 'Invalid viewer operation.');
    reply.header('cache-control', 'no-store');
    const { action, session_id, page_id, job_id } = body.data;
    if (action === 'preview' && session_id) return sessions.preview(session_id, { page_id, job_id });
    if (action === 'takeover') {
      if (ctx.config.viewOnly) throw new ApiError('permission_denied', 'This viewer is read only.');
      lease.takeover(id);
    }
    if (action === 'return') lease.giveBack(id);
    return { ...lease.status(), controlling: lease.viewerControls(id), ...sessions.list(null) };
  });
}
