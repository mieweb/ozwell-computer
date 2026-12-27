import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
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
  it.each([
    ['windows', 'Connect Neb.cmd'],
    ['macos', 'Connect Neb.command'],
    ['linux', 'connect-neb.sh'],
  ] as const)('ships the correct launcher, bundled CLI and private link for %s', async (platform, launcherName) => {
    const result = await pairingInstaller(origin, token, platform, archivePath);
    expect(result.filename).toBe('ozwell-neb-' + platform + '.zip');
    expect(result.contentType).toBe('application/zip');
    const files = unzipSync(result.body);
    const launcher = strFromU8(files['Ozwell Neb/' + launcherName]!);
    expect(launcher).toContain('--package=./neb.tgz neb --pairing-link-file ./pairing.txt');
    expect(launcher).toContain('Node.js 24');
    expect(launcher).not.toContain(token);
    expect(strFromU8(files['Ozwell Neb/pairing.txt']!)).toBe(link + '\n');
    expect(Buffer.from(files['Ozwell Neb/neb.tgz']!)).toEqual(archive);
    expect(strFromU8(files['Ozwell Neb/README.txt']!)).toContain(launcherName);
    if (platform === 'windows') {
      expect(launcher).toContain('pushd "%~dp0"');
      expect(launcher).toContain('\r\n');
    } else if (process.platform !== 'win32') {
      execFileSync('sh', ['-n'], { input: launcher });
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
