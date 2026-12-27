import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { expect, it } from 'vitest';
import { standaloneFilename, standaloneInstaller } from '../src/standalone-installer.ts';

it.each(['linux', 'windows'] as const)('streams the %s binary unchanged followed by each device invitation', async platform => {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-templates-'));
  const data = Buffer.from([0, 1, 255, 0, 2]);
  try {
    await writeFile(join(dir, standaloneFilename(platform, 'arm64')), data);
    const urls = ['a', 'b'].map(character => 'https://example.org/pair/' + character.repeat(43));
    await Promise.all(urls.map(async url => {
      const response = await standaloneInstaller(dir, platform, 'arm64', url);
      const expected = Buffer.concat([data, Buffer.from('\n' + url + '\n')]);
      expect(await buffer(response.stream())).toEqual(expected);
      expect(response.length).toBe(expected.length);
    }));
    await expect(standaloneInstaller(dir, platform, 'arm64', urls[0] + '\n')).rejects.toThrow();
    await expect(standaloneInstaller(dir, platform, 'x64', urls[0]!)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
