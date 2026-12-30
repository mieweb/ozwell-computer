import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { DeviceStore, openRegistryDatabase } from '../src/device-store.ts';
import { importSnapshot, readSnapshot } from '../src/migrate-registry.ts';

it('preserves pilot identities, generations and revocations while leaving pending credentials and routes behind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-migrate-'));
  const from = join(dir, 'snapshot.sqlite'), to = join(dir, 'target.sqlite');
  try {
    const store = await DeviceStore.open(from);
    const owner = await store.resolveOidcOwner('https://identity.test', 'Alice');
    const enroll = async () => store.enroll((await store.issueEnrollment(owner)).token,
      generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'Test device');
    const active = await enroll(), revoked = await enroll();
    await store.revoke(owner, revoked.device_id);
    const generation = await store.connect(active.device_id, 'old');
    const { token } = await store.issueEnrollment(owner);
    await store.putSession('browser', 42, Date.now() + 60_000);
    await store.close();

    const pilot = new DatabaseSync(from);
    pilot.exec('CREATE TABLE device_schema (version INTEGER PRIMARY KEY); INSERT INTO device_schema VALUES (1)');
    pilot.exec('CREATE TABLE managed_devices (retired INTEGER); UPDATE oidc_owners SET operator_linked=1');
    pilot.close();
    const original = await readFile(from);
    const snapshot = readSnapshot(from);
    expect(await readFile(from)).toEqual(original);
    expect(await readdir(dir)).toEqual(['snapshot.sqlite']);
    const db = await openRegistryDatabase(to);
    try {
      const duplicate = { ...snapshot, oidc_owners: [...snapshot.oidc_owners, ...snapshot.oidc_owners] };
      await expect(importSnapshot(duplicate, db)).rejects.toThrow();
      await importSnapshot(snapshot, db); // prior failed write left no partial state
      await expect(importSnapshot(snapshot, db)).rejects.toThrow(/empty/);
    } finally { await db.close(); }

    const target = await DeviceStore.open(to);
    try {
      expect(await target.resolveOidcOwner('https://identity.test', 'Alice')).toBe(owner);
      await expect(target.connect(revoked.device_id)).rejects.toMatchObject({ statusCode: 403 });
      expect(await target.get(active.device_id)).toMatchObject({ public_key: active.public_key, generation, node_id: null });
      expect(await target.connect(active.device_id)).toBe(generation + 1);
      expect(await target.hasPendingEnrollment(token)).toBe(false);
      expect(await target.getSession('browser')).toBeUndefined();
    } finally { await target.close(); }
    const managed = new DatabaseSync(from);
    managed.exec('INSERT INTO managed_devices VALUES (0)');
    managed.close();
    expect(() => readSnapshot(from)).toThrow(/managed allocations/);
    await expect(DeviceStore.open(from)).rejects.toThrow(/managed allocations/);
    const retired = new DatabaseSync(from);
    retired.exec('UPDATE managed_devices SET retired=1');
    retired.close();
    const reopened = await DeviceStore.open(from);
    try { expect(await reopened.hasPendingEnrollment(token)).toBe(true); }
    finally { await reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
