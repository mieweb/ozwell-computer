import { createInterface } from 'node:readline';
import type { ReadStream, WriteStream } from 'node:tty';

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
