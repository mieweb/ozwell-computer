import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { buildServer } from '../src/server.ts';
import { DeviceHub } from '../src/device-hub.ts';
import { DeviceStore } from '../src/device-store.ts';
import { connect, enroll, identity } from './connector.ts';

it.each([{ ok: true }, undefined])('drains admitted HTTP commands during shutdown with connector result %j', async result => {
  const store = await DeviceStore.open(':memory:');
  const hub = new DeviceHub(store);
  const app = await buildServer({ devices: hub, version: 'test', psk: 'test-key', publicUrl: 'https://relay.example' });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const device = await enroll(store, 'alice');
  const client = await connect(origin, device);
  client.removeAllListeners('message');
  try {
    await vi.waitFor(async () => expect((await hub.status('alice', device.id)).status).toBeTruthy());
    const received = once(client, 'message');
    const response = fetch(origin + '/api/v1/devices/' + device.id + '/call', {
      method: 'POST', body: JSON.stringify({ name: 'run_command' }),
      headers: { authorization: 'Bearer test-key', 'x-ozwell-user-id': 'alice', 'content-type': 'application/json' },
    });
    const [raw] = await received;
    const drain = vi.spyOn(hub, 'close');
    const closing = app.close();
    await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
    await expect(hub.request('alice', device.id, { action: 'call', caller_id: 'alice', name: 'absent' }))
      .rejects.toMatchObject({ statusCode: 503 });
    client.send(JSON.stringify({ type: 'result', id: JSON.parse(raw.toString()).id, result }));
    const reply = await response;
    expect(reply.status).toBe(200);
    expect(reply.headers.get('content-type')).toContain('application/json');
    expect(await reply.json()).toEqual(result ?? null);
    await closing;
  } finally { client.terminate(); await app.close(); }
});

it('pairs once and serves only the signed-in owner via HTTP and MCP without a provider', async () => {
  const store = await DeviceStore.open(':memory:');
  const hub = new DeviceHub(store);
  const app = await buildServer({ devices: hub, version: 'test', psk: 'test-key', publicUrl: 'https://relay.example' });
  const hs = { authorization: 'Bearer test-key', 'x-ozwell-user-id': 'alice', 'x-ozwell-agent-name': 'helper' };
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    expect((await app.inject('/api/v1/devices')).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/v1/devices', headers: { authorization: hs.authorization } })).statusCode).toBe(400);
    const grant = await app.inject({ url: '/api/v1/devices/enrollment', method: 'POST', headers: hs });
    expect(grant.statusCode).toBe(200);
    const pair = identity();
    const enroll = () => app.inject({ url: '/device/v1/enroll', method: 'POST', payload: {
      token: grant.json().token, name: 'example', public_key: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    } });
    const { device_id: id, connect_url } = (await enroll()).json();
    expect(connect_url).toBe('wss://relay.example/device/v1/connect');
    expect((await enroll()).statusCode).toBe(401);
    await connect(origin, { ...pair, id }, cmd => cmd.caller_id);
    await vi.waitFor(async () => expect((await hub.status('alice', id)).status).toBeTruthy());
    const list = await app.inject({ method: 'POST', url: '/mcp', headers: { ...hs, accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_devices', arguments: {} } } });
    expect(list.body).toContain(id);
    const call = (user: string, _meta?: object) => app.inject({ method: 'POST', url: '/mcp',
      headers: { ...hs, 'x-ozwell-user-id': user, accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'device_call', _meta, arguments: { device_id: id, name: 'run_command' } } },
    });
    expect((await call('alice')).body).toContain('alice/helper');
    expect((await call('alice', { agent_id: 'helper' })).body).toContain('alice/id/helper');
    expect((await call('bob')).body).toContain('target_unavailable');
    expect((await app.inject({ url: '/api/v1/devices/' + id, headers: hs, method: 'DELETE' })).json().revoked).toBe(true);
  } finally { await app.close(); }
});
