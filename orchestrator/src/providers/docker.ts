// Reference provider: Docker Engine API (also works against Podman's Docker-compatible socket).
//
//   docker:///var/run/docker.sock                local socket
//   docker://host:2375                           remote daemon (plain TCP)
//
// Query parameters:
//   image=ghcr.io/mieweb/ozwell-computer:latest  image to run
//   network=<name>                               attach to this network (default: daemon default)
//   publish=1                                    publish 8080 on a random host port and use
//                                                http://<publish_host>:<port> as both URLs
//                                                (for an orchestrator outside the Docker network)
//   publish_host=localhost                       host name for published ports
//   public_url=http://{id}.computers.localhost:8092
//                                                viewers through the compose Caddy (src/wake.ts);
//                                                idle computers are stopped (losing open apps)
//                                                and started on access. Development, one replica.
//
// All state is on the containers: labels (owner, metadata) and the token in the env.
import { request } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { Computer, CreateOptions, Provider, ProviderFactory } from './types.ts';
import { computerEnv, createId } from './types.ts';

const L = 'org.mieweb.ozwell-computer.';
const LABEL = {
  managed: `${L}managed`, owner: `${L}owner`, displayName: `${L}display-name`,
  ownerEmail: `${L}owner-email`, ownerName: `${L}owner-name`, created: `${L}created`,
};
const PORT = 8080;

interface Target { socketPath?: string; host?: string; port?: number }

export class DockerApi {
  readonly target: Target;
  readonly readDeadlineMs: number;
  constructor(target: Target, readDeadlineMs = 0) { this.target = target; this.readDeadlineMs = readDeadlineMs; }

  call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = request({
        ...(this.target.socketPath ? { socketPath: this.target.socketPath } : { host: this.target.host, port: this.target.port }),
        method, path,
        ...(method === 'GET' && this.readDeadlineMs ? { signal: AbortSignal.timeout(this.readDeadlineMs) } : {}),
        headers: { host: 'docker', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.once('error', reject);
        res.once('aborted', () => reject(new Error('Docker response aborted')));
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: any = text;
          try { data = text ? JSON.parse(text) : null; } catch { /* streamed / plain */ }
          resolve({ status: res.statusCode ?? 0, data });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async ok(method: string, path: string, body?: unknown) {
    const r = await this.call(method, path, body);
    if (r.status >= 300) throw new Error(`docker ${method} ${path}: HTTP ${r.status}: ${r.data?.message ?? r.data}`);
    return r.data;
  }
}

export class DockerProvider implements Provider {
  readonly scheme: string = 'docker';
  readonly api: DockerApi;
  readonly image: string;
  readonly network?: string;
  readonly publish: boolean;
  readonly publishHost: string;
  readonly env: Record<string, string>;
  readonly publicUrl?: string;
  readonly hibernate?: (id: string) => Promise<Computer>;
  readonly withLock?: <T>(id: string, fn: () => Promise<T>) => Promise<T>;

  constructor(uri: URL, env: NodeJS.ProcessEnv = {}) {
    const q = uri.searchParams;
    this.api = new DockerApi(uri.hostname
      ? { host: uri.hostname, port: Number(uri.port || 2375) }
      : { socketPath: decodeURIComponent(uri.pathname) || '/var/run/docker.sock' });
    this.image = q.get('image') ?? 'ghcr.io/mieweb/ozwell-computer:latest';
    this.network = q.get('network') ?? undefined;
    this.publish = ['1', 'true', 'yes'].includes((q.get('publish') ?? '').toLowerCase());
    this.publishHost = q.get('publish_host') ?? (uri.hostname || 'localhost');
    this.env = computerEnv(env);
    this.publicUrl = q.get('public_url') ?? undefined;
    if (this.publicUrl) {
      const locks = new Map<string, Promise<unknown>>();
      this.withLock = (id, fn) => {
        const run = (locks.get(id) ?? Promise.resolve()).then(fn, fn);
        const tail = run.catch(() => {});
        locks.set(id, tail);
        void tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
        return run;
      };
      this.hibernate = async (id) => {
        // Graceful: systemd gets the stop signal, then up to 2 minutes.
        const r = await this.api.call('POST', `/containers/${encodeURIComponent(id)}/stop?t=120`);
        if (r.status >= 300 && r.status !== 304) throw new Error(`docker stop ${id}: HTTP ${r.status}: ${r.data?.message ?? r.data}`);
        const c = await this.get(id);
        if (!c) throw new Error(`container ${id} vanished while stopping`);
        return c;
      };
    }
  }

  protected toComputer(c: any): Computer {
    // Accepts both list entries and inspect results.
    const labels = c.Config?.Labels ?? c.Labels ?? {};
    const name = String(c.Name ?? c.Names?.[0] ?? '').replace(/^\//, '');
    const env: string[] = c.Config?.Env ?? [];
    const token = env.find((e) => e.startsWith('OZWELL_COMPUTER_TOKEN='))?.slice('OZWELL_COMPUTER_TOKEN='.length);
    let url: string | undefined;
    if (this.publish) {
      const hostPort = c.NetworkSettings?.Ports?.[`${PORT}/tcp`]?.[0]?.HostPort ?? c.Ports?.find((p: any) => p.PrivatePort === PORT && p.PublicPort)?.PublicPort;
      if (hostPort) url = `http://${this.publishHost}:${hostPort}`;
    } else {
      const nets = c.NetworkSettings?.Networks ?? {};
      const ip = (this.network ? nets[this.network]?.IPAddress : undefined) ?? Object.values<any>(nets).find((n) => n?.IPAddress)?.IPAddress;
      if (ip) url = `http://${ip}:${PORT}`;
    }
    const status: string = c.State?.Status ?? c.State ?? 'unknown';
    return {
      id: name,
      owner: labels[LABEL.owner] ?? '',
      displayName: labels[LABEL.displayName] || undefined,
      ownerEmail: labels[LABEL.ownerEmail] || undefined,
      ownerName: labels[LABEL.ownerName] || undefined,
      status,
      stopped: status === 'exited' || status === 'created',
      createdAt: labels[LABEL.created],
      // With a public URL every stopped computer wakes on access, however it was stopped.
      ...(this.publicUrl ? { hibernated: status === 'exited' || status === 'created' } : {}),
      internalUrl: url,
      externalUrl: this.publicUrl ? this.publicUrl.replace('{id}', name) : url,
      token,
    };
  }

  async list(owner: string): Promise<Computer[]> {
    return (await this.listLabelled([`${LABEL.owner}=${owner}`])).filter((c) => c.owner === owner);
  }

  listAll(): Promise<Computer[]> { return this.listLabelled([]); }

  protected async listLabelled(extra: string[], engine = this.api): Promise<Computer[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${LABEL.managed}=true`, ...extra] }));
    const rows: any[] = await engine.ok('GET', `/containers/json?all=1&filters=${filters}`);
    // List entries lack env (token) and full network detail: inspect each.
    const out = await Promise.all(rows.map((r) => this.get(r.Id)));
    return out.filter((c): c is Computer => c !== null);
  }

  private async inspectManaged(id: string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) return null;
    const r = await this.api.call('GET', `/containers/${encodeURIComponent(id)}/json`);
    if (r.status === 404) return null;
    if (r.status >= 300) throw new Error(`docker inspect ${id}: HTTP ${r.status}`);
    if (r.data?.Config?.Labels?.[LABEL.managed] !== 'true') return null;
    // Checkpoint intent is owned exclusively by the checkpoint provider. A plain
    // Docker controller must never bypass it with an ordinary container start.
    if (r.data?.Config?.Labels?.[`${L}checkpoint-version`] !== undefined) return null;
    return r.data;
  }

  async get(id: string): Promise<Computer | null> {
    const raw = await this.inspectManaged(id);
    return raw ? this.toComputer(raw) : null;
  }

  async create(opts: CreateOptions): Promise<Computer> {
    const id = createId(opts);
    // Docker answers 409 for a taken name, but that may be an unmanaged container: say so plainly.
    if (opts.id !== undefined && (await this.api.call('GET', `/containers/${encodeURIComponent(id)}/json`)).status !== 404) {
      throw new Error(`a container named ${id} already exists`);
    }
    const token = randomBytes(24).toString('base64url');
    const body = {
      Image: this.image,
      Hostname: id,
      Tty: true,
      Env: Object.entries({ ...this.env, OZWELL_COMPUTER_TOKEN: token }).map(([k, v]) => `${k}=${v}`),
      Labels: {
        [LABEL.managed]: 'true',
        [LABEL.owner]: opts.owner.id,
        [LABEL.displayName]: opts.displayName ?? '',
        [LABEL.ownerEmail]: opts.owner.email ?? '',
        [LABEL.ownerName]: opts.owner.name ?? '',
        [LABEL.created]: new Date().toISOString(),
      },
      ExposedPorts: { [`${PORT}/tcp`]: {} },
      StopSignal: 'SIGRTMIN+3',
      HostConfig: {
        // systemd as PID 1 (same as compose.yml)
        Tmpfs: { '/run': '', '/run/lock': '' },
        Binds: ['/sys/fs/cgroup:/sys/fs/cgroup:rw'],
        CgroupnsMode: 'host',
        ShmSize: 1024 * 1024 * 1024,
        ...(this.network ? { NetworkMode: this.network } : {}),
        ...(this.publish ? { PortBindings: { [`${PORT}/tcp`]: [{ HostPort: '' }] } } : {}),
      },
    };
    const path = `/containers/create?name=${id}`;
    let r = await this.api.call('POST', path, body);
    if (r.status === 404) {
      await this.pull();
      r = await this.api.call('POST', path, body);
    }
    if (r.status >= 300) throw new Error(`docker create: HTTP ${r.status}: ${r.data?.message ?? r.data}`);
    await this.api.ok('POST', `/containers/${id}/start`);
    const c = await this.get(id);
    if (!c) throw new Error(`container ${id} vanished after start`);
    return c;
  }

  async start(id: string): Promise<Computer> {
    const raw = await this.inspectManaged(id);
    if (!raw) throw new Error(`computer ${id} not found`);
    // A name may be released/reused between inspect and start. Address the
    // immutable container whose ownership and checkpoint labels we inspected.
    const r = await this.api.call('POST', `/containers/${encodeURIComponent(raw.Id)}/start`);
    // 304: already running
    if (r.status >= 300 && r.status !== 304) throw new Error(`docker start ${id}: HTTP ${r.status}: ${r.data?.message ?? r.data}`);
    const c = await this.get(raw.Id);
    if (!c) throw new Error(`container ${id} vanished after start`);
    return c;
  }

  private async pull() {
    const at = this.image.lastIndexOf(':');
    const [name, tag] = at > this.image.lastIndexOf('/') ? [this.image.slice(0, at), this.image.slice(at + 1)] : [this.image, 'latest'];
    await this.api.ok('POST', `/images/create?fromImage=${encodeURIComponent(name)}&tag=${encodeURIComponent(tag)}`);
  }

  async destroy(id: string): Promise<void> {
    const raw = await this.inspectManaged(id);
    if (raw) await this.api.ok('DELETE', `/containers/${encodeURIComponent(raw.Id)}?force=1&v=1`);
  }
}

export const dockerProvider: ProviderFactory = (uri, env) => new DockerProvider(uri, env);
