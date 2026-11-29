import { randomBytes, randomUUID, verify } from 'node:crypto';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { DEVICE_PROTOCOL, HEARTBEAT_MS, deviceHelloPayload } from '../../src/device/protocol.ts';
import type { ComputerDeviceStatus, DeviceRequest, DeviceResult } from '../../src/device/protocol.ts';
import { DeviceError, DeviceStore, type DeviceRecord } from './device-store.ts';

const statusSchema = z.object({
  name: z.string().max(128), platform: z.string().max(64), hostname: z.string().max(256),
  backend: z.enum(['x11', 'macos', 'windows']),
  user: z.object({ id: z.string().max(256), name: z.string().max(128) }),
  session: z.object({
    state: z.enum(['available', 'locked', 'inactive', 'unavailable', 'unknown']),
    session_id: z.string().max(256), session_generation: z.string().max(256), reason: z.string().max(1024).optional(),
    user: z.object({ id: z.string().max(256), name: z.string().max(128) }).optional(),
  }),
  shell_available: z.boolean(), tools: z.array(z.string().min(1).max(128)).max(512),
  shared_assets: z.array(z.enum(['desktop', 'shell', 'files'])).max(3).optional(),
  desktop_available: z.boolean().optional(), files_available: z.boolean().optional(),
  lease: z.object({ id: z.string().max(256), owner: z.string().max(1024), fence: z.number().int().nonnegative(), expires_at: z.number().finite() }).nullable(),
  coordination: z.object({ completion_unknown: z.boolean() }).optional(),
  features: z.record(z.string(), z.object({ available: z.boolean(), limitation: z.string().optional() })).optional(),
});

interface Pending { resolve: (result: unknown) => void; reject: (error: DeviceError) => void; timer: NodeJS.Timeout }
interface Channel {
  socket: WebSocket;
  generation: number;
  connectionId: string;
  pending: Map<string, Pending>;
  status?: ComputerDeviceStatus;
}
type RequestBody = DeviceRequest extends infer T ? T extends DeviceRequest ? Omit<T, 'type' | 'id'> : never : never;

/** Single-replica pilot router. A disconnected mutation is never automatically resent. */
export class DeviceHub {
  private readonly channels = new Map<string, Channel>();
  private readonly sockets = new Set<WebSocket>();
  readonly store: DeviceStore;
  private readonly requestTimeoutMs: number;

  constructor(store: DeviceStore, requestTimeoutMs = 11 * 60_000) { this.store = store; this.requestTimeoutMs = requestTimeoutMs; }

  view(device: DeviceRecord) {
    const channel = this.channels.get(device.device_id);
    return {
      device_id: device.device_id, name: device.name, key_fingerprint: device.key_fingerprint,
      created_at: device.created_at, last_seen: device.last_seen,
      revoked: device.revoked_at !== null, online: !!channel && device.revoked_at === null,
      connection_id: channel?.connectionId ?? null,
      // Persisted inventory is explicitly stale while offline; only a live worker can authorize an operation.
      status: channel?.status ?? (device.status_json ? JSON.parse(device.status_json) : null),
    };
  }

  list(owner: string) { return this.store.list(owner).map(device => this.view(device)); }
  status(owner: string, id: string) { return this.view(this.store.owned(owner, id)); }

  attach(socket: WebSocket) {
    this.sockets.add(socket);
    const nonce = randomBytes(32).toString('base64url');
    let deviceId: string | undefined;
    let channel: Channel | undefined;
    let alive = true;
    const handshake = setTimeout(() => socket.close(1008, 'authentication timed out'), 10_000);
    const heartbeat = setInterval(() => {
      if (!alive) { socket.terminate(); return; }
      alive = false;
      if (socket.readyState === 1) socket.ping();
    }, HEARTBEAT_MS);
    handshake.unref(); heartbeat.unref();
    socket.on('pong', () => { alive = true; });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(handshake); clearInterval(heartbeat); this.sockets.delete(socket);
      if (!channel || !deviceId) return;
      if (this.channels.get(deviceId) === channel) this.channels.delete(deviceId);
      this.failPending(channel, 'connection ended; dispatched operations may have completed; reconcile before retrying');
    });
    socket.on('message', raw => {
      try {
        const frame = JSON.parse(raw.toString());
        if (!channel) {
          if (frame.type !== 'hello' || frame.protocol !== DEVICE_PROTOCOL || typeof frame.device_id !== 'string' || typeof frame.signature !== 'string')
            throw new Error('invalid hello');
          const device = this.store.get(frame.device_id);
          const signature = Buffer.from(frame.signature, 'base64');
          if (!device || device.revoked_at !== null || signature.length !== 64 || !verify(null, Buffer.from(deviceHelloPayload(device.device_id, nonce)), device.public_key, signature))
            throw new Error('invalid proof');
          clearTimeout(handshake);
          const generation = this.store.connect(device.device_id);
          const previous = this.channels.get(device.device_id);
          if (previous) {
            this.failPending(previous, 'connector replaced its connection; reconcile dispatched operations before retrying');
            previous.socket.close(1008, 'connection replaced');
          }
          deviceId = device.device_id;
          channel = { socket, generation, connectionId: randomUUID(), pending: new Map() };
          this.channels.set(deviceId, channel);
          socket.send(JSON.stringify({ type: 'ready', device_id: deviceId, connection_id: channel.connectionId }));
          return;
        }
        if (this.channels.get(deviceId!) !== channel) throw new Error('stale connection');
        if (frame.type === 'status') {
          channel.status = statusSchema.parse(frame.status);
          this.store.status(deviceId!, channel.generation, channel.status);
          return;
        }
        if (frame.type === 'result' && typeof frame.id === 'string') {
          const result = frame as DeviceResult;
          const pending = channel.pending.get(result.id);
          if (!pending) return; // late/duplicate receipts cannot complete a newer request
          if (result.error && (typeof result.error.reason !== 'string' || typeof result.error.message !== 'string')) throw new Error('invalid error');
          channel.pending.delete(result.id); clearTimeout(pending.timer);
          if (result.error) pending.reject(new DeviceError(result.error.reason, result.error.message,
            ({ permission_denied: 403, invalid_request: 400, feature_unsupported: 422, target_unavailable: 503, limit_exceeded: 429 } as Record<string, number>)[result.error.reason] ?? 409));
          else pending.resolve(result.result);
          return;
        }
        throw new Error('invalid frame');
      } catch {
        socket.close(1008, 'invalid device protocol or authentication');
      }
    });
    socket.send(JSON.stringify({ type: 'challenge', nonce }));
  }

  private failPending(channel: Channel, message: string) {
    for (const pending of channel.pending.values()) {
      clearTimeout(pending.timer); pending.reject(new DeviceError('completion_unknown', message, 409));
    }
    channel.pending.clear();
  }

  async request(owner: string, id: string, body: RequestBody): Promise<unknown> {
    const device = this.store.owned(owner, id);
    if (device.revoked_at !== null) throw new DeviceError('permission_denied', 'device registration is revoked', 403);
    const channel = this.channels.get(id);
    if (!channel || channel.socket.readyState !== 1) throw new DeviceError('target_unavailable', 'device is offline', 503);
    if (!channel.status) throw new DeviceError('target_unavailable', 'waiting for device inventory', 503);
    if (body.action === 'call' && !channel.status.tools.includes(body.name)) throw new DeviceError('feature_unsupported', 'tool is not advertised by this device', 422);
    if (channel.pending.size >= 64) throw new DeviceError('rate_limited', 'device request queue is full', 429);
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        channel.pending.delete(requestId);
        reject(new DeviceError('completion_unknown', 'device response timed out; reconcile the operation before retrying', 409));
      }, this.requestTimeoutMs);
      timer.unref();
      channel.pending.set(requestId, { resolve, reject, timer });
      channel.socket.send(JSON.stringify({ ...body, type: 'request', id: requestId }), error => {
        if (!error) return;
        const pending = channel.pending.get(requestId);
        if (pending) { channel.pending.delete(requestId); clearTimeout(timer); pending.reject(new DeviceError('completion_unknown', 'device send failed; delivery is uncertain', 409)); }
      });
    });
  }

  revoke(owner: string, id: string) {
    this.store.revoke(owner, id);
    const channel = this.channels.get(id);
    if (channel) {
      this.channels.delete(id);
      this.failPending(channel, 'device revoked; already dispatched work may still complete');
      channel.socket.close(1008, 'device registration revoked');
    }
  }

  close() {
    for (const channel of this.channels.values()) this.failPending(channel, 'orchestrator stopped; reconcile dispatched operations before retrying');
    this.channels.clear();
    for (const socket of this.sockets) socket.terminate();
  }
}
