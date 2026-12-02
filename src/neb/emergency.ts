import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { ApiError } from '../errors.js';

export const EMP_EXIT = 70;
export const EMP_LATCHED_EXIT = 78;
export const PLAQUE = 'Mark III No. 11 — Nebuchadnezzar — remote access daemon.';
export const EMP_MESSAGE = 'Sentinels approaching. EMP fired — remote access severed.';

export function emergencyPath(config: { tokenFile: string; empFile?: string }) {
  return config.empFile ?? join(dirname(config.tokenFile), 'neb.emp');
}

function exists(path: string): boolean {
  try { statSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

function durableWrite(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(file, JSON.stringify(value) + '\n'); fsyncSync(file); }
  finally { closeSync(file); }
  try { renameSync(temporary, path); }
  finally { if (exists(temporary)) unlinkSync(temporary); }
  // Windows cannot fsync a directory with this API. File data is still flushed;
  // power-loss recovery on Windows remains a platform validation gate.
  if (process.platform !== 'win32') {
    const directory = openSync(dirname(path), 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
}

/** Serialize startup/rearm/trip without racing an old owner's marker cleanup. */
function control<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.control.lock`;
  let file: number;
  try { file = openSync(lock, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(`Neb emergency control is busy (${lock}). After a crash, verify no control command is running before removing this stale lock.`);
  }
  try { writeFileSync(file, String(process.pid)); return fn(); }
  finally { closeSync(file); unlinkSync(lock); }
}

interface Owner { pid: number; nonce: string }
function owner(path: string): Owner | null {
  if (!exists(`${path}.running`)) return null;
  const value = JSON.parse(readFileSync(`${path}.running`, 'utf8')) as Owner;
  if (!Number.isSafeInteger(value.pid) || value.pid <= 0 || typeof value.nonce !== 'string')
    throw new Error(`Invalid Neb owner marker (${path}.running); verify the daemon is stopped before recovering it locally.`);
  try { process.kill(value.pid, 0); return value; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null;
    // Permission errors or reused PIDs must not authorize a remote-access reset.
    return value;
  }
}

/** Local CLI only: deliberately not an HTTP route or an MCP tool. */
export function fireEmp(path: string) {
  // Trip must work even if a crashed startup/rearm command left its control lock.
  // The atomic rename is the trip's ordering point. Rearm remains serialized and
  // refuses live owners; a later explicit rearm of a stopped daemon may clear it.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  durableWrite(path, { version: 1, tripped_at: new Date().toISOString() });
}

export function rearmEmp(path: string) {
  control(path, () => {
    if (owner(path)) throw new Error('Stop Nebuchadnezzar before rearming the EMP. Rearm never resets a running daemon.');
    if (exists(path)) unlinkSync(path);
    if (exists(`${path}.running`)) unlinkSync(`${path}.running`);
  });
}

/** Persistent latch plus an in-memory latch; deleting the file never rearms a live process. */
export class EmergencyCircuit {
  private tripped = false;
  private identity = { pid: process.pid, nonce: randomUUID() };
  private monitor?: NodeJS.Timeout;
  private onTrip?: () => void;
  private registered = false;

  constructor(readonly path: string) {}

  start(onTrip: () => void) {
    control(this.path, () => {
      if (exists(this.path)) throw new Error(`Neb EMP is latched (${this.path}). Stop the daemon, run neb --rearm with the same backend/token/EMP path, then restart.`);
      if (owner(this.path)) throw new Error('A Neb daemon already owns this EMP path; use separate token/EMP paths for independent sessions.');
      durableWrite(`${this.path}.running`, this.identity);
      this.registered = true;
    });
    this.onTrip = onTrip;
    this.monitor = setInterval(() => {
      try { this.assertSafe(); } catch { /* assertSafe already trips the local breaker. */ }
    }, 100);
    this.monitor.unref();
  }

  assertSafe() {
    let blocked = this.tripped;
    try { blocked ||= exists(this.path); } catch { blocked = true; }
    if (!blocked) return;
    if (!this.tripped) { this.tripped = true; this.onTrip?.(); }
    throw new ApiError('permission_denied', 'Neb EMP is latched; remote access is severed until local rearm and restart.', { feature: 'neb.emp' });
  }

  close() {
    clearInterval(this.monitor);
    if (!this.registered) return;
    // Old cleanup cannot unlink a newer process's owner marker.
    try {
      const saved = JSON.parse(readFileSync(`${this.path}.running`, 'utf8')) as Owner;
      if (saved.pid === this.identity.pid && saved.nonce === this.identity.nonce) unlinkSync(`${this.path}.running`);
    } catch { /* A stale marker is recoverable only after its process is gone. */ }
    this.registered = false;
  }
}
