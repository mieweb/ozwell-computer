import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Desktop } from '../desktop.js';
import { ApiError } from '../errors.js';

interface Driver {
  owner: string;
  id: string;
  human: boolean;
  expires: number | null;
  observed: boolean;
  revoke: AbortController;
}

// A handler that hands off its response (e.g. Fastify preHandler) can keep
// the original grant check and run it again when the result is ready.
type Controlled<T> = (check: () => void) => T;

interface Waiter {
  owner: string;
  finish(error?: ApiError): void;
}

// Keep the grant that admitted the request across awaits and both VNC and X11
// queues. Never adopt a newer grant just because the same agent owns it again.
const context = new AsyncLocalStorage<{ generation?: string; check?: () => void; signal?: AbortSignal }>();
const observations = new WeakMap<object, string>();

export function checkDesktopLease() {
  context.getStore()?.check?.();
}

// Long typing delays must not leave the new driver queued behind a revoked grant.
export async function inputDelay(ms: number) {
  const signal = context.getStore()?.signal;
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    checkDesktopLease();
    throw error;
  }
}

/** Associate a screenshot or AT-SPI snapshot with its original observation.
 * The generation never enters a tool result or screenshot metadata. */
export function recordObservation(snapshot: object) {
  const id = context.getStore()?.generation;
  if (id) observations.set(snapshot, id);
}

export function checkObservation(snapshot: object, reason: 'stale_geometry' | 'stale_snapshot') {
  const grant = context.getStore();
  if (grant?.check && observations.get(snapshot) !== grant.generation)
    throw new ApiError(reason, 'This observation predates the current desktop lease. Inspect the desktop again.');
}

function stale() {
  return new ApiError('stale_lease', 'Desktop control changed. Acquire control and inspect the desktop again.');
}

/** One authority per shared X display. Private shells and browsers never enter this queue. */
export class DesktopLease {
  private driver?: Driver;
  private expiry?: NodeJS.Timeout;
  private waiting = new Set<Waiter>();
  private closed = false;

  constructor(private desktop: Desktop, private ttlMs = 30_000) {
    desktop.x.on('down', this.disconnected);
  }

  private disconnected = () => {
    for (const waiter of this.waiting) waiter.finish(stale());
    // XManager reconnects automatically. Fence old input without treating a
    // temporary display outage as the viewer explicitly returning control.
    if (!this.closed && this.driver?.human) return this.viewerDisconnected(this.driver.owner);
    this.drop();
  };

  dispose() {
    this.closed = true;
    this.desktop.x.off('down', this.disconnected);
    this.disconnected();
  }

  private current() {
    if (this.closed) throw stale();
    if (this.driver?.expires != null && Date.now() >= this.driver.expires) this.drop();
    return this.driver;
  }

  status() {
    const d = this.current();
    return {
      driver: d?.human ? 'human' : d?.owner ?? null,
      human: !!d?.human,
      expires_at: d?.expires ?? null,
      waiting: this.waiting.size,
    };
  }

  private resetInput() {
    // Enqueue cleanup after previous work and before the next driver's first
    // input. This task must not inherit the revoked driver's own guard.
    context.exit(() => {
      if (!this.desktop.x.session) return;
      const input = this.desktop.ctl().input;
      void input.run(() => input.releaseHeld()).catch(() => this.desktop.log.warn('desktop input cleanup failed'));
    });
  }

  private drop() {
    clearTimeout(this.expiry);
    if (this.driver) {
      this.driver.revoke.abort();
      this.driver = undefined;
      this.resetInput();
    }
    const next = this.waiting.values().next().value;
    if (next) next.finish();
  }

  private arm(d: Driver) {
    clearTimeout(this.expiry);
    d.expires = Date.now() + this.ttlMs;
    this.expiry = setTimeout(() => this.drop(), this.ttlMs);
    this.expiry.unref();
  }

  acquire(owner: string) {
    let d = this.current();
    if (d && (d.human || d.owner !== owner))
      throw new ApiError('desktop_busy', 'The desktop has a driver. Wait for control or use a private session.');
    if (!d) {
      this.driver = d = { owner, id: randomUUID(), human: false, expires: null, observed: false, revoke: new AbortController() };
      this.arm(d);
    }
    return { ...this.status(), lease_id: d.id };
  }

  private require(owner: string, leaseId?: string) {
    const d = this.current();
    if (!d || d.human || d.owner !== owner || d.id !== leaseId) throw stale();
    return d;
  }

  renew(owner: string, leaseId: string) {
    const d = this.require(owner, leaseId);
    this.arm(d);
    return { ...this.status(), lease_id: d.id };
  }

  release(owner: string, leaseId: string) {
    this.require(owner, leaseId);
    this.drop();
    return this.status();
  }

  /** A transport closing must also withdraw any outstanding request for a turn. */
  releaseFor(owner: string) {
    if (this.closed) return;
    for (const waiter of this.waiting) if (waiter.owner === owner) waiter.finish(stale());
    if (this.generation(owner)) this.drop();
  }

  async wait(owner: string, timeoutMs: number, signal?: AbortSignal) {
    if (signal?.aborted) throw stale();
    if (!this.current() || this.generation(owner)) return this.acquire(owner);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)
      throw new ApiError('invalid_request', 'timeout_ms must be between 1 and 3600000');
    if (this.waiting.size >= 128 || [...this.waiting].some((w) => w.owner === owner))
      throw new ApiError('rate_limited', 'Desktop wait queue full or already waiting for this worker.');
    return new Promise<ReturnType<DesktopLease['acquire']>>((resolve, reject) => {
      const abort = () => waiter.finish(stale());
      const timer = setTimeout(() => waiter.finish(new ApiError('desktop_busy', 'Timed out waiting for desktop control.')), timeoutMs);
      const waiter: Waiter = {
        owner,
        finish: (error) => {
          if (!this.waiting.delete(waiter)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          if (error) reject(error);
          else resolve(this.acquire(owner));
        },
      };
      this.waiting.add(waiter);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  generation(owner: string) {
    const d = this.current();
    return d && !d.human && d.owner === owner ? d.id : undefined;
  }

  observeContext<T>(owner: string, fn: () => T): T {
    return context.run({ generation: this.generation(owner) }, fn);
  }

  markObserved(owner: string, generation?: string) {
    if (generation && generation === this.generation(owner)) this.driver!.observed = true;
  }

  async observe<T>(owner: string, fn: () => Promise<T>) {
    const generation = this.generation(owner);
    const result = await context.run({ generation }, fn);
    this.markObserved(owner, generation);
    return result;
  }

  run<T>(owner: string, leaseId: string | undefined, fn: Controlled<T>, signal?: AbortSignal): T {
    const d = this.require(owner, leaseId);
    if (!d.observed) throw new ApiError('observation_required', 'Inspect the desktop after acquiring control and before interacting.');
    if (signal?.aborted) throw stale();
    this.arm(d);
    return this.guard(d, fn, signal);
  }

  private guard<T>(d: Driver, fn: Controlled<T>, signal?: AbortSignal): T {
    const check = () => {
      if (this.current() !== d) throw stale();
      if (signal?.aborted) {
        this.drop();
        throw stale();
      }
    };
    const revoked = d.revoke.signal;
    return context.run({ generation: d.id, check, signal: signal ? AbortSignal.any([revoked, signal]) : revoked }, fn, check);
  }

  takeover(viewerId: string) {
    if (!viewerId || this.closed) throw stale();
    if (!this.viewerControls(viewerId)) {
      clearTimeout(this.expiry);
      this.driver?.revoke.abort();
      this.driver = { owner: viewerId, id: randomUUID(), human: true, expires: null, observed: true, revoke: new AbortController() };
      this.resetInput();
    }
    return this.status();
  }

  giveBack(viewerId: string) {
    if (!this.viewerControls(viewerId)) throw stale();
    this.drop();
    return this.status();
  }

  viewerGeneration(viewerId: string) {
    if (this.closed) return;
    const d = this.current();
    return d?.human && d.owner === viewerId ? d.id : undefined;
  }

  viewerControls(viewerId: string) {
    return !!this.viewerGeneration(viewerId);
  }

  withViewer<T>(viewerId: string, fn: Controlled<T>) {
    if (!this.viewerControls(viewerId)) throw stale();
    return this.guard(this.driver!, fn);
  }

  viewerDisconnected(viewerId: string) {
    if (this.closed || !this.viewerControls(viewerId)) return;
    // Fence the dead socket without resuming automation behind the user's back.
    this.driver!.revoke.abort();
    this.driver = { ...this.driver!, id: randomUUID(), revoke: new AbortController() };
    this.resetInput();
  }
}
