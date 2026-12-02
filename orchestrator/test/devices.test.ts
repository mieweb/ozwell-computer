import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDeviceServer, type DeviceServer } from '../src/device-server.ts';
import { DeviceStore } from '../src/device-store.ts';
import { deviceDatabasePath } from '../src/device-config.ts';
import { deviceAdmin } from '../src/device-admin.ts';
import { deviceHelloPayload, type ComputerDeviceStatus, type DeviceRequest } from '../../src/device/protocol.ts';

const token = 'test-orchestrator-secret';
const pair = () => {
  const keys = generateKeyPairSync('ed25519');
  return { privateKey: keys.privateKey, publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
const inventory: ComputerDeviceStatus = {
  name: 'test session', platform: 'linux', hostname: 'test-host', backend: 'x11',
  user: { id: '1000', name: 'desktop' }, shell_available: true,
  session: { state: 'locked', session_id: '1', session_generation: 'login-1', reason: 'OS session is locked' },
  tools: ['get_session', 'run_command', 'click'], lease: null,
};

let temp: string;
let service: DeviceServer;
let base: string;
const sockets = new Set<WebSocket>();

async function api(method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown, owner = 'alice', agent = 'agent-one', credential = token) {
  const response = await service.app.inject({ method, url, headers: {
    authorization: `Bearer ${credential}`, 'x-ozwell-user-id': owner, 'x-ozwell-agent-name': agent,
  }, ...(body === undefined ? {} : { payload: body as Record<string, unknown> }) });
  return { code: response.statusCode, data: response.body ? response.json() : null };
}

async function enroll(owner = 'alice', keys = pair()) {
  const grant = await api('POST', '/api/v1/devices/enrollment', {}, owner);
  expect(grant.code).toBe(200);
  const response = await service.app.inject({ method: 'POST', url: '/device/v1/enroll', payload: { token: grant.data.token, public_key: keys.publicKey, name: 'test device' } });
  expect(response.statusCode).toBe(200);
  return { ...keys, ...response.json(), enrollmentToken: grant.data.token } as ReturnType<typeof pair> & { device_id: string; connect_url: string; enrollmentToken: string };
}

async function connect(device: Awaited<ReturnType<typeof enroll>>, onRequest: (request: DeviceRequest, socket: WebSocket) => void = (request, socket) => {
  socket.send(JSON.stringify({ type: 'result', id: request.id, result: { content: [{ type: 'text', text: request.action }] } }));
}) {
  const socket = new WebSocket(device.connect_url);
  sockets.add(socket);
  const calls: DeviceRequest[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('connector did not authenticate')), 2000);
    socket.on('error', reject);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'challenge') socket.send(JSON.stringify({ type: 'hello', protocol: 1, device_id: device.device_id,
        signature: sign(null, Buffer.from(deviceHelloPayload(device.device_id, frame.nonce)), device.privateKey).toString('base64url') }));
      if (frame.type === 'ready') {
        socket.send(JSON.stringify({ type: 'status', status: inventory }));
        clearTimeout(timer); resolve();
      }
      if (frame.type === 'request') { calls.push(frame); onRequest(frame, socket); }
    });
  });
  await vi.waitFor(async () => expect((await api('GET', `/api/v1/devices/${device.device_id}`)).data.status).not.toBeNull());
  return { socket, calls };
}

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'ozwell-devices-'));
  service = await buildDeviceServer({ token, databasePath: join(temp, 'registry.sqlite'), version: 'test', requestTimeoutMs: 100 });
  await service.app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(service.app.server.address() as { port: number }).port}`;
});
afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  sockets.clear();
  await service.app.close();
  await rm(temp, { recursive: true, force: true });
});

describe('registered device pilot', () => {
  it('runs without a provider and protects management with bearer credentials and an owner', async () => {
    expect((await service.app.inject('/health')).statusCode).toBe(204);
    expect((await api('GET', '/api/v1/devices', undefined, 'alice', 'a', 'wrong')).code).toBe(401);
    expect((await api('GET', '/api/v1/devices', undefined, '')).code).toBe(400);
    expect((await api('GET', '/api/v1/devices')).data).toEqual({ devices: [] });
    const response = await service.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, 'x-ozwell-user-id': 'alice', accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    const message = JSON.parse(response.body.split('\n').find(line => line.startsWith('data:'))!.slice(5));
    expect(message.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['list_devices', 'device_status', 'acquire_device', 'renew_device', 'release_device', 'device_call']);
  });

  it('consumes enrollment credentials once and stores hashes, not the issued credential', async () => {
    const device = await enroll();
    const duplicate = await service.app.inject({ method: 'POST', url: '/device/v1/enroll', payload: { token: device.enrollmentToken, public_key: device.publicKey, name: 'again' } });
    expect(duplicate.statusCode).toBe(401);
    const rows = await api('GET', '/api/v1/devices');
    expect(rows.data.devices).toHaveLength(1);
    expect(rows.data.devices[0]).toMatchObject({ device_id: device.device_id, online: false, revoked: false });
    expect(JSON.stringify(rows.data)).not.toContain('BEGIN PUBLIC KEY');
    const database = await readFile(join(temp, 'registry.sqlite'));
    const wal = await readFile(join(temp, 'registry.sqlite-wal'));
    expect(Buffer.concat([database, wal]).includes(Buffer.from(device.enrollmentToken))).toBe(false);
  });

  it('routes signed connections and keeps owner, caller, shell and desktop state distinct', async () => {
    const device = await enroll();
    const connector = await connect(device);
    const alice = await api('GET', `/api/v1/devices/${device.device_id}`);
    expect(alice.data).toMatchObject({ online: true, status: { shell_available: true, session: { state: 'locked' } } });
    expect((await api('GET', '/api/v1/devices', undefined, 'bob')).data.devices).toEqual([]);
    expect((await api('POST', `/api/v1/devices/${device.device_id}/call`, { name: 'run_command' }, 'bob')).code).toBe(404);
    const call = await api('POST', `/api/v1/devices/${device.device_id}/call`, { name: 'run_command', arguments: { command: 'echo test' } });
    expect(call).toMatchObject({ code: 200, data: { content: [{ type: 'text', text: 'call' }] } });
    expect(connector.calls[0]).toMatchObject({ action: 'call', caller_id: 'alice/agent-one', name: 'run_command', arguments: { command: 'echo test' } });
    expect(connector.calls[0]).not.toHaveProperty('lease_id');
    const forged = await api('POST', `/api/v1/devices/${device.device_id}/call`, { name: 'click', caller_id: 'another-user' });
    expect(forged.code).toBe(400);
    expect(connector.calls).toHaveLength(1);
    expect((await api('POST', `/api/v1/devices/${device.device_id}/call`, { name: 'unadvertised' })).code).toBe(422);
  });

  it('forwards lease operations and fenced desktop calls without fabricating ownership', async () => {
    const device = await enroll();
    const connector = await connect(device);
    await api('POST', `/api/v1/devices/${device.device_id}/acquire`, { ttl_ms: 1000 });
    await api('POST', `/api/v1/devices/${device.device_id}/renew`, { lease_id: 'l-1', fence: 4, ttl_ms: 1000 });
    await api('POST', `/api/v1/devices/${device.device_id}/call`, { name: 'click', arguments: { x: 1, y: 2 }, lease_id: 'l-1', fence: 4 });
    await api('POST', `/api/v1/devices/${device.device_id}/release`, { lease_id: 'l-1', fence: 4 });
    expect(connector.calls.map(call => call.action)).toEqual(['acquire', 'renew', 'call', 'release']);
    expect(connector.calls[2]).toMatchObject({ caller_id: 'alice/agent-one', lease_id: 'l-1', fence: 4 });
  });

  it('rejects an unenrolled key and a signature replayed against another challenge', async () => {
    const device = await enroll();
    let recorded = '';
    const first = new WebSocket(device.connect_url); sockets.add(first);
    await new Promise<void>(resolve => first.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'challenge') { recorded = sign(null, Buffer.from(deviceHelloPayload(device.device_id, frame.nonce)), device.privateKey).toString('base64url'); first.close(); resolve(); }
    }));
    const replay = new WebSocket(device.connect_url); sockets.add(replay);
    const closed = new Promise<number>(resolve => replay.once('close', code => resolve(code)));
    replay.on('message', raw => {
      if (JSON.parse(raw.toString()).type === 'challenge') replay.send(JSON.stringify({ type: 'hello', protocol: 1, device_id: device.device_id, signature: recorded }));
    });
    expect(await closed).toBe(1008);
    expect((await api('GET', `/api/v1/devices/${device.device_id}`)).data.online).toBe(false);
  });

  it('revokes durably, drops the live channel, and does not reuse that key for another owner', async () => {
    const device = await enroll();
    const connector = await connect(device);
    const closed = new Promise<void>(resolve => connector.socket.once('close', () => resolve()));
    expect((await api('DELETE', `/api/v1/devices/${device.device_id}`)).code).toBe(200);
    await closed;
    expect((await api('GET', `/api/v1/devices/${device.device_id}`)).data).toMatchObject({ online: false, revoked: true });
    expect((await api('POST', `/api/v1/devices/${device.device_id}/acquire`, {})).code).toBe(403);
    await service.app.close();
    service = await buildDeviceServer({ token, databasePath: join(temp, 'registry.sqlite'), version: 'test' });
    await service.app.listen({ host: '127.0.0.1', port: 0 });
    expect(service.hub.status('alice', device.device_id)).toMatchObject({ revoked: true, online: false });
    const grant = await api('POST', '/api/v1/devices/enrollment', {}, 'bob');
    const response = await service.app.inject({ method: 'POST', url: '/device/v1/enroll', payload: { token: grant.data.token, public_key: device.publicKey, name: 'stolen' } });
    expect(response.statusCode).toBe(403);
    expect(() => service.store.enroll(grant.data.token, device.publicKey, 'stolen')).toThrow('already registered or revoked');
  });

  it('reports unknown completion on timeout without retrying a dispatched operation', async () => {
    const device = await enroll();
    const connector = await connect(device, () => undefined);
    const result = await api('POST', `/api/v1/devices/${device.device_id}/call`, { name: 'run_command' });
    expect(result).toMatchObject({ code: 409, data: { error: { reason: 'completion_unknown' } } });
    expect(connector.calls).toHaveLength(1);
  });

  it('preserves offline inventory across restart without resurrecting a connection', async () => {
    const device = await enroll(); await connect(device);
    await service.app.close();
    service = await buildDeviceServer({ token, databasePath: join(temp, 'registry.sqlite'), version: 'test' });
    expect(service.hub.status('alice', device.device_id)).toMatchObject({ online: false, status: { session: { state: 'locked' } } });
  });

  it('accepts an explicit admin env file as the only credential source', async () => {
    const envFile = join(temp, 'service.env');
    const args = ['--url', base, '--user', 'alice', '--env-file', envFile, 'list'];
    await writeFile(envFile, 'PROVIDER_URI=unused\n');
    await expect(deviceAdmin(args)).rejects.toThrow('Missing ORCHESTRATOR_TOKEN');
    await expect(deviceAdmin([...args, '--token-file', 'unused'])).rejects.toThrow('exactly one');
    await writeFile(envFile, `ORCHESTRATOR_TOKEN="${token}"\n`);
    const output: string[] = [];
    await deviceAdmin(args, text => output.push(text));
    expect(JSON.parse(output[0])).toEqual({ devices: [] });
  });

  it('runs the token-file CLI for enrollment, discovery, acquire/call/release without printing credentials', async () => {
    const tokenFile = join(temp, 'management-token'); await writeFile(tokenFile, token, { mode: 0o600 });
    const enrollmentFile = join(temp, 'enrollment-token');
    const output: string[] = [];
    const common = ['--url', base, '--token-file', tokenFile, '--user', 'alice', '--agent', 'cli-agent'];
    await deviceAdmin([...common, 'enroll', '--out', enrollmentFile], text => output.push(text));
    const enrollmentToken = (await readFile(enrollmentFile, 'utf8')).trim();
    expect(output.join('')).not.toContain(enrollmentToken);
    expect((await stat(enrollmentFile)).mode & 0o777).toBe(0o600);
    const keys = pair();
    const registration = await service.app.inject({ method: 'POST', url: '/device/v1/enroll', payload: { token: enrollmentToken, public_key: keys.publicKey, name: 'cli device' } });
    const device = { ...keys, ...registration.json(), enrollmentToken };
    const lease = { id: 'cli-lease', owner: 'alice/cli-agent', fence: 3, expires_at: Date.now() + 60000 };
    const connector = await connect(device, (request, socket) => socket.send(JSON.stringify({ type: 'result', id: request.id,
      result: request.action === 'acquire' ? lease : request.action === 'release' ? { released: true } : { content: [{ type: 'text', text: 'ok' }] } })));
    await deviceAdmin([...common, 'list'], text => output.push(text));
    expect(output.at(-1)).toContain(device.device_id);
    const leaseFile = join(temp, 'lease.json');
    await deviceAdmin([...common, 'acquire', device.device_id, '--lease-file', leaseFile], text => output.push(text));
    expect(JSON.parse(await readFile(leaseFile, 'utf8'))).toMatchObject(lease);
    await deviceAdmin([...common, 'call', device.device_id, 'get_session', '--lease-file', leaseFile], text => output.push(text));
    await deviceAdmin([...common, 'release', device.device_id, '--lease-file', leaseFile], text => output.push(text));
    expect(connector.calls.map(request => request.action)).toEqual(['acquire', 'call', 'release']);
    expect(connector.calls[1]).toMatchObject({ caller_id: 'alice/cli-agent', lease_id: lease.id, fence: lease.fence });
    expect(output.join('')).not.toContain(token);
  });
});

describe('persistent enrollment and local configuration', () => {
  it('expires enrollment credentials and persists single-use consumption', () => {
    let now = 1_000;
    const path = join(temp, 'expiry.sqlite');
    let store = new DeviceStore(path, () => now);
    const expired = store.issueEnrollment('alice', 1000);
    const key = pair(); now += 1000;
    expect(() => store.enroll(expired.token, key.publicKey, 'device')).toThrow('expired');
    const valid = store.issueEnrollment('alice', 1000);
    const device = store.enroll(valid.token, key.publicKey, 'device'); store.close();
    store = new DeviceStore(path, () => now);
    expect(store.owned('alice', device.device_id).name).toBe('device');
    expect(() => store.enroll(valid.token, key.publicKey, 'device')).toThrow('already used'); store.close();
  });

  it('supports native writable defaults and rejects unsupported backend/profile configuration', () => {
    expect(deviceDatabasePath({}, 'darwin', '/users/test')).toBe('/users/test/Library/Application Support/ozwell-orchestrator/orchestrator.sqlite');
    expect(deviceDatabasePath({ ORCHESTRATOR_DATA_DIR: temp })).toBe(join(temp, 'orchestrator.sqlite'));
    expect(deviceDatabasePath({ DATABASE_URL: `sqlite://${temp}/test.sqlite` })).toBe(join(temp, 'test.sqlite'));
    expect(() => deviceDatabasePath({ DATABASE_URL: 'postgresql://db/test' })).toThrow('sqlite');
    expect(() => deviceDatabasePath({ DEPLOYMENT_MODE: 'cluster' })).toThrow('not implemented');
    expect(() => deviceDatabasePath({ ORCHESTRATOR_DATA_DIR: 'relative' })).toThrow('absolute');
  });
});
