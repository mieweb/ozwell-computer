import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { DeviceBroker } from '@mieweb/neb/device/broker';
import { ApiError } from './errors.js';

export type DesktopAccess = Pick<DeviceBroker, 'beginLocalControl'>;

/** Convert the shared broker's refusal to the appliance's normal error response. */
function enter(access: DesktopAccess): () => void {
  try { return access.beginLocalControl(); }
  catch (err) {
    if ((err as { reason?: string }).reason === 'permission_denied') {
      throw new ApiError('permission_denied', 'Desktop reserved or awaiting reconciliation');
    }
    throw err;
  }
}

/** Hold through completion of the handler, even if the HTTP client disconnects. */
export async function localControl<T>(access: DesktopAccess | undefined, run: () => Promise<T>): Promise<T> {
  const release = access && enter(access);
  try { return await run(); } finally { release?.(); }
}

/** The admission covers every frame, including VNC streams opened before an agent's acquire. */
export function localSocket(access: DesktopAccess | undefined, socket: WebSocket, drained: () => Promise<unknown> | undefined): boolean {
  if (!access) return true;
  try {
    const release = enter(access);
    socket.once('close', () => { void Promise.resolve().then(drained).then(release, release); });
  }
  catch { socket.close(1008, 'Desktop reserved or awaiting reconciliation'); return false; }
  return true;
}

const diagnosticReads = new Set(['/api/v1/capabilities', '/api/v1/metrics', '/api/v1/logs/entries',
  '/api/v1/traces', '/api/v1/update', '/api/v1/session', '/api/v1/presence', '/api/v1/events']);

/** Default new API operations to controlled. MCP and long-lived sockets take admission at execution. */
export function registerDesktopAccess(app: FastifyInstance, access: DesktopAccess) {
  app.addHook('onRoute', (route) => {
    if (route.websocket || route.wsHandler || (!route.url.startsWith('/api/v1/') && !route.url.startsWith('/files/'))) return;
    if ((route.method === 'GET' || route.method === 'HEAD') && diagnosticReads.has(route.url)) return;
    const handler = route.handler;
    route.handler = async function (req, reply) {
      return localControl(access, async () => handler.call(this, req, reply));
    };
  });
}
