# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Read the repaired Tamil overview and use the German recovery action on a cold page."""
import argparse
from playwright.sync_api import expect, sync_playwright


TAMIL_NOTE = 'ஆராய்ச்சி மற்றும் மேம்பாட்டுச் செலவு = அந்த ஆண்டின் GDP × அதே ஆண்டின் GDP-இல் அச்செலவுக்குரிய பங்கு.'
YEARBOOK = 'https://www.stats.gov.cn/sj/ndsj/2024/indexch.htm'


def main(url, engine):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome') if engine == 'chrome' else pw.firefox.launch()
        page = browser.new_page(viewport={'width': 320, 'height': 740}, color_scheme='dark', service_workers='block')
        page.goto(url + '?lang=ta', wait_until='networkidle')
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
        expect(page.locator('#inspector .micro').last).to_have_text(TAMIL_NOTE)
        expect(page.locator('#show-sources')).to_have_text('தரவு மூலங்கள்')
        expect(page.locator('[data-view="explorer"]')).to_have_text('தரவு ஆய்வு')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')

        page.goto(url + '?lang=ta#mode=space', wait_until='domcontentloaded')
        expect(page.locator('[data-light]')).to_contain_text('ஒளியாண்டு')
        expect(page.locator('[name="space-body"] option[value="mercury"]')).to_have_text('புதன்')
        page.goto(url + '?lang=sw', wait_until='networkidle')
        expect(page.locator('#inspector')).to_contain_text('Makadirio ya matumizi ya utafiti na maendeleo')

        page.route('**/history/sources.json', lambda route: route.fulfill(status=404), times=1)
        page.goto(url + '?lang=de#mode=coverage', wait_until='domcontentloaded')
        panel = page.get_by_role('tabpanel')
        category = panel.locator('[name="wish-category"]')
        category.select_option('history')
        retry = panel.get_by_role('button', name='Erneut versuchen', exact=True)
        expect(retry).to_be_visible(timeout=30000)
        retry.press('Enter')
        expect(panel.locator('[data-export-annual]')).to_be_enabled(timeout=30000)
        expect(retry).to_have_count(0)
        expect(category).to_have_value('history')
        link = panel.locator(f'.coverage-grid a[href="{YEARBOOK}"]')
        expect(link).to_have_text('Chinesisches Statistikamt · Statistisches Jahrbuch Chinas ↗')
        expect(link).to_have_attribute('href', YEARBOOK)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')

        page.goto(url + '?lang=ar#mode=coverage', wait_until='domcontentloaded')
        expect(page.locator('html')).to_have_attribute('dir', 'rtl')
        expect(page.locator(f'.coverage-grid a[href="{YEARBOOK}"]')).to_contain_text('الكتاب الإحصائي السنوي للصين')
        browser.close()
        print('Tamil overview, German retry and yearbook links, and Arabic source naming passed at 320px.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--browser', choices=['chrome', 'firefox'], default='chrome')
    args = parser.parse_args()
    main(args.url.rstrip('/') + '/', args.browser)
