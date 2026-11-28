import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import type { DesktopSessionStatus } from '../session.js';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
export type MacSessionProbe = () => Promise<DesktopSessionStatus>;
export type MacSessionRunner = (file: string, args: string[], input?: string) => Promise<string>;

/** No shell, consent prompt, window capture, login, or session switching. */
const run: MacSessionRunner = (file, args, input) => new Promise((resolve, reject) => {
  const child = execFile(file, args, { encoding: 'utf8', timeout: 2000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  // plutil consumes only the ioreg output passed here, never an inherited stdin.
  child.stdin?.on('error', () => { /* execFile's callback reports process failure */ });
  child.stdin?.end(input);
});

/** IORegistry's console-session evidence is optional: absent fields never mean unlocked. */
export function macSessionStatus(value: unknown, identity: { uid: number; name: string; generation: string }): DesktopSessionStatus {
  const root = record(Array.isArray(value) ? value[0] : value);
  const fallback: DesktopSessionStatus = {
    state: 'unknown', session_id: `macos:${identity.uid}`, session_generation: identity.generation,
    user: { id: String(identity.uid), name: identity.name }, reason: 'macOS console-session evidence is unavailable',
  };
  if (!root || !Array.isArray(root.IOConsoleUsers)) return fallback;
  const own = root.IOConsoleUsers.map(record).filter((entry): entry is RecordValue => entry?.kCGSSessionUserIDKey === identity.uid);
  if (!own.length) return { ...fallback, state: 'inactive', reason: 'The daemon user has no graphical login session' };
  const onConsole = own.filter((entry) => entry.kCGSSessionOnConsoleKey === true);
  if (onConsole.length > 1 || (!onConsole.length && own.length > 1)) return { ...fallback, reason: 'macOS reported ambiguous graphical login sessions for the daemon user' };
  const session = onConsole[0] ?? own[0];
  const id = session.kCGSSessionAuditIDKey ?? session.kCGSSessionIDKey;
  const uuid = session.CGSSessionUniqueSessionUUID;
  const base: DesktopSessionStatus = {
    ...fallback,
    session_id: typeof id === 'number' && Number.isSafeInteger(id) ? `macos:${identity.uid}:${id}` : fallback.session_id,
    session_generation: typeof uuid === 'string' && uuid.length > 0 ? uuid : identity.generation,
  };
  if (session.kCGSSessionOnConsoleKey === false || session.kCGSessionLoginDoneKey === false)
    return { ...base, state: 'inactive', reason: 'The daemon user does not own the active console desktop' };
  if (session.kCGSSessionOnConsoleKey !== true || session.kCGSessionLoginDoneKey !== true) return base;
  const lock = session.CGSSessionScreenIsLocked;
  if (lock === true || root.IOConsoleLocked === true) return { ...base, state: 'locked', reason: 'The daemon user’s console desktop is locked' };
  // Both independent fields must explicitly agree before accepting desktop work.
  if (lock !== false || root.IOConsoleLocked !== false) return { ...base, reason: 'macOS did not explicitly confirm an unlocked console desktop' };
  const { reason: _reason, ...available } = base;
  return { ...available, state: 'available' };
}

export function createMacSessionProbe(options: { run?: MacSessionRunner; platform?: NodeJS.Platform; uid?: number; name?: string; generation?: string } = {}): MacSessionProbe {
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const identity = { uid, name: options.name ?? userInfo().username, generation: options.generation ?? randomUUID() };
  const runner = options.run ?? run;
  let pending: Promise<DesktopSessionStatus> | undefined;
  return () => {
    if (pending) return pending;
    pending = (async (): Promise<DesktopSessionStatus> => {
      if ((options.platform ?? process.platform) !== 'darwin' || uid < 0)
        return { ...macSessionStatus(null, identity), reason: 'macOS session detection requires a macOS daemon user' };
      try {
        const plist = await runner('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a']);
        const json = await runner('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], plist);
        return macSessionStatus(JSON.parse(json), identity);
      } catch {
        return { ...macSessionStatus(null, identity), reason: 'Unable to read macOS console-session state; desktop access is blocked' };
      }
    })().finally(() => { pending = undefined; });
    return pending;
  };
}
