import { expect, it } from 'vitest';
import { buildServer } from '../src/server.ts';
import { DeviceHub } from '../src/device-hub.ts';
import { DeviceStore } from '../src/device-store.ts';
import { identity } from './connector.ts';

it('trades an origin-bound one-use link for an owner session, pairs once, and signs out', async () => {
  const hub = new DeviceHub(await DeviceStore.open(':memory:'));
  const origin = 'https://relay.example';
  const app = await buildServer({ devices: hub, version: 'test', psk: 'operator', publicUrl: origin });
  const url = '/api/v1/devices/browser';
  const headers = { authorization: 'Bearer operator', 'x-ozwell-user-id': 'owner' };
  try {
    expect((await app.inject({ url, method: 'POST' })).statusCode).toBe(401);
    const link = (await app.inject({ url, method: 'POST', headers })).json().url;
    expect(link).toMatch(/^https:\/\/relay\.example\/#login=[\w-]{43}$/);
    const login = (from = origin) => app.inject({ url: '/auth/session', method: 'POST',
      payload: { grant: link.split('=')[1] }, headers: { origin: from } });
    expect((await login('https://other.example')).statusCode).toBe(403);
    const result = await login();
    expect(result.statusCode).toBe(204);
    expect((await login()).statusCode).toBe(401);
    const rawCookie = String(result.headers['set-cookie']);
    expect(rawCookie).toContain('HttpOnly; SameSite=Strict; Path=/; Secure');
    const cookie = rawCookie.split(';')[0];
    const post = (url: string) => app.inject({ url, method: 'POST', headers: { cookie, origin } });
    const pair = await post('/devices/pair');
    const token = pair.json().link.split('/pair/')[1];
    const pem = identity().publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await hub.store.enroll(token, pem, '<test>');
    await expect(hub.store.enroll(token, pem, 'again')).rejects.toThrow();
    expect((await app.inject({ url: '/', headers: { cookie } })).body).toContain('&lt;test&gt;');
    expect((await app.inject({ url: '/api/v1/devices', headers: { cookie } })).statusCode).toBe(401);
    expect((await post('/auth/logout')).statusCode).toBe(204);
    expect((await post('/devices/pair')).statusCode).toBe(401);
  } finally { await app.close(); }
});
