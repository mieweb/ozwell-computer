import { ApiError } from '../errors.js';
import type { Config } from '../config.js';

export const ASSETS = ['desktop', 'shell', 'files'] as const;
export type Asset = typeof ASSETS[number];

const DESKTOP = new Set(['screenshot', 'click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'press_key', 'hotkey', 'list_windows', 'activate_window', 'launch_app', 'get_ui_tree', 'find_element', 'ui_action', 'get_clipboard', 'set_clipboard']);
const SHELL = new Set(['run_command', 'command_output']);
const FILES = new Set(['read_file', 'write_file']);

export function toolAsset(name: string): Asset | null {
  return DESKTOP.has(name) ? 'desktop' : SHELL.has(name) ? 'shell' : FILES.has(name) ? 'files' : null;
}

export function sharedAssets(config: Pick<Config, 'service' | 'sharedAssets' | 'exec'>): Asset[] {
  if (config.service === 'neb') return ASSETS.filter(asset => config.sharedAssets?.includes(asset));
  return config.exec ? [...ASSETS] : ['desktop'];
}

export function hasAsset(config: Pick<Config, 'service' | 'sharedAssets' | 'exec'>, asset: Asset): boolean {
  return sharedAssets(config).includes(asset);
}

export function allowsTool(config: Pick<Config, 'service' | 'sharedAssets' | 'exec'>, name: string): boolean {
  if (config.service !== 'neb') return true;
  if (name === 'get_session') return true;
  const asset = toolAsset(name);
  return asset !== null && hasAsset(config, asset);
}

export function requireAsset(config: Pick<Config, 'service' | 'sharedAssets' | 'exec'>, asset: Asset) {
  if (!hasAsset(config, asset)) throw new ApiError('permission_denied', `The device owner has not shared the ${asset} asset`, { feature: `neb.assets.${asset}` });
}

/** All existing data/action entry points, including signed URLs and WS upgrades. */
export function assetRoute(path: string): Asset | null {
  if (/^\/api\/v1\/(?:exec(?:\/|$)|pty(?:\/|$))/.test(path)) return 'shell';
  if (path.startsWith('/files/') || /^\/api\/v1\/fs(?:\/|$)/.test(path)) return 'files';
  if (path === '/websockify' || /^\/api\/v1\/(?:screenshot|displays|cursor|input(?:\/|$)|clipboard|windows(?:\/|$)|a11y(?:\/|$)|apps\/launch|open|desktop\/theme|presence(?:\/|$))/.test(path)) return 'desktop';
  return null;
}
