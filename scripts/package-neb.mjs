import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeNebNotices } from './neb-notices.mjs';

// npm run pack:neb [-- <version>] builds dist first and atomically replaces the download.
const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
if (!npm || process.argv.length > 3) throw new Error('Usage: npm run pack:neb [-- <version>]');
const source = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const manifest = {
  name: 'ozwell',
  version: process.argv[2] ?? source.version,
  description: 'Run Nebuchadnezzar on your device and choose which desktop, shell, and files to share with Ozwell Orchestrator',
  license: source.license,
  type: source.type,
  bin: { ozwell: source.bin.neb, neb: source.bin.neb },
  files: ['dist', 'docs'],
  engines: source.engines,
  dependencies: source.dependencies,
  optionalDependencies: source.optionalDependencies,
  repository: { type: 'git', url: 'git+https://github.com/mieweb/ozwell-computer.git' },
};
const output = resolve(process.env.OZWELL_NEB_OUTPUT || join(root, 'orchestrator', 'downloads', 'neb.tgz'));
const downloads = dirname(output);
await mkdir(downloads, { recursive: true });
const stage = await mkdtemp(join(downloads, '.pack-'));
try {
  await cp(join(root, 'dist'), join(stage, 'dist'), { recursive: true });
  await mkdir(join(stage, 'docs'));
  for (const guide of ['neb.md', 'orchestrator.md']) {
    await copyFile(join(root, 'docs', guide), join(stage, 'docs', guide));
  }
  await writeNebNotices(root, stage);
  await writeFile(join(stage, 'README.md'), [
    '# Ozwell',
    '',
    'Choose **Add device** on your Orchestrator and download the launcher for your computer or copy its pairing command.',
    'With Node.js 24 or newer, run `npx ozwell neb <pairing-url>` and choose which desktop, shell, and files to share.',
    'Run `npx ozwell neb configure` to change those settings or `npx ozwell neb --help` for all options.',
    '',
    'To reconnect, open the same launcher or run `npx ozwell neb --orchestrator <origin>`.',
    'The package includes the platform and enrollment guides in `docs/`.',
    'Bundled third-party components carry the licenses listed in `docs/third-party-notices.txt`.',
    '',
  ].join('\n'));
  await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  const packed = execFileSync(process.execPath, [npm, 'pack', '--ignore-scripts', '--json'], {
    cwd: stage, encoding: 'utf8',
  });
  const [{ filename }] = JSON.parse(packed);
  await rename(join(stage, filename), output);
  console.log(output);
} finally {
  await rm(stage, { recursive: true, force: true });
}
