import { createHash, createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { openDatabase, type DeviceDatabase, type Sql } from './device-database.ts';

export class DeviceError extends Error {
  readonly reason: string;
  readonly statusCode: number;
  constructor(reason: string, message: string, statusCode = 400) { super(message); this.reason = reason; this.statusCode = statusCode; }
}

export interface DeviceRecord {
  device_id: string;
  owner: string;
  name: string;
  public_key: string;
  key_fingerprint: string;
  created_at: number;
  last_seen: number | null;
  generation: number;
  revoked_at: number | null;
  status_json: string | null;
  node_id: string | null;
  route_expires_at: number | null;
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export function devicePublicKey(value: string) {
  try {
    const key = createPublicKey(value);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error();
    const pem = key.export({ type: 'spki', format: 'pem' }).toString();
    return { pem, fingerprint: hash(pem) };
  } catch { throw new DeviceError('invalid_request', 'public_key must be an Ed25519 public key in PEM format'); }
}

// Keep existing SQLite registrations intact. A route is only valid for its connection generation.
const schema = [
  `CREATE TABLE IF NOT EXISTS devices (
    device_id VARCHAR(64) PRIMARY KEY, owner VARCHAR(256) NOT NULL, name VARCHAR(128) NOT NULL,
    public_key VARCHAR(256) NOT NULL UNIQUE, key_fingerprint VARCHAR(64) NOT NULL, created_at BIGINT NOT NULL,
    last_seen BIGINT, generation BIGINT NOT NULL DEFAULT 0, revoked_at BIGINT, status_json TEXT)`,
  'CREATE INDEX IF NOT EXISTS devices_owner ON devices(owner)',
  `CREATE TABLE IF NOT EXISTS device_enrollments (
    token_hash VARCHAR(64) PRIMARY KEY, owner VARCHAR(256) NOT NULL, expires_at BIGINT NOT NULL, consumed_at BIGINT)`,
  `CREATE TABLE IF NOT EXISTS oidc_owners (
    issuer VARCHAR(512) NOT NULL, subject VARCHAR(255) NOT NULL, owner VARCHAR(256) NOT NULL UNIQUE,
    operator_linked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (issuer, subject))`,
  `CREATE TABLE IF NOT EXISTS device_routes (
    device_id VARCHAR(64) PRIMARY KEY, generation BIGINT NOT NULL, node_id VARCHAR(256) NOT NULL, route_expires_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS browser_sessions (
    id_hash VARCHAR(64) PRIMARY KEY, payload TEXT NOT NULL, expires_at BIGINT NOT NULL)`,
];
const inventory = `SELECT d.*, r.node_id, r.route_expires_at FROM devices d LEFT JOIN device_routes r
  ON d.device_id = r.device_id AND d.generation = r.generation AND r.route_expires_at > ?`;
const routeTtl = 45_000;

export async function openRegistryDatabase(url: string) {
  const db = await openDatabase(url);
  try {
    await db.use(async sql => { for (const query of schema) await sql.run(query); }, 'schema');
    return db;
  } catch (error) { await db.close(); throw error; }
}

export class DeviceStore {
  private readonly db: DeviceDatabase;
  private readonly now: () => number;
  private constructor(db: DeviceDatabase, now: () => number) { this.db = db; this.now = now; }

  static async open(url = process.env.DATABASE_URL || '', now = Date.now) {
    return new DeviceStore(await openRegistryDatabase(url), now);
  }

  close() { return this.db.close(); }

  async resolveOidcOwner(issuer: string, subject: string): Promise<string> {
    if (!/^https:\/\/[^/]/i.test(issuer) || issuer.length > 512 || /[\s?#\\]/u.test(issuer) || !URL.canParse(issuer)
      || !/^[\x20-\x7e]{1,255}$/.test(subject)) throw new DeviceError('invalid_request', 'Invalid OIDC identity');
    const url = new URL(issuer);
    if (url.username || url.password) throw new DeviceError('invalid_request', 'Invalid OIDC issuer');
    return this.db.use(async sql => {
      const find = async () => (await sql.rows<{ owner: string }>('SELECT owner FROM oidc_owners WHERE issuer=? AND subject=?', issuer, subject))[0];
      const found = await find();
      if (found) return found.owner;
      await sql.run(`INSERT INTO oidc_owners (issuer, subject, owner) VALUES (?, ?, ?) ${sql.ignoreConflict('owner')}`,
        issuer, subject, 'oidc-' + randomUUID());
      return (await find()).owner;
    });
  }

  async issueEnrollment(owner: string, ttlMs = 300_000) {
    if (!owner || owner.length > 256 || !Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 900_000)
      throw new DeviceError('invalid_request', 'Expected an authenticated owner and ttl_ms between 1000 and 900000');
    const token = randomBytes(32).toString('base64url');
    const expires_at = this.now() + ttlMs;
    await this.db.use(async sql => {
      await sql.run('DELETE FROM device_enrollments WHERE expires_at <= ?', this.now());
      await sql.run('INSERT INTO device_enrollments(token_hash, owner, expires_at) VALUES (?, ?, ?)', hash(token), owner, expires_at);
    });
    return { token, expires_at };
  }

  async hasPendingEnrollment(token: string) {
    return this.db.use(async sql => !!(await sql.rows(
      'SELECT 1 FROM device_enrollments WHERE token_hash=? AND consumed_at IS NULL AND expires_at>?', hash(token), this.now())).length);
  }

  async enroll(token: string, publicKey: string, name: string) {
    const { pem, fingerprint } = devicePublicKey(publicKey);
    if (!name.trim() || name.length > 128) throw new DeviceError('invalid_request', 'name must contain 1 to 128 characters');
    return this.db.use(async sql => {
      const key = hash(token);
      const [grant] = await sql.rows<{ owner: string; expires_at: number }>(
        'SELECT owner, expires_at FROM device_enrollments WHERE token_hash=? AND consumed_at IS NULL' + (sql.forUpdate ?? ''), key);
      const now = this.now();
      if (!grant || grant.expires_at <= now)
        throw new DeviceError('unauthenticated', 'invalid, expired or already used enrollment credential', 401);
      const { owner } = grant;
      await sql.run('UPDATE device_enrollments SET consumed_at=? WHERE token_hash=?', now, key);
      await sql.run(`INSERT INTO devices(device_id, owner, name, public_key, key_fingerprint, created_at)
        VALUES (?, ?, ?, ?, ?, ?) ${sql.ignoreConflict('public_key')}`, 'dev-' + randomUUID(), owner, name.trim(), pem, fingerprint, now);
      const [device] = await sql.rows<DeviceRecord>(inventory + ' WHERE d.public_key=?', now, pem);
      if (!device || device.owner !== owner || device.revoked_at !== null)
        throw new DeviceError('permission_denied', 'this key is already registered or revoked', 403);
      return device;
    }, true);
  }

  async get(id: string): Promise<DeviceRecord | undefined> {
    return this.db.use(async sql => (await sql.rows<DeviceRecord>(inventory + ' WHERE d.device_id=?', this.now(), id))[0]);
  }

  async owned(owner: string, id: string) {
    const device = await this.get(id);
    if (!device || device.owner !== owner) throw new DeviceError('target_unavailable', 'device not found', 404);
    return device;
  }

  async list(owner: string) {
    return this.db.use(sql => sql.rows<DeviceRecord>(inventory + ' WHERE d.owner=? ORDER BY d.created_at, d.device_id', this.now(), owner));
  }

  async connect(id: string, node = 'local', assertOpen?: () => void) {
    return this.db.use(async sql => {
      assertOpen?.();
      const now = this.now();
      if (!await sql.run('UPDATE devices SET generation=generation+1, last_seen=? WHERE device_id=? AND revoked_at IS NULL', now, id))
        throw new DeviceError('permission_denied', 'device registration is revoked', 403);
      const [{ generation }] = await sql.rows<{ generation: number }>('SELECT generation FROM devices WHERE device_id=?', id);
      await sql.run('DELETE FROM device_routes WHERE device_id=?', id);
      await sql.run('INSERT INTO device_routes VALUES (?, ?, ?, ?)', id, generation, node, now + routeTtl);
      // Roll back both the generation and route if the handshake ended during a database wait.
      assertOpen?.();
      return generation;
    }, true);
  }

  async route(id: string): Promise<{ node: string; generation: number } | undefined> {
    return this.db.use(async sql => (await sql.rows<{ node: string; generation: number }>(
      'SELECT node_id AS node, generation FROM device_routes WHERE device_id=? AND route_expires_at>?', id, this.now()))[0]);
  }

  private async renewRoute(sql: Sql, id: string, generation: number) {
    // Sample the clock after acquiring the route lock. SQLite already holds its write lock.
    const [route] = await sql.rows<{ route_expires_at: number }>(
      'SELECT route_expires_at FROM device_routes WHERE device_id=? AND generation=?' + (sql.forUpdate ?? ''), id, generation);
    const now = this.now();
    if (!route || route.route_expires_at <= now) return;
    await sql.run('UPDATE device_routes SET route_expires_at=? WHERE device_id=? AND generation=?', now + routeTtl, id, generation);
    return now;
  }

  async heartbeat(id: string, generation: number) {
    return this.db.use(async sql => (await this.renewRoute(sql, id, generation)) !== undefined, true);
  }

  async status(id: string, generation: number, status: unknown) {
    return this.db.use(async sql => {
      // Claim the device row before touching its route, matching connect and revoke.
      // A subquery in UPDATE may instead lock the route first under InnoDB.
      const device = await sql.rows('SELECT device_id FROM devices WHERE device_id=? AND generation=? AND revoked_at IS NULL'
        + (sql.forUpdate ?? ''), id, generation);
      const now = device.length ? await this.renewRoute(sql, id, generation) : undefined;
      if (now === undefined) return false;
      await sql.run('UPDATE devices SET status_json=?, last_seen=? WHERE device_id=?', JSON.stringify(status), now, id);
      return true;
    }, true);
  }

  async disconnect(id: string, generation: number) {
    await this.db.use(sql => sql.run('DELETE FROM device_routes WHERE device_id=? AND generation=?', id, generation));
  }

  async revoke(owner: string, id: string) {
    await this.db.use(async sql => {
      if (!await sql.run('UPDATE devices SET revoked_at=COALESCE(revoked_at, ?), generation=generation+1 WHERE device_id=? AND owner=?', this.now(), id, owner))
        throw new DeviceError('target_unavailable', 'device not found', 404);
      await sql.run('DELETE FROM device_routes WHERE device_id=?', id);
    }, true);
  }

  async putSession(id: string, data: unknown, expiresAt: number) {
    await this.db.use(async sql => {
      await sql.run('DELETE FROM browser_sessions WHERE expires_at<=?', this.now());
      await sql.run('INSERT INTO browser_sessions VALUES (?, ?, ?)', hash(id), JSON.stringify(data), expiresAt);
    });
  }

  async getSession<T>(id: string, consume = false): Promise<T | undefined> {
    return this.db.use(async sql => {
      const query = consume ? 'DELETE FROM browser_sessions WHERE id_hash=? AND expires_at>? RETURNING payload'
        : 'SELECT payload FROM browser_sessions WHERE id_hash=? AND expires_at>?';
      const [row] = await sql.rows<{ payload: string }>(query, hash(id), this.now());
      if (row) return JSON.parse(row.payload) as T;
    });
  }

  async deleteSession(id: string) {
    await this.db.use(sql => sql.run('DELETE FROM browser_sessions WHERE id_hash=?', hash(id)));
  }
}
