# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Exercise annual playback in a real atlas with controlled network and timer delays."""
import argparse
import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
import re

from playwright.async_api import async_playwright, expect


BEAT = 540
FRAME = 32
TWO_BEATS = 2 * BEAT + FRAME
START = 2000
ARABIC_DIGITS = str.maketrans('0123456789', '٠١٢٣٤٥٦٧٨٩')
COPY = {
    'en': ('Loading observations', 'Load failed', 'Retry', r'\bpause\b', r'\b(?:play|replay|restart)\b'),
    'ar': ('جارٍ تحميل البيانات', 'تعذر التحميل', 'إعادة المحاولة', r'إيقاف', r'[\u0621-\u064a]'),
}


class Timeline:
    def __init__(self, page, url, lang):
        self.page = page
        self.url = url.rstrip('/') + '/'
        self.lang = lang
        self.loading_text, self.failed_text, retry, pause, playback = COPY[lang]
        self.pause_name = re.compile(pause, re.I)
        self.playback_name = re.compile(playback, re.I)
        self.slider = page.get_by_role('slider')
        self.jump = page.get_by_role('spinbutton')
        self.play = page.locator('#play-years')
        self.label = page.locator('#year-label')
        self.note = page.locator('#time-note')
        self.retry = page.get_by_role('button', name=retry, exact=True)
        self.legend = page.locator('#legend')
        self.classes = self.legend.locator('li')
        self.export = page.locator('#export-map')

    def link(self, year):
        return f'{self.url}?lang={self.lang}#lens=income&year={year}'

    def year_text(self, year):
        text = str(year)
        return text.translate(ARABIC_DIGITS) if self.lang == 'ar' else text

    async def open(self):
        now = datetime.now(timezone.utc)
        await self.page.clock.install(time=now)
        await self.page.goto(self.link(START), wait_until='domcontentloaded')
        await expect(self.page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=45000)
        await self.page.clock.pause_at(now + timedelta(minutes=2))
        html = self.page.locator('html')
        await expect(html).to_have_attribute('lang', self.lang)
        await expect(html).to_have_attribute('dir', 'rtl' if self.lang == 'ar' else 'ltr')
        await expect(html).to_have_css('color-scheme', 'dark')
        assert await self.page.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches")
        self.first = int(await self.slider.get_attribute('min'))
        self.last = int(await self.slider.get_attribute('max'))
        await self.loaded(START)
        await expect(self.play).to_have_accessible_name(self.playback_name)
        self.ordinary_play = await self.play.aria_snapshot()

    async def tick(self, ms):
        # run_for delivers each intervening timer and still leaves network responses real.
        await self.page.clock.run_for(ms)

    async def selected(self, year):
        await expect(self.slider).to_have_value(str(year))
        await expect(self.label).to_have_text(self.year_text(year))
        await expect(self.slider).to_have_attribute('aria-valuetext', re.compile(self.year_text(year)))

    async def loaded(self, year):
        await self.selected(year)
        await expect(self.legend).to_contain_text(self.year_text(year))
        await expect(self.classes.first).to_be_visible()
        await expect(self.export).to_be_enabled()
        await expect(self.retry).to_be_hidden()

    async def unavailable(self, year, reason):
        await self.selected(year)
        await expect(self.note).to_be_visible()
        await expect(self.note).to_contain_text(self.year_text(year))
        await expect(self.note).to_contain_text(reason)
        await expect(self.legend).to_contain_text(reason)
        await expect(self.classes).to_have_count(0)
        await expect(self.export).to_be_disabled()

    async def playing(self):
        await expect(self.play).to_have_accessible_name(self.pause_name)

    async def stopped(self):
        await expect(self.play).to_have_accessible_name(self.playback_name)
        await expect(self.play).not_to_have_accessible_name(self.pause_name)

    async def stayed_at(self, year, message):
        actual = await self.slider.input_value()
        assert actual == str(year), f'{message}: expected {year}, saw {actual}'
        await self.selected(year)

    async def map_pixels(self):
        await self.tick(FRAME)
        canvas = self.page.locator('#atlas-map')
        await expect(canvas).to_be_visible()
        # Sample the painted canvas so a legend-only change or a blank map fails.
        pixels = await canvas.evaluate('''canvas => {
            const {width, height} = canvas;
            const data = canvas.getContext('2d').getImageData(0, 0, width, height).data;
            const samples = [];
            for (let row = 1; row < 32; row++) {
                for (let col = 1; col < 32; col++) {
                    const index = 4 * (Math.floor(row * height / 32) * width + Math.floor(col * width / 32));
                    samples.push(`${data[index]},${data[index + 1]},${data[index + 2]}`);
                }
            }
            return samples;
        }''')
        assert len(set(pixels)) > 1, 'map canvas has no visible variation'
        return pixels


@asynccontextmanager
async def hold_year(page, year, *, status=200):
    first_request = asyncio.Event()
    permit_response = asyncio.Event()
    path = f'/annual/{year}.json'

    async def route_year(route):
        if not first_request.is_set():
            first_request.set()
            await permit_response.wait()
            if status == 404:
                await route.fulfill(status=404, body='')
                return
        await route.continue_()

    async def release():
        async with page.expect_response(lambda response: response.url.split('?')[0].endswith(path)) as got:
            permit_response.set()
        response = await got.value
        assert response.status == status, f'{year} returned HTTP {response.status}, expected {status}'
        await response.finished()

    await page.route(f'**{path}', route_year)
    try:
        yield first_request, release
    finally:
        permit_response.set()
        await page.unroute_all(behavior='wait')


async def replay_name(ui):
    await ui.slider.press('End')
    await ui.loaded(ui.last)
    name = await ui.play.aria_snapshot()
    assert name != ui.ordinary_play, f'loaded last year still offers the ordinary action: {name}'
    replay = re.compile(ui.year_text(ui.first))
    await expect(ui.play).to_have_accessible_name(replay)
    await ui.stopped()
    await ui.slider.press('ArrowLeft')
    await ui.loaded(ui.last - 1)
    await ui.play.press('Enter')
    await ui.playing()
    await ui.tick(BEAT + FRAME)
    await ui.loaded(ui.last)
    await ui.tick(TWO_BEATS)
    await ui.stayed_at(ui.last, 'playback did not stop at the loaded last year')
    await expect(ui.play).to_have_accessible_name(replay)
    await ui.stopped()


async def replay_retry(ui):
    async with hold_year(ui.page, ui.first, status=404) as (requested, release):
        await ui.slider.press('End')
        await ui.loaded(ui.last)
        await ui.play.click()
        await expect(ui.play).to_be_focused()
        await asyncio.wait_for(requested.wait(), timeout=10)
        await ui.unavailable(ui.first, ui.loading_text)
        await expect(ui.retry).to_be_hidden()
        await ui.playing()
        await ui.tick(BEAT)
        first_beat = await ui.slider.input_value()
        await ui.tick(BEAT + FRAME)
        second_beat = await ui.slider.input_value()
        if second_beat == str(ui.first):
            await ui.unavailable(ui.first, ui.loading_text)
        await release()
        after_404 = await ui.slider.input_value()
        assert first_beat == second_beat == str(ui.first), (
            f'pending {ui.first} showed {first_beat} at {BEAT} ms and {second_beat} at {TWO_BEATS} ms; '
            f'after HTTP 404: year {after_404}, retry visible={await ui.retry.is_visible()}'
        )
        await ui.unavailable(ui.first, ui.failed_text)
        await ui.stopped()
        await ui.tick(TWO_BEATS)
        await ui.stayed_at(ui.first, 'failed year kept playing')
        await expect(ui.retry).to_be_visible()
        await expect(ui.retry).to_be_enabled()
        assert await ui.page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        failed_map = await ui.map_pixels()
        async with ui.page.expect_response(f'**/annual/{ui.first}.json') as retried:
            await ui.retry.press('Enter')
        assert (await retried.value).ok, 'manual retry did not fetch the year successfully'
        await expect(ui.slider).to_be_focused()
        await ui.loaded(ui.first)
        assert await ui.map_pixels() != failed_map, 'successful retry did not repaint the annual map'
        await ui.tick(TWO_BEATS)
        await ui.stayed_at(ui.first, 'retry restarted playback')
        await expect(ui.slider).to_be_focused()
        await ui.stopped()


async def announce(ui):
    # A playing timeline keeps the year output live without queuing every redrawn profile.
    inspector = ui.page.locator('#inspector')
    await expect(inspector).to_have_attribute('aria-live', 'polite')
    await ui.play.press('Enter')
    await ui.playing()
    await expect(inspector).to_have_attribute('aria-live', 'off')
    await ui.play.press('Enter')
    await ui.stopped()
    await expect(inspector).to_have_attribute('aria-live', 'polite')


async def last_unloaded(ui):
    # Playing while the final year is still arriving must wait for it, then restart from the first year.
    async with hold_year(ui.page, ui.last) as (requested, release):
        await ui.jump.fill(str(ui.last))
        await ui.jump.press('Enter')
        await asyncio.wait_for(requested.wait(), timeout=10)
        await ui.play.click()
        await ui.playing()
        await release()
        await ui.loaded(ui.first)
        await ui.playing()
        await ui.tick(BEAT + FRAME)
        await ui.loaded(ui.first + 1)


async def next_pending(ui, requested):
    await ui.play.press('Space')
    await ui.playing()
    await ui.tick(BEAT + FRAME)
    await asyncio.wait_for(requested.wait(), timeout=10)
    await ui.unavailable(START + 1, ui.loading_text)


async def cold_dwell(ui):
    async with hold_year(ui.page, START + 1) as (requested, release):
        await next_pending(ui, requested)
        # Move the response well away from the original playback beat.
        await ui.tick(BEAT // 2)
        await release()
        await ui.loaded(START + 1)
        await ui.tick(BEAT - 1)
        await ui.stayed_at(START + 1, 'loaded observations were shown for less than one beat')
        await ui.tick(1 + FRAME)
        await ui.loaded(START + 2)
        await ui.playing()


async def warm_resume(ui):
    # Visit the next year once, leaving both the browser and atlas caches available.
    await ui.slider.press('ArrowRight')
    await ui.loaded(START + 1)
    await ui.slider.press('ArrowLeft')
    await ui.loaded(START)
    await ui.play.press('Enter')
    await ui.playing()
    await ui.tick(BEAT // 2)
    await ui.play.press('Space')
    await ui.stopped()
    await ui.tick(BEAT // 4)
    await ui.stayed_at(START, 'pause advanced a warm year')
    await ui.play.press('Enter')
    await ui.playing()
    await ui.tick(BEAT - 1)
    await ui.stayed_at(START, 'resume inherited an earlier beat')
    await ui.tick(1 + FRAME)
    await ui.loaded(START + 1)
    await expect(ui.play).to_be_focused()


async def interrupt(ui, action):
    pending_year = START + 1
    year = pending_year
    dialog = ui.page.get_by_role('dialog')
    sources = ui.page.locator('#show-sources')
    async with hold_year(ui.page, pending_year) as (requested, release):
        await next_pending(ui, requested)
        if action == 'pause':
            await ui.play.press('Space')
        elif action == 'type':
            await ui.jump.press('2')
            await expect(ui.jump).to_have_value('2')
        elif action == 'dialog':
            await sources.press('Enter')
            await expect(dialog).to_be_visible()
            await expect(dialog.locator('#close-overlay')).to_be_focused()
        elif action == 'link':
            year = START - 1
            document = await ui.page.evaluate('performance.timeOrigin')
            await ui.page.goto(ui.link(year))
            await ui.loaded(year)
            assert await ui.page.evaluate('performance.timeOrigin') == document, 'link reloaded the document'
        await release()
        await ui.loaded(year)
        await ui.tick(TWO_BEATS)
        await ui.stayed_at(year, f'{action} let an earlier playback callback advance the year')
        if action == 'dialog':
            await expect(dialog.locator('#close-overlay')).to_be_focused()
            await ui.page.keyboard.press('Escape')
            await expect(dialog).to_be_hidden()
            await expect(sources).to_be_focused()
            await ui.tick(TWO_BEATS)
            await ui.stayed_at(year, 'closing the dialog restarted playback')
        elif action == 'type':
            await expect(ui.jump).to_be_focused()
            await expect(ui.jump).to_have_value('2')
        elif action == 'pause':
            await expect(ui.play).to_be_focused()
        await ui.stopped()


CHECKS = {
    'replay-name': replay_name,
    'replay-retry': replay_retry,
    'cold-dwell': cold_dwell,
    'warm-resume': warm_resume,
    'announce': announce,
    'last-unloaded': last_unloaded,
    'pause': lambda ui: interrupt(ui, 'pause'),
    'type': lambda ui: interrupt(ui, 'type'),
    'dialog': lambda ui: interrupt(ui, 'dialog'),
    'link': lambda ui: interrupt(ui, 'link'),
}


async def main(args):
    failures = 0
    async with async_playwright() as p:
        engine = getattr(p, args.browser)
        browser = await engine.launch(**({'channel': 'chrome'} if args.browser == 'chromium' else {}))
        for lang, default_width in [('en', 320), ('ar', 375)]:
            if args.lang and args.lang != lang:
                continue
            width = args.width or default_width
            for name in args.case or CHECKS:
                context = await browser.new_context(locale=lang, viewport={'width': width, 'height': 812},
                                                    color_scheme='dark', reduced_motion='reduce', service_workers='block')
                page = await context.new_page()
                label = f'{args.browser} {width}px {lang} {name}'
                try:
                    ui = Timeline(page, args.url, lang)
                    await ui.open()
                    await CHECKS[name](ui)
                except Exception as error:
                    failures += 1
                    message = str(error).partition('\n')[0] or type(error).__name__
                    print(f'FAIL {label}: {message}', flush=True)
                else:
                    print(f'PASS {label}', flush=True)
                finally:
                    await context.close()
        await browser.close()
    return bool(failures)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--browser', choices=('chromium', 'firefox'), default='chromium')
    parser.add_argument('--lang', choices=COPY, help='default: run English at 320px and Arabic at 375px')
    parser.add_argument('--width', type=int, help='override the viewport width')
    parser.add_argument('--case', choices=CHECKS, action='append', help='run just this check (repeatable)')
    raise SystemExit(asyncio.run(main(parser.parse_args())))
