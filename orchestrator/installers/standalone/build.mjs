// npm run pack:standalone -- windows|linux x64|arm64 [--cli path] [--output dir]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, chmod, copyFile, glob, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const here = import.meta.dirname;
const root = resolve(here, '../../..');
const nodeVersion = '24.24.0';
// Published in https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
const nodeArchives = {
  'win-x64': '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
  'win-arm64': 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f',
  'linux-x64': 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17',
  'linux-arm64': '1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31',
};

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function fetchNode(target, arch, work) {
  const key = (target === 'windows' ? 'win-' : 'linux-') + arch;
  const prefix = `node-v${nodeVersion}-${key}`;
  const filename = prefix + (target === 'windows' ? '.zip' : '.tar.xz');
  const archive = join(work, filename);
  const response = await fetch(`https://nodejs.org/dist/v${nodeVersion}/${filename}`, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw Error(`Downloading ${filename} failed (HTTP ${response.status})`);
  await writeFile(archive, response.body);
  if (await sha256(archive) !== nodeArchives[key]) throw Error('Official Node.js archive checksum mismatch');
  return { archive, prefix };
}

function unpackCli(archive, dest) {
  // The input is an npm pack archive. Only extract regular files/directories beneath package/.
  const list = flag => execFileSync('tar', [flag, archive], { encoding: 'utf8' }).trimEnd().split(/\r?\n/);
  const names = list('-tzf');
  const entries = list('-tvzf');
  if (names.length !== entries.length || entries.some(line => !/^[-d]/.test(line)) ||
      names.some(name => !name.startsWith('package/') || name.split('/').includes('..') || /[:\\]/.test(name))) {
    throw Error('Unexpected entry in the Neb CLI archive');
  }
  execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', dest]);
}

async function stageNeb(target, arch, stage, cli, npm) {
  const neb = join(stage, 'neb');
  await mkdir(neb);
  unpackCli(cli, neb);
  const manifestPath = join(neb, 'package.json');
  const manifest = await readFile(manifestPath);
  const cliPackage = JSON.parse(manifest);
  const rootPackage = JSON.parse(await readFile(join(root, 'package.json')));
  for (const field of ['dependencies', 'optionalDependencies']) {
    if (!isDeepStrictEqual(cliPackage[field], rootPackage[field])) throw Error('CLI dependencies differ from the project manifest');
  }

  for (const name of ['package.json', 'package-lock.json']) await copyFile(join(root, name), join(neb, name));
  const runNpm = args => execFileSync(process.execPath, [npm, ...args], { cwd: neb, stdio: 'inherit' });
  const win = target === 'windows';
  runNpm(['ci', '--ignore-scripts', '--no-bin-links', '--omit=dev', '--include=optional', '--no-audit', '--no-fund',
    '--prefer-offline', '--libc=glibc', '--os=' + (win ? 'win32' : 'linux'), '--cpu=' + arch]);
  const modules = join(neb, 'node_modules');
  const pty = join(modules, 'node-pty');
  if (win) {
    for (const name of ['pty.node', 'conpty.node', 'conpty/conpty.dll']) {
      if (!(await stat(join(pty, 'prebuilds', 'win32-' + arch, name))).isFile()) throw Error('Missing Windows PTY component: ' + name);
    }
    for (const pkg of [`@img/sharp-win32-${arch}`, `@trycua/cua-driver-win32-${arch}-msvc`]) {
      if ((await glob('**/*.node', { cwd: join(modules, pkg) }).next()).done) throw Error('Missing Windows binding: ' + pkg);
    }
  } else {
    runNpm(['rebuild', 'node-pty', '--foreground-scripts']);
    execFileSync(join(stage, 'node'), ['--input-type=module', '-e', "import 'node-pty';import 'sharp'"], { cwd: neb });
    // Keep the runtime bindings only, discarding node-gyp's objects and build files.
    const bindings = await mkdtemp(join(dirname(stage), 'pty-'));
    for (const file of await Array.fromAsync(glob('*.node', { cwd: join(pty, 'build/Release') }))) {
      await rename(join(pty, 'build/Release', file), join(bindings, file));
    }
    await stat(join(bindings, 'pty.node'));
    await rm(join(pty, 'build'), { recursive: true });
    await mkdir(join(pty, 'build'));
    await rename(bindings, join(pty, 'build/Release'));
  }
  for (const name of await readdir(join(pty, 'prebuilds'))) {
    if (!win || name !== 'win32-' + arch) await rm(join(pty, 'prebuilds', name), { recursive: true });
  }
  for (const pattern of ['**/*.pdb', 'third_party/conpty/*/*/']) {
    for (const path of await Array.fromAsync(glob(pattern, { cwd: pty }))) await rm(join(pty, path), { recursive: true });
  }
  await copyFile(join(here, 'connect.mjs'), join(neb, 'connect.mjs'));
  await writeFile(manifestPath, manifest);
  await rm(join(neb, 'package-lock.json'));
  await rm(join(modules, '.package-lock.json'), { force: true });
}

async function build(target, arch, cli, outDir, npm) {
  await mkdir(outDir, { recursive: true });
  const work = await mkdtemp(join(outDir, '.neb-build-'));
  const stage = join(work, 'stage');
  const filename = `neb-${target}-${arch}.${target === 'windows' ? 'exe' : 'sh'}`;
  const result = join(work, filename);
  try {
    await mkdir(stage);
    const { archive, prefix } = await fetchNode(target, arch, work);
    if (target === 'linux') {
      execFileSync('tar', ['-xJf', archive, '-C', work, prefix + '/bin/node', prefix + '/LICENSE']);
      await rename(join(work, prefix, 'bin/node'), join(stage, 'node'));
      await rename(join(work, prefix, 'LICENSE'), join(stage, 'NODE-LICENSE.txt'));
    }
    await stageNeb(target, arch, stage, cli, npm);
    if (target === 'windows') {
      execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', result, join(here, 'windows.go')], {
        env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: arch === 'x64' ? 'amd64' : arch }, stdio: 'inherit',
      });
      execFileSync('go', ['run', join(here, 'pack-windows.go'), archive, prefix, stage, result], { stdio: 'inherit' });
    } else {
      const bundle = join(work, 'runtime.tar.gz');
      execFileSync('tar', ['-czf', bundle, '-C', stage, '.']);
      const template = await readFile(join(here, 'linux.sh'), 'utf8');
      const header = template.replaceAll('@ARCH@', arch).replace('@UNAME@', arch === 'arm64' ? 'aarch64' : 'x86_64')
        .replace('@SIZE@', String((await stat(bundle)).size)).replace('@SHA256@', await sha256(bundle))
        .replace('@ARCHIVE_LINE@', String(template.split('\n').length));
      await writeFile(result, header);
      await appendFile(result, createReadStream(bundle));
      await chmod(result, 0o755);
    }
    await rename(result, join(outDir, filename));
    console.log(`${await sha256(join(outDir, filename))}  ${filename}`);
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  cli: { type: 'string', default: 'orchestrator/downloads/neb.tgz' },
  output: { type: 'string', default: 'artifacts/standalone' },
} });
const [target, arch] = positionals;
if (!process.env.npm_execpath || positionals.length !== 2 || !['windows', 'linux'].includes(target) || !['x64', 'arm64'].includes(arch))
  throw Error('Usage: npm run pack:standalone -- windows|linux x64|arm64 [--cli path] [--output dir]');
if (target === 'linux' && (process.platform !== 'linux' || arch !== process.arch))
  throw Error('Build Linux on a matching glibc Linux host or container.');
await build(target, arch, resolve(values.cli), resolve(values.output), process.env.npm_execpath);
