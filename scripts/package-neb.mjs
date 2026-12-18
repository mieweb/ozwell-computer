import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
const downloads = join(root, 'orchestrator', 'downloads');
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
    'Run `npx ozwell neb --orchestrator <url>` on your Mac, Windows PC, or Linux computer with Node.js 24 or newer.',
    'On first interactive launch, Nebuchadnezzar asks which desktop, shell, and files to share.',
    'Run `npx ozwell neb configure` to change those settings or `npx ozwell neb --help` for all options.',
    '',
    'On your signed-in Orchestrator dashboard, choose Add a device for its URL and a one-time key.',
    'On first pairing, paste the key at the hidden terminal prompt. On later starts, use the same command.',
    'The package includes the platform and enrollment guides in `docs/`.',
    'Bundled third-party components carry the licenses listed in `docs/third-party-notices.txt`.',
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
