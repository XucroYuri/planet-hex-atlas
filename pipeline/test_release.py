"""Exercise content-addressed releases without modifying the source tree."""

import base64
import hashlib
import json
import os
import random
import tempfile
from pathlib import Path
from unittest.mock import patch

import package_site


def assert_tree(directory, expected):
    actual = {path.relative_to(directory).as_posix(): path.read_bytes()
              for path in directory.rglob('*') if path.is_file()}
    assert actual == expected, directory


def assert_script_policy(headers, url, script):
    # Cloudflare applies matching rules in order, including header detachment.
    path = None
    policies = []
    for line in headers.splitlines():
        if line and not line.startswith(' '):
            path = line
        if path in ('/*', url):
            if line.strip() == '! Content-Security-Policy':
                policies.clear()
            if line.startswith('  Content-Security-Policy: '):
                policies.append(line.split(': ', 1)[1])
    assert len(policies) == 1, (url, policies)
    script_src = next(part.strip() for part in policies[0].split(';') if part.strip().startswith('script-src '))
    token = base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
    assert script_src.split() == ['script-src', "'self'", f"'sha256-{token}'"], (url, script_src)


def test():
    rng = random.Random(0x1D09FC9)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        public = root / 'source'
        (public / 'data').mkdir(parents=True)
        releases = root / 'releases'
        previous = None
        version = package_site.PACKAGING_VERSION
        steps = [(True, True, version), (True, False, version),
                 (False, False, version + 1), (True, True, version + 1)]
        with patch.object(package_site, 'PUBLIC', public):
            for step, (edit_source, worker, schema) in enumerate(steps):
                if edit_source:
                    script = f'sessionStorage.setItem("boot", "{rng.getrandbits(32)}");'
                    page = (f'<head><script>{script}</script><script type="application/ld+json">{{}}</script>'
                            '<script src="app.js"></script></head><a href="./" class="brand">home</a>')
                    (public / 'index.html').write_text(page)
                    assets = {'app.js': f'export const VERSION = {step};'.encode(),
                              'data/value.json': json.dumps({'v': rng.getrandbits(16)}).encode(),
                              f'data/tile-{step}.bin': rng.randbytes(step + 1)}
                    if worker:
                        assets['sw.js'] = f'// service worker {step}'.encode()
                    if previous:
                        for relative in previous_assets.keys() - assets.keys():
                            (public / relative).unlink()
                    for relative, payload in assets.items():
                        (public / relative).write_bytes(payload)
                with patch.object(package_site, 'PACKAGING_VERSION', schema):
                    current = package_site.package(releases)
                    release_json = (current / 'release.json').read_bytes()
                    assert package_site.package(releases) == current
                    assert (current / 'release.json').read_bytes() == release_json
                assert current != previous
                # Keep the release order reproducible on filesystems with coarse mtimes.
                os.utime(current, (step + 1, step + 1))
                manifest = json.loads(release_json)
                assert manifest['snapshot'] == current.name
                assert manifest['previous'] == (previous.name if previous else None)
                assert manifest['assetBase'] == f'/r/{current.name}/'
                assert manifest['assets'] == len(assets) + 1
                current_page = (current / 'index.html').read_bytes()
                assert f'<base href="/r/{current.name}/">'.encode() in current_page
                assert b'href="/" class="brand"' in current_page
                served = {**assets, 'index.html': current_page}
                assert manifest['sha256'] == {path: hashlib.sha256(payload).hexdigest()
                                              for path, payload in served.items()}
                assert_tree(current / 'r' / current.name, assets)
                expected_snapshots = {current.name}
                headers = (current / '_headers').read_text()
                assert_script_policy(headers, '/', script)
                if previous:
                    assert_tree(previous / 'r' / previous.name, previous_assets)
                    assert_tree(current / 'r' / previous.name, {**previous_assets, 'index.html': previous_page})
                    assert_script_policy(headers, f'/r/{previous.name}/', previous_script)
                    expected_snapshots.add(previous.name)
                assert {path.name for path in (current / 'r').iterdir()} == expected_snapshots
                assert (current / '_redirects').read_text().splitlines() == [
                    f'/app.js /r/{current.name}/app.js 302',
                    f'/data/* /r/{current.name}/data/:splat 302',
                ]
                assert (current / 'sw.js').is_file() == worker
                if worker:
                    assert (current / 'sw.js').read_bytes() == assets['sw.js']
                previous, previous_assets, previous_page, previous_script = current, assets, current_page, script

            (public / 'empty' / 'nested').mkdir(parents=True)
            with patch.object(package_site, 'PACKAGING_VERSION', schema):
                rebuilt = package_site.package(root / 'clean-releases')
            assert rebuilt.name == current.name
            assert (rebuilt / '_redirects').read_bytes() == (current / '_redirects').read_bytes()
            assert 'public, max-age=31536000, immutable' in headers
            assert 'frame-ancestors \'none\'' in headers
            assert 'Referrer-Policy: strict-origin-when-cross-origin' in headers
            assert 'Permissions-Policy:' in headers
            assert 'Strict-Transport-Security: max-age=' in headers
    print('Release identity, rollback pages and their CSP, direct worker, and stable URL aliases passed.')


def test_concurrent_publish():
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        public = root / 'source'
        public.mkdir()
        index = public / 'index.html'
        index.write_text('<head></head><p>previous</p>')
        releases = root / 'releases'
        with patch.object(package_site, 'PUBLIC', public):
            previous = package_site.package(releases)
            os.utime(previous, (1, 1))
            index.write_text('<head></head><p>next</p>')
            contenders = []
            rename = Path.rename

            def publish_contender(stage, final):
                # An identical build finishes just before this build publishes its stage.
                with patch.object(Path, 'rename', rename):
                    contenders.append(package_site.package(releases))
                return rename(stage, final)

            with patch.object(Path, 'rename', publish_contender):
                current = package_site.package(releases)
        assert contenders == [current]
        assert json.loads((current / 'release.json').read_bytes())['previous'] == previous.name
        assert (current / 'r' / previous.name / 'index.html').read_bytes() == (previous / 'index.html').read_bytes()
        assert set(releases.iterdir()) == {current, previous}
    print('Concurrent builds converge on one complete release and ignore unpublished stages.')


def test_source_changes_while_packaging():
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        public = root / 'source'
        public.mkdir()
        (public / 'index.html').write_text('<head></head>')
        asset = public / 'app.js'
        asset.write_text('export const VERSION = 1;')
        releases = root / 'releases'
        write_release = package_site._write_release

        def edit_after_hash(*args):
            asset.write_text('export const VERSION = 2;')
            return write_release(*args)

        with patch.object(package_site, 'PUBLIC', public):
            with patch.object(package_site, '_write_release', edit_after_hash):
                try:
                    package_site.package(releases)
                except ValueError as error:
                    assert str(error) == 'Source changed during packaging: app.js'
                    assert not list(releases.iterdir())
                else:
                    raise AssertionError('published a snapshot with stale checksums')
            current = package_site.package(releases)
            manifest = json.loads((current / 'release.json').read_bytes())
            deployed = current / 'r' / current.name / asset.name
            assert deployed.read_bytes() == asset.read_bytes()
            assert manifest['sha256'][asset.name] == hashlib.sha256(deployed.read_bytes()).hexdigest()
    print('A source edit during packaging cannot publish a mismatched snapshot.')


if __name__ == '__main__':
    test()
    test_concurrent_publish()
    test_source_changes_while_packaging()
