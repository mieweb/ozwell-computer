import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError } from '../errors.js';

export const MAX_LEASE_MS = 24 * 3600_000;
const MAX_LEASES = 128;

export interface LifecycleStatus {
  last_activity_at: number;
  active_requests: number;
  connections: number;
  running_jobs: number;
  busy: boolean;
  leases: number;
  prepared: boolean;
  lease_id: string | null;
}

/** Where keep-awake leases and the preparation are kept across server restarts. */
export interface LifecycleStore {
  dir: string;
  /** This run of the system (see systemInstance); null where it can't be identified. */
  instance: string | null;
}

/**
 * Identifies this run of the system: the kernel's boot ID, plus PID 1's start time, which
 * changes when a container restarts on the same kernel. A server restarted by an upgrade
 * or a crash sees the same value; a reboot or container restart sees a new one.
 */
export function systemInstance(): string | null {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    let init = '';
    try {
      const stat = readFileSync('/proc/1/stat', 'utf8');
      init = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? ''; // field 22, starttime
    } catch { /* hidepid: the boot ID alone */ }
    return boot ? `${boot}:${init}` : null;
  } catch { return null; }
}

export function lifecycleStore(stateDir: string): LifecycleStore {
  return { dir: join(stateDir, 'lifecycle'), instance: systemInstance() };
}

const LEASE_ID = /^[A-Za-z0-9_-]{1,128}$/;

interface Workload {
  running_jobs: number;
  busy: boolean;
  completedAt?: number;
}

/**
 * The guest side of the external controller's prepare/save/resume handshake.
 *
 * With a store, keep-awake leases survive server restarts (upgrades, crashes), and so does
 * a preparation, but only within the same run of the system: a computer that was shut down
 * and started again comes back open for work rather than waiting for a resume.
 */
export class Lifecycle {
  private lastActivity: number;
  private active = 0;
  private connections = 0;
  private leases = new Map<string, number>();
  private prepared: string | null = null;

  constructor(
    private workload: () => Promise<Workload>,
    private now: () => number = Date.now,
    private store?: LifecycleStore,
  ) {
    this.lastActivity = now();
    this.load();
  }

  /** Unreadable records are dropped: the server must start even if its state is damaged. */
  private load() {
    if (!this.store) return;
    const leases = join(this.store.dir, 'leases');
    let ids: string[] = [];
    try { ids = readdirSync(leases); } catch { /* none yet */ }
    for (const id of ids) {
      let until = NaN;
      try { if (LEASE_ID.test(id)) until = Number(readFileSync(join(leases, id), 'utf8')); } catch { /* dropped below */ }
      if (Number.isFinite(until) && until > this.now()) this.leases.set(id, Math.min(until, this.now() + MAX_LEASE_MS));
      else this.forget(join('leases', id));
    }
    let saved: { id?: unknown; instance?: unknown } | null = null;
    try { saved = JSON.parse(readFileSync(join(this.store.dir, 'prepared'), 'utf8')); } catch { /* none, or damaged */ }
    if (saved && this.store.instance && saved.instance === this.store.instance && typeof saved.id === 'string') this.prepared = saved.id;
    else this.forget('prepared');
  }

  /** Write atomically, so a restart reads the old or the new record, never a partial one. */
  private save(name: string, content: string) {
    if (!this.store) return;
    const path = join(this.store.dir, name);
    mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, content, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }

  /**
   * Remove the current preparation before reopening admission. Throws if it can't, so the
   * guest stays closed rather than reopening in memory while a restart would reload it.
   */
  private dropPreparation() {
    if (this.store) rmSync(join(this.store.dir, 'prepared'), { force: true });
  }

  /** Best effort, for obsolete records only: an expired lease, or a preparation from another run. */
  private forget(name: string) {
    if (!this.store) return;
    try { rmSync(join(this.store.dir, name), { force: true, recursive: true }); } catch { /* see above */ }
  }

  private touch() { this.lastActivity = this.now(); }

  /** Admission and prepare both change state synchronously, before awaiting any work. */
  enter(connection = false, countActivity = true): () => void {
    if (this.prepared) throw new ApiError('hibernating', 'computer is preparing to hibernate; reconnect through its gateway', { retryAfterMs: 1000 });
    this.active++;
    if (connection) this.connections++;
    if (countActivity) this.touch();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.active--;
      if (connection) this.connections--;
      if (countActivity) this.touch();
    };
  }

  private leaseCount() {
    const now = this.now();
    for (const [id, until] of this.leases) if (until <= now) {
      this.leases.delete(id);
      this.forget(join('leases', id));
      this.lastActivity = Math.max(this.lastActivity, until);
    }
    return this.leases.size;
  }

  private view(work: Workload): LifecycleStatus {
    const leases = this.leaseCount();
    return {
      last_activity_at: this.lastActivity, active_requests: this.active, connections: this.connections,
      running_jobs: work.running_jobs, busy: work.busy, leases, prepared: this.prepared !== null, lease_id: this.prepared,
    };
  }

  private async readWork(): Promise<Workload> {
    const work = await this.workload();
    // A detached job or upgrade can finish between two controller polls.
    this.lastActivity = Math.max(this.lastActivity, Math.min(this.now(), work.completedAt ?? 0));
    if (work.running_jobs || work.busy) this.touch();
    return work;
  }

  async status(): Promise<LifecycleStatus> {
    return this.view(await this.readWork());
  }

  async prepare(idleMs: number): Promise<LifecycleStatus> {
    if (this.prepared) throw new ApiError('already_prepared', 'computer is already prepared; resume before preparing again');
    if (this.active || this.leaseCount() || this.now() - this.lastActivity < idleMs)
      throw new ApiError('not_idle', 'computer has active work, a keep-awake lease, or recent activity');
    const reservation = randomUUID();
    this.prepared = reservation; // closes admission before the asynchronous workload check
    let stored = false;
    try {
      if (this.store?.instance) {
        this.save('prepared', JSON.stringify({ id: reservation, instance: this.store.instance }));
        stored = true;
      }
      const work = await this.readWork();
      if (this.prepared !== reservation) throw new ApiError('not_idle', 'preparation was cancelled');
      if (work.running_jobs || work.busy || this.now() - this.lastActivity < idleMs)
        throw new ApiError('not_idle', 'computer has running or recently completed work');
      return this.view(work);
    } catch (e) {
      if (this.prepared === reservation) {
        try { if (stored) this.dropPreparation(); } catch (cleanup) {
          // Stay closed: the controller's recovery calls resume, which retries the removal.
          throw new ApiError('internal', `could not withdraw the preparation: ${(cleanup as Error).message}`);
        }
        this.prepared = null;
      }
      throw e;
    }
  }

  /** Throws, leaving admission closed, if the stored preparation can't be removed. */
  resume() {
    this.dropPreparation();
    this.prepared = null;
    this.touch();
  }

  get admissionClosed() { return this.prepared !== null; }

  keepAwake(id: string, ttlMs: number) {
    if (this.prepared) throw new ApiError('hibernating', 'computer is preparing to hibernate', { retryAfterMs: 1000 });
    if (!LEASE_ID.test(id) || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_LEASE_MS)
      throw new ApiError('invalid_request', `lease id must be 1–128 URL-safe characters and ttl_ms must be 1–${MAX_LEASE_MS}`);
    if (this.leaseCount() >= MAX_LEASES && !this.leases.has(id)) throw new ApiError('limit_exceeded', 'too many keep-awake leases');
    const until = this.now() + ttlMs;
    this.save(join('leases', id), String(until));
    this.leases.set(id, until);
    this.touch();
  }

  release(id: string) {
    if (this.store) rmSync(join(this.store.dir, 'leases', id), { force: true });
    if (this.leases.delete(id)) this.touch();
  }
}
