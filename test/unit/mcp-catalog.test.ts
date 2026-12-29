import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';
import { makeApp } from '../helpers.js';

function printCatalog(...flags: string[]) {
  return execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--print-mcp-tools', ...flags], {
    encoding: 'utf8',
    // An installed server's deployment settings must not opt old exporters into a new schema.
    env: { ...process.env, OZWELL_COMPUTER_MULTI_AGENT: 'true', OZWELL_COMPUTER_EXEC: 'true' },
  });
}

describe('MCP catalogs', () => {
  it.each([
    { mode: 'legacy', multiAgent: false, file: 'mcp-tools.json', flags: [] },
    { mode: 'worker', multiAgent: true, file: 'mcp-tools.multi-agent.json', flags: ['--multi-agent'] },
  ])('matches the $mode CLI export to the checked-in catalog and live tools/list', async ({ multiAgent, file, flags }) => {
    const json = readFileSync(new URL('../../docs/' + file, import.meta.url), 'utf8');
    expect(printCatalog(...flags)).toBe(json);

    const { app } = await makeApp({ multiAgent });
    const client = new Client({ name: 'catalog-test', version: '1' });
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const headers = { authorization: 'Bearer secret-token', ...(multiAgent && { 'x-ozwell-worker-id': 'test-worker' }) };
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers } });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))).toEqual(JSON.parse(json).tools);
      const names = tools.map(t => t.name);
      expect(names.includes('create_session')).toBe(multiAgent);
      expect(names.includes('run_command')).toBe(!multiAgent);
      const click = tools.find(t => t.name === 'click')!.inputSchema;
      expect(click.required?.includes('lease_id')).toBe(multiAgent);
      if (!multiAgent) expect(tools.some(t => t.inputSchema.properties?.lease_id)).toBe(false);
    } finally {
      await transport.terminateSession().catch(() => {});
      await client.close();
      await app.close();
    }
  });

  it('keeps --no-exec restrictions in both exports', () => {
    for (const flags of [[], ['--multi-agent']]) {
      const { tools } = JSON.parse(printCatalog('--no-exec', ...flags));
      const names = tools.map((t: { name: string }) => t.name);
      for (const name of ['read_file', 'run_command', 'get_cookies', 'create_session', 'shell_session', 'browser_session']) {
        expect(names).not.toContain(name);
      }
      expect(names.includes('acquire_computer')).toBe(flags.length > 0);
    }
  });
});
