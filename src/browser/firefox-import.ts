/**
 * Moves the desktop user's Firefox session into Chromium, once. Earlier versions drove
 * Firefox ESR; this one drives Chromium, which starts with an empty profile. On the first
 * server start of this version:
 *
 *  1. If the user has no Firefox profile, it records that and never looks again (so a
 *     Firefox someone installs later is left alone).
 *  2. Otherwise it closes the Firefox running that profile (found through the profile's
 *     lock, or the files it holds open), so it also stops using memory; Firefoxes running
 *     other profiles are left alone. With one
 *     window, it closes that window: Firefox quits as from its menu and writes its final
 *     session (sessionstore.jsonlz4). Closing several one by one would keep only the last
 *     in the session, so then (and if the window doesn't close within 30 s) it sends
 *     SIGTERM, which ends Firefox without that final write: the import then has the
 *     session Firefox saved while running (within 15 s of a change, an hour when idle).
 *     SIGKILL after another 30 s.
 *  3. It reads the profile: the open tabs and session cookies from the newest session
 *     store file, and the persistent cookies from cookies.sqlite. Only the default
 *     container's first-party cookies, as the cookie API.
 *  4. It starts Chromium if Firefox was running (also with nothing to import), waits for
 *     the extension, sets the cookies through it, and then opens the tabs.
 *  5. It records the outcome (counts only) in ~/.config/ozwell-computer/firefox-import.json.
 *     If Chromium doesn't start, its extension doesn't connect, it goes away while the
 *     cookies are set, or the tabs can't be opened, it records nothing and tries again on the next server start (setting a cookie again
 *     replaces it, so a partial run is simply repeated). firefox-import.pending keeps what
 *     it needs from the first try: that Firefox was running, so Chromium is started. It is
 *     written before Firefox is closed, so a server restarted meanwhile also counts.
 *
 * Sites see the same cookies, so a login usually carries over; one that ties its session
 * to the browser (user agent, client hints) may ask to sign in again.
 */
import { copyFile, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { Logger } from 'pino';
import { ApiError } from '../errors.js';
import type { BrowserBridge } from './bridge.js';

/** A cookie as Firefox keeps it, in cookies.sqlite or the session store. */
export interface FirefoxCookie {
  host: string; name: string; value: string; path: string;
  secure: boolean; httpOnly: boolean;
  /** Firefox's nsICookie value: 0 None, 1 Lax, 2 Strict, 256 not set. */
  sameSite: number;
  /** Unix seconds; undefined for a session cookie. */
  expires?: number;
}

export interface FirefoxSession { tabs: string[]; cookies: FirefoxCookie[] }

/** Decompresses Firefox's mozLz4 files: "mozLz40\0", the size, then one LZ4 block. */
export function mozLz4(buf: Buffer): Buffer {
  if (buf.length < 12 || buf.toString('latin1', 0, 8) !== 'mozLz40\0') throw new Error('not a mozLz4 file');
  const out = Buffer.alloc(buf.readUInt32LE(8));
  let i = 12;
  let o = 0;
  const length = (n: number) => {
    if (n !== 15) return n;
    for (;;) {
      if (i >= buf.length) throw new Error('truncated LZ4 block');
      const b = buf[i++];
      n += b;
      if (b !== 255) return n;
    }
  };
  while (i < buf.length) {
    const token = buf[i++];
    const literals = length(token >> 4);
    if (i + literals > buf.length || o + literals > out.length) throw new Error('corrupt LZ4 block');
    o += buf.copy(out, o, i, i + literals);
    i += literals;
    if (i >= buf.length) break; // the last sequence has literals only
    if (i + 2 > buf.length) throw new Error('truncated LZ4 block');
    const offset = buf.readUInt16LE(i);
    i += 2;
    const match = length(token & 15) + 4;
    if (offset === 0 || offset > o || o + match > out.length) throw new Error('corrupt LZ4 block');
    for (let s = o - offset, end = o + match; o < end;) out[o++] = out[s++];
  }
  if (o !== out.length) throw new Error('corrupt LZ4 block');
  return out;
}

/** "key=value" lines of an ini file, by section. */
function ini(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let cur: Map<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\[(.*)\]$/.exec(line);
    if (sec) { cur = new Map(); sections.set(sec[1], cur); continue; }
    const eq = line.indexOf('=');
    if (cur && eq > 0) cur.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return sections;
}

const exists = (p: string) => stat(p).then(() => true, () => false);

/**
 * The profile Debian's Firefox ESR uses: the install's default in installs.ini, else the
 * Default=1 profile in profiles.ini. Newer versions keep them in ~/.config/mozilla/firefox
 * (as on the fleet), older ones in ~/.mozilla/firefox.
 */
export async function findFirefoxProfile(home = homedir()): Promise<string | null> {
  for (const root of [join(home, '.config', 'mozilla', 'firefox'), join(home, '.mozilla', 'firefox')]) {
    const resolve = (path: string, relative = true) => (relative && !isAbsolute(path) ? join(root, path) : path);
    const candidates: string[] = [];
    const installs = await readFile(join(root, 'installs.ini'), 'utf8').catch(() => '');
    for (const s of ini(installs).values()) if (s.get('Default')) candidates.push(resolve(s.get('Default')!));
    const profiles = ini(await readFile(join(root, 'profiles.ini'), 'utf8').catch(() => ''));
    const listed = [...profiles.entries()].filter(([name, s]) => name.startsWith('Profile') && s.get('Path'));
    const path = (s: Map<string, string>) => resolve(s.get('Path')!, s.get('IsRelative') !== '0');
    for (const [, s] of listed) if (s.get('Default') === '1') candidates.push(path(s));
    for (const [, s] of listed) candidates.push(path(s));
    for (const c of candidates) if (await exists(join(c, 'prefs.js'))) return c;
  }
  return null;
}

/** Firefox's own sameSite numbers to the extension API's. */
function sameSite(c: FirefoxCookie): 'no_restriction' | 'lax' | 'strict' | 'unspecified' {
  if (c.sameSite === 1) return 'lax';
  if (c.sameSite === 2) return 'strict';
  // An explicit None is only valid (and only kept by Chromium) on a secure cookie.
  if (c.sameSite === 0 && c.secure) return 'no_restriction';
  return 'unspecified';
}

/** The chrome.cookies.set details that recreate a Firefox cookie. */
export function chromiumCookie(c: FirefoxCookie): Record<string, unknown> {
  const host = c.host.replace(/^\./, '');
  const literalIpv6 = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return {
    url: `${c.secure ? 'https' : 'http'}://${literalIpv6}${c.path}`,
    name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
    sameSite: sameSite(c),
    // Without a domain Chromium sets a host-only cookie, as Firefox's host without a dot.
    ...(c.host.startsWith('.') ? { domain: c.host } : {}),
    ...(c.expires !== undefined ? { expirationDate: c.expires } : {}),
  };
}

interface SessionStore {
  windows?: { tabs?: { entries?: { url?: string }[]; index?: number; hidden?: boolean }[] }[];
  cookies?: { host?: string; name?: string; value?: string; path?: string; secure?: boolean; httponly?: boolean; sameSite?: number;
    originAttributes?: { userContextId?: number; privateBrowsingId?: number; partitionKey?: string; firstPartyDomain?: string } }[];
}

/** Open tabs (http and https only) and session cookies from a session store file. */
export function parseSessionStore(json: SessionStore): FirefoxSession {
  const tabs: string[] = [];
  for (const w of json.windows ?? []) {
    for (const t of w.tabs ?? []) {
      if (t.hidden || !t.entries?.length) continue;
      const url = t.entries[Math.min(Math.max((t.index ?? t.entries.length) - 1, 0), t.entries.length - 1)]?.url;
      if (url && /^https?:\/\//i.test(url)) tabs.push(url);
    }
  }
  const cookies: FirefoxCookie[] = [];
  for (const c of json.cookies ?? []) {
    const oa = c.originAttributes ?? {};
    if (oa.userContextId || oa.privateBrowsingId || oa.partitionKey || oa.firstPartyDomain) continue;
    if (!c.host || !c.name) continue;
    cookies.push({ host: c.host, name: c.name, value: c.value ?? '', path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httponly, sameSite: c.sameSite ?? 256 });
  }
  return { tabs, cookies };
}

/** The newest of the session store files: sessionstore.jsonlz4 is written when Firefox quits. */
export async function readSessionStore(profile: string): Promise<FirefoxSession> {
  let newest: { path: string; mtime: number } | null = null;
  for (const f of ['sessionstore.jsonlz4', 'sessionstore-backups/recovery.jsonlz4', 'sessionstore-backups/previous.jsonlz4']) {
    const s = await stat(join(profile, f)).catch(() => null);
    if (s && (!newest || s.mtimeMs > newest.mtime)) newest = { path: join(profile, f), mtime: s.mtimeMs };
  }
  if (!newest) return { tabs: [], cookies: [] };
  return parseSessionStore(JSON.parse(mozLz4(await readFile(newest.path)).toString('utf8')));
}

/** Persistent first-party cookies of the default container that haven't expired. */
export async function readCookieDatabase(profile: string, now = Date.now() / 1000): Promise<FirefoxCookie[]> {
  const db = join(profile, 'cookies.sqlite');
  if (!(await exists(db))) return [];
  // A copy: never touch Firefox's own files (or its lock), and include its write-ahead log.
  const dir = await mkdtemp(join(tmpdir(), 'oz-firefox-cookies-'));
  try {
    await copyFile(db, join(dir, 'cookies.sqlite'));
    await copyFile(`${db}-wal`, join(dir, 'cookies.sqlite-wal')).catch(() => undefined);
    const { DatabaseSync } = await import('node:sqlite');
    const conn = new DatabaseSync(join(dir, 'cookies.sqlite'));
    try {
      const rows = conn.prepare(`SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies
        WHERE originAttributes = ''`).all() as { host: string; name: string; value: string; path: string; expiry: number;
        isSecure: number; isHttpOnly: number; sameSite: number }[];
      return rows.flatMap((r) => {
        // Seconds in older profiles, milliseconds in newer ones.
        const expires = r.expiry > 1e11 ? r.expiry / 1000 : r.expiry;
        if (!r.host || !r.name || !(expires > now)) return [];
        return [{ host: r.host, name: r.name, value: r.value ?? '', path: r.path || '/', secure: !!r.isSecure, httpOnly: !!r.isHttpOnly, sameSite: r.sameSite, expires }];
      });
    } finally {
      conn.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** PIDs of this user's Firefox main processes (not content or helper processes). */
export async function firefoxPids(uid = process.getuid?.()): Promise<number[]> {
  const pids: number[] = [];
  for (const p of await readdir('/proc').catch(() => [] as string[])) {
    if (!/^\d+$/.test(p)) continue;
    const comm = (await readFile(`/proc/${p}/comm`, 'utf8').catch(() => '')).trim();
    if (!/^firefox(-esr|-bin)?$/.test(comm)) continue;
    const status = await readFile(`/proc/${p}/status`, 'utf8').catch(() => '');
    if (uid !== undefined && Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== uid) continue;
    const cmdline = await readFile(`/proc/${p}/cmdline`, 'utf8').catch(() => '');
    if (cmdline.split('\0').includes('-contentproc')) continue;
    pids.push(Number(p));
  }
  return pids;
}

/**
 * Which of these Firefox processes run `profile`: the one its lock names (Firefox makes
 * <profile>/lock a symlink to "<address>:+<pid>"), and any with a file under it open.
 */
export async function profilePids(profile: string, pids: number[]): Promise<number[]> {
  const lock = await readlink(join(profile, 'lock')).catch(() => '');
  const locked = Number(/:\+(\d+)$/.exec(lock)?.[1]);
  const out: number[] = [];
  for (const pid of pids) {
    if (pid === locked) { out.push(pid); continue; }
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
    for (const fd of fds) {
      const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
      if (target.startsWith(profile + '/')) { out.push(pid); break; }
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Waits up to `ms` for the processes to exit; whether they did. */
async function exited(pids: number[], ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (pids.some(alive) && Date.now() < deadline) await sleep(250);
  return !pids.some(alive);
}

/** A desktop window, as the window manager lists it. */
export interface DesktopWindow { id: string; pid?: number | null }

/** How Firefox was stopped: by closing its window (a normal quit), by SIGTERM, or killed. */
export type StopMethod = 'window' | 'sigterm' | 'sigkill';

/**
 * Stops Firefox: closes its window if it has exactly one (a normal quit, which writes the
 * final session), else, or if that takes longer than `ms`, SIGTERM; SIGKILL after another
 * `ms`.
 */
export async function stopFirefox(pids: number[], windows: { list: () => Promise<DesktopWindow[]>; close: (id: string) => Promise<void> } | null,
  ms = 30_000): Promise<StopMethod> {
  const own = windows ? (await windows.list().catch(() => [] as DesktopWindow[])).filter((w) => w.pid != null && pids.includes(w.pid)) : [];
  if (own.length === 1) {
    await windows!.close(own[0].id).catch(() => undefined);
    if (await exited(pids, ms)) return 'window';
  }
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  if (await exited(pids, ms)) return 'sigterm';
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  return 'sigkill';
}

export interface ImportResult {
  at: string;
  profile: string | null;
  firefox_was_running?: boolean;
  /** How Firefox was closed (see stopFirefox). */
  firefox_stopped_by?: StopMethod;
  tabs?: number;
  cookies?: number;
  cookies_failed?: number;
}

export interface ImportOptions {
  bridge: BrowserBridge;
  log: Logger;
  /** Starts a program on the desktop (launchDetached). */
  launch: (command: string, args: string[]) => Promise<unknown>;
  home?: string;
  /** How long to wait for Chromium's extension after starting it. */
  connectWaitMs?: number;
  /** The desktop's windows, to close Firefox's as a normal quit. */
  windows?: { list: () => Promise<DesktopWindow[]>; close: (id: string) => Promise<void> } | null;
  /** This user's Firefox main processes (firefoxPids). */
  findPids?: () => Promise<number[]>;
  /** Which of them run the profile (profilePids). */
  matchProfile?: (profile: string, pids: number[]) => Promise<number[]>;
  /** Attempts per cookie when Chromium's extension goes away mid-import. */
  attempts?: number;
  stop?: (pids: number[]) => Promise<StopMethod>;
}

export const importRecordPath = (home = homedir()) => join(home, '.config', 'ozwell-computer', 'firefox-import.json');
const pendingPath = (home: string) => join(home, '.config', 'ozwell-computer', 'firefox-import.pending');

/** Chromium's extension went away (or never answered), as opposed to rejecting a cookie. */
const transport = (e: unknown) => e instanceof ApiError && e.reason === 'target_unavailable';

/** Runs the import unless it already ran (or found nothing) for this user. */
export async function importFirefoxSession(o: ImportOptions): Promise<ImportResult | null> {
  const home = o.home ?? homedir();
  const record = importRecordPath(home);
  if (await exists(record)) return null;
  const save = async (r: ImportResult) => {
    await mkdir(dirname(record), { recursive: true });
    await writeFile(record, JSON.stringify(r, null, 2) + '\n', { mode: 0o600 });
    return r;
  };
  const profile = await findFirefoxProfile(home);
  if (!profile) return save({ at: new Date().toISOString(), profile: null });

  // A retry after an interrupted import: Firefox was closed by the first try.
  const pending = JSON.parse(await readFile(pendingPath(home), 'utf8').catch(() => '{}')) as Partial<ImportResult>;
  const pids = await (o.matchProfile ?? profilePids)(profile, await (o.findPids ?? firefoxPids)());
  const running = pids.length > 0 || !!pending.firefox_was_running;
  let stoppedBy = pending.firefox_stopped_by;
  const remember = () => writeFile(pendingPath(home), JSON.stringify({ firefox_was_running: running, firefox_stopped_by: stoppedBy }) + '\n', { mode: 0o600 });
  await mkdir(dirname(record), { recursive: true });
  // Before closing Firefox: a server restarted while it closes still starts Chromium next time.
  await remember();
  if (pids.length) {
    o.log.info({ pids }, 'firefox import: closing Firefox');
    stoppedBy = await (o.stop ?? ((p) => stopFirefox(p, o.windows ?? null)))(pids);
    await remember();
  }
  const done = async (r: ImportResult) => { await save(r); await rm(pendingPath(home), { force: true }); return r; };

  const session = await readSessionStore(profile).catch((e) => {
    o.log.warn({ err: (e as Error).message }, 'firefox import: cannot read the session store');
    return { tabs: [], cookies: [] } as FirefoxSession;
  });
  const stored = await readCookieDatabase(profile).catch((e) => {
    o.log.warn({ err: (e as Error).message }, 'firefox import: cannot read cookies.sqlite');
    return [] as FirefoxCookie[];
  });
  // Session cookies first, so a persistent cookie of the same name, host and path wins.
  const byKey = new Map<string, FirefoxCookie>();
  for (const c of [...session.cookies, ...stored]) byKey.set(`${c.host}|${c.path}|${c.name}`, c);
  const cookies = [...byKey.values()];

  const result: ImportResult = { at: new Date().toISOString(), profile, firefox_was_running: running, ...(stoppedBy ? { firefox_stopped_by: stoppedBy } : {}), tabs: session.tabs.length, cookies: 0, cookies_failed: 0 };
  // Firefox was closed: replace it with Chromium, also when there's nothing to bring over.
  // If that fails, record nothing: the next start tries again (the pending file says why).
  if (running) {
    try {
      await o.launch('chromium', []);
    } catch (e) {
      o.log.warn({ err: (e as Error).message }, 'firefox import: cannot start Chromium; trying again at the next start');
      return null;
    }
  }
  if (!cookies.length && !session.tabs.length) return done(result);

  const waitMs = o.connectWaitMs ?? 120_000;
  // Not started by us: whenever someone starts Chromium.
  if (!(await o.bridge.whenConnected(running ? waitMs : Infinity))) {
    o.log.warn('firefox import: Chromium\'s extension did not connect; trying again at the next start');
    return null;
  }
  for (const c of cookies) {
    for (let attempt = 1; ; attempt++) {
      try {
        await o.bridge.call('cookies.set', chromiumCookie(c));
        result.cookies!++;
        break;
      } catch (e) {
        if (!transport(e)) { result.cookies_failed!++; break; }
        // The extension went away (Chromium closed or restarting): wait for it, then retry.
        if (attempt >= (o.attempts ?? 3) || !(await o.bridge.whenConnected(waitMs))) {
          o.log.warn({ err: (e as Error).message }, 'firefox import: Chromium\'s extension went away; trying again at the next start');
          return null;
        }
      }
    }
  }
  if (session.tabs.length) {
    try {
      await o.launch('chromium', session.tabs);
    } catch (e) {
      // Record nothing: the next start sets the cookies again (harmless) and reopens the tabs.
      o.log.warn({ err: (e as Error).message }, 'firefox import: cannot open the tabs; trying again at the next start');
      return null;
    }
  }
  o.log.info({ ...result, profile: undefined }, 'firefox import: done');
  return done(result);
}
