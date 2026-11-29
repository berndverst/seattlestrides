import argparse
import gzip
import hashlib
import json
from pathlib import Path
import struct
import time

import numpy as np


def spread(v):
    v = (v | v << 16) & 0x0000FFFF0000FFFF
    v = (v | v << 8) & 0x00FF00FF00FF00FF
    v = (v | v << 4) & 0x0F0F0F0F0F0F0F0F
    v = (v | v << 2) & 0x3333333333333333
    return (v | v << 1) & 0x5555555555555555


def varint(data, value):
    while value > 127:
        data.append((value & 127) | 128)
        value >>= 7
    data.append(value)


def signed(value):
    return (value << 1) ^ (value >> 31)


def encode(points, edges, z):
    p = (points.astype('int64') - points.min(axis=0)).astype('uint64')
    order = np.argsort(spread(p[:, 0]) | (spread(p[:, 1]) << 1), kind='stable')
    old_to_new = np.empty(len(order), dtype='<u4')
    old_to_new[order] = np.arange(len(order), dtype='<u4')
    positions = points[order]
    a, b = old_to_new[edges[:, 0]], old_to_new[edges[:, 1]]
    flags = edges[:, 2].copy()
    flipped = a > b
    flags[flipped] = (flags[flipped] & 63) | ((flags[flipped] & 64) << 1) | ((flags[flipped] & 128) >> 1)
    lo, hi = np.minimum(a, b), np.maximum(a, b)
    ordered = np.lexsort((flags, hi, lo))
    data = bytearray(struct.pack('<4sII', b'STR2', len(points), len(edges)))
    last_x = last_y = 0
    for x, y in positions.tolist():
        varint(data, signed(x - last_x))
        varint(data, signed(y - last_y))
        last_x, last_y = x, y
    prev = 0
    for lo, hi, flag in zip(lo[ordered].tolist(), hi[ordered].tolist(), flags[ordered].tolist()):
        varint(data, lo - prev)
        varint(data, hi - lo)
        data.append(flag)
        prev = lo
    return data, z[order].tobytes()


def update_assets(path, files, manifest):
    for name, raw in files.items():
        compressed = gzip.compress(raw, compresslevel=8, mtime=0)
        manifest['assets'][name] = {'bytes': len(compressed), 'sha256': hashlib.sha256(compressed).hexdigest()}
        stage = path / (name + '.new')
        stage.write_bytes(compressed)
        stage.replace(path / name)
    (path / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description='Repack an STR1 snapshot into spatially ordered STR2 assets.')
    parser.add_argument('snapshot', type=Path)
    args = parser.parse_args()
    started = time.monotonic()
    folder = args.snapshot
    manifest = json.loads((folder / 'manifest.json').read_text(encoding='utf-8'))
    raw = gzip.decompress((folder / 'network.bin.gz').read_bytes())
    elevation = np.frombuffer(gzip.decompress((folder / 'elevation.bin.gz').read_bytes()), dtype='<i2')
    version, n, e = struct.unpack_from('<4sII', raw)
    if version == b'STR2':
        print('Snapshot already uses STR2.')
        return
    if version != b'STR1' or len(raw) != 12 + n * 8 + e * 12 or len(elevation) != n:
        raise ValueError('This is not a complete STR1 snapshot.')
    points = np.frombuffer(raw, dtype='<i4', offset=12, count=n * 2).reshape(n, 2)
    edges = np.frombuffer(raw, dtype='<u4', offset=12 + n * 8).reshape(e, 3)
    network, z = encode(points, edges, elevation)
    before = {name: manifest['assets'][name]['bytes'] for name in ('network.bin.gz', 'elevation.bin.gz')}
    manifest['format'] = 'STR2'
    update_assets(folder, {'network.bin.gz': network, 'elevation.bin.gz': z}, manifest)
    print(json.dumps({'before': before, 'after': {name: manifest['assets'][name]['bytes'] for name in before},
                      'seconds': round(time.monotonic() - started, 2)}, indent=2))


if __name__ == '__main__':
    main()
