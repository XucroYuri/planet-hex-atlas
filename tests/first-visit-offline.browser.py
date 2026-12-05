# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check a packaged atlas's offline reopen immediately after a single cold Chrome visit.

Run with uv run --no-project tests/first-visit-offline.browser.py RELEASE_DIR [--access-log FILE].
Use --negative-control to verify the old release where both offline navigations fail.
"""
import argparse
from collections import Counter
from contextlib import contextmanager
from fnmatch import fnmatchcase
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from threading import Event, Thread
from time import time_ns
from urllib.parse import urlsplit

from playwright.sync_api import Error, expect, sync_playwright


CACHE = 'orbis-atlas-v1'
MARKER = '/.orbis-first-shell'
READ_MARKER = '''async ([name, key, waitMs]) => {
    const deadline = performance.now() + waitMs;
    while (true) {
        const shell = await caches.match(key, {cacheName: name});
        if (shell) {
            const html = await shell.text();
            const base = new URL(document.baseURI).pathname;
            return {status: shell.status, mime: shell.headers.get('Content-Type'), matchesBase: html.includes(`<base href="${base}">`)};
        }
        if (performance.now() >= deadline) return null;
        await new Promise(resolve => setTimeout(resolve, 75));
    }
}'''
OBSERVE_BOOT = '''new MutationObserver((changes, observer) => {
    if (changes.some(({target}) => target.id === 'workspace' && target.dataset.ready === 'true')) {
        window.__firstVisitTestBootMs = performance.timeOrigin + performance.now();
        observer.disconnect();
    }
}).observe(document, {subtree: true, attributes: true, attributeFilter: ['data-ready']});'''
SOURCES = '/?mode=sources'
CASES = (
    ('/?lang=en', 'en', None, 'World overview', 'Terrain and settlements', 'Ocean', 'World Bank'),
    ('/?lang=de#region=CHN&year=2024', 'de', 2024, 'China', 'Land und Siedlungen', 'Ozean', 'Die Weltbank'),
)


class StaticRelease(SimpleHTTPRequestHandler):
    def do_GET(self):
        self.hit = {
            'received_ms': time_ns() / 1_000_000,
            'target': self.path,
            'destination': self.headers.get('Sec-Fetch-Dest'),
            'referer': self.headers.get('Referer'),
            'if_modified_since': self.headers.get('If-Modified-Since'),
            'offline': self.server.offline,
            'status': None,
            'file_bytes': 0,
        }
        try:
            if self.hit['offline']:
                # Also cut off the origin in case Chrome leaves a worker socket online.
                self.close_connection = True
                return
            if self.server.tile_gate:
                started, release = self.server.tile_gate
                if '/data/h4/' in self.path:
                    self.server.pending_tiles.add(self.path)
                    started.set()
                    release.wait(20)
                elif self.path == '/sw.js':
                    started.wait(10)
            super().do_GET()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            self.server.access.append(self.hit)

    def log_request(self, code='-', size='-'):
        if self.command == 'GET':
            self.hit['status'] = int(code)

    def log_message(self, *args):
        pass

    def end_headers(self):
        path = urlsplit(self.path).path
        for pattern, value in self.server.cache_rules.items():
            if fnmatchcase(path, pattern):
                self.send_header('Cache-Control', value)
        super().end_headers()

    def copyfile(self, source, outputfile):
        while chunk := source.read(64 * 1024):
            self.hit['file_bytes'] += outputfile.write(chunk)


@contextmanager
def serve(root, handler=StaticRelease):
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(handler, directory=root)) as server:
        server.cache_rules = {}
        for line in (root / '_headers').read_text(encoding='utf-8').splitlines():
            if line.startswith('/'):
                pattern = line
            elif line.strip().lower().startswith('cache-control:'):
                server.cache_rules[pattern] = line.partition(':')[2].strip()
        server.access = []
        server.tile_gate = None
        server.offline = False
        Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
        try:
            yield server, f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()


def target(url):
    parts = urlsplit(url)
    return parts.path + (f'?{parts.query}' if parts.query else '')


def totals(hits):
    return {
        'requests': len(hits),
        'file_bytes': sum(hit['file_bytes'] for hit in hits),
        'statuses': dict(Counter(hit['status'] for hit in hits)),
    }


def measure(access, visible, boot_ms):
    # This static server returns the same file for every query on a path.
    visible_paths = {urlsplit(url).path for url in visible}
    seen = set()
    delivered = set()
    repeats = []
    redownloads = []
    for hit in access:
        path = urlsplit(hit['target']).path
        if path == '/index.html':
            path = '/'
        if path in visible_paths and path in seen:
            repeats.append(hit)
        if path in delivered and hit['file_bytes']:
            redownloads.append(hit)
        seen.add(path)
        if hit['file_bytes']:
            delivered.add(path)
    return {
        'all': totals(access),
        'after_bootstrap': totals([hit for hit in access if hit['received_ms'] >= boot_ms]),
        'worker_referer': totals([hit for hit in access if urlsplit(hit['referer'] or '').path == '/sw.js']),
        'redownloads': totals(redownloads),
        'repeat_visible': totals(repeats),
        'repeat_visible_targets': dict(Counter(hit['target'] for hit in repeats)),
    }


def check_workspace(page, asset_base):
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30_000)
    expect(page.locator('#map-status')).to_be_hidden()
    expect(page.locator('#workspace')).to_have_css('display', 'grid')
    assert page.evaluate('new URL(document.baseURI).pathname') == asset_base, page.url


def check_map(page, case, default_year):
    _, locale, year, place, legend, ocean, source = case
    year = str(year or default_year)
    expect(page.locator('html')).to_have_attribute('lang', locale)
    expect(page.locator('#language')).to_have_value(locale)
    expect(page.locator('#atlas-map')).to_be_visible()
    expect(page.locator('#legend .legend-title')).to_have_text(legend)
    expect(page.locator('#legend .legend-keys')).to_contain_text(ocean)
    expect(page.locator('#legend')).to_be_visible()
    expect(page.locator('#inspector h1')).to_have_text(place)
    expect(page.locator('#year')).to_have_value(year)
    expect(page.locator('#year-label')).to_have_text(year)
    expect(page.locator('#inspector .atlas-stats')).to_contain_text(f'{year} · {source}')
    expect(page.locator('#year-status.year-unavailable')).to_have_count(0)
    expect(page.locator('#overlay')).to_be_hidden()


def check_sources(page, snapshot):
    expect(page.locator('html')).to_have_attribute('lang', 'zh-CN')
    expect(page.locator('#overlay[data-mode="sources"]')).to_be_visible()
    expect(page.locator('#overlay-title')).to_have_text('数据来源与方法')
    expect(page.locator('#overlay .source-grid article').first.locator('h3')).to_have_text('Natural Earth')
    expect(page.locator('#overlay [data-build]')).to_have_text(snapshot)
    expect(page.locator('#overlay [data-citation-text]')).to_contain_text(snapshot)


def reopen(context, url, asset_base, check):
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    try:
        try:
            response = page.goto(url, wait_until='domcontentloaded', timeout=15_000)
        except Error as error:
            return {'rendered': False, 'navigation_error': str(error).splitlines()[0]}
        try:
            assert response and response.ok and response.from_service_worker, f'{url} did not return a worker response'
            assert page.url == url, (page.url, url)
            assert page.evaluate('navigator.onLine === false'), 'Chrome is online'
            check_workspace(page, asset_base)
            check(page)
            assert not errors, errors
        except (AssertionError, Error) as error:
            return {'rendered': False, 'ui_error': '\n'.join(str(error).splitlines()[:5])}
        return {'rendered': True}
    finally:
        page.close()


def run_case(browser, root, manifest, default_year, case, negative_control):
    entry = case[0]
    asset_base = manifest['assetBase']
    with serve(root) as (server, origin), browser.new_context(locale='zh-CN', viewport={'width': 1280, 'height': 900}) as context:
        page = context.new_page()
        page.add_init_script(OBSERVE_BOOT)
        navigations = []
        page.on('framenavigated', lambda frame: navigations.append(frame.url) if frame == page.main_frame else None)
        response = page.goto(origin + entry, wait_until='load', timeout=60_000)
        assert response and response.ok and not response.from_service_worker, 'First navigation must be cold'
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30_000)
        page.wait_for_function('navigator.serviceWorker.controller?.state === "activated"', timeout=30_000)
        if negative_control:
            page.wait_for_load_state('networkidle')
        marker = page.evaluate(READ_MARKER, [CACHE, MARKER, 0 if negative_control else 20_000])

        server.offline = True
        context.set_offline(True)
        cdp = context.new_cdp_session(page)
        try:
            cdp.send('Network.clearBrowserCache')
        finally:
            cdp.detach()
        check_workspace(page, asset_base)
        check_map(page, case, default_year)
        assert navigations == [origin + entry], navigations
        boot_ms = page.evaluate('window.__firstVisitTestBootMs')
        resources = sorted({target(url) for url in page.evaluate('performance.getEntriesByType("resource").map(item => item.name)')
                            if url.startswith(origin + asset_base)})
        page.close()
        offline = {
            'map': reopen(context, origin + entry, asset_base, partial(check_map, case=case, default_year=default_year)),
            'sources': reopen(context, origin + SOURCES, asset_base, partial(check_sources, snapshot=manifest['snapshot'])),
        }
        access = sorted(server.access, key=lambda hit: hit['received_ms'])
        online_access = [hit for hit in access if not hit['offline']]
        documents = [hit['target'] for hit in online_access if hit['destination'] == 'document']
        assert documents == [target(entry)], documents
        return {
            'entry': entry,
            'marker': marker,
            'visible_assets': resources,
            'bootstrap_ms': boot_ms,
            'online_http': measure(online_access, set(resources) | {target(entry)}, boot_ms),
            'offline': offline,
            'offline_http': totals([hit for hit in access if hit['offline']]),
            'access_log': access,
        }


def check_result(result, negative_control):
    failures = []
    marker = result['marker']
    if negative_control:
        if marker is not None:
            failures.append('old release unexpectedly published the first shell')
        for name, offline in result['offline'].items():
            if not any(code in offline.get('navigation_error', '') for code in ('net::ERR_FAILED', 'net::ERR_INTERNET_DISCONNECTED')):
                failures.append(f'{name} did not reproduce the old offline navigation failure')
    else:
        if not (marker and marker['status'] == 200 and (marker['mime'] or '').split(';')[0] == 'text/html' and marker['matchesBase']):
            failures.append(f'missing or invalid cached HTML at {CACHE}{MARKER}')
        failures.extend(f'{name} failed to reopen offline' for name, offline in result['offline'].items() if not offline['rendered'])
    if result['online_http']['redownloads']['file_bytes']:
        failures.append('origin retransmitted an already delivered asset body')
    if result['offline_http']['requests']:
        failures.append('origin received HTTP requests after the offline cutoff')
    return failures


def check_late_tiles(browser, root):
    with serve(root) as (server, origin), browser.new_context(locale='en') as context:
        started, release = Event(), Event()
        server.tile_gate = started, release
        server.pending_tiles = set()
        page = context.new_page()
        try:
            page.goto(origin + '/?lang=en#city=1796236&view=31.23,121.47,96&projection=flat', wait_until='domcontentloaded')
            expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30_000)
            assert started.wait(8), 'Expected a fine tile before worker installation'
            assert page.evaluate(READ_MARKER, [CACHE, MARKER, 12_000])
            tiles = sorted(server.pending_tiles)
        finally:
            release.set()
        page.wait_for_load_state('networkidle')
        saved = page.evaluate('''async ([name, paths]) => {
            const cache = await caches.open(name), end = performance.now() + 10000;
            do {
                if ((await Promise.all(paths.map(p => cache.match(p)))).every(Boolean)) return true;
                await new Promise(resolve => setTimeout(resolve, 50));
            } while (performance.now() < end);
            return false;
        }''', [CACHE, tiles])
        assert saved, tiles
        hits = Counter(hit['target'] for hit in server.access)
        assert all(hits[path] == 1 for path in tiles), hits
        print(f'{len(tiles)} delayed fine tiles survived handoff with one origin request each.')


def check_language_handoff(browser, root):
    installing, allow_install, deferred, allow_app = (Event() for _ in range(4))

    class Handoff(StaticRelease):
        def do_GET(self):
            if self.path == '/sw.js':
                installing.set()
                allow_install.wait(20)
            # Delay execution of the new page's module until the worker claims it.
            if self.path == '/?lang=de' and not allow_app.is_set():
                page = (root / 'index.html').read_bytes().replace(b'<script type="module" src="js/app.js">',
                    b'<script defer src="/defer-for-test.js"></script><script type="module" src="js/app.js">')
                self.reply('text/html', page)
            elif self.path == '/defer-for-test.js' and not self.server.offline:
                deferred.set()
                allow_app.wait(20)
                self.reply('text/javascript', b'')
            else:
                super().do_GET()

        def reply(self, mime, body):
            self.send_response_only(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with serve(root, Handoff) as (server, origin), browser.new_context() as context:
        page = context.new_page()
        try:
            page.goto(origin + '/?lang=en', wait_until='domcontentloaded')
            expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true')
            assert installing.wait(10)
            page.locator('#language').select_option('de', no_wait_after=True)
            assert deferred.wait(10)
            allow_install.set()
            page.wait_for_function('navigator.serviceWorker.controller !== null')
            assert page.locator('#workspace').get_attribute('data-boot') is None
            assert page.evaluate("performance.getEntriesByType('navigation')[0].workerStart") == 0
        finally:
            allow_install.set()
            allow_app.set()
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
        assert page.evaluate(READ_MARKER, [CACHE, MARKER, 15000])
        context.set_offline(True)
        server.offline = True
        cdp = context.new_cdp_session(page)
        cdp.send('Network.clearBrowserCache')
        cdp.detach()
        page.close()
        reopened = context.new_page()
        reopened.goto(origin + '/?lang=de', wait_until='domcontentloaded')
        expect(reopened.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
        expect(reopened.locator('html')).to_have_attribute('lang', 'de')
        print('Language navigation claimed before module execution reopened offline in German.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('release', type=Path, help='packaged release directory')
    parser.add_argument('--negative-control', action='store_true', help='expect the pre-fix offline navigation failure')
    parser.add_argument('--access-log', type=Path, help='write detailed JSON including every GET received by the local server')
    args = parser.parse_args()
    root = args.release.resolve()
    if not all((root / file).is_file() for file in ('index.html', 'release.json', 'sw.js', '_headers')):
        parser.error('release must contain index.html, release.json, sw.js and _headers')
    manifest = json.loads((root / 'release.json').read_text(encoding='utf-8'))
    assets = root / manifest['assetBase'].strip('/')
    default_year = json.loads((assets / 'data/atlas.json').read_text(encoding='utf-8'))['year']
    with sync_playwright() as playwright, playwright.chromium.launch(channel='chrome') as browser:
        version = browser.version
        results = [run_case(browser, root, manifest, default_year, case, args.negative_control) for case in CASES]
        if not args.negative_control:
            check_late_tiles(browser, root)
            check_language_handoff(browser, root)
    print(f"Chrome {version} · release {manifest['snapshot']}")
    if args.access_log:
        report = {'chrome': version, 'snapshot': manifest['snapshot'], 'cases': results}
        args.access_log.write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    failed = False
    for result in results:
        http = result['online_http']
        print(f"{result['entry']} · first shell {result['marker']} · {len(result['visible_assets'])} visible assets")
        for label, stats in http.items():
            if label != 'repeat_visible_targets':
                print(f"  {label}: {stats['requests']} GETs, {stats['file_bytes']:,} file bytes, statuses {stats['statuses']}")
        print(f"  offline: {json.dumps(result['offline'], ensure_ascii=False)} · HTTP GETs {result['offline_http']['requests']}")
        for failure in check_result(result, args.negative_control):
            print(f'  FAIL: {failure}')
            failed = True
    return int(failed)


if __name__ == '__main__':
    raise SystemExit(main())
