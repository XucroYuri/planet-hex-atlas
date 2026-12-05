# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Release a pending navigation after the user has already chosen another profile."""
import argparse
import json
from playwright.sync_api import expect, sync_playwright


def delayed_page(browser, pattern):
    page = browser.new_page(locale='en', service_workers='block')
    page.add_init_script('''(pattern => {
      const gate = new Promise(resolve => { window.releaseAsset = resolve; });
      const fetchAsset = window.fetch;
      window.fetch = async (...args) => {
        if (String(args[0]).includes(pattern)) {
          window.assetPending = true;
          await gate;
          const response = await fetchAsset(...args);
          window.assetDelivered = true;
          return response;
        }
        return fetchAsset(...args);
      };
    })''' + '(' + json.dumps(pattern) + ')')
    return page


def release(page):
    page.evaluate('window.releaseAsset()')
    page.wait_for_function('window.assetDelivered')
    page.wait_for_load_state('networkidle')
    page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')


def check(browser, url, origin, action):
    page = delayed_page(browser, '/data/h4/')
    if origin == 'link':
        page.goto(url + '?lang=en#cell=31.23,121.47,4&mode=sources', wait_until='domcontentloaded')
    else:
        page.goto(url + '?lang=en#city=1796236&projection=globe&view=31.23,121.47,2', wait_until='domcontentloaded')
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
        page.locator('#inspector [data-action="fine-cell"]').click()
    # The target tile is pending in both scenarios, separately from the automatic map repaint.
    page.wait_for_function('window.assetPending', timeout=15000)
    if action == 'world':
        page.locator('#world-view').click()
        title = 'World overview'
    else:
        page.evaluate("location.hash = 'region=JPN'")
        title = 'Japan'
    expect(page.locator('#inspector h1')).to_have_text(title)
    release(page)
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
    expect(page.locator('#inspector h1')).to_have_text(title)
    expect(page.locator('#overlay')).not_to_be_visible()
    page.close()


def late_search(browser, url, leave):
    page = delayed_page(browser, '/cities.json')
    page.goto(url + '?lang=en', wait_until='networkidle')
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
    expect(page.locator('#inspector [data-action="city"]').first).to_be_visible()
    page.locator('#launch-search').click()
    field = page.locator('.search-field input')
    field.fill('China')
    field.press('ArrowDown')
    result = page.locator('.search-results [data-action="search-country"][data-value="CHN"]')
    expect(result).to_be_focused()
    page.wait_for_function('window.assetPending')
    if leave:
        page.keyboard.press('Escape')
        page.locator('[data-view="scenario"]').click()
        draft = page.locator('.oa-scenario [name="forest-floor"]')
        draft.fill('17')
        expect(draft).to_be_focused()
        page.evaluate("document.querySelector('.oa-scenario').addEventListener('input', () => window.spuriousInput = true, true)")
    release(page)
    if leave:
        assert not page.evaluate('window.spuriousInput')
        expect(draft).to_be_focused()
        expect(draft).to_have_value('17')
    else:
        expect(result).to_be_focused()
        page.keyboard.press('Enter')
        expect(page.locator('#inspector h1')).to_have_text('China')
    page.close()


def slow_link(browser, url, action):
    page = delayed_page(browser, '/overview.json')
    page.goto(url + '?lang=en#region=CHN&year=2010&lens=terrain&mode=sources', wait_until='domcontentloaded')
    page.wait_for_function('window.assetPending')
    year = page.locator('#year')
    atlas = page.locator('#atlas-map')
    if action == 'year':
        year.fill('2024')
    elif action in ('lens', 'grid'):
        page.locator('#lens-button').click()
        if action == 'grid':
            page.locator('[data-option="grid"]').uncheck()
        else:
            page.locator('[data-lens="income"]').click()
    elif action == 'camera':
        atlas.press('ArrowLeft')
        bearing = page.locator('#bearing').text_content()
    else:
        page.locator('#launch-search').click()
        page.locator('.search-field input').fill('Tokyo')
    release(page)
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
    expect(page.locator('#inspector h1')).to_have_text('World overview')
    expect(page.locator('#overlay[data-mode="sources"]')).not_to_be_visible()
    if action == 'year':
        expect(year).to_have_value('2024')
    elif action == 'lens':
        expect(page.locator('[data-lens="income"]')).to_have_attribute('aria-pressed', 'true')
    elif action == 'grid':
        expect(page.locator('[data-option="grid"]')).not_to_be_checked()
    elif action == 'camera':
        assert page.locator('#bearing').text_content() == bearing
    else:
        expect(page.locator('.search-field input')).to_have_value('Tokyo')
        expect(page.locator('.search-field input')).to_be_focused()
    page.close()


def main(url):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome')
        # Include a superseding hash while the initial link is still restoring.
        for origin in ('profile', 'link'):
            for action in ('world', 'hash'):
                check(browser, url, origin, action)
        for leave in (False, True):
            late_search(browser, url, leave)
        for action in ('year', 'lens', 'grid', 'camera', 'search'):
            slow_link(browser, url, action)
        browser.close()
    print('4 late selection, 2 search directory, and 5 slow initial link scenarios passed.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
