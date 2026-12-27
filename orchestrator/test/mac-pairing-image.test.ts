import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { macPairingImage } from '../src/mac-pairing-image.ts';

const example = 'https://orchestrator.example.test/pair/';
const key = 'a'.repeat(43);

describe('macOS pairing image', () => {
  it('isolates simultaneous invitations and updates the read-only disk image checksums', async () => {
    const first = example + key;
    const second = example + 'b'.repeat(43);
    const [left, right] = await Promise.all([macPairingImage(first), macPairingImage(second)]);
    expect(left.includes(Buffer.from(first + '\n'))).toBe(true);
    expect(left.includes(Buffer.from(second))).toBe(false);
    expect(right.includes(Buffer.from(second + '\n'))).toBe(true);
    expect(right.includes(Buffer.from(first))).toBe(false);
    for (const img of [left, right]) {
      const trailer = img.subarray(-512);
      expect(trailer.toString('ascii', 0, 4)).toBe('koly');
      const xmlStart = Number(trailer.readBigUInt64BE(216));
      expect(trailer.readUInt32BE(88)).toBe(crc32(img.subarray(0, xmlStart)));
      const xml = img.toString('ascii', xmlStart, img.length - 512);
      const block = Buffer.from(/<data>(bWlzaA[A-Za-z0-9+/=]+)<\/data>/.exec(xml)![1]!, 'base64');
      expect(block.readUInt32BE(72)).toBe(trailer.readUInt32BE(88));
      expect(trailer.readUInt32BE(360)).toBe(crc32(block.subarray(72, 76)));
    }
  });

  it('rejects unusable or ambiguous invitations before opening the template', async () => {
    for (const link of ['http://public.example/pair/' + key, example + key + '?x=1',
      'https://wrong.example@other.test/pair/' + key, example + '\n' + key, example + key + key]) {
      await expect(macPairingImage(link)).rejects.toThrow(/Mac pairing/);
    }
  });
});
