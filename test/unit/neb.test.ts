import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { EmergencyCircuit, emergencyPath, fireEmp, rearmEmp } from '../../src/neb/emergency.js';
import { loadConfig, parseArgs } from '../../src/config.js';
import { Desktop } from '../../src/desktop.js';
import { buildServer, type AppContext } from '../../src/server.js';
import { buildMcp } from '../../src/mcp/server.js';

const dirs: string[] = [];
const circuits: EmergencyCircuit[] = [];
afterEach(async () => {
  for (const circuit of circuits.splice(0)) circuit.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'neb-emp-test-')); dirs.push(dir);
  const path = join(dir, 'neb.emp');
  const circuit = new EmergencyCircuit(path); circuits.push(circuit);
  return { dir, path, circuit };
}

describe('Neb emergency control', () => {
  it('uses port 2069 and keeps emergency controls local and mutually exclusive', () => {
    expect(loadConfig({}).config.port).toBe(8080);
    expect(loadConfig({}, [], 'neb').config.port).toBe(2069);
    expect(parseArgs(['--emp']).emp).toBe(true);
    expect(parseArgs(['--rearm']).rearm).toBe(true);
    expect(() => parseArgs(['--emp', '--rearm'])).toThrow('either');
    expect(() => parseArgs(['--emp', '--print-mcp-tools'])).toThrow('catalog');
    expect(emergencyPath({ tokenFile: '/one/token' })).toBe(join('/one', 'neb.emp'));
    expect(emergencyPath(loadConfig({ NEB_EMP_FILE: '/custom/stop' }).config)).toBe('/custom/stop');
    expect(emergencyPath(loadConfig({}, ['--emp-file', '/explicit/stop']).config)).toBe('/explicit/stop');
  });

  it('latches an active daemon, refuses live rearm and stays blocked even if the file is removed', async () => {
    const { path, circuit } = await setup();
    let trips = 0;
    circuit.start(() => { trips++; });
    circuit.assertSafe();
    fireEmp(path);
    expect(JSON.parse(await readFile(path, 'utf8')).version).toBe(1);
    expect(() => rearmEmp(path)).toThrow('Stop Nebuchadnezzar');
    expect(() => circuit.assertSafe()).toThrow('EMP is latched');
    await unlink(path);
    expect(() => circuit.assertSafe()).toThrow('EMP is latched');
    expect(trips).toBe(1);
  });

  it('refuses restart until stopped and explicitly rearmed, without losing the latch on close', async () => {
    const { path, circuit } = await setup();
    circuit.start(() => {});
    expect(() => new EmergencyCircuit(path).start(() => {})).toThrow('already owns');
    fireEmp(path);
    circuit.close();
    const next = new EmergencyCircuit(path); circuits.push(next);
    expect(() => next.start(() => {})).toThrow('latched');
    rearmEmp(path);
    next.start(() => {});
    expect(() => next.assertSafe()).not.toThrow();
  });

  it('detects a local trip while idle, without waiting for a remote request', async () => {
    const { path, circuit } = await setup();
    const tripped = new Promise<void>((resolve) => circuit.start(resolve));
    fireEmp(path);
    await Promise.race([tripped, new Promise((_, reject) => setTimeout(() => reject(new Error('EMP monitor did not trip')), 2000).unref())]);
    expect(() => circuit.assertSafe()).toThrow('latched');
  });

  it('can always trip even if startup or rearm left a stale control lock', async () => {
    const { path, circuit } = await setup();
    let tripped = false;
    circuit.start(() => { tripped = true; });
    await writeFile(`${path}.control.lock`, 'stale local control');
    expect(() => fireEmp(path)).not.toThrow();
    expect(() => circuit.assertSafe()).toThrow('EMP is latched');
    expect(tripped).toBe(true);
    expect(() => rearmEmp(path)).toThrow('busy');
  });

  it('blocks HTTP, signed files, websocket upgrades and in-memory MCP even with valid credentials', async () => {
    const { path, dir, circuit } = await setup();
    circuit.start(() => {});
    const log = pino({ level: 'silent' });
    const config = loadConfig({}, ['--token-file', join(dir, 'token')]).config;
    const desktop = new Desktop(config.display, log);
    const ctx: AppContext = { config, desktop, log, token: 'local-secret', version: 'test', a11y: null, ptyAvailable: false, updater: null, browser: null, emergency: circuit };
    const app = await buildServer(ctx);
    const server = buildMcp(ctx, () => ({ id: 'agent', name: 'agent', kind: 'agent' }));
    const client = new Client({ name: 'emp-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(st); await client.connect(ct);
      const headers = { authorization: 'Bearer local-secret' };
      expect((await app.inject({ url: '/api/v1/capabilities', headers })).statusCode).toBe(200);
      expect((await client.listTools()).tools.some((t) => t.name === 'emp' || t.name === 'rearm')).toBe(false);
      fireEmp(path);
      for (const url of ['/api/v1/capabilities', '/health', '/files/example?sig=ignored', '/websockify']) {
        const result = await app.inject({ url, headers });
        expect(result.statusCode, url).toBe(403);
        expect(result.json().error.feature).toBe('neb.emp');
      }
      const result = await client.callTool({ name: 'get_session' });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('neb.emp');
    } finally { await client.close(); await server.close(); await app.close(); }
  });
});
