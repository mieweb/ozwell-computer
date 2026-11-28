// This module is also a detached, dependency-free Node entry point. Keep imports
// to Node built-ins so both compiled .js and Node's source .ts mode can run it.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { readFile, writeFile, rename, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface CommandPlan { file: string; args: string[] }

/** EncodedCommand avoids passing command text through cmd.exe's quoting rules. */
export function commandPlan(cmd: string, args: string[] | undefined, shell: boolean, platform: NodeJS.Platform = process.platform): CommandPlan {
  if (!shell) return { file: cmd, args: args ?? [] };
  if (platform !== 'win32') return { file: '/bin/sh', args: ['-c', cmd] };
  const script = `$ErrorActionPreference = 'Stop'; & { ${cmd}\n}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $?) { exit 1 }`;
  return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] };
}

export function taskkillPlan(pid: number): CommandPlan {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid process identifier');
  return { file: 'taskkill.exe', args: ['/PID', String(pid), '/T', '/F'] };
}

export async function killCommandTree(child: Pick<ChildProcess, 'pid' | 'kill'>, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (!child.pid) return;
  if (platform === 'win32') {
    const plan = taskkillPlan(child.pid);
    await new Promise<void>((resolve, reject) => {
      execFile(plan.file, plan.args, { windowsHide: true, timeout: 5000, maxBuffer: 16 * 1024 }, (error) => error ? reject(error) : resolve());
    });
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
}

export interface WorkerRequest {
  id: string;
  command: string;
  args?: string[];
  shell?: boolean;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeout_ms: number;
  started: number;
  description: string;
}

export interface JobReceipt {
  version: 1;
  state: 'exited' | 'timed_out' | 'cancelled';
  exit_code: number | null;
  signal: string | null;
  finished: number;
}

const atomic = async (file: string, content: string) => {
  await writeFile(`${file}.tmp`, content, { mode: 0o600 });
  await rename(`${file}.tmp`, file);
};

/** Worker owns timeout, cancellation and receipts even after its parent exits. */
export async function runJobWorker(dir: string): Promise<void> {
  const req: WorkerRequest = JSON.parse(await readFile(join(dir, 'request.json'), 'utf8'));
  if (!Number.isFinite(req.timeout_ms) || req.timeout_ms < 1 || req.timeout_ms > 24 * 3_600_000) throw new Error('Invalid job timeout');
  await atomic(join(dir, 'meta.json'), JSON.stringify({ id: req.id, command: req.description, cwd: req.cwd ?? null,
    started: req.started, timeout_ms: req.timeout_ms, pid: process.pid, worker: 'node', platform: process.platform }));
  // IPC is only a startup acknowledgement. The worker never depends on it to
  // run, terminate, or report the job, and disconnection never cancels a job.
  if (process.send && process.connected) process.send({ ready: true }, () => {});
  const out = openSync(join(dir, 'stdout'), 'a', 0o600);
  const err = openSync(join(dir, 'stderr'), 'a', 0o600);
  if (await stat(join(dir, 'cancelled')).then(() => true, () => false)) {
    closeSync(out); closeSync(err);
    const receipt: JobReceipt = { version: 1, state: 'cancelled', exit_code: null, signal: null, finished: Date.now() };
    await atomic(join(dir, 'receipt.json'), JSON.stringify(receipt));
    await atomic(join(dir, 'exit'), '1\n');
    if (process.connected) process.disconnect?.();
    return;
  }
  let child: ChildProcess;
  const plan = commandPlan(req.command, req.args, req.shell ?? !req.args?.length);
  try {
    child = spawn(plan.file, plan.args, { cwd: req.cwd || homedir(), env: { ...process.env, ...req.env },
      detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', out, err] });
  } catch (error) {
    closeSync(out); closeSync(err);
    throw error;
  }
  closeSync(out); closeSync(err);
  let state: JobReceipt['state'] = 'exited';
  let terminating: Promise<void> | undefined;
  let finished = false;
  let timer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  const terminate = (reason: 'timed_out' | 'cancelled') => {
    if (finished || terminating) return;
    state = reason;
    terminating = killCommandTree(child).catch(async (error) => {
      if (!finished) {
        await writeFile(join(dir, 'termination-error'), String((error as NodeJS.ErrnoException).code ?? 'termination_failed'), { mode: 0o600 });
        terminating = undefined; // keep attempting termination while the command is alive
      }
    });
  };
  let finish!: (code: number | null, signal: string | null) => void;
  const completed = new Promise<JobReceipt>((resolve) => {
    finish = (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer); clearInterval(poll);
      resolve({ version: 1, state, exit_code: state === 'timed_out' ? 124 : state === 'cancelled' ? null : code,
        signal, finished: Date.now() });
    };
  });
  child.once('error', async (error: NodeJS.ErrnoException) => {
    await writeFile(join(dir, 'stderr'), `Unable to start command (${error.code ?? 'unknown'}).\n`, { flag: 'a', mode: 0o600 }).catch(() => {});
    finish(127, null);
  });
  child.once('exit', finish);
  // A rejected stdin write is normal if a short-lived process exits before reading.
  child.stdin?.on('error', () => {});
  child.stdin?.end(req.stdin);
  timer = setTimeout(() => terminate('timed_out'), req.timeout_ms);
  poll = setInterval(() => {
    if (finished || terminating) return;
    void stat(join(dir, 'cancelled')).then(() => terminate('cancelled'), () => {
      if (state === 'timed_out') terminate('timed_out');
    });
  }, 100);
  const receipt = await completed;
  await terminating;
  // The structured receipt distinguishes an actual exit 124 from our timeout.
  await atomic(join(dir, 'receipt.json'), JSON.stringify(receipt));
  await atomic(join(dir, 'exit'), `${receipt.exit_code ?? 1}\n`);
  if (process.connected) process.disconnect?.();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runJobWorker(resolve(process.argv[2])).catch(async () => {
    // No request arguments or environment values are printed to inherited logs.
    process.exitCode = 1;
    if (process.connected) process.disconnect?.();
  });
}
