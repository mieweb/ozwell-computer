import { PassThrough } from 'node:stream';
import type { ReadStream, WriteStream } from 'node:tty';
import { expect, it } from 'vitest';
import { promptEnrollmentKey } from '../../src/neb/pairing.js';

function terminal() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; return this; } });
  const stderr = Object.assign(new PassThrough(), { isTTY: true });
  let displayed = '';
  stderr.on('data', chunk => { displayed += chunk.toString(); });
  const read = () => promptEnrollmentKey('https://orchestrator.example', stdin as unknown as ReadStream, stderr as unknown as WriteStream);
  return { stdin, displayed: () => displayed, read };
}

it('accepts a pasted key without echoing it and restores the terminal', async () => {
  const t = terminal();
  const key = t.read();
  expect(t.stdin.isRaw).toBe(true);
  t.stdin.write('a-one-time-fixture-key\r');
  await expect(key).resolves.toBe('a-one-time-fixture-key');
  expect(t.displayed()).toContain('https://orchestrator.example');
  expect(t.displayed()).not.toContain('a-one-time-fixture-key');
  expect(t.stdin.isRaw).toBe(false);
});

it('cancels on Ctrl-C and does not read a secret from nonterminal input', async () => {
  const t = terminal();
  const key = t.read();
  t.stdin.write('partial\x03');
  await expect(key).rejects.toThrow('cancelled');
  expect(t.displayed()).not.toContain('partial');
  expect(t.stdin.isRaw).toBe(false);
  t.stdin.isTTY = false;
  await expect(t.read()).rejects.toThrow('--enrollment-token-file');
});
