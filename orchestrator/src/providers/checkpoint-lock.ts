// Local SQLite locks survive controller restarts and are released by the OS on exit.
// Never unlink a lock file while controllers may still hold its inode.
import { DatabaseSync } from 'node:sqlite';
import { mkdir, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { validId } from './types.ts';

export class CheckpointLock {
  readonly directory: string;
  constructor(directory: string) { this.directory = directory; }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (key !== 'registry' && !(key.startsWith('guest-') && validId(key.slice('guest-'.length)))) {
      throw new Error('invalid checkpoint lock key');
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, key + '.sqlite');
    const db = new DatabaseSync(path);
    try {
      await chmod(path, 0o600);
      db.exec('PRAGMA busy_timeout=0');
      const deadline = Date.now() + 120_000;
      for (;;) {
        try { db.exec('BEGIN IMMEDIATE'); break; }
        catch (error) {
          if (!/database is (?:locked|busy)/i.test(String(error)) || Date.now() >= deadline) throw error;
          await sleep(50);
        }
      }
      return await fn();
    } finally {
      db.close(); // Rolls back the empty transaction and releases the lock.
    }
  }
}
