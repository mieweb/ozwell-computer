import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { makeApp } from '../helpers.js';
import type { UpdateStatus, Updater } from '../../src/update.js';

const auth = { authorization: 'Bearer secret-token' };
const status = (over: Partial<UpdateStatus> = {}): UpdateStatus => ({
  supported: true, url: 'https://example.com/Packages', current: '1.0.0', latest: '1.1.0', available: true,
  checked_at: '2026-10-29T00:00:00Z', error: null, upgrade: { state: 'idle', at: null, log: '' }, ...over,
});

describe('MCP update_computer', () => {
  let app: FastifyInstance;
  let client: Client;
  let transport: StreamableHTTPClientTransport;
  let current = status();
  let applied = 0;
  const updater = {
    cached: () => current,
    status: async () => current,
    apply: async () => { applied++; current = status({ upgrade: { state: 'requested', at: null, log: '' } }); return current; },
  } as unknown as Updater;
  const texts = (r: any): string[] => r.content.filter((c: any) => c.type === 'text').map((c: any) => c.text);

  beforeAll(async () => {
    ({ app } = await makeApp({}, 'secret-token', updater));
    await app.listen({ port: 0, host: '127.0.0.1' });
    client = new Client({ name: 'update-notice', version: '1' });
    transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(app.server.address() as { port: number }).port}/mcp`), { requestInit: { headers: auth } });
    await client.connect(transport);
  });
  afterAll(async () => {
    await transport.terminateSession();
    await client.close();
    await app.close();
  });

  it('does not announce an available update in tool results or instructions', async () => {
    const ok = await client.callTool({ name: 'read_file', arguments: { path: '/etc/hostname' } });
    expect(texts(ok).join('\n')).not.toMatch(/update/i);
    expect(client.getInstructions() ?? '').not.toMatch(/update/i);
  });

  it('update_computer requests the upgrade', async () => {
    const r = await client.callTool({ name: 'update_computer', arguments: {} });
    expect(JSON.parse(texts(r)[0])).toMatchObject({ upgrade: 'requested', current: '1.0.0', latest: '1.1.0' });
    expect(applied).toBe(1);
  });

  it('update_computer does nothing when already up to date', async () => {
    current = status({ available: false, latest: '1.0.0' });
    const r = await client.callTool({ name: 'update_computer', arguments: {} });
    expect(JSON.parse(texts(r)[0])).toMatchObject({ upgrade: 'none', message: 'Already up to date.' });
    expect(applied).toBe(1);
  });

  it('update_computer lets the upgrade decide when no check has succeeded yet', async () => {
    current = status({ available: false, latest: null, error: 'offline' });
    const r = await client.callTool({ name: 'update_computer', arguments: {} });
    expect(JSON.parse(texts(r)[0])).toMatchObject({ upgrade: 'requested' });
    expect(applied).toBe(2);
  });
});
