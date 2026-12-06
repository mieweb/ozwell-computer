import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// npm run pack:neb [-- <version>] builds dist first and atomically replaces the download.
const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
if (!npm || process.argv.length > 3) throw new Error('Usage: npm run pack:neb [-- <version>]');
const source = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
const dbusDir = join(root, 'node_modules', 'dbus-next');
const dbus = JSON.parse(await readFile(join(dbusDir, 'package.json'), 'utf8'));
// npx installs Neb as a dependency and ignores its project-level npm overrides.
// Bundle only the D-Bus JS package, and resolve its dependencies on the device.
dbus.dependencies.xml2js = lock.packages['node_modules/xml2js'].version;
const manifest = {
  name: '@mieweb/neb',
  version: process.argv[2] ?? source.version,
  description: 'Nebuchadnezzar actual-device daemon for Ozwell Orchestrator',
  license: source.license,
  type: source.type,
  bin: { neb: source.bin.neb },
  files: ['dist', 'docs'],
  engines: source.engines,
  dependencies: { ...dbus.dependencies, ...source.dependencies, 'dbus-next': dbus.version },
  optionalDependencies: { ...dbus.optionalDependencies, ...source.optionalDependencies },
  bundleDependencies: ['dbus-next'],
  repository: { type: 'git', url: 'git+https://github.com/mieweb/ozwell-computer.git' },
};
const downloads = join(root, 'orchestrator', 'downloads');
await mkdir(downloads, { recursive: true });
const stage = await mkdtemp(join(downloads, '.pack-'));
try {
  await cp(join(root, 'dist'), join(stage, 'dist'), { recursive: true });
  const bundledDbus = join(stage, 'node_modules', 'dbus-next');
  await mkdir(bundledDbus, { recursive: true });
  for (const file of ['index.js', 'LICENSE', 'README.md']) {
    await copyFile(join(dbusDir, file), join(bundledDbus, file));
  }
  await cp(join(dbusDir, 'lib'), join(bundledDbus, 'lib'), { recursive: true });
  await writeFile(join(bundledDbus, 'package.json'), JSON.stringify(dbus, null, 2) + '\n');
  await mkdir(join(stage, 'docs'));
  for (const guide of ['neb.md', 'orchestrator.md']) {
    await copyFile(join(root, 'docs', guide), join(stage, 'docs', guide));
  }
  await writeFile(join(stage, 'README.md'), [
    '# Nebuchadnezzar',
    '',
    'Use Node.js 24 or newer. From the directory containing the downloaded package,',
    'run `npx ./neb.tgz configure` to choose which assets to share.',
    '',
    '[Platform setup and permissions](docs/neb.md) · [Device enrollment](docs/orchestrator.md#enroll-and-connect-a-device)',
    '',
  ].join('\n'));
  await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  const packed = execFileSync(process.execPath, [npm, 'pack', '--ignore-scripts', '--json'], {
    cwd: stage, encoding: 'utf8',
  });
  const [{ filename }] = JSON.parse(packed);
  const output = join(downloads, 'neb.tgz');
  await rename(join(stage, filename), output);
  console.log(output);
} finally {
  await rm(stage, { recursive: true, force: true });
}
