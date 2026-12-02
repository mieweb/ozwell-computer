import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pino from 'pino';
import type { BrowserBridge } from '../../src/browser/bridge.js';
import { spawn } from 'node:child_process';
import {
  chromiumCookie, findFirefoxProfile, profilePids, stopFirefox, importFirefoxSession, importRecordPath, mozLz4, parseSessionStore, readCookieDatabase,
  readSessionStore,
} from '../../src/browser/firefox-import.js';
import { loadConfig } from '../../src/config.js';
import { ApiError } from '../../src/errors.js';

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

describe('the Firefox running a profile', () => {
  it('is the one the profile\'s lock names, or one holding a file in it open', async () => {
    const profile = tmp();
    writeFileSync(join(profile, 'cookies.sqlite'), '');
    symlinkSync('127.0.1.1:+691', join(profile, 'lock'));
    const holder = spawn('sh', ['-c', `exec 3<"${join(profile, 'cookies.sqlite')}"; sleep 60`], { stdio: 'ignore' });
    const other = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 300));
      expect(await profilePids(profile, [691, holder.pid!, other.pid!])).toEqual([691, holder.pid!]);
      expect(await profilePids(tmp(), [691, other.pid!])).toEqual([]);
    } finally {
      holder.kill('SIGKILL');
      other.kill('SIGKILL');
    }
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
  function fakes(connects: boolean | boolean[] = true, gone: string[] = []) {
    const steps: string[] = [];
    const waits = Array.isArray(connects) ? [...connects] : null;
    const bridge = {
      whenConnected: async (ms: number) => { steps.push(`wait ${ms}`); return waits ? (waits.shift() ?? false) : connects; },
      call: async (method: string, p: any) => {
        steps.push(`${method} ${p.name}`);
        if (gone.includes(p.name)) throw new ApiError('target_unavailable', 'Chromium disconnected before answering (did it close?)');
        if (p.name === 'pref') throw new ApiError('invalid_request', 'Chromium: rejected');
        return p;
      },
    } as unknown as BrowserBridge;
    const launch = async (command: string, args: string[]) => { steps.push(`launch ${command} ${args.join(' ')}`.trim()); };
    return { steps, bridge, launch };
  }

  it('closes a running Firefox, starts Chromium, sets the cookies, then opens the tabs, once', async () => {
    const home = firefoxHome();
    const { steps, bridge, launch } = fakes();
    const stopped: number[][] = [];
    const r = await importFirefoxSession({ bridge, log, launch, home, connectWaitMs: 1000, findPids: async () => [691, 700], matchProfile: async () => [691],
      stop: async (p) => { stopped.push(p); return 'window'; } });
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
    expect(await importFirefoxSession({ bridge, log, launch, home, findPids: async () => [1], matchProfile: async (_, p) => p })).toBeNull();
    expect(steps).toHaveLength(5);
    expect(existsSync(join(home, '.config/ozwell-computer/firefox-import.pending'))).toBe(false);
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

  it('leaves a Firefox running another profile alone', async () => {
    const { steps, bridge, launch } = fakes();
    let stopped = false;
    const r = await importFirefoxSession({ bridge, log, launch, home: firefoxHome(), findPids: async () => [700], matchProfile: async () => [],
      stop: async () => { stopped = true; return 'window'; } });
    expect(stopped).toBe(false);
    expect(r).toMatchObject({ firefox_was_running: false });
    expect(steps).not.toContain('launch chromium');
  });

  it('starts Chromium in place of a Firefox it closed, also with nothing to bring over', async () => {
    const home = firefoxHome();
    writeFileSync(join(home, '.config/mozilla/firefox/abc.default-esr/sessionstore.jsonlz4'),
      mozLz4Literal(Buffer.from(JSON.stringify({ windows: [{ tabs: [{ entries: [{ url: 'about:blank' }] }] }] }))));
    const { steps, bridge, launch } = fakes();
    const r = await importFirefoxSession({ bridge, log, launch, home, findPids: async () => [691], matchProfile: async (_, p) => p, stop: async () => 'window' });
    expect(steps).toEqual(['launch chromium']);
    expect(r).toMatchObject({ tabs: 0, cookies: 0 });
    expect(existsSync(importRecordPath(home))).toBe(true);
  });

  it('when Chromium cannot be started, records nothing, and starts it on a later start', async () => {
    const home = firefoxHome();
    writeFileSync(join(home, '.config/mozilla/firefox/abc.default-esr/sessionstore.jsonlz4'),
      mozLz4Literal(Buffer.from(JSON.stringify({ windows: [{ tabs: [{ entries: [{ url: 'about:blank' }] }] }] }))));
    const { steps, bridge, launch } = fakes();
    const failing = async () => { throw new Error('spawn chromium EAGAIN'); };
    expect(await importFirefoxSession({ bridge, log, launch: failing, home, findPids: async () => [691], matchProfile: async (_, p) => p, stop: async () => 'window' })).toBeNull();
    expect(existsSync(importRecordPath(home))).toBe(false);
    // Firefox is gone now; the pending record says it was running, so Chromium is started.
    expect(await importFirefoxSession({ bridge, log, launch, home, findPids: async () => [] })).toMatchObject({ firefox_was_running: true, firefox_stopped_by: 'window' });
    expect(steps).toEqual(['launch chromium']);
  });

  it('a server restarted while Firefox closes still starts Chromium and imports on the next start', async () => {
    const home = firefoxHome();
    const { steps, bridge, launch } = fakes();
    // The first run dies while closing Firefox (the stop never returns).
    void importFirefoxSession({ bridge, log, launch, home, findPids: async () => [691], matchProfile: async (_, p) => p, stop: () => new Promise(() => undefined) });
    for (let i = 0; i < 50 && !existsSync(join(home, '.config/ozwell-computer/firefox-import.pending')); i++) await new Promise((r) => setTimeout(r, 10));
    const r = await importFirefoxSession({ bridge, log, launch, home, connectWaitMs: 10, findPids: async () => [] });
    expect(r).toMatchObject({ firefox_was_running: true, tabs: 2 });
    expect(steps[0]).toBe('launch chromium');
  });

  it('when the tabs cannot be opened, records nothing, and sets the cookies and opens them on a later start', async () => {
    const home = firefoxHome();
    const { steps, bridge, launch } = fakes();
    const tabsFail = async (command: string, args: string[]) => { if (args.length) throw new Error('spawn chromium EAGAIN'); return launch(command, args); };
    const opts = { bridge, log, home, connectWaitMs: 10, matchProfile: async (_: string, p: number[]) => p, stop: async () => 'window' as const };
    expect(await importFirefoxSession({ ...opts, launch: tabsFail, findPids: async () => [691] })).toBeNull();
    expect(existsSync(importRecordPath(home))).toBe(false);
    expect(await importFirefoxSession({ ...opts, launch, findPids: async () => [] })).toMatchObject({ tabs: 2, cookies: 1 });
    expect(steps.filter((x) => x === 'cookies.set authentik_session')).toHaveLength(2);
    expect(steps.at(-1)).toBe('launch chromium https://a.example/1 https://masterdaily.dev.webchart.app/webchart.cgi');
  });

  it('when Chromium\'s extension never connects or goes away, records nothing and finishes on a later start', async () => {
    const home = firefoxHome();
    const opts = { log, home, connectWaitMs: 10, findPids: async () => [691], matchProfile: async (_: string, p: number[]) => p, stop: async () => 'window' as const };
    // Never connects.
    let f = fakes(false);
    expect(await importFirefoxSession({ ...opts, bridge: f.bridge, launch: f.launch })).toBeNull();
    expect(existsSync(importRecordPath(home))).toBe(false);
    // Connects, then goes away while the first cookie is set, and doesn't come back.
    f = fakes([true, false], ['authentik_session']);
    expect(await importFirefoxSession({ ...opts, bridge: f.bridge, launch: f.launch })).toBeNull();
    expect(f.steps).toEqual(['launch chromium', 'wait 10', 'cookies.set authentik_session', 'wait 10']);
    expect(existsSync(importRecordPath(home))).toBe(false);
    // Next start: Firefox is gone now, but it was running, so Chromium is started again;
    // a dropped connection that comes back is retried in place.
    let dropped = false;
    f = fakes([true, true]);
    const call = (f.bridge as any).call;
    (f.bridge as any).call = async (m: string, p: any) => {
      if (!dropped && p.name === 'authentik_session') { dropped = true; f.steps.push(`${m} ${p.name} (dropped)`); throw new ApiError('target_unavailable', 'gone'); }
      return call(m, p);
    };
    const r = await importFirefoxSession({ ...opts, bridge: f.bridge, launch: f.launch, findPids: async () => [] });
    expect(f.steps).toEqual([
      'launch chromium', 'wait 10', 'cookies.set authentik_session (dropped)', 'wait 10', 'cookies.set authentik_session', 'cookies.set pref',
      'launch chromium https://a.example/1 https://masterdaily.dev.webchart.app/webchart.cgi',
    ]);
    expect(r).toMatchObject({ firefox_was_running: true, firefox_stopped_by: 'window', cookies: 1, cookies_failed: 1 });
    expect(existsSync(join(home, '.config/ozwell-computer/firefox-import.pending'))).toBe(false);
  });

  it('runs only where the packaged service turns it on', () => {
    expect(loadConfig({}).config.firefoxImport).toBe(false);
    expect(loadConfig({ OZWELL_COMPUTER_FIREFOX_IMPORT: '1' }).config.firefoxImport).toBe(true);
    expect(readFileSync(new URL('../../contrib/systemd/ozwell-computer.service', import.meta.url), 'utf8')).toMatch(/^Environment=OZWELL_COMPUTER_FIREFOX_IMPORT=1$/m);
  });
});
