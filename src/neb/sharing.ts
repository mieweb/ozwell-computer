import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { ASSETS, type Asset } from './assets.js';
import { chooseAssets } from './menu.js';

const Sharing = z.object({ version: z.literal(1), assets: z.array(z.enum(ASSETS)).max(ASSETS.length), fs_root: z.string().min(1).optional() }).strict();
export type SharingPolicy = z.infer<typeof Sharing>;
export const defaultSharingFile = () => join(homedir(), '.config', 'nebuchadnezzar', 'sharing.json');

export function parseShares(value: string): Asset[] {
  if (value === 'none') return [];
  const assets = value.split(',').map(value => value.trim());
  if (!assets.length || assets.some(asset => !ASSETS.includes(asset as Asset))) throw new Error('Choose --share desktop,shell,files (any subset) or --share none');
  if (new Set(assets).size !== assets.length) throw new Error('List each shared asset once');
  return ASSETS.filter(asset => assets.includes(asset));
}

export async function loadSharing(path = defaultSharingFile()): Promise<SharingPolicy> {
  try {
    const policy = Sharing.parse(JSON.parse(await readFile(path, 'utf8')));
    if (new Set(policy.assets).size !== policy.assets.length) throw new Error('Sharing policy contains duplicate assets');
    if (policy.fs_root && !isAbsolute(policy.fs_root)) throw new Error('Sharing fs_root must be an absolute path');
    return policy;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, assets: [...ASSETS], fs_root: homedir() };
    throw error;
  }
}

/** Local owner provisioning; no remote route edits this policy. Runtime changes require restart. */
export async function configureSharing(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  const options: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (!['--share', '--sharing-file', '--fs-root'].includes(key) || options[key] !== undefined || !argv[i + 1] || argv[i + 1]!.startsWith('--')) throw new Error('Usage: neb configure --share desktop,shell,files|none [--sharing-file path] [--fs-root path]');
    options[key] = argv[++i]!;
  }
  const path = resolve(options['--sharing-file'] || env.NEB_SHARING_FILE || defaultSharingFile());
  const previous = await loadSharing(path);
  const fileRoot = resolve(options['--fs-root'] || previous.fs_root || homedir());
  const assets = options['--share'] === undefined ? await chooseAssets(previous.assets, fileRoot) : parseShares(options['--share']);
  if (options['--share'] !== undefined && options['--fs-root'] && !assets.includes('files')) throw new Error('--fs-root requires sharing the files asset');
  const policy: SharingPolicy = { version: 1, assets, fs_root: fileRoot };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(policy, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
  return { path, policy };
}
