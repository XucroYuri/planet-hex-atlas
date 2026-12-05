# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check system appearance, contrast and live workbench state in a real browser."""
import argparse
import re

from playwright.sync_api import expect, sync_playwright


ROOTS = {'scenario': '.oa-scenario', 'council': '.oa-council', 'explorer': '.orbis-explorer'}
PAPER = {'light': 'rgb(250, 249, 240)', 'dark': 'rgb(16, 36, 43)'}


def style(node, prop):
    return node.first.evaluate('(el, prop) => getComputedStyle(el).getPropertyValue(prop)', prop)


def rgb(color):
    match = re.fullmatch(r'rgb\((\d+), (\d+), (\d+)\)', color)
    assert match, f'Expected an opaque color, got {color}'
    return [int(channel) / 255 for channel in match.groups()]


def luminance(channels):
    linear = [c / 12.92 if c <= .04045 else ((c + .055) / 1.055) ** 2.4 for c in channels]
    return sum(value * weight for value, weight in zip(linear, (.2126, .7152, .0722)))


def contrast(node, surface, prop='color', minimum=4.5, opacity=1):
    foreground = rgb(style(node, prop))
    background = rgb(style(surface, 'background-color'))
    painted = [opacity * fg + (1 - opacity) * bg for fg, bg in zip(foreground, background)]
    low, high = sorted((luminance(painted), luminance(background)))
    ratio = (high + .05) / (low + .05)
    assert ratio >= minimum, f'{node} {prop} on {surface}: {ratio:.2f} < {minimum}'
    return round(ratio, 2)


def appearance(page, root, scheme):
    page.emulate_media(color_scheme=scheme)
    expect(root).to_have_css('color-scheme', scheme)
    expect(root).to_have_css('background-color', PAPER[scheme])


def dimensions(root):
    sizes = root.evaluate('''el => {
      const controls = [...el.querySelectorAll('button, input, select, summary')]
        .filter(node => node.getClientRects().length).map(node => node.getBoundingClientRect());
      const dialog = el.closest('dialog');
      return {width: el.clientWidth, overflow: Math.max(el.scrollWidth - el.clientWidth,
        dialog.scrollWidth - dialog.clientWidth, document.documentElement.scrollWidth - innerWidth),
        minWidth: Math.min(...controls.map(r => r.width)), minHeight: Math.min(...controls.map(r => r.height))};
    }''')
    assert sizes['overflow'] <= 1 and min(sizes['minWidth'], sizes['minHeight']) >= 44, sizes
    return f"{sizes['width']}px, targets ≥{sizes['minWidth']:.1f}×{sizes['minHeight']:g}px"


def focus_contrast(node, surface):
    expect(node).to_be_focused()
    assert node.evaluate('el => el.matches(":focus-visible")')
    assert style(node, 'outline-style') == 'solid' and float(style(node, 'outline-width')[:-2]) >= 2
    return contrast(node, surface, 'outline-color', 3)


def undo_across_switch(page, root):
    reset = root.locator('button[data-action="reset"]')
    undo = root.locator('button[data-action="undo"]')
    reset.press('Enter')
    expect(undo).to_be_visible()
    expect(undo).to_be_focused()
    appearance(page, root, 'light')
    expect(undo).to_be_focused()
    page.keyboard.press('Enter')
    expect(undo).to_be_hidden()
    expect(reset).to_be_focused()


def check_scenario(page, root):
    timeline = root.locator('[name="timeline"]')
    floor = root.locator('[name="forest-floor"]')
    advance = root.locator('.oas-primary')
    panel = root.locator('.oas-panel').first
    plot = root.locator('.oas-chart').first
    curves = plot.locator('.oas-curve')
    root.locator('[data-advance="10"]').click()
    timeline.fill('3')
    floor.fill('101')
    paths = curves.evaluate_all('els => els.map(el => el.getAttribute("d"))')
    assert len(paths) == 3 and all('L' in path for path in paths)
    for scheme in ('light', 'dark'):
        appearance(page, root, scheme)
        expect(timeline).to_have_value('3')
        expect(timeline).to_have_attribute('max', '10')
        expect(floor).to_have_value('101')
        expect(floor).to_have_attribute('aria-invalid', 'true')
        expect(advance).to_be_disabled()
        error = root.locator('[data-role="floor-error"]')
        assert error.inner_text() and style(floor, 'border-inline-start-color') == style(error, 'color')
        assert curves.evaluate_all('els => els.map(el => el.getAttribute("d"))') == paths
        colors = [style(curve, 'stroke') for curve in curves.all()]
        assert len(set(colors)) == 3 and len({style(c, 'stroke-dasharray') for c in curves.all()}) == 3
        assert colors == [style(mark, 'border-block-start-color') for mark in root.locator('.oas-line-mark').all()]
        ratios = dict(text=contrast(root, root), note=contrast(root.locator('.oas-context'), panel),
                      error=contrast(error, panel), disabled=contrast(advance, advance),
                      focus=focus_contrast(floor, panel), series=[contrast(c, plot, 'stroke', 3) for c in curves.all()])
        if scheme == 'dark':
            ratios['control'] = contrast(root.locator('[name="year"]'), panel, 'border-color', 3)
        print('scenario', scheme, dimensions(root), ratios)
    undo_across_switch(page, root)
    expect(timeline).to_have_value('3')
    expect(timeline).to_have_attribute('max', '10')
    expect(floor).to_have_value('101')


def check_council(page, root):
    policy = root.locator('[name="policy-a"]')
    record = root.locator('[name="record"]')
    advance = root.locator('[data-action="advance"]')
    replay = root.locator('pre')
    sheet = root.locator('.council-sheet').first
    disabled = root.locator('button[type="submit"]')
    policy.select_option('survey')
    advance.click()
    root.locator('[name="policy-b"]').select_option('hold')
    advance.click()
    record.select_option('1')
    root.locator('summary').press('Enter')
    page.keyboard.press('Tab')
    log = replay.inner_text()
    for scheme in ('light', 'dark'):
        appearance(page, root, scheme)
        expect(record).to_have_value('1')
        expect(policy).to_have_value('survey')
        expect(disabled).to_be_disabled()
        assert replay.inner_text() == log
        ratios = dict(header=contrast(root.locator('.council-clock'), root.locator('.council-header')),
                      note=contrast(root.locator('.council-note'), sheet), focus=focus_contrast(replay, sheet))
        for status in ('passed', 'blocked'):
            ratios[status] = contrast(root.locator(f'.council-result[data-result="{status}"]'), sheet)
        meters = root.locator('.council-goal').first.locator('meter').all()
        assert len(meters) == 2 and style(meters[0], 'accent-color') != style(meters[1], 'accent-color')
        ratios['meters'] = [contrast(m, root.locator('.council-origin-data > div'), 'accent-color', 3) for m in meters]
        if scheme == 'dark':
            ratios['disabled'] = contrast(disabled, disabled)
            ratios['control'] = contrast(policy, sheet, 'border-color', 3)
        print('council', scheme, dimensions(root), ratios)
    undo_across_switch(page, root)
    expect(record).to_have_value('1')
    expect(policy).to_have_value('survey')
    assert replay.inner_text() == log


def check_explorer(page, root):
    year = root.locator('.oe-controls select').nth(2)
    primary, comparison = root.locator('.oe-history-controls select').all()[1:]
    table = root.locator('.oe-data .oe-table-scroll')
    selected = table.locator('.oe-country[aria-pressed="true"]')
    plot = root.locator('.oe-history .oe-plot')
    year.select_option('2019')
    primary.select_option('CHN')
    comparison.select_option('USA')
    table.locator('.oe-sort').first.click()
    root.locator('.oe-history summary').press('Enter')
    selected.focus()
    page.keyboard.press('Tab')
    page.keyboard.press('Shift+Tab')
    top = table.evaluate('el => el.scrollTop')
    rows = table.locator('tbody tr').count()
    assert top > 0 and rows > 100
    for scheme in ('light', 'dark', 'light'):
        appearance(page, root, scheme)
        expect(year).to_have_value('2019')
        expect(primary).to_have_value('CHN')
        expect(comparison).to_have_value('USA')
        expect(table.locator('th[aria-sort]')).to_have_attribute('aria-sort', 'ascending')
        expect(root.locator('.oe-history details')).to_have_attribute('open', '')
        assert table.evaluate('el => el.scrollTop') == top
        table_size = table.evaluate('''el => {
          const header = el.querySelector('thead th').getBoundingClientRect();
          const focused = el.querySelector('[aria-pressed="true"]').getBoundingClientRect();
          const box = el.getBoundingClientRect();
          return {width: el.clientWidth, height: el.clientHeight, content: el.scrollHeight,
            sticky: Math.abs(header.top - box.top - el.clientTop) <= 1,
            visibleFocus: focused.top >= header.bottom - 1 && focused.bottom <= box.bottom + 1};
        }''')
        assert table_size['sticky'] and table_size['visibleFocus'], table_size
        trends = plot.locator('.oe-trend').all()
        assert len(trends) == 2 and style(trends[0], 'stroke-dasharray') != style(trends[1], 'stroke-dasharray')
        assert style(trends[0], 'stroke') != style(trends[1], 'stroke')
        point = root.locator('.oe-dot:not(.oe-compare-dot):not(.oe-selected-dot)').first
        header = table.locator('thead th').first
        ratios = dict(header=contrast(table.locator('.oe-sort'), header), selected=contrast(selected, selected),
                      focus=focus_contrast(selected, selected), series=[contrast(t, plot, 'stroke', 3) for t in trends],
                      point=contrast(point, root.locator('.oe-scatter .oe-plot'), 'fill', 3, float(style(point, 'fill-opacity'))))
        if scheme == 'dark':
            expect(selected).to_have_css('background-color', 'rgb(40, 86, 79)')
            expect(root.locator('.oe-current-year')).to_have_css('background-color', 'rgb(40, 86, 79)')
            ratios['control'] = contrast(year, root, 'border-color', 3)
        print('explorer', scheme, dimensions(root), f"{rows} rows, {table_size['width']}×{table_size['height']} of {table_size['content']}px", ratios)


def check_standalone(page, url, assets):
    fixture = url + '__standalone_workbenches__'
    page.route(fixture, lambda route: route.fulfill(content_type='text/html', body='<!doctype html><body></body>'))
    page.goto(fixture)
    page.evaluate('''async base => {
      const country = {id: 'CHN', name: 'China', zh: '中国', continent: 'Asia'};
      const ctx = {country, countries: [country], years: [2020], year: 2020,
        metrics: [{id: 'life', name: 'Life expectancy'}], value: () => 72};
      for (const [name, method] of [['scenario', 'renderScenario'], ['council', 'renderCouncil'], ['explorer', 'renderExplorer']]) {
        const module = await import(new URL(`js/${name}.js`, base));
        const host = document.createElement('main');
        document.body.append(host);
        module[method](host, ctx);
      }
    }''', assets)
    assert style(page.locator('html'), '--paper') == ''
    explorer = page.locator(ROOTS['explorer'])
    comparison = explorer.locator('.oe-history-controls select').last
    for scheme in ('dark', 'light'):
        for selector in ROOTS.values():
            appearance(page, page.locator(selector), scheme)
        expect(comparison).to_be_disabled()
        if scheme == 'dark':
            contrast(comparison, comparison)
    page.emulate_media(media='print', color_scheme='dark')
    for selector in ROOTS.values():
        expect(page.locator(selector)).to_have_css('background-color', PAPER['light'])
    print('Standalone module styles loaded and followed system changes. Print retained the light surfaces.')


def main(url, engine):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel='chrome') if engine == 'chrome' else playwright.firefox.launch()
        print(f'{engine} {browser.version}')
        errors = []
        for width, height, lang in [(1280, 900, 'en'), (375, 812, 'ar')]:
            print(f'{width}×{height} {lang}')
            with browser.new_context(viewport={'width': width, 'height': height}, locale=lang,
                                     color_scheme='light', reduced_motion='reduce', service_workers='block') as context:
                for mode, check in [('scenario', check_scenario), ('council', check_council), ('explorer', check_explorer)]:
                    page = context.new_page()
                    page.on('pageerror', lambda error: errors.append(str(error)))
                    page.goto(f'{url}?lang={lang}#mode={mode}&region=CHN&year=2020')
                    root = page.locator(ROOTS[mode])
                    expect(root).to_be_visible(timeout=60000)
                    expect(root).to_have_css('direction', 'rtl' if lang == 'ar' else 'ltr')
                    check(page, root)
                    assets = page.evaluate('document.baseURI')
                    page.close()
        page = browser.new_page(service_workers='block')
        page.on('pageerror', lambda error: errors.append(str(error)))
        check_standalone(page, url, assets)
        assert not errors, errors
        browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--browser', choices=('chrome', 'firefox'), default='chrome')
    args = parser.parse_args()
    main(args.url.rstrip('/') + '/', args.browser)
