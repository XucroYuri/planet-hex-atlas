# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check the quantified data-coverage overview on the wishlist tab."""
import argparse
import csv
import io
import math

from playwright.sync_api import expect, sync_playwright


def read_data(page, path):
    endpoint = page.evaluate('path => new URL(path, document.baseURI).href', path)
    response = page.request.get(endpoint)
    assert response.ok, (endpoint, response.status)
    return response.json()


def check_dataset_summaries(page, lang, summary, values):
    templates = {
        'zh-CN': ('太空发射：{years} 年、{parties} 个登记方、{objects} 个入轨物体（{year} 年 {count} 个）',
                  '市场快照：{symbols} 只证券、{sessions} 个交易日、{rows} 条逐日记录（{first}–{last}）'),
        'en': ('Space launches: {years} years, {parties} registering parties, {objects} objects launched ({count} in {year})',
               'Market snapshot: {symbols} securities, {sessions} trading days, {rows} daily rows ({first}–{last})'),
        'ar': ('إطلاقات الفضاء: {years} سنة، {parties} جهة تسجيل، {objects} جسمًا مطلقًا ({count} في {year})',
               'لقطة السوق: {symbols} ورقة مالية، {sessions} جلسة تداول، {rows} صفًا يوميًا ({first}–{last})'),
    }
    localized = page.evaluate('''([lang, values]) => Object.fromEntries(Object.entries(values).map(([key, value]) => {
        const options = {useGrouping: key !== 'year'};
        if (lang === 'ar') options.numberingSystem = 'arab';
        return [key, typeof value === 'number' ? new Intl.NumberFormat(lang, options).format(value) : value];
    }))''', [lang, values])
    for export, template in zip(('launches', 'market'), templates[lang], strict=True):
        row = summary.locator('.coverage-other li').filter(has=page.locator(f'[data-export-{export}]'))
        expect(row).to_contain_text(template.format(**localized))
    assert '{' not in summary.inner_text() and '}' not in summary.inner_text(), lang


def check_annual_tables(page, url):
    atlas = read_data(page, 'data/atlas.json')
    launches = read_data(page, 'data/space/launches.json')
    market = read_data(page, 'data/markets/index.json')
    counts = dict(years=len(launches['years']), parties=len(launches['countries']), objects=launches['totals']['objects'],
                  **launches['totals']['latest'], symbols=len(market['symbols']), sessions=market['sessions'],
                  rows=market['rows'], first=market['first'], last=market['last'])
    years = atlas['years']
    samples = [years[0], years[len(years) // 2], years[-1]]
    for lang, sample_years in [('zh-CN', samples), ('en', samples), ('ar', [years[-1]])]:
        for year in sample_years:
            page.goto(f'{url}?lang={lang}#year={year}&mode=coverage', wait_until='domcontentloaded')
            year_data = read_data(page, f'data/annual/{year}.json')['regions']
            summary = page.get_by_role('tabpanel').locator('[data-coverage-summary]')
            expect(summary.locator('h4').first).to_contain_text(str(year), timeout=30000)
            if year == sample_years[0]:
                check_dataset_summaries(page, lang, summary, counts)
            table = summary.locator('.table-scroll').first
            expect(table).to_be_visible(timeout=30000)
            expect(table).to_have_attribute('role', 'region')
            expect(table).to_have_attribute('tabindex', '0')
            caption = table.locator('table > caption')
            expect(caption).to_be_visible()
            assert table.get_attribute('aria-label') == caption.inner_text(), (lang, year)
            expect(table.locator('thead th[scope="col"]')).to_have_count(6)
            rows = table.locator('tbody tr')
            expect(rows).to_have_count(len(atlas['metrics']))
            actual = rows.evaluate_all('rows => rows.map(row => [row.querySelector("th[scope=row]")?.textContent, row.cells[2].textContent, row.cells[3].textContent, row.querySelector("a")?.textContent])')
            for row, metric in zip(actual, atlas['metrics'], strict=True):
                values = (region.get(metric['id']) for region in year_data.values())
                count = sum(type(value) in (int, float) and math.isfinite(value) for value in values)
                assert row[0] and row[1] == f'{count} / {len(year_data)}', (lang, year, metric['id'], row)
                percent = math.floor(100 * (count / len(year_data)) + 0.5)
                assert row[2] == f'{percent}%' and (row[3] or '').startswith(metric['code']), (lang, year, metric['id'], row)


def check_retry(page, url):
    page.goto(f'{url}?lang=en', wait_until='domcontentloaded')
    trigger = page.locator('[data-view="history"]')
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
    page.route('**/history/sources.json', lambda route: route.fulfill(status=404), times=1)
    page.route('**/data/markets/index.json', lambda route: route.fulfill(status=404), times=2)
    trigger.click()
    page.get_by_role('tab', name='Data wishlist').click()
    wishlist = page.get_by_role('tabpanel')
    category = wishlist.locator('select[name="wish-category"]')
    category.select_option('space')
    summary = wishlist.locator('[data-coverage-summary]')
    annual = wishlist.locator('[data-export-annual]')
    retry = summary.get_by_role('button', name='Retry')
    expect(summary).to_contain_text('Coverage overview is temporarily unavailable')
    expect(annual).to_be_disabled()
    retry.click()
    expect(summary.get_by_role('heading', name='Coverage overview')).to_be_visible()
    expect(annual).to_be_enabled()
    expect(summary.locator('[data-export-launches]')).to_be_visible()
    expect(summary.locator('[data-export-market]')).to_have_count(0)
    retry.click()
    expect(summary.locator('[data-export-market]')).to_be_visible()
    expect(retry).to_have_count(0)
    expect(category).to_have_value('space')
    expect(summary).to_be_focused()
    with page.expect_download() as downloaded:
        annual.click()
    assert downloaded.value.suggested_filename.startswith('orbis-annual-')


def main(url):
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True)
        page = browser.new_page(locale='zh-CN', viewport={'width': 1400, 'height': 1000},
                                accept_downloads=True, service_workers='block')
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(url, wait_until='networkidle', timeout=60000)
        page.wait_for_function('document.querySelector("#workspace")?.dataset.ready === "true"', timeout=60000)
        page.locator('[data-view="history"]').click()
        page.get_by_role('tab', name='数据愿望清单', exact=True).click()
        summary = page.get_by_role('tabpanel').locator('[data-coverage-summary]')
        expect(summary).to_contain_text('覆盖概览', timeout=30000)
        expect(summary).to_contain_text('217', timeout=30000)
        expect(summary).to_contain_text('预期寿命')
        tables = summary.locator('table')
        assert tables.count() == 2, tables.count()
        annual_rows = summary.locator('table').nth(0).locator('tbody tr')
        history_rows = summary.locator('table').nth(1).locator('tbody tr')
        assert annual_rows.count() == 29, annual_rows.count()
        assert history_rows.count() >= 13, history_rows.count()
        expect(summary).to_contain_text('年龄')
        expect(summary).to_contain_text('覆盖')
        annual_links = summary.locator('table').nth(0).locator('tbody a')
        history_links = summary.locator('table').nth(1).locator('tbody a')
        assert annual_links.count() == 29, annual_links.count()
        assert history_links.count() >= 13, history_links.count()
        expect(annual_links.first).to_contain_text('SP.')
        expect(summary).to_contain_text('2026-11-11')
        expect(summary).to_contain_text('其他数据集')
        expect(summary).to_contain_text('太空发射')
        expect(summary).to_contain_text('市场快照')
        expect(summary).to_contain_text('本地 A 股')
        with page.expect_download(timeout=30000) as pending:
            summary.locator('[data-export-coverage]').click()
        download = pending.value
        assert download.suggested_filename == 'orbis-coverage.csv'
        text = open(download.path(), encoding='utf-8-sig').read().strip().splitlines()
        assert text[0] == 'section,metric,unit,code,updated,count,total,coverage', text[0]
        assert len(text) == 1 + 29 + 13, len(text)
        assert text[1].startswith('annual,')
        with page.expect_download(timeout=30000) as pending:
            summary.locator('[data-export-launches]').click()
        launches = pending.value
        assert launches.suggested_filename == 'orbis-space-launches.csv'
        launch_rows = open(launches.path(), encoding='utf-8-sig').read().strip().splitlines()
        assert launch_rows[0] == 'year,objects,reporting_parties'
        assert len(launch_rows) == 70, len(launch_rows)
        with page.expect_download(timeout=30000) as pending:
            summary.locator('[data-export-market]').click()
        catalog = pending.value
        assert catalog.suggested_filename == 'orbis-market-catalog.csv'
        catalog_rows = open(catalog.path(), encoding='utf-8-sig').read().strip().splitlines()
        assert catalog_rows[0] == 'code,name,currency,first,last,count'
        assert len(catalog_rows) == 1 + 1404, len(catalog_rows)
        annual_count, history_count = annual_rows.count(), history_rows.count()
        with page.expect_download(timeout=30000) as pending:
            summary.locator('[data-export-metrics]').click()
        dictionary = pending.value
        assert dictionary.suggested_filename == 'orbis-indicator-dictionary.csv'
        dictionary_rows = list(csv.reader(io.StringIO(open(dictionary.path(), encoding='utf-8-sig').read())))
        assert dictionary_rows[0][0] == 'id' and len(dictionary_rows[0]) == 10, dictionary_rows[0]
        assert len(dictionary_rows) == 1 + 29, len(dictionary_rows)
        assert dictionary_rows[1][9], dictionary_rows[1]
        summary.locator('button[data-action="feedback"]').click()
        expect(page.locator('#overlay-title')).to_contain_text('反馈', timeout=20000)
        page.keyboard.press('Escape')
        check_annual_tables(page, url)
        check_retry(page, url)
        assert not errors, errors[:3]
        browser.close()
        print(f'Coverage overview rendered {annual_count} annual and {history_count} history rows. '
              'Annual counts, Chinese/English/Arabic summaries and retries passed.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
