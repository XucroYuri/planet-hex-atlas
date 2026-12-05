# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Distinguish a failed annual request from a successful year with no observations."""
import argparse
import asyncio
from playwright.async_api import async_playwright, expect


async def check(browser, url, width, recovery):
    context = await browser.new_context(viewport={'width': width, 'height': 840}, locale='en', service_workers='block')
    page = await context.new_page()
    reached = asyncio.Event()
    release = asyncio.Event()
    attempts = 0

    async def read_year(route):
        nonlocal attempts
        attempts += 1
        if attempts > 1:
            await route.continue_()
            return
        reached.set()
        if recovery != 'timeout':
            await release.wait()
            await route.fulfill(status=404, body='')

    await page.route('**/annual/2010.json', read_year)
    await page.route('**/annual/2011.json', lambda route: route.fulfill(json={'year': 2011, 'regions': {'WLD': {}}}))
    try:
        await page.goto(url + '?lang=en#lens=income&region=JPN', wait_until='networkidle')
        await expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=45000)
        year, note, retry = page.locator('#year'), page.locator('#time-note'), page.locator('#retry-year')
        legend, exporter = page.locator('#legend'), page.locator('#export-map')
        await year.fill('2010')
        await asyncio.wait_for(reached.wait(), timeout=15)
        await expect(note).to_contain_text('2010 · Loading observations')
        await expect(legend).to_contain_text('Loading observations')
        await expect(exporter).to_be_disabled()
        if recovery == 'superseded':
            await year.fill('2011')
        release.set()
        if recovery != 'superseded':
            await expect(note).to_have_text('2010 · Load failed', timeout=18000)
            await expect(page.locator('#inspector .stat-value').first).to_have_text('Load failed')
            await expect(retry).to_be_visible()
            await expect(legend).to_contain_text('Load failed')
            assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            if recovery == 'panel':
                await page.locator('[data-view="explorer"]').click()
                await expect(page.locator('.orbis-explorer')).to_be_visible(timeout=30000)
                await page.keyboard.press('Escape')
            else:
                await retry.click()
            await expect(exporter).to_be_enabled()
            await expect(retry).to_be_hidden()
            await expect(legend.locator('.legend-class').first).to_be_visible()
            await expect(page.locator('#inspector .stat-value').first).not_to_have_text('Load failed')
            assert attempts == (1 if recovery == 'panel' else 2)
        if recovery != 'panel':
            await year.fill('2011')
            await expect(legend.locator('.legend-class')).to_have_count(0)
            await expect(legend).not_to_contain_text('Loading observations')
            await expect(legend).not_to_contain_text('Load failed')
            await expect(retry).to_be_hidden()
            await expect(exporter).to_be_enabled()
        print(f'{width}px {recovery}: correct year, legend, inspector and export state')
    finally:
        release.set()
        await context.close()


async def main(url):
    async with async_playwright() as p:
        browser = await p.chromium.launch(channel='chrome', headless=True)
        for width, recovery in [(1280, 'retry'), (375, 'panel'), (375, 'superseded'), (375, 'timeout')]:
            await check(browser, url, width, recovery)
        await browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    asyncio.run(main(parser.parse_args().url.rstrip('/') + '/'))
