import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkDesktopLease } from './sessions/lease.js';
import { unsupported } from './errors.js';

export type ColorScheme = 'light' | 'dark';
export interface ThemeState { scheme: ColorScheme; set: boolean }

// GTK apps (xfsettingsd serves /Net/ThemeName), window borders (Greybird's xfwm4 themes) and the panel,
// whose dark-mode picks the GTK theme's dark variant. Not Greybird's GTK theme: it paints the panel dark always.
const SETTINGS: [channel: string, property: string, type: string, value: Record<ColorScheme, string>][] = [
  ['xsettings', '/Net/ThemeName', 'string', { light: 'Adwaita', dark: 'Adwaita-dark' }],
  ['xfwm4', '/general/theme', 'string', { light: 'Greybird', dark: 'Greybird-dark' }],
  ['xfce4-panel', '/panels/dark-mode', 'bool', { light: 'false', dark: 'true' }],
];
// Written once every setting is applied, so a choice that failed to apply still counts as unset.
const MARKER = join(homedir(), '.config', 'ozwell-computer', 'color-scheme');
const run = promisify(execFile);

/** The desktop's color scheme; `set` stays false until someone chooses one. */
export async function getTheme(): Promise<ThemeState> {
  const saved = await readFile(MARKER, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (saved === null) return { scheme: 'light', set: false };
  return { scheme: saved.trim() === 'dark' ? 'dark' : 'light', set: true };
}

const missing = (what: string) => (e: NodeJS.ErrnoException) => {
  throw e.code === 'ENOENT' ? unsupported('theme', `${what} is not installed`) : e;
};

// Names of this user's settings daemons on `display` (not another display's or user's).
async function daemonsOn(display: string) {
  const pids = (await readdir('/proc')).filter((d) => /^\d+$/.test(d));
  const comms = await Promise.all(pids.map((p) => readFile(`/proc/${p}/comm`, 'utf8').then((c) => c.trim(), () => '')));
  const named = pids.map((p, i) => [p, comms[i]]).filter(([, c]) => c === 'xfsettingsd' || c === 'xsettingsd');
  const ours = await Promise.all(named.map(async ([p]) => {
    const [st, env] = await Promise.all([stat(`/proc/${p}`), readFile(`/proc/${p}/environ`, 'utf8')]).catch(() => [null, ''] as const);
    return st?.uid === process.getuid?.() && env.split('\0').includes(`DISPLAY=${display}`);
  }));
  return named.filter((_, i) => ours[i]).map(([, c]) => c);
}

const onDisplay = (display: string) => ({ env: { ...process.env, DISPLAY: display } });

// xfconf only stores the theme; xfsettingsd publishes it to GTK apps. The XFCE session starts it,
// but not on a spawned Xvfb; and #26's xsettingsd keeps the XSETTINGS selection from it until replaced.
export async function ensureSettingsDaemon(display: string) {
  const running = await daemonsOn(display);
  if (running.includes('xfsettingsd') && !running.includes('xsettingsd')) return;
  // Ignored stdio: the forked daemon would otherwise hold our pipes open forever.
  checkDesktopLease();
  const child = spawn('xfsettingsd', ['--replace', '--daemon', '--disable-wm-check', '--sm-client-disable'], { ...onDisplay(display), stdio: 'ignore' });
  const exit = once(child, 'exit').then(([code]) => code as number | null, () => null);
  await once(child, 'spawn').catch(missing('xfsettingsd'));
  // The parent returns once the daemon has forked.
  const code = await Promise.race([exit, sleep(5000, 'timeout' as const)]);
  if (code !== 0) throw new Error(`xfsettingsd did not start (${code === 'timeout' ? 'no fork within 5 s' : `exit code ${code}`})`);
}

// --create makes the property when no channel default provides it (e.g. --spawn-xvfb hosts).
// allSettled: a failed write must not release the queue while the other is still running.
async function apply(scheme: ColorScheme, display: string) {
  const results = await Promise.allSettled(SETTINGS.map(([channel, property, type, value]) =>
    run('xfconf-query', ['-c', channel, '-p', property, '-n', '-t', type, '-s', value[scheme]], onDisplay(display))
      .catch(missing('xfconf-query'))));
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

let queue: Promise<unknown> = Promise.resolve();

/** Switch the GTK and window-manager themes live. With onlyIfUnset, an earlier choice wins. */
export function setTheme(scheme: ColorScheme, display: string, onlyIfUnset = false): Promise<ThemeState> {
  const next = queue.then(async (): Promise<ThemeState> => {
    const current = await getTheme();
    if (onlyIfUnset && current.set) return current;
    await ensureSettingsDaemon(display);
    checkDesktopLease();
    await apply(scheme, display);
    await mkdir(dirname(MARKER), { recursive: true });
    await writeFile(MARKER, `${scheme}\n`);
    return { scheme, set: true };
  });
  queue = next.catch(() => undefined);
  return next;
}
