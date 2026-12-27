import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { findPackageJSON } from 'node:module';

// A package pins both the release tag and every byte served to a new device.
interface Release { tag: string; files: { name: string; bytes: number; sha256: string }[] }
const manifest = join(dirname(findPackageJSON(import.meta.url)!), 'installers', 'standalone-release.json');
export async function installerRelease(): Promise<Release> {
  const release: Release = JSON.parse(await readFile(manifest, 'utf8'));
  if (!/^neb-standalone-v\d+\.\d+\.\d+$/.test(release.tag) || !release.files.length ||
      new Set(release.files.map(f => f.name)).size !== release.files.length ||
      !release.files.every(f => /^neb-(macos\.dmg|macos-layout\.json|windows-(x64|arm64)\.exe|linux-(x64|arm64)\.sh)$/.test(f.name) &&
        Number.isSafeInteger(f.bytes) && f.bytes > 0 && /^[\da-f]{64}$/.test(f.sha256)))
    throw new Error('Invalid standalone installer release manifest.');
  return release;
}

export function defaultInstallerDirectory(release: Release) {
  return join('/opt/ozwell-orchestrator/installers', release.tag);
}

/** Download into a fresh sibling directory, then publish the complete immutable set together. */
export async function installDownloads(parent = '/opt/ozwell-orchestrator/installers', release?: Release) {
  const { tag, files } = release ?? await installerRelease();
  await mkdir(parent, { recursive: true, mode: 0o755 });
  const destination = join(parent, tag);
  async function verifyExisting() {
    for (const file of files) {
      const path = join(destination, file.name);
      if ((await stat(path)).size !== file.bytes) throw new Error('Wrong installer size: ' + path);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      if (hash.digest('hex') !== file.sha256) throw new Error('Wrong installer digest: ' + path);
    }
    return destination;
  }
  if (await stat(destination).then(() => true, (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return false;
    throw err;
  })) return verifyExisting();
  const stage = await mkdtemp(join(parent, '.neb-downloads-'));
  try {
    for (const file of files) {
      const url = `https://github.com/mieweb/ozwell-computer/releases/download/${tag}/${file.name}`;
      console.error(`Downloading ${file.name} (${Math.ceil(file.bytes / 1048576)} MiB)…`);
      const response = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) });
      if (!response.ok || !response.body) throw new Error(`Could not download ${file.name} (HTTP ${response.status}).`);
      const hash = createHash('sha256');
      let bytes = 0;
      const path = join(stage, file.name);
      const output = await open(path, 'wx', 0o644);
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > file.bytes) throw new Error('Installer exceeds the expected size: ' + file.name);
          hash.update(value);
          await output.writeFile(value);
        }
      } finally {
        await output.close();
        await reader.cancel().catch(() => {});
      }
      if (bytes !== file.bytes || hash.digest('hex') !== file.sha256) throw new Error('Incomplete or incorrect download: ' + file.name);
      await chmod(path, 0o644);
    }
    await chmod(stage, 0o755);
    try { await rename(stage, destination); }
    catch (err) {
      if (!['ENOTEMPTY', 'EEXIST'].includes((err as NodeJS.ErrnoException).code!)) throw err;
      return await verifyExisting();
    }
    return destination;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
