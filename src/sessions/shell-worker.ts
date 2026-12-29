// Runs only inside the transient Linux service. Keep this module self-contained:
// the worker has no read access to the server, npm dependencies or credentials.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, unlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

type Request = Record<string, unknown>;
type State = 'running' | 'cancelled' | 'exited' | 'timed_out';
class Fault extends Error {
  constructor(public reason: string, message: string) { super(message); }
}
const invalid = (message: string): never => { throw new Fault('invalid_request', message); };
const text = (value: unknown, name: string) =>
  typeof value === 'string' && !value.includes('\0') ? value : invalid(`Invalid ${name}.`);
function number(value: unknown, defaultValue: number, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return defaultValue;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
    ? value : invalid(`Expected an integer between 0 and ${max}.`);
}

const MAX_STREAM = 512 * 1024;
const MAX_FILE = 512 * 1024;
const CHUNK = 50_000;

// A viewer asks for one trailing page, independently of the worker's cursors.
function tailOffset(source: Buffer, size: number) {
  if (size <= CHUNK) return 0;
  let start = size - CHUNK;
  while (start < size && (source[start] & 0xc0) === 0x80) start++;
  return start;
}

// Do not advance a polling cursor over just part of a UTF-8 character.
function page(source: Buffer, size: number, offset: number, running: boolean) {
  const end = Math.min(size, offset + CHUNK);
  let next = end;
  if (running || end < size) {
    let start = end - 1;
    while (start > offset && start >= end - 3 && (source[start] & 0xc0) === 0x80) start--;
    const lead = source[start];
    const width = lead >= 0xf0 && lead <= 0xf4 ? 4 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xc2 && lead <= 0xdf ? 2 : 1;
    if (start >= offset && end - start < width) next = start;
  }
  return { value: source.toString('utf8', offset, next), next };
}

class Job {
  readonly id = randomUUID();
  private readonly started = Date.now();
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly out = Buffer.alloc(MAX_STREAM);
  private readonly err = Buffer.alloc(MAX_STREAM);
  private readonly done: Promise<void>;
  private readonly attached: Promise<void>;
  private terminalGroup?: number;
  private stdout = 0;
  private stderr = 0;
  private truncated = false;
  private code: number | null = null;
  private finished?: number;
  state: State = 'running';

  constructor(args: Request, cwd: string) {
    const command = text(args.command, 'command');
    const timeout = number(args.timeout_ms, 3_600_000, 86_400_000);
    if (!timeout || !command) invalid('A nonempty command and a positive timeout are required.');
    const env = { ...process.env };
    if (args.env !== undefined) {
      if (typeof args.env !== 'object' || !args.env || Array.isArray(args.env)) invalid('Expected an environment object.');
      for (const [key, value] of Object.entries(args.env as object)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) invalid('Invalid environment name.');
        env[key] = text(value, 'environment value');
      }
    }
    const opts = { cwd, env, detached: true };
    // script(1) starts the terminal in a separate session. Keep the command
    // blocked until we know that session's process group. A cancelled launcher
    // never gets an acknowledgement, even if its PID line is still buffered.
    const quoted = "'" + command.replaceAll("'", "'\\''") + "'";
    const attach = 'mode=$(/usr/bin/stty -g) && /usr/bin/stty -echo && echo $$ && ' +
      'IFS= read -r ack && [ "$ack" = ready ] && /usr/bin/stty "$mode" && exec /bin/sh -c ';
    const proc = this.child = args.pty === true
      ? spawn('/usr/bin/script', ['-qec', attach + quoted, '/dev/null'],
        { ...opts, env: { ...env, SHELL: '/bin/sh' } })
      : spawn('/bin/sh', ['-c', command], opts);
    proc.stdin.on('error', () => {}); // A process may close stdin before the next write.
    if (args.pty !== true) proc.stdin.end();
    const append = (buf: Buffer, at: number, data: Buffer) => {
      const n = data.copy(buf, at);
      if (n !== data.length) this.truncated = true;
      return at + n;
    };
    this.attached = new Promise((ready) => {
      let header: Buffer | undefined = args.pty === true ? Buffer.alloc(0) : undefined;
      if (!header) ready();
      proc.once('close', ready);
      proc.stdout.on('data', (data: Buffer) => {
        if (header) {
          header = Buffer.concat([header, data]);
          const end = header.indexOf(10);
          if (end < 0 && header.length < 16) return;
          const pid = Number(header.toString('ascii', 0, Math.max(0, end)).trim());
          if (!Number.isSafeInteger(pid) || pid < 2 || pid > 4194304) {
            header = undefined;
            ready();
            this.stop('cancelled');
            return;
          }
          this.terminalGroup = pid;
          if (this.state === 'running') proc.stdin.write('ready\n');
          data = header.subarray(end + 1);
          header = undefined;
          ready();
        }
        this.stdout = append(this.out, this.stdout, data);
      });
    });
    proc.stderr.on('data', (data) => { this.stderr = append(this.err, this.stderr, data); });
    this.done = new Promise((finish) => {
      const timer = setTimeout(() => this.stop('timed_out'), timeout);
      proc.on('error', () => { this.stderr = append(this.err, this.stderr, Buffer.from('Command could not start.')); });
      proc.once('close', (code) => {
        clearTimeout(timer);
        if (this.state === 'running') this.state = 'exited';
        this.finished = Date.now();
        this.code = code;
        finish();
      });
    });
  }

  private stop(state: 'cancelled' | 'timed_out') {
    if (this.state !== 'running' || !this.child.pid) return;
    this.state = state;
    for (const pid of [this.terminalGroup, this.child.pid]) {
      if (pid) try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
    }
  }

  async input(data: string) {
    await this.attached;
    if (this.state !== 'running' || !this.child.stdin.writable || this.child.stdin.writableNeedDrain) invalid('This terminal is closed or busy.');
    this.child.stdin.write(data);
  }

  summary() {
    return {
      job_id: this.id, state: this.state, exit_code: this.code, started_at: new Date(this.started).toISOString(),
      duration_ms: (this.finished ?? Date.now()) - this.started, truncated: this.truncated,
      stdout_offset: this.stdout, stderr_offset: this.stderr,
    };
  }

  async view(args: Request, wait: number) {
    const out = number(args.stdout_offset, 0);
    const err = number(args.stderr_offset, 0);
    if (args.cancel === true) this.stop('cancelled');
    if (wait && this.state === 'running') {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.done, new Promise((finish) => { timer = setTimeout(finish, wait); })]);
      clearTimeout(timer);
    }
    const tail = args.tail === true;
    const stdout = page(this.out, this.stdout, tail ? tailOffset(this.out, this.stdout) : out, this.state === 'running');
    const stderr = page(this.err, this.stderr, tail ? tailOffset(this.err, this.stderr) : err, this.state === 'running');
    return { ...this.summary(), stdout_offset: stdout.next, stderr_offset: stderr.next,
      ...(tail && { earlier_output_omitted: this.stdout > CHUNK || this.stderr > CHUNK }),
      more: stdout.next < this.stdout || stderr.next < this.stderr,
      stdout: stdout.value, stderr: stderr.value };
  }
}

export class ShellJobs {
  private readonly jobs = new Map<string, Job>();
  constructor(private readonly home: string) {}

  private path(value: unknown): string {
    const path = resolve(this.home, text(value, 'path'));
    if (path !== this.home && !path.startsWith(this.home + sep)) invalid('Paths must remain inside the private workspace.');
    return path;
  }

  async execute(args: Request) {
    const wait = number(args.wait_ms, args.action === 'input' || args.pty ? 0 : 25_000, 50_000);
    switch (args.action) {
      case 'list': return { jobs: [...this.jobs.values()].map((j) => j.summary()) };
      case 'run': {
        number(args.stdout_offset, 0);
        number(args.stderr_offset, 0);
        const jobs = [...this.jobs.values()];
        if (jobs.filter((j) => j.state === 'running').length >= 8) throw new Fault('rate_limited', 'Shell has eight active jobs.');
        const job = new Job(args, this.path(args.cwd ?? '.'));
        // A rejected cwd, command, timeout or environment must not evict output.
        if (jobs.length >= 32) this.jobs.delete(jobs.find((j) => j.state !== 'running')!.id);
        this.jobs.set(job.id, job);
        return job.view(args, wait);
      }
      case 'output':
      case 'input': {
        const job = this.jobs.get(text(args.job_id, 'job_id'));
        if (!job) throw new Fault('target_unavailable', 'Unknown job in this session.');
        if (args.action === 'input') await job.input(text(args.text, 'text'));
        return job.view(args, wait);
      }
      case 'read_file': {
        const file = await open(this.path(args.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!(await file.stat()).isFile()) invalid('Expected a regular file.');
          const buffer = Buffer.alloc(MAX_FILE + 1);
          const { bytesRead } = await file.read(buffer);
          if (bytesRead > MAX_FILE) throw new Fault('limit_exceeded', 'File exceeds 512 KiB.');
          return { content: buffer.toString('utf8', 0, bytesRead) };
        } finally { await file.close(); }
      }
      case 'write_file': {
        const path = this.path(args.path);
        // NUL is valid file data. Only paths and process arguments need
        // the stricter checks used by text().
        const content = typeof args.content === 'string' ? args.content : invalid('Invalid content.');
        const bytes = Buffer.byteLength(content);
        if (bytes > MAX_FILE) throw new Fault('limit_exceeded', 'File exceeds 512 KiB.');
        const tmp = resolve(this.home, randomUUID());
        try {
          await writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
          await rename(tmp, path);
        } finally { await unlink(tmp).catch(() => {}); }
        return { bytes };
      }
      default: return invalid('Unknown shell action.');
    }
  }
}

async function main() {
  // Also verify restrictions on kernels that silently ignore systemd hardening.
  if (!process.getuid?.() || !process.env.HOME) process.exit(1);
  const blocked = await open('/etc/passwd').then(async (f) => { await f.close(); return false; }, (e) => e.code === 'EACCES');
  const noSockets = await new Promise<boolean>((done) => {
    const socket = createConnection('/run/ozwell-shell-probe');
    socket.on('error', (e: NodeJS.ErrnoException) => done(e.code === 'EPERM'));
    socket.on('connect', () => { socket.destroy(); done(false); });
  });
  if (!blocked || !noSockets) process.exit(1);
  const jobs = new ShellJobs(process.env.HOME);
  const input = createInterface({ input: process.stdin });
  input.on('close', () => process.exit(0)); // EOF includes the parent server exiting.
  input.on('line', async (line) => {
    const { id, args, file } = JSON.parse(line);
    try {
      if (args.action === 'write_file' && typeof file === 'string') args.content = Buffer.from(file, 'base64').toString('utf8');
      const value = args.action === 'ready' ? true : await jobs.execute(args);
      process.stdout.write(JSON.stringify({ id, value }) + '\n');
    } catch (e) {
      const error = e instanceof Fault ? { reason: e.reason, message: e.message }
        : { reason: 'invalid_request', message: 'Could not complete the private shell operation.' };
      process.stdout.write(JSON.stringify({ id, error }) + '\n');
    }
  });
}

// Node 24.0 and 24.1 lack import.meta.main. Resolve the entry path like the ESM loader, including symlinks.
const entry = process.argv[1];
if (import.meta.main ?? (entry && import.meta.resolve(pathToFileURL(entry).href) === import.meta.url)) void main();
