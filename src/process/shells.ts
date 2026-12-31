import { randomUUID } from 'node:crypto';
import { ApiError } from '../errors.js';
import { loadPty, spawnTerminal } from './pty.js';
import type { AppContext } from '../server.js';

const IDLE_MS = 30 * 60_000;
const OUTPUT_LIMIT = 32_768;
interface Shell {
  shell_id: string;
  agent: string;
  agent_id: string | null;
  name: string;
  state: 'running' | 'exited' | 'closed';
  exit_code: number | null;
  term: ReturnType<typeof spawnTerminal>;
  output: string;
  offset: number;
  readers: Set<() => void>;
  timer: NodeJS.Timeout;
}

const summary = ({ shell_id, agent, name, state, exit_code }: Shell) => ({ shell_id, agent, name, state, exit_code });
const wake = (s: Shell) => { for (const finish of s.readers) finish(); };

/** The terminal outlives MCP connections. The creator label shows who opened it. */
export class Shells {
  private sessions = new Map<string, Shell>();
  /** Hung-up terminals that haven't exited yet. */
  private dying = new Set<Promise<void>>();
  private stopped = false;
  constructor(private display: string) {}

  list(caller?: string | null) {
    return Array.from(this.sessions.values(), s => ({
      ...summary(s),
      ...(caller !== undefined && { agent_id: s.agent_id, mine: caller !== null && caller === s.agent_id }),
    }));
  }

  private async open(agent: string, agent_id: string | null, name?: string, cwd?: string) {
    const pty = await loadPty();
    if (!pty) throw new ApiError('feature_unsupported', 'node-pty is not installed');
    if (this.stopped) throw new ApiError('target_unavailable', 'Server is stopping');
    if (this.sessions.size >= 16) throw new ApiError('rate_limited', 'Close an existing shell before opening another');
    const term = spawnTerminal(pty, this.display, { cwd });
    const shell_id = randomUUID();
    const s: Shell = {
      shell_id, agent, agent_id, name: name ?? agent, term, state: 'running', exit_code: null,
      output: '', offset: 0, readers: new Set(),
      timer: setTimeout(() => this.close(s), IDLE_MS).unref(),
    };
    this.sessions.set(shell_id, s);
    term.onData((chunk: string) => {
      s.offset += chunk.length;
      s.output = (s.output + chunk).slice(-OUTPUT_LIMIT);
      if (/^[\uDC00-\uDFFF]/.test(s.output)) s.output = s.output.slice(1);
      wake(s);
    });
    term.onExit(({ exitCode }: { exitCode: number }) => {
      if (s.state !== 'closed') s.state = 'exited';
      s.exit_code = exitCode;
      wake(s);
    });
    return s;
  }

  private close(s: Shell) {
    this.sessions.delete(s.shell_id);
    clearTimeout(s.timer);
    if (s.state === 'running') {
      const force = setTimeout(() => s.term.kill('SIGKILL'), 1500).unref();
      const exited = new Promise<void>(resolve => s.term.onExit(() => { clearTimeout(force); resolve(); }));
      this.dying.add(exited);
      void exited.then(() => this.dying.delete(exited));
      s.term.kill('SIGHUP');
    }
    s.state = 'closed';
    wake(s);
    return summary(s);
  }

  /** Hang up every shell and wait for all of them, including ones closed earlier, to exit. */
  async dispose() {
    this.stopped = true;
    for (const s of this.sessions.values()) this.close(s);
    // A referenced timer keeps the process alive until the unref'd SIGKILLs fire.
    let hold!: NodeJS.Timeout;
    await Promise.race([Promise.all(this.dying), new Promise(resolve => { hold = setTimeout(resolve, 3000); })]);
    clearTimeout(hold);
  }

  async call(agent: string, a: {
    action: 'open' | 'list' | 'read' | 'write' | 'close';
    shell_id?: string; name?: string; cwd?: string; text?: string; offset?: number; wait_ms?: number;
  }, agent_id: string | null = null) {
    if (a.action === 'list') return { shells: this.list(agent_id) };
    if (a.action === 'open' && (a.shell_id !== undefined || a.offset !== undefined))
      throw new ApiError('invalid_request', 'Open a new shell without shell_id or offset');
    const s = a.action === 'open' ? await this.open(agent, agent_id, a.name, a.cwd) : this.sessions.get(a.shell_id ?? '');
    if (!s) throw new ApiError('target_unavailable', 'Unknown shell_id. List shells to find a live terminal.');
    if (a.action === 'close') return this.close(s);
    const from = a.offset ?? (a.action === 'write' ? s.offset : 0);
    if (from > s.offset) throw new ApiError('invalid_request', 'Offset is beyond the end of the transcript');
    s.timer.refresh();
    if (a.action === 'write') {
      if (!a.text) throw new ApiError('invalid_request', 'Supply text to write');
      if (s.state !== 'running') throw new ApiError('target_unavailable', 'Shell has exited');
      s.term.write(a.text);
    }
    // Writes are synchronous. A reader waits for output without blocking another shell or a close.
    if (a.wait_ms && s.offset === from && s.state === 'running') {
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); s.readers.delete(finish); resolve(); };
        const timer = setTimeout(finish, a.wait_ms);
        s.readers.add(finish);
      });
    }
    const start = s.offset - s.output.length;
    return { ...summary(s), output: s.output.slice(Math.max(0, from - start)), offset: s.offset, truncated: from < start };
  }
}

const instances = new WeakMap<AppContext['desktop'], Shells>();
export function shellsFor(desktop: AppContext['desktop']) {
  let shells = instances.get(desktop);
  if (!shells) { shells = new Shells(desktop.x.displayName); instances.set(desktop, shells); }
  return shells;
}
