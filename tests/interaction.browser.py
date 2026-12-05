# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Exercise native dialog continuity, interrupted motion and timeline focus."""
import argparse
import struct
from playwright.sync_api import expect, sync_playwright


def check_progress(context, url):
    def open_mode(mode):
        page = context.new_page()
        page.goto(url + f'#mode={mode}&region=CHN&year=2020', wait_until='networkidle')
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
        return page

    current = open_mode('scenario')
    current.locator('button[data-advance="1"]').click()
    stale = open_mode('scenario')
    cursor = stale.locator('input[name="timeline"]')
    expect(cursor).to_have_attribute('max', '1')
    current.locator('button[data-advance="10"]').click()
    expect(current.locator('input[name="timeline"]')).to_have_attribute('max', '11')
    cursor.fill('0')
    stale.locator('button[data-action="replay"]').click()
    reopened = open_mode('scenario')
    expect(reopened.locator('input[name="timeline"]')).to_have_attribute('max', '11')
    for page in (current, stale, reopened):
        page.close()

    council = open_mode('council')
    for side in ('a', 'b'):
        council.locator(f'select[name="policy-{side}"]').select_option('hold')
    for _ in range(2):
        council.locator('button[data-action="advance"]').click()
    clock = council.locator('[data-view="clock"]')
    advanced = clock.inner_text()
    form = council.locator('.council-origin')
    expect(form.locator('button[type="submit"]')).to_be_disabled()
    form.evaluate('el => el.requestSubmit()')
    expect(clock).to_have_text(advanced)
    seed = form.locator('[name="seed"]')
    original = seed.input_value()
    seed.fill(original + '-changed')
    expect(form.locator('button[type="submit"]')).to_be_enabled()
    seed.fill(original)
    expect(form.locator('button[type="submit"]')).to_be_disabled()
    council.close()


def main(url, engine):
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True) if engine == 'chrome' else p.firefox.launch(headless=True)
        for width, locale, reduced in [(1400, 'zh-CN', False), (375, 'zh-CN', False), (1400, 'en', False), (375, 'ar', False), (375, 'en', True)]:
            context = browser.new_context(locale=locale, viewport={'width': width, 'height': 900},
                                          reduced_motion='reduce' if reduced else 'no-preference', service_workers='block')
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto(url + ('?lang=' + locale if locale != 'zh-CN' else ''), wait_until='networkidle')
            expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=45000)
            dialog, close = page.locator('#overlay'), page.locator('#close-overlay')
            # Empty the editable year without forcing a jump to the earliest year.
            slider = page.locator('#year')
            before = slider.input_value()
            page.locator('#year-jump').fill('')
            page.locator('#year-jump').dispatch_event('change')
            assert slider.input_value() == before
            assert not page.evaluate('document.documentElement.scrollWidth > innerWidth')

            # Expanded state and feedback return to the previous state on Escape.
            trigger, panel = page.locator('#lens-button'), page.locator('#lens-panel')
            trigger.click()
            expect(trigger).to_have_attribute('aria-expanded', 'true')
            expect(panel).to_be_visible()
            page.keyboard.press('Escape')
            expect(trigger).to_have_attribute('aria-expanded', 'false')
            expect(trigger).to_be_focused()

            search = page.locator('#launch-search')
            search.click()
            expect(dialog).to_have_js_property('open', True)
            expect(dialog.locator('input')).to_be_focused()
            initial = dialog.evaluate('el => getComputedStyle(el).opacity')
            page.wait_for_timeout(260)
            assert float(dialog.evaluate('el => getComputedStyle(el).opacity')) > .99
            if reduced:
                assert float(initial) == 1
                assert dialog.evaluate('el => getComputedStyle(el).transitionDuration') == '0s'

            # Hold the exit in flight so this click exercises interruption under load as well.
            dialog.evaluate('''el => el.addEventListener('close', () => {
              const animations = el.getAnimations();
              for (const animation of animations) animation.pause();
              window.closingTransitions = animations.length;
            }, {once: true})''')
            close.click()
            page.wait_for_function('window.closingTransitions !== undefined')
            supports_exit = page.evaluate("CSS.supports('(transition-behavior: allow-discrete) and (overlay: auto)')")
            assert (page.evaluate('window.closingTransitions') > 0) == (supports_exit and not reduced)
            assert not dialog.evaluate('el => el.open')
            expect(dialog).to_have_js_property('inert', True)
            search.click()
            expect(dialog).to_have_js_property('open', True)
            expect(dialog.locator('input')).to_be_focused()
            page.wait_for_timeout(300)
            assert dialog.locator('input').count() == 1
            page.keyboard.press('Escape')
            expect(dialog).to_have_js_property('open', False)
            expect(search).to_be_focused()
            page.wait_for_timeout(220)
            assert page.locator('#overlay-body').evaluate('el => !el.hasChildNodes()')

            if width == 1400 and locale == 'zh-CN':
                check_progress(context, url)
                # Finishing a download after scrubbing must retain the snapshot's filename.
                page.evaluate('''() => {
                  const encode = HTMLCanvasElement.prototype.toBlob;
                  HTMLCanvasElement.prototype.toBlob = function(...args) {
                    window.finishExport = () => encode.apply(this, args);
                  };
                }''')
                page.locator('#export-map').click()
                page.wait_for_function('typeof window.finishExport === "function"')
                slider.fill('2000')
                with page.expect_download() as downloaded:
                    page.evaluate('window.finishExport()')
                assert downloaded.value.suggested_filename == f'orbis-map-{before}-terrain.png'
                png = downloaded.value.path().read_bytes()
                assert png[:8] == b'\x89PNG\r\n\x1a\n'
                assert struct.unpack('>II', png[16:24]) == tuple(page.locator('#atlas-map').evaluate('el => [el.width, el.height]'))
                assert len(png) > 5000

                page.evaluate('''() => Object.defineProperty(navigator, 'clipboard', {configurable:true,
                    value:{writeText:() => Promise.reject(new DOMException('denied','NotAllowedError'))}})''')
                share = page.locator('#share')
                share.click()
                field = dialog.locator('input[readonly]')
                expect(field).to_be_focused()
                assert field.evaluate('el => el.selectionStart === 0 && el.selectionEnd === el.value.length')
                page.keyboard.press('Escape')
                expect(share).to_be_focused()
            assert not errors, errors
            context.close()
        browser.close()
        print('Dialog continuity, interruption, Escape, timeline and reduced motion passed at five viewport/locale settings.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--browser', choices=['chrome', 'firefox'], default='chrome')
    args = parser.parse_args()
    main(args.url.rstrip('/') + '/', args.browser)
