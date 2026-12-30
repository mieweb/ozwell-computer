let mod: any | null | undefined;

export async function loadPty(): Promise<any | null> {
  if (mod !== undefined) return mod;
  try {
    const name = 'node-pty';
    const m: any = await import(name);
    mod = m.default ?? m;
    // Verify the native binding actually loads.
    if (typeof mod.spawn !== 'function') mod = null;
  } catch {
    mod = null;
  }
  return mod;
}

export async function ptyAvailable(): Promise<boolean> {
  return (await loadPty()) !== null;
}

/** The viewer and MCP both run the desktop user's normal interactive shell. */
export function spawnTerminal(pty: any, display: string, options: { shell?: string; cwd?: string; cols?: string; rows?: string }) {
  const shell = options.shell || process.env.SHELL || '/bin/bash';
  return pty.spawn(shell, [], {
    name: 'xterm-256color', cols: Number(options.cols) || 80, rows: Number(options.rows) || 24,
    cwd: options.cwd || process.env.HOME || '/', env: { ...process.env, DISPLAY: display, TERM: 'xterm-256color' },
  });
}
