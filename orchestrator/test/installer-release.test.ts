import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { installDownloads } from '../src/installer-release.ts';

afterEach(() => vi.unstubAllGlobals());

it('publishes complete pinned installers, verifies on retry and discards a failed transfer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'neb-release-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const body = 'integration test binary';
  const release = {
    tag: 'neb-standalone-v0.1.5',
    files: [{ name: 'neb-windows-x64.exe', sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length }],
  };
  const fetchRelease = vi.fn().mockResolvedValueOnce(new Response('x'.repeat(body.length)));
  vi.stubGlobal('fetch', fetchRelease);
  await expect(installDownloads(dir, release)).rejects.toThrow('incorrect download');
  expect(await readdir(dir)).toEqual([]);
  fetchRelease.mockResolvedValueOnce(new Response(body));
  const result = await installDownloads(dir, release);
  const file = join(result, release.files[0]!.name);
  expect(await readFile(file, 'utf8')).toBe(body);
  expect(await installDownloads(dir, release)).toBe(result);
  expect(fetchRelease).toHaveBeenCalledTimes(2);
  await writeFile(file, 'y'.repeat(body.length));
  await expect(installDownloads(dir, release)).rejects.toThrow('Wrong installer digest');
});
