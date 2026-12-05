# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check system theme changes on the research charts in real Chrome."""
import argparse
import hashlib
import re

from playwright.sync_api import expect, sync_playwright


# Sample the actual backing store against the legend, date labels and grid. Exclude
# the left axis when looking for price/volume so its labels cannot pass for data.
BITMAP = '''canvas => {
    const fig = canvas.closest('figure');
    const legend = role => getComputedStyle(fig.querySelector('.market-legend-' + role), '::before').backgroundColor;
    const colors = [legend('price'), legend('volume'), getComputedStyle(fig.querySelector('figcaption')).color,
                    getComputedStyle(fig).borderTopColor];
    const {width, height} = canvas;
    const bytes = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    const painted = colors.map((color, role) => {
        const [r, g, b] = color.match(/\\d+/g).map(Number);
        for (let i = 0; i < bytes.length; i += 4) {
            if (bytes[i + 3] < 90 || (role < 2 && i / 4 % width < width / 4)) continue;
            if (Math.abs(bytes[i] - r) <= 2 && Math.abs(bytes[i + 1] - g) <= 2 && Math.abs(bytes[i + 2] - b) <= 2) return true;
        }
        return false;
    });
    return {colors, painted, surface: getComputedStyle(fig).backgroundColor,
            size: [canvas.clientWidth, canvas.clientHeight, width, height], png: canvas.toDataURL()};
}'''


def contrast(ink, paper, minimum=4.5):
    def luminance(color):
        rgb = [int(value) / 255 for value in re.findall(r'\d+', color)[:3]]
        linear = [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in rgb]
        return sum(x * w for x, w in zip(linear, (0.2126, 0.7152, 0.0722), strict=True))

    lo, hi = sorted((luminance(ink), luminance(paper)))
    assert (hi + 0.05) / (lo + 0.05) >= minimum, (ink, paper, minimum)


def style(page, selector, prop):
    return page.locator(selector).first.evaluate('(node, prop) => getComputedStyle(node)[prop]', prop)


def tab(page, mode):
    page.locator(f'.research-tabs [data-mode="{mode}"]').click()


def settle(page):
    page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')


def bitmap(page):
    settle(page)
    data = page.locator('.market-figure canvas').evaluate(BITMAP)
    assert all(data['painted']), (data['colors'], data['painted'])
    assert len(set(data['colors'])) == 4, data['colors']
    for color in data['colors'][:3]:
        contrast(color, data['surface'])
    return data['size'], hashlib.sha256(data['png'].encode()).digest()


def listener_count(cdp):
    result = cdp.send('Runtime.evaluate', {
        'expression': 'window.schemeQueries.reduce((n, q) => n + (getEventListeners(q).change?.length ?? 0), 0)',
        'includeCommandLineAPI': True, 'returnByValue': True,
    })
    return result['result']['value']


def check_history_space(page):
    page.locator('[name=history-region]').select_option('USA')
    page.locator('[name=history-metric]').select_option('census')
    observed = 'rect.hl-observed:not(.hl-selected)'
    expect(page.locator(observed).first).to_be_visible()
    inks = [style(page, observed, 'fill'), style(page, 'circle.hl-fit-mark', 'stroke'),
            style(page, 'path.hl-baseline-mark', 'stroke')]
    assert len(set(inks)) == 3, inks
    paper = style(page, '.hl-chart', 'backgroundColor')
    for color in inks:
        contrast(color, paper, 3)
    contrast(style(page, '.hl-chart text', 'fill'), paper)

    tab(page, 'space')
    inks = [style(page, selector, 'fill') for selector in ('.space-object.planet circle', '.space-object.probe path', '.space-sun')]
    assert len(set(inks)) == 3, inks
    for color in inks:
        contrast(color, style(page, '.space-plot', 'backgroundColor'), 3)
    assert style(page, '.space-selected', 'fill') == 'none'
    assert style(page, '.space-trail', 'strokeDasharray') != 'none'
    contrast(style(page, '.space-grid text', 'fill'), style(page, '.space-plot', 'backgroundColor'))


def check_markets(page, cdp, baseline):
    page.emulate_media(color_scheme='light')
    tab(page, 'markets')
    expect(page.locator('.market-security h3')).to_contain_text('2330')
    search = page.get_by_role('searchbox')
    search.fill('2317')
    search.press('Enter')
    expect(page.locator('.market-security h3')).to_contain_text('2317')
    page.get_by_role('button', name='Next', exact=True).click()
    current_page = page.locator('.market-pages span').inner_text()
    light = bitmap(page)
    page.emulate_media(color_scheme='dark')
    dark = bitmap(page)
    assert dark[0] == light[0] and dark[1] != light[1]
    expect(page.locator('.market-pages span')).to_have_text(current_page)
    active = '.market-sources [aria-pressed=true]'
    contrast(style(page, active, 'color'), style(page, active, 'backgroundColor'))
    contrast(style(page, active, 'borderTopColor'), style(page, active, 'backgroundColor'), 3)
    page.emulate_media(color_scheme='light')
    assert bitmap(page) == light

    page.get_by_role('button', name='Local A-shares').click()
    csv = ('code,name,date,open,high,low,close,volume,value\n'
           'sz000001,Local,2024-01-02,4,6,3,5,20,100\n'
           'sz000001,Local,2024-01-03,5,7,4,6,50,300\n')
    page.locator('.oa-markets input[type=file]').set_input_files({'name': 'quotes.csv', 'mimeType': 'text/csv', 'buffer': csv.encode()})
    expect(page.locator('.market-security h3')).to_contain_text('sz000001')
    local = bitmap(page)
    tab(page, 'coverage')
    page.emulate_media(color_scheme='dark')
    expect(page.locator('.coverage-summary thead th').first).to_be_visible()
    for cell in ('.coverage-summary thead th', '.coverage-summary caption'):
        surface = cell if 'thead' in cell else '.coverage-summary .table-scroll'
        contrast(style(page, cell, 'color'), style(page, surface, 'backgroundColor'))
    hidden = page.locator('.market-figure canvas')
    assert hidden.evaluate('c => c.clientWidth') == 0
    assert hashlib.sha256(hidden.evaluate('c => c.toDataURL()').encode()).digest() == local[1]
    tab(page, 'markets')
    expect(page.locator('.market-security h3')).to_contain_text('sz000001')
    size, image = bitmap(page)
    assert size == local[0] and image != local[1]
    page.emulate_media(color_scheme='light')
    assert bitmap(page) == local
    assert listener_count(cdp) == baseline + 1
    page.keyboard.press('Escape')
    expect(hidden).to_have_count(0)
    assert listener_count(cdp) == baseline


def main(url):
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True)
        page = browser.new_page(locale='en', color_scheme='dark', reduced_motion='reduce', service_workers='block')
        page.add_init_script('''window.schemeQueries = [];
            const match = window.matchMedia.bind(window);
            window.matchMedia = query => {
                const list = match(query);
                if (list.media.includes('prefers-color-scheme')) window.schemeQueries.push(list);
                return list;
            };''')
        page.goto(f'{url.rstrip("/")}/?lang=en#mode=history', wait_until='domcontentloaded')
        check_history_space(page)
        cdp = page.context.new_cdp_session(page)
        check_markets(page, cdp, listener_count(cdp))
        print(f'Chrome {browser.version} passed research colors, same-size market redraws and listener cleanup.')
        browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url)
