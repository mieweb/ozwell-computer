import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DeviceBroker } from '@mieweb/neb/device/broker';
import type { DesktopLease } from '@mieweb/neb/device/protocol';
import pino from 'pino';
import { WebSocket } from 'ws';
import { expect, it, vi } from 'vitest';
import { buildServer } from '../../src/server.js';
import { defaults } from '../../src/config.js';
import { connectorOrigin } from '../../src/device-connector.js';
import { Desktop } from '../../src/desktop.js';

it('excludes direct HTTP, MCP, browser and VNC control while the outbound agent owns the desktop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-appliance-test-'));
  const rfb = createServer(socket => socket.resume());
  rfb.listen(0, '127.0.0.1');
  await once(rfb, 'listening');
  const log = pino({ level: 'silent' });
  const config = { ...defaults(), vncBackend: 'external:127.0.0.1:' + (rfb.address() as {port:number}).port, exec: true };
  const desktop = new Desktop(config.display, log);
  const broker = new DeviceBroker(join(dir, 'lease.json'), async () => {}, () => true);
  await broker.start();
  const app = await buildServer({ desktopAccess: broker, config, desktop, log, token: 'appliance-token',
    version: 'test', browser: null, updater: null, ptyAvailable: false, a11y: null });
  const client = new Client({ name: 'second-agent', version: 'test' });
  const headers = { authorization: 'Bearer appliance-token' };
  const acquire = (owner: string) => broker.handle(
    { type: 'request', action: 'acquire', id: randomUUID(), caller_id: owner, ttl_ms: 30000 },
    async () => { throw Error('Unexpected desktop operation'); }) as Promise<DesktopLease>;
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers } }));
    const vncUrl = base.replace('http:', 'ws:') + '/websockify';
    const viewer = new WebSocket(vncUrl, { headers });
    await once(viewer, 'open');
    await expect(acquire('first')).rejects.toMatchObject({reason: 'permission_denied'});
    const closed = once(viewer, 'close');
    viewer.close();
    await closed;

    // The client gets its close acknowledgement before the server finishes closing the TCP backend.
    const lease = await vi.waitFor(() => acquire('first'));
    await expect(acquire('second')).rejects.toMatchObject({reason: 'permission_denied'});
    const result = await client.callTool({name: 'list_windows', arguments: {}});
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining('permission_denied') })]);
    for (const url of ['/api/v1/windows', '/api/v1/screenshot', '/api/v1/browser/cookies', '/api/v1/exec/jobs']) {
      expect((await app.inject({url, headers})).statusCode, url).toBe(403);
    }
    const denied = new WebSocket(vncUrl, { headers });
    expect((await once(denied, 'close'))[0]).toBe(1008);
    expect((await app.inject({url:'/health'})).statusCode).toBe(503); // No X server in this test.
    await broker.handle({type:'request', id:randomUUID(), action:'release', caller_id:'first', lease_id:lease.id, fence:lease.fence}, async () => {});
    expect((await app.inject({url:'/api/v1/exec/jobs', headers})).statusCode).toBe(200);
  } finally {
    await client.close();
    await app.close();
    rfb.close();
    await rm(dir, { recursive:true, force:true });
  }
});


it('restores the connector on restart and fails closed on a damaged identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-appliance-id-'));
  const file = join(dir, 'device.json');
  try {
    expect(await connectorOrigin(file)).toBeUndefined();
    await writeFile(file, JSON.stringify({origin: 'https://reg.example'}));
    expect(await connectorOrigin(file)).toBe('https://reg.example');
    await writeFile(file, '{}');
    await expect(connectorOrigin(file)).rejects.toThrow('Invalid appliance connector identity');
    await writeFile(file, '{');
    await expect(connectorOrigin(file)).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
