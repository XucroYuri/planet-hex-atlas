"""Check H3 hierarchy and float32 population conservation over every published tile."""

import json
import math
import struct
import sys
from collections import defaultdict
from pathlib import Path

import h3.api.basic_int as h3
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'pipeline'))
import build  # noqa: E402

RECORD = struct.Struct('<QhHBBfH')
DATA = ROOT / 'web/data'


def published_cells(atlas, level):
    result = {}
    for name in atlas['tiles'][str(level)]:
        blob = (DATA / f'h{level}' / f'{name}.bin').read_bytes()
        magic, count = struct.unpack_from('<4sI', blob)
        assert magic == b'HXA1' and len(blob) == 8 + count * RECORD.size
        for cell, _, _, _, _, population, _ in RECORD.iter_unpack(blob[8:]):
            assert cell not in result and h3.get_resolution(cell) == level
            assert math.isfinite(population) and population >= 0
            if level > 2:
                assert build.tile_name(*h3.cell_to_latlng(cell)) == name, (cell, name)
            result[cell] = population
    return result


def aggregate(children, target):
    groups = defaultdict(list)
    for cell, population in children.items():
        groups[h3.cell_to_parent(cell, target)].append(population)
    return groups


def roundoff_bound(parent, children):
    # Each total sums at most 49 nonnegative R4 values in float64, then rounds
    # to float32. Compose the summation and storage errors before using the
    # triangle inequality on the published parent and sum of its children.
    double_error = 49 * 2 ** -53
    float_error = 2 ** -24
    relative = float_error + (1 + float_error) * double_error / (1 - double_error)
    subnormal = (len(children) + 1) * 2 ** -150
    return (relative * (parent + math.fsum(children)) + subnormal) / (1 - relative)


def test():
    for column, edge in enumerate(range(-180, 181, 20)):
        for delta, expected in [(-math.inf, column - 1), (math.inf, column)]:
            assert build.tile_name(0, math.nextafter(edge, delta)) == f'4-{expected % 18}'
        assert build.tile_name(0, edge) == f'4-{column % 18}'
    for row, edge in enumerate(range(-90, 91, 20)):
        assert build.tile_name(math.nextafter(edge, -math.inf), 0) == f'{max(0, row - 1)}-9'
        assert build.tile_name(edge, 0) == f'{min(8, row)}-9'
    atlas = json.loads((DATA / 'atlas.json').read_bytes())
    cells = {level: published_cells(atlas, level) for level in (2, 3, 4)}
    r4 = cells[4]
    ids = np.fromiter(r4, dtype=np.uint64, count=len(r4))
    population = np.fromiter(r4.values(), dtype=np.float64, count=len(r4))
    ones = np.ones(len(ids), dtype=np.float64)
    zero = np.zeros(len(ids), dtype=np.uint8)

    for target in (2, 3):
        # Compare the production bitwise grouping with the independent H3 parent API.
        expected = aggregate(r4, target)
        keys, grouped, *_ = build.group(ids, population, zero, zero, zero, ones, ones, target)
        assert len(keys) == len(expected) == h3.get_num_cells(target)
        assert set(map(int, keys)) == set(expected)
        for key, actual in zip(keys, grouped, strict=True):
            total = math.fsum(expected[int(key)])
            assert math.isclose(actual, total, rel_tol=1e-14, abs_tol=1e-12), (target, int(key), actual, total)

    for level in (3, 4):
        groups = aggregate(cells[level], level - 1)
        parents = cells[level - 1]
        assert groups.keys() == parents.keys()
        max_diff = 0
        rounded_differences = 0
        for cell, parent in parents.items():
            children = groups[cell]
            diff = abs(parent - math.fsum(children))
            assert diff <= roundoff_bound(parent, children), (level, cell, diff, roundoff_bound(parent, children))
            max_diff = max(max_diff, diff)
            rounded_differences += diff > 0
        print(f'R{level} → R{level - 1}: {len(parents):,} parents; '
              f'{rounded_differences:,} have a rounding difference; max {max_diff:g} people; all within float32 bound.')


if __name__ == '__main__':
    test()
