import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it } from 'vitest';
import { pairingInstaller } from '../src/pairing-installer.ts';

it.runIf(process.platform === 'win32')('runs the downloaded CMD in a Windows console and hands the link to Neb', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'Ozwell Test & Setup '));
  const stage = join(dir, 'temporary files');
  const origin = 'https://example.test';
  const key = 'w'.repeat(43);
  const archive = Buffer.from('stand-in Neb package for this console test');
  try {
    await mkdir(stage);
    const source = join(dir, 'fixture.tgz');
    await writeFile(source, archive);
    const download = await pairingInstaller(origin, key, 'windows', source);
    await writeFile(join(dir, download.filename), download.body);
    // Capture the exact files and arguments the launcher would hand to npx.
    await writeFile(join(dir, 'npx.cmd'), [
      '@echo off',
      '> "%NEB_TEST_DIR%\\args.txt" echo %*',
      'copy /b neb.tgz "%NEB_TEST_DIR%\\saved.tgz" >nul || exit /b 1',
      'copy /b pairing.txt "%NEB_TEST_DIR%\\saved-link.txt" >nul || exit /b 1',
      'exit /b 0',
    ].join('\r\n'));
    // A new console has the TTY required by the interactive sharing checklist.
    const open = [
      '$ErrorActionPreference = "Stop"',
      '$p = Start-Process -FilePath $env:ComSpec -ArgumentList "/d","/c","ozwell-neb-windows.cmd" -WorkingDirectory $env:NEB_TEST_DIR -WindowStyle Hidden -PassThru',
      'if (-not $p.WaitForExit(30000)) { taskkill /T /F /PID $p.Id; throw "Launcher did not exit" }',
      'exit $p.ExitCode',
    ].join('\n');
    const env = { ...process.env, NEB_TEST_DIR: dir, TEMP: stage };
    const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'Path';
    Object.assign(env, { [pathKey]: dir + delimiter + process.env[pathKey] });
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', open], { cwd: dir, env, timeout: 45000 });
    expect((await readFile(join(dir, 'args.txt'), 'utf8')).trim()).toBe('--yes --package=./neb.tgz neb --pairing-link-file ./pairing.txt');
    expect((await readFile(join(dir, 'saved-link.txt'), 'utf8')).trim()).toBe(origin + '/pair/' + key);
    expect(await readFile(join(dir, 'saved.tgz'))).toEqual(archive);
    expect(await readdir(stage)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 55000);
