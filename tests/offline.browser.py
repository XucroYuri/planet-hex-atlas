# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Verify the service worker serves the cached shell when the network is offline."""
import argparse

from playwright.sync_api import expect, sync_playwright


def ready(page):
    page.wait_for_function('document.querySelector("#workspace")?.dataset.ready === "true"', timeout=90000)


def main(url):
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True)
        context = browser.new_context(locale='zh-CN', viewport={'width': 1280, 'height': 900})
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))

        page.goto(url + '?lang=en', wait_until='networkidle', timeout=60000)
        ready(page)
        page.evaluate('navigator.serviceWorker.ready')
        page.wait_for_function('navigator.serviceWorker.controller !== null', timeout=30000)
        # Second online load lets the worker cache the shell and immutable assets.
        page.reload(wait_until='networkidle')
        ready(page)
        release = page.evaluate('async () => (await fetch("/release.json")).json()')
        assert release['snapshot']
        # Retain Cache Storage, but make a successful reopen independent of Chrome's HTTP cache.
        cdp = context.new_cdp_session(page)
        cdp.send('Network.clearBrowserCache')
        cdp.detach()
        context.set_offline(True)
        page.reload(wait_until='domcontentloaded')
        ready(page)
        expect(page.locator('#legend')).to_be_visible()
        assert page.evaluate('async () => (await fetch("/release.json")).json()') == release
        missing = page.evaluate('''async () => {
          try {
            const response = await fetch('/release.json?uncached-offline-manifest');
            return [response.status, response.headers.get('content-type')];
          } catch (error) { return error.name; }
        }''')
        assert missing == 'TypeError', missing
        # A different shortcut still boots the cached app, keeping its own URL and state.
        shortcut = url + '?lang=en&mode=sources'
        page.close()
        reopened = context.new_page()
        reopened.on('pageerror', lambda error: errors.append(str(error)))
        reopened.goto(shortcut, wait_until='domcontentloaded', timeout=20000)
        ready(reopened)
        assert reopened.url == shortcut
        expect(reopened.locator('html')).to_have_attribute('lang', 'en')
        expect(reopened.locator('#overlay-title')).to_have_text('Data sources and methods')
        expect(reopened.locator('#overlay .source-grid article').first).to_be_visible()
        # Recreate an upgraded profile with a query-only root cached by the earlier worker.
        reopened.evaluate('''async () => {
          const cache = await caches.open('orbis-atlas-v1');
          const shell = await cache.match('/');
          await cache.put('/?lang=en', shell);
          await cache.delete('/');
          await cache.delete('/release.json');
        }''')
        reopened.goto(url + '?mode=sources', wait_until='domcontentloaded', timeout=20000)
        ready(reopened)
        expect(reopened.locator('html')).to_have_attribute('lang', 'zh-CN')
        expect(reopened.locator('#overlay-title')).to_have_text('数据来源与方法')
        expect(reopened.locator('#overlay .source-grid article').first).to_be_visible()
        expect(reopened.locator('[data-build]')).to_have_text(release['snapshot'])
        expect(reopened.locator('[data-citation-text]')).to_contain_text(release['snapshot'])
        # A newer deployment's manifest must not label the already cached older page.
        reopened.evaluate('''async () => (await caches.open('orbis-atlas-v1')).put('/release.json',
          Response.json({snapshot:'0000000000000000',builtAt:'2001-01-01',previous:'different'}))''')
        reopened.reload(wait_until='domcontentloaded')
        ready(reopened)
        expect(reopened.locator('[data-citation-text]')).to_contain_text(release['snapshot'])
        expect(reopened.locator('[data-build]')).to_have_text(release['snapshot'])
        context.set_offline(False)
        assert not errors, errors[:3]
        browser.close()
        print('Offline reload served the cached atlas shell and map.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
