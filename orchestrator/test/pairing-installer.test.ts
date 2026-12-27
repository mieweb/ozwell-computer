import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pairingInstaller } from '../src/pairing-installer.ts';

const origin = 'https://orchestrator.test:8443';
const token = 'k'.repeat(43);
const link = origin + '/pair/' + token;
const archive = Buffer.from('bundled archive fixture');
let dir: string, archivePath: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ozwell-installer-'));
  archivePath = join(dir, 'neb.tgz');
  await writeFile(archivePath, archive);
});

afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe('downloadable Neb setup', () => {
  it('ships a Windows batch file that stages the exact CLI and pairs from a private link file', async () => {
    const { filename, body, contentType } = await pairingInstaller(origin, token, 'windows', archivePath);
    expect(filename).toBe('ozwell-neb-windows.cmd');
    expect(contentType).toBe('application/octet-stream');
    const script = body.toString();
    expect(script).toMatch(/^@echo off\r\n/);
    expect(script).toContain('>pairing.txt echo ' + link + '\r\n');
    expect(script).toContain('call npx.cmd --yes --package=./neb.tgz neb --pairing-link-file ./pairing.txt');
    expect(script).toContain('setlocal DisableDelayedExpansion');
    expect(script).toMatch(/exit \/b 1\r\n:NEB_CLI_ARCHIVE\r\n/);
    const setup = join(dir, 'Windows setup & test.cmd');
    const work = await mkdtemp(join(dir, 'stage-'));
    await writeFile(setup, body);
    const unpack = /^node -e "(.+)" \|\| goto cleanup\r?$/m.exec(script)![1]!;
    execFileSync(process.execPath, ['-e', unpack], { cwd: work, env: { ...process.env, NEB_SETUP_SOURCE: setup } });
    expect(await readFile(join(work, 'neb.tgz'))).toEqual(archive);
  });

  it('ships a standalone Linux sh script containing the pairing data and exact CLI', async () => {
    const { filename, contentType, body } = await pairingInstaller(origin, token, 'linux', archivePath);
    expect(filename).toBe('ozwell-neb-linux.sh');
    expect(contentType).toContain('shellscript');
    const script = body.toString();
    expect(script).toMatch(/^#!\/bin\/sh\n/);
    expect(script).toContain(link + '\nOZWELL_PAIRING');
    expect(script).toContain('umask 077');
    expect(script).toContain('npx --yes --package=./neb.tgz neb --pairing-link-file ./pairing.txt');
    expect(script).not.toContain(link + '/neb.tgz');
    if (process.platform !== 'win32') {
      execFileSync('sh', ['-n'], { input: script });
      const unpack = /(node -e "[^\n]+" <<'OZWELL_ARCHIVE'\n[^]*?\nOZWELL_ARCHIVE)\n/.exec(script)![1]!;
      const work = await mkdtemp(join(dir, 'stage-'));
      execFileSync('sh', [], { input: unpack + '\n', cwd: work, env: { ...process.env, PATH: dirname(process.execPath) + ':' + process.env.PATH } });
      expect(await readFile(join(work, 'neb.tgz'))).toEqual(archive);
    }
  });

  it('streams a POSIX launcher that retrieves the matching archive and uses a terminal for setup', async () => {
    const { body, contentType, filename } = await pairingInstaller(origin, token, null, archivePath);
    expect(filename).toBe('connect-neb.sh');
    expect(contentType).toContain('shellscript');
    const script = body.toString();
    expect(script).toContain('url = "' + link + '/neb.tgz"');
    expect(script).toContain('setup_neb </dev/tty');
    expect(script).toContain('umask 077');
    expect(script).toContain('--pairing-link-file ./pairing.txt');
    if (process.platform !== 'win32') execFileSync('sh', ['-n'], { input: script });
  });

  it.each([
    ['https://example.test/other', token], ['https://example.test?x=1', token], ['http://insecure.test', token],
    ['https://user@example.test', token], ["https://a'hi.test", token], ['https://a&whoami.test', token],
    [origin, 'short'], [origin, token + '\n'], [origin, token.slice(1) + "'"],
  ])('rejects unexpected origins or pairing data before producing a script', async (badOrigin, badToken) => {
    await expect(pairingInstaller(badOrigin, badToken, null, archivePath)).rejects.toThrow();
  });

  it('permits local development over loopback', async () => {
    const script = await pairingInstaller('http://[::1]:8080', token, null, archivePath);
    expect(script.body.toString()).toContain('http://[::1]:8080/pair/' + token);
  });
});
