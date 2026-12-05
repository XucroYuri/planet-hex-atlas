# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Changing the observation year must preserve static map pixels and still update annual lenses."""
import argparse
from playwright.sync_api import expect, sync_playwright


PROBE = '''async () => {
  const {AtlasMap} = await import(new URL('js/map.js', document.baseURI));
  const setLens = AtlasMap.prototype.setLens;
  window.appliedLenses = 0;
  AtlasMap.prototype.setLens = function(...args) {
    appliedLenses++;
    return setLens.apply(this, args);
  };
  window.mapHash = async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const canvas = document.getElementById('atlas-map');
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))).join(',');
  };
}'''


def main(url):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome')
        page = browser.new_page(viewport={'width': 1280, 'height': 820}, locale='en', service_workers='block')
        page.goto(url + '?lang=en#region=JPN', wait_until='networkidle')
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true')
        # The explorer fetches the full observation history. Year changes below are all warm.
        page.locator('[data-view="explorer"]').click()
        expect(page.locator('.orbis-explorer')).to_be_visible(timeout=30000)
        page.keyboard.press('Escape')
        expect(page.locator('#overlay')).not_to_be_visible()
        page.evaluate(PROBE)
        legend = page.locator('#legend')
        for lens in ('terrain', 'gridPop', 'biome', 'income'):
            page.locator('#lens-button').click()
            page.locator(f'[data-lens="{lens}"]').click()
            page.wait_for_load_state('networkidle')
            slider = page.locator('#year')
            slider.fill('2012')
            before = page.evaluate('mapHash()')
            title = legend.locator('.legend-title').element_handle()
            applied = page.evaluate('appliedLenses')
            status_text = page.locator('#time-note').evaluate_handle('el => el.firstChild')
            pictures = {}
            for year in (1960, 2004, 2025, 2004, 1960, 2012):
                slider.fill(str(year))
                expect(page.locator('#year-label')).to_have_text(str(year))
                picture = page.evaluate('mapHash()')
                assert picture == pictures.setdefault(year, picture), (lens, year)
                assert status_text.evaluate('node => node.isConnected'), (lens, year, 'identical live status rewritten')
                if lens == 'income':
                    expect(legend.locator('.legend-title')).to_contain_text(str(year))
                else:
                    assert title.evaluate('el => el.isConnected'), (lens, year, 'legend replaced')
                    assert picture == before, (lens, year, 'static pixels changed')
            if lens == 'income':
                assert page.evaluate('appliedLenses') > applied and len(set(pictures.values())) > 1
            else:
                assert page.evaluate('appliedLenses') == applied, lens
        browser.close()
        print('24 year transitions kept static maps and legends intact and reproduced annual colouring.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    main(parser.parse_args().url.rstrip('/') + '/')
