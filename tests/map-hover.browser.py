# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check that Escape dismisses geographic hover until the pointer changes targets."""
import argparse
from playwright.sync_api import expect, sync_playwright


def check(browser, url, locale):
    page = browser.new_page(locale=locale, viewport={'width': 1200, 'height': 820}, service_workers='block')
    page.goto(url + f'?lang={locale}#region=CHN&view=31.23,121.47,96&projection=flat', wait_until='networkidle')
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
    canvas = page.locator('#atlas-map')
    tip = page.locator('#map-tooltip')
    bounds = canvas.bounding_box()
    x = int(bounds['x'] + bounds['width'] * .5)
    y = int(bounds['y'] + bounds['height'] * .5)
    canvas.focus()
    page.mouse.move(x, y)
    expect(tip).to_be_visible()
    # Moving within a marker/cell should reuse both label elements, including when coordinates change.
    old_label = tip.locator('strong').element_handle()
    page.mouse.move(x + 1, y)
    assert old_label.evaluate('el => el.isConnected')
    page.keyboard.press('Escape')
    expect(tip).to_be_hidden()
    expect(canvas).to_be_focused()
    page.mouse.move(x, y)
    expect(tip).to_be_hidden()
    page.mouse.click(x, y)
    page.mouse.move(x + 1, y)
    expect(tip).to_be_hidden()
    page.mouse.move(x + 100, y + 60)
    expect(tip).to_be_visible()
    page.mouse.move(1, 1)
    expect(tip).to_be_hidden()
    page.mouse.move(x, y)
    expect(tip).to_be_visible()
    page.close()


def main(url):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome')
        for locale in ('en', 'ar'):
            check(browser, url, locale)
        browser.close()
    print('Esc dismissed geographic hover, preserved map focus and allowed a different target in both directions.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
