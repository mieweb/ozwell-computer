import { once } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { WebSocket } from 'ws';
import { DeviceHub, maxFrame } from '../src/device-hub.ts';
import { DeviceStore } from '../src/device-store.ts';
import { connect, enroll, identity } from './connector.ts';

let store: DeviceStore, hub: DeviceHub, origin: string, app: ReturnType<typeof Fastify>;
beforeEach(async () => {
  store = await DeviceStore.open(':memory:');
  hub = new DeviceHub(store);
  app = Fastify();
  await app.register(websocket, { options: { maxPayload: maxFrame } });
  app.get('/device/v1/connect', { websocket: true }, (peer: WebSocket) => hub.attach(peer));
  origin = await app.listen({ host: '127.0.0.1', port: 0 });
});
afterEach(async () => { await hub.close(); await app.close(); await store.close(); });

const action = { action: 'call', caller_id: 'owner/agent', name: 'run_command' } as const;
it('rejects oversized hellos before processing the key proof', async () => {
  const get = vi.spyOn(store, 'get');
  const socket = new WebSocket(origin.replace(/^http/, 'ws') + '/device/v1/connect');
  await once(socket, 'message');
  socket.send(JSON.stringify({ type: 'hello', protocol: 1, device_id: 'test', signature: 'A'.repeat(4096) }));
  await once(socket, 'close');
  expect(get).not.toHaveBeenCalled();
});

it('requires key possession, scopes inventory and retires the old socket on reconnect', async () => {
  const device = await enroll(store, 'owner');
  await expect(connect(origin, { ...device, ...identity() })).rejects.toThrow('rejected');
  const first = await connect(origin, device);
  await vi.waitFor(async () => expect((await hub.status('owner', device.id)).status?.hostname).toBe('fixture'));
  await expect(hub.list('other')).resolves.toEqual([]);
  await expect(hub.request('other', device.id, action)).rejects.toMatchObject({ statusCode: 404 });
  await expect(hub.request('owner', device.id, action)).resolves.toBe('run_command');
  await connect(origin, device);
  await vi.waitFor(() => expect(first.readyState).toBe(first.CLOSED));
  await vi.waitFor(() => expect(hub.request('owner', device.id, { ...action, name: 'absent' }))
    .rejects.toMatchObject({ statusCode: 422 }));
  await hub.revoke('owner', device.id);
  await expect(hub.request('owner', device.id, action)).rejects.toMatchObject({ statusCode: 503 });
});
it('preserves the live route when a queued handshake disconnects', async () => {
  const device = await enroll(store, 'owner');
  const generation = await store.connect(device.id, 'other');
  const register = store.connect.bind(store);
  const replacement = vi.spyOn(store, 'connect').mockImplementationOnce((...args) => {
    const queued = register(...args);
    [...app.websocketServer.clients][0].terminate();
    return queued;
  });
  await expect(connect(origin, device)).rejects.toThrow('rejected');
  await expect(replacement.mock.results[0].value).rejects.toMatchObject({ reason: 'target_unavailable' });
  expect(await store.route(device.id)).toEqual({ node: 'other', generation });
  expect((await store.get(device.id))?.generation).toBe(generation);
});

it('does not replay an action when a receipt is lost', async () => {
  const device = await enroll(store, 'owner');
  const execute = vi.fn(() => { socket.terminate(); });
  const socket = await connect(origin, device, execute);
  await vi.waitFor(async () => expect((await hub.status('owner', device.id)).status).toBeTruthy());
  await expect(hub.request('owner', device.id, action)).rejects.toMatchObject({ reason: 'completion_unknown' });
  expect(execute).toHaveBeenCalledOnce();
});

it('honors a draining notice even after the call timed out', async () => {
  const device = await enroll(store, 'owner');
  const client = await connect(origin, device);
  await vi.waitFor(async () => expect((await hub.status('owner', device.id)).status).toBeTruthy());
  client.removeAllListeners('message');
  const received = once(client, 'message');
  await expect(hub.request('owner', device.id, action, 10)).rejects.toMatchObject({ reason: 'completion_unknown' });
  const [raw] = await received;
  client.send(JSON.stringify({ type: 'result', id: JSON.parse(raw.toString()).id, draining: true }));
  await vi.waitFor(() => expect(hub.request('owner', device.id, { ...action, name: 'absent' }))
    .rejects.toMatchObject({ statusCode: 503 }));
  expect(client.readyState).toBe(client.OPEN);
});

it.each(['call', 'shutdown'])('stops a stalled lookup before dispatch at the %s deadline', async deadline => {
  const device = await enroll(store, 'owner');
  await connect(origin, device);
  await vi.waitFor(async () => expect((await hub.status('owner', device.id)).status).toBeTruthy());
  const send = vi.spyOn([...app.websocketServer.clients][0], 'send');
  const record = await store.owned('owner', device.id);
  let release!: () => void;
  vi.spyOn(store, 'owned').mockReturnValueOnce(new Promise(resolve => { release = () => resolve(record); }));
  const call = hub.request('owner', device.id, action, deadline === 'call' ? 10 : undefined);
  const result = expect(call).rejects.toMatchObject({ reason: 'target_unavailable' });
  try {
    if (deadline === 'shutdown') await hub.close(10);
    await result;
  } finally { release(); }
  await new Promise(resolve => setImmediate(resolve));
  expect(send).not.toHaveBeenCalled();
});

it.each(['call', 'shutdown'])('bounds a stalled route check by the %s deadline', async deadline => {
  hub = new DeviceHub(store, 'local', { origins: new Map(), token: 'test' });
  const device = await enroll(store, 'owner');
  await connect(origin, device);
  await vi.waitFor(async () => expect((await hub.status('owner', device.id)).status).toBeTruthy());
  let release!: () => void;
  const route = vi.spyOn(store, 'route').mockReturnValueOnce(new Promise(resolve => { release = () => resolve(undefined); }));
  const call = hub.request('owner', device.id, action, deadline === 'call' ? 150 : undefined);
  const result = expect(call).rejects.toMatchObject({ reason: 'completion_unknown' });
  try {
    await vi.waitFor(() => expect(route).toHaveBeenCalledOnce());
    if (deadline === 'shutdown') await hub.close(10);
    await result;
  } finally { release(); }
});

it('rejects a pending call if a malformed receipt prevents error conversion', async () => {
  const device = await enroll(store, 'owner');
  const client = await connect(origin, device);
  await vi.waitFor(async () => expect((await hub.status('owner', device.id)).status).toBeTruthy());
  client.removeAllListeners('message');
  client.once('message', raw => client.send(JSON.stringify({
    type: 'result', id: JSON.parse(raw.toString()).id, error: { reason: { toString: 1 } },
  })));
  await expect(hub.request('owner', device.id, action)).rejects.toMatchObject({ reason: 'completion_unknown' });
});

it('finishes queued inventory and the final receipt before a normal connector close', async () => {
  const device = await enroll(store, 'owner');
  const client = await connect(origin, device);
  await vi.waitFor(async () => expect((await hub.status('owner', device.id)).status).toBeTruthy());
  const [peer] = app.websocketServer.clients;
  const status = (await hub.status('owner', device.id)).status!;
  const closed = once(peer, 'close'), publish = store.status.bind(store);
  vi.spyOn(store, 'status').mockImplementationOnce(async (...args) => { await closed; return publish(...args); });
  client.removeAllListeners('message');
  client.once('message', raw => {
    const { id } = JSON.parse(raw.toString());
    // ws emits all complete frames in a TCP read before the queued handler runs.
    peer.emit('message', Buffer.from(JSON.stringify({ type: 'status', status: { ...status, hostname: 'final' } })), false);
    peer.emit('message', Buffer.from(JSON.stringify({ type: 'result', id, result: 'done', draining: true })), false);
    peer.close(1000);
    peer.resume();
  });
  await expect(hub.request('owner', device.id, action)).resolves.toBe('done');
  await vi.waitFor(async () => expect(await hub.status('owner', device.id)).toMatchObject({ online: false, status: { hostname: 'final' } }));
});
