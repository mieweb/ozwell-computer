import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { ReadStream, WriteStream } from 'node:tty';

export interface PairingLink { origin: string; key: string }

/** Validate before parsing: URL normalization must not turn unrelated paths into pairing links. */
export function parsePairingLink(value: string): PairingLink {
  const parts = /^(https?:\/\/(?:[A-Za-z0-9._-]+|\[[A-Fa-f0-9:.]+\])(?::[0-9]+)?)\/pair\/([A-Za-z0-9_-]{43})$/.exec(value);
  const origin = parts && URL.parse(parts[1]!);
  if (!origin || value.length > 2048 || /[\x00-\x20\x7f]/.test(value) ||
      (origin.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))
    throw new Error('Use the complete HTTPS pairing link from Add device on your Orchestrator.');
  return { origin: origin.origin, key: parts![2]! };
}

/** Downloaded launchers keep the credential in a local file rather than the child command line. */
export function readPairingLinkFile(path: string): PairingLink {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 2050) throw new Error('The pairing link file must contain one URL.');
    const data = Buffer.alloc(2051);
    const bytes = readSync(fd, data, 0, data.length, 0);
    return parsePairingLink(data.toString('utf8', 0, bytes).replace(/\r?\n$/, ''));
  } finally { closeSync(fd); }
}

/** Read the first-pairing credential locally, without echo or terminal history. */
export async function promptEnrollmentKey(origin: string, input: ReadStream = process.stdin, output: WriteStream = process.stderr): Promise<string> {
  if (!input.isTTY || !output.isTTY)
    throw new Error('First pairing needs a terminal for the one-time key. Use --enrollment-token-file <file> for unattended pairing.');
  const wasRaw = input.isRaw;
  // Terminal mode disables OS echo. Omitting readline's output also disables its local echo.
  const terminal = createInterface({ input, terminal: true, historySize: 0 });
  const cancel = () => terminal.close();
  process.once('SIGTERM', cancel);
  try {
    output.write(`Paste the one-time key from ${origin} (input hidden), then press Enter: `);
    const line = await new Promise<string>((resolve, reject) => {
      terminal.once('line', resolve);
      terminal.once('SIGINT', cancel);
      terminal.once('close', () => reject(new Error('Device pairing cancelled.')));
    });
    const key = line.trim();
    if (!key || key.length > 256) throw new Error('Enter the one-time key shown on your Orchestrator dashboard.');
    return key;
  } finally {
    process.off('SIGTERM', cancel);
    terminal.close();
    if (wasRaw) input.setRawMode(true);
    output.write('\n');
  }
}
