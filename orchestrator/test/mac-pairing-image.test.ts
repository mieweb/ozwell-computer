import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { crc32, gunzipSync, inflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { macPairingImage } from '../src/mac-pairing-image.ts';

const example = 'https://orchestrator.example.test/pair/';
const key = 'a'.repeat(43);
const fixture = new URL('./fixtures/mac-image/', import.meta.url);
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'neb-image-test-'));
  await writeFile(join(directory, 'neb-macos.dmg'), gunzipSync(await readFile(new URL('neb-macos.dmg.gz', fixture))));
  await writeFile(join(directory, 'neb-macos-layout.json'), await readFile(new URL('neb-macos-layout.json', fixture)));
});

afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

function verifyDisk(image: Buffer) {
  const trailer = image.subarray(-512);
  expect(trailer.toString('ascii', 0, 4)).toBe('koly');
  const xmlStart = Number(trailer.readBigUInt64BE(216));
  expect(trailer.readUInt32BE(88)).toBe(crc32(image.subarray(0, xmlStart)));
  const xml = image.toString('ascii', xmlStart, image.length - 512);
  const block = Buffer.from(/<data>(bWlzaA[A-Za-z0-9+/=]+)<\/data>/.exec(xml)![1]!, 'base64');
  const raw = Buffer.alloc(Number(block.readBigUInt64BE(16)) * 512);
  let volumeChecksum = 0;
  for (let i = 0; i < block.readUInt32BE(200); i++) {
    const entry = 204 + 40 * i;
    const type = block.readUInt32BE(entry);
    if (type === 0) volumeChecksum = crc32(Buffer.alloc(Number(block.readBigUInt64BE(entry + 16)) * 512), volumeChecksum);
    if (type !== 1 && type !== 0x80000005) continue;
    const sector = Number(block.readBigUInt64BE(entry + 8));
    const source = Number(block.readBigUInt64BE(entry + 24));
    const length = Number(block.readBigUInt64BE(entry + 32));
    const chunk = image.subarray(source, source + length);
    const uncompressed = type === 1 ? chunk : inflateSync(chunk);
    uncompressed.copy(raw, sector * 512);
    volumeChecksum = crc32(uncompressed, volumeChecksum);
  }
  expect(block.readUInt32BE(72)).toBe(volumeChecksum);
  expect(trailer.readUInt32BE(360)).toBe(crc32(block.subarray(72, 76)));
  return raw;
}

describe('macOS pairing image', () => {
  it('streams simultaneous invitations with independent, valid disk checksums', async () => {
    const urls = [example + key, example + 'b'.repeat(43)];
    const images = await Promise.all(urls.map(async link => {
      const download = await macPairingImage(link, directory);
      const bytes = await buffer(download.stream());
      expect(bytes.length).toBe(download.length);
      return verifyDisk(bytes);
    }));
    expect(images[0]!.includes(Buffer.from(urls[0] + '\n'))).toBe(true);
    expect(images[0]!.includes(Buffer.from(urls[1]!))).toBe(false);
    expect(images[1]!.includes(Buffer.from(urls[1] + '\n'))).toBe(true);
    expect(images[1]!.includes(Buffer.from(urls[0]!))).toBe(false);
  });

  it('rejects ambiguous invitations before opening the template', async () => {
    for (const link of ['http://public.example/pair/' + key, example + key + '?x=1',
      'https://wrong.example@other.test/pair/' + key, example + '\n' + key, example + key + key]) {
      await expect(macPairingImage(link, directory)).rejects.toThrow(/Mac pairing/);
    }
  });

  it('rejects a sidecar from a different disk before responding', async () => {
    const mismatched = await mkdtemp(join(tmpdir(), 'neb-image-mismatch-'));
    try {
      await writeFile(join(mismatched, 'neb-macos.dmg'), await readFile(join(directory, 'neb-macos.dmg')));
      const layout = JSON.parse(await readFile(join(directory, 'neb-macos-layout.json'), 'utf8'));
      layout.slot += 1;
      await writeFile(join(mismatched, 'neb-macos-layout.json'), JSON.stringify(layout));
      await expect(macPairingImage(example + key, mismatched)).rejects.toThrow(/layout differ/);
    } finally {
      await rm(mismatched, { recursive: true, force: true });
    }
  });

  it('reports missing release assets', async () => {
    await expect(macPairingImage(example + key, join(directory, 'missing'))).rejects.toThrow();
  });
});
