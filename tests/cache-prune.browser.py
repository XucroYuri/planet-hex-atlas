# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Verify the service worker keeps only published releases and preserves the offline shell."""
import argparse
from playwright.sync_api import expect, sync_playwright


SEED = '''async (digests) => {
  const names = await caches.keys();
  const cache = await caches.open(names[0]);
  for (const digest of digests) {
    await cache.put(`/r/${digest}/data/probe.json`, new Response('{}', {headers: {'Content-Type': 'application/json'}}));
  }
  return {name: names[0], keys: (await cache.keys()).map(r => new URL(r.url).pathname)};
}'''


def cache_keys(page):
    return page.evaluate('''async () => {
      const names = await caches.keys();
      const out = {};
      for (const name of names) {
        const cache = await caches.open(name);
        out[name] = (await cache.keys()).map(r => new URL(r.url).pathname);
      }
      return out;
    }''')


def main(url):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome')
        context = browser.new_context(service_workers='allow', viewport={'width': 1280, 'height': 860})
        page = context.new_page()
        page.goto(url, wait_until='networkidle')
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
        page.reload(wait_until='networkidle')
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
        manifest = page.evaluate('async () => (await (await fetch("/release.json", {cache: "no-store"})).json())')
        current, previous = manifest['snapshot'], manifest.get('previous')
        assert len(current) == 16 and (previous is None or len(previous) == 16)
        obsolete = ['00000000000000aa', '00000000000000bb']
        seeded_digests = obsolete + ([previous] if previous else [])
        # Bring the current release into the cache, then seed one published and two obsolete releases.
        page.goto(f'{url}#region=CHN&year=2024', wait_until='networkidle')
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
        seeded = page.evaluate(SEED, seeded_digests)
        keys = cache_keys(page)
        release_keys = [path for paths in keys.values() for path in paths if path.startswith('/r/')]
        assert any(path.startswith(f'/r/{current}/') for path in release_keys), 'current release was not cached'
        assert any('/r/00000000000000aa/' in path for path in release_keys)
        # A worker update or reinstall activates a fresh instance, which trims the cache.
        page.evaluate('async () => { for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.unregister(); }')
        page.reload(wait_until='networkidle')
        page.wait_for_function('async () => Boolean(await navigator.serviceWorker.ready)', timeout=20000)
        page.wait_for_function('''async () => {
          const paths = [];
          for (const name of await caches.keys()) paths.push(...(await (await caches.open(name)).keys()).map(r => new URL(r.url).pathname));
          return !paths.some(path => path.includes('00000000000000aa') || path.includes('00000000000000bb'));
        }''', timeout=20000)
        keys = cache_keys(page)
        release_keys = [path for paths in keys.values() for path in paths if path.startswith('/r/')]
        assert not any('00000000000000aa' in path or '00000000000000bb' in path for path in release_keys), release_keys[:5]
        assert any(path.startswith(f'/r/{current}/') for path in release_keys), 'cleanup removed the current release'
        if previous:
            assert any(path.startswith(f'/r/{previous}/') for path in release_keys), 'cleanup removed the published previous release'
        assert seeded['name'] in keys
        browser.close()
        print('Obsolete releases were pruned while the current and published previous releases stayed cached.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
