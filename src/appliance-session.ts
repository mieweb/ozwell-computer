import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import type { AppContext } from './server.js';

const generations = new WeakMap<object, string>();

/** A virtual desktop's session is its X server connection. Its account survives X reconnects. */
export function applianceSession({ desktop, config }: Pick<AppContext, 'desktop' | 'config'>) {
  const session = desktop.x.session;
  const identity = session ?? desktop;
  if (!generations.has(identity)) generations.set(identity, randomUUID());
  const user = userInfo();
  return {
    state: session ? 'available' as const : 'unavailable' as const,
    session_id: config.display, session_generation: generations.get(identity)!,
    user: { id: String(user.uid), name: user.username },
    backend: 'x11' as const, desktop_available: !!session, shell_available: config.exec, files_available: config.exec,
    shared_assets: config.exec ? ['desktop', 'shell', 'files'] as const : ['desktop'] as const,
  };
}
