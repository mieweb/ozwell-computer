#!/usr/bin/env python3
"""Build the standalone Connect Neb.app or package its signed release."""
import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

from disk_image import build_image

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
APP_ID = 'org.mieweb.ozwell.connect-neb'
VERSION = '0.1.5'
CLI_SHA256 = '4b075a8d27e0e7e4bea6c2199cf6c1f78aa02a651fa76b8ce229da2df3c43991'
LOCK_SHA256 = '03816272bcabbe842ee7728ddefd0031a0531761159fdda5093fcdcf66548490'
NODE = '24.24.0'
CUA = '0.38.0'
NODE_SHA256 = 'da6b2823d4f2684b95e1073151cb21f7efa3ecacf03f0f0a7b179fc7f69cc0de'
CUA_SHA256 = '121cf20cafd2cfa69dd720e8967350c6406b22e558be6889de7a1ae3343b6d4b'


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def verify(path, expected):
    with path.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != expected:
            raise ValueError(f'Unexpected digest for {path.name}')


def fetch(cache, filename, url, digest):
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / filename
    if not target.exists():
        with tempfile.NamedTemporaryFile(dir=cache, delete=False) as file:
            partial = Path(file.name)
            try:
                with urllib.request.urlopen(url) as source:
                    shutil.copyfileobj(source, file)
                file.close()
                verify(partial, digest)
                partial.replace(target)
            finally:
                partial.unlink(missing_ok=True)
    verify(target, digest)
    return target


def unpack_driver(cache, temp):
    driver_name = f'cua-driver-rs-{CUA}-darwin-universal'
    driver_archive = fetch(cache, driver_name + '.tar.gz',
                           f'https://github.com/trycua/cua/releases/download/cua-driver-rs-v{CUA}/{driver_name}.tar.gz',
                           CUA_SHA256)
    run('/usr/bin/tar', '-xzf', driver_archive, '-C', temp, f'{driver_name}/CuaDriver.app',
        f'{driver_name}/LICENSE', f'{driver_name}/THIRD_PARTY_NOTICES.md')
    folder = temp / driver_name
    run('codesign', '--verify', '--deep', '--strict', '--all-architectures', '-R',
        '=anchor apple generic and identifier "com.trycua.driver" and certificate leaf[subject.OU] = YCK386LBJ7',
        folder / 'CuaDriver.app')
    return folder


def install_runtime(resources, helpers, cli, cache, temp):
    node_pkg = fetch(cache, f'node-v{NODE}.pkg',
                     f'https://nodejs.org/dist/v{NODE}/node-v{NODE}.pkg', NODE_SHA256)
    run('pkgutil', '--check-signature', node_pkg, stdout=subprocess.DEVNULL)
    run('pkgutil', '--expand-full', node_pkg, temp / 'node-pkg')
    shutil.copy2(temp / 'node-pkg' / f'node-v{NODE}.pkg/Payload/usr/local/bin/node', helpers / 'node')
    notices = resources / 'Licenses'
    notices.mkdir()
    shutil.copyfile(temp / 'node-pkg/Resources/license.rtf', notices / 'Node.rtf')
    driver = unpack_driver(cache, temp)
    shutil.copyfile(driver / 'LICENSE', notices / 'Cua-LICENSE.txt')
    shutil.copyfile(driver / 'THIRD_PARTY_NOTICES.md', notices / 'Cua-THIRD_PARTY_NOTICES.md')
    verify(cli, CLI_SHA256)
    verify(ROOT / 'package-lock.json', LOCK_SHA256)
    with tarfile.open(cli) as tar:
        tar.extractall(temp / 'cli', filter='data')
    neb = resources / 'neb'
    shutil.move(temp / 'cli/package', neb)
    manifest = json.loads((neb / 'package.json').read_text())
    if (manifest['name'], manifest['version']) != ('ozwell', VERSION):
        raise ValueError('Unexpected bundled Neb CLI')
    root_manifest = json.loads((ROOT / 'package.json').read_text())
    if any(root_manifest[key] != manifest[key] for key in ['dependencies', 'optionalDependencies']):
        raise ValueError('Neb runtime declarations differ from the locked build input')
    modules = neb / 'node_modules'
    for cpu in ['arm64', 'x64']:
        install = temp / cpu
        install.mkdir()
        for name in ['package.json', 'package-lock.json']:
            shutil.copyfile(ROOT / name, install / name)
        run('npm', 'ci', '--os=darwin', f'--cpu={cpu}', '--omit=dev', '--ignore-scripts',
            '--no-audit', '--no-fund', cwd=install)
        tree = install / 'node_modules'
        if cpu == 'arm64':
            shutil.move(tree, modules)
        else:
            # Arch-specific optional modules have distinct scoped package names.
            for pkg in tree.glob('@*/*'):
                dest = modules / pkg.relative_to(tree)
                if not dest.exists():
                    shutil.copytree(pkg, dest)
    (modules / '.package-lock.json').unlink()
    shutil.rmtree(modules / '.bin')
    pty = modules / 'node-pty'
    for path in [*pty.glob('prebuilds/win32-*'), pty / 'deps', pty / 'third_party', pty / 'src']:
        shutil.rmtree(path)
    for package in [*modules.glob('[!@.]*'), *modules.glob('@*/*')]:
        for name in ['test', 'tests', '__tests__', 'benchmarks', 'examples']:
            directory = package / name
            if directory.is_dir():
                shutil.rmtree(directory)
    return modules


def sign(identity, path, entitlements=None):
    args = ['codesign', '--force', '--sign', identity, '--options', 'runtime',
            '--timestamp=none' if identity == '-' else '--timestamp']
    if entitlements:
        args.extend(['--entitlements', entitlements])
    run(*args, path)


def build_app(app, cli, cache, identity):
    if app.exists():
        raise ValueError('Choose a new output path for Connect Neb.app')
    with tempfile.TemporaryDirectory() as directory:
        temp = Path(directory)
        staged = temp / 'Connect Neb.app'
        contents = staged / 'Contents'
        resources, binaries, helpers = [contents / folder for folder in ['Resources', 'MacOS', 'Helpers']]
        resources.mkdir(parents=True)
        binaries.mkdir()
        helpers.mkdir()
        (contents / 'Info.plist').write_bytes(plistlib.dumps({
            'CFBundleExecutable': 'ConnectNeb', 'CFBundleIdentifier': APP_ID,
            'CFBundleName': 'Connect Neb', 'CFBundleDisplayName': 'Connect Neb',
            'CFBundlePackageType': 'APPL', 'CFBundleInfoDictionaryVersion': '6.0',
            'CFBundleShortVersionString': VERSION, 'CFBundleVersion': VERSION,
            'LSMinimumSystemVersion': '14.0', 'OzwellCLIArchiveSHA256': CLI_SHA256,
        }))
        modules = install_runtime(resources, helpers, cli, cache, temp)
        run('xcrun', 'clang', '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=14.0',
            '-Wall', '-Wextra', '-Werror', '-fobjc-arc', '-framework', 'AppKit', '-framework', 'Security',
            '-o', binaries / 'ConnectNeb', HERE / 'main.m')
        for target in sorted([*modules.rglob('*.node'), *modules.rglob('*.dylib'), *modules.rglob('spawn-helper')]):
            if target.name == 'spawn-helper':
                target.chmod(0o755)
            sign(identity, target)
        entitlements = temp / 'node-entitlements.plist'
        entitlements.write_bytes(plistlib.dumps({'com.apple.security.cs.allow-jit': True}))
        sign(identity, helpers / 'node', entitlements)
        sign(identity, staged)
        check_app(staged)
        run('ditto', staged, app)


def check_app(app):
    contents = app / 'Contents'
    info = plistlib.loads((contents / 'Info.plist').read_bytes())
    if (info.get('CFBundleIdentifier'), info.get('CFBundleVersion'), info.get('OzwellCLIArchiveSHA256')) != (
            APP_ID, VERSION, CLI_SHA256):
        raise ValueError('Expected the matching standalone Connect Neb release.')
    for relative in ['MacOS/ConnectNeb', 'Helpers/node']:
        arches = subprocess.check_output(['xcrun', 'lipo', '-archs', contents / relative], text=True)
        if set(arches.split()) != {'arm64', 'x86_64'}:
            raise ValueError(f'{relative} must support arm64 and x86_64')
    resources = contents / 'Resources'
    if {item.name for item in resources.iterdir()} != {'Licenses', 'neb'} or not (
            resources / 'neb/dist/neb/cli.js').is_file():
        raise ValueError('Expected the native launcher, installed Neb CLI and license notices')
    if {item.name for item in (contents / 'Helpers').iterdir()} != {'node'}:
        raise ValueError('Expected the standalone universal Node runtime')
    run('codesign', '--verify', '--deep', '--strict', '--all-architectures', app)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--build-app', type=Path, metavar='APP', help='create a signed or ad hoc app')
    action.add_argument('--pack-app', type=Path, metavar='APP', help='package a signed app in a compressed disk image')
    parser.add_argument('--neb', type=Path, default=ROOT / 'artifacts/standalone/neb-cli.tgz')
    parser.add_argument('--cache', type=Path, default=Path.home() / 'Library/Caches/ozwell-build')
    parser.add_argument('--identity', default='-', help='Developer ID Application identity or "-" for local tests')
    parser.add_argument('--output', type=Path, default=ROOT / 'artifacts/standalone')
    args = parser.parse_args()
    if args.build_app:
        build_app(args.build_app, args.neb, args.cache, args.identity)
    else:
        check_app(args.pack_app)
        with tempfile.TemporaryDirectory() as directory:
            helper = unpack_driver(args.cache, Path(directory)) / 'CuaDriver.app'
            run('xcrun', 'stapler', 'validate', helper)
            build_image(args.pack_app, helper, args.output)


if __name__ == '__main__':
    main()
