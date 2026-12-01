import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pino from 'pino';
import type { BrowserBridge } from '../../src/browser/bridge.js';
import { spawn } from 'node:child_process';
import {
  chromiumCookie, findFirefoxProfile, stopFirefox, importFirefoxSession, importRecordPath, mozLz4, parseSessionStore, readCookieDatabase,
  readSessionStore,
} from '../../src/browser/firefox-import.js';
import { loadConfig } from '../../src/config.js';

const log = pino({ level: 'silent' });
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'oz-ffimport-')); dirs.push(d); return d; };

/** A mozLz4 file holding `data` as one literal-only LZ4 sequence (valid, if not compressed). */
function mozLz4Literal(data: Buffer): Buffer {
  const head = Buffer.alloc(12);
  head.write('mozLz40\0', 'latin1');
  head.writeUInt32LE(data.length, 8);
  const lens: number[] = [];
  if (data.length >= 15) { let n = data.length - 15; while (n >= 255) { lens.push(255); n -= 255; } lens.push(n); }
  return Buffer.concat([head, Buffer.from([Math.min(data.length, 15) << 4, ...lens]), data]);
}

describe('mozLz4', () => {
  it('decodes literal runs of any length, and back-references (overlapping too)', () => {
    for (const n of [0, 5, 15, 16, 300, 70000]) {
      const data = Buffer.from('x'.repeat(n).split('').map((_, i) => String.fromCharCode(97 + (i % 26))).join(''));
      expect(mozLz4(mozLz4Literal(data)).equals(data)).toBe(true);
    }
    // "abc", then copy 9 bytes from 3 back (overlapping): abcabcabcabc
    const head = Buffer.alloc(12);
    head.write('mozLz40\0', 'latin1');
    head.writeUInt32LE(12, 8);
    const block = Buffer.from([0x35, 0x61, 0x62, 0x63, 0x03, 0x00]);
    expect(mozLz4(Buffer.concat([head, block])).toString()).toBe('abcabcabcabc');
  });

  it('rejects other files and corrupt blocks instead of reading out of bounds', () => {
    expect(() => mozLz4(Buffer.from('{"windows":[]}'))).toThrow(/not a mozLz4/);
    const good = mozLz4Literal(Buffer.from('hello world'));
    expect(() => mozLz4(good.subarray(0, good.length - 3))).toThrow(/corrupt|truncated/);
    const badOffset = Buffer.concat([good.subarray(0, 12), Buffer.from([0x14, 0x61, 0x09, 0x00])]);
    badOffset.writeUInt32LE(6, 8);
    expect(() => mozLz4(badOffset)).toThrow(/corrupt/);
  });
});

describe('finding the Firefox profile', () => {
  const profile = (root: string, name: string) => { mkdirSync(join(root, name), { recursive: true }); writeFileSync(join(root, name, 'prefs.js'), ''); };

  it('takes the install default, as Debian\'s Firefox ESR does, over the Default=1 profile', async () => {
    const home = tmp();
    const root = join(home, '.config/mozilla/firefox');
    profile(root, 'vm4xlq4b.default');
    profile(root, 'cchz8obe.default-esr');
    writeFileSync(join(root, 'profiles.ini'), '[Profile1]\nName=default\nIsRelative=1\nPath=vm4xlq4b.default\nDefault=1\n\n' +
      '[Profile0]\nName=default-esr\nIsRelative=1\nPath=cchz8obe.default-esr\n\n[General]\nStartWithLastProfile=1\nVersion=2\n');
    writeFileSync(join(root, 'installs.ini'), '[3B6073811A6ABF12]\nDefault=cchz8obe.default-esr\nLocked=1\n');
    expect(await findFirefoxProfile(home)).toBe(join(root, 'cchz8obe.default-esr'));
  });

  it('falls back to profiles.ini and ~/.mozilla, and skips profiles that were never used', async () => {
    const home = tmp();
    const root = join(home, '.mozilla/firefox');
    mkdirSync(join(root, 'empty.default'), { recursive: true });
    profile(root, 'used.default-esr');
    writeFileSync(join(root, 'profiles.ini'), '[Profile0]\nIsRelative=1\nPath=empty.default\nDefault=1\n\n[Profile1]\nIsRelative=1\nPath=used.default-esr\n');
    expect(await findFirefoxProfile(home)).toBe(join(root, 'used.default-esr'));
    expect(await findFirefoxProfile(tmp())).toBeNull();
  });
});

const oa = { firstPartyDomain: '', geckoViewSessionContextId: '', partitionKey: '', privateBrowsingId: 0, userContextId: 0 };
const store = {
  windows: [{
    tabs: [
      { entries: [{ url: 'https://a.example/1' }, { url: 'https://a.example/2' }], index: 1 },
      { entries: [{ url: 'about:preferences' }], index: 1 },
      { entries: [{ url: 'https://hidden.example/' }], index: 1, hidden: true },
      { entries: [{ url: 'https://masterdaily.dev.webchart.app/webchart.cgi' }] },
    ],
  }],
  cookies: [
    { host: 'auth.mieweb.org', name: 'authentik_session', value: 's3cret', path: '/', secure: true, httponly: true, sameSite: 0, originAttributes: oa },
    { host: '.example.com', name: 'pref', value: 'v', path: '/x', sameSite: 256, originAttributes: oa },
    { host: 'container.example', name: 'c', value: 'v', path: '/', originAttributes: { ...oa, userContextId: 2 } },
    { host: 'partitioned.example', name: 'p', value: 'v', path: '/', originAttributes: { ...oa, partitionKey: '(https,top.example)' } },
  ],
};

describe('reading the profile', () => {
  it('the session store gives each open tab\'s current page and the session cookies of the default container', () => {
    const s = parseSessionStore(store);
    expect(s.tabs).toEqual(['https://a.example/1', 'https://masterdaily.dev.webchart.app/webchart.cgi']);
    expect(s.cookies).toEqual([
      { host: 'auth.mieweb.org', name: 'authentik_session', value: 's3cret', path: '/', secure: true, httpOnly: true, sameSite: 0 },
      { host: '.example.com', name: 'pref', value: 'v', path: '/x', secure: false, httpOnly: false, sameSite: 256 },
    ]);
  });

  it('reads the newest session store file (sessionstore.jsonlz4, written on quit, over the running backup)', async () => {
    const p = tmp();
    mkdirSync(join(p, 'sessionstore-backups'));
    writeFileSync(join(p, 'sessionstore-backups/recovery.jsonlz4'), mozLz4Literal(Buffer.from(JSON.stringify({ windows: [] }))));
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(join(p, 'sessionstore.jsonlz4'), mozLz4Literal(Buffer.from(JSON.stringify(store))));
    expect((await readSessionStore(p)).tabs).toHaveLength(2);
    expect(await readSessionStore(tmp())).toEqual({ tabs: [], cookies: [] });
  });

  it('cookies.sqlite gives the unexpired first-party cookies of the default container', async () => {
    const p = tmp();
    const db = new DatabaseSync(join(p, 'cookies.sqlite'));
    db.exec(`CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT,
      path TEXT, expiry INTEGER, lastAccessed INTEGER, creationTime INTEGER, isSecure INTEGER, isHttpOnly INTEGER,
      inBrowserElement INTEGER DEFAULT 0, sameSite INTEGER DEFAULT 0, schemeMap INTEGER DEFAULT 0)`);
    const add = db.prepare('INSERT INTO moz_cookies (originAttributes, name, value, host, path, expiry, isSecure, isHttpOnly, sameSite) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    add.run('', 'wc_session', 'abc', 'masterdaily.dev.webchart.app', '/', 2000000000, 1, 1, 1);
    add.run('', 'ms', 'x', '.example.com', '/', 2000000000000, 0, 0, 256);
    add.run('', 'old', 'x', 'example.com', '/', 1000, 0, 0, 0);
    add.run('^userContextId=1', 'work', 'x', 'example.com', '/', 2000000000, 0, 0, 0);
    db.close();
    expect(await readCookieDatabase(p, 1796000000)).toEqual([
      { host: 'masterdaily.dev.webchart.app', name: 'wc_session', value: 'abc', path: '/', secure: true, httpOnly: true, sameSite: 1, expires: 2000000000 },
      { host: '.example.com', name: 'ms', value: 'x', path: '/', secure: false, httpOnly: false, sameSite: 256, expires: 2000000000 },
    ]);
    expect(await readCookieDatabase(tmp())).toEqual([]);
  });

  it('recreates each cookie with chrome.cookies.set: domain or host-only, SameSite, expiry', () => {
    expect(chromiumCookie({ host: 'auth.mieweb.org', name: 'a', value: 'v', path: '/', secure: true, httpOnly: true, sameSite: 0 }))
      .toEqual({ url: 'https://auth.mieweb.org/', name: 'a', value: 'v', path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction' });
    expect(chromiumCookie({ host: '.example.com', name: 'b', value: 'v', path: '/x', secure: false, httpOnly: false, sameSite: 0, expires: 2000000000 }))
      .toEqual({ url: 'http://example.com/x', name: 'b', value: 'v', path: '/x', secure: false, httpOnly: false, sameSite: 'unspecified', domain: '.example.com', expirationDate: 2000000000 });
    expect(chromiumCookie({ host: 'h', name: 'c', value: '', path: '/', secure: false, httpOnly: false, sameSite: 2 }).sameSite).toBe('strict');
    expect(chromiumCookie({ host: 'h', name: 'c', value: '', path: '/', secure: false, httpOnly: false, sameSite: 256 }).sameSite).toBe('unspecified');
    expect(chromiumCookie({ host: '::1', name: 'c', value: '', path: '/', secure: false, httpOnly: false, sameSite: 1 }).url).toBe('http://[::1]/');
  });
});

describe('stopping Firefox', () => {
  const start = (script: string) => spawn('sh', ['-c', script], { stdio: 'ignore' });
  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

  it('closes its only window (a normal quit that writes the session)', async () => {
    const ff = start('sleep 60');
    const closed: string[] = [];
    const windows = {
      list: async () => [{ id: '0x1400002', pid: ff.pid! }, { id: '0x1600003', pid: 4242 }],
      close: async (id: string) => { closed.push(id); ff.kill('SIGKILL'); },
    };
    expect(await stopFirefox([ff.pid!], windows, 2000)).toBe('window');
    expect(closed).toEqual(['0x1400002']);
  });

  it('with several windows sends SIGTERM instead (closing them one by one would lose all but the last)', async () => {
    const ff = start('sleep 60');
    const closed: string[] = [];
    const windows = { list: async () => [{ id: '0x1', pid: ff.pid! }, { id: '0x2', pid: ff.pid! }], close: async (id: string) => { closed.push(id); } };
    expect(await stopFirefox([ff.pid!], windows, 2000)).toBe('sigterm');
    expect(closed).toEqual([]);
    expect(gone(ff.pid!)).toBe(true);
  });

  it('kills a Firefox that ignores both', async () => {
    const ff = start('trap "" TERM; while :; do sleep 1; done');
    await new Promise((r) => setTimeout(r, 200));
    expect(await stopFirefox([ff.pid!], null, 300)).toBe('sigkill');
    await new Promise((r) => setTimeout(r, 100));
    expect(gone(ff.pid!)).toBe(true);
  });
});

describe('importing into Chromium', () => {
  function firefoxHome(home = tmp()) {
    const p = join(home, '.config/mozilla/firefox/abc.default-esr');
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, 'prefs.js'), '');
    writeFileSync(join(home, '.config/mozilla/firefox/profiles.ini'), '[Profile0]\nIsRelative=1\nPath=abc.default-esr\nDefault=1\n');
    writeFileSync(join(p, 'sessionstore.jsonlz4'), mozLz4Literal(Buffer.from(JSON.stringify(store))));
    return home;
  }
  function fakes(connects = true) {
    const steps: string[] = [];
    const bridge = {
      whenConnected: async (ms: number) => { steps.push(`wait ${ms}`); return connects; },
      call: async (method: string, p: any) => { steps.push(`${method} ${p.name}`); if (p.name === 'pref') throw new Error('rejected'); return p; },
    } as unknown as BrowserBridge;
    const launch = async (command: string, args: string[]) => { steps.push(`launch ${command} ${args.join(' ')}`.trim()); };
    return { steps, bridge, launch };
  }

  it('closes a running Firefox, starts Chromium, sets the cookies, then opens the tabs, once', async () => {
    const home = firefoxHome();
    const { steps, bridge, launch } = fakes();
    const stopped: number[][] = [];
    const r = await importFirefoxSession({ bridge, log, launch, home, connectWaitMs: 1000, findPids: async () => [691], stop: async (p) => { stopped.push(p); return 'window'; } });
    expect(stopped).toEqual([[691]]);
    expect(steps).toEqual([
      'launch chromium', 'wait 1000', 'cookies.set authentik_session', 'cookies.set pref',
      'launch chromium https://a.example/1 https://masterdaily.dev.webchart.app/webchart.cgi',
    ]);
    expect(r).toMatchObject({ firefox_was_running: true, firefox_stopped_by: 'window', tabs: 2, cookies: 1, cookies_failed: 1 });
    // The record has counts, never cookie values.
    const saved = readFileSync(importRecordPath(home), 'utf8');
    expect(JSON.parse(saved)).toEqual(r);
    expect(saved).not.toContain('s3cret');
    expect(await importFirefoxSession({ bridge, log, launch, home, findPids: async () => [1] })).toBeNull();
    expect(steps).toHaveLength(5);
  });

  it('with Firefox closed, waits for Chromium to be started rather than starting it', async () => {
    const { steps, bridge, launch } = fakes();
    await importFirefoxSession({ bridge, log, launch, home: firefoxHome(), findPids: async () => [] });
    expect(steps[0]).toBe('wait Infinity');
    expect(steps).not.toContain('launch chromium');
  });

  it('records a desktop without a Firefox profile, so a Firefox installed later is never touched', async () => {
    const home = tmp();
    const { steps, bridge, launch } = fakes();
    expect(await importFirefoxSession({ bridge, log, launch, home, findPids: async () => [691] })).toMatchObject({ profile: null });
    expect(steps).toEqual([]);
    firefoxHome(home);
    expect(await importFirefoxSession({ bridge, log, launch, home, findPids: async () => [691] })).toBeNull();
    expect(steps).toEqual([]);
  });

  it('records it when Chromium\'s extension never connects', async () => {
    const { bridge, launch } = fakes(false);
    const r = await importFirefoxSession({ bridge, log, launch, home: firefoxHome(), connectWaitMs: 10, findPids: async () => [691], stop: async () => 'sigterm' });
    expect(r).toMatchObject({ cookies: 0, error: expect.stringContaining('did not connect') });
  });

  it('runs only where the packaged service turns it on', () => {
    expect(loadConfig({}).config.firefoxImport).toBe(false);
    expect(loadConfig({ OZWELL_COMPUTER_FIREFOX_IMPORT: '1' }).config.firefoxImport).toBe(true);
    expect(readFileSync(new URL('../../contrib/systemd/ozwell-computer.service', import.meta.url), 'utf8')).toMatch(/^Environment=OZWELL_COMPUTER_FIREFOX_IMPORT=1$/m);
  });
});
