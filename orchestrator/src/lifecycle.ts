// Lives outside the guests. A save is allowed only after the guest atomically closes
// admission to new work (POST /api/v1/lifecycle/prepare); the guest itself tracks every
// request and connection it serves. The controller only has to cover the gap between
// waking a computer and the first request reaching it, with a short "wake" lease.
import type { Computer, Provider } from './providers/types.ts';
import { InstanceError } from './instance-client.ts';
import { ComputerApi, type UpdateStatus } from './computer-api.ts';

type Identity = Pick<Computer, 'owner' | 'token'>;

export interface LifecycleOptions {
  /** Zero disables automatic saves; explicit saves still require a quiescent guest. */
  idleMs?: number;
  pollMs?: number;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** The wake lease (default 60 s). */
  wakeLeaseMs?: number;
  /** Install an available update on an idle computer instead of saving it (default true). */
  autoUpdate?: boolean;
  /** Ask the computer's release source again when its last check is older than this (default 1 h). */
  updateCheckMs?: number;
  log?: { info(o: object, message: string): void; warn(o: object, message: string): void; error(o: object, message: string): void };
}

/** Lookups of unknown ids, and of known ids whose cached token didn't match, share one listing at most this often. */
const INDEX_MS = 2_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a: Identity, b?: Identity) => !b || (a.owner === b.owner && a.token === b.token);

export class IdleController {
  readonly provider: Provider;
  readonly idleMs: number;
  readonly pollMs: number;
  /** Computers woken recently, until their wake lease is half used. */
  private awake = new Map<string, { computer: Computer; until: number }>();
  /** Every managed computer, from the last listing: credentials for viewer requests. */
  private index = new Map<string, Computer>();
  private indexedAt = 0;
  private indexing?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private enumeration?: Promise<void>;
  private saves = new Map<string, Promise<void>>();
  private startup?: Promise<void>;
  private closed = false;
  /** No new saves (shutdown has begun), while accepted requests may still wake computers. */
  private stopping = false;
  private readyTimeoutMs: number;
  private requestTimeoutMs: number;
  /** A computer woken less than half of this ago is reused without asking the guest again. */
  private wakeLeaseMs: number;
  readonly autoUpdate: boolean;
  private updateCheckMs: number;
  private log?: LifecycleOptions['log'];

  constructor(provider: Provider, opts: LifecycleOptions = {}) {
    this.provider = provider;
    if (!provider.hibernate || !provider.withLock) throw new Error('idle hibernation requires a provider with hibernate and withLock');
    this.idleMs = opts.idleMs ?? 300_000;
    this.pollMs = opts.pollMs ?? 15_000;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? 40_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 10_000;
    this.wakeLeaseMs = opts.wakeLeaseMs ?? 60_000;
    this.autoUpdate = opts.autoUpdate ?? true;
    this.updateCheckMs = opts.updateCheckMs ?? 3_600_000;
    for (const [name, value] of Object.entries({ idleMs: this.idleMs, pollMs: this.pollMs, readyTimeoutMs: this.readyTimeoutMs, requestTimeoutMs: this.requestTimeoutMs, wakeLeaseMs: this.wakeLeaseMs, updateCheckMs: this.updateCheckMs })) {
      if (!Number.isSafeInteger(value) || value < (name === 'idleMs' ? 0 : 1) || value > 86_400_000) throw new Error(`invalid lifecycle ${name}`);
    }
    this.log = opts.log;
  }

  setLogger(log: NonNullable<LifecycleOptions['log']>) { this.log ??= log; }

  private lock<T>(id: string, fn: () => Promise<T>, purpose?: 'destroy'): Promise<T> {
    return this.provider.withLock!(id, fn, purpose);
  }

  private request(c: Computer, path: string, method = 'GET', body?: unknown): Promise<Response> {
    if (!c.internalUrl || !c.token) throw new InstanceError('target_unavailable', `computer ${c.id} has no guest endpoint`);
    return fetch(`${c.internalUrl}/api/v1/lifecycle${path}`, {
      method, headers: { authorization: `Bearer ${c.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
  }

  private async checked(c: Computer, path: string, method = 'GET', body?: unknown): Promise<void> {
    const r = await this.request(c, path, method, body);
    await r.body?.cancel();
    if (!r.ok) throw new InstanceError('target_unavailable', `computer ${c.id} lifecycle ${method} ${path || '/'} failed (HTTP ${r.status})`);
  }

  private async current(id: string, expected?: Identity): Promise<Computer> {
    const c = await this.provider.get(id);
    if (!c || !same(c, expected)) throw new InstanceError('target_unavailable', `no computer ${id}`);
    return c;
  }

  /** Under the lock: start (or restore) the computer if needed, wait until it serves, and reopen admission. */
  private async running(id: string, startStopped: boolean, expected?: Identity): Promise<Computer> {
    let c = await this.current(id, expected);
    const starting = c.hibernated || (c.stopped && startStopped);
    if (starting) {
      this.log?.info({ instance: id, restored: !!c.hibernated }, 'starting computer');
      // The provider must restore a saved image or fail. Never retry with a force boot.
      c = await this.provider.start(id);
    } else if (c.stopped) {
      throw new InstanceError('computer_stopped', `computer ${id} is stopped; call start_computer`);
    }
    const until = Date.now() + this.readyTimeoutMs;
    while (Date.now() < until) {
      // A guest can answer HTTP before the provider observes the completed start.
      if (!c.stopped && !c.hibernated && c.internalUrl && c.token) {
        const timeoutMs = Math.max(1, Math.min(3000, this.requestTimeoutMs, until - Date.now()));
        const healthy = await fetch(`${c.internalUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) })
          .then(async (r) => { await r.body?.cancel(); return r.status === 204; }, () => false);
        if (healthy) {
          // Also repairs a controller crash after prepare, or after start but before resume.
          await this.checked(c, '/resume', 'POST', {});
          return c;
        }
      }
      await sleep(Math.min(200, Math.max(0, until - Date.now())));
      if (Date.now() >= until) break;
      c = await this.current(id, expected);
      if (c.stopped && !starting) throw new InstanceError('target_unavailable', `computer ${id} stopped while becoming ready`);
    }
    throw new InstanceError('computer_starting', `computer ${id} did not become ready within the wait budget; retry the request`);
  }

  /** Drop the recent wake, e.g. after a call to it failed to arrive: the next wake checks again. */
  forget(id: string) { this.awake.delete(id); }

  /** The recently woken computer, if its wake lease still has at least half its time left. */
  awakeComputer(id: string, expected?: Identity): Computer | undefined {
    const hit = this.awake.get(id);
    return hit && hit.until > Date.now() && same(hit.computer, expected) ? hit.computer : undefined;
  }

  /**
   * Make the computer serve: restore it if hibernated (or start it, with startStopped), and
   * set a short wake lease so it can't be saved before the caller's request reaches it.
   * Once there, the guest counts the request (or connection) as activity itself.
   */
  async wake(id: string, startStopped = false, expected?: Identity): Promise<Computer> {
    if (this.closed) throw new InstanceError('target_unavailable', 'the hibernation controller is closing');
    // An explicit start (start_computer) always checks the computer's current state.
    const hit = startStopped ? undefined : this.awakeComputer(id, expected);
    if (hit) return hit;
    return this.lock(id, async () => {
      const again = startStopped ? undefined : this.awakeComputer(id, expected); // woken by a request queued ahead of this one
      if (again) return again;
      const c = await this.running(id, startStopped, expected);
      const at = Date.now();
      await this.checked(c, '/leases/wake', 'PUT', { ttl_ms: this.wakeLeaseMs });
      this.awake.set(id, { computer: c, until: at + this.wakeLeaseMs / 2 });
      this.index.set(id, c);
      return c;
    }).catch((e) => { this.awake.delete(id); throw e; });
  }

  /** Explicit keep-awake policy for downloads, remote sessions or application work
   * that the guest cannot infer from Ozwell's own command-job registry. */
  async keepAwake(id: string, ttlMs: number, expected?: Identity): Promise<void> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86_400_000) throw new InstanceError('invalid_request', 'ttl_ms must be between 1 and 86400000');
    await this.checked(await this.wake(id, false, expected), '/leases/manual', 'PUT', { ttl_ms: ttlMs });
  }

  async allowIdle(id: string, expected?: Identity): Promise<void> {
    await this.lock(id, async () => {
      const c = await this.current(id, expected);
      if (!c.stopped) await this.checked(c, '/leases/manual', 'DELETE');
    });
  }

  /**
   * The update an idle, prepared computer should install, if any. Reading the update status
   * and checking the release source are passive in the guest (no activity, allowed while
   * prepared). A check older than updateCheckMs is refreshed: the computer itself checks a
   * release channel only every few hours. Failures never stop the save.
   *
   * A computer whose last upgrade failed isn't asked to try again: it is saved, and stays on
   * its version until an admin intervenes (admin update), so a release that fails to install
   * can't keep idle computers awake retrying it. The failure is logged at error.
   */
  private async pendingUpdate(c: Computer): Promise<UpdateStatus | null> {
    try {
      const api = new ComputerApi(c, this.requestTimeoutMs);
      let s = await api.updateStatus();
      if (!s.supported || ['requested', 'running'].includes(s.upgrade?.state)) return null;
      if (s.upgrade?.state === 'failed') {
        this.log?.error({ instance: c.id, current: s.current, latest: s.latest, at: s.upgrade.at }, 'idle update failed; saving the computer without retrying');
        return null;
      }
      const checked = s.checked_at ? Date.parse(s.checked_at) : 0;
      if (!(Date.now() - checked < this.updateCheckMs)) s = await api.checkUpdate();
      // A failed check keeps the release found earlier (available stays true), but the source
      // is unreachable and the upgrade would fail the same way: save, and try after a good check.
      if (s.error) {
        this.log?.warn({ instance: c.id, err: s.error }, 'update check failed; saving without updating');
        return null;
      }
      return s.available ? s : null;
    } catch (e) {
      this.log?.warn({ instance: c.id, err: (e as Error).message }, 'could not check for an update; saving anyway');
      return null;
    }
  }

  /**
   * Save an idle computer. With update (idle sweeps, when autoUpdate is on), a computer with an
   * update available installs it instead: nobody is using it, and the next sweep saves it
   * once the upgrade is done and it has been idle again for the full grace.
   */
  async hibernate(id: string, idleMs = 0, expected?: Identity, update = false): Promise<Computer> {
    return this.lock(id, async () => {
      const c = await this.current(id, expected);
      if (c.hibernated && c.stopped) return c;
      if (c.stopped) throw new InstanceError('computer_stopped', `computer ${id} is stopped`);
      const prepared = await this.request(c, '/prepare', 'POST', { idle_ms: idleMs });
      const body = await prepared.json().catch(() => null) as { error?: { reason?: string } } | null;
      if (body?.error?.reason === 'already_prepared') {
        // A controller died after preparing without saving: reopen, and wait for a new idle grace.
        await this.checked(c, '/resume', 'POST', {});
        throw new InstanceError('not_idle', `computer ${id} recovered an interrupted save; waiting for its idle grace`);
      }
      if (prepared.status === 409) throw new InstanceError('not_idle', `computer ${id} has connections, work, keep-awake leases, or recent activity`);
      if (!prepared.ok) throw new InstanceError('target_unavailable', `computer ${id} could not prepare for hibernation (HTTP ${prepared.status})`);
      const pending = update && this.autoUpdate ? await this.pendingUpdate(c) : null;
      if (pending) {
        // The guest refuses updates while prepared: reopen (which restarts its idle grace),
        // then apply. While the upgrade runs, the guest reports itself busy and won't prepare.
        await this.checked(c, '/resume', 'POST', {});
        await new ComputerApi(c, this.requestTimeoutMs).applyUpdate();
        this.log?.info({ instance: id, from: pending.current, to: pending.latest }, 'updating idle computer before it hibernates');
        throw new InstanceError('not_idle', `computer ${id} is installing ozwell-computer ${pending.latest}`);
      }
      try {
        const saved = await this.provider.hibernate!(id);
        if (!saved.hibernated || !saved.stopped) throw new Error(`computer ${id} did not reach a saved, stopped state`);
        this.awake.delete(id);
        this.index.set(id, saved);
        this.log?.info({ instance: id }, 'computer hibernated');
        return saved;
      } catch (e) {
        // Never start a guest merely to recover from a save error. If the save actually
        // finished before the error, keep it for the next authorized request.
        const now = await this.provider.get(id).catch(() => null);
        if (now && !now.stopped) {
          await this.checked(now, '/resume', 'POST', {}).catch((err) =>
            this.log?.warn({ instance: id, err: (err as Error).message }, 'failed to reopen guest admission after save failure'));
        }
        throw e;
      }
    });
  }

  async destroy(c: Computer): Promise<void> {
    await this.lock(c.id, async () => {
      await this.current(c.id, c);
      await this.provider.destroy(c.id);
      this.awake.delete(c.id);
      this.index.delete(c.id);
    }, 'destroy');
  }

  /**
   * A computer by id, for authenticating viewer requests. Read from a listing shared by all
   * requests and refreshed by every sweep, for an unknown id, or (stale) when the cached
   * entry rejected the caller's credentials, in case the id was recreated with a new token.
   * Either way at most every INDEX_MS, so requests with made-up ids or tokens can't make the
   * orchestrator call the provider per request.
   */
  async known(id: string, stale = false): Promise<Computer | undefined> {
    if ((stale || !this.index.has(id)) && Date.now() - this.indexedAt > INDEX_MS) await this.reindex();
    return this.index.get(id);
  }

  /** A failed listing keeps the last index, and still counts for the limit: no retry per request during a provider outage. */
  private reindex(): Promise<void> {
    this.indexing ??= this.provider.listAll().then((all) => {
      this.index = new Map(all.map((c) => [c.id, c]));
    }).finally(() => { this.indexedAt = Date.now(); this.indexing = undefined; });
    return this.indexing;
  }

  /** Recover prepared running guests after a process restart, leaving saved guests asleep. */
  async start(): Promise<void> {
    if (this.closed) throw new Error('controller is closed');
    this.startup ??= this.recover();
    return this.startup;
  }

  private async recover(): Promise<void> {
    if (this.idleMs > 0) this.timer = setInterval(() => { void this.sweep(); }, this.pollMs).unref();
    await this.reindex();
    await Promise.all([...this.index.values()].filter(c => !c.stopped).map(c => this.lock(c.id, async () => {
      if (this.closed) return;
      const now = await this.current(c.id, c);
      if (now.stopped) return;
      const response = await this.request(now, '');
      if (!response.ok) { await response.body?.cancel(); return; }
      if ((await response.json() as { prepared: boolean }).prepared) await this.checked(now, '/resume', 'POST', {});
    }).catch(e => this.log?.warn({ instance: c.id, err: (e as Error).message }, 'guest recovery deferred until next request'))));
  }

  async sweep(): Promise<void> {
    if (this.closed || this.stopping || this.idleMs === 0) return;
    // Enumerations may coalesce, but a long save never holds up another guest's next poll.
    this.enumeration ??= this.reindex().then(() => {
      for (const c of this.index.values()) {
        if (this.closed || this.stopping || c.stopped || this.saves.has(c.id) || this.awakeComputer(c.id)) continue;
        const save = this.hibernate(c.id, this.idleMs, c, true).then(() => {}).catch(e => {
          if (!(e instanceof InstanceError && e.reason === 'not_idle')) this.log?.warn({ instance: c.id, err: (e as Error).message }, 'idle hibernation failed; retaining computer state');
        }).finally(() => { this.saves.delete(c.id); });
        this.saves.set(c.id, save);
      }
    }).catch(e => this.log?.warn({ err: (e as Error).message }, 'could not enumerate idle computers'))
      .finally(() => { this.enumeration = undefined; });
    await this.enumeration;
    await Promise.all(this.saves.values());
  }

  /** Shutdown has begun: start no more saves and wait for running ones. Requests already
   * accepted can still wake computers until close(). */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    await Promise.allSettled([this.enumeration]);
    await Promise.all(this.saves.values());
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopping = true;
    clearInterval(this.timer);
    await Promise.allSettled([this.startup, this.enumeration]);
    await Promise.all(this.saves.values());
  }
}
