import { randomBytes, randomUUID, verify } from 'node:crypto';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { forward, type Peers } from './relay-peers.ts';
import { DeviceError, type DeviceRecord, type DeviceStore } from './device-store.ts';

export const maxFrame = 16 * 1024 * 1024;
const maxHello = 4096;
const inventory = z.object({
  name: z.string().max(128), platform: z.string().max(64), hostname: z.string().max(256),
  backend: z.enum(['x11', 'macos', 'windows']), tools: z.array(z.string().max(128)).max(512),
  shared_assets: z.array(z.enum(['desktop', 'shell', 'files'])).max(3).optional(),
  viewer: z.object({ control: z.boolean() }).optional(),
}).passthrough();
export interface Command {
  action: 'call' | 'viewer' | 'acquire' | 'renew' | 'release';
  caller_id: string;
  name?: string;
  arguments?: Record<string, unknown>;
  lease_id?: string;
  fence?: number;
  ttl_ms?: number;
  sequence?: number;
}
interface Pending { resolve: (value: unknown) => void; reject: (error: DeviceError) => void }
interface Channel {
  socket: WebSocket;
  id: string;
  generation: number;
  pending: Map<string, Pending>;
  tools?: string[];
  draining?: boolean;
}
const unavailable = () => new DeviceError('target_unavailable', 'Device is offline or reconnecting', 503);
export const uncertain = () => new DeviceError('completion_unknown', 'Delivery uncertain. Check the computer before retrying.', 409);

export function deviceView(d: DeviceRecord) {
  return {
    device_id: d.device_id, name: d.name, key_fingerprint: d.key_fingerprint, created_at: d.created_at, last_seen: d.last_seen,
    revoked: d.revoked_at !== null, online: !!d.node_id && d.revoked_at === null,
    connection_id: d.node_id ? String(d.generation) : null,
    status: d.status_json ? inventory.parse(JSON.parse(d.status_json)) : null,
  };
}

// Neb protocol v1. A socket and its pending receipts live together. Only
// registration, inventory and the current connection generation are durable.
export class DeviceHub {
  readonly store: DeviceStore;
  readonly node: string;
  private channels = new Map<string, Channel>();
  private sockets = new Set<WebSocket>();
  private tasks = new Set<Promise<void>>();
  private calls = new Map<Promise<unknown>, () => void>();
  private closing = false;

  readonly peers?: Peers;
  constructor(store: DeviceStore, node = 'local', peers?: Peers) {
    this.store = store;
    this.node = node;
    this.peers = peers;
  }
  async list(owner: string) { return (await this.store.list(owner)).map(deviceView); }
  async status(owner: string, id: string) { return deviceView(await this.store.owned(owner, id)); }
  async revoke(owner: string, id: string) {
    await this.store.revoke(owner, id);
    this.channels.get(id)?.socket.terminate();
  }

  private track(task: Promise<void>) {
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task));
  }

  attach(socket: WebSocket) {
    if (this.closing) return socket.terminate();
    this.sockets.add(socket);
    const nonce = randomBytes(32).toString('base64url');
    let channel: Channel | undefined;
    let last = Date.now();
    let reading = false, invalid = false;
    let chain = Promise.resolve();
    const handshake = setTimeout(() => socket.terminate(), 10_000);
    const heartbeat = setInterval(() => {
      if (Date.now() - last > 35_000) return socket.terminate();
      if (socket.readyState === 1) socket.ping();
      if (channel) this.track(this.store.heartbeat(channel.id, channel.generation)
        .then(ok => { if (!ok) socket.terminate(); }).catch(() => socket.terminate()));
    }, 15_000);
    socket.on('pong', () => { last = Date.now(); });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      this.sockets.delete(socket);
      clearTimeout(handshake);
      clearInterval(heartbeat);
      // A final receipt and the close frame can arrive in the same read.
      this.track(chain.then(async () => {
        if (!channel) return;
        if (this.channels.get(channel.id) === channel) this.channels.delete(channel.id);
        for (const p of channel.pending.values()) p.reject(uncertain());
        await this.store.disconnect(channel.id, channel.generation).catch(() => {}); // TTL covers a failed cleanup.
      }));
    });

    const receive = async (raw: string) => {
      const frame = JSON.parse(raw);
      if (!channel) {
        if (frame.type !== 'hello' || frame.protocol !== 1 || typeof frame.device_id !== 'string' || typeof frame.signature !== 'string')
          throw Error('invalid hello');
        const d = await this.store.get(frame.device_id);
        if (!d || d.revoked_at !== null || !verify(null, Buffer.from(`ozwell-device-v1\n${d.device_id}\n${nonce}`),
          d.public_key, Buffer.from(frame.signature, 'base64url'))) throw Error('invalid proof');
        if (this.closing || socket.readyState !== 1) return socket.terminate();
        const generation = await this.store.connect(d.device_id, this.node, () => {
          if (this.closing || socket.readyState !== 1) throw unavailable();
        });
        const prior = this.channels.get(d.device_id);
        if (this.closing || socket.readyState !== 1 || (prior && prior.generation >= generation)) {
          await this.store.disconnect(d.device_id, generation);
          return socket.terminate();
        }
        clearTimeout(handshake);
        prior?.socket.terminate();
        channel = { id: d.device_id, generation, pending: new Map(), socket };
        this.channels.set(d.device_id, channel);
        socket.send(JSON.stringify({ type: 'ready', device_id: d.device_id, connection_id: String(generation) }));
      } else if (this.channels.get(channel.id) !== channel) {
        throw Error('superseded');
      } else if (frame.type === 'status') {
        if (Buffer.byteLength(raw) > 60_000) throw Error('inventory too large');
        const status = inventory.parse(frame.status);
        if (!await this.store.status(channel.id, channel.generation, status)) throw Error('stale');
        channel.tools = status.tools;
      } else if (frame.type === 'result' && typeof frame.id === 'string') {
        if (frame.draining) channel.draining = true;
        const p = channel.pending.get(frame.id);
        if (!p) return;
        let error = frame.error ? new DeviceError(String(frame.error.reason), String(frame.error.message), 409) : undefined;
        if (this.peers) {
          const current = await this.store.route(channel.id).catch(() => undefined);
          if (current?.generation !== channel.generation || current.node !== this.node) error = uncertain();
        }
        if (!channel.pending.delete(frame.id)) return; // Deadline expired during validation.
        if (error) p.reject(error);
        else p.resolve(frame.result);
      } else throw Error('invalid frame');
    };
    // Process inventory writes in wire order. Bound outstanding work even if
    // several complete messages were present in a single TCP read.
    let queued = 0, bytes = 0;
    socket.on('message', raw => {
      if (!Buffer.isBuffer(raw) || (!channel && raw.length > maxHello)) return socket.terminate();
      const size = raw.length;
      if (++queued > 128 || (bytes += size) > 2 * maxFrame) return socket.terminate();
      if (!reading) { socket.pause(); reading = true; }
      chain = chain.then(() => invalid ? undefined : receive(raw.toString()))
        .catch(() => { invalid = true; socket.terminate(); }).finally(() => {
          bytes -= size;
          if (!--queued && socket.readyState === 1) { socket.resume(); reading = false; }
        });
      this.track(chain);
    });
    socket.send(JSON.stringify({ type: 'challenge', nonce }));
  }

  async request(owner: string, id: string, command: Command, timeout = 660_000, expectedGeneration?: number,
    upstream?: AbortSignal): Promise<unknown> {
    if (this.closing || upstream?.aborted) throw unavailable();
    const deadline = performance.now() + timeout;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const timer = setTimeout(cancel, timeout);
    const signal = upstream ? AbortSignal.any([controller.signal, upstream]) : controller.signal;
    const response = this.dispatch(owner, id, command, expectedGeneration, deadline, signal, controller.signal);
    this.calls.set(response, cancel);
    try { return await response; }
    finally { clearTimeout(timer); this.calls.delete(response); }
  }

  private async dispatch(owner: string, id: string, command: Command, expectedGeneration: number | undefined,
    deadline: number, signal: AbortSignal, receiptSignal: AbortSignal): Promise<unknown> {
    // Losing the race before dispatch is definitive. Later cancellation may lose a receipt.
    const cancelled = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(unavailable()), { once: true }));
    const device = await Promise.race([this.store.owned(owner, id), cancelled]);
    const remaining = Math.ceil(deadline - performance.now());
    if (this.closing || signal.aborted || remaining <= 0) throw unavailable();
    if (expectedGeneration !== undefined && (device.generation !== expectedGeneration || device.node_id !== this.node))
      throw unavailable();
    if (device.revoked_at === null && device.node_id && device.node_id !== this.node && this.peers)
      return forward(this.peers, device.node_id, owner, id, device.generation, command, remaining, signal);
    const ch = this.channels.get(id);
    if (!ch?.tools || ch.socket.readyState !== 1 || ch.draining || device.node_id !== this.node ||
        device.generation !== ch.generation || device.revoked_at !== null) throw unavailable();
    if (command.name && !ch.tools.includes(command.name)) throw new DeviceError('feature_unsupported', 'Tool not advertised', 422);
    const requestId = randomUUID();
    const frame = JSON.stringify({ ...command, type: 'request', id: requestId });
    if (ch.pending.size >= 64 || ch.socket.bufferedAmount + Buffer.byteLength(frame) > maxFrame)
      throw new DeviceError('rate_limited', 'Device queue full', 429);
    if (performance.now() >= deadline) throw unavailable();
    return new Promise((resolve, reject) => {
      const expire = () => { if (ch.pending.delete(requestId)) reject(uncertain()); };
      ch.pending.set(requestId, { resolve, reject });
      // After sending, wait for the receipt before releasing the desktop even if the browser left.
      receiptSignal.addEventListener('abort', expire, { once: true });
      ch.socket.send(frame, err => { if (err) expire(); });
    });
  }

  // Leave ten seconds of the deployment's 11-minute grace period for teardown.
  async close(graceMs = 650_000) {
    this.closing = true;
    let timer!: NodeJS.Timeout;
    const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, graceMs); });
    await Promise.race([Promise.allSettled(this.calls.keys()), deadline]);
    for (const cancel of this.calls.values()) cancel();
    await Promise.all([...this.sockets].map(socket => new Promise<void>(resolve => {
      socket.once('close', () => resolve());
      socket.terminate();
    })));
    await Promise.race([Promise.all(this.tasks), deadline]);
    clearTimeout(timer);
  }
}
