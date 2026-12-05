# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check China's official profile, year selection and downloaded NBS CSV in Chrome."""
import argparse
import codecs
import csv
import io

from playwright.sync_api import expect, sync_playwright


LEGACY_HEADER = (
    'year gdp primary secondary tertiary manufacturing realGrowthPercent revision published '
    'population urban rural populationSource perCapitaGdp gni laborProductivity grainOutput '
    'merchandiseTrade retailSales rdExpenditure disposableIncome urbanizationRate url'
).split()


def check_download(page, official):
    with page.expect_download(timeout=30000) as pending:
        page.get_by_role('button', name='下载官方序列 CSV').click()
    download = pending.value
    assert download.suggested_filename == 'orbis-china-official.csv', download.suggested_filename
    raw = download.path().read_bytes()
    assert raw.startswith(codecs.BOM_UTF8)
    reader = csv.DictReader(io.StringIO(raw.decode('utf-8-sig'), newline=''), strict=True)
    fields = reader.fieldnames
    assert fields[:len(LEGACY_HEADER)] == LEGACY_HEADER, fields
    series = official['series']
    published = set(LEGACY_HEADER).union(*(entry.keys() for entry in series.values()))
    assert set(fields) == published and len(fields) == len(published), fields
    rows = list(reader)
    assert [int(row['year']) for row in rows] == list(range(1978, 2026))
    for row in rows:
        year = row['year']
        entry = series[year]
        expected = {'year': year, **entry}
        if int(year) <= 2023:
            population = official['populationBenchmarks']['years'][year]
            expected.update(population=population['total'], urban=population['urban'], rural=population['rural'],
                            populationSource='yearbook-2024-table-2-1')
        else:
            expected['populationSource'] = 'annual-communique'
        assert None not in row, year
        for key in fields:
            value = expected.get(key)
            if isinstance(value, (int, float)):
                assert row[key] and float(row[key]) == value, (year, key, row[key], value)
            else:
                assert row[key] == ('' if value is None else value), (year, key, row[key], value)
    return len(rows), len(fields), len(raw)


def main(url):
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True)
        page = browser.new_page(locale='zh-CN', viewport={'width': 1280, 'height': 950}, accept_downloads=True)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(f'{url}#region=CHN&year=2025', wait_until='domcontentloaded', timeout=60000)
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
        inspector = page.locator('#inspector')
        section = inspector.locator('[data-china-official]')
        details = section.locator('details.atlas-extra')
        data_url = page.evaluate('new URL("data/china-official.json", document.baseURI).href')
        response = page.request.get(data_url)
        assert response.ok, response.status
        official = response.json()
        pop = official['populationBenchmarks']

        def jump(year):
            page.locator('#year-jump').fill(str(year))
            page.locator('#year-jump').press('Enter')
            expect(page.locator('#year-label')).to_have_text(str(year))

        def check_population(total, urban, rural):
            for label, value in [('年末全国人口', total), ('城镇常住人口', urban), ('乡村常住人口', rural)]:
                row = section.locator('.detail-list > div').filter(has=page.get_by_text(label, exact=True))
                expect(row.locator('.row-value')).to_have_text(f'{value:,} 万人')

        def check_spark(selector, point_count, caption):
            figure = section.locator(selector)
            expect(figure.locator('svg')).to_be_visible()
            path = figure.locator('.spark-line').get_attribute('d')
            assert path.startswith('M') and path.count('L') == point_count - 1, path[:80]
            expect(figure.locator('figcaption')).to_contain_text(caption)

        expect(section).to_contain_text('1,401,879')
        check_population(140489, 95380, 45109)
        expect(details.locator('summary')).to_have_text('年度指标 · 2025')
        details.locator('summary').press('Enter')
        expect(details).to_have_attribute('open', '')
        for value in ('99,665', '1,393,700', '184,413', '71,488', '454,685', '501,202', '39,262', '43,377',
                      '67.89%', '56,502', '24,456', '730,876', '299,108', '298,750', '65,035', '4.1%',
                      '2.8%', '5.63‰', '8.04‰', '-2.41‰', '城镇调查失业率', '61.7 亿吨标准煤', '51.4%', '30.4%'):
            expect(details).to_contain_text(value)
        expect(section).to_contain_text('表 2-1')
        check_spark('[data-china-series]', len(official['series']), '对数刻度')
        pop_years = set(pop['years']) | {y for y, entry in official['series'].items() if 'population' in entry}
        check_spark('[data-china-population]', len(pop_years), '万人')
        rows, columns, size = check_download(page, official)

        for year in [2024, 2023, 1978]:
            jump(year)
            entry = official['series'][str(year)]
            expect(section).to_contain_text(f'{entry["gdp"]:,} 亿元人民币')
            expect(section.locator(f'a[href="{entry["url"]}"]')).to_be_visible()
            expect(details).to_have_count(0)
            if year == 2024:
                check_population(140828, 94350, 46478)
            else:
                values = pop['years'][str(year)]
                check_population(values['total'], values['urban'], values['rural'])
                expect(section.get_by_role('link', name=pop['source'], exact=False)).to_have_attribute('href', pop['url'])

        for year in [1960, 1965, *range(1970, 1978)]:
            jump(year)
            values = pop['years'][str(year)]
            check_population(values['total'], values['urban'], values['rural'])
            expect(section).to_contain_text(f'{year} 年 · GDP · 无数据')
            expect(section.get_by_role('link', name=pop['source'], exact=False)).to_have_attribute('href', pop['url'])
            expect(details).to_have_count(0)
            expect(inspector.locator('.atlas-stats')).to_contain_text(f'{year} · 世界银行')
        for year in [1961, 1969]:
            jump(year)
            expect(inspector).to_contain_text(f'{year} 年暂无官方口径')
            expect(section).to_have_count(0)
            expect(inspector.locator('.atlas-stats')).to_contain_text(f'{year} · 世界银行')

        for lang, label, value, missing, summary in [
            ('zh-TW', '年末全國人口', '662,070,000 人', '1960 年 · GDP · 無資料', '年度指標 · 2025'),
            ('en', 'Year-end national population', '662,070,000 people', '1960 · GDP · No data', 'Annual indicators · 2025'),
        ]:
            page.goto(f'{url}?lang={lang}#region=CHN&year=1960', wait_until='domcontentloaded', timeout=60000)
            expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
            expect(section).to_contain_text(label)
            expect(section).to_contain_text(value)
            expect(section).to_contain_text(missing)
            expect(section.locator(f'a[href="{pop["url"]}"]')).to_contain_text('2-1')
            jump(2025)
            expect(details.locator('summary')).to_have_text(summary)
        assert not errors, errors[:3]
        print(f'Chrome {browser.version}: verified {rows} GDP years × {columns} CSV columns ({size:,} bytes), '
              '10 population-only years, gaps, sources and localized controls.')
        browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
