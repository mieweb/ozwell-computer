#!/usr/bin/env python3
"""Build Connect Neb.app and the read-only disk-image template on a Mac."""
import argparse
import base64
import gzip
import hashlib
import re
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import tarfile
import tempfile
import json
import zlib

HERE = Path(__file__).resolve().parent
SLOT = b'OZWELL_PAIRING_SLOT_V1'
CLI_VERSION = '0.1.3'
CLI_SHA256 = '3d44d7c29002ceac8cefec8ba7a1a3d9b5f26b1a38d5a67269fe113adbc4c2bd'

def run(*args):
    subprocess.run(args, check=True)

def build_app(app, cli, identity):
    if hashlib.sha256(cli.read_bytes()).hexdigest() != CLI_SHA256:
        raise ValueError('Expected the reviewed Neb release archive.')
    with tarfile.open(cli) as archive:
        manifest = json.load(archive.extractfile('package/package.json'))
    if (manifest['name'], manifest['version']) != ('ozwell', CLI_VERSION):
        raise ValueError('Unexpected bundled CLI version')
    resources, binaries = app / 'Contents/Resources', app / 'Contents/MacOS'
    resources.mkdir(parents=True)
    binaries.mkdir()
    (app / 'Contents/Info.plist').write_bytes(plistlib.dumps({
        'CFBundleExecutable': 'ConnectNeb', 'CFBundleIdentifier': 'org.mieweb.ozwell.connect-neb',
        'CFBundleName': 'Connect Neb', 'CFBundleDisplayName': 'Connect Neb',
        'CFBundlePackageType': 'APPL', 'CFBundleInfoDictionaryVersion': '6.0',
        'CFBundleShortVersionString': CLI_VERSION, 'CFBundleVersion': CLI_VERSION,
        'LSUIElement': True, 'LSMinimumSystemVersion': '11.0',
    }))
    run('xcrun', 'clang', '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=11.0',
        '-fobjc-arc', '-framework', 'AppKit', '-o', binaries / 'ConnectNeb', HERE / 'main.m')
    shutil.copyfile(cli, resources / 'neb.tgz')
    shutil.copy(HERE / 'Connect.command', resources / 'Connect.command')
    run('codesign', '--force', '--sign', identity, '--options', 'runtime',
        '--timestamp=none' if identity == '-' else '--timestamp', app)
    run('codesign', '--verify', '--strict', '--all-architectures', app)

def build_image(app, output):
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        source = tmp / 'volume'
        source.mkdir()
        run('ditto', app, source / 'Connect Neb.app')
        run('codesign', '--verify', '--strict', '--all-architectures', source / 'Connect Neb.app')
        (source / '.ozwell-pairing').write_bytes(SLOT.ljust(2050, b' '))
        image = tmp / 'Connect Neb.dmg'
        writable = tmp / 'filesystem.dmg'
        run('hdiutil', 'create', '-quiet', '-fs', 'HFS+', '-layout', 'NONE', '-format', 'UDRW',
            '-nospotlight', '-srcfolder', source, '-volname', 'Connect Neb', writable)
        run('hdiutil', 'convert', '-quiet', writable, '-format', 'UDRO', '-o', image)
        # Save the HFS+ data fork as a compact template, with the Apple-generated
        # UDIF block map and trailer. Normalize the block map's base64 layout so
        # Linux can update its volume checksum while preserving the XML length.
        data = image.read_bytes()
        trailer = bytearray(data[-512:])
        offset, size = struct.unpack_from('>QQ', trailer, 216)
        assert trailer[:4] == b'koly' and struct.unpack_from('>QQ', trailer, 24) == (0, offset)
        payload = data[:offset]
        assert payload.count(SLOT) == 1
        assert SLOT.ljust(2050, b' ') in payload
        plist = plistlib.loads(data[offset:offset+size])
        blocks, = plist['resource-fork']['blkx']
        block = blocks['Data']
        crc = zlib.crc32(payload)
        assert block[:4] == b'mish' and struct.unpack_from('>III', block, 64) == (2, 32, crc)
        assert struct.unpack_from('>III', trailer, 80) == (2, 32, crc)
        assert struct.unpack_from('>I', trailer, 360)[0] == zlib.crc32(block[72:76])
        xml = data[offset:offset+size]
        def compact(match):
            b64 = b''.join(match[1].split())
            if b64 == base64.b64encode(block):
                return b'<data>' + b64 + b'</data>'
            return match[0]
        xml = re.sub(rb'<data>(.*?)</data>', compact, xml, flags=re.S)
        struct.pack_into('>Q', trailer, 224, len(xml))
        image.write_bytes(payload + xml + trailer)
        run('hdiutil', 'verify', image)
        output.write_bytes(gzip.compress(image.read_bytes(), compresslevel=9, mtime=0))

def main():
    p = argparse.ArgumentParser(description=__doc__)
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument('--build-app', type=Path, help='output Connect Neb.app for local testing or release signing')
    group.add_argument('--pack-app', type=Path, help='already signed (and optionally notarized/stapled) app')
    p.add_argument('--neb', type=Path, default=HERE.parent.parent / 'downloads/neb.tgz')
    p.add_argument('--identity', default='-', help='Developer ID Application identity or "-" for a local test')
    p.add_argument('--output', type=Path, default=HERE / 'connect-neb.dmg.gz')
    args = p.parse_args()
    if args.build_app:
        build_app(args.build_app, args.neb, args.identity)
    else:
        build_image(args.pack_app, args.output)

if __name__ == '__main__':
    main()
