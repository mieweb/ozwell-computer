#!/usr/bin/env python3
"""Build one unpersonalized Windows or glibc Linux download. Linux builds run natively."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import struct
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
VERSION = '24.24.0'
# Official https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
NODE_HASHES = {
    ('linux', 'arm64'): '1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31',
    ('linux', 'x64'): 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17',
    ('windows', 'arm64'): 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f',
    ('windows', 'x64'): '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
}


def sha256(path):
    with path.open('rb') as source:
        digest = hashlib.sha256()
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
        return digest.digest()


def copy_stream(source, output):
    with source, output.open('wb') as target:
        shutil.copyfileobj(source, target)


def stage_engine(stage, target, arch, work):
    windows = target == 'windows'
    prefix = f'node-v{VERSION}-{"win" if windows else "linux"}-{arch}'
    filename = prefix + ('.zip' if windows else '.tar.xz')
    blob = work / filename
    copy_stream(urllib.request.urlopen(f'https://nodejs.org/dist/v{VERSION}/{filename}', timeout=120), blob)
    if sha256(blob).hex() != NODE_HASHES[target, arch]:
        raise ValueError('Official Node.js archive checksum mismatch')
    output = stage / ('node.exe' if windows else 'node')
    license_path = stage / 'NODE-LICENSE.txt'
    if windows:
        with zipfile.ZipFile(blob) as pack:
            copy_stream(pack.open(f'{prefix}/node.exe'), output)
            copy_stream(pack.open(f'{prefix}/LICENSE'), license_path)
    else:
        with tarfile.open(blob, 'r|xz') as pack:
            for entry in pack:
                if entry.name in (f'{prefix}/bin/node', f'{prefix}/LICENSE'):
                    copy_stream(pack.extractfile(entry), output if entry.name.endswith('/node') else license_path)
    if not output.is_file() or not license_path.is_file():
        raise ValueError('Node.js archive lacks its executable or license')
    output.chmod(0o755)


def stage_neb(stage, source, target, arch):
    neb = stage / 'neb'
    neb.mkdir()
    # Pack is produced by npm pack. Keep the manifest in sync with the checked-in lock.
    with tarfile.open(source) as pack:
        for entry in pack:
            path = Path(entry.name)
            if path.parts[:1] != ('package',) or '..' in path.parts or not (entry.isdir() or entry.isreg()):
                raise ValueError('Unexpected entry in Neb CLI package')
            output = neb.joinpath(*path.parts[1:])
            if entry.isreg():
                output.parent.mkdir(parents=True, exist_ok=True)
                copy_stream(pack.extractfile(entry), output)
    manifest = (neb / 'package.json').read_bytes()
    package = json.loads(manifest)
    root_package = json.loads((ROOT / 'package.json').read_bytes())
    for key in ('dependencies', 'optionalDependencies'):
        if package[key] != root_package[key]:
            raise ValueError('CLI dependencies differ from the checked-in manifest and lock')
    shutil.copyfile(ROOT / 'package.json', neb / 'package.json')
    shutil.copyfile(ROOT / 'package-lock.json', neb / 'package-lock.json')
    npm = shutil.which('npm.cmd' if os.name == 'nt' else 'npm')
    if not npm:
        raise ValueError('The build host needs npm to stage locked dependencies')
    windows = target == 'windows'
    subprocess.run([npm, 'ci', '--ignore-scripts', '--no-bin-links', '--omit=dev', '--include=optional',
                    '--no-audit', '--no-fund', '--prefer-offline', '--libc=glibc', '--os=' + ('win32' if windows else 'linux'),
                    '--cpu=' + arch], cwd=neb, check=True)
    modules = neb / 'node_modules'
    pty = modules / 'node-pty'
    if not windows:
        # node-pty currently publishes Windows + Mac binaries only. Compile the
        # Linux binding on the matching glibc build runner, then require it.
        subprocess.run([npm, 'rebuild', 'node-pty', '--foreground-scripts'], cwd=neb, check=True)
        subprocess.run([str(stage / 'node'), '--input-type=module', '-e', "import 'node-pty';import 'sharp'"],
                       cwd=neb, check=True)
    else:
        prebuilt = pty / 'prebuilds' / f'win32-{arch}'
        for name in ('pty.node', 'conpty.node', 'conpty/conpty.dll'):
            if not (prebuilt / name).is_file():
                raise ValueError(f'Missing {arch} Windows PTY binary: {name}')
        for package_name in (f'@img/sharp-win32-{arch}', f'@trycua/cua-driver-win32-{arch}-msvc'):
            if not list((modules / package_name).rglob('*.node')):
                raise ValueError(f'Missing Windows native bindings: {package_name}')
    # Keep runtime JS, native dependencies and terms. Drop other platforms' PTY
    # prebuilds, unused C++ build trees and Windows debug symbols.
    for child in (pty / 'prebuilds').iterdir():
        if not windows or child.name != f'win32-{arch}':
            shutil.rmtree(child)
    if (pty / 'build').is_dir():
        release = pty / 'build' / 'Release'
        binaries = {f.name: f.read_bytes() for f in release.glob('*.node')}
        if not windows and 'pty.node' not in binaries:
            raise ValueError('node-pty did not build pty.node')
        shutil.rmtree(pty / 'build')
        release.mkdir(parents=True)
        for name, data in binaries.items():
            (release / name).write_bytes(data)
    for path in list(pty.rglob('*.pdb')):
        path.unlink()
    for child in (pty / 'third_party' / 'conpty').glob('*/*'):
        if child.is_dir():
            shutil.rmtree(child)
    shutil.copyfile(HERE / 'connect.mjs', neb / 'connect.mjs')
    (neb / 'package.json').write_bytes(manifest)
    (neb / 'package-lock.json').unlink()
    (modules / '.package-lock.json').unlink(missing_ok=True)


def stage_windows(stage, work, arch, result):
    archive = work / 'runtime.zip'
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as pack:
        for path in sorted(stage.rglob('*')):
            if path.is_file():
                pack.write(path, path.relative_to(stage))
    env = {**os.environ, 'CGO_ENABLED': '0', 'GOOS': 'windows', 'GOARCH': 'amd64' if arch == 'x64' else 'arm64'}
    subprocess.run(['go', 'build', '-trimpath', '-ldflags=-s -w', '-o', str(result), str(HERE / 'windows.go')], check=True, env=env)
    with archive.open('rb') as source, result.open('ab') as out:
        shutil.copyfileobj(source, out)
        out.write(struct.pack('<8sQ32s', b'OZNEBW01', archive.stat().st_size, sha256(archive)))


def stage_linux(stage, work, arch, result):
    archive = work / 'runtime.tar.gz'
    with archive.open('wb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', compresslevel=6, mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode='w|') as pack:
            pack.add(stage, arcname='.')
    header = (HERE / 'linux.sh').read_text().replace('@ARCH@', arch).replace('@UNAME@', 'x86_64' if arch == 'x64' else 'aarch64')
    header = header.replace('@SIZE@', str(archive.stat().st_size)).replace('@SHA256@', sha256(archive).hex())
    header = header.replace('@ARCHIVE_LINE@', str(header.count('\n') + 1))
    with result.open('wb') as out, archive.open('rb') as source:
        out.write(header.encode())
        shutil.copyfileobj(source, out)
    result.chmod(0o755)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', choices=['windows', 'linux'])
    parser.add_argument('arch', choices=['x64', 'arm64'])
    parser.add_argument('--cli', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True, help='Standalone release asset directory')
    args = parser.parse_args()
    if args.target == 'linux' and (platform.system() != 'Linux' or platform.machine() != {'x64': 'x86_64', 'arm64': 'aarch64'}[args.arch]):
        parser.error('Build Linux on its target architecture (a matching Docker platform also works).')
    args.output.mkdir(parents=True, exist_ok=True)
    name = f'neb-{args.target}-{args.arch}.' + ('exe' if args.target == 'windows' else 'sh')
    with tempfile.TemporaryDirectory(prefix='.neb-build-', dir=args.output) as directory:
        work = Path(directory).resolve()
        stage = work / 'stage'
        stage.mkdir()
        stage_engine(stage, args.target, args.arch, work)
        stage_neb(stage, args.cli, args.target, args.arch)
        result = work / name
        (stage_windows if args.target == 'windows' else stage_linux)(stage, work, args.arch, result)
        result.replace(args.output / name)
    print(f'{sha256(args.output / name).hex()}  {name}', flush=True)


if __name__ == '__main__':
    main()
