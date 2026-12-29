// A worker lives inside the sandbox for the entire session. Only this fixed launcher
// runs with privilege. Commands, environment and file paths cross a pipe *after*
// privileges have been dropped, never the sudo command line, journal or shell.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ApiError, unsupported, type Reason } from '../errors.js';

// /run is tmpfs on the systemd images. MemoryMax charges the worker for files it
// creates there as well as for its processes. A root-owned lock reserves the
// numeric uid across workers. The unit name is never recycled, so even delayed
// cancellation cannot stop a different worker that happens to get the same uid.
const launcher = `
  uid=$1
  worker=$2
  home=/run/$4
  exec 9>"/run/ozwell-uid-$uid.lock"
  flock -n 9
  if getent passwd "$uid" >/dev/null || getent group "$uid" >/dev/null; then exit 1; fi
  test "$(stat -f -c %T "$home")" = tmpfs
  cd "$home"
  chown "$uid:$uid" .
  exec /usr/bin/setpriv --reuid "$uid" --regid "$uid" --clear-groups --nnp --bounding-set=-all \\
    --landlock-access fs \\
    --landlock-rule path-beneath:read-file,read-dir,execute:/usr/bin \\
    --landlock-rule path-beneath:read-file,read-dir,execute:/usr/lib \\
    --landlock-rule path-beneath:read-file,read-dir:/usr/share \\
    --landlock-rule path-beneath:read-file,execute:/usr/bin/node \\
    --landlock-rule path-beneath:read-file:"$3" \\
    --landlock-rule path-beneath:read-file:"$worker" \\
    --landlock-rule path-beneath:read-file,write-file:/dev/null \\
    --landlock-rule path-beneath:read-file,write-file:/dev/pts \\
    --landlock-rule path-beneath:read-file:/dev/urandom \\
    --landlock-rule path-beneath:execute,read-file,write-file,read-dir,remove-dir,remove-file,make-dir,make-reg,make-fifo,make-sym,refer,truncate:"$home" \\
    /usr/bin/env -i HOME="$home" TMPDIR="$home" PATH=/usr/bin:/bin LANG=C.UTF-8 TERM=xterm-256color /usr/bin/node "$worker"
`;

function launch(unit: string) {
  const uid = String(randomInt(20000, 60000));
  const properties = [
    `RuntimeDirectory=${unit}`, 'RuntimeDirectoryMode=0700', 'UMask=0077',
    'CPUQuota=100%', 'MemoryMax=512M', 'MemorySwapMax=0', 'TasksMax=64', 'LimitFSIZE=134217728',
    'RuntimeMaxSec=86400', 'TimeoutStopSec=3', 'KillMode=control-group', 'NoNewPrivileges=yes',
    // Landlock covers file access, not abstract X11/D-Bus sockets. Deny new
    // connections even if a caller explicitly sets DISPLAY or a socket path.
    'RestrictNamespaces=yes', 'SystemCallArchitectures=native', 'SystemCallErrorNumber=EPERM',
    'SystemCallFilter=~socket connect bind ptrace process_vm_readv process_vm_writev io_uring_setup io_uring_register io_uring_enter',
  ];
  return spawn('/usr/bin/sudo', ['-n', '/usr/bin/systemd-run', '--pipe', '--quiet', '--wait', '--collect',
    '--expand-environment=no', `--unit=${unit}`, ...properties.map((p) => `--property=${p}`),
    '/bin/sh', '-ec', launcher, 'ozwell-shell', uid, fileURLToPath(new URL('./shell-worker.js', import.meta.url)),
    fileURLToPath(new URL('../../package.json', import.meta.url)), unit],
  { env: { PATH: '/usr/bin:/bin' } });
}

type Reply = { id: number; value?: unknown; error?: { reason: Reason; message: string } };
const unavailable = () => unsupported('private_shell', 'Private shell unavailable. Requires systemd, sudo, Landlock and seccomp on Linux.');

export class PrivateShell {
  private worker?: ChildProcessWithoutNullStreams;
  private pending = new Map<number, (reply?: Reply) => void>();
  private serial = 0;
  private stopped?: Promise<void>;
  private closing?: Promise<void>;
  private readonly unit = `ozwell-shell-${randomUUID()}`;
  onExit?: () => void;

  async start() {
    if (this.worker || process.platform !== 'linux') throw unavailable();
    const worker = this.worker = launch(this.unit);
    this.stopped = new Promise<void>((resolve) => {
      const failPending = () => {
        for (const finish of this.pending.values()) finish();
      };
      worker.once('close', () => {
        failPending();
        resolve();
        this.onExit?.();
      });
      worker.once('error', failPending);
      worker.stdin.on('error', failPending);
      worker.stderr.resume(); // A diagnostic must never disclose host paths or credentials to the caller.
      createInterface({ input: worker.stdout }).on('line', (line) => {
        let reply: Reply;
        try { reply = JSON.parse(line); } catch { worker.stdin.end(); return; }
        this.pending.get(reply.id)?.(reply);
      });
    });
    await this.send({ action: 'ready' }, 10_000);
  }

  close(): Promise<void> {
    return this.closing ??= this.shutdown().catch(error => {
      // A timed-out stop can be retried against the same unit and exit signal.
      this.closing = undefined;
      throw error;
    });
  }

  private async shutdown() {
    if (!this.worker || !this.stopped) return;
    // EOF exits the supervisor and systemd reaps its entire cgroup.
    if (this.worker.stdin.writable) this.worker.stdin.end();
    // A stopped or unresponsive supervisor cannot process EOF. Ask the service
    // manager to tear down this specific unit even if the worker never answers.
    const force = setTimeout(() => {
      const stop = spawn('/usr/bin/sudo', ['-n', '/usr/bin/systemctl', 'stop', this.unit + '.service'],
        { stdio: 'ignore', timeout: 5_000, env: { PATH: '/usr/bin:/bin' } });
      stop.on('error', () => {});
    }, 1000);
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.stopped, new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new ApiError('internal', 'Private shell teardown could not be verified.')), 7000);
      })]);
    } finally {
      clearTimeout(force);
      clearTimeout(deadline);
    }
  }

  execute(args: Record<string, unknown>): Promise<any> {
    if (args.action === 'ready') throw new ApiError('invalid_request', 'Unknown shell action.');
    return this.send(args, 60_000);
  }

  private async send(args: Record<string, unknown>, timeout: number): Promise<unknown> {
    const worker = this.worker;
    if (this.closing || !worker?.stdin.writable) throw unavailable();
    if (this.pending.size >= 32) throw new ApiError('rate_limited', 'Too many outstanding shell requests.');
    const id = ++this.serial;
    // JSON escaping can expand each byte to six characters. Base64 keeps any
    // valid 512 KiB UTF-8 write inside the existing 1 MiB private pipe limit.
    const message = args.action === 'write_file' && typeof args.content === 'string'
      ? { id, args: { action: args.action, path: args.path }, file: Buffer.from(args.content).toString('base64') }
      : { id, args };
    const line = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(line) > 1024 * 1024) throw new ApiError('limit_exceeded', 'Shell request exceeds 1 MiB.');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        void this.close().catch(() => {});
        reject(unavailable());
      }, timeout);
      this.pending.set(id, (reply) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (!reply) reject(unavailable());
        else if (reply.error) reject(new ApiError(reply.error.reason, reply.error.message));
        else resolve(reply.value);
      });
      worker.stdin.write(line);
    });
  }
}
