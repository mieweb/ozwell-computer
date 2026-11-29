import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ReadStream, WriteStream } from 'node:tty';
import pino from 'pino';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { defaults, loadConfig } from '../../src/config.js';
import { buildServer, type AppContext } from '../../src/server.js';
import { buildMcp } from '../../src/mcp/server.js';
import { ASSETS, type Asset } from '../../src/neb/assets.js';
import { configureSharing, loadSharing } from '../../src/neb/sharing.js';
import { chooseAssets } from '../../src/neb/menu.js';
import { UnsharedDesktop } from '../../src/neb/unshared-desktop.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function directory() { const dir = await mkdtemp(join(tmpdir(), 'neb-assets-')); dirs.push(dir); return dir; }
const auth = { authorization: 'Bearer test-owner' };

describe('computer and Neb installation choices', () => {
  it('keeps independent names, ports, credentials and environment namespaces', () => {
    const computer = loadConfig({ OZWELL_COMPUTER_PORT: '8083', NEB_PORT: '2068' }).config;
    const neb = loadConfig({ OZWELL_COMPUTER_PORT: '8083', OZWELL_COMPUTER_TOKEN: 'vm-only', NEB_PORT: '2068' }, [], 'neb').config;
    expect(computer).toMatchObject({ service: 'computer', backend: 'x11', port: 8083 });
    expect(neb).toMatchObject({ service: 'neb', port: 2068, sharedAssets: [...ASSETS] });
    expect(neb.token).toBeUndefined();
    expect(neb.tokenFile).not.toBe(computer.tokenFile);
    expect(defaults().port).toBe(8080);
    expect(defaults('neb').port).toBe(2069);
    expect(() => loadConfig({}, ['--exec'], 'neb')).toThrow('configure');
    expect(() => loadConfig({ NEB_EXEC: 'true' }, [], 'neb')).toThrow('configure');
    expect(() => loadConfig({}, ['--spawn-xvfb'], 'neb')).toThrow('actual devices');
    expect(() => loadConfig({}, ['--no-auth'], 'neb')).toThrow('authentication');
  });

  it('defaults all assets on, persists opt-outs exactly, and rejects malformed policy', async () => {
    const dir = await directory(); const path = join(dir, 'sharing.json');
    expect((await loadSharing(path)).assets).toEqual([...ASSETS]);
    await configureSharing(['--share', 'shell', '--sharing-file', path]);
    expect((await loadSharing(path)).assets).toEqual(['shell']);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await configureSharing(['--share', 'none', '--sharing-file', path]);
    expect((await loadSharing(path)).assets).toEqual([]);
    const saved = await readFile(path, 'utf8');
    await expect(configureSharing(['--share', 'desktop,unknown', '--sharing-file', path])).rejects.toThrow('Choose');
    expect(await readFile(path, 'utf8')).toBe(saved);
    await expect(configureSharing(['--share', 'shell', '--fs-root', dir, '--sharing-file', path])).rejects.toThrow('files');
  });

  it('offers checkboxes initially checked, supports keyboard toggles and keeps saved choices', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() }) as unknown as ReadStream;
    const output = Object.assign(new PassThrough(), { isTTY: true }) as unknown as WriteStream;
    let drawn = ''; output.on('data', data => { drawn += data; });
    const pending = chooseAssets([...ASSETS], '/shared', input, output);
    expect(drawn.match(/\[x\]/g)).toHaveLength(3);
    input.emit('keypress', ' ', { name: 'space' }); // opt out of desktop
    input.emit('keypress', '', { name: 'down' });
    input.emit('keypress', '', { name: 'down' });
    input.emit('keypress', ' ', { name: 'space' }); // opt out of files
    input.emit('keypress', '\r', { name: 'return' });
    expect(await pending).toEqual(['shell']);
    const again = chooseAssets(['shell'], '/shared', input, output);
    input.emit('keypress', '\r', { name: 'return' });
    expect(await again).toEqual(['shell']);
    const cancelled = chooseAssets(['shell'], '/shared', input, output);
    input.emit('keypress', '', { name: 'escape' });
    await expect(cancelled).rejects.toThrow('cancelled');
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
  });
});

describe('Neb enforces owner choices on all local transports', () => {
  it.each([[], ['shell'], ['files'], ['desktop']] as Asset[][])('exposes only selected assets %j', async (...selected: Asset[]) => {
    const dir = await directory();
    const desktop = new UnsharedDesktop('macos');
    const ctx: AppContext = {
      config: { ...defaults('neb'), sharedAssets: selected, exec: selected.includes('shell') || selected.includes('files'), tokenFile: join(dir, 'token'), fsRoot: dir, strictResponses: true },
      desktop, log: pino({ level: 'silent' }), token: 'test-owner', version: 'test', a11y: null, ptyAvailable: false, updater: null, browser: null,
    };
    const app = await buildServer(ctx);
    const server = buildMcp(ctx, () => ({ id: 'tester', name: 'tester', kind: 'agent' }));
    const client = new Client({ name: 'owner-policy-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(st); await client.connect(ct);
      const names = (await client.listTools()).tools.map(tool => tool.name);
      expect(names).toContain('get_session');
      expect(names.includes('screenshot')).toBe(selected.includes('desktop'));
      expect(names.includes('run_command')).toBe(selected.includes('shell'));
      expect(names.includes('read_file')).toBe(selected.includes('files'));
      expect(names).not.toContain('update_computer');
      const caps = await app.inject({ url: '/api/v1/capabilities', headers: auth });
      expect(caps.statusCode).toBe(200);
      expect(caps.json().features.exec.available).toBe(selected.includes('shell'));
      expect(caps.json().features.files.available).toBe(selected.includes('files'));
      const session = (await app.inject({ url: '/api/v1/session', headers: auth })).json();
      expect(session.shared_assets).toEqual(selected);
      if (!selected.includes('desktop')) {
        for (const url of ['/api/v1/screenshot', '/api/v1/windows', '/api/v1/clipboard', '/websockify']) expect((await app.inject({ url, headers: auth })).statusCode, url).toBe(403);
        expect((await app.inject('/health')).statusCode).toBe(204);
      }
      if (!selected.includes('shell')) {
        expect((await app.inject({ method: 'POST', url: '/api/v1/exec', headers: auth, payload: { cmd: 'never-run' } })).statusCode).toBe(403);
        expect((await app.inject({ url: '/api/v1/pty', headers: auth })).statusCode).toBe(403);
        expect((await app.inject({ url: '/api/v1/exec/jobs', headers: auth })).statusCode).toBe(403);
      }
      if (!selected.includes('files')) {
        for (const url of ['/api/v1/fs?path=/', '/files/example?sig=irrelevant']) expect((await app.inject({ url, headers: auth })).statusCode, url).toBe(403);
      } else {
        const result = await client.callTool({ name: 'write_file', arguments: { path: 'selected.txt', content: 'owned files only' } });
        expect(result.isError).not.toBe(true);
        expect(await readFile(join(dir, 'selected.txt'), 'utf8')).toBe('owned files only');
      }
      for (const url of ['/api/v1/logs/entries', '/api/v1/traces', '/api/v1/events', '/api/v1/browser/cookies', '/api/v1/metrics']) expect((await app.inject({ url, headers: auth })).statusCode, url).toBe(403);
    } finally { await client.close(); await server.close(); await app.close(); await desktop.stop(); }
  });
});
