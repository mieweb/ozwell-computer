import { createHash, createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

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
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

const oidcSchema = `
  CREATE TABLE IF NOT EXISTS oidc_owners (
    issuer TEXT NOT NULL, subject TEXT NOT NULL, owner TEXT NOT NULL UNIQUE,
    operator_linked INTEGER NOT NULL DEFAULT 0 CHECK (operator_linked IN (0, 1)),
    PRIMARY KEY (issuer, subject)
  )`;

export function validateOidcIdentity(issuer: string, subject: string) {
  const url = URL.parse(issuer);
  if (!url || !/^https:\/\/[^/]/i.test(issuer) || url.username || url.password || /[\s?#\\\x00-\x1f\x7f]/u.test(issuer))
    throw new DeviceError('invalid_request', 'issuer must be the exact HTTPS issuer URL without credentials, query or fragment');
  if (!subject || subject.length > 255 || /[^\x20-\x7e]/.test(subject))
    throw new DeviceError('invalid_request', 'subject must contain 1 to 255 printable ASCII characters');
}

/** Run locally against an existing registry after the operator verifies both identities. */
export function linkOidcOwner(databasePath: string, issuer: string, subject: string, owner: string) {
  validateOidcIdentity(issuer, subject);
  if (!owner || owner.length > 256 || owner !== owner.trim() || /[\x00-\x1f\x7f]/.test(owner))
    throw new DeviceError('invalid_request', 'user must be an exact legacy owner ID');
  if (!isAbsolute(databasePath)) throw new Error('database must be an absolute path to an existing device registry');
  const file = lstatSync(databasePath);
  if (!file.isFile() || (process.platform !== 'win32' && (file.mode & 0o077) !== 0))
    throw new Error('database must be a private regular file (mode 0600)');
  const url = pathToFileURL(databasePath);
  url.searchParams.set('mode', 'rw');
  const db = new DatabaseSync(url.href);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    if (!db.prepare('SELECT 1 FROM device_schema WHERE version = 1').get())
      throw new Error('database is not a supported device registry');
    db.exec(oidcSchema);
    const binding = db.prepare('SELECT owner, operator_linked FROM oidc_owners WHERE issuer = ? AND subject = ?')
      .get(issuer, subject) as { owner: string; operator_linked: number } | undefined;
    if (binding?.owner !== owner) {
      if (binding?.operator_linked || db.prepare('SELECT 1 FROM oidc_owners WHERE owner = ?').get(owner))
        throw new DeviceError('conflict', 'the identity or owner is already linked to a different account', 409);
      if (binding && db.prepare(`SELECT 1 FROM devices WHERE owner = ?
          UNION ALL SELECT 1 FROM device_enrollments WHERE owner = ? AND consumed_at IS NULL AND expires_at > ? LIMIT 1`)
        .get(binding.owner, binding.owner, Date.now()))
        throw new DeviceError('conflict', 'the new OIDC owner already has a device or pending enrollment', 409);
    }
    db.prepare(`INSERT INTO oidc_owners (issuer, subject, owner, operator_linked) VALUES (?, ?, ?, 1)
      ON CONFLICT (issuer, subject) DO UPDATE SET owner = excluded.owner, operator_linked = 1`).run(issuer, subject, owner);
    db.exec('COMMIT');
  } finally {
    // Closing also rolls back an incomplete transaction.
    db.close();
  }
}

/** Canonical Ed25519 SPKI key; accepting other algorithms would weaken the handshake contract. */
export function devicePublicKey(value: string): { pem: string; fingerprint: string } {
  try {
    const key = createPublicKey(value);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('expected Ed25519');
    const pem = key.export({ type: 'spki', format: 'pem' }).toString();
    return { pem, fingerprint: digest(pem) };
  } catch {
    throw new DeviceError('invalid_request', 'public_key must be an Ed25519 public key in PEM format');
  }
}

/** Pilot SQLite registry. Provider allocations remain in their provider; this owns registered devices only. */
export class DeviceStore {
  private readonly db: DatabaseSync;
  readonly path: string;
  private readonly now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.path = path;
    this.now = now;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_schema (version INTEGER PRIMARY KEY CHECK (version = 1));
      INSERT OR IGNORE INTO device_schema VALUES (1);
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
        public_key TEXT NOT NULL UNIQUE, key_fingerprint TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_seen INTEGER, generation INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER, status_json TEXT
      );
      CREATE TABLE IF NOT EXISTS device_enrollments (
        token_hash TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS devices_owner ON devices(owner);
      ${oidcSchema};
    `);
  }

  close() { this.db.close(); }

  resolveOidcOwner(issuer: string, subject: string): string {
    validateOidcIdentity(issuer, subject);
    const find = this.db.prepare('SELECT owner FROM oidc_owners WHERE issuer = ? AND subject = ?');
    let binding = find.get(issuer, subject);
    while (!binding) {
      const owner = `oidc-${randomUUID()}`;
      this.db.prepare(`INSERT INTO oidc_owners (issuer, subject, owner)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM devices WHERE owner = ?)
          AND NOT EXISTS (SELECT 1 FROM device_enrollments WHERE owner = ?) ON CONFLICT DO NOTHING`)
        .run(issuer, subject, owner, owner, owner);
      binding = find.get(issuer, subject);
    }
    return binding.owner as string;
  }

  issueEnrollment(owner: string, ttlMs = 5 * 60_000) {
    if (!owner) throw new DeviceError('invalid_request', 'an authenticated owner is required');
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 15 * 60_000)
      throw new DeviceError('invalid_request', 'ttl_ms must be between 1000 and 900000');
    const token = randomBytes(32).toString('base64url');
    const expires_at = this.now() + ttlMs;
    this.db.prepare('DELETE FROM device_enrollments WHERE expires_at <= ?').run(this.now());
    this.db.prepare('INSERT INTO device_enrollments(token_hash, owner, expires_at) VALUES (?, ?, ?)').run(digest(token), owner, expires_at);
    return { token, expires_at };
  }

  hasPendingEnrollment(token: string): boolean {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    return Boolean(this.db.prepare('SELECT 1 FROM device_enrollments WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ?')
      .get(digest(token), this.now()));
  }

  enroll(token: string, publicKey: string, name: string): DeviceRecord {
    const key = devicePublicKey(publicKey);
    if (!name.trim() || name.length > 128) throw new DeviceError('invalid_request', 'name must contain 1 to 128 characters');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const enrollment = this.db.prepare('SELECT owner FROM device_enrollments WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ?').get(digest(token), this.now()) as { owner: string } | undefined;
      if (!enrollment) throw new DeviceError('unauthenticated', 'invalid, expired or already used enrollment credential', 401);
      const existing = this.db.prepare('SELECT * FROM devices WHERE public_key = ?').get(key.pem) as unknown as DeviceRecord | undefined;
      if (existing && (existing.owner !== enrollment.owner || existing.revoked_at !== null))
        throw new DeviceError('permission_denied', 'this key is already registered or revoked', 403);
      const id = existing?.device_id ?? `dev-${randomUUID()}`;
      if (!existing) this.db.prepare('INSERT INTO devices(device_id, owner, name, public_key, key_fingerprint, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, enrollment.owner, name.trim(), key.pem, key.fingerprint, this.now());
      this.db.prepare('UPDATE device_enrollments SET consumed_at = ? WHERE token_hash = ?').run(this.now(), digest(token));
      this.db.exec('COMMIT');
      return this.get(id)!;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  get(id: string): DeviceRecord | undefined {
    return this.db.prepare('SELECT * FROM devices WHERE device_id = ?').get(id) as unknown as DeviceRecord | undefined;
  }

  owned(owner: string, id: string): DeviceRecord {
    const device = this.get(id);
    if (!device || device.owner !== owner) throw new DeviceError('target_unavailable', 'device not found', 404);
    return device;
  }

  list(owner: string): DeviceRecord[] {
    return this.db.prepare('SELECT * FROM devices WHERE owner = ? ORDER BY created_at, device_id').all(owner) as unknown as DeviceRecord[];
  }

  connect(id: string): number {
    const row = this.db.prepare('UPDATE devices SET generation = generation + 1, last_seen = ? WHERE device_id = ? AND revoked_at IS NULL RETURNING generation')
      .get(this.now(), id) as { generation: number } | undefined;
    if (!row) throw new DeviceError('permission_denied', 'device registration is revoked', 403);
    return row.generation;
  }

  status(id: string, generation: number, status: unknown) {
    this.db.prepare('UPDATE devices SET status_json = ?, last_seen = ? WHERE device_id = ? AND generation = ? AND revoked_at IS NULL')
      .run(JSON.stringify(status), this.now(), id, generation);
  }

  revoke(owner: string, id: string) {
    this.owned(owner, id);
    this.db.prepare('UPDATE devices SET revoked_at = COALESCE(revoked_at, ?), generation = generation + 1 WHERE device_id = ?').run(this.now(), id);
  }
}
