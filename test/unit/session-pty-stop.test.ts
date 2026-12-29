import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ShellJobs } from '../../src/sessions/shell-worker.js';

it.runIf(process.platform === 'linux').each([
  { state: 'cancelled', attached: false }, { state: 'timed_out', attached: false },
  { state: 'cancelled', attached: true }, { state: 'timed_out', attached: true },
])('stops a PTY job when $state (attached: $attached)', async ({ state, attached }) => {
  const dir = mkdtempSync(join(tmpdir(), 'oz-pty-'));
  const marker = join(dir, 'pid');
  const jobs = new ShellJobs(dir);
  let pid: number | undefined, launcher: number | undefined;
  const alive = (id?: number) => {
    // No cwd once reaped or a zombie. Only signal our own fixture in cleanup.
    try { return !!id && readlinkSync(`/proc/${id}/cwd`) === dir; } catch { return false; }
  };
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const job = await jobs.execute({ action: 'run', pty: true, wait_ms: 0, timeout_ms: 10_000,
      command: 'trap "" HUP; echo $$ > pid; exec sleep 10' });
    if (!('job_id' in job)) throw new Error('Expected a job');
    const child = jobs['jobs'].get(job.job_id)!['child'];
    launcher = child.pid!;
    const poll = { action: 'output', job_id: job.job_id, wait_ms: 0 };
    if (attached) {
      await vi.waitFor(() => {
        pid = Number(readFileSync(marker, 'ascii'));
        expect(alive(pid)).toBe(true);
      }, { timeout: 2000 });
      expect(await jobs.execute(poll)).toMatchObject({ stdout: '' });
    } else {
      // Hold the actual PID line in the pipe and suspend script(1) before
      // the supervisor can acknowledge it. No user command may start.
      // Keep the readable listener until after cancellation. A one-shot
      // listener can resume data events before the awaiting task runs.
      child.stdout.pause();
      await new Promise<void>(resolve => child.stdout.on('readable', resolve));
      process.kill(launcher, 'SIGSTOP');
      pid = Number(readFileSync(`/proc/${launcher}/task/${launcher}/children`, 'ascii').trim());
      expect(alive(pid)).toBe(true);
    }
    if (state === 'timed_out') vi.advanceTimersByTime(10_000);
    else expect(await jobs.execute({ ...poll, cancel: true })).toMatchObject({ state });
    child.stdout.removeAllListeners('readable');
    child.stdout.resume();
    vi.useRealTimers();
    await vi.waitFor(async () => {
      expect(await jobs.execute(poll)).toMatchObject({ state });
      expect(alive(launcher)).toBe(false);
      expect(alive(pid)).toBe(false);
    }, { timeout: 2000 });
    expect(existsSync(marker)).toBe(attached);
  } finally {
    vi.useRealTimers();
    for (const id of [launcher, pid]) {
      if (id && alive(id)) try { process.kill(id, 'SIGKILL'); } catch { /* already exited */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
