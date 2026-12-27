import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseEnv } from 'node:util';

const service = 'ozwell-computer-orchestrator.service';
const envFile = '/etc/default/ozwell-computer-orchestrator';
const prefix = '/opt/ozwell-orchestrator';
const launcher = 'node_modules/@mieweb/ozwell-orchestrator/bin/ozwell-orchestrator';
const marker = '# Created by ozwell-orchestrator setup';
const releaseTarget = /^releases\/[a-f0-9]{64}$/;
const usage = 'Usage: sudo ozwell-orchestrator setup --public-url https://orchestrator.example.com';

function publicOrigin(args: string[]): string {
  if (args.length !== 2 || args[0] !== '--public-url') throw new Error(usage);
  let url: URL;
  try { url = new URL(args[1]!); } catch { throw new Error(usage); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash || /[\s?#]/.test(args[1]!)) throw new Error('The public URL must be an HTTPS origin without credentials, query, fragment, or path.');
  return url.origin;
}

function unit(node: string): string {
  // Only accept executable paths that can be written literally as a systemd ExecStart.
  if (!/^\/[a-zA-Z0-9_./+-]+$/.test(node)) throw new Error('Use a system-wide Node executable with a simple absolute path.');
  return `${marker}
[Unit]
Description=Ozwell Orchestrator
Wants=network-online.target
After=network-online.target

[Service]
Type=notify
NotifyAccess=all
TimeoutStartSec=30s
ExecStart=${node} ${prefix}/current/${launcher}
WorkingDirectory=${prefix}
EnvironmentFile=${envFile}
Environment=NODE_ENV=production
Environment=HOME=/var/lib/ozwell-orchestrator
DynamicUser=yes
StateDirectory=ozwell-orchestrator
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

function ensureDirectory(path: string, mode: number) {
  const made = mkdirSync(path, { recursive: true, mode });
  if (made) chmodSync(path, mode);
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.geteuid!() || (info.mode & 0o022))
    throw new Error(`Expected an administrator-owned directory at ${path}`);
}

function existingFile(path: string): string | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.uid !== process.geteuid!() || info.nlink !== 1)
    throw new Error(`Expected an administrator-owned regular file at ${path}`);
  return readFileSync(path, 'utf8');
}

// Publish only a complete file, without replacing an operator's existing settings.
function publishFile(path: string, content: string, mode: number, replace = false) {
  const temp = mkdtempSync(join(dirname(path), '.ozwell-setup-'));
  try {
    const file = join(temp, 'new');
    writeFileSync(file, content, { mode });
    chmodSync(file, mode);
    if (replace) renameSync(file, path);
    else linkSync(file, path);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

type Run = (program: string, args: string[], cwd?: string) => string;

// Stage the package that invoked setup, including unpublished builds with the same version.
// A complete release becomes visible to the service in one rename. The npx cache is disposable.
function stageRelease(base: string, source: string, run: Run): string {
  const releases = join(base, 'releases');
  ensureDirectory(releases, 0o755);
  const work = mkdtempSync(join(base, '.install-'));
  try {
    const pack = run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', work], source);
    const name = JSON.parse(pack)[0]?.filename;
    if (typeof name !== 'string' || basename(name) !== name || !name.endsWith('.tgz')) throw new Error('npm pack did not return a package archive.');
    const archive = join(work, name);
    const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const release = join(releases, digest);
    if (!lstatSync(release, { throwIfNoEntry: false })) {
      const staging = join(work, 'package');
      ensureDirectory(staging, 0o755);
      run('npm', ['install', '--prefix', staging, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', '--no-package-lock', archive], work);
      if (!lstatSync(join(staging, launcher)).isFile()) throw new Error('The installed package is missing its Orchestrator launcher.');
      renameSync(staging, release);
    }
    return `releases/${digest}`;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

interface Activation {
  release: string;
  unit: string;
  unitSha256: string;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function lastActivation(receipt: string): Activation | undefined {
  const saved = existingFile(receipt);
  if (saved === undefined) return;
  if (lstatSync(receipt).mode & 0o022) throw new Error(`The activation receipt must be writable only by its owner: ${receipt}`);
  let activation: Partial<Activation>;
  try { activation = JSON.parse(saved); } catch { throw new Error(`Invalid activation receipt at ${receipt}`); }
  if (!activation || !releaseTarget.test(activation.release ?? '') || typeof activation.unit !== 'string' ||
      !activation.unit.startsWith(marker + '\n') || sha256(activation.unit) !== activation.unitSha256)
    throw new Error(`Invalid activation receipt at ${receipt}`);
  return activation as Activation;
}

export function installService(origin: string, source: string, node: string, root: string, run: Run) {
  // Called under an exclusive lock. Validate existing files before installing or changing a release.
  const base = join(root, prefix);
  const config = join(root, envFile);
  const serviceFile = join(root, 'etc/systemd/system', service);
  const contents = unit(node);
  const unitSha256 = sha256(contents);
  const receipt = join(base, '.active-release');
  const active = lastActivation(receipt);
  const previousUnit = existingFile(serviceFile);
  if (previousUnit !== undefined && previousUnit !== contents && sha256(previousUnit) !== active?.unitSha256)
    throw new Error(`A different service already exists at ${serviceFile}. Its configuration is managed separately.`);
  if (previousUnit === undefined) {
    const units = run('systemctl', ['list-unit-files', '--no-legend', '--no-pager', '--type=service']);
    if (units.split('\n').some(line => line.trimStart().split(/\s+/, 1)[0] === service))
      throw new Error(`An existing systemd unit already provides ${service}.`);
  }
  const settings = existingFile(config);
  if (settings !== undefined) {
    const values = parseEnv(settings);
    if (!settings.startsWith(marker + '\n') || !values.ORCHESTRATOR_TOKEN || values.ORCHESTRATOR_PUBLIC_URL !== origin)
      throw new Error(`Existing settings at ${config} belong to a different installation or public origin.`);
    chmodSync(config, 0o600);
  }
  const current = join(base, 'current');
  const previous = lstatSync(current, { throwIfNoEntry: false });
  const target = previous?.isSymbolicLink() ? readlinkSync(current) : undefined;
  if (previous && !releaseTarget.test(target ?? '')) throw new Error(`Unrecognized installation at ${current}.`);
  const next = stageRelease(base, source, run);
  if (settings === undefined) {
    ensureDirectory(dirname(config), 0o755);
    publishFile(config, `${marker}
ORCHESTRATOR_DEVICE_MODE=true
ORCHESTRATOR_HOST=0.0.0.0
ORCHESTRATOR_PORT=8080
ORCHESTRATOR_PUBLIC_URL=${origin}
ORCHESTRATOR_DATA_DIR=/var/lib/ozwell-orchestrator
ORCHESTRATOR_TOKEN=${randomBytes(32).toString('base64url')}
`, 0o600);
  }
  if (previousUnit !== contents) publishFile(serviceFile, contents, 0o644, previousUnit !== undefined);
  if (target !== next) switchRelease(base, next);
  run('systemctl', ['daemon-reload']);
  run('systemctl', ['enable', service]);
  // Type=notify waits for this unit's Node process to bind and finish startup. Only
  // acknowledge the release afterward, so interrupted upgrades really restart on retry.
  try {
    const alreadyApplied = target === next && previousUnit === contents && active?.release === next && active.unitSha256 === unitSha256;
    run('systemctl', [alreadyApplied ? 'start' : 'restart', service]);
  } catch (error) {
    if (active && (active.release !== next || active.unitSha256 !== unitSha256)) {
      switchRelease(base, active.release);
      if (active.unit !== contents) publishFile(serviceFile, active.unit, 0o644, true);
      run('systemctl', ['daemon-reload']);
      run('systemctl', ['restart', service]);
    }
    throw error;
  }
  if (active?.release !== next || active.unitSha256 !== unitSha256) {
    // Keep the previous unit bytes with their digest so even a resumed upgrade can
    // restore a working service whose template came from an older package.
    const activation: Activation = { release: next, unit: contents, unitSha256 };
    publishFile(receipt, JSON.stringify(activation) + '\n', 0o600, active !== undefined);
  }
}

function switchRelease(base: string, target: string) {
  const temp = mkdtempSync(join(base, '.activate-'));
  try {
    symlinkSync(target, join(temp, 'current'));
    renameSync(join(temp, 'current'), join(base, 'current'));
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function serviceNode(): string {
  // A transient npx process may be using nvm under a home directory hidden from the unit.
  for (const candidate of ['/usr/bin/node', '/usr/local/bin/node', process.execPath]) {
    if (!lstatSync(candidate, { throwIfNoEntry: false })) continue;
    const path = realpathSync(candidate);
    if (!path.startsWith('/usr/') && !path.startsWith('/opt/')) continue;
    try {
      const version = execFileSync(path, ['--version'], { encoding: 'utf8' });
      if (Number(/^v(\d+)/.exec(version)?.[1]) >= 24) return path;
    } catch { /* Try the next system Node. */ }
  }
  throw new Error('Install Node.js 24 or newer system-wide under /usr or /opt before running setup.');
}

export function runSetup(args: string[]): void {
  if (args.length === 1 && ['-h', '--help'].includes(args[0]!)) { console.log(usage); return; }
  const origin = publicOrigin(args);
  if (process.platform !== 'linux' || process.geteuid?.() !== 0)
    throw new Error('Run setup as root on the Linux systemd server (for example, with sudo).');
  const run: Run = (program, argv, cwd) => execFileSync(program, argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  run('systemctl', ['show', '--property=Version', '--value']);
  const node = serviceNode();
  const source = dirname(dirname(realpathSync(process.argv[1]!)));
  ensureDirectory(prefix, 0o755);
  const fd = openSync(join(prefix, '.setup.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  const oldMask = process.umask(0o022);
  try {
    // util-linux flock takes the lock on our open file description; closeSync releases it even after an interrupted install.
    execFileSync('flock', ['--exclusive', '3'], { stdio: ['ignore', 'inherit', 'inherit', fd] });
    // Keep templates outside the service and npm cache. A failed download leaves the current release active.
    run(node, [join(source, 'bin/ozwell-orchestrator'), 'installers']);
    installService(origin, source, node, '/', run);
  } finally { process.umask(oldMask); closeSync(fd); }
  console.log(`Installed and started ${service} for ${origin}. Configuration: ${envFile}`);
}
