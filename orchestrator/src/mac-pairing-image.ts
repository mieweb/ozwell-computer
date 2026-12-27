import { readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { crc32, gunzipSync } from 'node:zlib';

const templatePath = join(dirname(findPackageJSON(import.meta.url)!), 'installers/macos/connect-neb.dmg.gz');
const slotMarker = Buffer.from('OZWELL_PAIRING_SLOT_V1');
const slotLength = 2050;
const trailerLength = 512;

async function loadImage() {
  // build.py normalizes this Mac-built, single-volume UDRO template and verifies
  // its block map. The app and its bundled CLI are immutable across invitations.
  const bytes = gunzipSync(await readFile(templatePath), { maxOutputLength: 16 * 1024 * 1024 });
  const trailer = bytes.length - trailerLength;
  if (trailer < 0 || bytes.toString('ascii', trailer, trailer + 4) !== 'koly')
    throw new Error('Invalid Mac installer template.');
  const xmlStart = Number(bytes.readBigUInt64BE(trailer + 216));
  const xml = bytes.toString('ascii', xmlStart, trailer);
  // "mish" identifies Apple's block map. Its CRC32 field begins at byte 72,
  // a base64 group boundary. Eight encoded characters carry CRC plus two zeros.
  const block = /<data>(bWlzaA[A-Za-z0-9+/=]+)<\/data>/.exec(xml);
  const slot = bytes.indexOf(slotMarker);
  if (!block || slot < 0 || slot + slotLength > xmlStart) throw new Error('Incomplete Mac installer template.');
  const encodedCrcOffset = xmlStart + block.index + '<data>'.length + (72 / 3 * 4);
  return { bytes, slot, trailer, xmlStart, encodedCrcOffset };
}

let template: ReturnType<typeof loadImage> | undefined;

/** Personalize the disk's invitation file without modifying Connect Neb.app. */
export async function macPairingImage(link: string): Promise<Buffer> {
  if (link.length > 2048 || !/^https?:\/\/(?:[a-z\d._-]+|\[[a-f\d:]+\])(?::\d+)?\/pair\/[A-Za-z0-9_-]{43}$/i.test(link))
    throw new Error('Invalid Mac pairing link.');
  const url = new URL(link);
  if (link !== url.origin + url.pathname || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new Error('Invalid Mac pairing origin.');

  template ??= loadImage().catch(error => { template = undefined; throw error; });
  const { bytes, slot, trailer, xmlStart, encodedCrcOffset } = await template;
  const image = Buffer.from(bytes);
  image.fill(0x20, slot, slot + slotLength);
  image.write(link + '\n', slot, 'ascii');

  // Apple's read-only UDIF uses one raw HFS+ partition. Its block checksum and
  // data-fork checksum match; the master checksum covers the big-endian block CRC.
  const checksum = Buffer.alloc(6);
  checksum.writeUInt32BE(crc32(image.subarray(0, xmlStart)));
  image.write(checksum.toString('base64'), encodedCrcOffset, 'ascii');
  checksum.copy(image, trailer + 88, 0, 4);
  image.writeUInt32BE(crc32(checksum.subarray(0, 4)), trailer + 360);
  return image;
}
