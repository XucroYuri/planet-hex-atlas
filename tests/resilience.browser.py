# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check search during a slow overview and bounded boot recovery after module failures in Chrome."""
import argparse

from playwright.sync_api import expect, sync_playwright


def wait_past_guard(page):
    # A real timer scheduled after the inline guard lets that guard run first.
    page.evaluate('() => new Promise(resolve => setTimeout(resolve, 9100))')


def slow_overview(context, url):
    page = context.new_page()
    held = []
    delaying = True

    def load_overview(route):
        if delaying:
            held.append(route)
        else:
            route.continue_()

    page.route('**/data/overview.json', load_overview)
    page.goto(url, wait_until='domcontentloaded', timeout=60000)
    expect(page.locator('#inspector h1')).to_be_visible(timeout=45000)
    assert held, 'the overview request must still be pending'
    workspace = page.locator('#workspace')
    expect(workspace).to_have_attribute('data-boot', 'interactive')
    origin = page.evaluate('performance.timeOrigin')
    page.locator('#launch-search').click()
    query = page.locator('#overlay-body input')
    query.fill('Bei')

    wait_past_guard(page)
    assert page.evaluate('performance.timeOrigin') == origin, 'the slow overview reloaded the page'
    assert workspace.get_attribute('data-ready') != 'true'
    assert page.evaluate('sessionStorage.getItem("orbis.boot-retry")') is None
    expect(query).to_be_focused()
    expect(query).to_have_value('Bei')
    page.keyboard.type('jing')

    delaying = False
    for route in held:
        route.continue_()
    expect(workspace).to_have_attribute('data-ready', 'true', timeout=45000)
    expect(query).to_have_value('Beijing')
    expect(query).to_be_focused()
    page.close()


def slow_locale(context, url):
    page = context.new_page()
    held = []
    page.route('**/locales/de.json', lambda route: held.append(route))
    page.goto(url + '?lang=de', wait_until='domcontentloaded')
    origin = page.evaluate('performance.timeOrigin')
    expect(page.locator('#workspace')).to_have_attribute('data-boot', 'interactive', timeout=18000)
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=45000)
    assert held and page.evaluate('performance.timeOrigin') == origin
    page.locator('#launch-search').click()
    expect(page.locator('#overlay-body input')).to_be_focused()
    page.close()


def failed_module(context, url, *, persistent):
    page = context.new_page()
    attempts = 0

    def load_module(route):
        nonlocal attempts
        attempts += 1
        if persistent or attempts == 1:
            route.abort('connectionreset')
        else:
            route.continue_()

    page.route('**/js/app.js', load_module)
    page.goto(url, wait_until='domcontentloaded', timeout=60000)
    page.wait_for_function('performance.getEntriesByType("navigation")[0]?.type === "reload"', timeout=45000)
    if persistent:
        page.wait_for_load_state('domcontentloaded')
        wait_past_guard(page)
        assert page.locator('#workspace').get_attribute('data-boot') is None
        assert page.evaluate('sessionStorage.getItem("orbis.boot-retry")') == '1'
    else:
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=45000)
        page.wait_for_function('sessionStorage.getItem("orbis.boot-retry") === null', timeout=45000)
    assert attempts == 2, f'expected one automatic retry, saw {attempts} module requests'
    page.close()


def main(url):
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True)
        context = browser.new_context(locale='zh-CN', viewport={'width': 1280, 'height': 900}, service_workers='block')
        slow_overview(context, url)
        slow_locale(context, url)
        failed_module(context, url, persistent=False)
        failed_module(context, url, persistent=True)
        context.close()
        browser.close()
        print('Chrome preserved search input across the guard, recovered a failed module and capped persistent failure at one retry.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
