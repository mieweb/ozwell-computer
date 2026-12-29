// Opt-in setup for private Chromium on Docker. Run from the checkout with
//   node scripts/browser-seccomp.mjs
//   docker compose -f compose.yml -f compose.sessions.yml up -d --build
// On macOS insert -f compose.mac.yml immediately after -f compose.yml.
// Pin and verify the unmodified Moby default before adding the user namespace
// calls Chromium's sandbox needs (https://playwright.dev/docs/docker).
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';

const revision = '8c7b0d245fcc96dcb12ded02e1c2a976933cda90';
const expected = '3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406';
const url = `https://raw.githubusercontent.com/moby/profiles/${revision}/seccomp/default.json`;
const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
if (!response.ok) throw new Error(`Could not download Docker profile (HTTP ${response.status})`);
const body = await response.bytes();
if (createHash('sha256').update(body).digest('hex') !== expected)
  throw new Error('Docker profile checksum mismatch. No profile was written.');
const profile = JSON.parse(new TextDecoder().decode(body));
profile.syscalls.unshift({ names: ['clone', 'unshare', 'setns'], action: 'SCMP_ACT_ALLOW' });
const dir = new URL('../.pkg/', import.meta.url);
await mkdir(dir, { recursive: true });
await writeFile(new URL('browser-seccomp.json', dir), JSON.stringify(profile, null, 2) + '\n');
console.log('Wrote .pkg/browser-seccomp.json');
