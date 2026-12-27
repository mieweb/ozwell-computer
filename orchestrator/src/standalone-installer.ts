import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';

export type StandalonePlatform = 'windows' | 'linux';
export type StandaloneArchitecture = 'x64' | 'arm64';

export const standaloneFilename = (platform: StandalonePlatform, architecture: StandaloneArchitecture) =>
  `neb-${platform}-${architecture}.${platform === 'windows' ? 'exe' : 'sh'}`;

/** Templates are immutable release assets. The invitation is data after the archive. */
export async function standaloneInstaller(directory: string, platform: StandalonePlatform, architecture: StandaloneArchitecture, pairingUrl: string) {
  const url = URL.parse(pairingUrl);
  if (!url || pairingUrl.length > 2048 || pairingUrl !== url.origin + url.pathname ||
      !/^\/pair\/[\w-]{43}$/.test(url.pathname) ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Invalid standalone pairing URL.');
  }
  const template = join(directory, standaloneFilename(platform, architecture));
  const info = await stat(template);
  if (!info.isFile() || !info.size) throw new Error('Invalid standalone installer template.');
  const invitation = Buffer.from(`\n${pairingUrl}\n`);
  return {
    length: info.size + invitation.length,
    stream: () => Readable.from((async function* () {
      yield* createReadStream(template, { end: info.size - 1 });
      yield invitation;
    })(), { objectMode: false }),
  };
}
