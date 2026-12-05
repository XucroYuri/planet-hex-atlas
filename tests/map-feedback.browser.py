# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Exercise map feedback through keyboard sharing, clipboard denial and real PNG downloads."""
import argparse
import struct
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


MESSAGES = {
    'en': ('Map link copied', 'Current map image exported.'),
    'ar': ('تم نسخ رابط الخريطة', 'تم تصدير صورة الخريطة الحالية.'),
}


def open_map(page, url, language):
    page.goto(f'{url}?lang={language}', wait_until='domcontentloaded')
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)


def live_status(page):
    return page.get_by_role('status').and_(page.locator('#map-feedback'))


def expect_message(page, text):
    expect(page.locator('#map-toast[data-visible]')).to_have_text(text)
    expect(live_status(page)).to_have_text(text)


def pending_share(page):
    # Hold one native clipboard operation. The next press uses the original API again.
    pending = page.evaluate_handle('''() => {
      const clipboard = navigator.clipboard;
      const write = clipboard.writeText.bind(clipboard);
      const pending = {};
      clipboard.writeText = url => {
        delete clipboard.writeText;
        pending.url = url;
        return new Promise((resolve, reject) => {
          pending.allow = async () => { await write(url); resolve(); };
          pending.deny = () => reject(new DOMException('Clipboard denied', 'NotAllowedError'));
        });
      };
      return pending;
    }''')
    page.locator('#share').press('Enter')
    assert pending.evaluate('p => Boolean(p.url)'), 'Share did not request a clipboard write'
    return pending


def pending_export(page):
    pending = page.evaluate_handle('''() => {
      const canvas = HTMLCanvasElement.prototype;
      const encode = canvas.toBlob;
      const pending = {};
      canvas.toBlob = function (...args) {
        canvas.toBlob = encode;
        pending.finish = () => encode.apply(this, args);
      };
      return pending;
    }''')
    page.locator('#export-map').press('Enter')
    assert pending.evaluate('p => typeof p.finish === "function"'), 'Export did not request PNG encoding'
    return pending


def check_png(page, download):
    data = download.path().read_bytes()
    assert download.suggested_filename == 'orbis-map-2023-terrain.png', download.suggested_filename
    assert data[:8] == b'\x89PNG\r\n\x1a\n' and len(data) > 5000, len(data)
    dimensions = page.locator('#atlas-map').evaluate('c => [c.width, c.height]')
    assert struct.unpack('>II', data[16:24]) == tuple(dimensions), dimensions


def control_feedback_timeout(page):
    # Keep the real CSS clock and PNG encoder; release only the toast's 4200ms timer on demand.
    return page.evaluate_handle('''() => {
      const originalSet = window.setTimeout.bind(window);
      const originalClear = window.clearTimeout.bind(window);
      const pending = new Map();
      let nextId = -1;
      window.setTimeout = (fn, delay, ...args) => {
        if (delay !== 4200) return originalSet(fn, delay, ...args);
        const id = nextId--;
        pending.set(id, () => fn(...args));
        return id;
      };
      window.clearTimeout = id => {
        if (pending.has(id)) pending.delete(id);
        else originalClear(id);
      };
      return {fire: () => {
        const [id, callback] = [...pending].at(-1) || [];
        if (!callback) return false;
        pending.delete(id);
        callback();
        return true;
      }, size: () => pending.size};
    }''')


def watch_feedback(page):
    return page.evaluate_handle('''() => {
      const changes = {toast: 0, status: 0, hidToast: false};
      const toast = document.getElementById('map-toast');
      for (const [key, node] of [['toast', toast], ['status', document.getElementById('map-feedback')]]) {
        new MutationObserver(records => { changes[key] += records.length; }).observe(
          node, {childList: true, characterData: true, subtree: true});
      }
      new MutationObserver(records => {
        changes.hidToast ||= !toast.hasAttribute('data-visible') || records.some(record => record.oldValue === null);
      }).observe(toast, {attributeFilter: ['data-visible'], attributeOldValue: true});
      return changes;
    }''')


def check_share_order(page):
    share, dialog = page.locator('#share'), page.locator('#overlay')
    first = pending_share(page)
    page.locator('#projection').press('Enter')
    share.press('Enter')
    expect(page.locator('#map-toast')).to_have_text(MESSAGES['en'][0])
    copied = page.evaluate('navigator.clipboard.readText()')
    assert copied != first.evaluate('p => p.url') and 'view' in parse_qs(urlsplit(copied).fragment)
    page.keyboard.press('Tab')
    export = page.locator('#export-map')
    expect(export).to_be_focused()
    first.evaluate('p => p.deny()')
    assert not dialog.evaluate('d => d.open'), 'An older denied share opened manual copy after the newer copy succeeded'
    expect(export).to_be_focused()
    expect_message(page, MESSAGES['en'][0])

    # The most recent denial still opens the right map link while another share is pending.
    older = pending_share(page)
    page.locator('#projection').press('Enter')
    latest = pending_share(page)
    url = latest.evaluate('p => p.url')
    assert url != older.evaluate('p => p.url')
    latest.evaluate('p => p.deny()')
    field = dialog.locator('input[readonly]')
    expect(dialog).to_have_js_property('open', True)
    expect(field).to_be_focused()
    expect(field).to_have_value(url)
    assert field.evaluate('e => e.selectionStart === 0 && e.selectionEnd === e.value.length')
    page.keyboard.press('Escape')
    expect(share).to_be_focused()
    older.evaluate('p => p.deny()')
    expect(dialog).to_have_js_property('open', False)
    expect(share).to_be_focused()


def check_export_order(page):
    copied, exported = MESSAGES['en']
    # Starting export invalidates old share feedback even before the PNG encoder returns.
    share = pending_share(page)
    export = pending_export(page)
    share.evaluate('p => p.allow()')
    assert page.evaluate('navigator.clipboard.readText()') == share.evaluate('p => p.url')
    assert not page.locator('#map-toast').evaluate('e => e.hasAttribute("data-visible")')
    expect(live_status(page)).to_have_text('')
    with page.expect_download() as downloaded:
        export.evaluate('p => p.finish()')
    check_png(page, downloaded.value)
    expect_message(page, exported)

    # An older encoder can finish before or after the newer copy, and still downloads its image.
    for clipboard_finished in (True, False):
        page.reload(wait_until='networkidle')
        expect(live_status(page)).to_be_empty()
        export = pending_export(page)
        latest = pending_share(page)
        if clipboard_finished:
            latest.evaluate('p => p.allow()')
            expect_message(page, copied)
        else:
            expect(live_status(page)).to_be_empty()
        feedback = watch_feedback(page)
        with page.expect_download() as downloaded:
            export.evaluate('p => p.finish()')
        check_png(page, downloaded.value)
        expect(live_status(page)).to_have_text(copied if clipboard_finished else '')
        expect(page.locator('#share')).to_be_focused()
        changes = feedback.json_value()
        assert not any(changes.values()), changes
        if not clipboard_finished:
            latest.evaluate('p => p.deny()')
            expect(page.locator('#overlay input[readonly]')).to_be_focused()
            page.keyboard.press('Escape')
            expect(page.locator('#share')).to_be_focused()


def check_map_loading_order(page, url):
    held = []
    page.route('**/data/sites.json', lambda route: held.append(route))
    open_map(page, url, 'en')
    page.locator('#lens-button').click()
    with page.expect_request('**/data/sites.json'):
        page.locator('[data-site="0"]').check()
    page.keyboard.press('Escape')
    sharing = pending_share(page)
    with page.expect_response('**/data/sites.json'):
        held.pop().fulfill(status=404, body='')
    page.wait_for_load_state('networkidle')
    sharing.evaluate('p => p.allow()')
    expect_message(page, MESSAGES['en'][0])

    overview = []
    page.route('**/data/overview.json', lambda route: overview.append(route))
    page.goto(url + '?lang=en&from=share#region=USA', wait_until='domcontentloaded')
    expect(page.locator('#workspace')).to_have_attribute('data-boot', 'interactive')
    sharing = pending_share(page)
    if not overview:
        page.wait_for_event('request', predicate=lambda r: r.url.endswith('/data/overview.json'))
    with page.expect_response('**/data/overview.json'):
        for route in overview:
            route.continue_()
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
    expect(page.locator('#share')).to_be_focused()
    sharing.evaluate('p => p.deny()')
    expect(page.locator('#overlay input[readonly]')).to_be_focused()
    expect(page.locator('#overlay input[readonly]')).to_have_value(sharing.evaluate('p => p.url'))
    page.keyboard.press('Escape')


def check_camera_intent(page, url):
    page.add_init_script('''(() => {
      const tiles = new Promise(resolve => { window.releaseTiles = resolve; });
      const fetchAsset = window.fetch;
      window.fetch = async (...args) => {
        if (String(args[0]).includes('/data/h4/')) { window.tilePending = true; await tiles; }
        return fetchAsset(...args);
      };
    })()''')
    attempts = []
    def outlines(route):
        attempts.append(route)
        if len(attempts) > 1:
            route.continue_()
    page.route('**/data/outlines.json', outlines)
    page.goto(url + '?lang=en#view=31.23,121.47,96&projection=flat', wait_until='domcontentloaded')
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
    page.wait_for_function('window.tilePending')
    sharing = pending_share(page)
    with page.expect_response('**/data/outlines.json') as failed:
        attempts[0].fulfill(status=404, body='')
    failed.value.finished()
    page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    with page.expect_response('**/data/h4/*.bin') as tile:
        page.evaluate('window.releaseTiles()')
    tile.value.finished()
    page.wait_for_load_state('networkidle')
    page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    assert len(attempts) == 1, 'A background tile repaint retried a failed outline load'
    sharing.evaluate('p => p.allow()')
    expect_message(page, MESSAGES['en'][0])

    pending = pending_share(page)
    canvas = page.locator('#atlas-map')
    bounds = canvas.bounding_box()
    page.mouse.move(bounds['x'] + bounds['width'] / 2, bounds['y'] + bounds['height'] / 2)
    with page.expect_response('**/data/outlines.json'):
        page.mouse.wheel(0, -80)
    expect(page.locator('#share')).to_be_focused()
    pending.evaluate('p => p.deny()')
    expect(page.locator('#overlay')).not_to_be_visible()
    page.unroute('**/data/outlines.json')


def watch_transition(toast, showing):
    # Pause the browser's actual transition halfway so a short exit can be interrupted reliably.
    return toast.evaluate_handle('''(toast, showing) => {
      const probe = {};
      const observer = new MutationObserver(() => {
        if (toast.hasAttribute('data-visible') !== showing) return;
        observer.disconnect();
        const animations = toast.getAnimations();
        for (const animation of animations) {
          animation.pause();
          animation.currentTime = animation.effect.getComputedTiming().endTime / 2;
        }
        const css = getComputedStyle(toast);
        probe.sample = {count: animations.length, opacity: Number(css.opacity), visibility: css.visibility};
        probe.resume = () => { for (const a of animations) if (a.playState === 'paused') a.play(); };
      });
      observer.observe(toast, {attributes: true, attributeFilter: ['data-visible']});
      return probe;
    }''', showing)


def check_transition(page, probe, showing, reduced):
    page.wait_for_function('p => p.sample', arg=probe, timeout=10000)
    sample = probe.evaluate('p => p.sample')
    if reduced:
        visibility = 'visible' if showing else 'hidden'
        assert sample == {'count': 0, 'opacity': int(showing), 'visibility': visibility}, sample
    else:
        assert sample['count'] > 0 and 0 < sample['opacity'] < 1, sample
        assert sample['visibility'] == 'visible', sample


def map_bounds(page):
    return page.locator('.map-pane, #atlas-map').evaluate_all('''nodes => nodes.map(node => {
      const {x, y, width, height} = node.getBoundingClientRect();
      return [x, y, width, height];
    }).concat([[scrollX, scrollY]])''')


def check_continuity(page, bounds, status, focus):
    assert map_bounds(page) == bounds, 'Map or page moved during feedback'
    expect(focus).to_be_focused()
    assert status.evaluate('s => s === document.getElementById("map-feedback")'), 'Live region was replaced'
    expect(live_status(page)).to_have_count(1)


def click_through(page, toast):
    box = toast.bounding_box()
    pane = page.locator('.map-pane').bounding_box()
    for start, length in [('x', 'width'), ('y', 'height')]:
        assert pane[start] <= box[start] and box[start] + box[length] <= pane[start] + pane[length], (box, pane)
    x, y = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    assert page.evaluate('([x, y]) => document.elementFromPoint(x, y)?.id', [x, y]) == 'atlas-map'
    page.mouse.click(x, y)
    expect(page.locator('#atlas-map')).to_be_focused()


def check_lifecycle(page, language, reduced):
    clock = control_feedback_timeout(page)
    copied, exported = MESSAGES[language]
    toast, share, export = (page.locator(selector) for selector in ('#map-toast', '#share', '#export-map'))
    expect(live_status(page)).to_have_text('')
    status = live_status(page).element_handle()
    expect(toast).to_have_attribute('aria-hidden', 'true')
    expect(toast).to_be_hidden()
    share.focus()
    bounds = map_bounds(page)
    entering = watch_transition(toast, True)
    share.press('Enter')
    check_transition(page, entering, True, reduced)
    expect_message(page, copied)
    check_continuity(page, bounds, status, share)
    entering.evaluate('p => p.resume()')
    expect(toast).to_have_css('opacity', '1')

    repeat_changes = watch_feedback(page)
    repeat = pending_share(page)
    repeat.evaluate('p => p.allow()')
    expect_message(page, copied)
    changes = repeat_changes.json_value()
    assert not any(changes.values()), changes
    assert clock.evaluate('c => c.size()') == 1, 'Repeated message should reset a single timeout'
    check_continuity(page, bounds, status, share)
    expect(toast).to_have_css('pointer-events', 'none')
    click_through(page, toast)

    replacement = watch_feedback(page)
    with page.expect_download() as downloaded:
        export.press('Enter')
    check_png(page, downloaded.value)
    expect_message(page, exported)
    changes = replacement.json_value()
    assert changes['toast'] and changes['status'] and not changes['hidToast'], changes
    check_continuity(page, bounds, status, export)
    exiting = watch_transition(toast, False)
    assert clock.evaluate('c => c.fire()'), 'The visible toast should have an exit timer'
    check_transition(page, exiting, False, reduced)
    check_continuity(page, bounds, status, export)

    share.press('Enter')
    expect_message(page, copied)
    exiting.evaluate('p => p.resume()')
    expect(toast).to_have_css('opacity', '1')
    check_continuity(page, bounds, status, share)
    # The re-shown toast now finishes its own timeout and exit with the same live region in place.
    assert clock.evaluate('c => c.size()') == 1
    assert clock.evaluate('c => c.fire()')
    expect(page.locator('#map-toast[data-visible]')).to_have_count(0)
    expect(toast).to_be_hidden()
    expect(live_status(page)).to_have_text('')
    check_continuity(page, bounds, status, share)

    reannouncement = watch_feedback(page)
    share.press('Enter')
    expect_message(page, copied)
    changes = reannouncement.json_value()
    assert changes['status'] > 0, changes
    check_continuity(page, bounds, status, share)


def main(url):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome', headless=True)
        for width, language, scheme in [(1400, 'en', 'light'), (375, 'ar', 'dark')]:
            for reduced in (False, True):
                motion = 'reduce' if reduced else 'no-preference'
                page = browser.new_page(viewport={'width': width, 'height': 850}, locale=language,
                                        color_scheme=scheme, reduced_motion=motion, accept_downloads=True,
                                        permissions=['clipboard-read', 'clipboard-write'], service_workers='block')
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                open_map(page, url, language)
                if language == 'en' and not reduced:
                    check_share_order(page)
                    open_map(page, url, language)
                    check_export_order(page)
                    check_map_loading_order(page, url)
                    page.unroute('**/data/overview.json')
                    page.unroute('**/data/sites.json')
                    check_camera_intent(page, url)
                    print('Overlapping clipboard writes, manual copy, and PNG downloads passed.', flush=True)
                    open_map(page, url, language)
                expect(page.locator('html')).to_have_css('direction', 'rtl' if language == 'ar' else 'ltr')
                expect(page.locator('html')).to_have_css('color-scheme', scheme)
                check_lifecycle(page, language, reduced)
                if width < 480:
                    page.goto(url + f'?lang={language}#region=USA', wait_until='networkidle')
                    expect(page.locator('#view-selection')).to_be_visible()
                    page.locator('#share').press('Enter')
                    toast = page.locator('#map-toast')
                    expect(toast).to_have_css('opacity', '1')
                    assert toast.bounding_box()['y'] >= page.locator('#view-selection').evaluate('el => el.getBoundingClientRect().bottom')
                    click_through(page, toast)
                assert not errors, errors
                page.close()
                print(f'{width}px {language} {scheme}, {motion}: feedback lifecycle passed.', flush=True)
        browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
