# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check market ranges, exports and Canvas recovery through the shipped UI in Chrome.

uv run --no-project --with playwright python tests/market-cache.browser.py http://127.0.0.1:8000/
Add --artifacts DIR to save observed DOM, raw-pixel hashes, PNGs and downloaded CSVs.
"""

import argparse
import calendar
import codecs
import csv
import hashlib
import io
import json
from datetime import date, timedelta
from pathlib import Path
from urllib.parse import urljoin

from playwright.sync_api import expect, sync_playwright


COLUMNS = ['date', 'open', 'high', 'low', 'close', 'volume', 'value', 'pe', 'pb', 'dividendYield']
LOCAL_COLUMNS = ['previousClose', 'floatCap', 'totalCap']
VIEWPORT = {'width': 1400, 'height': 1000}
DOM = """root => {
    const get = s => root.querySelector(s);
    const all = s => [...root.querySelectorAll(s)];
    const text = s => get(s)?.textContent || '';
    const shown = s => get(s).getClientRects().length > 0;
    return {
        security: text('h3'), coverage: text('.market-coverage'), overview: text('.market-overview'),
        source: text('.market-sources [aria-pressed="true"]'), file: text('.market-file-name'),
        selected: get('select').value, credits: shown('.market-credits'), legend: text('figcaption'),
        bounds: all('input[type=date]').map(i => i.value),
        pressed: all('.market-periods [aria-pressed="true"]').map(b => b.textContent),
        closeDate: get('.market-close time')?.dateTime || '', close: text('.market-close strong'),
        status: shown('.market-history [role=status]') ? text('.market-history [role=status]') : '',
        chart: shown('.market-figure'), table: shown('.market-scroll'), pages: shown('.market-pages'),
        canExport: !get('.market-tools > button').disabled,
        page: shown('.market-pages') ? text('.market-pages span') : '',
        navigation: all('.market-pages button').map(b => !b.disabled),
        headers: shown('.market-scroll') ? all('thead th[scope=col]').map(th => th.textContent) : [],
        rows: shown('.market-scroll') ? all('tbody tr').map(tr => ({
            date: tr.querySelector('th[scope=row] time').dateTime,
            dateText: tr.querySelector('time').textContent,
            noTrade: !!tr.querySelector('.market-no-trade'),
            cells: [...tr.querySelectorAll('td')].map(td => td.textContent),
        })) : [],
    };
}"""
BITMAP = """async c => {
    const pixels = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let ink = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) ink++;
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', pixels));
    return {css: [c.clientWidth, c.clientHeight], backing: [c.width, c.height], dpr: devicePixelRatio,
            ink, sha256: [...hash].map(b => b.toString(16).padStart(2, '0')).join('')};
}"""


def settle(page):
    page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')


def open_panel(page):
    page.locator('[data-view="history"]').click()
    page.get_by_role('tab', name='证券日历', exact=True).click()
    expect(page.locator('.market-security h3')).to_contain_text('2330', timeout=30000)
    expect(page.locator('.market-figure canvas')).to_be_visible()
    page.evaluate('document.fonts.ready.then(() => true)')


def preset_start(first, last, months):
    end = date.fromisoformat(last)
    year, month = divmod(end.year * 12 + end.month - 1 - months, 12)
    day = min(end.day, calendar.monthrange(year, month + 1)[1])
    return max(first, date(year, month + 1, day).isoformat())


def adjacent_weekend(dates):
    sessions = set(dates)
    for value in dates[1:-1]:
        friday = date.fromisoformat(value)
        if friday.weekday() == 4:
            sat, sun, mon = [(friday + timedelta(days=n)).isoformat() for n in (1, 2, 3)]
            if sat not in sessions and sun not in sessions and mon in sessions:
                return sat, sun, mon
    raise AssertionError('The public data needs a Friday–Monday trading interval.')


def local_file(days, offset=0):
    security = {'code': 'sh600000', 'name': '本地,示例', 'currency': 'CNY'}
    rows = [dict(date=day, open=9+i+offset, high=12+i+offset, low=8+i+offset, close=11+i+offset,
                 volume=0 if i == 2 else (i+1)*100, value=(i+1)*1100, previousClose=10+i+offset,
                 floatCap=49000+i, totalCap=99000+i, pe=None, pb=None, dividendYield=None)
            for i, day in enumerate(days)]
    stream = io.StringIO(newline='')
    writer = csv.DictWriter(stream, fieldnames=[*security, *COLUMNS, *LOCAL_COLUMNS])
    writer.writeheader()
    for row in reversed(rows):
        writer.writerow({**security, **row})
    upload = {'name': 'local-market.csv', 'mimeType': 'text/csv', 'buffer': stream.getvalue().encode('utf-8-sig')}
    return security, rows, upload


def check_download(page, symbol, rows, local, output):
    with page.expect_download() as saved:
        page.get_by_role('button', name='导出 CSV', exact=True).click()
    download = saved.value
    filename = f"{symbol['code']}-{rows[0]['date']}-{rows[-1]['date']}.csv"
    assert download.suggested_filename == filename, download.suggested_filename
    assert download.failure() is None
    data = download.path().read_bytes()
    assert data.startswith(codecs.BOM_UTF8) and data.count(b'\r\n') == len(rows) + 1
    reader = csv.DictReader(io.StringIO(data.decode('utf-8-sig'), newline=''))
    metadata = ['code', 'name', 'currency']
    columns = COLUMNS + (LOCAL_COLUMNS if local else [])
    assert reader.fieldnames == metadata + columns + ([] if local else ['source', 'license']), reader.fieldnames
    for actual, expected in zip(reader, rows, strict=True):
        assert all(actual[key] == symbol[key] for key in metadata), actual
        assert actual['date'] == expected['date']
        for key in columns[1:]:
            value = expected[key]
            assert (actual[key] == '' if value is None else float(actual[key]) == value), (key, actual, expected)
        if not local:
            assert actual['source'].startswith(expected['date'][:4]) and 'Taiwan Stock Exchange' in actual['source']
            assert actual['license'] == 'https://data.gov.tw/license'
    if output:
        output.write_bytes(data)
    return {'filename': filename, 'rows': len(rows), 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}


def exercise(page, url, artifacts=None, *, require_cache=True):
    if artifacts:
        artifacts.mkdir(parents=True, exist_ok=True)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(url, wait_until='domcontentloaded')
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
    open_panel(page)
    root = page.locator('.oa-markets')
    canvas = root.locator('canvas')
    start, end = root.locator('input[type=date]').all()
    cdp = page.context.new_cdp_session(page)
    report = {}
    base = page.evaluate('document.baseURI')

    def public(path):
        response = page.request.get(urljoin(base, 'data/markets/' + path))
        assert response.ok, (response.url, response.status)
        return response.json()

    index = public('index.json')
    symbols = {symbol['code']: symbol for symbol in index['symbols']}

    def quotes(code):
        symbol = symbols[code]
        data = public(symbol['shard'])[code]
        return symbol, [dict(zip(index['fields'], row, strict=True)) for row in data]

    def click(label):
        root.get_by_role('button', name=label, exact=True).click()

    def select(code):
        field = root.locator('input[type=search]')
        field.fill(code)
        field.press('Enter')
        expect(root.locator('.market-security h3')).to_contain_text(code)
        expect(root.locator('.market-history')).to_be_visible()

    def check(name, symbol, records, bounds=None, preset=None, page_index=0, export=False, local=False):
        settle(page)
        view = root.evaluate(DOM)
        bounds = bounds if bounds is not None else (records[0]['date'], records[-1]['date'])
        lo, hi = bounds
        rows = [r for r in records if (not lo or r['date'] >= lo) and (not hi or r['date'] <= hi)]
        assert view['selected'] == symbol['code'] and symbol['name'] in view['security'], (name, view['security'])
        assert view['coverage'].startswith(symbol['currency']) and view['credits'] == (not local), name
        assert view['source'] == ('本地 A 股' if local else '台湾证交所'), (name, view['source'])
        assert view['bounds'] == list(bounds) and view['pressed'] == ([preset] if preset else []), (name, view['bounds'], view['pressed'])
        assert view['canExport'] == view['chart'] == view['table'] == bool(rows), name
        assert view['pages'] == (len(rows) > 25), name
        last_trade = next((r for r in reversed(rows) if r['close'] and r['close'] > 0 and r['volume'] != 0), None)
        assert view['closeDate'] == (last_trade['date'] if last_trade else ''), (name, view['closeDate'])
        if last_trade:
            assert float(view['close'].replace(',', '')) == last_trade['close'], (name, view['close'])
        else:
            assert view['close'] == '', (name, view['close'])
        offset = page_index * 25
        expected_rows = rows[::-1][offset:offset+25]
        assert [row['date'] for row in view['rows']] == [r['date'] for r in expected_rows], name
        observed = {'dom': view}
        if rows:
            assert not view['status'] and view['navigation'] == [offset > 0, offset + 25 < len(rows)], name
            if view['pages']:
                assert view['page'] == f'{offset+1:,}–{min(offset+25, len(rows)):,} 行，共 {len(rows):,} 行', (name, view['page'])
            columns = COLUMNS[1:] + (LOCAL_COLUMNS if local else [])
            assert len(view['headers']) == len(columns) + 1, name
            for actual, expected in zip(view['rows'], expected_rows, strict=True):
                assert actual['noTrade'] == (expected['volume'] == 0), (name, expected)
                for cell, key in zip(actual['cells'], columns, strict=True):
                    value = expected[key]
                    assert (cell == '—' if value is None else abs(float(cell.replace(',', '').removesuffix('%')) - value) < 0.000051), (name, key, cell, value)
            bitmap = canvas.evaluate(BITMAP)
            assert bitmap['ink'] > 0, (name, bitmap)
            assert bitmap['backing'] == [int(v * min(bitmap['dpr'], 2) + 0.5) for v in bitmap['css']], (name, bitmap)
            observed['canvas'] = bitmap
            if export:
                observed['download'] = check_download(page, symbol, rows, local, artifacts / f'{name}.csv' if artifacts else None)
        else:
            message = '起始日期须早于或等于结束日期。' if lo and hi and lo > hi else '此时间范围内没有记录。'
            assert view['status'] == message, (name, view['status'])
        if artifacts:
            target = root.locator('.market-figure' if rows else '.market-history [role=status]')
            target.screenshot(path=artifacts / f'{name}.png', animations='disabled')
        report[name] = observed
        return observed.get('canvas', {})

    def public_check(name, bounds=None, preset=None, **options):
        return check(name, main_symbol, main_rows, bounds, preset, **options)

    main_symbol, main_rows = quotes('2330')
    first, last = main_rows[0]['date'], main_rows[-1]['date']
    sat, sun, mon = adjacent_weekend([r['date'] for r in main_rows])
    full = public_check('all', preset='全部', export=True)
    for label, months in [('近一月', 1), ('近三月', 3), ('近一年', 12)]:
        click(label)
        lower = preset_start(first, last, months)
        chart = public_check(f'period-{months}', (lower, last), label, export=True)
        assert (chart == full) == (lower == first), (label, lower, first)

    click('全部')
    click('下一页')
    public_check('page-two', preset='全部', page_index=1, export=True)
    click('上一页')
    click('下一页')
    click('全部')
    assert public_check('same-preset-resets-page', preset='全部') == full
    previous_day = main_rows[-2]['date']
    end.fill(previous_day)
    assert public_check('trim-newest-session', (first, previous_day), export=True) != full
    end.fill(last)
    assert public_check('restore-newest-session', (first, last), export=True) == full
    start.fill(sat)
    weekend = public_check('saturday-from', (sat, last), export=True)
    mutations = root.evaluate_handle('''root => {
        const records = [];
        const observer = new MutationObserver(batch => records.push(...batch));
        observer.observe(root.querySelector('canvas'), {attributeFilter: ['width', 'height']});
        observer.observe(root.querySelector('tbody'), {childList: true});
        return () => {
            records.push(...observer.takeRecords());
            observer.disconnect();
            return records.map(record => record.attributeName || record.target.nodeName);
        };
    }''')
    start.fill(sun)
    assert public_check('equivalent-date', (sun, last), export=True) == weekend
    writes = mutations.evaluate('read => read()')
    mutations.dispose()
    report['equivalent-date']['canvas_and_table_writes'] = writes
    if require_cache:
        assert not writes, ('Equivalent weekend bounds should reuse the chart and table', writes)
    start.fill(sat)
    click('下一页')
    start.fill(sun)
    assert public_check('sunday-resets-page', (sun, last), export=True) == weekend
    end.fill(sun)
    public_check('empty-weekend', (sun, sun))
    start.fill(sat)
    public_check('empty-weekend-two-days', (sat, sun))
    start.fill(mon)
    public_check('reversed', (mon, sun))
    end.fill(mon)
    public_check('single-session', (mon, mon), export=True)
    start.fill('')
    public_check('open-start', ('', mon))
    early = (date.fromisoformat(first) - timedelta(days=1)).isoformat()
    end.fill(early)
    public_check('before-coverage', ('', early))
    start.fill(first)
    public_check('reversed-before-coverage', (first, early))
    start.fill('')
    public_check('before-coverage-restored', ('', early))
    end.fill('')
    assert public_check('open-both', ('', ''), export=True) == full
    start.fill(last)
    public_check('open-end', (last, ''), export=True)
    click('全部')

    for code in ('2317', '2330'):
        select(code)
        symbol, records = quotes(code)
        chart = check('select-' + code, symbol, records, preset='全部', export=True)
        assert (chart == full) == (code == '2330'), code
    # Change the selected dataset while retaining a TWSE page and a manual range.
    start.fill(sun)
    click('下一页')
    public_chart = public_check('public-before-import', (sun, last), page_index=1)
    click('本地 A 股')
    expect(root.locator('.market-history')).to_be_hidden()
    uploader = root.locator('input[type=file]')
    local_days = [r['date'] for r in main_rows[-3:]]
    for offset in (0, 40):
        symbol, local_rows, upload = local_file(local_days, offset)
        uploader.set_input_files(upload)
        expect(root.locator('.market-security h3')).to_contain_text(symbol['code'])
        expect(root.locator('.market-close strong')).to_have_text(str(local_rows[-2]['close']))
        local_chart = check(f'local-{offset}', symbol, local_rows, preset='全部', export=True, local=True)
        assert local_chart['sha256'] != full['sha256']
        if offset == 0:
            first_local_chart = local_chart
            click('台湾证交所')
            assert public_check('public-restored', (sun, last), page_index=1, export=True) == public_chart
            click('本地 A 股')
            assert check('local-restored', symbol, local_rows, preset='全部', local=True) == local_chart
        else:
            assert local_chart != first_local_chart
    start.fill(local_days[-1])
    check('local-no-trades', symbol, local_rows, (local_days[-1], local_days[-1]), local=True, export=True)
    click('台湾证交所')
    click('全部')

    previous = full
    colors = {'--market-line': '#321b87', '--market-teal': '#e0188c',
              '--market-copper': '#1489de', '--market-muted': '#8e1922'}
    for key, color in colors.items():
        root.evaluate('(r, [k,v]) => r.style.setProperty(k,v)', [key, color])
        click('全部')
        current = public_check('theme-' + key.removeprefix('--market-'), preset='全部')
        assert current['sha256'] != previous['sha256'], key
        previous = current
    root.evaluate('(r, keys) => keys.forEach(k => r.style.removeProperty(k))', list(colors))
    click('全部')
    assert public_check('theme-restored', preset='全部') == full

    page.set_viewport_size({'width': 420, 'height': VIEWPORT['height']})
    narrow = public_check('resize-width', preset='全部')
    assert narrow['css'][0] < 390 < full['css'][0], narrow
    canvas.evaluate("c => {c.style.height = '167px'}")
    shorter = public_check('resize-height', preset='全部')
    assert shorter['css'] == [narrow['css'][0], 167], shorter
    canvas.evaluate("c => {c.style.height = '0px'}")
    settle(page)
    click('全部')
    assert canvas.evaluate('c => c.clientHeight') == 0
    canvas.evaluate("c => c.style.removeProperty('height')")
    page.set_viewport_size(VIEWPORT)
    assert public_check('resize-restored', preset='全部') == full
    for ratio in (1.5, 2, 3, 1):
        cdp.send('Emulation.setDeviceMetricsOverride', {**VIEWPORT, 'deviceScaleFactor': ratio, 'mobile': False})
        page.wait_for_function('r => devicePixelRatio === r', arg=ratio)
        click('全部')
        scaled = public_check(f'dpr-{ratio}', preset='全部')
        assert scaled['css'] == full['css'] and scaled['dpr'] == ratio
    assert scaled == full

    click('近一月')
    page.locator('#close-overlay').click()
    expect(root).to_have_count(0)
    open_panel(page)
    assert public_check('reopened', preset='全部', export=True) == full
    # Reset Chrome's actual backing store without changing the CSS box, DPR or range.
    # The next user action must restore the same image, even if every input to the chart is unchanged.
    blank = canvas.evaluate('''c => { c.width = c.width;
        const p = c.getContext('2d').getImageData(0,0,c.width,c.height).data;
        return p.every((byte,i) => i % 4 !== 3 || byte === 0); }''')
    assert blank, 'Chrome did not clear the backing store'
    click('全部')
    settle(page)
    recovered = canvas.evaluate(BITMAP)
    report['backing-reset'] = {'cleared': blank, 'canvas': recovered, 'dom': root.evaluate(DOM)}
    if artifacts:
        root.locator('.market-figure').screenshot(path=artifacts / 'backing-reset.png', animations='disabled')
        (artifacts / 'observations.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    assert not errors, errors
    assert recovered == full, ('Clicking All after a native canvas reset should recover the chart', recovered, full)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--artifacts', type=Path)
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel='chrome', headless=True)
        page = browser.new_page(viewport=VIEWPORT, locale='zh-CN', timezone_id='UTC', service_workers='block')
        result = exercise(page, args.url.rstrip('/') + '/', args.artifacts)
        print(f'Chrome {browser.version}: {len(result)} market states and {sum("download" in state for state in result.values())} CSV downloads passed.')
        browser.close()


if __name__ == '__main__':
    main()
