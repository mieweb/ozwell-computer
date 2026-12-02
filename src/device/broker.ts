import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ApiError } from '../errors.js';
import type { DesktopLease, DeviceRequest } from './protocol.js';
import { DESKTOP_TOOLS, FILE_TOOLS, SHELL_TOOLS } from './session-info.js';

interface Ledger { fence: number; pending: string[]; uncertain?: boolean }

/** Local authority for the reverse channel; OS lock and reservation are separate. */
export class DeviceBroker {
  private fence = 0;
  private lease: DesktopLease | null = null;
  private pending = new Set<string>();
  private uncertain = false;
  private writes: Promise<unknown> = Promise.resolve();
  private receipts = new Map<string, { digest: string; result: Promise<unknown> }>();

  constructor(
    private path: string,
    private desktopAvailable: () => Promise<void>,
    private shellAvailable: () => boolean,
    private filesAvailable: () => boolean = shellAvailable,
    private toolAllowed: (name: string) => boolean = () => true,
  ) {}

  private requireSharedDesktop() {
    if (!this.toolAllowed('screenshot')) throw new ApiError('permission_denied', 'Desktop access is not shared by the device owner');
  }

  async start() {
    try {
      const state: Ledger = JSON.parse(await readFile(this.path, 'utf8'));
      if (!Number.isSafeInteger(state.fence) || state.fence < 0 || !Array.isArray(state.pending)) throw new Error('invalid lease ledger');
      this.fence = state.fence;
      this.uncertain = state.pending.length > 0 || state.uncertain === true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // A process restart never resurrects an old lease or its fencing generation.
    this.fence++;
    await this.persist();
  }

  private persist() {
    const content = JSON.stringify({ fence: this.fence, pending: [...this.pending], uncertain: this.uncertain });
    const task = this.writes.then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const file = await open(`${this.path}.tmp`, 'w', 0o600);
      try { await file.writeFile(content); await file.sync(); } finally { await file.close(); }
      await rename(`${this.path}.tmp`, this.path);
      if (process.platform !== 'win32') {
        const directory = await open(dirname(this.path), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
      }
    });
    this.writes = task;
    return task;
  }

  current(): DesktopLease | null {
    if (this.lease && this.lease.expires_at <= Date.now() && this.pending.size === 0) this.lease = null;
    return this.lease ? { ...this.lease } : null;
  }

  coordination() { return { completion_unknown: this.uncertain }; }

  private verify(owner: string, id?: string, fence?: number) {
    const lease = this.current();
    if (!lease || lease.owner !== owner || lease.id !== id || lease.fence !== fence || lease.expires_at <= Date.now())
      throw new ApiError('permission_denied', 'Acquire a current desktop lease for this caller before desktop operations');
    return lease;
  }

  async handle(request: DeviceRequest, execute: (name: string, args: Record<string, unknown>, caller: string) => Promise<unknown>) {
    if (!request.id || !request.caller_id) throw new ApiError('invalid_request', 'Request and caller identities are required');
    const digest = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const previous = this.receipts.get(request.id);
    if (previous) {
      if (previous.digest !== digest) throw new ApiError('invalid_request', 'Request ID was already used for different work or another caller');
      return previous.result;
    }
    if (this.receipts.size >= 2048) throw new ApiError('limit_exceeded', 'Connection receipt limit reached; reconnect before submitting more work');
    const operation = this.perform(request, execute);
    this.receipts.set(request.id, { digest, result: operation });
    return operation;
  }

  private async perform(request: DeviceRequest, execute: (name: string, args: Record<string, unknown>, caller: string) => Promise<unknown>) {
    if (request.action === 'acquire') {
      this.requireSharedDesktop();
      if (this.uncertain) throw new ApiError('permission_denied', 'Previous desktop work has unknown completion; operator reconciliation is required');
      await this.desktopAvailable();
      this.requireSharedDesktop();
      if (this.uncertain) throw new ApiError('permission_denied', 'Previous desktop work has unknown completion; operator reconciliation is required');
      if (this.current() || this.pending.size) throw new ApiError('permission_denied', 'Desktop is already reserved');
      const ttl = this.ttl(request.ttl_ms);
      this.lease = { id: randomUUID(), owner: request.caller_id, fence: ++this.fence, expires_at: Date.now() + ttl };
      await this.persist();
      return this.current();
    }
    if (request.action === 'renew') {
      this.requireSharedDesktop();
      const lease = this.verify(request.caller_id, request.lease_id, request.fence);
      await this.desktopAvailable();
      this.requireSharedDesktop();
      this.verify(request.caller_id, request.lease_id, request.fence);
      lease.expires_at = Date.now() + this.ttl(request.ttl_ms);
      this.lease = lease;
      return this.current();
    }
    if (request.action === 'release') {
      this.verify(request.caller_id, request.lease_id, request.fence);
      if (this.pending.size) throw new ApiError('permission_denied', 'Desktop work is still in flight');
      this.lease = null;
      return { released: true };
    }
    const desktop = DESKTOP_TOOLS.has(request.name);
    const shell = SHELL_TOOLS.has(request.name);
    const files = FILE_TOOLS.has(request.name);
    if ((!desktop && !shell && !files && request.name !== 'get_session') || !this.toolAllowed(request.name)) throw new ApiError('permission_denied', 'This tool is not shared on the device channel');
    if (shell && !this.shellAvailable()) throw new ApiError('permission_denied', 'Shell access is disabled by the daemon owner');
    if (files && !this.filesAvailable()) throw new ApiError('permission_denied', 'File access is disabled by the daemon owner');
    if (desktop) {
      if (this.uncertain) throw new ApiError('permission_denied', 'Desktop work has unknown completion; local operator reconciliation is required');
      this.verify(request.caller_id, request.lease_id, request.fence);
      await this.desktopAvailable();
      // Recheck after asynchronous session probing before admitting work.
      this.verify(request.caller_id, request.lease_id, request.fence);
      if (this.pending.size) throw new ApiError('rate_limited', 'A desktop operation is already in flight; wait for its receipt');
      this.pending.add(request.id);
    }
    let admitted = false;
    const mutation = desktop && !['screenshot', 'list_windows', 'get_ui_tree', 'find_element', 'get_clipboard'].includes(request.name);
    try {
      if (desktop) {
        await this.persist();
        if (this.uncertain) throw new ApiError('permission_denied', 'Desktop work has unknown completion; local operator reconciliation is required');
        this.verify(request.caller_id, request.lease_id, request.fence);
      }
      if (!this.toolAllowed(request.name) || (shell && !this.shellAvailable()) || (files && !this.filesAvailable()))
        throw new ApiError('permission_denied', 'This asset is no longer shared by the device owner');
      admitted = true;
      const result = await execute(request.name, request.arguments, request.caller_id);
      if (mutation && this.ambiguous(result)) this.uncertain = true;
      return result;
    } catch (error) {
      if (admitted && mutation) this.uncertain = true;
      throw error;
    }
    finally {
      if (desktop) { this.pending.delete(request.id); await this.persist(); }
    }
  }

  private ambiguous(result: unknown) {
    const r = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> } | null;
    // A backend may fail after partially delivering a multi-step action. Error
    // labels alone do not prove no effect, so admitted mutation errors fail closed.
    return r?.isError === true;
  }

  private ttl(value: number) {
    if (!Number.isFinite(value) || value < 1000 || value > 300_000) throw new ApiError('invalid_request', 'Lease ttl_ms must be between 1000 and 300000');
    return value;
  }

  async disconnect() {
    this.lease = null;
    this.fence++;
    this.receipts.clear();
    await this.persist();
  }
}
