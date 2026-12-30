import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeviceStore } from '../src/device-store.ts';

const pub = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();

it('reopens a private SQLite file and never stores enrollment or session tokens verbatim', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'device-registry-'));
  const file = join(dir, 'new folder', 'registry.sqlite');
  try {
    const store = await DeviceStore.open(file);
    const { token } = await store.issueEnrollment('alice');
    const cookie = randomUUID();
    await store.putSession(cookie, { user: 'alice' }, Date.now() + 10000);
    await store.close();
    const data = await readFile(file);
    expect(data.includes(Buffer.from(token))).toBe(false);
    expect(data.includes(Buffer.from(cookie))).toBe(false);
    const reopened = await DeviceStore.open(pathToFileURL(file).href.replace(/^file:/, 'sqlite:'));
    try {
      expect(await reopened.getSession(cookie)).toEqual({ user: 'alice' });
      expect(await reopened.hasPendingEnrollment(token)).toBe(true);
    } finally { await reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('rejects an unsupported backend without treating the URL as a file', async () => {
  await expect(DeviceStore.open('unknown://127.0.0.1/registry')).rejects.toThrow();
});

// Opt-in disposable databases. Exercise the same contract from two independent pools.
const backends: [string, string][] = [['SQLite', ':memory:']];
if (process.env.TEST_POSTGRES_URL) backends.push(['PostgreSQL', process.env.TEST_POSTGRES_URL]);
if (process.env.TEST_CHIMERA_URL) backends.push(['ChimeraDB', process.env.TEST_CHIMERA_URL]);

describe.each(backends)('%s device registry', (_backend, url) => {
  let a: DeviceStore, b: DeviceStore, now: number;
  const owner = 'Owner-' + randomUUID();
  beforeEach(async () => {
    now = Date.now();
    const open = () => DeviceStore.open(url, () => now);
    if (url === ':memory:') a = b = await open();
    else [a, b] = await Promise.all([open(), open()]);
  });
  afterEach(async () => { await a.close(); if (b !== a) await b.close(); });

  it('redeems once under contention and rolls back if a key belongs to another owner', async () => {
    const { token } = await a.issueEnrollment(owner);
    const key = pub();
    const results = await Promise.allSettled([a.enroll(token, key, 'One'), b.enroll(token, key, 'Two')]);
    expect(results.filter(s => s.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(s => s.status === 'rejected')).toMatchObject({ reason: { statusCode: 401 } });
    expect(await a.hasPendingEnrollment(token)).toBe(false);
    const other = owner.toLowerCase();
    const next = await a.issueEnrollment(other);
    await expect(b.enroll(next.token, key, 'Denied')).rejects.toMatchObject({ statusCode: 403 });
    expect(await b.hasPendingEnrollment(next.token)).toBe(true);
    expect(await b.list(other)).toEqual([]);
    now += 300_001;
    await expect(a.enroll(next.token, pub(), 'Late')).rejects.toMatchObject({ statusCode: 401 });
  });

  async function expireDuringQuery<T>(expiry: number, query: () => Promise<T>) {
    const db = b['db'], use = db.use.bind(db);
    db.use = (work, transaction) => use(sql => {
      const result = work(sql); // Advance time while the first statement is in flight.
      now = expiry;
      return result;
    }, transaction);
    try { return await query(); }
    finally { db.use = use; }
  }

  it('rejects an enrollment that expires while waiting for the token row', async () => {
    const claimant = randomUUID();
    const { token, expires_at } = await a.issueEnrollment(claimant);
    const late = expireDuringQuery(expires_at, () => b.enroll(token, pub(), 'Late'));
    await expect(late).rejects.toMatchObject({ statusCode: 401 });
    expect(await a.list(claimant)).toEqual([]);
  });

  it.each([true, false])('rejects a session that expires during the query (consume=%s)', async consume => {
    const id = randomUUID(), expiry = now + 60_000;
    await a.putSession(id, { user: owner }, expiry);
    expect(await expireDuringQuery(expiry, () => b.getSession(id, consume))).toBeUndefined();
  });

  it('rejects a pairing download if the token expires during the lookup', async () => {
    const { token, expires_at } = await a.issueEnrollment(owner);
    expect(await expireDuringQuery(expires_at, () => b.hasPendingEnrollment(token))).toBe(false);
  });

  it('hides routes that expire while reading the registry', async () => {
    const { device_id: id } = await a.enroll((await a.issueEnrollment(owner)).token, pub(), 'Busy');
    const connect = async () => { await a.connect(id); return now + 45_000; };
    expect(await expireDuringQuery(await connect(), () => b.route(id))).toBeUndefined();
    const offline = { node_id: null, route_expires_at: null };
    expect(await expireDuringQuery(await connect(), () => b.owned(owner, id))).toMatchObject(offline);
    const list = await expireDuringQuery(await connect(), () => b.list(owner));
    expect(list.find(device => device.device_id === id)).toMatchObject(offline);
  });

  it('converges on one device for concurrent grants to the same owner and key', async () => {
    const key = pub();
    const first = await a.issueEnrollment(owner), second = await b.issueEnrollment(owner);
    const [one, two] = await Promise.all([a.enroll(first.token, key, 'One'), b.enroll(second.token, key, 'Two')]);
    expect(one.device_id).toBe(two.device_id);
  });

  it('only lets the current generation publish status, renew or disconnect', async () => {
    const { device_id: id } = await a.enroll((await a.issueEnrollment(owner)).token, pub(), '💻');
    const generations = await Promise.all([a.connect(id, 'a'), b.connect(id, 'b')]);
    const latest = Math.max(...generations);
    expect(latest).toBe(2);
    const node = generations[0] === latest ? 'a' : 'b';
    expect(await b.status(id, latest, { mode: 'ready' })).toBe(true);
    await b.disconnect(id, latest - 1);
    expect(await a.status(id, latest - 1, { mode: 'stale' })).toBe(false);
    expect(await a.route(id)).toEqual({ node, generation: latest });
    expect(await b.owned(owner, id)).toMatchObject({ node_id: node, status_json: '{"mode":"ready"}', name: '💻' });
    now += 30_000;
    expect(await b.heartbeat(id, latest)).toBe(true);
    now += 30_000;
    expect(await b.route(id)).toBeDefined();
    const queued = b.heartbeat(id, latest);
    now += 15_000; // The lease expires before the queued update runs.
    expect(await queued).toBe(false);
    expect(await b.route(id)).toBeUndefined();
    expect(await b.heartbeat(id, latest)).toBe(false);
    expect(await b.status(id, latest, {})).toBe(false);
    expect((await b.get(id))?.status_json).toBe('{"mode":"ready"}');
    const grant = await a.connect(id, 'new');
    await b.disconnect(id, grant);
    expect(await a.route(id)).toBeUndefined();
    expect(await a.status(id, grant, {})).toBe(false);
    await a.connect(id, 'new');
    await expect(b.revoke('someone-else', id)).rejects.toMatchObject({ statusCode: 404 });
    await b.revoke(owner, id);
    expect(await a.route(id)).toBeUndefined();
    await expect(a.connect(id, 'gone')).rejects.toMatchObject({ statusCode: 403 });
  });

  it('does not deadlock a new heartbeat against superseded publishers', async () => {
    const { device_id: id } = await a.enroll((await a.issueEnrollment(owner)).token, pub(), 'Shared');
    const runs = await Promise.all([a, b, a, b].map((store, index) => store.connect(id, 'node-' + index)));
    const live = Math.max(...runs);
    const results = await Promise.all(runs.map((generation, index) => (index % 2 ? a : b).status(id, generation, { generation })));
    expect(results).toEqual(runs.map(generation => generation === live));
    expect((await a.get(id))?.status_json).toBe(JSON.stringify({ generation: live }));
  });

  it.each([['status', 'devices'], ['status', 'device_routes'], ['heartbeat', 'device_routes']])(
    'rejects %s when the lease expires while waiting for the %s row', async (operation, table) => {
      const { device_id: id } = await a.enroll((await a.issueEnrollment(owner)).token, pub(), 'Busy');
      const generation = await a.connect(id);
      now += 30_000;
      const expiry = now + 15_000;
      const wait = (query: string) => { if (query.includes(' ' + table + ' ')) now = expiry; };
      const db = b['db'], use = db.use.bind(db);
      db.use = (work, transaction) => use(sql => work({
        ...sql,
        rows(query, ...args) { wait(query); return sql.rows(query, ...args); },
        run(query, ...args) { wait(query); return sql.run(query, ...args); },
      }), transaction);
      try {
        const renewed = operation === 'status' ? b.status(id, generation, { mode: 'late' }) : b.heartbeat(id, generation);
        expect(await renewed).toBe(false);
      } finally { db.use = use; }
      expect(await a.route(id)).toBeUndefined();
      expect((await a.get(id))?.status_json).toBeNull();
    });

  it('shares sign-in mappings, consumes a login flow once and expires the session', async () => {
    const login = (store: DeviceStore, subject = owner) => store.resolveOidcOwner('https://identity.test', subject);
    const [first, second] = await Promise.all([login(a), login(b)]);
    expect(first).toBe(second);
    expect(await login(b, owner.toLowerCase())).not.toBe(first);
    expect(await login(b, owner + ' ')).not.toBe(first);
    const flow = randomUUID(), session = randomUUID();
    await a.putSession(flow, { state: 4 }, now + 1000);
    const reads = await Promise.all([a.getSession(flow, true), b.getSession(flow, true)]);
    expect(reads.filter(Boolean)).toEqual([{ state: 4 }]);
    await b.putSession(session, first, now + 1000);
    expect(await a.getSession(session)).toBe(first);
    now += 1000;
    expect(await a.getSession(session)).toBeUndefined();
    await b.deleteSession(session);
  });
});
