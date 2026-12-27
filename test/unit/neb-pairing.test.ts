import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ReadStream, WriteStream } from 'node:tty';
import { expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { parsePairingLink, promptEnrollmentKey } from '../../src/neb/pairing.js';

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

const fixtureKey = 'a'.repeat(43);
const link = `https://orch.example:8443/pair/${fixtureKey}`;

it('separates the key from the daemon config and keeps port and state overrides', () => {
  const { config, args } = loadConfig({}, ['--port', '9001', link, '--connector-state-file', 'local.json'], 'neb');
  expect(config).toMatchObject({ orchestratorUrl: 'https://orch.example:8443', port: 9001, connectorStateFile: 'local.json' });
  expect(args.pairing?.key).toBe(fixtureKey);
  expect(JSON.stringify(config)).not.toContain(fixtureKey);
  expect(parsePairingLink(`http://[::1]:8080/pair/${fixtureKey}`).origin).toBe('http://[::1]:8080');
});

it('rejects malformed links and ambiguous credential sources without printing the supplied key', () => {
  for (const bad of [
    link + '?', link + '#', link + '/', link.replace('https:', 'http:'), link.replace('orch.', 'user@orch.'),
    link.replace('orch.', '@orch.'), link.replace('orch.', "o'rch."), link.replace('/pair/', '/else/../pair/'), link.replace('/pair/', '/pair/%2f'),
    link + '\n', link.replace(fixtureKey, 'short'), link.replace('/pair/', '\\pair/'),
  ]) {
    expect(() => parsePairingLink(bad)).toThrow('pairing link');
    expect(() => parsePairingLink(bad)).not.toThrow(fixtureKey);
  }
  expect(() => loadConfig({ NEB_ORCHESTRATOR_URL: 'https://different.example' }, [link], 'neb')).toThrow('different servers');
  expect(() => loadConfig({ NEB_ENROLLMENT_TOKEN_FILE: 'file' }, [link], 'neb')).toThrow('either');
  expect(() => loadConfig({}, [link, link], 'neb')).toThrow('exactly one');
});

it('reads a downloaded pairing file with Windows, Unix, or absent line endings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'neb-pairing-file-')), path = join(dir, 'pairing.txt');
  try {
    for (const ending of ['\r\n', '\n', '']) {
      await writeFile(path, link + ending);
      expect(loadConfig({}, ['--pairing-link-file', path], 'neb').args.pairing).toEqual(parsePairingLink(link));
    }
    await writeFile(path, link + '\n' + link);
    expect(() => loadConfig({}, [`--pairing-link-file=${path}`], 'neb')).toThrow('pairing link');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
