import type { FastifyReply, FastifyRequest } from 'fastify';
import { sessionId } from './device-browser.ts';
import { type DeviceHub, uncertain } from './device-hub.ts';
import { DeviceError } from './device-store.ts';
import { NOT_SENT } from './instance-client.ts';

// Keep the viewer sequence, input queue and screen geometry on the socket
// owner. Only this session cookie crosses the private hop. Never retry input.
export async function routeViewer(req: FastifyRequest, reply: FastifyReply, hub: DeviceHub,
  node: string, generation: string, origin: string, device: string, action: string, upstream?: AbortSignal) {
  const pinned = req.headers['x-ozwell-generation'];
  if (pinned !== undefined) {
    if (node !== hub.node || pinned !== generation) throw new DeviceError('target_unavailable', 'The desktop reconnected.', 409);
    return false;
  }
  const peers = hub.peers, peer = peers?.origins.get(node);
  if (!peer || !peers) throw new DeviceError('target_unavailable', 'Desktop peer unavailable.', 503);
  try {
    const deadline = AbortSignal.timeout(28_000);
    const response = await fetch(peer + '/devices/' + device + '/desktop/' + action, {
      method: 'POST', body: JSON.stringify(req.body), redirect: 'error',
      signal: upstream ? AbortSignal.any([deadline, upstream]) : deadline,
      headers: { origin, 'content-type': 'application/json', cookie: 'oz_session=' + sessionId(req),
        authorization: 'Bearer ' + peers.token, 'x-ozwell-generation': generation },
    });
    const frame = response.headers.get('x-screenshot-id');
    if (frame) reply.header('x-screenshot-id', frame);
    const type = response.headers.get('content-type')?.split(';')[0];
    if (type !== 'image/jpeg' && type !== 'application/json') throw uncertain();
    reply.code(response.status).type(type).send(Buffer.from(await response.arrayBuffer()));
    return true;
  } catch (error) {
    const cause = error instanceof TypeError ? error.cause as NodeJS.ErrnoException : undefined;
    if (NOT_SENT.has(cause?.code ?? '')) throw new DeviceError('target_unavailable', 'Desktop peer unavailable.', 503);
    throw uncertain();
  }
}
