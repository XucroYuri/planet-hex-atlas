# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check disclosure, keyboard focus and scroll across live profile updates."""
import argparse
import asyncio
from functools import partial
import re

from playwright.async_api import Error, async_playwright, expect


CHINA = 'region=CHN'
SHANGHAI = 'city=1796236'
DISCLOSURE = '#inspector [data-china-official] details.atlas-extra'
SUMMARY = DISCLOSURE + ' > summary'
LENS_VALUE = '#inspector > .detail-list .row-value'
ANNUAL_LOADING = '观测数据加载中'
CHINA_INCOME_2025 = '1.4万 美元/人'


class HeldAsset:
    """Pause one browser request, then deliver the site's real response."""

    def __init__(self, page, asset):
        self.page = page
        self.pattern = f'**/data/{asset}'
        self.arrived = asyncio.Event()
        self.release = asyncio.Event()

    async def __aenter__(self):
        async def pause(route):
            self.arrived.set()
            await self.release.wait()
            await route.continue_()

        await self.page.route(self.pattern, pause)
        return self

    async def __aexit__(self, *_):
        self.release.set()

    async def wait(self):
        try:
            await asyncio.wait_for(self.arrived.wait(), timeout=10)
        except TimeoutError:
            raise AssertionError(f'Browser never requested {self.pattern}') from None

    async def finish(self):
        async with self.page.expect_response(self.pattern) as pending:
            self.release.set()
        response = await pending.value
        assert response.ok, f'{response.url}: HTTP {response.status}'


async def open_profile(page, url, place=CHINA, year=2025, lens='terrain'):
    await page.goto(f'{url}?lang=zh-CN#{place}&year={year}&lens={lens}', wait_until='domcontentloaded')
    await expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
    await expect(page.locator('#inspector h1')).to_have_text('中国' if place == CHINA else '上海')


async def change_lens(page, lens):
    await page.locator('#lens-button').click()
    option = page.locator(f'#lens-panel [data-lens="{lens}"]')
    await option.click()
    await expect(option).to_have_attribute('aria-pressed', 'true')
    await expect(page.locator('#lens-button')).to_be_focused()


async def change_year(page, year):
    jump = page.locator('#year-jump')
    await jump.fill(str(year))
    await jump.press('Enter')
    await expect(page.locator('#year-label')).to_have_text(str(year))


async def scroll_position(page):
    return await page.evaluate('''() => new Promise(resolve => requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            const profile = document.querySelector('#inspector');
            resolve([profile.scrollTop, scrollY, profile.getBoundingClientRect().top + scrollY]);
        });
    }))''')


async def keep_scroll(page, before, annual_layout_changed=False):
    after = await scroll_position(page)
    panel_delta = after[0] - before[0]
    page_delta = after[1] - before[1]
    # Removing the loading row can move the entire profile on narrow viewports.
    layout_delta = after[2] - before[2] if annual_layout_changed and before[1] > 0 else 0
    assert abs(panel_delta) <= 2 and min(abs(page_delta), abs(page_delta - layout_delta)) <= 2, (
        f'Profile and page scroll moved from {before[:2]} to {after[:2]} (profile offset change {layout_delta}px)'
    )


async def scroll_at_control(page, control):
    await control.evaluate("el => el.scrollIntoView({block: 'start', behavior: 'instant'})")
    before = await scroll_position(page)
    scroll_area = 0 if page.viewport_size['width'] > 700 else 1
    assert before[scroll_area] > 0, f'Expected nonzero scroll before the refresh, got {before}'
    return before


async def choose_country(page, query, code):
    await page.locator('#launch-search').click()
    overlay = page.locator('#overlay')
    await overlay.locator('input').fill(query)
    await overlay.locator(f'[data-action="search-country"][data-value="{code}"]').click()
    await expect(overlay).to_have_js_property('open', False)


async def check_disclosure(page, url):
    await open_profile(page, url)
    heading = page.locator('#inspector h1')
    disclosure, summary = page.locator(DISCLOSURE), page.locator(SUMMARY)
    await expect(summary).to_have_text('年度指标 · 2025')
    await expect(disclosure).to_have_js_property('open', False)
    await summary.press('Enter')
    await expect(disclosure).to_have_js_property('open', True)
    await expect(disclosure.get_by_text('人均国内生产总值', exact=True)).to_be_visible()
    await change_lens(page, 'income')
    await expect(page.locator(LENS_VALUE)).to_have_text(CHINA_INCOME_2025)
    await expect(summary).to_have_text('年度指标 · 2025')
    await expect(disclosure).to_have_js_property('open', True)
    await expect(disclosure).to_contain_text('99,665')

    await summary.press('Enter')
    await expect(disclosure).to_have_js_property('open', False)
    await change_lens(page, 'life')
    await expect(page.locator(LENS_VALUE)).to_have_text('无数据')
    await expect(disclosure).to_have_js_property('open', False)

    await summary.press('Enter')
    await change_year(page, 2024)
    await expect(page.locator(LENS_VALUE)).to_have_text('78.02 岁')
    await expect(disclosure).to_have_count(0)
    await change_year(page, 2025)
    await expect(page.locator(LENS_VALUE)).to_have_text('无数据')
    await expect(disclosure).to_have_js_property('open', True)

    await choose_country(page, '日本', 'JPN')
    await expect(heading).to_have_text('日本')
    await expect(disclosure).to_have_count(0)
    await choose_country(page, '中国', 'CHN')
    await expect(heading).to_have_text('中国')
    await expect(summary).to_have_text('年度指标 · 2025')
    await expect(disclosure).to_have_js_property('open', False)


async def start_annual_refresh(page, annual):
    await change_year(page, 2025)
    await annual.wait()
    await expect(page.locator(LENS_VALUE)).to_have_text(ANNUAL_LOADING)


async def finish_annual_refresh(page, annual):
    await annual.finish()
    await expect(page.locator(LENS_VALUE)).to_have_text(CHINA_INCOME_2025)


async def check_annual_focus(page, url, target):
    await open_profile(page, url, year=2024, lens='income')
    summary = page.locator(SUMMARY)
    async with HeldAsset(page, 'annual/2025.json') as annual:
        await start_annual_refresh(page, annual)
        if target == 'button':
            await page.locator('#inspector [data-action="scenario"]').focus()
            await page.keyboard.press('Tab')
            focused = page.locator('#inspector [data-action="advisors"]')
        else:
            await summary.press('Enter')
            await expect(summary).to_be_focused()
            focused = summary
        if target == 'outside':
            focused = page.locator('#lens-button')
            await focused.focus()
        await expect(focused).to_be_focused()
        before = await scroll_position(page) if target == 'outside' else await scroll_at_control(page, focused)
        await finish_annual_refresh(page, annual)
        await expect(focused).to_be_focused()
        await keep_scroll(page, before, annual_layout_changed=True)
        if target == 'summary':
            await expect(page.locator(DISCLOSURE)).to_have_js_property('open', True)
            await page.keyboard.press('Enter')
            await expect(page.locator(DISCLOSURE)).to_have_js_property('open', False)


async def check_city_focus(page, url, outside=False):
    async with HeldAsset(page, 'sites.json') as facilities:
        await open_profile(page, url, place=SHANGHAI)
        await facilities.wait()
        inspector = page.locator('#inspector')
        plants = inspector.locator('.stat').filter(has=page.get_by_text('邻近发电站', exact=True)).locator('.stat-value')
        await expect(plants).to_have_text('载入中')
        await inspector.locator('[data-action="show-sites"]').focus()
        await page.keyboard.press('Tab')
        focused = inspector.locator('[data-action="country"][data-value="CHN"]')
        await expect(focused).to_be_focused()
        if outside:
            focused = page.locator('#lens-button')
            await focused.focus()
        await expect(focused).to_be_focused()
        before = await scroll_position(page) if outside else await scroll_at_control(page, focused)
        await facilities.finish()
        await expect(plants).to_have_text(re.compile(r'^\d[\d,]*$'))
        await expect(inspector.locator('.districts')).to_be_visible()
        await expect(focused).to_be_focused()
        await keep_scroll(page, before)
        if not outside:
            await page.keyboard.press('Enter')
            await expect(inspector.locator('h1')).to_have_text('中国')


async def check_dialog(page, url, mode):
    await open_profile(page, url, year=2024, lens='income')
    dialog, close = page.locator('#overlay'), page.locator('#close-overlay')
    trigger = page.locator('#show-sources' if mode == 'sources' else '#inspector [data-action="advisors"]')
    async with HeldAsset(page, 'annual/2025.json') as annual, HeldAsset(page, 'observations.json') as history:
        await start_annual_refresh(page, annual)
        if mode == 'sources':
            await scroll_at_control(page, page.locator(SUMMARY))
        else:
            await scroll_at_control(page, trigger)
        await trigger.press('Enter')
        await expect(dialog).to_have_js_property('open', True)
        await expect(dialog).to_have_attribute('data-mode', mode)
        await expect(close).to_be_focused()
        if mode == 'advisors':
            await history.wait()
        before = await scroll_position(page)

        await finish_annual_refresh(page, annual)
        if mode == 'advisors':
            await history.finish()
        await expect(dialog.locator('.source-grid article').first).to_be_visible()
        await expect(close).to_be_focused()
        await keep_scroll(page, before, annual_layout_changed=True)
        before = await scroll_position(page)
        await page.keyboard.press('Escape')
        await expect(dialog).to_have_js_property('open', False)
        await expect(trigger).to_be_focused()
        await keep_scroll(page, before)


async def main(url, engine):
    cases = [
        (1280, 'China disclosure and place session', check_disclosure),
        (375, 'China disclosure and place session', check_disclosure),
        (1280, 'Annual reply with summary focus', partial(check_annual_focus, target='summary')),
        (375, 'Annual reply with profile action focus', partial(check_annual_focus, target='button')),
        (375, 'Annual reply with outside focus', partial(check_annual_focus, target='outside')),
        (375, 'City facilities reply with profile action focus', check_city_focus),
        (1280, 'City facilities reply with outside focus', partial(check_city_focus, outside=True)),
        (1280, 'Sources dialog and Escape', partial(check_dialog, mode='sources')),
        (375, 'Advisors dialog and Escape', partial(check_dialog, mode='advisors')),
    ]
    failures = 0
    async with async_playwright() as playwright:
        if engine == 'chrome':
            browser = await playwright.chromium.launch(channel='chrome', headless=True)
        else:
            browser = await playwright.firefox.launch(headless=True)
        try:
            print(f'{engine} {browser.version} · {url}', flush=True)
            for width, title, check in cases:
                context = await browser.new_context(viewport={'width': width, 'height': 812}, locale='zh-CN',
                                                    service_workers='block', reduced_motion='reduce')
                try:
                    page = await context.new_page()
                    errors = []
                    page.on('pageerror', lambda error: errors.append(str(error)))
                    await check(page, url)
                    assert not errors, errors[:3]
                except (AssertionError, Error) as error:
                    failures += 1
                    detail = str(error).split('\nCall log:', 1)[0].strip()
                    print(f'FAIL {width}px {title}\n{detail}', flush=True)
                else:
                    print(f'PASS {width}px {title}', flush=True)
                finally:
                    await context.close()
        finally:
            await browser.close()
    print(f'{len(cases) - failures}/{len(cases)} cases passed.', flush=True)
    return int(failures > 0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--browser', choices=['chrome', 'firefox'], default='chrome')
    args = parser.parse_args()
    raise SystemExit(asyncio.run(main(args.url.rstrip('/') + '/', args.browser)))
