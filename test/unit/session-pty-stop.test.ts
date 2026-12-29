import { mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ShellJobs } from '../../src/sessions/shell-worker.js';

// Keep Node out of its I/O poll until the real util-linux script child is
// running. Its PID line is still pending in the pipe when the job stops.
function waitForCommand(dir: string) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 500; i++) {
    try {
      const pid = Number(readFileSync(join(dir, 'pid'), 'ascii'));
      if (Number.isSafeInteger(pid) && pid > 1) return pid;
    } catch { /* The child has not created the file yet. */ }
    Atomics.wait(pause, 0, 0, 5);
  }
  throw new Error('PTY command did not start');
}

it.runIf(process.platform === 'linux').each(['cancelled', 'timed_out'])(
  'terminates a HUP-ignoring PTY command when %s before its PID is delivered', async (state) => {
    const dir = mkdtempSync(join(tmpdir(), 'oz-pty-'));
    const jobs = new ShellJobs(dir);
    let pid: number | undefined;
    const alive = () => {
      // No cwd once reaped or a zombie. Only signal our own fixture in cleanup.
      try { return !!pid && readlinkSync(`/proc/${pid}/cwd`) === dir; } catch { return false; }
    };
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const job = await jobs.execute({ action: 'run', pty: true, wait_ms: 0, timeout_ms: 1,
        command: 'trap "" HUP; echo $$ > pid; exec sleep 10' });
      if (!('job_id' in job)) throw new Error('Expected a job');
      pid = waitForCommand(dir);
      expect(alive()).toBe(true);
      const poll = { action: 'output', job_id: job.job_id, wait_ms: 0 };
      if (state === 'timed_out') vi.advanceTimersByTime(1);
      else expect(await jobs.execute({ ...poll, cancel: true })).toMatchObject({ state });
      vi.useRealTimers();
      await vi.waitFor(async () => {
        expect(await jobs.execute(poll)).toMatchObject({ state });
        expect(alive()).toBe(false);
      }, { timeout: 2000 });
    } finally {
      vi.useRealTimers();
      if (pid && alive()) try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
