import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { DeviceError } from './device-store.ts';
import { DeviceHub, maxFrame } from './device-hub.ts';
import { executeDeviceTool } from './device-tools.ts';
import type { Requester } from './providers/types.ts';

export function publicOrigin(value: string) {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw Error('Set ORCHESTRATOR_PUBLIC_URL to an HTTPS origin or HTTP loopback origin');
  return url.origin;
}

export async function deviceRoutes(app: FastifyInstance, hub: DeviceHub, origin: string, requester: (req: FastifyRequest) => Requester | null) {
  await app.register(websocket, {
    options: { maxPayload: maxFrame },
    // Stop upgrades, but let the hub finish admitted calls before closing clients.
    preClose: async () => {
      app.websocketServer.close();
      await hub.close();
    },
  });
  app.addHook('onClose', async () => hub.store.close());
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof DeviceError) return reply.code(error.statusCode).send({ error: { reason: error.reason, message: error.message } });
    const status = error instanceof z.ZodError ? 400 : (error as {statusCode?: number}).statusCode ?? 500;
    if (status >= 500) req.log.error({ code: status }, 'device request failed');
    return reply.code(status).send({ error: { reason: status < 500 ? 'invalid_request' : 'internal', message: 'Device request failed' } });
  });
  app.get('/device/v1/connect', { websocket: true }, (peer: WebSocket) => hub.attach(peer));
  app.post('/device/v1/enroll', { bodyLimit: 8192, logLevel: 'silent' }, async req => {
    const body = z.strictObject({ token: z.string().min(1).max(256), public_key: z.string().max(4096), name: z.string().min(1).max(128) }).parse(req.body);
    const device = await hub.store.enroll(body.token, body.public_key, body.name);
    return { device_id: device.device_id, connect_url: origin.replace(/^http/, 'ws') + '/device/v1/connect' };
  });
  app.post('/api/v1/devices/enrollment', async (req, reply) => {
    const body = z.strictObject({ ttl_ms: z.int().optional() }).parse(req.body ?? {});
    reply.header('cache-control', 'no-store');
    return { ...await hub.store.issueEnrollment(requester(req)!.id, body.ttl_ms), enroll_url: origin + '/device/v1/enroll' };
  });
  app.get('/api/v1/devices', async req => ({ devices: await hub.list(requester(req)!.id) }));
  type Target = { Params: { id: string } };
  app.get<Target>('/api/v1/devices/:id', req => hub.status(requester(req)!.id, req.params.id));
  app.delete<Target>('/api/v1/devices/:id', async req => {
    await hub.revoke(requester(req)!.id, req.params.id);
    return { revoked: true, device_id: req.params.id };
  });
  for (const [path, tool] of [['acquire', 'acquire_device'], ['renew', 'renew_device'], ['release', 'release_device'], ['call', 'device_call']]) {
    app.post<Target>(`/api/v1/devices/:id/${path}`, async req => {
      const body = z.record(z.string(), z.unknown()).parse(req.body ?? {});
      if ('device_id' in body) throw new DeviceError('invalid_request', 'Device ID belongs in the request path');
      return await executeDeviceTool(hub, requester(req)!, tool, { ...body, device_id: req.params.id }) ?? null;
    });
  }
}
