import { open, readFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';

const blank = Buffer.alloc(2050, ' ');
blank.write('OZWELL_PAIRING_SLOT_V1');
const blankChecksum = crc32(blank);

interface ImageLayout {
  version: number;
  length: number;
  slot: number;
  blockChecksumOffset: number;
  forkLength: number;
  volumeChecksum: number;
  forkChecksum: number;
  volumeShifts: number[];
  forkShifts: number[];
}

function isUint32(value: unknown) {
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 0xffffffff;
}

function validLayout(layout: ImageLayout, length: number) {
  return layout && layout.version === 1 && length === layout.length &&
    [layout.slot, layout.blockChecksumOffset, layout.forkLength].every(Number.isSafeInteger) &&
    layout.slot >= 0 && layout.slot + blank.length <= layout.forkLength &&
    layout.forkLength <= layout.blockChecksumOffset && layout.blockChecksumOffset + 8 <= length - 512 &&
    [layout.forkChecksum, layout.volumeChecksum].every(isUint32) &&
    [layout.forkShifts, layout.volumeShifts].every(table =>
      Array.isArray(table) && table.length === 32 && table.every(isUint32));
}

function updatedChecksum(original: number, difference: number, shifts: number[]) {
  for (let bit = 0; bit < 32; bit++) {
    if (difference & (1 << bit)) original ^= shifts[bit]!;
  }
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(original >>> 0);
  return bytes;
}

async function readAt(file: FileHandle, offset: number, length: number) {
  const bytes = Buffer.alloc(length);
  const result = await file.read(bytes, 0, length, offset);
  if (result.bytesRead !== length) throw new Error('Incomplete Mac installer.');
  return bytes;
}

async function inspectImage(path: string, layout: ImageLayout) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || !validLayout(layout, info.size)) throw new Error('Invalid Mac installer layout.');
    const [slot, checksum, trailer] = await Promise.all([
      readAt(file, layout.slot, blank.length),
      readAt(file, layout.blockChecksumOffset, 8),
      readAt(file, info.size - 512, 512),
    ]);
    const original = Buffer.alloc(6);
    original.writeUInt32BE(layout.volumeChecksum);
    if (!slot.equals(blank) || checksum.toString('ascii') !== original.toString('base64') ||
        trailer.toString('ascii', 0, 4) !== 'koly' || trailer.readBigUInt64BE(216) !== BigInt(layout.forkLength) ||
        trailer.readUInt32BE(88) !== layout.forkChecksum || trailer.readUInt32BE(360) !== crc32(original.subarray(0, 4)))
      throw new Error('Mac installer and layout differ.');
    return info;
  } finally {
    await file.close();
  }
}

/** Personalize only the invitation and UDIF checksums, streaming all signed content unchanged. */
export async function macPairingImage(link: string, directory: string): Promise<{length: number; stream: () => Readable}> {
  if (link.length > 2048 || !/^https?:\/\/(?:[a-z\d._-]+|\[[a-f\d:]+\])(?::\d+)?\/pair\/[A-Za-z0-9_-]{43}$/i.test(link))
    throw new Error('Invalid Mac pairing link.');
  const url = new URL(link);
  if (link !== url.origin + url.pathname || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new Error('Invalid Mac pairing origin.');

  const imagePath = join(directory, 'neb-macos.dmg');
  const layout = JSON.parse(await readFile(join(directory, 'neb-macos-layout.json'), 'utf8')) as ImageLayout;
  const info = await inspectImage(imagePath, layout);
  const slot = Buffer.alloc(blank.length, ' ');
  slot.write(link + '\n', 'ascii');
  const difference = crc32(slot) ^ blankChecksum;
  const volume = updatedChecksum(layout.volumeChecksum, difference, layout.volumeShifts);
  const encoded = Buffer.from(Buffer.concat([volume, Buffer.alloc(2)]).toString('base64'), 'ascii');
  const master = Buffer.alloc(4);
  master.writeUInt32BE(crc32(volume));
  const patches: Array<[number, Buffer]> = [
    [layout.slot, slot],
    [layout.blockChecksumOffset, encoded],
    [info.size - 512 + 88, updatedChecksum(layout.forkChecksum, difference, layout.forkShifts)],
    [info.size - 512 + 360, master],
  ];

  async function* chunks() {
    const file = await open(imagePath, 'r');
    try {
      const current = await file.stat();
      if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size || current.mtimeMs !== info.mtimeMs)
        throw new Error('Mac installer changed during download.');
      let start = 0;
      for (const [offset, replacement] of patches) {
        if (start < offset) yield* file.createReadStream({ start, end: offset - 1, autoClose: false });
        yield replacement;
        start = offset + replacement.length;
      }
      if (start < info.size) yield* file.createReadStream({ start, end: info.size - 1, autoClose: false });
    } finally {
      await file.close();
    }
  }
  return { length: info.size, stream: () => Readable.from(chunks(), { objectMode: false }) };
}
