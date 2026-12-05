# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Search ranking and catalog-loading regression checks in a real browser.

Use --benchmark BASELINE_URL to time the same queries against two served checkouts.
"""
import argparse
import hashlib
import json
import statistics

from playwright.sync_api import expect, sync_playwright


def main(url):
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True)
        page = browser.new_page(locale='zh-CN', viewport={'width': 1400, 'height': 900})
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(url, wait_until='networkidle', timeout=60000)
        page.wait_for_function('document.querySelector("#workspace")?.dataset.ready === "true"', timeout=60000)
        page.locator('#launch-search').click()
        input = page.locator('#overlay-body input')
        expect(input).to_be_focused()
        input.fill('预期寿命')
        metric = page.locator('#overlay-body [data-action="search-lens"]')
        expect(metric).to_have_count(1, timeout=20000)
        expect(metric).to_contain_text('预期寿命')
        expect(metric).to_contain_text('指标')
        metric.click()
        expect(page.locator('#overlay')).not_to_be_visible()
        expect(page.locator('#lens-label')).to_contain_text('预期寿命')
        expect(page.locator('#legend')).to_be_visible()
        page.locator('#launch-search').click()
        page.locator('#overlay-body input').fill('东京')
        city = page.locator('#overlay-body [data-action="search-city"]')
        expect(city.first).to_be_visible(timeout=20000)
        page.keyboard.press('Escape')
        assert not errors, errors[:3]
        page.close()

        page = browser.new_page(locale='en-US', service_workers='block', viewport={'width': 1400, 'height': 900})
        page.on('pageerror', lambda error: errors.append(str(error)))
        overview = []
        page.route('**/data/overview.json', lambda route: overview.append(route))
        page.goto(url, wait_until='domcontentloaded', timeout=60000)
        page.wait_for_function('typeof document.querySelector("#launch-search").onclick === "function"')
        assert overview, 'overview request was not delayed'
        page.locator('#launch-search').click()
        page.locator('#overlay-body input').fill('Palo Alto')
        result = page.locator('[data-action="search-city"][data-value="5380748"]')
        expect(result).to_be_visible(timeout=30000)
        for request in overview:
            request.continue_()
        page.wait_for_selector('#workspace[data-ready="true"]', timeout=60000)
        result.click()
        expect(page.locator('#inspector h1')).to_have_text('Palo Alto')
        assert not errors, errors[:3]
        page.close()

        page = browser.new_page(locale='en-US', service_workers='block', viewport={'width': 375, 'height': 812})
        for resource in ('cities.json', 'heritage-points.json'):
            page.route('**/data/' + resource, lambda route: route.fulfill(status=404, body=''), times=1)
        page.goto(url + '?lang=en', wait_until='networkidle')
        expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=30000)
        page.locator('#launch-search').click()
        query = page.locator('.search-field input')
        query.fill('Palo Alto')
        issues = page.locator('.search-issues [role=status]')
        expect(issues).to_contain_text('City index unavailable')
        expect(issues).to_contain_text('Heritage', ignore_case=True)
        retry = page.locator('.search-issues button')
        expect(retry).to_be_visible()
        retry.focus()
        retry.press('Enter')
        expect(query).to_be_focused()
        expect(query).to_have_value('Palo Alto')
        expect(page.locator('[data-action="search-city"][data-value="5380748"]')).to_be_visible(timeout=30000)
        expect(retry).to_be_hidden()
        expect(issues).to_be_empty()
        query.fill('Taj Mahal')
        expect(page.locator('[data-action="search-heritage"]').first).to_contain_text('Taj Mahal')
        browser.close()
        print('Search preserves its city catalog and recovers failed directories in place.')


SEARCH_TIMINGS = '''input => {
    const phrases = ['Taj Mahal', 'Great Wall', 'Aachen Cathedral', 'Sydney Opera House',
      'Yellowstone National Park', 'Palo Alto', 'Mexico City', 'life expectancy',
      'Málaga', 'Hōryū-ji', 'GDP', 'population density', 'missing xyz'];
    const queries = phrases.flatMap(phrase => Array.from(phrase, (_, i) => phrase.slice(0, i + 1)));
    const results = [];
    const elapsed = { all: [], singleCharacter: [], atLeastFourCharacters: [] };
    for (let pass = 0; pass < 4; pass++) {
      for (const query of queries) {
        input.value = query;
        const start = performance.now();
        input.dispatchEvent(new Event('input'));
        const duration = performance.now() - start;
        if (pass) {
          elapsed.all.push(duration);
          if (query.length === 1) elapsed.singleCharacter.push(duration);
          if (query.length >= 4) elapsed.atLeastFourCharacters.push(duration);
        } else {
          results.push(document.querySelector('.search-results').innerHTML);
        }
      }
    }
    return { results, elapsed };
}'''


def benchmark(url, baseline, locale):
    variants = ['before', 'after', 'after', 'before', 'before', 'after']
    results = {}
    samples = {}
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True)
        for variant in variants:
            context = browser.new_context(service_workers='block', viewport={'width': 1400, 'height': 900})
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            base = baseline.rstrip('/') + '/' if variant == 'before' else url
            page.goto(f'{base}?lang={locale}', wait_until='networkidle')
            page.wait_for_selector('#workspace[data-ready="true"]')
            with page.expect_response('**/data/cities.json'), page.expect_response('**/data/heritage-points.json'):
                page.locator('#launch-search').click()
            page.wait_for_load_state('networkidle')
            search = page.locator('.search-field input')
            cold = search.evaluate('''input => {
              input.value = 'Palo Alto';
              const start = performance.now();
              input.dispatchEvent(new Event('input'));
              return performance.now() - start;
            }''')
            expect(page.locator('[data-action="search-city"][data-value="5380748"]')).to_be_visible()
            measured = search.evaluate(SEARCH_TIMINGS)
            assert not errors, errors[:3]
            checked = hashlib.sha256(json.dumps(measured['results']).encode()).hexdigest()
            assert checked == results.setdefault('resultHash', checked), 'search results differ across variants'
            results['steps'] = len(measured['results'])
            series = samples.setdefault(variant, {'firstQuery': []})
            series['firstQuery'].append(cold)
            for group, values in measured['elapsed'].items():
                series.setdefault(group, []).extend(values)
            context.close()
        results['browser'] = browser.version
        results['locale'] = locale
        browser.close()
    for variant, groups in samples.items():
        results[variant] = {}
        for group, values in groups.items():
            ordered = sorted(values)
            results[variant][group] = {
                'n': len(ordered), 'median_ms': round(statistics.median(ordered), 3),
                'p95_ms': round(ordered[round((len(ordered) - 1) * .95)], 3),
                'total_ms': round(sum(ordered), 2),
            }
    print(json.dumps(results, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--benchmark', metavar='BASELINE_URL')
    parser.add_argument('--benchmark-locale', default='en')
    args = parser.parse_args()
    url = args.url.rstrip('/') + '/'
    if args.benchmark:
        benchmark(url, args.benchmark, args.benchmark_locale)
    else:
        main(url)
