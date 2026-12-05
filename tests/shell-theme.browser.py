# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Change the OS appearance with an active map selection, search or lens control."""
import argparse
from pathlib import Path
from playwright.sync_api import expect, sync_playwright


def theme(page, mode):
    page.emulate_media(color_scheme=mode)
    page.wait_for_function('value => getComputedStyle(document.documentElement).colorScheme === value', arg=mode)
    page.evaluate('''async () => {
      await new Promise(requestAnimationFrame);
      await Promise.allSettled(document.getAnimations().map(a => a.finished));
    }''')


def appearance(locator):
    return locator.evaluate('''el => {
      const css = getComputedStyle(el);
      let bg = css.backgroundColor;
      for (let p = el.parentElement; bg === 'rgba(0, 0, 0, 0)' && p; p = p.parentElement) bg = getComputedStyle(p).backgroundColor;
      const luminance = s => s.match(/[\\d.]+/g).slice(0,3).map(n => Number(n)/255)
        .map(x => x <= .04045 ? x/12.92 : ((x+.055)/1.055)**2.4)
        .reduce((sum,x,i) => sum+x*[.2126,.7152,.0722][i],0);
      const background=luminance(bg), foreground=luminance(css.color);
      const ratio = (a,b) => (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
      return {fg:css.color,bg,text:ratio(background,foreground),border:ratio(background,luminance(css.borderTopColor))};
    }''')


def audit(browser, url, width, locale, artifacts):
    page = browser.new_page(viewport={'width': width, 'height': 850}, locale=locale, color_scheme='light', service_workers='block')
    page.goto(url+'?lang='+locale+'#region=CHN&year=2024&lens=income', wait_until='networkidle')
    expect(page.locator('#workspace')).to_have_attribute('data-ready','true',timeout=45000)
    page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    colors = page.locator('.legend-class i').evaluate_all('els => els.map(e=>getComputedStyle(e).backgroundColor)')
    title = page.locator('#inspector h1').inner_text()
    bearing = page.locator('#bearing').text_content()
    year = page.locator('#year').input_value()
    trigger = page.locator('#launch-search')
    trigger.click()
    field = page.locator('.search-field input')
    field.fill('Tokyo')
    expect(page.locator('.search-results button').first).to_be_visible()
    state = field.evaluate('el=>[el.value,el.selectionStart,el.selectionEnd]')
    light = appearance(field)
    if artifacts:
        page.screenshot(path=artifacts/f'search-{locale}-{width}-light.png')
    theme(page,'dark')
    dark = appearance(field)
    assert light['bg'] != dark['bg'] and min(light['text'],dark['text']) >= 4.5, (light,dark)
    assert field.evaluate('el=>[el.value,el.selectionStart,el.selectionEnd]') == state
    expect(field).to_be_focused()
    assert appearance(page.locator('.search-results small').first)['text'] >= 4.5
    if artifacts:
        page.screenshot(path=artifacts/f'search-{locale}-{width}-dark.png')
    theme(page,'light')
    assert appearance(field) == light
    page.keyboard.press('Escape')
    expect(trigger).to_be_focused()
    theme(page,'dark')
    assert page.locator('.legend-class i').evaluate_all('els => els.map(e=>getComputedStyle(e).backgroundColor)') == colors
    expect(page.locator('#inspector h1')).to_have_text(title)
    assert page.locator('#bearing').text_content() == bearing
    expect(page.locator('#year')).to_have_value(year)
    page.locator('#lens-button').click()
    selected = page.locator('.lens-grid [aria-pressed="true"]')
    expect(selected).to_be_focused()
    selected_style = appearance(selected)
    assert selected_style['text'] >= 4.5 and selected_style['border'] >= 3, selected_style
    assert appearance(page.locator('#year-jump'))['border'] >= 3
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    page.keyboard.press('Escape')
    page.emulate_media(media='print', color_scheme='dark')
    assert page.evaluate("getComputedStyle(document.documentElement).colorScheme === 'light'")
    print(f'{width}px {locale}: search text {dark["text"]:.2f}:1, selected lens text {selected_style["text"]:.2f}:1, edge {selected_style["border"]:.2f}:1')
    page.close()


def main(url, engine='chrome', artifacts=None):
    if artifacts:
        artifacts.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel='chrome',headless=True) if engine=='chrome' else pw.firefox.launch(headless=True)
        for width,locale in [(1400,'zh-CN'),(375,'ar')]:
            audit(browser,url,width,locale,artifacts)
        browser.close()


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--browser',choices=['chrome','firefox'],default='chrome')
    parser.add_argument('--artifacts',type=Path)
    args=parser.parse_args()
    main(args.url.rstrip('/')+'/',args.browser,args.artifacts)
