import { createPrivateKey, createPublicKey, generateKeyPairSync, hash, sign } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../server.js';
import { buildMcp } from '../mcp/server.js';
import { toApiError } from '../errors.js';
import { DeviceBroker } from './broker.js';
import { daemonUser, DESKTOP_TOOLS, FILE_TOOLS, requireDesktop, sessionInfo, SHELL_TOOLS } from './session-info.js';
import { allowsTool, hasAsset } from '../neb/assets.js';
import { DEVICE_PROTOCOL, HEARTBEAT_MS, MAX_FRAME_BYTES, deviceHelloPayload, type ComputerDeviceStatus, type OrchestratorFrame } from './protocol.js';

interface Identity { origin: string; private_key: string; public_key: string; device_id?: string; connect_url?: string; pairing_key_digest?: string }
interface Options {
  url: string;
  stateFile: string;
  enrollmentTokenFile?: string;
  promptEnrollmentKey?: (origin: string) => Promise<string>;
  name?: string;
  app: FastifyInstance;
  ctx: AppContext;
}

/** One outbound connector per daemon/user identity. No local API token leaves the host. */
export class DeviceConnector {
  private identity!: Identity;
  private socket?: WebSocket;
  private stopped = false;
  private ready = false;
  private retry?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private lockOwned = false;
  private brokerStarted = false;
  private stopping?: Promise<void>;
  private retryAttempt = 0;
  private clients = new Map<string, Promise<{ client: Client; close: () => Promise<void> }>>();
  private broker: DeviceBroker;

  constructor(private options: Options) {
    this.broker = new DeviceBroker(
      `${options.stateFile}.lease.json`, () => requireDesktop(options.ctx),
      () => hasAsset(options.ctx.config, 'shell') && options.ctx.config.exec,
      () => hasAsset(options.ctx.config, 'files') && options.ctx.config.exec,
      name => allowsTool(options.ctx.config, name),
    );
  }

  async start(pairingKey?: string) {
    const base = new URL(this.options.url);
    if (base.username || base.password || base.search || base.hash || base.pathname !== '/') throw new Error('Orchestrator URL must be an origin without credentials, path or query');
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))
      throw new Error('Device connections require HTTPS, except for loopback local testing');
    await mkdir(dirname(this.options.stateFile), { recursive: true, mode: 0o700 });
    const lock = `${this.options.stateFile}.lock`;
    try {
      const handle = await open(lock, 'wx', 0o600);
      await handle.writeFile(String(process.pid)); await handle.close(); this.lockOwned = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Reclaiming by PID/unlink races another process acquiring the same path.
      // Operator recovery after a crash is explicit until an OS-backed lock is used.
      throw new Error(`Connector identity is locked (${lock}). Stop its daemon before removing a stale lock; use a separate state file for another session.`);
    }
    try {
      try { this.identity = JSON.parse(await readFile(this.options.stateFile, 'utf8')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const pair = generateKeyPairSync('ed25519');
        this.identity = { origin: base.origin, public_key: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), private_key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
        await this.save();
      }
      if (this.identity.origin !== base.origin) throw new Error('Connector identity belongs to a different orchestrator; use a new state file to enroll elsewhere');
      const privateKey = createPrivateKey(this.identity.private_key);
      if (privateKey.asymmetricKeyType !== 'ed25519' || createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString() !== this.identity.public_key)
        throw new Error('Connector identity has an invalid or mismatched Ed25519 key');
      const linkDigest = pairingKey && hash('sha256', pairingKey);
      if (this.identity.device_id && linkDigest && this.identity.pairing_key_digest !== linkDigest)
        throw new Error(`This Neb identity is already paired. Reconnect with npx ozwell neb --orchestrator ${base.origin} or choose a separate --connector-state-file for another identity.`);
      if (!this.identity.device_id) {
        const token = pairingKey ?? (this.options.enrollmentTokenFile
          ? (await readFile(this.options.enrollmentTokenFile, 'utf8')).trim()
          : await this.options.promptEnrollmentKey?.(base.origin));
        if (!token) throw new Error('First connection requires a one-time key. Supply a non-empty --enrollment-token-file for unattended pairing.');
        const response = await fetch(new URL('/device/v1/enroll', base), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, public_key: this.identity.public_key, name: this.options.name ?? hostname() }),
          signal: AbortSignal.timeout(15_000), redirect: 'error',
        });
        if (response.status === 401) throw new Error('The enrollment key is invalid, expired, or already used. Get a new key from your Orchestrator and run Neb again.');
        if (!response.ok) throw new Error(`Device enrollment failed (HTTP ${response.status})`);
        const enrollment = await response.json() as { device_id: string; connect_url: string };
        if (typeof enrollment.device_id !== 'string' || !enrollment.device_id) throw new Error('Enrollment did not return a device identity');
        const channel = new URL(enrollment.connect_url, base);
        if (!['ws:', 'wss:'].includes(channel.protocol) || channel.host !== base.host || (base.protocol === 'https:' && channel.protocol !== 'wss:') || channel.username || channel.password)
          throw new Error('Enrollment returned an untrusted connector endpoint');
        this.identity.device_id = enrollment.device_id;
        this.identity.connect_url = channel.href;
        this.identity.pairing_key_digest = hash('sha256', token);
        await this.save();
      }
      await this.broker.start();
      this.brokerStarted = true;
      this.connect();
    } catch (error) { await this.stop(); throw error; }
  }

  private async save() {
    await writeFile(`${this.options.stateFile}.tmp`, JSON.stringify(this.identity), { mode: 0o600 });
    await rename(`${this.options.stateFile}.tmp`, this.options.stateFile);
  }

  private connect() {
    if (this.stopped) return;
    const endpoint = new URL(this.identity.connect_url || '/device/v1/connect', this.identity.origin);
    if (endpoint.protocol === 'http:') endpoint.protocol = 'ws:';
    if (endpoint.protocol === 'https:') endpoint.protocol = 'wss:';
    endpoint.searchParams.set('device_id', this.identity.device_id!);
    const socket = this.socket = new WebSocket(endpoint, { maxPayload: MAX_FRAME_BYTES, handshakeTimeout: 10_000 });
    let lastMessage = Date.now();
    socket.on('pong', () => { lastMessage = Date.now(); });
    socket.on('error', () => { /* close schedules a bounded retry without credential-bearing logs. */ });
    socket.on('message', (raw) => {
      lastMessage = Date.now();
      void (async () => {
        if (this.socket !== socket || this.stopped) return;
        this.options.ctx.emergency?.assertSafe();
        const frame = JSON.parse(raw.toString()) as OrchestratorFrame;
        if (frame.type === 'challenge') {
          if (typeof frame.nonce !== 'string' || frame.nonce.length > 512) throw new Error('Invalid connector challenge');
          socket.send(JSON.stringify({ type: 'hello', protocol: DEVICE_PROTOCOL, device_id: this.identity.device_id,
            signature: sign(null, Buffer.from(deviceHelloPayload(this.identity.device_id!, frame.nonce)), this.identity.private_key).toString('base64url') }));
        } else if (frame.type === 'ready') {
          if (frame.device_id !== this.identity.device_id) throw new Error('Unexpected connected identity');
          this.ready = true;
          this.retryAttempt = 0;
          this.options.ctx.log.info({ event: 'neb.channel.connected', device_id: this.identity.device_id, orchestrator: this.identity.origin, host: hostname() }, `Signal acquired… dropping you at ${hostname()}… jack in.`);
          await this.sendStatus();
        } else if (frame.type === 'request' && this.ready) {
          try {
            const result = await this.broker.handle(frame, (name, args, caller) => this.call(name, args, caller));
            if (socket.readyState === WebSocket.OPEN && this.socket === socket) this.send(socket, { type: 'result', id: frame.id, result });
          } catch (error) {
            const e = toApiError(error);
            if (socket.readyState === WebSocket.OPEN && this.socket === socket) socket.send(JSON.stringify({ type: 'result', id: frame.id, error: { reason: e.reason, message: e.message } }));
          }
          await this.sendStatus();
        }
      })().catch(() => socket.close(1008, 'Invalid device protocol'));
    });
    socket.on('open', () => {
      this.heartbeat = setInterval(() => {
        if (Date.now() - lastMessage > HEARTBEAT_MS * 3) { socket.terminate(); return; }
        if (socket.readyState === WebSocket.OPEN) socket.ping();
        if (this.ready) void this.sendStatus().catch(() => socket.close(1011, 'Status unavailable'));
      }, HEARTBEAT_MS);
      this.heartbeat.unref();
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.ready = false;
      clearInterval(this.heartbeat);
      this.options.ctx.log.info({ event: 'neb.channel.disconnected', device_id: this.identity.device_id }, 'Dream is gone from me — remote signal lost.');
      // stop() flushes the broker before releasing its identity lock.
      if (this.stopped) return;
      void this.broker.disconnect().catch(() => { this.stopped = true; });
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.retryAttempt++, 6)) + Math.random() * 1000;
      this.retry = setTimeout(() => this.connect(), delay); this.retry.unref();
    });
  }

  private client(caller: string) {
    const existing = this.clients.get(caller);
    if (existing) return existing;
    if (this.clients.size >= 32) throw new Error('Maximum active device callers reached');
    const pending = (async () => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const server = buildMcp(this.options.ctx, () => ({ id: `device:${caller}`, name: caller.slice(0, 64), kind: 'agent' }));
      const client = new Client({ name: 'nebuchadnezzar', version: '1' });
      await server.connect(serverTransport); await client.connect(clientTransport);
      return { client, close: async () => { await client.close(); await server.close(); } };
    })();
    this.clients.set(caller, pending);
    return pending;
  }

  private send(socket: WebSocket, value: unknown) {
    const data = JSON.stringify(value);
    if (Buffer.byteLength(data) > MAX_FRAME_BYTES || socket.bufferedAmount > MAX_FRAME_BYTES)
      throw new Error('Device response exceeds the bounded channel buffer');
    socket.send(data);
  }

  private async call(name: string, args: Record<string, unknown>, caller: string) {
    this.options.ctx.emergency?.assertSafe();
    const { client } = await this.client(caller);
    return client.callTool({ name, arguments: args }, undefined, { timeout: 11 * 60_000 });
  }

  private async sendStatus() {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return;
    const session = await sessionInfo(this.options.ctx);
    const { client } = await this.client('__inventory__');
    const nativeUnsupported = new Set(['drag', 'activate_window', 'launch_app']);
    const tools = (await client.listTools()).tools.map((t) => t.name).filter((name) =>
      (DESKTOP_TOOLS.has(name) || SHELL_TOOLS.has(name) || FILE_TOOLS.has(name) || name === 'get_session') &&
      allowsTool(this.options.ctx.config, name) &&
      (this.options.ctx.desktop.kind === 'x11' || !nativeUnsupported.has(name)));
    const status: ComputerDeviceStatus = {
      name: this.options.name ?? hostname(), platform: process.platform, hostname: hostname(), backend: this.options.ctx.desktop.kind,
      user: session.user ?? daemonUser(), session: { state: session.state, session_id: session.session_id, session_generation: session.session_generation, ...(session.reason ? { reason: session.reason } : {}) },
      shared_assets: session.shared_assets, desktop_available: session.desktop_available,
      shell_available: session.shell_available, files_available: session.files_available,
      tools, lease: this.broker.current(), coordination: this.broker.coordination(),
      ...(hasAsset(this.options.ctx.config, 'desktop') ? { features: this.options.ctx.desktop.status().features } : {}),
    };
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) this.send(this.socket, { type: 'status', status });
  }

  stop(): Promise<void> {
    return this.stopping ??= this.stopOnce();
  }

  private async stopOnce() {
    this.stopped = true; this.ready = false;
    clearTimeout(this.retry); clearInterval(this.heartbeat);
    this.socket?.close();
    if (this.brokerStarted) await this.broker.disconnect();
    await Promise.allSettled([...this.clients.values()].map(async (pending) => (await pending).close()));
    if (this.lockOwned) { await unlink(`${this.options.stateFile}.lock`).catch(() => undefined); this.lockOwned = false; }
  }

  /** EMP: no close handshake and no reconnect. In-flight ledger entries survive exit. */
  sever() {
    this.stopped = true; this.ready = false;
    clearTimeout(this.retry); clearInterval(this.heartbeat);
    this.socket?.terminate();
    if (this.lockOwned) {
      try { unlinkSync(`${this.options.stateFile}.lock`); } catch { /* Preserve a failed lock cleanup for explicit local recovery. */ }
      this.lockOwned = false;
    }
  }
}
