// Local libvirt backend. Domain metadata and persistent disks are the source of
// truth; a restarted controller can discover and resume every managed computer.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm, statfs, stat, chmod, readFile, readdir, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { validatePublicUrl } from '../gateway.ts';
import { computerEnv, createId, validId, type Computer, type CreateOptions, type Provider, type ProviderFactory } from './types.ts';

const exec = promisify(execFile);
const NS = 'https://mieweb.org/ozwell-computer/libvirt/1';
const metadataPattern = () => new RegExp(`<(?:(?:[\\w-]+):)?ozwell\\b[^>]*\\bxmlns(?::[\\w-]+)?=["']${NS.replaceAll('.', '\\.')}["'][^>]*>([A-Za-z0-9+/=]+)</(?:(?:[\\w-]+):)?ozwell>`);
// virsh also resolves bare numeric IDs and UUIDs. Keep generated names familiar
// and place admin-chosen names in an unambiguous namespace outside DNS labels.
const generated = /^ozc-[a-z2-7]{10}$/;
const domainName = (id: string) => generated.test(id) ? id : `ozwell.${id}`;
interface Reservation { device: number; bytes: number; address?: string }
const GiB = 1024 ** 3;
export interface LibvirtDependencies {
  run?: (file: string, args: string[]) => Promise<string>;
  lock?: <T>(path: string, fn: () => Promise<T>) => Promise<T>;
  freeBytes?: (path: string) => Promise<number>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}
interface Metadata {
  version: 1; id: string; uuid: string; owner: string; displayName?: string;
  ownerEmail?: string; ownerName?: string; createdAt: string; token: string;
  address: string; mac: string; externalUrl: string; memoryMiB: number;
  /** Persisted before save; prevents a failed restore from silently cold booting. */
  saved?: boolean;
  /** An explicit restore may have loaded RAM but still need image cleanup or resume. */
  restoring?: boolean;
}
const escapeXml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]!));
const integer = (value: string | undefined, fallback: number, name: string, min = 1, max = 1048576) => {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return n;
};

/** Keep a kernel flock held while the JS callback runs. No command is shell parsed. */
async function flock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const child = spawn('flock', ['--exclusive', '--timeout', '120', path, process.execPath, '-e', 'process.stdout.write("locked\\n"); process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (b) => { stderr += b; });
  const exited = new Promise<void>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolveExit() : reject(new Error(`libvirt lifecycle lock failed (${code}): ${stderr}`)));
  });
  // Attach rejection handler immediately, even while waiting for the ready line.
  void exited.catch(() => {});
  await Promise.race([new Promise<void>((ready) => child.stdout.once('data', () => ready())), exited.then(() => { throw new Error('libvirt lifecycle lock exited before acquisition'); })]);
  try { return await fn(); } finally { child.stdin.end(); await exited; }
}

export class LibvirtProvider implements Provider {
  readonly scheme = 'libvirt';
  readonly connection: string;
  readonly storage: string;
  readonly image: string;
  readonly saveDir: string;
  readonly network: string;
  readonly subnet: string;
  readonly publicUrl: string;
  readonly domainType: 'kvm' | 'qemu';
  readonly memoryMiB: number;
  readonly vcpus: number;
  readonly jobTimeoutMs: number;
  private readonly env: Record<string, string>;
  private readonly run: NonNullable<LibvirtDependencies['run']>;
  private readonly hostLock: NonNullable<LibvirtDependencies['lock']>;
  private readonly freeBytes: NonNullable<LibvirtDependencies['freeBytes']>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly context = new AsyncLocalStorage<{ id: string; held: boolean }>();

  constructor(uri: URL, env: NodeJS.ProcessEnv = process.env, deps: LibvirtDependencies = {}) {
    if (uri.hostname || uri.pathname !== '/system' || uri.search || uri.hash) throw new Error('libvirt URI must be libvirt:///system (local host only)');
    this.connection = `qemu://${uri.pathname}`;
    this.storage = resolve(env.LIBVIRT_STORAGE_DIR ?? '/var/lib/ozwell-computer');
    if (!env.LIBVIRT_IMAGE_DIR) throw new Error('LIBVIRT_IMAGE_DIR must contain root.qcow2, vmlinuz and initrd');
    this.image = resolve(env.LIBVIRT_IMAGE_DIR);
    this.saveDir = resolve(env.LIBVIRT_SAVE_DIR ?? '/var/lib/libvirt/qemu/save');
    this.network = env.LIBVIRT_NETWORK ?? 'ozwell-computer';
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(this.network)) throw new Error('invalid LIBVIRT_NETWORK');
    this.subnet = env.LIBVIRT_SUBNET ?? '192.168.230';
    if (!/^(10\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3})$/.test(this.subnet) || this.subnet.split('.').some((n) => +n > 255)) throw new Error('LIBVIRT_SUBNET must be three private IPv4 octets');
    this.publicUrl = env.COMPUTER_GATEWAY_URL ?? env.LIBVIRT_PUBLIC_URL ?? '';
    validatePublicUrl(this.publicUrl);
    this.domainType = (env.LIBVIRT_DOMAIN_TYPE ?? 'kvm') as 'kvm' | 'qemu';
    if (!['kvm', 'qemu'].includes(this.domainType)) throw new Error('LIBVIRT_DOMAIN_TYPE must be kvm or qemu');
    this.memoryMiB = integer(env.LIBVIRT_MEMORY_MIB, 2048, 'LIBVIRT_MEMORY_MIB', 512);
    this.vcpus = integer(env.LIBVIRT_VCPUS, 2, 'LIBVIRT_VCPUS', 1, 256);
    this.jobTimeoutMs = integer(env.LIBVIRT_JOB_TIMEOUT_MS, 120_000, 'LIBVIRT_JOB_TIMEOUT_MS', 1, 300_000);
    this.env = computerEnv(env);
    this.run = deps.run ?? (async (file, args) => (await exec(file, args, { timeout: file === 'virsh' && args[2] === 'domjobinfo' ? Math.min(this.jobTimeoutMs, 10_000) : 300_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })).stdout);
    this.hostLock = deps.lock ?? flock;
    this.freeBytes = deps.freeBytes ?? (async (path) => { const s = await statfs(path); return s.bavail * s.bsize; });
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private virsh(...args: string[]) { return this.run('virsh', ['--connect', this.connection, ...args]); }
  private dir(id: string) { if (!validId(id)) throw new Error('invalid computer id'); return join(this.storage, id); }
  private metadataXml(m: Metadata) { return `<ozwell xmlns="${NS}">${Buffer.from(JSON.stringify(m)).toString('base64')}</ozwell>`; }
  private async readMetadata(id: string): Promise<Metadata | null> {
    if (!validId(id)) return null;
    let xml: string;
    try { xml = await this.virsh('dumpxml', domainName(id), '--inactive'); }
    catch (e) { if (/failed to get domain|Domain not found|no domain with matching/i.test(String(e))) return null; throw e; }
    const match = xml.match(metadataPattern());
    if (!match) return null;
    let m: Metadata;
    try { m = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')); } catch { throw new Error(`invalid managed metadata for ${id}`); }
    if (m.version !== 1 || m.id !== id || !m.owner || !m.token || !/^[a-f0-9-]{36}$/.test(m.uuid) || !Number.isSafeInteger(m.memoryMiB) || m.memoryMiB < 512 || !new RegExp(`^${this.subnet.replaceAll('.', '\\.')}\\.(?:[2-9]|[1-9]\\d|1\\d\\d|2[0-4]\\d|25[0-4])$`).test(m.address)) throw new Error(`invalid managed metadata for ${id}`);
    const uuid = xml.match(/<uuid>([^<]+)<\/uuid>/)?.[1];
    if (xml.match(/<name>([^<]+)<\/name>/)?.[1] !== domainName(id) || uuid !== m.uuid) throw new Error(`managed metadata UUID mismatch for ${id}`);
    return m;
  }
  private async writeMetadata(m: Metadata) {
    const xml = await this.virsh('dumpxml', domainName(m.id), '--inactive');
    if (!metadataPattern().test(xml)) throw new Error(`managed metadata disappeared for ${m.id}`);
    const path = join(this.dir(m.id), 'domain.xml');
    // Never put the token (even base64 encoded) in a command argument.
    await writeFile(path, xml.replace(metadataPattern(), this.metadataXml(m)), { mode: 0o600 });
    await this.virsh('define', path);
  }
  private async state(id: string) {
    const info = await this.virsh('dominfo', domainName(id));
    const state = info.match(/^State:\s+(.+)$/m)?.[1].trim() ?? 'unknown';
    const saved = /^Managed save:\s+yes\s*$/m.test(info);
    return { state, saved };
  }
  private async computer(m: Metadata): Promise<Computer> {
    const s = await this.state(m.id);
    // The durable intent survives a failed restore or externally removed image.
    const hibernated = s.saved || !!m.saved || !!m.restoring;
    return { id: m.id, owner: m.owner, displayName: m.displayName, ownerEmail: m.ownerEmail, ownerName: m.ownerName, createdAt: m.createdAt,
      token: m.token, internalUrl: `http://${m.address}:8080`, externalUrl: m.externalUrl,
      status: s.state === 'shut off' && hibernated ? 'hibernated' : s.state.replaceAll(' ', '-'), stopped: s.state === 'shut off' || !!m.restoring, hibernated };
  }
  async get(id: string): Promise<Computer | null> { const m = await this.readMetadata(id); return m ? this.computer(m) : null; }
  private async ids(): Promise<string[]> {
    return (await this.virsh('list', '--all', '--name')).trim().split(/\r?\n/).flatMap((name) => {
      const id = name.startsWith('ozwell.') ? name.slice(7) : name;
      return validId(id) && domainName(id) === name ? [id] : [];
    });
  }
  async listAll(): Promise<Computer[]> {
    const names = await this.ids();
    const rows = await Promise.all(names.map((id) => this.get(id)));
    return rows.filter((c): c is Computer => c !== null);
  }
  async list(owner: string): Promise<Computer[]> { return (await this.listAll()).filter((c) => c.owner === owner); }

  /** The daemon can outlive a killed/timed-out virsh/controller. A released flock
   * alone therefore cannot prove that a save/restore transaction has finished. */
  private async waitForJob(id: string): Promise<void> {
    const deadline = this.now() + this.jobTimeoutMs;
    for (;;) {
      let info: string;
      try { info = await this.virsh('domjobinfo', domainName(id)); }
      catch (error) {
        // Some libvirt versions reject domjobinfo on inactive guests. Require an
        // independently confirmed inactive state; every other query error closes
        // admission and leaves durable save intent untouched.
        if (/domain is not running|domain is not active/i.test(String(error)) && (await this.state(id)).state === 'shut off') return;
        throw new Error(`cannot verify lifecycle job for ${id}; retaining state and closed admission`, { cause: error });
      }
      const type = info.match(/^Job type:[ \t]*(.*)$/m)?.[1].trim();
      if (!type) throw new Error(`cannot verify lifecycle job for ${id}: missing job type`);
      if (type.toLowerCase() === 'none') return;
      const remaining = deadline - this.now();
      if (remaining <= 0) throw new Error(`lifecycle job for ${id} is still ${type}; retaining state and closed admission`);
      await this.sleep(Math.min(250, remaining));
    }
  }
  // Always take the guest lock first. Only reservation bookkeeping and network
  // allocation take the second, host-wide lock. VM I/O never holds that lock.
  async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (!validId(id)) throw new Error('invalid computer id');
    const parent = this.context.getStore();
    if (parent?.held) {
      if (parent.id !== id) throw new Error('cannot nest lifecycle locks for different computers');
      if (await this.readMetadata(id)) await this.waitForJob(id);
      return fn();
    }
    const created = await mkdir(this.storage, { recursive: true, mode: 0o700 });
    if (created) await chmod(this.storage, 0o711);
    const locks = join(this.storage, '.locks');
    await mkdir(locks, { recursive: true, mode: 0o700 });
    return this.hostLock(join(locks, id), async () => {
      const m = await this.readMetadata(id);
      if (m) await this.waitForJob(id);
      // The previous controller may have died while libvirt continued its save.
      // Once its guest lock and daemon job have both settled, reclaim its record.
      if (m) await this.releaseReservation(id);
      const context = { id, held: true };
      try { return await this.context.run(context, fn); }
      finally { context.held = false; }
    });
  }
  private async requireMetadata(id: string) { const m = await this.readMetadata(id); if (!m) throw new Error(`computer ${id} not found`); return m; }
  private reservationFile(id: string) { return join(this.storage, '.reservations', id); }
  private releaseReservation(id: string) {
    // Unlink is atomic. Other controllers may have already included it in their
    // snapshots, in which case their capacity check is temporarily conservative.
    return rm(this.reservationFile(id), { force: true });
  }
  private async reserve(id: string, path: string, bytes: number, create = false): Promise<Reservation> {
    return this.hostLock(join(this.storage, '.locks', '.allocation'), async () => {
      const dir = join(this.storage, '.reservations');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const records: Reservation[] = [];
      for (const name of await readdir(dir)) {
        if (name.startsWith('.')) continue; // An unpublished temp file from an interrupted write.
        let raw: string;
        try { raw = await readFile(join(dir, name), 'utf8'); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
        if (name === id) throw new Error(`unreconciled reservation for ${id}; inspect its storage before retrying`);
        const record: Reservation = JSON.parse(raw);
        if (!Number.isSafeInteger(record.bytes) || record.bytes <= 0 || !Number.isSafeInteger(record.device)) throw new Error(`invalid reservation for ${name}`);
        records.push(record);
      }
      const device = (await stat(path)).dev;
      const pending = records.filter((r) => r.device === device).reduce((sum, r) => sum + r.bytes, 0);
      if ((await this.freeBytes(path)) - pending < bytes) throw new Error(`insufficient free space in ${path}; need ${Math.ceil(bytes / GiB)} GiB`);
      const reservation: Reservation = { device, bytes };
      if (create) {
        await this.ensureNetwork();
        const ids = await this.ids();
        if (ids.includes(id)) throw new Error(`domain ${domainName(id)} already exists`);
        const metadata = await Promise.all(ids.map((name) => this.readMetadata(name)));
        const used = new Set([...records, ...metadata].map((r) => r?.address));
        for (let n = 2; n <= 254; n++) {
          const ip = `${this.subnet}.${n}`;
          if (!used.has(ip)) { reservation.address = ip; break; }
        }
        if (!reservation.address) throw new Error('libvirt network has no free addresses');
      }
      const tmp = join(dir, `.${id}.tmp`);
      await writeFile(tmp, JSON.stringify(reservation), { mode: 0o600 });
      await rename(tmp, this.reservationFile(id));
      return reservation;
    });
  }
  private async ensureNetwork() {
    let xml: string;
    try { xml = await this.virsh('net-dumpxml', this.network); }
    catch (e) {
      if (!/failed to get network|Network not found|no network with matching/i.test(String(e))) throw e;
      const dir = await mkdtemp(join(tmpdir(), 'ozc-network-'));
      try {
        const path = join(dir, 'network.xml');
        await writeFile(path, `<network><name>${escapeXml(this.network)}</name><metadata><ozwell xmlns="${NS}">network-v1</ozwell></metadata><forward mode="nat"/><bridge stp="on" delay="0"/><port isolated="yes"/><ip address="${this.subnet}.1" netmask="255.255.255.0"/></network>`, { mode: 0o600 });
        await this.virsh('net-define', path);
      } finally { await rm(dir, { recursive: true, force: true }); }
      xml = await this.virsh('net-dumpxml', this.network);
    }
    if (!xml.includes(NS) || !xml.includes('network-v1') || !xml.includes(`address="${this.subnet}.1"`) && !xml.includes(`address='${this.subnet}.1'`)) throw new Error(`refusing unmanaged or incompatible network ${this.network}`);
    const info = await this.virsh('net-info', this.network);
    if (!/^Active:\s+yes\s*$/m.test(info)) await this.virsh('net-start', this.network);
    await this.virsh('net-autostart', this.network);
  }
  private domainXml(m: Metadata) {
    const attr = escapeXml;
    return `<domain type="${this.domainType}"><name>${domainName(m.id)}</name><uuid>${m.uuid}</uuid><metadata>${this.metadataXml(m)}</metadata>
<memory unit="MiB">${m.memoryMiB}</memory><vcpu>${this.vcpus}</vcpu>
${this.domainType === 'kvm' ? '<cpu mode="host-passthrough" migratable="off"/>' : '<cpu mode="custom" match="exact"><model fallback="forbid">Nehalem</model></cpu>'}
<os><type arch="x86_64" machine="pc">hvm</type><kernel>${attr(join(this.image, 'vmlinuz'))}</kernel><initrd>${attr(join(this.image, 'initrd'))}</initrd><cmdline>root=/dev/vda rw console=ttyS0</cmdline></os>
<on_poweroff>destroy</on_poweroff><on_reboot>restart</on_reboot><on_crash>preserve</on_crash><devices>
<disk type="file" device="disk"><driver name="qemu" type="qcow2"/><source file="${attr(join(this.dir(m.id), 'root.qcow2'))}"/><target dev="vda" bus="virtio"/></disk>
<disk type="file" device="cdrom"><driver name="qemu" type="raw"/><source file="${attr(join(this.dir(m.id), 'seed.iso'))}"/><target dev="sda" bus="sata"/><readonly/></disk>
<interface type="network"><mac address="${m.mac}"/><source network="${attr(this.network)}"/><model type="virtio"/><port isolated="yes"/><filterref filter="clean-traffic"><parameter name="IP" value="${m.address}"/></filterref></interface>
<serial type="pty"><target type="isa-serial" port="0"/></serial><console type="pty"><target type="serial" port="0"/></console><memballoon model="none"/>
</devices></domain>`;
  }
  async create(opts: CreateOptions): Promise<Computer> {
    const id = createId(opts);
    return this.withLock(id, async () => {
      if (!opts.owner.id) throw new Error('owner id is required');
      await ensureFiles(this.image, ['root.qcow2', 'vmlinuz', 'initrd']);
      const imageInfo = JSON.parse(await this.run('qemu-img', ['info', '--output=json', join(this.image, 'root.qcow2')]));
      if (!Number.isSafeInteger(imageInfo['virtual-size']) || imageInfo['virtual-size'] < 1) throw new Error('invalid golden image virtual size');
      const { address } = await this.reserve(id, this.storage, imageInfo['virtual-size'] + GiB, true);
      if (!address) throw new Error('missing address reservation');
      const m: Metadata = { version: 1, id, uuid: randomUUID(), owner: opts.owner.id, displayName: opts.displayName, ownerEmail: opts.owner.email, ownerName: opts.owner.name, createdAt: new Date().toISOString(), token: randomBytes(32).toString('base64url'), address,
        mac: `52:54:00:${address.split('.').slice(1).map((b) => Number(b).toString(16).padStart(2, '0')).join(':')}`, externalUrl: this.publicUrl.replace('{id}', id).replace(/\/$/, ''), memoryMiB: this.memoryMiB };
      const dir = this.dir(id);
      let seed: string | undefined;
      let createdDir = false, definitionAttempted = false;
      try {
        await mkdir(dir, { mode: 0o700 });
        createdDir = true;
        seed = await mkdtemp(join(tmpdir(), 'ozc-seed-'));
        await this.run('qemu-img', ['convert', '-f', 'qcow2', '-O', 'qcow2', join(this.image, 'root.qcow2'), join(dir, 'root.qcow2')]);
        await chmod(join(dir, 'root.qcow2'), 0o600);
        const guestEnv = { ...this.env, OZWELL_COMPUTER_TOKEN: m.token, OZWELL_COMPUTER_HOST: '0.0.0.0', OZWELL_COMPUTER_UPDATE_URL: 'off' };
        // systemd EnvironmentFile syntax. Newlines/quotes must never inject settings.
        const envText = Object.entries(guestEnv).map(([key, value]) => `${key}="${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '').replaceAll('\r', '')}"`).join('\n') + '\n';
        await writeFile(join(seed, 'ozwell.env'), envText, { mode: 0o600 });
        await writeFile(join(seed, 'ozwell.network'), `[Match]\nMACAddress=${m.mac}\n[Network]\nAddress=${m.address}/24\nGateway=${this.subnet}.1\nDNS=${this.subnet}.1\n`, { mode: 0o600 });
        await this.run('genisoimage', ['-quiet', '-output', join(dir, 'seed.iso'), '-volid', 'OZC_CONFIG', '-joliet', '-rock', seed]);
        await chmod(join(dir, 'seed.iso'), 0o600);
        const xmlPath = join(dir, 'domain.xml');
        await writeFile(xmlPath, this.domainXml(m), { mode: 0o600 });
        // Set traversal explicitly despite the service UMask=0077. Publish it
        // only after securing the disk, credential seed and domain XML.
        await chmod(dir, 0o711);
        definitionAttempted = true;
        await this.virsh('define', xmlPath);
        await this.virsh('start', domainName(id));
        return this.computer(m);
      } catch (error) {
        // Once defined, keep the disk+domain for recovery; never erase a failed VM.
        if (createdDir && (!definitionAttempted || !await this.readMetadata(id))) await rm(dir, { recursive: true, force: true });
        throw error;
      } finally {
        if (seed) await rm(seed, { recursive: true, force: true });
        await this.releaseReservation(id);
      }
    });
  }
  /** Load this exact image, then consume it while the restored vCPUs remain paused.
   * A saved-domain start can discard an incomplete image and cold boot. */
  private async restore(m: Metadata, s: { state: string; saved: boolean }): Promise<Computer> {
    const name = domainName(m.id);
    if (s.state === 'shut off') {
      if (!s.saved) throw new Error(`saved state missing for ${m.id}; refusing cold boot`);
      const path = join(this.saveDir, `${name}.save`);
      const imageXml = await this.virsh('save-image-dumpxml', path);
      if (imageXml.match(/<name>([^<]+)<\/name>/)?.[1] !== name || imageXml.match(/<uuid>([^<]+)<\/uuid>/)?.[1] !== m.uuid) {
        throw new Error(`managed-save image identity mismatch for ${m.id}`);
      }
      if (!m.restoring) {
        m.saved = true;
        m.restoring = true;
        await this.writeMetadata(m);
      }
      await this.virsh('restore', path, '--paused');
      s = await this.state(m.id);
    }
    if (s.state === 'paused' && m.restoring) {
      // A restart after loading RAM or consuming the image can continue here.
      if (s.saved) await this.virsh('managedsave-remove', name);
      await this.virsh('resume', name);
      s = await this.state(m.id);
    }
    if (s.state !== 'running' || s.saved) throw new Error(`restore of ${m.id} did not reach running state`);
    delete m.restoring;
    delete m.saved;
    await this.writeMetadata(m);
    return this.computer(m);
  }

  async start(id: string): Promise<Computer> {
    return this.withLock(id, async () => {
      const m = await this.requireMetadata(id);
      const s = await this.state(id);
      if (m.saved || m.restoring || s.saved) return this.restore(m, s);
      if (s.state === 'running') return this.computer(m);
      if (s.state !== 'shut off') throw new Error(`cannot start ${id} from ${s.state}`);
      await this.virsh('start', domainName(id));
      const started = await this.computer(m);
      if (started.status !== 'running' || started.hibernated) throw new Error(`start of ${id} did not reach running state`);
      return started;
    });
  }
  async hibernate(id: string): Promise<Computer> {
    return this.withLock(id, async () => {
      const m = await this.requireMetadata(id);
      const s = await this.state(id);
      if (s.saved && s.state === 'shut off') return this.computer(m);
      if (s.state !== 'running' || s.saved) throw new Error(`cannot hibernate ${id} from ${s.state}`);
      // RAM may be incompressible. Leave both a 10% margin and one GiB reserve.
      await this.reserve(id, this.saveDir, Math.ceil(m.memoryMiB * 1024 ** 2 * 1.1) + GiB);
      m.saved = true;
      try { await this.writeMetadata(m); } catch (error) { await this.releaseReservation(id); throw error; }
      try { await this.virsh('managedsave', domainName(id), '--running'); }
      catch (error) {
        // An interrupted client does not abort the daemon's save job. Never clear
        // intent while that job is active or its state cannot be established.
        await this.waitForJob(id);
        await this.releaseReservation(id);
        const after = await this.state(id);
        if (after.state === 'running' && !after.saved) { delete m.saved; await this.writeMetadata(m); }
        throw error;
      }
      const after = await this.state(id);
      await this.releaseReservation(id);
      if (after.state !== 'shut off' || !after.saved) throw new Error(`managed save of ${id} did not complete; state preserved for recovery`);
      return this.computer(m);
    });
  }
  async destroy(id: string): Promise<void> {
    return this.withLock(id, async () => {
      const m = await this.readMetadata(id); if (!m) return;
      const s = await this.state(id);
      if (s.state !== 'shut off') await this.virsh('destroy', domainName(id));
      // Explicit user deletion is the only path allowed to remove managed RAM.
      await this.virsh('undefine', domainName(id), '--managed-save');
      await rm(this.dir(id), { recursive: true, force: true });
    });
  }
}
async function ensureFiles(dir: string, files: string[]) { for (const name of files) { const s = await stat(join(dir, name)); if (!s.isFile()) throw new Error(`${join(dir, name)} must be a file`); } }
export const libvirtProvider: ProviderFactory = (uri, env) => new LibvirtProvider(uri, env);
