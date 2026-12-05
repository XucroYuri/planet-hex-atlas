"""Verify deterministic ZIP generation and packaging through release transitions."""

import hashlib
import json
import random
import sys
import tempfile
import zipfile
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from pipeline import open_data_bundle as bundle, package_site  # noqa: E402


def test():
    with tempfile.TemporaryDirectory() as temporary:
        first = Path(temporary) / 'a.zip'
        second = Path(temporary) / 'b.zip'
        manifest = bundle.build(first)
        bundle.build(second)
        assert first.read_bytes() == second.read_bytes(), 'bundle is not deterministic'
        assert first.stat().st_size > 1_000_000
        assert first.stat().st_size < 20_000_000
        counts = manifest['counts']
        assert counts['annualYears'] == 66
        assert counts['historyAreas'] == 275
        assert counts['historyMetrics'] == 13
        assert counts['spaceObjects'] == 24865
        assert counts['marketSymbols'] == 1404
        assert counts['officialGdpYears'] == 48
        assert counts['officialPopulationYears'] == 60
        with zipfile.ZipFile(first) as archive:
            names = set(archive.namelist())
            for required in ('manifest.json', 'ATTRIBUTION.txt', 'source-lock.json', 'annual/1960.json',
                             'annual/2025.json', 'history/catalog.json', 'history/series/WORLD.json',
                             'space/launches.json', 'markets/index.json', 'china-official.json',
                             'china-population-official.json'):
                assert required in names, required
            assert any(name.startswith('markets/quotes-') for name in names)
            assert not any(name.startswith(('h2/', 'h3/', 'h4/', 'downloads/')) for name in names)
            manifest_file = json.loads(archive.read('manifest.json'))
            assert manifest_file == manifest
            assert {entry['path'] for entry in manifest_file['files']} == names - {'manifest.json'}
            assert len(archive.namelist()) == len(manifest_file['files']) + 1
            for entry in manifest_file['files']:
                payload = archive.read(entry['path'])
                assert len(payload) == entry['bytes'], entry['path']
                assert hashlib.sha256(payload).hexdigest() == entry['sha256'], entry['path']
            official_2025 = json.loads(archive.read('china-official.json'))['series']['2025']
            assert official_2025['energyConsumption'] == 61.7
            assert official_2025['cleanEnergyShare'] == 30.4
        print(f"Open data bundle verified: {first.stat().st_size} bytes, {len(names)} entries.")


def test_packaged_bundle_sequence():
    rng = random.Random(0x9A04FA6)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        public = root / 'source'
        data = public / 'data'
        initial_energy = rng.randint(50, 99)
        documents = {
            'atlas.json': {'countries': ['CHN'], 'metrics': ['energy'], 'counts': {'cells': 0}},
            'annual/2025.json': {'energy': initial_energy},
            'china-official.json': {'series': {'2025': {'energyConsumption': initial_energy}}},
            'history/catalog.json': {'areas': ['CHN'], 'totals': ['energy']},
            'markets/index.json': {'symbols': [], 'rows': 0},
            'space/launches.json': {'totals': {'objects': 0}, 'years': []},
        }
        for relative, document in documents.items():
            path = data / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(document))
        (public / 'index.html').write_text('<head></head>')
        downloads = data / 'downloads'
        downloads.mkdir()
        stale = downloads / 'orbis-open-data.zip'
        stale.write_bytes(rng.randbytes(20))
        zip_path = Path('data/downloads/orbis-open-data.zip')
        releases = root / 'releases'

        official = data / 'china-official.json'
        original = official.read_bytes()

        def update_after_staging(out, data):
            official.write_text('{}')
            return bundle.build(out, data)

        with patch.object(package_site, 'PUBLIC', public):
            with patch.object(package_site, 'build_open_data', update_after_staging):
                first = package_site.package(releases)
            official.write_bytes(original)
            first_archive = first / 'r' / first.name / zip_path
            assert first_archive.is_file(), f'missing generated ZIP at {zip_path}'
            assert not (first / zip_path).exists()
            before = first_archive.read_bytes()
            with zipfile.ZipFile(first_archive) as archive:
                assert set(archive.namelist()) == set(documents) | {'manifest.json'}
                assert json.loads(archive.read('china-official.json')) == documents['china-official.json']

            stale.write_bytes(rng.randbytes(40))
            (downloads / 'leftover.json').write_text('{}')
            assert package_site.package(releases) == first
            independent = package_site.package(root / 'clean-releases')
            assert independent.name == first.name
            downloads_in_release = (independent / 'r' / independent.name / zip_path).parent
            assert {path.name for path in downloads_in_release.iterdir()} == {zip_path.name}
            assert (downloads_in_release / zip_path.name).read_bytes() == before
            manifest = json.loads((independent / 'release.json').read_bytes())
            assert set(manifest['sha256']) == {'index.html', *(f'data/{name}' for name in documents)}

            official = data / 'china-official.json'
            official.write_text('{')
            try:
                package_site.package(releases)
            except json.JSONDecodeError:
                assert set(releases.iterdir()) == {first}
            else:
                raise AssertionError('invalid input produced a release')

            documents['china-official.json']['series']['2025']['energyConsumption'] += rng.randint(1, 20)
            official.write_text(json.dumps(documents['china-official.json']))
            second = package_site.package(releases)
            assert second != first
            second_archive = second / 'r' / second.name / zip_path
            with zipfile.ZipFile(second_archive) as archive:
                assert json.loads(archive.read('china-official.json')) == documents['china-official.json']
            assert (second / 'r' / first.name / zip_path).read_bytes() == before == first_archive.read_bytes()
    print('Packaged ZIP generation, stale-source exclusion, failed build recovery, and rollback passed.')


if __name__ == '__main__':
    test()
    test_packaged_bundle_sequence()
