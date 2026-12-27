"""Create a compressed single-volume UDIF with a patchable invitation file."""
import base64
import ctypes
import ctypes.util
import hashlib
import json
from pathlib import Path
import plistlib
import re
import struct
import subprocess
import tempfile
import zlib

SLOT = b'OZWELL_PAIRING_SLOT_V1'.ljust(2050, b' ')
RUN = struct.Struct('>IIQQQQ')
RAW, ZERO, SKIP, ZLIB, END = 1, 0, 2, 0x80000005, 0xffffffff


def crc_shifts(suffix_length):
    # A change to the slot changes the containing CRC by the same XOR advanced
    # over the suffix. Store the 32 basis vectors so the server needn't scan it.
    combine = ctypes.CDLL(ctypes.util.find_library('z')).crc32_combine
    combine.argtypes = [ctypes.c_ulong, ctypes.c_ulong, ctypes.c_longlong]
    combine.restype = ctypes.c_ulong
    return [combine(1 << bit, 0, suffix_length) for bit in range(32)]


def normalize(source, output):
    data = source.read_bytes()
    trailer = bytearray(data[-512:])
    xml_start, xml_size = struct.unpack_from('>QQ', trailer, 216)
    if trailer[:4] != b'koly' or struct.unpack_from('>QQ', trailer, 24) != (0, xml_start):
        raise ValueError('Expected a single UDIF data fork')
    xml = data[xml_start:xml_start + xml_size]
    record, = plistlib.loads(xml)['resource-fork']['blkx']
    block = bytearray(record['Data'])
    original_block = bytes(block)
    if block[:4] != b'mish' or struct.unpack_from('>II', block, 64) != (2, 32):
        raise ValueError('Expected a CRC32 UDIF block map')
    run_count, = struct.unpack_from('>I', block, 200)
    output.mkdir(parents=True, exist_ok=True)
    out = output / 'neb-macos.dmg'
    volume_size = volume_check = 0
    raw_slot = packed_slot = None
    fork_crc = 0
    with out.open('wb') as dest:
        for i in range(run_count):
            entry = 204 + RUN.size * i
            kind, comment, sector, sectors, offset, length = RUN.unpack_from(block, entry)
            chunk = data[offset:offset + length]
            if kind in (ZLIB, RAW):
                raw = zlib.decompress(chunk) if kind == ZLIB else chunk
                if len(raw) != sectors * 512:
                    raise ValueError('Unexpected UDIF run length')
                at = raw.find(SLOT)
                if at >= 0:
                    if raw_slot is not None or raw.find(SLOT, at + 1) != -1:
                        raise ValueError('Duplicate invitation marker')
                    raw_slot, packed_slot = volume_size + at, dest.tell() + at
                    kind, chunk = RAW, raw
                volume_size += len(raw)
                volume_check = zlib.crc32(raw, volume_check)
            elif kind == ZERO and not length:
                # Zero-filled runs participate in the volume checksum. Skipped
                # sectors represent holes and contribute no bytes to that CRC.
                remaining = sectors * 512
                volume_size += remaining
                zeros = bytes(min(remaining, 1024 * 1024))
                while remaining:
                    count = min(remaining, len(zeros))
                    volume_check = zlib.crc32(zeros[:count], volume_check)
                    remaining -= count
            elif kind not in (SKIP, END) or length:
                raise ValueError(f'Unsupported UDIF run type {kind:x}')
            RUN.pack_into(block, entry, kind, comment, sector, sectors, dest.tell(), len(chunk))
            dest.write(chunk)
            fork_crc = zlib.crc32(chunk, fork_crc)
        if raw_slot is None:
            raise ValueError('The image invitation must fit within a single run')
        fork_length = dest.tell()

        def normalize_block(match):
            if base64.b64decode(match[1]) == original_block:
                return b'<data>' + base64.b64encode(block) + b'</data>'
            return match[0]
        xml = re.sub(rb'<data>(.*?)</data>', normalize_block, xml, flags=re.S)
        encoded_block = base64.b64encode(block)
        if xml.count(encoded_block) != 1 or block[76:78] != b'\0\0':
            raise ValueError('Unexpected UDIF checksum location')
        crc_offset = fork_length + xml.index(encoded_block) + 72 // 3 * 4
        volume_crc, = struct.unpack_from('>I', block, 72)
        if volume_crc != volume_check or struct.unpack_from('>I', trailer, 360)[0] != zlib.crc32(block[72:76]):
            raise ValueError(f'Unexpected UDIF checksum (volume {volume_crc:08x}, calculated {volume_check:08x})')
        struct.pack_into('>Q', trailer, 32, fork_length)
        struct.pack_into('>QQ', trailer, 216, fork_length, len(xml))
        struct.pack_into('>I', trailer, 88, fork_crc)
        dest.write(xml)
        dest.write(trailer)

    subprocess.run(['hdiutil', 'verify', out], check=True)
    with out.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    (output / 'neb-macos-layout.json').write_text(json.dumps({
        'version': 1, 'sha256': digest, 'length': out.stat().st_size,
        'slot': packed_slot, 'blockChecksumOffset': crc_offset,
        'forkLength': fork_length, 'forkChecksum': fork_crc, 'volumeChecksum': volume_crc,
        'forkShifts': crc_shifts(fork_length - packed_slot - len(SLOT)),
        'volumeShifts': crc_shifts(volume_size - raw_slot - len(SLOT)),
    }, indent=2) + '\n')


def build_image(app, desktop_helper, output):
    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        volume = tmp / 'volume'
        volume.mkdir()
        subprocess.run(['ditto', app, volume / 'Connect Neb.app'], check=True)
        helpers = volume / '.ozwell-helpers'
        helpers.mkdir()
        subprocess.run(['ditto', desktop_helper, helpers / 'CuaDriver.app'], check=True)
        (volume / '.ozwell-pairing').write_bytes(SLOT)
        subprocess.run(['hdiutil', 'create', '-quiet', '-fs', 'HFS+', '-layout', 'NONE',
                        '-format', 'UDZO', '-nospotlight', '-srcfolder', volume,
                        '-volname', 'Connect Neb', tmp / 'compressed.dmg'], check=True)
        output.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=output) as staging:
            ready = Path(staging)
            normalize(tmp / 'compressed.dmg', ready)
            for name in ['neb-macos.dmg', 'neb-macos-layout.json']:
                (ready / name).replace(output / name)
