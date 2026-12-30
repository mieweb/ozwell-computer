import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { viewerHtml, viewerKeys } from './viewer.ts';
import { deviceView, type DeviceHub } from './device-hub.ts';
import { routeViewer } from './viewer-peer.ts';
import { DeviceError } from './device-store.ts';

const page = '/devices/:id/desktop';
const actionRoute = page + '/:action';
const assets = ['native.js', 'native.css', 'keyboard.js', 'viewport.js'].map(file => '/desktop-assets/' + file);
export const isDesktopRoute = (route?: string) => route === page || route === actionRoute || assets.includes(route ?? '');

const ttl = 20_000;
const timeout = 8_000;
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const handle = z.object({ viewer: z.uuid() }).strict();
const coords = { x: z.int().min(0).max(1599), y: z.int().min(0).max(1599), space: z.literal('screenshot'), screenshot_id: id };
const delta = z.int().min(-20).max(20);
const key = z.string().refine(k => /^[ -~]$/.test(k) || viewerKeys.includes(k), 'Unsupported desktop key');
const modifiers = new Set(['ctrl', 'alt', 'shift', 'super']);
const pointer = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('click'), ...coords, button: z.enum(['left', 'right', 'middle']), count: z.int().min(1).max(2).optional() }),
  z.strictObject({ action: z.literal('move'), ...coords }),
  z.strictObject({ action: z.literal('scroll'), ...coords, dx: delta, dy: delta }),
]);
const keyboard = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('type'), text: z.string().min(1).max(512) }),
  z.strictObject({ action: z.literal('press'), key }),
  z.strictObject({ action: z.literal('hotkey'), keys: z.array(z.string()).min(2).max(5).refine(keys => {
    const prefix = keys.slice(0, -1);
    return prefix.every(k => modifiers.has(k)) && new Set(prefix).size === prefix.length && key.safeParse(keys.at(-1)).success;
  }, 'Unsupported desktop shortcut') }),
]);
const inputBody = handle.extend({ sequence: z.int().positive() });
const input = z.discriminatedUnion('kind', [
  inputBody.extend({ kind: z.literal('pointer'), event: pointer }),
  inputBody.extend({ kind: z.literal('keyboard'), event: keyboard }),
]);
const leaseResult = z.object({ id, fence: z.int().nonnegative() });
const frameResult = z.object({ content: z.tuple([
  z.object({ type: z.literal('image'), mimeType: z.literal('image/jpeg'), data: z.string().min(1).max(12_000_000) }),
  z.object({ type: z.literal('text'), text: z.string().max(2048) }),
]) });
const frameMeta = z.object({ screenshot_id: id, width: z.int().positive().max(1600), height: z.int().positive().max(1600) });

interface Viewer {
  owner: string;
  handle: string;
  connection: string;
  lease: { caller_id: string; lease_id: string; fence: number };
  control: boolean;
  renewed: number;
  sequence: number;
  input: number;
  frames: Array<z.infer<typeof frameMeta>>;
  pending?: Promise<unknown>;
  closing?: Promise<boolean>;
}

type Session = (req: FastifyRequest) => Promise<{ user: string } | null>;

// The browser never receives an operator token, a device credential or a lease.
// Only the owning session and the tab's random handle can use a live reservation.
export function desktopRoutes(app: FastifyInstance, hub: DeviceHub, origin: string, session: Session) {
  const opening = new Set<string>();
  const active = new Map<string, Viewer>();
  const headers = {
    'cache-control': 'private, no-store', 'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff', vary: 'Cookie',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  for (const path of assets) {
    const body = readFileSync(new URL('./static/' + path.split('/').at(-1), import.meta.url));
    app.get(path, async (_req, reply) => reply.headers(headers).type(path.endsWith('.js') ? 'text/javascript' : 'text/css').send(body));
  }
  async function authorized(req: FastifyRequest, device: string) {
    const identity = await session(req);
    if (!identity) throw new DeviceError('unauthenticated', 'Sign in to Orchestrator to view this desktop.', 401);
    id.parse(device);
    const record = await hub.store.owned(identity.user, device);
    const info = deviceView(record);
    if (!info.online || !info.connection_id) throw new DeviceError('target_unavailable', 'This device is offline.', 503);
    if (!info.status?.viewer || !info.status.shared_assets?.includes('desktop'))
      throw new DeviceError('permission_denied', 'This device is not sharing a compatible desktop.', 403);
    return { owner: identity.user, name: info.name, backend: info.status.backend, control: info.status.viewer.control,
      connection: info.connection_id, node: record.node_id! };
  }

  function close(device: string, v: Viewer) {
    return v.closing ??= release(device, v);
  }
  async function release(device: string, v: Viewer) {
    // Neb rejects release while desktop work is in flight. Wait for its
    // receipt, even on failure, and keep the reservation until Neb replies.
    await v.pending?.catch(() => {});
    try {
      if (active.get(device) === v)
        await hub.request(v.owner, device, { action: 'release', ...v.lease }, timeout, Number(v.connection));
      return true;
    } catch {
      // A disconnect fences the lease. Otherwise Neb expires it on its own clock.
      return false;
    } finally {
      if (active.get(device) === v) active.delete(device);
    }
  }
  // A renewal receipt can arrive after the old lease's deadline.
  const expired = (v: Viewer) => !v.pending && Date.now() - v.renewed >= ttl;
  const reap = setInterval(() => {
    for (const [device, v] of active) if (expired(v)) void close(device, v);
  }, 5_000);
  reap.unref();
  app.addHook('onClose', async () => { clearInterval(reap); active.clear(); });

  app.get<{ Params: { id: string } }>(page, async (req, reply) => {
    reply.headers(headers);
    await authorized(req, req.params.id);
    return reply.type('text/html; charset=utf-8').send(viewerHtml());
  });

  app.post<{ Params: { id: string; action: string } }>(actionRoute, { bodyLimit: 4096, logLevel: 'silent' }, async (req, reply) => {
    reply.headers(headers);
    if (req.headers.origin !== origin) throw new DeviceError('forbidden', 'Use this Orchestrator to access the desktop.', 403);
    const { id: device, action } = req.params;
    const { owner, name: deviceName, backend, control, connection, node } = await authorized(req, device);
    if (!['open', 'frame', 'input', 'release'].includes(action)) throw new DeviceError('invalid_request', 'Unknown desktop operation.');
    const delivery = action === 'input' ? new AbortController() : undefined;
    if (delivery) {
      if (reply.raw.destroyed) delivery.abort();
      else reply.raw.once('close', () => delivery.abort());
    }
    if (node !== hub.node || req.headers['x-ozwell-generation'] !== undefined) {
      const sent = await routeViewer(req, reply, hub, node, connection, origin, device, action, delivery?.signal);
      if (sent) return reply;
    }
    if (action === 'open') {
      z.strictObject({}).parse(req.body);
      const existing = active.get(device);
      if (opening.has(device) || (existing && existing.connection === connection && (existing.closing || !expired(existing))))
        throw new DeviceError('busy', 'This desktop is already open. Pause the other viewer before reconnecting.', 409);
      const caller_id = 'browser:' + encodeURIComponent(owner);
      const renewed = Date.now();
      opening.add(device);
      let lease;
      try {
        lease = leaseResult.parse(await hub.request(owner, device, { action: 'acquire', caller_id, ttl_ms: ttl }, timeout, Number(connection)));
      } finally { opening.delete(device); }
      const v: Viewer = {
        owner, connection, renewed, handle: randomUUID(), control,
        lease: { caller_id, lease_id: lease.id, fence: lease.fence },
        sequence: 0, input: 0, frames: [],
      };
      active.set(device, v);
      if (reply.raw.destroyed) await close(device, v);
      return { viewer: v.handle, control: v.control, name: deviceName, backend };
    }
    const command = action === 'input' ? input.parse(req.body) : undefined;
    const body = command ?? handle.parse(req.body);
    const v = active.get(device);
    if (!v || v.owner !== owner || v.handle !== body.viewer || v.connection !== connection || expired(v) ||
        (v.closing && action !== 'release'))
      throw new DeviceError('permission_denied', 'This viewing session ended. Reconnect to continue.', 403);
    if (action === 'release') {
      if (!await close(device, v)) throw new DeviceError('completion_unknown', 'Could not confirm desktop release.', 409);
      return { closed: true };
    }
    if (v.pending) throw new DeviceError('busy', 'Wait for the previous desktop operation.', 409);
    let name = 'screenshot';
    let args: Record<string, unknown> = { format: 'jpeg', max_dimension: 1600 };
    if (command) {
      if (!v.control || !control) throw new DeviceError('permission_denied', 'This desktop is view only.', 403);
      if (command.sequence !== v.input + 1) throw new DeviceError('conflict', 'Out-of-order desktop input.', 409);
      const e = command.event;
      if (!v.frames.length) throw new DeviceError('conflict', 'Wait for a desktop frame.', 409);
      if ('screenshot_id' in e && !v.frames.some(f => f.screenshot_id === e.screenshot_id && e.x < f.width && e.y < f.height))
        throw new DeviceError('stale_geometry', 'The desktop image changed. Reconnect to continue.', 409);
      const { action: verb, ...payload } = e;
      name = verb === 'type' ? 'type_text' : verb === 'press' ? 'press_key' : verb;
      args = payload;
      v.input++;
    }
    try {
      if (Date.now() - v.renewed >= ttl / 2) {
        const start = Date.now();
        v.pending = hub.request(owner, device, { action: 'renew', ...v.lease, ttl_ms: ttl, sequence: ++v.sequence }, timeout, Number(connection));
        await v.pending;
        v.renewed = start;
      }
      if (v.closing || reply.raw.destroyed)
        throw new DeviceError('target_unavailable', 'The desktop connection ended.', 409);
      v.pending = hub.request(owner, device, {
        action: 'viewer', ...v.lease, sequence: ++v.sequence, name, arguments: args,
      }, timeout, Number(connection), delivery?.signal);
      const result = await v.pending;
      if (!result || (result as { isError?: boolean }).isError || v.closing || reply.raw.destroyed)
        throw new DeviceError('target_unavailable', 'Desktop operation failed. Check the device before retrying.', 409);
      if (action === 'input') return { ok: true };
      const frame = frameResult.safeParse(result);
      if (!frame.success) throw new DeviceError('invalid_frame', 'Invalid desktop frame.', 502);
      const [image, metadata] = frame.data.content;
      let meta;
      try { meta = frameMeta.parse(JSON.parse(metadata.text)); }
      catch { throw new DeviceError('invalid_frame', 'Invalid desktop geometry.', 502); }
      v.frames = [meta, ...v.frames.slice(0, 2)];
      return reply.header('x-screenshot-id', meta.screenshot_id).type('image/jpeg').send(Buffer.from(image.data, 'base64'));
    } catch (error) {
      await close(device, v);
      throw error;
    } finally {
      v.pending = undefined;
    }
  });
}
