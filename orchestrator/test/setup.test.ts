import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { installService, runSetup } from '../src/setup.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function guest() {
  const root = mkdtempSync(join(tmpdir(), 'orchestrator-setup-'));
  dirs.push(root);
  const config = join(root, 'etc/default/ozwell-computer-orchestrator');
  const unit = join(root, 'etc/systemd/system/ozwell-computer-orchestrator.service');
  const current = join(root, 'opt/ozwell-orchestrator/current');
  const calls: string[] = [];
  const fake = { archive: 'package A', fail: '', units: '' };
  for (const dir of [dirname(config), dirname(unit), dirname(current)]) mkdirSync(dir, { recursive: true });
  const run = (command: string, args: string[]) => {
    calls.push(`${command} ${args[0]}`);
    if (fake.fail === args[0]) { fake.fail = ''; throw new Error('simulated failure'); }
    if (command === 'systemctl') return args[0] === 'list-unit-files' ? fake.units : '';
    if (args[0] === 'pack') {
      writeFileSync(join(args.at(-1)!, 'deploy.tgz'), fake.archive);
      return JSON.stringify([{ filename: 'deploy.tgz' }]);
    }
    const launcher = join(args[2]!, 'node_modules/@mieweb/ozwell-orchestrator/bin/ozwell-orchestrator');
    mkdirSync(dirname(launcher), { recursive: true });
    writeFileSync(launcher, 'launcher');
    return '';
  };
  const setup = (origin = 'https://orchestrator.example.test', node = '/usr/bin/node') => installService(origin, '/npx/cache/pkg', node, root, run);
  return { config, unit, current, calls, fake, setup };
}

describe('Linux service setup', () => {
  it('installs a durable package, private credential, persistent registry and service that signals readiness', () => {
    const g = guest(); g.setup();
    const settings = parseEnv(readFileSync(g.config, 'utf8'));
    expect(settings).toMatchObject({ ORCHESTRATOR_PUBLIC_URL: 'https://orchestrator.example.test', ORCHESTRATOR_HOST: '0.0.0.0', ORCHESTRATOR_PORT: '8080', ORCHESTRATOR_DEVICE_MODE: 'true', ORCHESTRATOR_DATA_DIR: '/var/lib/ozwell-orchestrator' });
    expect(settings.ORCHESTRATOR_TOKEN).toMatch(/^[\w-]{43}$/);
    expect(statSync(g.config).mode & 0o777).toBe(0o600);
    const unit = readFileSync(g.unit, 'utf8');
    expect(unit).toContain('DynamicUser=yes');
    expect(unit).toContain('StateDirectory=ozwell-orchestrator');
    expect(unit).toContain('Environment=HOME=/var/lib/ozwell-orchestrator');
    expect(unit).toContain('Type=notify');
    expect(unit).toContain('ExecStart=/usr/bin/node /opt/ozwell-orchestrator/current/');
    expect(unit).not.toContain(settings.ORCHESTRATOR_TOKEN);
    expect(readlinkSync(g.current)).toMatch(/^releases\/[a-f0-9]{64}$/);
    expect(g.calls).toContain('systemctl restart');
  });

  it('preserves settings and secrets, restores their permissions and leaves an active same-build service running on retry', () => {
    const g = guest(); g.setup();
    appendFileSync(g.config, 'ORCHESTRATOR_MAX_INSTANCES=2\n');
    chmodSync(g.config, 0o644);
    const before = readFileSync(g.config);
    g.calls.length = 0; g.setup();
    expect(readFileSync(g.config)).toEqual(before);
    expect(statSync(g.config).mode & 0o777).toBe(0o600);
    expect(g.calls).not.toContain('npm install');
    expect(g.calls).not.toContain('systemctl restart');
    expect(g.calls).toContain('systemctl start');
  });

  it('leaves a conflicting unit, configuration or public origin untouched', () => {
    const g = guest();
    g.fake.units = 'ozwell-computer-orchestrator.service enabled enabled';
    expect(() => g.setup()).toThrow('existing systemd unit');
    expect(existsSync(g.config)).toBe(false);
    g.fake.units = ''; writeFileSync(g.config, 'CUSTOM=1\n');
    expect(() => g.setup()).toThrow('Existing settings');
    expect(readFileSync(g.config, 'utf8')).toBe('CUSTOM=1\n');
    rmSync(g.config); writeFileSync(g.unit, '[Unit]\nDescription=Managed elsewhere\n');
    expect(() => g.setup()).toThrow('different service');
    expect(existsSync(g.config)).toBe(false);
    rmSync(g.unit); g.setup();
    const saved = readFileSync(g.config);
    expect(() => g.setup('https://different.example.test')).toThrow('public origin');
    expect(readFileSync(g.config)).toEqual(saved);
  });

  it('can retry failed staging and activation and rolls a failed package or Node upgrade back to the working release', () => {
    const g = guest();
    g.fake.fail = 'install';
    expect(() => g.setup()).toThrow('simulated failure');
    expect(existsSync(g.config)).toBe(false);
    g.fake.fail = 'restart';
    expect(() => g.setup()).toThrow('simulated failure');
    const credentials = readFileSync(g.config);
    g.setup();
    const previous = readlinkSync(g.current);
    const oldUnit = readFileSync(g.unit);
    g.fake.archive = 'changed build with same npm version';
    g.fake.fail = 'restart';
    expect(() => g.setup(undefined, '/usr/local/bin/node')).toThrow('simulated failure');
    expect(readlinkSync(g.current)).toBe(previous);
    expect(readFileSync(g.unit)).toEqual(oldUnit);
    g.setup(undefined, '/usr/local/bin/node');
    expect(readlinkSync(g.current)).not.toBe(previous);
    expect(readFileSync(g.unit, 'utf8')).toContain('ExecStart=/usr/local/bin/node ');
    expect(readFileSync(g.config)).toEqual(credentials);
  });

  it('accepts an untouched older unit template, restores it after a failed migration, and respects operator edits', () => {
    const g = guest(); g.setup();
    const path = join(dirname(g.current), '.active-release');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const recorded = JSON.parse(readFileSync(path, 'utf8'));
    const currentUnit = recorded.unit;
    const olderUnit = currentUnit.replace('TimeoutStartSec=30s', 'TimeoutStartSec=20s');
    expect(olderUnit).not.toBe(currentUnit);
    recorded.unit = olderUnit;
    recorded.unitSha256 = createHash('sha256').update(olderUnit).digest('hex');
    writeFileSync(path, JSON.stringify(recorded));
    writeFileSync(g.unit, olderUnit);
    g.fake.fail = 'restart';
    expect(() => g.setup()).toThrow('simulated failure');
    expect(readFileSync(g.unit, 'utf8')).toBe(olderUnit);
    g.setup();
    expect(readFileSync(g.unit, 'utf8')).toBe(currentUnit);
    expect(JSON.parse(readFileSync(path, 'utf8')).unitSha256).toBe(createHash('sha256').update(currentUnit).digest('hex'));
    appendFileSync(g.unit, '# my customizations\n');
    expect(() => g.setup()).toThrow('different service');
    expect(readFileSync(g.unit, 'utf8')).toContain('# my customizations');
  });

  it('refuses to use an activation receipt writable by another user as a record of installed files', () => {
    const g = guest(); g.setup();
    chmodSync(join(dirname(g.current), '.active-release'), 0o666);
    expect(() => g.setup()).toThrow('writable only by its owner');
  });

  it('restarts the selected release when an earlier setup stopped after switching its symlink', () => {
    const g = guest(); g.setup();
    g.fake.archive = 'package B'; g.fake.fail = 'daemon-reload';
    expect(() => g.setup()).toThrow('simulated failure');
    g.calls.length = 0; g.setup();
    expect(g.calls).toContain('systemctl restart');
    g.calls.length = 0; g.setup();
    expect(g.calls).toContain('systemctl start');
    expect(g.calls).not.toContain('systemctl restart');
  });

  it('does not follow a symlink supplied in place of the service environment', () => {
    const g = guest();
    const other = g.config + '.other';
    writeFileSync(other, 'untouched', { mode: 0o644 });
    symlinkSync(other, g.config);
    expect(() => g.setup()).toThrow('regular file');
    expect(readFileSync(other, 'utf8')).toBe('untouched');
    expect(statSync(other).mode & 0o777).toBe(0o644);
  });

  it.each(['http://host.test', 'https://host.test/mcp', 'https://host.test?token=x', 'https://x@y.test', 'https://host.test#x'])('rejects invalid public origin %s before accessing the system', url => {
    expect(() => runSetup(['--public-url', url])).toThrow('HTTPS origin');
  });
});
