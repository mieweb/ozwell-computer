import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { buildServer } from '../src/server.ts';
import { DeviceHub } from '../src/device-hub.ts';
import { DeviceStore } from '../src/device-store.ts';
import { cluster, forward, peerPath } from '../src/relay-peers.ts';
import { connect, enroll } from './connector.ts';

it('keeps SQLite local and requires unambiguous, authenticated cluster peers', () => {
  expect(cluster({})).toEqual({ node: 'local' });
  const cfg = { ORCHESTRATOR_NODE_ID: 'a', ORCHESTRATOR_PEER_TOKEN: randomUUID(),
    ORCHESTRATOR_PEERS: '{"a":"https://a.example","b":"https://b.example"}',
    ORCHESTRATOR_PUBLIC_URL: 'https://public.example', DATABASE_URL: 'postgres://localhost/test' };
  expect(cluster(cfg).peers?.origins.size).toBe(2);
  for (const override of [{ DATABASE_URL: ':memory:' }, { ORCHESTRATOR_NODE_ID: 'x' },
    { ORCHESTRATOR_TOKEN: cfg.ORCHESTRATOR_PEER_TOKEN }, { ORCHESTRATOR_PEER_TOKEN: '' },
    { ORCHESTRATOR_PEERS: '{"a":"http://insecure.example"}' },
    { ORCHESTRATOR_PEERS: '{"a":"https://a.example","b":"https://a.example"}' }])
    expect(() => cluster({ ...cfg, ...override })).toThrow();
});

it('passes the remaining time to the peer and aborts a stalled forward on shutdown', async () => {
  const server = http.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const peers = { origins: new Map([['b', 'http://127.0.0.1:' + address.port]]), token: randomUUID() };
  const store = await DeviceStore.open(':memory:');
  const hub = new DeviceHub(store, 'a', peers);
  try {
    const d = await enroll(store, 'owner');
    await store.connect(d.id, 'b');
    const owned = store.owned.bind(store);
    vi.spyOn(store, 'owned').mockImplementationOnce(async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return owned(...args);
    });
    const received = once(server, 'request');
    const call = hub.request('owner', d.id, { action: 'call', caller_id: 'helper' }, 5000);
    const result = expect(call).rejects.toMatchObject({ reason: 'completion_unknown' });
    const [req, res] = await received;
    const closed = once(res, 'close');
    let body = '';
    for await (const chunk of req) body += chunk;
    expect(JSON.parse(body).timeout).toBeLessThan(4990);
    await hub.close(10);
    await Promise.all([result, closed]);
  } finally { server.close(); server.closeAllConnections(); await store.close(); }
});

// In-process fixture for CI. Network cases use a separate connection pool per node.
for (const [kind, url] of Object.entries({ memory: ':memory:', postgres: process.env.TEST_POSTGRES_URL, chimera: process.env.TEST_CHIMERA_URL })) {
  it.skipIf(!url)(kind + ' routes one hop, excludes other users and never replays a lost command', async () => {
    const owner = randomUUID(), peers = { origins: new Map<string, string>(), token: randomUUID() };
    const store = await DeviceStore.open(url);
    const close = store.close.bind(store);
    if (kind === 'memory') vi.spyOn(store, 'close').mockResolvedValue();
    const start = async (node: string) => {
      const hub = new DeviceHub(node === 'a' || kind === 'memory' ? store : await DeviceStore.open(url), node, peers);
      const app = await buildServer({ devices: hub, publicUrl: 'https://public.example', version: 'test', psk: 'fixture' });
      const origin = await app.listen({ host: '127.0.0.1', port: 0 });
      peers.origins.set(node, origin);
      return { hub, app, origin };
    };
    const a = await start('a'), b = await start('b'), c = await start('c');
    try {
      const d = await enroll(store, owner);
      const received: string[] = [];
      const socket = await connect(b.origin, d, cmd => {
        received.push(cmd.name!);
        if (cmd.name === 'click') socket.terminate();
        if (cmd.name === 'type_text') return;
        return cmd.caller_id;
      });
      await vi.waitFor(async () => expect((await c.hub.status(owner, d.id)).status).toBeTruthy());
      const cmd = { action: 'call' as const, name: 'run_command', caller_id: 'helper' };
      const original = (await store.route(d.id))!;
      expect(original.node).toBe('b');
      const packet = { owner, id: d.id, generation: original.generation, command: cmd, timeout: 5000 };
      const dispatch = (token: string) => b.app.inject({ url: peerPath, method: 'POST', payload: packet,
        headers: { authorization: 'Bearer ' + token } });
      expect((await dispatch('fixture')).statusCode).toBe(401);
      await expect(c.hub.request('other', d.id, cmd)).rejects.toMatchObject({ statusCode: 404 });
      const outbound = vi.spyOn(http, 'request');
      try {
        expect(await c.hub.request(owner, d.id, cmd)).toBe('helper');
        expect(outbound).toHaveBeenCalledWith(b.origin + peerPath, expect.objectContaining({
          signal: expect.any(AbortSignal),
        }), expect.any(Function));
        const options = outbound.mock.calls[0][1] as http.RequestOptions;
        expect(options.timeout).toBeGreaterThan(300_000);
        expect(options.timeout).toBeLessThanOrEqual(660_000);
      } finally { outbound.mockRestore(); }
      expect(await c.hub.request(owner, d.id, { ...cmd, name: 'type_text' })).toBeNull();
      await expect(c.hub.request(owner, d.id, { ...cmd, name: 'click' })).rejects.toMatchObject({ reason: 'completion_unknown' });
      await connect(a.origin, d);
      await vi.waitFor(async () => expect(await c.hub.request(owner, d.id, cmd)).toBe('run_command'));
      await expect(forward(peers, 'b', owner, d.id, original.generation, cmd, 5000))
        .rejects.toMatchObject({ statusCode: 503, reason: 'target_unavailable' });
      expect(received).toEqual(['run_command', 'type_text', 'click']);
      await c.hub.revoke(owner, d.id);
      await expect(a.hub.request(owner, d.id, cmd)).rejects.toMatchObject({ reason: 'target_unavailable' });
    } finally {
      await Promise.all([a.app.close(), b.app.close(), c.app.close()]);
      if (kind === 'memory') await close();
    }
  });
}
