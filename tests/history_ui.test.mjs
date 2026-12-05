import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { renderHistory } from '../web/js/history-lab.js';

const require = createRequire(import.meta.url);
let JSDOM;
try {
  ({ JSDOM } = require(process.env.HISTORY_TEST_DOM_MODULE || 'jsdom'));
} catch (error) {
  if (process.env.HISTORY_TEST_DOM_MODULE || error.code !== 'MODULE_NOT_FOUND') throw error;
}

const until = async (condition, description) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await setTimeout(10);
  }
  assert.fail(description);
};

const domOptions = {
  skip: !JSDOM && 'jsdom is optional. Set HISTORY_TEST_DOM_MODULE to its installed module path.',
};
const readArchive = async path => JSON.parse(await readFile(new URL(`../web/data/history/${path}`, import.meta.url)));

function openWorkbench(context) {
  const { window } = new JSDOM('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'https://atlas.test/',
  });
  context.after(() => window.close());
  const calls = [];
  context.mock.method(globalThis, 'fetch', async url => {
    calls.push(new URL(url).pathname.split('/data/history/')[1]);
    return new Response(await readFile(url));
  });
  const host = window.document.querySelector('main');
  const element = query => host.querySelector(query);
  const controls = name => element(`[name="history-${name}"]`);
  const change = (name, value) => {
    controls(name).value = value;
    controls(name).dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const click = target => target.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  return { window, host, element, controls, change, click, calls };
}

test('地区、时段、年点和回测联动，地图及双语契约可独立集成', domOptions, async context => {
  const { window, host, element, controls, change, click, calls } = openWorkbench(context);
  const activeYear = () => element('svg .hl-selected')?.dataset.year;
  const publishedYears = () => host.querySelectorAll('svg .hl-point').length;
  const regions = [];
  await renderHistory(host, {
    country: { id: 'CHN' }, locale: 'de-DE',
    t: (zh, en) => zh === '深时历史工作台' ? 'Historisches Labor' : en,
    onSelect: id => regions.push(id),
  });
  assert.equal(element('h2').textContent, 'Historisches Labor');
  assert.equal(controls('region').value, 'CHN');
  assert.match(element('.hl-readout').textContent, /1\.422\.584\.930/);
  assert.ok(element('.hl-sites').textContent.includes('Tongtianyan'));
  assert.deepEqual(calls.toSorted(), ['catalog.json', 'evidence.json', 'provenance.json', 'series/CHN.json']);
  assert.ok(window.document.querySelector('link[rel="stylesheet"]').href.endsWith('/web/history.css'));

  change('period', 'modern');
  await until(() => publishedYears() === 74, 'Expected 74 modern demographic data points');
  assert.equal(controls('cutoff').value, '2008');
  assert.match(element('.hl-backtest').textContent, /21,11\s*%/);
  assert.match(element('.hl-backtest').textContent, /4,44\s*%/);
  change('year', '1961');
  assert.equal(activeYear(), '1961');
  assert.equal(element('tr.hl-selected').dataset.year, '1961');
  click(element('svg .hl-point[data-year="1962"]'));
  assert.equal(controls('year').value, '1962');
  assert.equal(element('tr.hl-selected').dataset.year, '1962');
  click(element('tr[data-year="1963"] button'));
  assert.equal(activeYear(), '1963');
  change('cutoff', '2015');
  assert.equal(host.querySelectorAll('.hl-backtest details tbody tr').length, 8);

  change('metric', 'gdp');
  await until(() => element('.hl-bibliography'), 'Expected original Maddison bibliography');
  assert.match(element('.hl-bibliography').textContent, /Broadberry/);
  assert.ok(calls.includes('maddison-sources.json'));
  change('metric', 'arable');
  await until(() => element('.hl-key-compiled'), 'Expected WDI compiled statistics');
  assert.match(element('.hl-backtest').textContent, /percentage points/);
  change('metric', 'census');
  assert.match(element('.hl-series-body').textContent, /no records/);
  assert.equal(publishedYears(), 0);
  change('region', 'USA');
  await until(() => element('svg rect.hl-observed'), 'Expected observed census counts');
  assert.ok(element('tr.hl-missing-row').textContent.includes('Missing'));
  assert.match(element('.hl-readout').textContent, /331\.449\.281/);
  click(element('.hl-controls button'));
  assert.deepEqual(regions, ['USA']);

  change('metric', 'cropland');
  change('region', 'HYDE_CHN');
  change('period', 'medieval');
  await until(() => publishedYears() === 3, 'Expected three medieval HYDE land-use benchmarks');
  assert.equal(activeYear(), '1400');
  assert.match(element('.hl-backtest').textContent, /at least 3 training and 2 holdout/);
  assert.equal(element('.hl-controls button').disabled, true);
  click(element('.hl-section-header button'));
  assert.equal(controls('region').value, 'WORLD');
  assert.equal(controls('period').value, 'deep');
  assert.equal(host.querySelectorAll('.hl-site').length, 10);
  assert.ok(element('.hl-coverage-chronologicalGap').textContent.includes('10000 BCE'));
  assert.equal(publishedYears(), 0);
  assert.ok(element('.hl-sites a[href^="https://doi.org/"]'));
  click(element('.hl-site button'));
  assert.deepEqual(regions, ['USA', 'MAR']);
});

test('真实分片的年点与表格缺口组成完整历年分区，SVG 仅连接同源相邻点', domOptions, async context => {
  const { host, element, controls, change, click } = openWorkbench(context);
  await renderHistory(host, { country: 'CHN', locale: 'en-US' });
  const yearAt = label => {
    if (label === 'Era boundary') return 0;
    const match = /^(\d+) (BCE|CE)$/.exec(label);
    assert.ok(match, label);
    return match[2] === 'BCE' ? 1 - Number(match[1]) : Number(match[1]);
  };
  const calendar = date => date < 0 ? 1 + date : date;
  const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
  const { areas } = await readArchive('catalog.json');
  const archiveEnd = Math.max(...Object.values(areas.WORLD.coverage).map(([, last]) => last));
  const cases = [
    ['CHN', 'officialPopulation', 'all', -10000, archiveEnd, 'Official release', 'NBS · yearbook table 2-1 / annual communiqués'],
    ['CHN', 'officialPopulation', 'industrial', 1800, 1949, 'Official release', 'NBS · yearbook table 2-1 / annual communiqués'],
    ['CHN', 'population', 'all', -10000, archiveEnd, 'Estimate', ''],
    ['VAT', 'population', 'all', -10000, archiveEnd, 'Estimate', ''],
    ['WORLD', 'cropland', 'ancient', -10000, 499, 'Estimate', 'HYDE 3.3 · DataHub'],
    ['HYDE_CHN', 'cropland', 'all', -10000, archiveEnd, 'Estimate', 'HYDE 3.2 · Table 2'],
    ['USA', 'census', 'modern', 1950, archiveEnd, 'Observed census count', 'U.S. Census Bureau'],
  ];
  for (const [id, metric, period, start, end, kind, credit] of cases) {
    const all = (await readArchive(`series/${id}.json`))[metric];
    const points = all.filter(([date]) => start <= date && date <= end);
    change('region', id);
    change('metric', metric);
    change('period', period);
    const label = `${id}/${metric}/${period}`;
    const table = () => element('.hl-series-body > .hl-table-wrap > table');
    await until(() => table(), `${label} table did not render`);
    assert.equal(table().caption.textContent, 'Calendar-year series');
    assert.deepEqual([...table().tHead.rows[0].cells].map(cell => [cell.scope, cell.textContent]), [
      ['col', 'Year or interval'], ['col', 'Published value'], ['col', 'Data type'], ['col', 'Source'],
    ]);
    const pointsByYear = new Map(points);
    const dates = points.map(([date]) => String(date));
    const rows = [...table().tBodies[0].rows];
    const marks = [...host.querySelectorAll('svg .hl-point')];
    assert.deepEqual(marks.map(mark => mark.dataset.year), dates, label);
    assert.deepEqual([...controls('year').options].map(option => option.value), dates, label);
    assert.deepEqual(rows.filter(row => row.dataset.year).map(row => row.dataset.year), dates, label);

    const timeline = [];
    const sources = [];
    let previousMissing = false;
    for (const row of rows) {
      const [time, value, status, source] = [...row.cells].map(cell => cell.textContent);
      const date = Number(row.dataset.year);
      if (row.dataset.year === undefined) {
        assert.equal(row.className, 'hl-missing-row', label);
        assert.deepEqual([value, status, source], ['—', 'Missing', '—'], label);
        assert.equal(previousMissing, false, label);
        const [first, last = first] = time.split(' to ').map(yearAt);
        assert.ok(last >= first, label);
        for (let missing = first; missing <= last; missing++) timeline.push(missing);
        previousMissing = true;
      } else {
        assert.equal(yearAt(time), calendar(date), label);
        assert.equal(value, number.format(pointsByYear.get(date)), label);
        assert.equal(status, kind, label);
        const expectedSource = credit || (date < 1800 ? 'OWID · HYDE period'
          : date < 1950 || id === 'VAT' ? 'OWID · Gapminder period' : 'OWID · UN WPP period');
        assert.equal(source, expectedSource, label);
        sources.push(expectedSource);
        timeline.push(calendar(date));
        previousMissing = false;
      }
    }
    assert.deepEqual(timeline, Array.from({ length: calendar(end) - calendar(start) + 1 }, (_, i) => calendar(start) + i), label);
    const commands = element('svg .hl-line').getAttribute('d').match(/[ML]/g);
    assert.deepEqual(commands, points.map(([date], i) => i > 0
      && calendar(date) - calendar(points[i - 1][0]) === 1 && sources[i] === sources[i - 1] ? 'L' : 'M'), label);
    assert.ok(marks.every(mark => mark.localName === (metric === 'census' ? 'rect' : 'circle')), label);
    assert.equal(controls('year').value, dates.at(-1), label);
    click(marks[0]);
    assert.equal(controls('year').value, dates[0], label);
    const checkSelection = () => {
      assert.equal(element('svg .hl-selected').dataset.year, dates[0], label);
      const row = element('tr.hl-selected');
      assert.equal(row.dataset.year, dates[0], label);
      assert.equal(row.querySelector('button').getAttribute('aria-pressed'), 'true', label);
      assert.match(element('.hl-readout').textContent, new RegExp(sources[0]), label);
    };
    checkSelection();
    if (controls('cutoff').options.length > 1) {
      change('cutoff', controls('cutoff').options[0].value);
      checkSelection();
    }
  }
});
