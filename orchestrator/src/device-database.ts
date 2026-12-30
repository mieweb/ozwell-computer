import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

type Bind = string | number | null;
export interface Sql {
  rows<T>(sql: string, ...args: Bind[]): Promise<T[]>;
  run(sql: string, ...args: Bind[]): Promise<number>;
  ignoreConflict(key: string): string;
}

export interface DeviceDatabase {
  use<T>(work: (sql: Sql) => Promise<T>, transaction?: boolean): Promise<T>;
  close(): Promise<void>;
}

function localPath(url: string) {
  if (!url) {
    const home = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
      : process.env.XDG_DATA_HOME || process.env.LOCALAPPDATA || join(homedir(), '.local', 'share');
    return join(process.env.ORCHESTRATOR_DATA_DIR || join(home, 'ozwell-orchestrator'), 'orchestrator.sqlite');
  }
  if (url === ':memory:' || isAbsolute(url)) return url;
  if (!/^sqlite:\/\/\//.test(url) || /[?#]/.test(url)) throw new Error('Expected an absolute sqlite:/// database URL');
  return fileURLToPath(url.replace(/^sqlite:/, 'file:'));
}

export async function openDatabase(url: string): Promise<DeviceDatabase> {
  const path = localPath(url);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    if (path !== ':memory:') chmodSync(path, 0o600);
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  } catch (error) { db.close(); throw error; }
  const sql: Sql = {
    async rows<T>(query: string, ...args: Bind[]) { return db.prepare(query).all(...args) as T[]; },
    async run(query, ...args) { return Number(db.prepare(query).run(...args).changes); },
    ignoreConflict: () => 'ON CONFLICT DO NOTHING',
  };
  // Keep reads and other requests out of the connection while an async transaction is open.
  let idle = Promise.resolve();
  return {
    use(work, transaction) {
      const op = idle.then(async () => {
        if (!transaction) return work(sql);
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = await work(sql);
          db.exec('COMMIT');
          return result;
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      });
      idle = op.then(() => {}, () => {});
      return op;
    },
    async close() { await idle; db.close(); },
  };
}
