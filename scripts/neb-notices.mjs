import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Vite's maps identify the installed packages whose JavaScript is shipped in the
// viewer. CSS and the Vite/Rolldown runtime helpers do not have mapped JS sources.
export async function writeNebNotices(root, stage) {
  const assets = join(root, 'dist', 'web', 'static', 'assets');
  const packageDirs = new Set(['tailwindcss', 'vite', 'rolldown'].map(name => join(root, 'node_modules', name)));
  const bundles = (await readdir(assets)).filter(file => file.endsWith('.js'));
  if (!bundles.length) throw new Error('Build the browser viewer before generating its notices.');

  for (const bundle of bundles) {
    const map = JSON.parse(await readFile(join(assets, bundle + '.map'), 'utf8'));
    for (const source of map.sources) {
      // Use the last node_modules segment so nested versions keep their own notices.
      const installed = /^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(source);
      if (installed) packageDirs.add(resolve(assets, installed[1]));
    }
  }

  const notices = [
    'Third-party software in the Ozwell browser viewer',
    'Each component is distributed under its own terms, reproduced below.',
  ];
  for (const dir of [...packageDirs].sort()) {
    const { name, version } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    notices.push('', name + '@' + version);
    if (name === '@mieweb/ui') {
      notices.push('UI components and styles by Medical Informatics Engineering, LLC.',
        'Source: https://github.com/mieweb/ui/tree/v' + version,
        'Published sources: https://registry.npmjs.org/@mieweb/ui/-/ui-' + version + '.tgz');
    }
    const files = (await readdir(dir)).filter(file => /^(licen[sc]e|copying|notice)([.-].*)?$/i.test(file)).sort();
    if (!files.length) throw new Error('Missing license file for ' + name + '@' + version);
    for (const file of files) notices.push('', await readFile(join(dir, file), 'utf8'));
  }
  await writeFile(join(stage, 'docs', 'third-party-notices.txt'), notices.join('\n') + '\n');
}
