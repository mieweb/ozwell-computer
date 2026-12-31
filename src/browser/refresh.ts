import { readdir, readFile, readlink } from 'node:fs/promises';
import type { Logger } from 'pino';
import type { BrowserBridge } from './bridge.js';

export const INSTALLED_EXTENSION = '/usr/share/chromium/extensions/ozwell-computer/manifest.json';
const CHROMIUM = '/usr/lib/chromium/chromium';

/** This user's Chromium browser processes: not its renderers and helpers (--type=...). */
async function browserPids(): Promise<number[]> {
  const pids: number[] = [];
  for (const pid of (await readdir('/proc').catch(() => [] as string[])).filter((p) => /^\d+$/.test(p))) {
    // Chromium rewrites its command line into one string (its process title), so check the binary.
    if (await readlink(`/proc/${pid}/exe`).catch(() => '') !== CHROMIUM) continue;
    if (!/(^|[\s\0])--type=/.test(await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => ''))) pids.push(Number(pid));
  }
  return pids;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * After an upgrade, a Chromium that was already running keeps the old extension, and so does
 * a restarted one until /etc/chromium.d/ozwell-computer drops its cached copy on a cold start.
 * Restart it once when it reports a different build than the installed one. SIGTERM lets it
 * save the session, which the RestoreOnStartup policy reopens.
 */
export async function restartStaleChromium(o: {
  bridge: BrowserBridge; log: Logger; launch: () => Promise<unknown>;
  installed?: string; waitMs?: number; pids?: () => Promise<number[]>; kill?: (pid: number, sig: NodeJS.Signals) => void;
}): Promise<boolean> {
  const { pids = browserPids, kill = process.kill } = o;
  const want = JSON.parse(await readFile(o.installed ?? INSTALLED_EXTENSION, 'utf8').catch(() => 'null'))?.version_name;
  // Not installed, or a copy that make install didn't stamp (development).
  if (typeof want !== 'string' || want.includes('@')) return false;
  if (!(await pids()).length || !(await o.bridge.whenConnected(o.waitMs ?? 60_000))) return false;
  const running = o.bridge.info()?.build ?? null;
  if (running === want) return false;
  o.log.info({ running, installed: want }, 'restarting Chromium to load the updated ozwell-computer extension');
  for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
    for (const pid of await pids()) try { kill(pid, sig); } catch { /* already gone */ }
    for (let i = 0; i < 100 && (await pids()).length; i++) await sleep(100);
    if (!(await pids()).length) break;
  }
  await o.launch();
  return true;
}
