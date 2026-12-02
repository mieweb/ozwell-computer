import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Jobs } from '../../src/process/jobs.js';
import { commandPlan, killCommandTree, taskkillPlan, type WorkerRequest } from '../../src/process/job-worker.js';
import { runCommand } from '../../src/process/exec.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const root = await mkdtemp(join(tmpdir(), 'oz-process-platform-'));
const managers: Jobs[] = [];
afterAll(async () => {
  for (const manager of managers) {
    for (const job of await manager.list()) if (job.state === 'running') await manager.cancel(job.job_id);
  }
  await rm(root, { recursive: true, force: true });
});
const windowsJobs = (name: string) => {
  const jobs = new Jobs(join(root, name), undefined, undefined, undefined, { platform: 'win32' });
  managers.push(jobs);
  return jobs;
};
const nodeJob = (script: string, extra: Partial<WorkerRequest> = {}) => ({ command: process.execPath, args: ['-e', script], shell: false, ...extra });

describe('Windows process command boundaries', () => {
  it('encodes PowerShell command strings without interpolating argv, Unicode or shell text into a command line', () => {
    const text = "Write-Output 'a & b; $(literal) 漢字'; exit 3";
    const plan = commandPlan(text, undefined, true, 'win32');
    expect(plan.file).toBe('powershell.exe');
    expect(plan.args.slice(0, -1)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    expect(Buffer.from(plan.args.at(-1)!, 'base64').toString('utf16le')).toContain(text);
    expect(plan.args).not.toContain(text);
    const args = ['a & b', '$(literal)', "it's", '漢字'];
    expect(commandPlan('C:\\Program Files\\tool.exe', args, false, 'win32')).toEqual({ file: 'C:\\Program Files\\tool.exe', args });
    expect(commandPlan('exit 7', undefined, true, 'linux')).toEqual({ file: '/bin/sh', args: ['-c', 'exit 7'] });
  });

  it('terminates the Windows child tree using taskkill argv and never targets a negative PID', async () => {
    expect(taskkillPlan(123)).toEqual({ file: 'taskkill.exe', args: ['/PID', '123', '/T', '/F'] });
    expect(() => taskkillPlan(0)).toThrow('Invalid');
    const mock = vi.mocked(execFile);
    mock.mockImplementationOnce(((_file: string, _args: string[], _options: unknown, callback: (error: null) => void) => {
      callback(null); return {};
    }) as typeof execFile);
    const kill = vi.fn();
    await killCommandTree({ pid: 123, kill }, 'win32');
    expect(mock).toHaveBeenLastCalledWith('taskkill.exe', ['/PID', '123', '/T', '/F'], expect.objectContaining({ windowsHide: true, timeout: 5000 }), expect.any(Function));
    expect(kill).not.toHaveBeenCalled();
  });

  it('preserves direct execution, stdout/stderr and abort behavior without depending on a desktop', async () => {
    const result = await runCommand({ cmd: process.execPath, args: ['-e', "process.stdout.write('ok');process.stderr.write('err');process.exitCode=3"], shell: false }, undefined);
    expect(result).toMatchObject({ exit_code: 3, stdout: 'ok', stderr: 'err', timed_out: false });
    const abort = new AbortController();
    const running = runCommand({ cmd: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], shell: false }, undefined, undefined, abort.signal);
    abort.abort();
    expect((await running).exit_code).not.toBe(0);
  });
});

describe('durable Node background worker', () => {
  it('captures direct argv, stdin, environment and cwd, then reports the same receipt after manager restart', async () => {
    const jobs = windowsJobs('restart');
    const cwd = join(root, 'working directory');
    await mkdir(cwd);
    const script = "process.stdin.resume();let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({s,env:process.env.OZ_JOB_FIXTURE,cwd:process.cwd(),arg:process.argv[1]}));process.stderr.write('diagnostic');process.exitCode=3})";
    const id = await jobs.start(nodeJob(script, { args: ['-e', script, 'literal & $value'], stdin: 'input text', env: { OZ_JOB_FIXTURE: 'fixture value' }, cwd }));
    const restarted = new Jobs(join(root, 'restart'), undefined);
    managers.push(restarted);
    const done = await restarted.wait(id, 5000);
    expect(done).toMatchObject({ state: 'exited', exit_code: 3, stderr: 'diagnostic' });
    expect(JSON.parse(done.stdout)).toMatchObject({ s: 'input text', env: 'fixture value', arg: 'literal & $value' });
    expect(JSON.parse(done.stdout).cwd).toMatch(/working directory$/);
    const receipt = JSON.parse(await readFile(join(root, 'restart', id, 'receipt.json'), 'utf8'));
    expect(receipt).toMatchObject({ version: 1, state: 'exited', exit_code: 3 });
  });

  it('enforces timeout and cancellation through the surviving worker and writes durable exit receipts', async () => {
    const jobs = windowsJobs('termination');
    const timed = await jobs.start(nodeJob('setInterval(()=>{},1000)', { timeout_ms: 100 }));
    expect(await jobs.wait(timed, 5000)).toMatchObject({ state: 'timed_out', exit_code: 124 });
    const cancelled = await jobs.start(nodeJob('setInterval(()=>{},1000)'));
    const restarted = new Jobs(join(root, 'termination'), undefined);
    managers.push(restarted);
    expect(await restarted.cancel(cancelled)).toMatchObject({ state: 'cancelled', exit_code: null });
    expect(JSON.parse(await readFile(join(root, 'termination', cancelled, 'receipt.json'), 'utf8'))).toMatchObject({ state: 'cancelled', exit_code: null });
    expect(await readFile(join(root, 'termination', cancelled, 'exit'), 'utf8')).toMatch(/\d+/);
    const ordinary = await jobs.start(nodeJob('process.exit(124)'));
    expect(await jobs.wait(ordinary, 5000)).toMatchObject({ state: 'exited', exit_code: 124 });
  });

  it('records command startup errors instead of leaving an unpollable running job', async () => {
    const jobs = windowsJobs('spawn-error');
    const id = await jobs.start({ command: 'definitely-not-an-ozwell-command-123', args: ['literal'], shell: false });
    expect(await jobs.wait(id, 5000)).toMatchObject({ state: 'exited', exit_code: 127, stderr: expect.stringContaining('ENOENT') });
  });

  it('reports lost rather than treating a cancellation request as proof a vanished worker stopped its command', async () => {
    const jobs = windowsJobs('lost');
    const dir = join(root, 'lost', 'j-000000000000');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'meta.json'), JSON.stringify({ id: 'j-000000000000', command: 'fixture', started: Date.now(), pid: 2 ** 22 - 1, worker: 'node' }));
    await writeFile(join(dir, 'cancelled'), '');
    expect(await jobs.view('j-000000000000')).toMatchObject({ state: 'lost', exit_code: null });
  });

  it('finishes after its launcher exits, independently of any server process or IPC connection', async () => {
    const dir = join(root, 'orphan');
    await mkdir(dir);
    const request: WorkerRequest = { ...nodeJob("setTimeout(()=>process.stdout.write('survived'),200)"), id: 'j-000000000000',
      timeout_ms: 5000, started: Date.now(), description: 'survival fixture' };
    await writeFile(join(dir, 'request.json'), JSON.stringify(request));
    const worker = fileURLToPath(new URL('../../src/process/job-worker.ts', import.meta.url));
    const launcher = "const {spawn}=require('node:child_process');spawn(process.execPath,process.argv.slice(1),{detached:true,stdio:'ignore'}).unref()";
    await promisify(execFile)(process.execPath, ['-e', launcher, worker, dir]);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(dir, 'receipt.json'), 'utf8'))).toMatchObject({ state: 'exited', exit_code: 0 }), { timeout: 5000 });
    expect(await readFile(join(dir, 'stdout'), 'utf8')).toBe('survived');
  });
});
