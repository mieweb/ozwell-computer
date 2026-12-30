import http from 'node:http';
import https from 'node:https';
import { json } from 'node:stream/consumers';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Command, type DeviceHub, uncertain, maxFrame } from './device-hub.ts';
import { DeviceError } from './device-store.ts';
import { publicOrigin } from './device-routes.ts';

export const peerPath = '/internal/neb/dispatch';
export interface Peers {
  token: string;
  origins: Map<string, string>;
}

export function cluster(env: NodeJS.ProcessEnv): { node: string; peers?: Peers } {
  const node = env.ORCHESTRATOR_NODE_ID, token = env.ORCHESTRATOR_PEER_TOKEN;
  const raw = env.ORCHESTRATOR_PEERS;
  if (!raw && !node && !token && (!env.DEPLOYMENT_MODE || env.DEPLOYMENT_MODE === 'local')) return { node: 'local' };
  if (env.DEPLOYMENT_MODE && env.DEPLOYMENT_MODE !== 'cluster') throw Error('Invalid DEPLOYMENT_MODE for cluster');
  if (!/^(postgres(ql)?|mysql|mariadb):\/\//.test(env.DATABASE_URL ?? ''))
    throw Error('Multiple device routers require a shared PostgreSQL or ChimeraDB DATABASE_URL');
  if (!node || !raw || !token || token.length < 32 || token === env.ORCHESTRATOR_TOKEN || !env.ORCHESTRATOR_PUBLIC_URL)
    throw Error('Configure a node ID, peer origins, independent peer token (32+ characters) and public origin');
  const entries = z.record(z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/), z.string()).parse(JSON.parse(raw));
  const origins = new Map(Object.entries(entries).map(([id, url]) => [id, publicOrigin(url)]));
  if (!origins.has(node) || origins.size !== new Set(origins.values()).size)
    throw Error('Each node, including this one, needs a distinct peer origin');
  return { node, peers: { origins, token } };
}

const packet = z.strictObject({
  owner: z.string().min(1).max(256), id: z.string().min(1).max(128),
  generation: z.int().positive(), timeout: z.int().positive().max(660_000),
  command: z.object({ action: z.enum(['call', 'acquire', 'renew', 'release', 'viewer']), caller_id: z.string().min(1) }).passthrough(),
});

// Only a configured peer can use this endpoint. A forwarded operation must
// either land on this exact socket generation or fail. There is no second hop.
export function peerRoutes(app: FastifyInstance, hub: DeviceHub) {
  app.post(peerPath, { logLevel: 'silent', bodyLimit: maxFrame }, async (req, reply) => {
    const p = packet.parse(req.body);
    // Older peers only send a relative timeout. Never extend it for network delay or clock skew.
    const deadline = req.headers['x-request-deadline-ms'];
    const timeout = deadline === undefined ? p.timeout : Math.min(p.timeout, Number(deadline) - Date.now());
    if (!Number.isInteger(timeout) || timeout <= 0 || reply.raw.destroyed)
      throw new DeviceError('target_unavailable', 'Peer request expired before dispatch', 503);
    const peer = new AbortController();
    reply.raw.once('close', () => peer.abort());
    return { result: await hub.request(p.owner, p.id, p.command, timeout, p.generation, peer.signal) ?? null };
  });
}

export async function forward(peers: Peers, node: string, owner: string, id: string, generation: number, command: Command,
  timeout: number, signal = AbortSignal.timeout(timeout)) {
  const origin = peers.origins.get(node);
  if (!origin) throw new DeviceError('target_unavailable', 'Device is on an unknown peer', 503);
  const deadline = Date.now() + timeout;
  const body = JSON.stringify({ owner, id, generation, command, timeout });
  if (Buffer.byteLength(body) > maxFrame) throw new DeviceError('limit_exceeded', 'Device command too large', 413);
  try {
    // A peer can wait eleven minutes for a result. fetch limits the header wait to five.
    const transport = origin.startsWith('https:') ? https : http;
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = transport.request(origin + peerPath, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + peers.token,
          'x-request-deadline-ms': deadline },
        timeout, signal,
      }, resolve);
      let connected = false;
      request.once('socket', socket => {
        if (request.reusedSocket || !socket.connecting) connected = true;
        else socket.once(transport === https ? 'secureConnect' : 'connect', () => { connected = true; });
      });
      request.on('error', error => reject(connected ? error :
        new DeviceError('target_unavailable', 'Could not connect to the device peer', 503))).end(body);
    });
    const status = response.statusCode ?? 500;
    const data = await json(response) as { result?: unknown; error?: { reason: string; message: string } };
    if (status === 200 && Object.hasOwn(data, 'result')) return data.result;
    if (data.error?.reason && ((status >= 400 && status < 500) || (status === 503 && data.error.reason === 'target_unavailable')))
      throw new DeviceError(data.error.reason, data.error.message, status);
  } catch (error) {
    if (error instanceof DeviceError) throw error;
  }
  // Lost response after dispatch, including a peer crash. No speculative retry.
  throw uncertain();
}
