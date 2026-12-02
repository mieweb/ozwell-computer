import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';
import type { AppContext } from '../server.js';
import type { DesktopSessionStatus } from '../session.js';
import { inContainer } from '../config.js';
import { ApiError } from '../errors.js';
import { hasAsset, sharedAssets } from '../neb/assets.js';

const exec = promisify(execFile);
const generation = randomUUID();

export function daemonUser(): { id: string; name: string } {
  const u = userInfo();
  return { id: u.uid >= 0 ? String(u.uid) : `${process.env.USERDOMAIN ?? ''}\\${u.username}`, name: u.username };
}

export async function desktopSession(ctx: Pick<AppContext, 'desktop'> & Partial<Pick<AppContext, 'config'>>): Promise<DesktopSessionStatus> {
  const base = { session_id: ctx.desktop.displayName, session_generation: generation, user: daemonUser() };
  // A status request must not discover apps or initialize a native driver when
  // the device owner shared only shell/files (or no assets at all).
  if (ctx.config && !hasAsset(ctx.config, 'desktop')) return { ...base, state: 'unavailable', reason: 'Desktop access is not shared by the device owner' };
  if (ctx.desktop.sessionStatus) return ctx.desktop.sessionStatus();
  if (!ctx.desktop.status().display.connected) return { ...base, state: 'unavailable', reason: 'Desktop backend is not connected' };
  if (ctx.desktop.kind !== 'x11' || (ctx.config?.service !== 'neb' && (process.platform !== 'linux' || inContainer())))
    return { ...base, state: 'available' };
  if (process.platform !== 'linux') return { ...base, state: 'unknown', reason: 'Cannot establish login/lock state for an actual X11 device on this platform' };
  try {
    const { stdout } = await exec('loginctl', ['show-session', process.env.XDG_SESSION_ID || 'self', '--property=Id', '--property=LockedHint', '--property=Active', '--property=TimestampMonotonic'], { timeout: 2000, maxBuffer: 16 * 1024 });
    const values = Object.fromEntries(stdout.trim().split('\n').map((line) => line.split(/=(.*)/s).slice(0, 2)));
    const identity = { ...base, session_id: values.Id || base.session_id, session_generation: values.TimestampMonotonic || generation };
    if (values.Active === 'no') return { ...identity, state: 'inactive', reason: 'This login session is not active' };
    if (values.LockedHint === 'yes') return { ...identity, state: 'locked', reason: 'The desktop is locked' };
    if (values.Active === 'yes' && values.LockedHint === 'no') return { ...identity, state: 'available' };
  } catch { /* Missing evidence cannot authorize control of a physical desktop. */ }
  return { ...base, state: 'unknown', reason: 'Cannot establish the desktop login/lock state' };
}

export async function sessionInfo(ctx: Pick<AppContext, 'desktop' | 'config'>) {
  const desktop = await desktopSession(ctx);
  return {
    ...desktop, user: desktop.user ?? daemonUser(), backend: ctx.desktop.kind,
    shared_assets: sharedAssets(ctx.config),
    desktop_available: hasAsset(ctx.config, 'desktop') && desktop.state === 'available' && ctx.desktop.status().display.connected,
    shell_available: hasAsset(ctx.config, 'shell') && ctx.config.exec,
    files_available: hasAsset(ctx.config, 'files') && ctx.config.exec,
  };
}

export async function requireDesktop(ctx: Pick<AppContext, 'desktop' | 'config'>) {
  const session = await desktopSession(ctx);
  if (session.state !== 'available') throw new ApiError('permission_denied', session.reason || `Desktop session is ${session.state}`, { feature: 'desktop.session' });
}

export const DESKTOP_TOOLS = new Set([
  'screenshot', 'click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'press_key', 'hotkey',
  'list_windows', 'activate_window', 'launch_app', 'get_ui_tree', 'find_element', 'ui_action', 'get_clipboard', 'set_clipboard',
]);
export const SHELL_TOOLS = new Set(['run_command', 'command_output']);
export const FILE_TOOLS = new Set(['read_file', 'write_file']);

export function desktopRoute(path: string) {
  return /^\/api\/v1\/(?:screenshot|displays|cursor|input(?:\/|$)|clipboard|windows(?:\/|$)|a11y(?:\/|$)|apps\/launch|open|desktop\/theme)/.test(path) || path === '/websockify';
}
