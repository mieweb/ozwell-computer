import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

type Bind = string | number | null;
export interface Sql {
  readonly forUpdate?: string; // BEGIN IMMEDIATE already locks SQLite writers.
  rows<T>(sql: string, ...args: Bind[]): Promise<T[]>;
  run(sql: string, ...args: Bind[]): Promise<number>;
  ignoreConflict(key: string): string;
}

export interface DeviceDatabase {
  use<T>(work: (sql: Sql) => Promise<T>, transaction?: boolean | 'schema'): Promise<T>;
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

export function hasManagedAllocations(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='managed_devices'").get()
    && !!db.prepare('SELECT 1 FROM managed_devices WHERE retired=0 LIMIT 1').get();
}

export async function openDatabase(url: string): Promise<DeviceDatabase> {
  if (/^(postgres(ql)?|mysql|mariadb):\/\//.test(url)) {
    const uri = URL.parse(url);
    if (!uri?.hostname || uri.pathname.length <= 1) throw new Error('Expected a database host and name');
    return uri.protocol.startsWith('postgres') ? openPostgres(url) : openChimera(url);
  }
  const path = localPath(url);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    if (hasManagedAllocations(db)) throw new Error('This SQLite registry has active managed allocations. Migrate their provider bindings first.');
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

async function openPostgres(url: string): Promise<DeviceDatabase> {
  const { default: postgres } = await import('postgres');
  const pool = postgres(url, { types: { int8: { from: [20], parse: Number } }, onnotice() {} });
  // All query text is static registry SQL. Only the placeholder syntax changes.
  function pg(query: string) {
    let i = 0;
    return query.replace(/\?/g, () => '$' + ++i);
  }
  function sql(client: Pick<typeof pool, 'unsafe'>): Sql {
    return {
      async rows<T>(query: string, ...args: Bind[]) { return [...await client.unsafe<T[]>(pg(query), args)]; },
      async run(query, ...args) { return (await client.unsafe(pg(query), args)).count; },
      forUpdate: ' FOR UPDATE',
      ignoreConflict: () => 'ON CONFLICT DO NOTHING',
    };
  }
  return {
    async use(work, transaction) {
      if (!transaction) {
        // Lease before work samples the clock, just as the other adapters do.
        const connection = await pool.reserve();
        try { return await work(sql(connection)); } finally { connection.release(); }
      }
      return pool.begin(async connection => {
        // Concurrent CREATE TABLE IF NOT EXISTS on an empty PostgreSQL database can race.
        if (transaction === 'schema') await connection`SELECT pg_advisory_xact_lock(1768330059)`;
        return work(sql(connection));
      });
    },
    // A cancelled device lookup can still hold a connection during shutdown.
    close: () => pool.end({ timeout: 5 }),
  };
}

// Use ChimeraDB's MariaDB listener. Keep identities case- and whitespace-sensitive,
// and return the count of rows matched even if two heartbeats share a millisecond.
async function openChimera(url: string): Promise<DeviceDatabase> {
  const { createPool } = await import('mariadb');
  const uri = new URL(url.replace(/^mysql:/, 'mariadb:'));
  // The connector decodes %20 but treats + literally. Preserve the original option bytes.
  uri.search += (uri.search ? '&' : '?') + 'bigIntAsNumber=true&checkNumberRange=true&foundRows=true';
  const pool = createPool(uri.href);
  return {
    async use(work, transaction) {
      const connection = await pool.getConnection();
      try {
        if (transaction === true) {
          // Enrollment must see a concurrent insert after waiting on its unique key.
          await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
          await connection.beginTransaction();
        }
        const result = await work({
          rows<T>(query: string, ...args: Bind[]) { return connection.query<T[]>(query, args); },
          async run(query, ...args) {
            if (query.startsWith('CREATE TABLE')) {
              query = query.replace(/\bTEXT\b/g, 'MEDIUMTEXT') + ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_nopad_bin';
            }
            return (await connection.query(query, args)).affectedRows;
          },
          forUpdate: ' FOR UPDATE',
          ignoreConflict: key => `ON DUPLICATE KEY UPDATE ${key}=${key}`,
        });
        if (transaction === true) await connection.commit();
        return result;
      } catch (error) {
        if (transaction === true) await connection.rollback();
        throw error;
      } finally { await connection.release(); }
    },
    close: () => pool.end(),
  };
}
