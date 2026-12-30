import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { desktopRoutes } from '../src/desktop-viewer.ts';
import { buildServer } from '../src/server.ts';
import { DeviceHub, type Command } from '../src/device-hub.ts';
import { DeviceStore } from '../src/device-store.ts';
import { connect, enroll } from './connector.ts';

const origin = 'https://relay.example';
const jpeg = Buffer.from('synthetic-jpeg');
const frame = { content: [
  { type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') },
  { type: 'text', text: JSON.stringify({ screenshot_id: 'first', width: 120, height: 80 }) },
] };

for (const [kind, url] of Object.entries({ memory: ':memory:', postgres: process.env.TEST_POSTGRES_URL, chimera: process.env.TEST_CHIMERA_URL })) {
  it.skipIf(!url)(kind + ' keeps viewer handles on the socket owner across sign-in, frames, input and release', async () => {
    const owner = randomUUID(), peers = { origins: new Map<string, string>(), token: randomUUID() };
    const store = await DeviceStore.open(url);
    const close = store.close.bind(store);
    if (kind === 'memory') vi.spyOn(store, 'close').mockResolvedValue();
    let destination!: DeviceHub;
    const start = async (node: string) => {
      const hub = new DeviceHub(node === 'a' || kind === 'memory' ? store : await DeviceStore.open(url), node, peers);
      if (node === 'b') destination = hub;
      const app = await buildServer({ devices: hub, publicUrl: origin, version: 'test', psk: 'fixture' });
      peers.origins.set(node, await app.listen({ host: '127.0.0.1', port: 0 }));
      return app;
    };
    const a = await start('a'), b = await start('b'), c = await start('c');
    try {
      const device = await enroll(store, owner);
      const calls: Command[] = [];
      let delayInput: (() => Promise<unknown>) | undefined;
      const responder = (cmd: Command) => {
        calls.push(cmd);
        if (cmd.name === 'type_text' && delayInput) return delayInput();
        if (cmd.action === 'acquire') return { id: 'lease', fence: 1 };
        return cmd.name === 'screenshot' ? frame : { ok: true };
      };
      await connect(peers.origins.get('b')!, device, responder);
      await vi.waitFor(async () => expect((await store.get(device.id))?.status_json).toBeTruthy());
      const login = async (user: string) => {
        const grant = (await a.inject({ method: 'POST', url: '/api/v1/devices/browser',
          headers: { authorization: 'Bearer fixture', 'x-ozwell-user-id': user } })).json().url.split('=')[1];
        const r = await c.inject({ method: 'POST', url: '/auth/session', headers: { origin }, payload: { grant } });
        expect(r.statusCode).toBe(204);
        return String(r.headers['set-cookie']).split(';')[0];
      };
      const cookie = await login(owner);
      const urlPath = '/devices/' + device.id + '/desktop';
      const post = (server: typeof a, action: string, payload: object, headers: Record<string, string> = {}) =>
        server.inject({ method: 'POST', url: urlPath + '/' + action, payload, headers: { origin, cookie, ...headers } });
      expect((await a.inject({ url: urlPath, headers: { cookie } })).body).toContain('id="screen"');
      expect((await post(a, 'open', {}, { cookie: await login('other') })).statusCode).toBe(404);
      expect((await post(a, 'open', {}, { origin: 'https://other.example' })).statusCode).toBe(403);
      expect((await post(b, 'open', {}, { 'x-ozwell-generation': '1' })).statusCode).toBe(401);
      const { viewer } = (await post(a, 'open', {})).json();
      expect(viewer).toBeTruthy();
      expect((await post(c, 'open', {})).statusCode).toBe(409);
      const image = await post(c, 'frame', { viewer });
      expect(image.headers['x-screenshot-id']).toBe('first');
      expect(image.rawPayload).toEqual(jpeg);
      const input = { viewer, kind: 'keyboard', sequence: 1, event: { action: 'type', text: 'hello' } };
      expect((await post(b, 'input', input)).statusCode).toBe(200);
      expect((await post(a, 'input', input)).statusCode).toBe(409);
      expect((await post(c, 'release', { viewer })).statusCode).toBe(200);
      expect(calls.map(c => c.name ?? c.action)).toEqual(['acquire', 'screenshot', 'type_text', 'release']);
      // Disconnect before dispatch or while the computer is still processing input.
      const request = destination.request.bind(destination);
      const record = await store.owned(owner, device.id);
      for (const [node, sent] of [['b', false], ['a', false], ['a', true]] as const) {
        const { viewer } = (await post(b, 'open', {})).json();
        expect((await post(b, 'frame', { viewer })).statusCode).toBe(200);
        const prior = calls.length;
        let resume: (() => void) | undefined;
        if (sent) {
          delayInput = () => new Promise(resolve => { resume = () => resolve({ ok: true }); });
        } else vi.spyOn(destination, 'request').mockImplementationOnce((...args) => {
          vi.spyOn(destination.store, 'owned').mockImplementationOnce(() => new Promise(resolve => {
            resume = () => resolve(record);
          }));
          return request(...args);
        });
        const received = once(b.server, 'request');
        const controller = new AbortController();
        const response = fetch(peers.origins.get(node) + urlPath + '/input', {
          method: 'POST', signal: controller.signal, headers: { origin, cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ ...input, viewer }),
        });
        try {
          await vi.waitFor(() => expect(resume).toBeDefined());
          const closed = once((await received)[1], 'close');
          controller.abort();
          await expect(response).rejects.toMatchObject({ name: 'AbortError' });
          await closed;
          if (sent) {
            expect((await post(b, 'open', {})).statusCode).toBe(409);
            expect(calls.slice(prior).map(c => c.name)).toEqual(['type_text']);
            resume!();
          }
          await vi.waitFor(() => expect(calls.slice(prior).map(c => c.name ?? c.action))
            .toEqual(sent ? ['type_text', 'release'] : ['release']));
        } finally { resume?.(); delayInput = undefined; }
      }
      const next = (await post(c, 'open', {})).json().viewer;
      await connect(peers.origins.get('c')!, device, responder);
      expect((await post(a, 'input', { ...input, viewer: next })).statusCode).toBe(403);
      expect(calls.filter(c => c.name === 'type_text')).toHaveLength(2);
      // Simulate an unreachable peer while its device route is still live.
      const offline = Fastify();
      peers.origins.set('c', await offline.listen({ host: '127.0.0.1', port: 0 }));
      await offline.close();
      const refused = await post(a, 'open', {});
      expect(refused.statusCode).toBe(503);
      expect(refused.json().error.reason).toBe('target_unavailable');
    } finally {
      await Promise.all([a.close(), b.close(), c.close()]);
      if (kind === 'memory') await close();
    }
  });
}

it('keeps a viewer reserved while renewal crosses the old expiry', async () => {
  const app = Fastify(), store = await DeviceStore.open(':memory:');
  const hub = new DeviceHub(store);
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  try {
    const { id } = await enroll(store, 'owner');
    await store.status(id, await store.connect(id), { name: 'test', platform: 'linux', hostname: 'test',
      backend: 'x11', tools: ['screenshot'], shared_assets: ['desktop'], viewer: { control: true } });
    desktopRoutes(app, hub, origin, async () => ({ user: 'owner' }));
    const post = (action: string, payload: object) => app.inject({ method: 'POST',
      url: '/devices/' + id + '/desktop/' + action, payload, headers: { origin } });
    let competingOpen: number | undefined;
    const requests = vi.spyOn(hub, 'request').mockImplementation(async (_owner, _id, command) => {
      if (command.action === 'acquire') return { id: 'lease', fence: 1 };
      if (command.action === 'renew') {
        await vi.advanceTimersByTimeAsync(5_000);
        competingOpen = (await post('open', {})).statusCode;
      }
      return command.action === 'viewer' ? frame : { ok: true };
    });
    const { viewer } = (await post('open', {})).json();
    vi.advanceTimersByTime(16_000);
    expect((await post('frame', { viewer })).statusCode).toBe(200);
    expect(competingOpen).toBe(409);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(requests.mock.calls.map(([, , cmd]) => cmd.action)).toEqual(['acquire', 'renew', 'viewer', 'release']);
  } finally {
    await app.close();
    vi.useRealTimers();
    await store.close();
  }
});
