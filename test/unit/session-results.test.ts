import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { defaults } from '../../src/config.js';
import { Desktop, type Controllers } from '../../src/desktop.js';
import { buildServer, type AppContext } from '../../src/server.js';

it.each(['HTTP', 'MCP'])('withholds a delayed %s clipboard result after a lease change', async protocol => {
  const log = pino({ level: 'silent' });
  const config = { ...defaults(), multiAgent: true, strictResponses: true };
  const desktop = new Desktop(config.display, log);
  const ctx: AppContext = { config, desktop, log, token: 'host-token', version: 'test',
    a11y: null, browser: null, updater: null, ptyAvailable: false };
  const app = await buildServer(ctx);
  const lease = ctx.lease!;
  const headers = { authorization: 'Bearer host-token', 'x-ozwell-worker-id': 'worker' };
  const client = new Client({ name: 'worker', version: '1' });
  const read = vi.fn(async () => {
    // The clipboard completes after takeover. Even returning control to
    // the same worker must not authorize the read from its previous grant.
    lease.takeover('viewer');
    await Promise.resolve();
    lease.giveBack('viewer');
    lease.acquire('worker');
    return { generation: 1, text: 'private clipboard' };
  });
  vi.spyOn(desktop, 'ctl').mockReturnValue({
    clipboard: { read }, windows: { list: async () => { lease.takeover('viewer'); return []; } },
  } as unknown as Controllers);
  try {
    const { lease_id } = lease.acquire('worker');
    lease.markObserved('worker', lease_id);
    if (protocol === 'HTTP') {
      const response = await app.inject({ url: '/api/v1/clipboard', headers: { ...headers, 'x-ozwell-lease-id': lease_id } });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.reason).toBe('stale_lease');
      expect(response.body).not.toContain('private clipboard');
      expect((await app.inject({ url: '/api/v1/windows', headers })).statusCode).toBe(200);
    } else {
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers } }));
      const response = await client.callTool({ name: 'get_clipboard', arguments: { lease_id } });
      expect(response.isError).toBe(true);
      expect(JSON.stringify(response)).toContain('stale_lease');
      expect(JSON.stringify(response)).not.toContain('private clipboard');
      expect((await client.callTool({ name: 'list_windows', arguments: {} })).isError).toBeFalsy();
    }
    expect(read).toHaveBeenCalledOnce();
    expect(lease.viewerControls('viewer')).toBe(true);
  } finally {
    await client.close();
    await app.close();
  }
});
