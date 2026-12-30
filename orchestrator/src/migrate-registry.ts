// Offline import only. Never read or change the running service's database.
import { existsSync, lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DeviceDatabase } from './device-database.ts';
import { devicePublicKey, openRegistryDatabase } from './device-store.ts';

const tables = ['devices', 'oidc_owners'] as const;
const columns = {
  devices: ['device_id', 'owner', 'name', 'public_key', 'key_fingerprint', 'created_at', 'last_seen', 'generation', 'revoked_at'],
  oidc_owners: ['issuer', 'subject', 'owner', 'operator_linked'],
};
type Row = Record<string, string | number | null>;
type Snapshot = Record<typeof tables[number], Row[]>;
class MigrationError extends Error {}

export function readSnapshot(file: string): Snapshot {
  if (!isAbsolute(file) || !lstatSync(file).isFile() || ['-wal', '-shm', '-journal'].some(suffix => existsSync(file + suffix)))
    throw new MigrationError('Use an absolute path to a standalone SQLite backup without sidecar files');
  const url = pathToFileURL(file);
  url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url.href, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new MigrationError('SQLite integrity check failed');
    const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (has('device_schema') && db.prepare('SELECT version FROM device_schema').get()?.version !== 1)
      throw new MigrationError('Unknown SQLite device registry version');
    if (has('managed_devices') && db.prepare('SELECT 1 FROM managed_devices WHERE retired=0 LIMIT 1').get())
      throw new MigrationError('This registry includes managed allocations. Migrate their provider bindings separately first.');
    const snapshot: Snapshot = { devices: [], oidc_owners: [] };
    for (const table of tables) {
      snapshot[table] = db.prepare(`SELECT ${columns[table]} FROM ${table}`).all() as Row[];
    }
    for (const row of snapshot.devices) {
      const key = devicePublicKey(String(row.public_key));
      if (key.pem !== row.public_key || key.fingerprint !== row.key_fingerprint) throw new MigrationError('Device public key mismatch');
    }
    return snapshot;
  } finally { db.close(); }
}

/** Compare every field in a deterministic column order, independent of database collation. */
export async function importSnapshot(snapshot: Snapshot, db: DeviceDatabase) {
  await db.use(async sql => {
    for (const table of [...tables, 'device_enrollments', 'browser_sessions', 'device_routes']) {
      if ((await sql.rows(`SELECT 1 FROM ${table} LIMIT 1`)).length) throw new MigrationError('Destination registry must be empty');
    }
    for (const table of tables) {
      const fields = columns[table];
      const values = (row: Row) => fields.map(key => row[key]);
      const insert = `INSERT INTO ${table} (${fields}) VALUES (${fields.map(() => '?')})`;
      for (const row of snapshot[table]) await sql.run(insert, ...values(row));
      const actual = await sql.rows<Row>(`SELECT ${fields} FROM ${table}`);
      const canonical = (rows: Row[]) => rows.map(row => JSON.stringify(values(row))).sort();
      if (JSON.stringify(canonical(actual)) !== JSON.stringify(canonical(snapshot[table])))
        throw new MigrationError('Destination verification failed');
    }
  }, true);
}

async function main([file, mode, ...extra]: string[]) {
  if (!file || extra.length || (mode && mode !== '--apply'))
    throw new MigrationError('Usage: node src/migrate-registry.ts /absolute/path/to/snapshot.sqlite [--apply]');
  const snapshot = readSnapshot(file);
  console.log('Source verified', { devices: snapshot.devices.length, owners: snapshot.oidc_owners.length,
    revoked: snapshot.devices.filter(d => d.revoked_at !== null).length });
  if (!mode) return console.log('Dry run complete. Supply --apply to import into the empty registry at DATABASE_URL.');
  const url = process.env.DATABASE_URL;
  if (!url || !/^(postgres(ql)?|mysql|mariadb):\/\//.test(url)) throw new MigrationError('Set DATABASE_URL to PostgreSQL or ChimeraDB');
  const db = await openRegistryDatabase(url);
  try { await importSnapshot(snapshot, db); } finally { await db.close(); }
  console.log('Committed and verified all device registrations and sign-in mappings.');
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch(error => {
    // Driver diagnostics may contain connection credentials or bound parameters.
    console.error(error instanceof MigrationError ? error.message : 'Migration failed. Check the SQLite snapshot, schema and destination settings.');
    process.exitCode = 1;
  });
}
