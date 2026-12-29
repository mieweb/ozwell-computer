// Run after building both checkouts. See docs/multi-agent.md for setup.
// The optional client checkout exercises a host's real registry and locked SDK.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import pino from 'pino';

const [, , baseline, host] = process.argv;
if (!baseline) throw new Error('Usage: npm run test:mcp-compat -- <baseline checkout> [host client checkout]');
const versions = { baseline: pathToFileURL(resolve(baseline) + '/'), current: new URL('../', import.meta.url) };
assert.notEqual(versions.baseline.href, versions.current.href);
const legacy = dir => readFileSync(new URL('docs/mcp-tools.json', dir), 'utf8');
assert.equal(legacy(versions.current), legacy(versions.baseline), 'The legacy catalog changed');
const token = 'fixture-computer', psk = 'fixture-proxy', owner = 'fixture-user', id = 'ozc-aaaaaaaaaa';
const log = pino({ level: 'silent' });
const listen = app => app.listen({ host: '127.0.0.1', port: 0 });

async function connectSdk(url, headers) {
  const client = new Client({ name: 'compat', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
  await client.connect(transport);
  return {
    tools: (await client.listTools()).tools,
    call: async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.content[0].text;
    },
    close: async () => {
      if (transport.sessionId) await transport.terminateSession();
      await client.close();
    },
  };
}

async function connectHost(url, headers) {
  const { connectMcpServer, assembleTools } = await import(pathToFileURL(resolve('src/index.js')));
  const client = await connectMcpServer({ url, headers, allowPrivateNetwork: true });
  const tools = await client.listTools();
  const registry = assembleTools({ sources: [{ kind: 'mcp', client, tools }] });
  return {
    tools, exposed: registry.tools,
    call: async (name, args) => {
      const result = await registry.dispatchTable[name].execute(args);
      return result?.output ?? result;
    },
    close: () => client.close(),
  };
}

// Only the provider is synthetic. Use the real HTTP orchestrator, instance
// client, MCP server and filesystem handlers from each version.
async function orchestrator(dir, internalUrl) {
  const { buildServer } = await import(new URL('orchestrator/src/server.ts', dir));
  const { InstanceClient } = await import(new URL('orchestrator/src/instance-client.ts', dir));
  const mcp = await import(new URL('orchestrator/src/mcp.ts', dir));
  const catalogs = mcp.loadCatalogs ? mcp.loadCatalogs({}) : { catalog: JSON.parse(legacy(dir)).tools };
  const target = { id, owner, token, internalUrl, status: 'running', stopped: false, externalUrl: 'https://viewer.invalid' };
  const provider = { scheme: 'fixture', get: async key => key === id ? target : null, list: async () => [target] };
  return buildServer({ provider, ...catalogs, client: new InstanceClient(), version: 'test', psk });
}

const expected = new Map();
async function exercise(base, proxied) {
  const headers = proxied ? { authorization: 'Bearer ' + psk, 'x-ozwell-user-id': owner } : { authorization: 'Bearer ' + token };
  const connection = await (host ? connectHost : connectSdk)(base + '/mcp', headers);
  try {
    const { tools, exposed, call } = connection;
    if (!expected.has(proxied)) expected.set(proxied, { tools, exposed });
    assert.deepEqual({ tools, exposed }, expected.get(proxied));
    assert.ok(!tools.some(tool => tool.inputSchema.properties?.lease_id));
    if (proxied) {
      const list = JSON.parse(await call('list_computers', {}));
      assert.equal(list.computers[0].viewer_url, 'https://viewer.invalid/?token=' + token);
    }
    const args = proxied ? { instance_id: id } : {};
    assert.equal(await call('read_file', { ...args, path: 'sample.txt' }), 'legacy client');
    assert.deepEqual(JSON.parse(await call('click', { ...args, x: 7, y: 9 })), { x: 7, y: 9 });
    console.log('Passed with %d tools', tools.length);
  } finally { await connection.close(); }
}

// Some hosts resolve their dependencies from the working directory.
if (host) process.chdir(resolve(host));
const fsRoot = mkdtempSync(join(tmpdir(), 'mcp-compat-'));
try {
  writeFileSync(join(fsRoot, 'sample.txt'), 'legacy client');
  for (const [computer, dir] of Object.entries(versions)) {
    const { buildServer } = await import(new URL('dist/server.js', dir));
    const { defaults } = await import(new URL('dist/config.js', dir));
    const { Desktop } = await import(new URL('dist/desktop.js', dir));
    const config = { ...defaults(), fsRoot, tokenFile: join(fsRoot, 'token') };
    const desktop = new Desktop(config.display, log);
    // Exercise tool validation and dispatch without interacting with a real display.
    desktop.pointerAction = async ({ x, y }) => ({ x, y });
    const app = await buildServer({ config, desktop, log, token, version: 'test', a11y: null,
      browser: null, updater: null, ptyAvailable: false });
    try {
      const url = await listen(app);
      console.log('Direct connection to %s computer', computer);
      await exercise(url, false);
      for (const [version, proxyDir] of Object.entries(versions)) {
        console.log('%s orchestrator with %s computer', version, computer);
        const proxy = await orchestrator(proxyDir, url);
        try { await exercise(await listen(proxy), true); }
        finally { await proxy.close(); }
      }
    } finally { await app.close(); }
  }
} finally { rmSync(fsRoot, { force: true, recursive: true }); }
