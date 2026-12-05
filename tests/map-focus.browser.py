# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Switch projection around a selected location and open the mobile inspector deliberately."""
import argparse
from playwright.sync_api import expect, sync_playwright


def main(url):
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True)
        for width, language in [(1400, 'en'), (375, 'ar')]:
            page = browser.new_page(viewport={'width': width, 'height': 812}, locale=language, service_workers='block')
            page.goto(url + f'?lang={language}#projection=flat&city=1796236&view=31.23,121.47,59', wait_until='networkidle')
            expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=45000)
            bearing = page.locator('#bearing')
            anchor = bearing.inner_text()
            title = page.locator('#inspector h1').inner_text()
            for level in ('R2', 'R4'):
                page.locator('#projection').click()
                expect(page.locator('#scale-indicator')).to_contain_text(level, timeout=30000)
                expect(bearing).to_have_text(anchor)
                expect(page.locator('#inspector h1')).to_have_text(title)
            link = page.locator('#view-selection')
            if width < 700:
                canvas = page.locator('#atlas-map')
                canvas.focus()
                page.evaluate('scrollTo(0,0)')
                canvas.press('Enter')
                expect(link).to_be_visible()
                page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
                assert page.evaluate('scrollY') == 0
                link.click()
                expect(page.locator('#inspector')).to_be_focused()
                assert page.evaluate('scrollY') > 0
            else:
                expect(link).to_be_hidden()
            page.locator('#world-view').click()
            expect(bearing).not_to_have_text(anchor)
            expect(link).to_be_hidden()
            page.close()
        browser.close()
        print('Both projection changes preserve geographic focus; mobile profile opens on request.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
