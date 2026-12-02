import { spawn } from 'node:child_process';
import { ApiError } from '../errors.js';
import { withSpan } from '../tracing.js';
import { commandPlan, killCommandTree } from './job-worker.js';

export interface ExecRequest {
  cmd: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeout_ms?: number;
  stdin?: string;
  shell?: boolean;
}

export interface ExecResult {
  exit_code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  truncated: boolean;
  duration_ms: number;
}

const MAX_OUTPUT = 8 * 1024 * 1024;

export type ExecChunk = { stream: 'stdout' | 'stderr'; data: string } | { exit: ExecResult };

/** Run a command; onChunk receives streamed output when provided. */
export function runCommand(req: ExecRequest, display: string | undefined, onChunk?: (c: ExecChunk) => void, signal?: AbortSignal): Promise<ExecResult> {
  // The command line itself is not recorded: it may carry secrets.
  return withSpan('exec', { 'exec.streamed': Boolean(onChunk), 'exec.shell': req.shell }, async (span) => {
    let r: ExecResult;
    // Errors can quote the command (e.g. "command not found"): the span gets only the reason.
    try { r = await run(req, display, onChunk, signal); } catch (e) { span?.failRedacted(e, 'exec'); throw e; }
    span?.set({ 'process.exit.code': r.exit_code ?? undefined, 'exec.signal': r.signal ?? undefined, 'exec.timed_out': r.timed_out, 'exec.truncated': r.truncated });
    return r;
  });
}

function run(req: ExecRequest, display: string | undefined, onChunk?: (c: ExecChunk) => void, signal?: AbortSignal): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const useShell = req.shell ?? ((!req.args || req.args.length === 0) && /[\s|&;<>$`*?]/.test(req.cmd));
    // Own process group so a timeout kills the whole tree, not just the shell.
    const opts = { cwd: req.cwd, env: { ...process.env, ...(display ? { DISPLAY: display } : {}), ...req.env }, detached: true, windowsHide: true };
    const command = commandPlan(req.cmd, req.args, useShell);
    const child = spawn(command.file, command.args, opts);
    let out = '', err = '', size = 0, truncated = false, timedOut = false;
    let terminating: Promise<void> | undefined;
    const killTree = () => { terminating ??= killCommandTree(child).catch(() => {
      // Keep direct-child termination as a last resort; Windows tree failure is
      // surfaced in stderr rather than silently claiming a complete tree kill.
      err += 'Unable to confirm command process-tree termination.\n';
      try { child.kill('SIGKILL'); } catch { /* gone */ }
    }); };
    const timeout = Math.min(Math.max(req.timeout_ms ?? 60_000, 1), 3_600_000);
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeout);
    const abort = () => killTree();
    signal?.addEventListener('abort', abort);
    if (signal?.aborted) abort();
    const collect = (stream: 'stdout' | 'stderr') => (b: Buffer) => {
      const s = b.toString('utf8');
      onChunk?.({ stream, data: s });
      if (size + b.length > MAX_OUTPUT) { truncated = true; return; }
      size += b.length;
      if (stream === 'stdout') out += s; else err += s;
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    child.stdin.on('error', () => { /* short-lived commands may exit before reading stdin */ });
    if (req.stdin !== undefined) child.stdin.end(req.stdin); else child.stdin.end();
    child.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(e.code === 'ENOENT' ? new ApiError('path_not_found', `command not found: ${req.cmd}`) : e);
    });
    // 'close' waits for stdio to close; a backgrounded grandchild can hold the pipes
    // open forever, so finish shortly after 'exit' regardless.
    let finished = false;
    child.once('exit', () => setTimeout(() => {
      if (finished) return;
      child.stdout.destroy(); child.stderr.destroy();
      child.emit('close', child.exitCode, child.signalCode);
    }, 500).unref());
    child.once('close', async (code, sig) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      await terminating;
      const res: ExecResult = {
        exit_code: code, signal: sig, stdout: out, stderr: err, timed_out: timedOut, truncated, duration_ms: Date.now() - started,
      };
      onChunk?.({ exit: res });
      resolve(res);
    });
  });
}
