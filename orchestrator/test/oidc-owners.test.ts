import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deviceAdmin } from '../src/device-admin.ts';
import { DeviceStore } from '../src/device-store.ts';

const issuer = 'https://auth.example/application/o/orchestrator/';
const subject = 'stable-subject';
let directory: string;
let path: string;
let store: DeviceStore;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ozwell-oidc-'));
  path = join(directory, 'device registry.sqlite');
  store = new DeviceStore(path);
});
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });

function link(user: string, iss = issuer, sub = subject, database = path) {
  return deviceAdmin(['link-oidc', '--database', database, '--user', user, '--issuer', iss, '--subject', sub], () => {});
}

function register(owner: string) {
  const { token } = store.issueEnrollment(owner);
  const pem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return store.enroll(token, pem, 'device');
}

describe('OIDC owners', () => {
  it('keeps exact issuer/subject pairs distinct from each other and legacy IDs across restarts', () => {
    register(subject);
    const owner = store.resolveOidcOwner(issuer, subject);
    expect(owner).not.toBe(subject);
    expect(store.list(owner)).toEqual([]);
    expect(store.resolveOidcOwner(issuer.slice(0, -1), subject)).not.toBe(owner);
    expect(store.resolveOidcOwner(issuer, subject.toUpperCase())).not.toBe(owner);
    store.close();
    store = new DeviceStore(path);
    expect(store.resolveOidcOwner(issuer, subject)).toBe(owner);
  });

  it('binds a verified identity directly to a legacy owner without changing existing device records', async () => {
    const original = register('legacy');
    // An on-disk registry created by an older Orchestrator has no OIDC table.
    const db = new DatabaseSync(path);
    db.exec('DROP TABLE oidc_owners');
    db.close();
    await link('legacy');
    await link('legacy');
    expect(store.resolveOidcOwner(issuer, subject)).toBe('legacy');
    expect(store.owned('legacy', original.device_id)).toEqual(original);
    await expect(link('different')).rejects.toThrow(/already linked/);
    await expect(link('legacy', 'https://other.example/', subject)).rejects.toThrow(/already linked/);
    expect(store.resolveOidcOwner(issuer, subject)).toBe('legacy');
    expect(store.list(store.resolveOidcOwner('https://other.example/', subject))).toEqual([]);
  });

  it('allows an explicit link after login only while the generated owner is unused', async () => {
    const emptyOwner = store.resolveOidcOwner(issuer, subject);
    await link('legacy');
    expect(store.resolveOidcOwner(issuer, subject)).toBe('legacy');
    expect(emptyOwner).not.toBe('legacy');

    const pendingOwner = store.resolveOidcOwner(issuer, 'pending');
    store.issueEnrollment(pendingOwner);
    await expect(link('legacy-pending', issuer, 'pending')).rejects.toThrow(/pending enrollment/);
    expect(store.resolveOidcOwner(issuer, 'pending')).toBe(pendingOwner);

    const activeOwner = store.resolveOidcOwner(issuer, 'active');
    const active = register(activeOwner);
    store.revoke(activeOwner, active.device_id);
    await expect(link('legacy-active', issuer, 'active')).rejects.toThrow(/already has a device/);
    expect(store.resolveOidcOwner(issuer, 'active')).toBe(activeOwner);
    await expect(link(activeOwner, issuer, 'other')).rejects.toThrow(/already linked/);
  });

  it('requires an existing, explicit local registry and rejects remote CLI options', async () => {
    const missing = join(directory, 'missing.sqlite');
    await expect(link('legacy', issuer, subject, missing)).rejects.toThrow();
    expect(existsSync(missing)).toBe(false);
    await expect(link('legacy', issuer, subject, 'relative.sqlite')).rejects.toThrow(/absolute path/);
    const unrelated = join(directory, 'other.sqlite');
    const db = new DatabaseSync(unrelated);
    db.exec('CREATE TABLE other (id INTEGER)');
    chmodSync(unrelated, 0o600);
    try {
      await expect(link('legacy', issuer, subject, unrelated)).rejects.toThrow();
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([{ name: 'other' }]);
    } finally { db.close(); }

    if (process.platform !== 'win32') {
      const symlink = join(directory, 'symlink.sqlite');
      symlinkSync(path, symlink);
      await expect(link('legacy', issuer, subject, symlink)).rejects.toThrow(/regular file/);
    }
    await expect(deviceAdmin(['link-oidc', '--url', 'https://example.com', '--database', path,
      '--issuer', issuer, '--subject', subject, '--user', 'legacy'])).rejects.toThrow(/exactly/);
    await expect(link('legacy', 'http://other.example/')).rejects.toThrow(/HTTPS/);
    expect(store.resolveOidcOwner(issuer, subject)).not.toBe('legacy');
  });
});
