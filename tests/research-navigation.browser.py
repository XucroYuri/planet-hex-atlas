# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Exercise research tab state, keyboard navigation and late loads in real Chrome."""
import argparse
from datetime import date, timedelta

from playwright.sync_api import expect, sync_playwright


def tab(page, mode):
    return page.locator(f'.research-tabs [role="tab"][data-mode="{mode}"]')


def active_panel(page, mode):
    selected = tab(page, mode)
    expect(selected).to_have_attribute('aria-selected', 'true')
    expect(page.get_by_role('tab', selected=True)).to_have_count(1)
    expect(page.locator('.research-tabs [tabindex="0"]')).to_have_count(1)
    panel = page.get_by_role('dialog').get_by_role('tabpanel')
    expect(panel).to_have_count(1)
    expect(panel).to_have_accessible_name(selected.inner_text())
    expect(panel).to_have_attribute('id', selected.get_attribute('aria-controls'))
    expect(panel).to_have_attribute('aria-labelledby', selected.get_attribute('id'))
    return panel


def enter(page, url, lang, mode):
    page.goto(f'{url}?lang={lang}#mode={mode}', wait_until='domcontentloaded')
    expect(tab(page, mode)).to_have_attribute('aria-selected', 'true', timeout=60000)


def check_local_file(page, url):
    enter(page, url, 'en', 'markets')
    market = active_panel(page, 'markets')
    market.get_by_role('button', name='Local A-shares').click()
    rows = ['code,name,date,open,high,low,close,volume,value', 'sh600000,First,2024-01-01,2,3,1,2,10,20']
    for offset in range(31):
        day = date(2024, 1, 1) + timedelta(days=offset)
        rows.append(f'sz000001,Second,{day},4,5,3,4,20,80')
    with page.expect_worker() as started:
        market.locator('input[type=file]').set_input_files({
            'name': 'research.csv', 'mimeType': 'text/csv', 'buffer': '\n'.join(rows).encode(),
        })
    worker = started.value
    search = market.get_by_role('searchbox')
    search.fill('000001')
    search.press('Enter')
    expect(market.locator('.market-security h3')).to_contain_text('sz000001')
    market.get_by_label('From', exact=True).fill('2024-01-02')
    market.get_by_role('button', name='Next', exact=True).click()

    def check_selection():
        view = active_panel(page, 'markets')
        expect(view.locator('.market-file-name')).to_have_text('research.csv')
        expect(view.get_by_role('button', name='Local A-shares')).to_have_attribute('aria-pressed', 'true')
        expect(view.get_by_role('searchbox')).to_have_value('000001')
        expect(view.get_by_role('combobox')).to_have_value('sz000001')
        expect(view.get_by_label('From', exact=True)).to_have_value('2024-01-02')
        expect(view.locator('.market-pages span')).to_have_text('26–30 of 30 rows')
        expect(view.locator('tbody time').first).to_have_attribute('datetime', '2024-01-06')

    check_selection()
    tab(page, 'markets').click()
    check_selection()
    tab(page, 'coverage').click()
    wishlist = active_panel(page, 'coverage')
    wishlist.get_by_role('combobox').select_option('space')
    expect(page.get_by_role('button', name='Local A-shares')).to_have_count(0)
    tab(page, 'coverage').focus()
    page.locator('.oa-markets input[type=search]').evaluate('input => input.focus()')
    expect(tab(page, 'coverage')).to_be_focused()
    tab(page, 'markets').click()
    check_selection()
    # A different security still needs the original file worker to read its rows.
    search.fill('600000')
    search.press('Enter')
    expect(market.locator('.market-security h3')).to_contain_text('sh600000')
    tab(page, 'coverage').click()
    expect(wishlist.get_by_role('combobox')).to_have_value('space')
    with worker.expect_event('close'):
        page.keyboard.press('Escape')
    expect(page.locator('#overlay-body')).to_be_empty()
    page.locator('[data-view="history"]').click()
    tab(page, 'markets').click()
    fresh = active_panel(page, 'markets')
    expect(fresh.get_by_role('button', name='Taiwan Stock Exchange')).to_have_attribute('aria-pressed', 'true')
    fresh.get_by_role('button', name='Local A-shares').click()
    expect(fresh.locator('.market-file-name')).to_be_empty()
    expect(fresh.get_by_role('searchbox')).to_have_value('')
    expect(fresh.get_by_role('combobox')).to_be_disabled()


def check_keyboard(page, url):
    for lang in ('en', 'ar', 'he', 'fa', 'ur'):
        enter(page, url, lang, 'history')
        rtl = lang != 'en'
        expect(page.locator('html')).to_have_attribute('dir', 'rtl' if rtl else 'ltr')
        history_x = tab(page, 'history').bounding_box()['x']
        assert (tab(page, 'space').bounding_box()['x'] < history_x) == rtl, lang
        forward, backward = ('ArrowLeft', 'ArrowRight') if rtl else ('ArrowRight', 'ArrowLeft')
        tab(page, 'history').focus()
        for key, mode in [(backward, 'coverage'), (forward, 'history'), (forward, 'space'), ('End', 'coverage'), ('Home', 'history')]:
            page.keyboard.press(key)
            active_panel(page, mode)
            expect(tab(page, mode)).to_be_focused()
        page.keyboard.press('Tab')
        expect(active_panel(page, 'history')).to_be_focused()


def check_async(page, url):
    # Hold real data responses so switches and failures happen in a known order.
    requests = []

    def hold_ephemeris(route):
        requests.append(route)
        page.evaluate('count => { window.heldEphemeris = count; }', len(requests))

    enter(page, url, 'en', 'history')
    page.route('**/data/space/ephemeris.json', hold_ephemeris)
    page.route('**/js/space-lab.js', lambda route: route.fulfill(status=404), times=1)
    tab(page, 'space').click()
    retry = active_panel(page, 'space').get_by_role('button', name='Retry')
    expect(retry).to_be_visible()
    retry.click()
    page.wait_for_function('window.heldEphemeris === 1')
    tab(page, 'space').click()
    tab(page, 'markets').click()
    tab(page, 'space').click()
    expect(active_panel(page, 'space')).to_contain_text('Loading ephemerides')
    tab(page, 'markets').click()
    requests[0].fulfill(status=404, body='Missing fixture')
    # Failure in the hidden panel must not replace the selected tab or take focus.
    expect(page.locator('[role="tabpanel"][hidden] button.panel-action', has_text='Retry')).to_be_attached()
    expect(page.get_by_role('button', name='Retry', exact=True)).to_have_count(0)
    expect(tab(page, 'markets')).to_be_focused()
    tab(page, 'space').click()
    retry.click()
    tab(page, 'markets').click()
    page.wait_for_function('window.heldEphemeris === 2')
    requests[1].continue_()
    page.locator('[name=space-body]').wait_for(state='attached')
    active_panel(page, 'markets')
    expect(tab(page, 'markets')).to_be_focused()
    tab(page, 'space').click()
    expect(active_panel(page, 'space').locator('[name=space-body]')).to_be_visible()
    assert len(requests) == 2

    # Finish a previous dialog's request after its replacement is already open.
    old_sources = []

    def hold_sources(route):
        old_sources.append(route)
        page.evaluate('window.holdingOldSources = true')

    page.route('**/data/history/sources.json', hold_sources, times=1)
    tab(page, 'coverage').click()
    page.wait_for_function('window.holdingOldSources')
    page.keyboard.press('Escape')
    expect(page.locator('#overlay-body')).to_be_empty()
    page.locator('[data-view="history"]').click()
    tab(page, 'coverage').click()
    summary = active_panel(page, 'coverage').locator('[data-coverage-summary]')
    expect(summary.locator('[data-export-coverage]')).to_be_visible()
    with page.expect_response('**/data/history/sources.json'):
        old_sources[0].fulfill(status=404, body='Old dialog')
    expect(summary.locator('[data-export-coverage]')).to_be_visible()
    expect(summary.get_by_role('button', name='Retry')).to_have_count(0)


def main(url):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel='chrome', headless=True)
        for check in (check_local_file, check_keyboard, check_async):
            page = browser.new_page(viewport={'width': 1400, 'height': 950}, service_workers='block')
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            check(page, url)
            assert not errors, errors
            page.close()
        browser.close()
    print('Chrome passed local CSV retention and release, LTR/RTL keyboards, delayed loads and retry.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
