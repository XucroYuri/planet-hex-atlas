import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chinaOfficialCsv, renderInspector } from '../web/js/inspector.js';

const load = async (name) => JSON.parse(await readFile(new URL(`../web/data/${name}.json`, import.meta.url)));
const [record, populationRecord, atlas, notes] = await Promise.all([
  load('china-official'), load('china-population-official'), load('atlas'), load('missing-notes'),
]);
const country = atlas.countries.find(({ id }) => id === 'CHN');
const benchmark = record.populationBenchmarks;
const yearRange = (start, end) => Array.from({ length: end - start + 1 }, (_, index) => start + index);
const legacyFields = [
  'year', 'gdp', 'primary', 'secondary', 'tertiary', 'manufacturing', 'realGrowthPercent', 'revision',
  'published', 'population', 'urban', 'rural', 'populationSource', 'perCapitaGdp', 'gni', 'laborProductivity',
  'grainOutput', 'merchandiseTrade', 'retailSales', 'rdExpenditure', 'disposableIncome', 'urbanizationRate', 'url',
];
const publishedFields = new Set(Object.values(record.series).flatMap(Object.keys));
const addedFields = [...publishedFields].filter((field) => !legacyFields.includes(field));
const extraIndicators = [
  'birthRate', 'deathRate', 'naturalGrowthRate', 'surveyedUnemployment', 'energyConsumption', 'coalShare',
  'cleanEnergyShare', 'perCapitaGdp', 'gni', 'laborProductivity', 'grainOutput', 'merchandiseTrade',
  'retailSales', 'rdExpenditure', 'rdIntensity', 'disposableIncome', 'urbanDisposableIncome',
  'ruralDisposableIncome', 'urbanizationRate', 'eastGdp', 'eastGrowth', 'centralGdp', 'centralGrowth',
  'westGdp', 'westGrowth', 'northeastGdp', 'northeastGrowth',
];
const populationFields = [['population', '年末全国人口'], ['urban', '城镇常住人口'], ['rural', '乡村常住人口']];
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

function profile(year, chinaOfficial = record) {
  const host = { querySelector: () => null };
  renderInspector(host, {
    atlas, chinaOfficial, year, selection: { type: 'country', country }, cities: [], lens: {}, value: () => null,
  });
  return host.innerHTML;
}

function populationValues(html) {
  const rows = [...html.matchAll(/class="row-label">(年末全国人口|城镇常住人口|乡村常住人口)<\/span><span class="row-value">([^<]*)/g)];
  return Object.fromEntries(rows.map(([, label, value]) => [label, value]));
}

function parseExport(official) {
  const text = chinaOfficialCsv(official);
  assert.equal(text[0], '\ufeff');
  const cell = /("(?:[^"]|"")*"|[^",\r\n]*)(,|\n)/gy;
  cell.lastIndex = 1;
  const rows = [];
  let row = [];
  while (cell.lastIndex < text.length) {
    const match = cell.exec(text);
    assert.ok(match, `Malformed CSV near ${cell.lastIndex}`);
    const [, value, delimiter] = match;
    row.push(value.startsWith('"') ? value.slice(1, -1).replaceAll('""', '"') : value);
    if (delimiter === '\n') {
      rows.push(row);
      row = [];
    }
  }
  assert.equal(row.length, 0, 'last row is terminated');
  const [fields, ...entries] = rows;
  return { fields, entries: entries.map((values) => {
    assert.equal(values.length, fields.length, values[0]);
    return Object.fromEntries(fields.map((field, index) => [field, values[index]]));
  }) };
}

test('official NBS GDP series keeps units, price basis, scope and citable sources', () => {
  assert.equal(record.schema, 3);
  assert.equal(record.authority, '国家统计局');
  assert.equal(record.unit, '亿元');
  assert.equal(record.priceBasis, '当年价格');
  assert.match(record.scope, /香港.*澳门.*台湾/);
  assert.match(record.source.yearbook.url, /^https:\/\/www\.stats\.gov\.cn\/sj\/ndsj\/2024\//);
  assert.match(record.source.yearbook.sha256, /^[0-9a-f]{64}$/);
  assert.equal(record.source.yearbook.table, '3-1 国内生产总值');
});

test('the yearbook OCR series covers 1978-2025 and matches known official anchors', () => {
  const years = Object.keys(record.series).map(Number).sort((a, b) => a - b);
  assert.deepEqual(years.slice(0, 2), [1978, 1979]);
  assert.deepEqual(years.slice(-3), [2023, 2024, 2025]);
  assert.equal(years.length, 48);
  const anchors = { 1978: 3678.7, 1990: 18872.9, 2000: 100280.1, 2010: 412119.3, 2020: 1013567.0, 2022: 1204724.0 };
  for (const [year, expected] of Object.entries(anchors)) {
    assert.ok(Math.abs(record.series[year].gdp - expected) < 0.2, year);
  }
  for (const row of Object.values(record.series)) {
    const parts = row.primary + row.secondary + row.tertiary;
    assert.ok(Math.abs(parts - row.gdp) / row.gdp < 0.005, `${row.gdp} vs ${parts}`);
  }
});

test('later revisions supersede the yearbook for their year', () => {
  assert.equal(record.series['2023'].gdp, 1294272);
  assert.equal(record.series['2023'].revision, '第五次全国经济普查后修订数');
  assert.equal(record.series['2024'].gdp, 1348066);
  assert.equal(record.series['2024'].revision, '最终核实');
  assert.equal(record.series['2025'].gdp, 1401879);
  assert.equal(record.series['2025'].revision, '初步核算');
  for (const year of ['2023', '2024', '2025']) {
    assert.match(record.series[year].url, /^https:\/\/www\.stats\.gov\.cn\//);
  }
  assert.equal(record.series['2024'].population, 140828);
  assert.equal(record.series['2024'].urban, 94350);
  assert.equal(record.series['2025'].population, 140489);
  assert.equal(record.series['2025'].urban, 95380);
  assert.equal(record.series['2025'].perCapitaGdp, 99665);
  assert.equal(record.series['2025'].gni, 1393700);
  assert.equal(record.series['2025'].laborProductivity, 184413);
  assert.equal(record.series['2025'].grainOutput, 71488);
  assert.equal(record.series['2025'].merchandiseTrade, 454685);
  assert.equal(record.series['2025'].retailSales, 501202);
  assert.equal(record.series['2025'].rdExpenditure, 39262);
  assert.equal(record.series['2025'].disposableIncome, 43377);
  assert.equal(record.series['2025'].urbanizationRate, 67.89);
  assert.equal(record.series['2025'].urbanDisposableIncome, 56502);
  assert.equal(record.series['2025'].ruralDisposableIncome, 24456);
  assert.equal(record.series['2025'].eastGdp, 730876);
  assert.equal(record.series['2025'].centralGdp, 299108);
  assert.equal(record.series['2025'].westGdp, 298750);
  assert.equal(record.series['2025'].northeastGdp, 65035);
  assert.equal(record.series['2025'].eastGrowth, 5);
  assert.equal(record.series['2025'].centralGrowth, 5.2);
  assert.equal(record.series['2025'].westGrowth, 5.1);
  assert.equal(record.series['2025'].northeastGrowth, 4.1);
  assert.equal(record.series['2025'].rdIntensity, 2.8);
  assert.equal(record.series['2025'].birthRate, 5.63);
  assert.equal(record.series['2025'].deathRate, 8.04);
  assert.equal(record.series['2025'].naturalGrowthRate, -2.41);
  assert.equal(record.series['2025'].surveyedUnemployment, 5.2);
  assert.equal(record.series['2025'].energyConsumption, 61.7);
  assert.equal(record.series['2025'].coalShare, 51.4);
  assert.equal(record.series['2025'].cleanEnergyShare, 30.4);
  assert.equal(record.series['2023'].population, undefined);
  assert.match(record.populationNote, /2024–2025/);
  const benchmarks = record.populationBenchmarks.years;
  assert.equal(Object.keys(benchmarks).length, 60);
  assert.equal(benchmarks['1955'].total, 61465);
  assert.equal(benchmarks['1978'].total, 96259);
  assert.equal(benchmarks['2023'].total, 140967);
  assert.match(record.populationBenchmarks.url, /^https:\/\/www\.stats\.gov\.cn\//);
});

test('profiles match every published population year and leave all intervening gaps empty', () => {
  assert.deepEqual(benchmark.years, populationRecord.years);
  assert.equal(benchmark.url, populationRecord.url);
  assert.equal(benchmark.imageSha256, populationRecord.imageSha256);
  assert.deepEqual(atlas.years.filter(year => benchmark.years[year] && !record.series[year]),
    [1960, 1965, ...yearRange(1970, 1977)]);
  for (const year of yearRange(1949, 2025)) {
    const entry = record.series[year];
    const yearbookRow = populationRecord.years[year];
    const html = profile(year);
    const expected = {};
    for (const [field, label] of populationFields) {
      const value = entry?.[field] ?? yearbookRow?.[field === 'population' ? 'total' : field];
      if (value != null) expected[label] = `${number.format(value)} 万人`;
    }
    assert.deepEqual(populationValues(html), expected, String(year));
    assert.equal(html.includes(`href="${benchmark.url}"`), Boolean(yearbookRow), `table 2-1, ${year}`);
    assert.equal(html.includes('年暂无官方口径'), !entry && !yearbookRow, `missing, ${year}`);
    assert.equal(html.includes('<details class="atlas-extra">'), extraIndicators.some(key => Number.isFinite(entry?.[key])), `disclosure, ${year}`);
    if (entry) {
      assert.ok(html.includes(`href="${entry.url}"`), `GDP source, ${year}`);
      assert.ok(html.includes(`${number.format(entry.gdp)} 亿元人民币`), `GDP, ${year}`);
    } else if (yearbookRow) {
      assert.ok(html.includes(`${year} 年 · GDP · 无数据`), `GDP gap, ${year}`);
    }
    assert.ok(html.includes('世界银行'), `World Bank comparison, ${year}`);
  }
});

test('the CSV preserves its 48 GDP years and original prefix and matches every published cell and source', () => {
  const { fields, entries } = parseExport(record);
  assert.deepEqual(fields.slice(0, legacyFields.length), legacyFields);
  assert.equal(fields.length, new Set(fields).size);
  assert.deepEqual(fields.slice(legacyFields.length), addedFields.toSorted());
  assert.deepEqual(entries.map(row => +row.year), yearRange(1978, 2025));
  for (const csvRow of entries) {
    const { year } = csvRow;
    const entry = record.series[year];
    const source = Number(year) <= 2023 ? 'yearbook-2024-table-2-1' : 'annual-communique';
    const expected = { ...entry, year, populationSource: source };
    if (source !== 'annual-communique') {
      const { total, urban, rural } = populationRecord.years[year];
      Object.assign(expected, { population: total, urban, rural });
    }
    for (const field of fields) assert.equal(csvRow[field], String(expected[field] ?? ''), `${year} ${field}`);
  }
});

test('extra indicator disclosure follows finite values, including a lone published zero', () => {
  const missingExtras = Object.fromEntries(extraIndicators.map((field, index) => [field, [null, NaN, Infinity][index % 3]]));
  const missing = { series: { 2025: { ...record.series[1978], ...missingExtras } } };
  assert.doesNotMatch(profile(2025, missing), /<details class="atlas-extra">/);
  const blank = parseExport(missing).entries[0];
  for (const field of extraIndicators) assert.equal(blank[field], '', field);

  const series = {};
  for (const [index, field] of extraIndicators.entries()) {
    const year = 1980 + index;
    const entry = { ...record.series[1978], [field]: 0 };
    series[year] = entry;
    const html = profile(year, { series: { [year]: entry } });
    const details = html.match(/<details class="atlas-extra">([\s\S]*?)<\/details>/)?.[1];
    assert.ok(details?.includes(`年度指标 · ${year}`), `${year} ${field}`);
    assert.equal((details.match(/class="row-label"/g) || []).length, 1, field);
    assert.match(details, /class="row-value">[^<]*0/, field);
    assert.doesNotMatch(details, /undefined|NaN|\+-/, field);
  }
  const years = Object.keys(series);
  series[years[0]].earlyReleaseOnly = 17;
  series[years[0]].revision = '修订,"甲"\r\n复核';
  const { fields, entries } = parseExport({ series });
  assert.deepEqual(new Set(fields), new Set([...legacyFields, ...extraIndicators, 'earlyReleaseOnly']));
  for (const [index, csvRow] of entries.entries()) {
    for (const field of extraIndicators) {
      assert.equal(csvRow[field], field === extraIndicators[index] ? '0' : '', `${csvRow.year} ${field}`);
    }
    assert.equal(csvRow.earlyReleaseOnly, index ? '' : '17');
    assert.equal(csvRow.revision, series[csvRow.year].revision);
    assert.equal(csvRow.populationSource, '');
  }
  const regionalGdp = profile(2026, { series: { 2026: { gdp: 100, eastGdp: 0, eastGrowth: -1 } } });
  assert.ok(regionalGdp.includes('0 亿元（-1%）'));
});

test('sparse populations keep per-field precedence, zeros, gaps and traceable sources', () => {
  const variants = [undefined, 0, 13];
  const series = {}, years = {}, expected = [];
  for (const total of variants) {
    for (const urban of variants) {
      for (const fallback of [false, true]) {
        const year = 1980 + expected.length;
        series[year] = { ...record.series[1978], population: total, urban, rural: null };
        if (fallback) years[year] = { total: 20, urban: 12, rural: 8 };
        expected.push([year, total, urban, fallback]);
      }
    }
  }
  years[1960] = { total: 0 };
  const generated = { series, populationBenchmarks: { ...benchmark, years } };
  const { entries } = parseExport(generated);
  assert.deepEqual(entries.map(({ year }) => +year), expected.map(([year]) => year));
  for (const [index, [year, total, urban, fallback]] of expected.entries()) {
    const csv = entries[index];
    const values = [total ?? (fallback ? 20 : undefined), urban ?? (fallback ? 12 : undefined), fallback ? 8 : undefined];
    const sources = {}, labels = {};
    for (const [i, [field, label]] of populationFields.entries()) {
      const value = values[i];
      assert.equal(csv[field], value === undefined ? '' : String(value), `${year} ${field}`);
      if (value === undefined) continue;
      labels[label] = `${value} 万人`;
      sources[field] = (i === 0 && total !== undefined) || (i === 1 && urban !== undefined)
        ? 'annual-communique' : 'yearbook-2024-table-2-1';
    }
    const modes = [...new Set(Object.values(sources))];
    if (modes.length > 1) assert.deepEqual(Object.fromEntries(csv.populationSource.split(';').map(item => item.split('='))), sources);
    else assert.equal(csv.populationSource, modes[0] ?? '');
    const html = profile(year, generated);
    assert.deepEqual(populationValues(html), labels, String(year));
    assert.equal(html.includes(`href="${benchmark.url}"`), modes.includes('yearbook-2024-table-2-1'), String(year));
  }
  assert.deepEqual(populationValues(profile(1960, generated)), { 年末全国人口: '0 万人' });
});

test('missing values carry an explicit, sourced note instead of a substitute', () => {
  const note = notes.notes.TWN.gdp;
  assert.match(note.zh, /缺失/);
  assert.match(note.source, /^https:\/\//);
  assert.ok(note.en.length > 20);
});
