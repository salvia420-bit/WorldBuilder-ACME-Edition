"""Add rules and entrance coordinates to matching outdoor links. See README.md."""

import math
import sys


def world(row, i):
    cell = int(row[i])
    return ((cell >> 24) * 192 + float(row[i + 1]),
            ((cell >> 16) & 255) * 192 + float(row[i + 2]))


def point(row, i):
    # The TSV orders degrees north, east. World space uses metres east, north.
    return float(row[i + 1]) * 240 + 24468, float(row[i]) * 240 + 24468


def extend(row, sources):
    if len(row) != 5:
        return row  # never replace a curated rule
    start = point(row, 0)
    matches = [src for src, pos in sources if math.dist(start, pos) < 0.10]
    if len(matches) != 1:
        return row
    src = matches[0]
    if 'destroyed' in src[7].lower() or not math.dist(point(row, 2), world(src, 4)) < 1.0:
        return row
    x, y, z = map(float, src[1:4])
    if not (0 <= x < 192 and 0 <= y < 192 and math.isfinite(z)):
        return row
    # A placement may only have a block ID. Reconstruct its 1-based outdoor cell.
    cell = (int(src[0]) & 0xffff0000) | (int(x // 24) * 8 + int(y // 24) + 1)
    return row + src[8:11] + [f'{cell:08X}'] + src[1:4]


if __name__ == '__main__':
    sources = []
    for line in sys.stdin:
        row = line.rstrip('\r\n').split('\t')
        if len(row) != 11:
            raise ValueError('expected mysql -N output from portal_sources.sql')
        sources.append((row, world(row, 0)))
    with open(sys.argv[1], encoding='utf-8') as portals:
        for line in portals:
            print('\t'.join(extend(line.rstrip('\r\n').split('\t'), sources)))
