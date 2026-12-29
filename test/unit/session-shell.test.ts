import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShellJobs } from '../../src/sessions/shell-worker.js';
import { SessionRegistry } from '../../src/sessions/registry.js';

// These tests exercise the in-worker job protocol using trusted fixtures only.
// The OS boundary itself requires the Linux image with systemd and Landlock.
describe('private shell jobs', () => {
  const roots: string[] = [];
  async function workspace() {
    const path = await mkdtemp(join(tmpdir(), 'oz-shell-'));
    roots.push(path);
    return new ShellJobs(path);
  }
  async function run(shell: ShellJobs, command: string, wait_ms?: number) {
    const result = await shell.execute({ action: 'run', command, wait_ms });
    if (!('job_id' in result)) throw new Error('Expected job details');
    return result;
  }

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })));
  });

  it('runs the startup checks only when the shell worker is the entry point', () => {
    // With no home the first guard must fail. A silent exit 0 means the
    // worker never started, as on Node 24.0 and 24.1 with import.meta.main.
    const launch = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', ...args], {
      encoding: 'utf8', env: { ...process.env, HOME: '' },
    });
    expect(launch('src/sessions/shell-worker.ts')).toMatchObject({ status: 1, stderr: '' });
    expect(launch('--input-type=module', '-e', "import './src/sessions/shell-worker.ts'"))
      .toMatchObject({ status: 0, stderr: '' });
  });

  it('lets an unrelated job finish before a waiting process and isolates output and cancellation', async () => {
    const [a, b] = await Promise.all([workspace(), workspace()]);
    const first = await run(a, 'while ! test -e done; do sleep 0.05; done; cat done', 0);
    expect(first.state).toBe('running');
    try {
      await expect(b.execute({ action: 'output', job_id: first.job_id, cancel: true }))
        .rejects.toMatchObject({ reason: 'target_unavailable' });
      const other = await b.execute({ action: 'run', command: 'printf %s "$NAME" > done; cat done', env: { NAME: 'other' } });
      expect(other).toMatchObject({ stdout: 'other', state: 'exited', exit_code: 0 });
      expect(await a.execute({ action: 'list' })).toMatchObject({ jobs: [{ state: 'running', job_id: first.job_id }] });
      await a.execute({ action: 'write_file', path: 'done', content: 'first' });
      const done = await a.execute({ action: 'output', job_id: first.job_id, wait_ms: 5000 });
      expect(done).toMatchObject({ state: 'exited', stdout: 'first', stdout_offset: 5 });
      expect(await b.execute({ action: 'read_file', path: 'done' })).toEqual({ content: 'other' });
      expect(await a.execute({ action: 'output', job_id: first.job_id, stdout_offset: 3 })).toMatchObject({ stdout: 'st' });
    } finally {
      await a.execute({ action: 'output', job_id: first.job_id, cancel: true });
    }
  });

  it('evicts completed output only when a replacement job is accepted', async () => {
    const shell = await workspace();
    const first = await run(shell, 'printf oldest');
    for (let i = 1; i < 32; i++) await run(shell, 'true');
    const before = await shell.execute({ action: 'list' });
    for (const invalid of [{ cwd: '..' }, { command: '' }, { timeout_ms: 0 }, { env: { 'bad-key': 'value' } }]) {
      await expect(shell.execute({ action: 'run', command: 'true', ...invalid }))
        .rejects.toMatchObject({ reason: 'invalid_request' });
    }
    expect(await shell.execute({ action: 'list' })).toEqual(before);
    const read = () => shell.execute({ action: 'output', job_id: first.job_id });
    expect(await read()).toMatchObject({ stdout: 'oldest' });
    expect(await run(shell, 'printf newest')).toMatchObject({ stdout: 'newest' });
    await expect(read()).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(await shell.execute({ action: 'list' })).toHaveProperty('jobs.length', 32);
  });

  it('cancels process groups and enforces a per-job deadline', async () => {
    const a = await workspace();
    const job = await run(a, 'sleep 30 & wait', 0);
    expect(await a.execute({ action: 'output', job_id: job.job_id, cancel: true })).toMatchObject({ state: 'cancelled' });
    expect(await a.execute({ action: 'run', command: 'sleep 30', timeout_ms: 100 })).toMatchObject({ state: 'timed_out' });
  });

  it('paginates output without splitting UTF-8 characters at a byte boundary', async () => {
    const a = await workspace();
    const first = await run(a, "printf '%49999s€' ''");
    expect(first).toMatchObject({ more: true, stdout_offset: 49_999 });
    expect(await a.execute({ action: 'output', job_id: first.job_id, stdout_offset: first.stdout_offset }))
      .toMatchObject({ stdout: '€', more: false, stdout_offset: 50_002 });
  });

  it('previews the latest captured output of both streams without changing worker pagination', async () => {
    const shell = await workspace();
    const registry = new SessionRegistry(() => ({
      start: async () => {}, close: async () => {}, execute: args => shell.execute(args),
    }));
    try {
      const { session_id } = await registry.create('worker', 'shell', 'one');
      const job = await run(shell, "printf '€%49996sEND' ''; printf '%55000sFAILED' '' >&2");
      expect(job.stdout.startsWith('€')).toBe(true);
      expect(job.more).toBe(true);
      const { detail } = await registry.preview(session_id, { job_id: job.job_id });
      expect(detail).toMatchObject({ earlier_output_omitted: true, truncated: false, more: false });
      expect(detail.stdout).toBe(' '.repeat(49_996) + 'END');
      expect(detail.stderr).toBe(' '.repeat(49_994) + 'FAILED');
      const original = await shell.execute({ action: 'output', job_id: job.job_id });
      expect(original).toMatchObject({ stdout: job.stdout, stderr: job.stderr, more: true });
      const short = await run(shell, 'printf complete');
      expect((await registry.preview(session_id, { job_id: short.job_id })).detail)
        .toMatchObject({ earlier_output_omitted: false, stdout: 'complete' });
    } finally { await registry.dispose(); }
  });

  it('round-trips NUL in UTF-8 file content while rejecting it in process arguments and paths', async () => {
    const shell = await workspace();
    const content = 'a\0€\0';
    await expect(shell.execute({ action: 'write_file', path: 'text', content })).resolves.toEqual({ bytes: 6 });
    await expect(shell.execute({ action: 'read_file', path: 'text' })).resolves.toEqual({ content });
    for (const args of [
      { action: 'write_file', path: 'text\0other', content },
      { action: 'write_file', path: 'text', content: 123 },
      { action: 'run', command: 'true\0false' },
      { action: 'run', command: 'true', env: { A: content } },
    ]) await expect(shell.execute(args)).rejects.toMatchObject({ reason: 'invalid_request' });
  });

  it('bounds captured streams, file content, paths and wait times', async () => {
    const a = await workspace();
    const job = await run(a, 'head -c 600000 /dev/zero');
    expect(job).toMatchObject({ truncated: true, stdout_offset: 50_000 });
    await expect(a.execute({ action: 'write_file', path: 'large', content: 'x'.repeat(524289) }))
      .rejects.toMatchObject({ reason: 'limit_exceeded' });
    for (const args of [
      { action: 'read_file', path: '../other' },
      { action: 'write_file', path: '/outside', content: 'x' },
      { action: 'run', cwd: '..', command: 'true' },
      { action: 'run', command: 'true', wait_ms: -1 },
      { action: 'input', job_id: job.job_id, text: 'closed' },
    ]) await expect(a.execute(args)).rejects.toMatchObject({ reason: 'invalid_request' });
  });
});
