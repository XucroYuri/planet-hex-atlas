import { LANDING_CITIES, SITES, coordinates, distanceKm, downloadBlob, esc, format } from './data.js';
import { formatCount, formatYear, getLocale, htmlText, msg, registerMessages, t } from './i18n.js';
import { cityName, continentName, countryName, regionName, siteName } from './i18n-places.js';
import profiles from '../i18n/profiles.js';

registerMessages(profiles);

const compactNumber = (value, unit = '') => format(value, unit, true);
const count = formatCount;
const worldBank = (year) => msg('{year} · 世界银行', { year: formatYear(year) });

function stat(label, value, subtitle = '') {
  return `<div class="stat"><span class="stat-label">${htmlText(label)}</span><span class="stat-value">${esc(value)}</span>${subtitle ? `<small>${esc(subtitle)}</small>` : ''}</div>`;
}
function row(label, value) { return `<div><span class="row-label">${htmlText(label)}</span><span class="row-value">${esc(value)}</span></div>`; }
function button(label, key, value = '', primary = false) {
  return `<button class="panel-action${primary ? ' is-primary' : ''}" data-action="${key}" data-value="${esc(value)}">${esc(label)}</button>`;
}
function header(tag, heading, description, code, close = true) {
  return `<div class="section-tag"><span>${htmlText(tag)}</span>${code ? `<code dir="auto">${esc(code)}</code>` : ''}
    ${close ? `<button class="close-inspector" data-action="clear" aria-label="${htmlText('返回世界概览')}">${htmlText('返回')} ↗</button>` : ''}</div>
    <h1 class="inspector-heading"><bdi>${esc(heading)}</bdi></h1><p class="deck">${esc(description)}</p>`;
}
const countryButton = (country) => button(msg('打开{name}档案', { name: countryName(country) }), 'country', country.id);

function yields(id, year, value) {
  const gdp = value(id, 'gdp', year);
  const research = value(id, 'research', year);
  const science = Number.isFinite(gdp) && Number.isFinite(research) ? gdp * research / 100 : null;
  return `<section class="inspector-section"><h3>${htmlText('{year} 年产出账簿', { year: formatYear(year) })}</h3>
    <div class="detail-list">${row('粮食 · 谷物产量', compactNumber(value(id, 'grain', year), '吨'))}${row('金币 · 名义 GDP', compactNumber(gdp, '美元'))}${row('工坊 · 制造业增加值', compactNumber(value(id, 'manufacture', year), '美元'))}${row('科学 · 研发支出估算', compactNumber(science, '美元'))}</div>
    <small class="micro">${htmlText('研发支出按同年 GDP × 研发支出占比计算。')}</small></section>`;
}

function quickCity(city) {
  return `<button data-action="city" data-value="${esc(city[0])}"><span><bdi>${esc(cityName(city))}</bdi></span><span aria-hidden="true">↗</span></button>`;
}

export function renderInspector(host, ctx) {
  const { atlas, selection, year, value, cities, sites, lens } = ctx;
  const findCountry = (id) => ctx.byId.get(id);
  const observation = (id, metric, unit, concise = true) => ctx.annualStatus || format(value(id, metric, year), unit, concise);
  const people = id => observation(id, 'pop', '人');
  const economy = id => observation(id, 'gdp', '美元');
  let content;
  if (!selection) {
    const counts = atlas.counts;
    const featured = LANDING_CITIES.map((id) => cities.find((c) => c[0] === id)).filter(Boolean);
    content = header('全球图谱', msg('世界概览'), msg('从地球全景缩放到一格，查看地形、人口与城市。'), 'H3 · WGS 84', false);
    content += `<div class="atlas-stats">${stat('世界人口', people('WLD'), worldBank(year))}${stat('六角格', count(counts.cells), msg('H3 R4 · 平均边长 26 公里'))}${stat('地图地域', count(counts.regions), msg('含国家与地区'))}${stat('城市与居民点', count(counts.cities), 'GeoNames')}</div>`;
    if (featured.length) content += `<section class="inspector-section"><h3>${htmlText('从一座城市开始')}</h3><div class="quick-list">${featured.map(quickCity).join('')}</div></section>`;
    content += `<section class="inspector-section"><h3>${htmlText('比较地区与时间')}</h3>
      <div class="panel-buttons">${button(msg('打开数据台'), 'explorer', '', true)}${button(msg('九组数据顾问'), 'advisors')}${button(msg('地方议事'), 'council')}</div><div class="panel-buttons">${button(msg('标准与声明'), 'standards')}${button(msg('反馈与数据建议'), 'feedback')}</div></section>
      <p class="atlas-memo">${htmlText('点击城市或格网查看档案。观测年份会更新国家与地区指标，独立数据集的年份见各档案。')}</p>`;
    if (!ctx.annualStatus) content += yields('WLD', year, value);
  } else if (selection.type === 'country') {
    const c = selection.country;
    const features = cities.filter((city) => city[3] === c.id).slice(0, 6);
    const name = countryName(c);
    content = header('地区档案', name, [...new Set([c.name !== name ? c.name : '', continentName(c.continent)])].filter(Boolean).join(' · '), c.id);
    if (c.id === 'CHN') {
      content += renderChinaOfficial(ctx.chinaOfficial, year, ctx.annualDetailsOpen);
    } else if (c.sovereignId === 'CHN') {
      content += `<p class="atlas-memo">${htmlText('该地区按中国官方行政层级归属中华人民共和国。统计数字保留各自来源，不合并为全国总量。')}</p>`;
    }
    const note = ctx.missingNotes?.notes?.[c.id];
    if (!ctx.annualStatus && note && ctx.value(c.id, 'gdp', year) === null) {
      const entry = note.gdp || note.all;
      if (entry) content += `<p class="atlas-memo">${esc(t(entry.zh, entry.en))} <a href="${esc(entry.source)}" target="_blank" rel="noopener">${htmlText('来源')} ↗</a> <button type="button" class="link-button" data-action="feedback">${htmlText('反馈缺失或纠错')}</button></p>`;
    }
    content += `<div class="atlas-stats">${stat('人口', people(c.id), worldBank(year))}${stat('经济总量', economy(c.id), `${formatYear(year)} · ${msg('名义 GDP')} · World Bank`)}${stat('预期寿命', observation(c.id, 'life', '岁', false), worldBank(year))}${stat('电力可及率', observation(c.id, 'electric', '%', false), worldBank(year))}</div>`;
    if (lens.code) content += `<div class="detail-list">${row(lens.name, observation(c.id, lens.id, lens.unit))}</div>`;
    if (features.length) content += `<section class="inspector-section"><h3>${htmlText('主要居民点')}</h3><div class="quick-list">${features.map(quickCity).join('')}</div></section>`;
    content += `<div class="panel-buttons">${button(msg('比较历史指标'), 'explorer', '', true)}${button(msg('以此地为推演起点'), 'scenario')}${button(msg('查看顾问'), 'advisors')}${button(msg('标准与声明'), 'standards')}${button(msg('反馈与数据建议'), 'feedback')}</div>`;
    if (!ctx.annualStatus) content += yields(c.id, year, value);
    if (!c.wdi) content += `<p class="atlas-memo">${htmlText('世界银行的年度表没有可单独匹配到此地的统计序列。格网和地点档案仍可浏览。')}</p>`;
  } else if (selection.type === 'cell') {
    const { cell, level, country, lat, lon } = selection;
    const area = h3.cellArea(cell.id, 'km2');
    const land = cell.land > 0;
    const elevation = cell.elevation;
    content = header('格网档案', land ? (countryName(country) || msg('陆地格网')) : msg('海洋格网'), coordinates(cell.lat, cell.lon), `H3 R${level}`);
    content += `<div class="atlas-stats">${stat('格网人口', compactNumber(Math.round(cell.pop), '人'), `GHSL · ${formatYear(atlas.gridYear)}`)}${stat(level === 4 ? '中心高程' : '平均高程', format(elevation, '米'), 'GMT / SRTM15+')}${stat('格网面积', format(Math.round(area), 'km²'), msg('H3 球面面积'))}${stat('陆地比例', format(Math.round(cell.land * 100), '%'), msg('7 点抽样估计'))}</div>`;
    content += `<section class="inspector-section"><h3>${htmlText('地块与邻近地点')}</h3><div class="detail-list">${row('主要生态带', msg(land ? atlas.biomes[cell.biome]?.[0] || '无分类' : '海洋'))}${row('人口 / 整格面积', format(cell.pop / area, '人/km²'))}${row('格网编号', cell.id)}</div></section>`;
    const nearby = cities.filter((city) => Math.abs(city[4]-cell.lat) < .8 && distanceKm(cell.lat, cell.lon, city[4], city[5]) <= 85).slice(0, 4);
    if (nearby.length) content += `<div class="quick-list" style="margin-top:10px">${nearby.map(quickCity).join('')}</div>`;
    content += `<div class="panel-buttons">${level < 4 ? button(msg('查看 26 公里格网'), 'fine-cell', `${lat},${lon}`, true) : ''}${country && land ? countryButton(country) : ''}</div>`;
  } else if (selection.type === 'city') {
    const city = selection.item;
    const c = findCountry(city[3]);
    const nearby = sites?.filter((site) => Math.abs(site[4]-city[4]) < 1 && distanceKm(city[4], city[5], site[4], site[5]) <= 100);
    const totals = [0, 0, 0, 0];
    const waiting = msg(ctx.sitesFailed ? '加载失败' : '载入中');
    const fuels = new Map();
    for (const site of nearby || []) {
      totals[site[1]]++;
      if (site[1] === 2) fuels.set(site[7], (fuels.get(site[7]) || 0) + site[6]);
    }
    const top = [...fuels].sort((a,b) => b[1]-a[1])[0];
    const name = cityName(city);
    content = header('城市档案', name, [name !== city[1] ? city[1] : '', countryName(c) || regionName(city[8]), coordinates(city[4], city[5])].filter(Boolean).join(' · '), `GEO ${city[0]}`);
    content += `<div class="atlas-stats">${stat('居民点人口', city[6] ? compactNumber(city[6], '人') : msg('无记录'), msg('GeoNames · 居民点口径'))}${stat('邻近发电站', nearby ? count(totals[2]) : waiting, msg('WRI · 100 公里半径'))}${stat('邻近港口', nearby ? count(totals[0]) : waiting, msg('Natural Earth · 100 公里'))}${stat('邻近定期航班机场', nearby ? count(totals[1]) : waiting, msg('OurAirports · 100 公里'))}</div>`;
    content += `<section class="inspector-section"><h3>${htmlText('城市周边')}</h3><div class="detail-list">${row('最大装机能源类型', top ? `${msg(top[0])} · ${compactNumber(top[1], 'MW')}` : nearby ? msg('无记录') : waiting)}${row('行政属性', msg(city[7] ? '首都／行政中心' : '居民点'))}${row('统计范围', msg('城市中心周边 100 公里'))}</div></section>`;
    if (nearby) {
      const districts = [[totals[0], '港务区', '港口'], [totals[1], '航空区', '定期航班机场'], [totals[2], '能源区', '发电站'], [totals[3], '遗产区', '遗产组件']].filter(([total]) => total > 0);
      if (districts.length) content += `<section class="inspector-section"><h3>${htmlText('文明城区')}</h3><div class="districts">${districts.map(([total, title, type]) => `<span>${htmlText(title)}<small>${htmlText('{count} 个{type}', { count: count(total), type: msg(type) })}</small></span>`).join('')}</div><p class="atlas-memo">${htmlText('100 公里内有对应记录即显示该城区。图块建筑为人口等级示意。')}</p></section>`;
    }
    const wonders = (nearby || []).filter((entry) => entry[1] === 3);
    const uniqueWonders = [...new Map(wonders.map((site) => [site[9], site])).values()];
    if (uniqueWonders.length) content += `<section class="inspector-section"><h3>${htmlText('附近世界遗产')}</h3><div class="quick-list">${uniqueWonders.slice(0,4).map((site) => button(siteName(site), 'heritage', site[0])).join('')}</div></section>`;
    content += `<div class="panel-buttons">${button(msg('在地图显示周边设施'), 'show-sites', '', true)}${c ? countryButton(c) : ''}${button(msg('查看城市所在格'), 'fine-cell', `${city[4]},${city[5]}`)}</div>`;
  } else {
    const site = selection.item;
    const c = findCountry(site[3]);
    content = header('基础设施档案', siteName(site), [countryName(c), coordinates(site[4], site[5])].filter(Boolean).join(' · '), SITES[site[1]]);
    if (site[1] === 3) {
      content += `<div class="atlas-stats">${stat('遗产类别', msg(site[7]), 'UNESCO')}${stat('列入年份', Number.isFinite(site[6]) ? formatYear(site[6]) : msg('无记录'), msg('组件 {part}/{total}', { part: count(site[10]), total: count(site[11]) }))}</div>
        ${site[8] && site[8] !== siteName(site) ? `<p class="atlas-memo" dir="auto">${esc(site[8])}</p>` : ''}
        <div class="panel-buttons"><a class="panel-action" href="https://whc.unesco.org/en/list/${encodeURIComponent(site[9])}/" rel="noopener" target="_blank">${htmlText('UNESCO 遗产档案')} ↗</a>${button(msg('查看遗产所在格'), 'fine-cell', `${site[4]},${site[5]}`)}</div>`;
      host.innerHTML = content;
      return;
    }
    const types = ['Natural Earth', 'OurAirports', 'WRI GPPD v1.3.0'];
    content += `<div class="atlas-stats">${stat('设施类型', SITES[site[1]], types[site[1]])}${stat(site[1] === 2 ? '名义装机' : '设施编号', site[1] === 2 ? compactNumber(site[6], 'MW') : (site[7] || site[0] || msg('无编号')), site[1] === 2 ? msg(site[7]) : '')}</div>`;
    content += `<div class="panel-buttons">${button(msg('查看设施所在格'), 'fine-cell', `${site[4]},${site[5]}`, true)}${c ? countryButton(c) : ''}</div>`;
  }
  host.innerHTML = content;
  const chinaExport = host.querySelector('[data-export-china]');
  if (chinaExport) chinaExport.addEventListener('click', () => exportChinaOfficial(ctx.chinaOfficial));
}

const chinaIndustries = [
  ['primary', '第一产业'], ['secondary', '第二产业'], ['tertiary', '第三产业'],
];
const chinaPopulationFields = [
  ['population', '年末全国人口'], ['urban', '城镇常住人口'], ['rural', '乡村常住人口'],
];
const yearbookPopulationSource = 'yearbook-2024-table-2-1';
const chinaAmount = (value) => `${format(value)} 亿元`;
const chinaIncome = (value) => `${format(value)} 元`;
const chinaRate = (value) => format(value, '%');
const chinaPerMille = (value) => `${format(value)}‰`;
const chinaGrowth = (value) => `${value > 0 ? '+' : ''}${chinaRate(value)}`;
const chinaExtraFields = [
  ['birthRate', '出生率', chinaPerMille],
  ['deathRate', '死亡率', chinaPerMille],
  ['naturalGrowthRate', '自然增长率', chinaPerMille],
  ['surveyedUnemployment', '城镇调查失业率', chinaRate],
  ['energyConsumption', '能源消费总量', (value) => `${format(value)} 亿吨标准煤`],
  ['coalShare', '煤炭消费占比', chinaRate],
  ['cleanEnergyShare', '清洁能源消费占比', chinaRate],
  ['perCapitaGdp', '人均国内生产总值', chinaIncome],
  ['gni', '国民总收入', chinaAmount],
  ['laborProductivity', '全员劳动生产率', (value) => `${format(value)} 元/人`],
  ['grainOutput', '粮食产量', (value) => `${format(value)} 万吨`],
  ['merchandiseTrade', '货物进出口总额', chinaAmount],
  ['retailSales', '社会消费品零售总额', chinaAmount],
  ['rdExpenditure', '研发经费支出', chinaAmount, 'rdIntensity', (value) => `占 GDP ${chinaRate(value)}`],
  ['disposableIncome', '居民人均可支配收入', chinaIncome],
  ['urbanDisposableIncome', '城镇居民人均可支配收入', chinaIncome],
  ['ruralDisposableIncome', '农村居民人均可支配收入', chinaIncome],
  ['urbanizationRate', '常住人口城镇化率', chinaRate],
  ['eastGdp', '东部地区生产总值', chinaAmount, 'eastGrowth', chinaGrowth],
  ['centralGdp', '中部地区生产总值', chinaAmount, 'centralGrowth', chinaGrowth],
  ['westGdp', '西部地区生产总值', chinaAmount, 'westGrowth', chinaGrowth],
  ['northeastGdp', '东北地区生产总值', chinaAmount, 'northeastGrowth', chinaGrowth],
];

function chinaPopulation(entry, benchmark) {
  const values = {}, sources = {};
  for (const [key] of chinaPopulationFields) {
    const fromRelease = Number.isFinite(entry?.[key]);
    const value = fromRelease ? entry[key] : benchmark?.[key === 'population' ? 'total' : key];
    values[key] = Number.isFinite(value) ? value : undefined;
    if (Number.isFinite(value)) sources[key] = fromRelease ? 'annual-communique' : yearbookPopulationSource;
  }
  return { values, sources };
}

function renderChinaExtra(entry, year, open) {
  const rows = [];
  for (const [key, label, formatValue, extraKey, formatExtra] of chinaExtraFields) {
    const value = entry[key], extra = extraKey && entry[extraKey];
    if (!Number.isFinite(value) && !Number.isFinite(extra)) continue;
    const amount = Number.isFinite(value) ? formatValue(value) : msg('无数据');
    const suffix = Number.isFinite(extra) ? `（${formatExtra(extra)}）` : '';
    rows.push(row(label, `${amount}${suffix}`));
  }
  return rows.length ? `<details class="atlas-extra"${open ? ' open' : ''}><summary>${htmlText('年度指标 · {year}', { year })}</summary><div class="detail-list">${rows.join('')}</div></details>` : '';
}

function renderChinaOfficial(official, year, open) {
  const series = official?.series || {};
  const entry = series[year];
  const benchmarks = official?.populationBenchmarks;
  const population = chinaPopulation(entry, benchmarks?.years?.[year]);
  const yearText = formatYear(year);
  const seriesYears = Object.keys(series);
  const first = formatYear(Number(seriesYears[0] ?? 1978));
  const sources = Object.values(population.sources);
  if (!entry && !sources.length) {
    return `<p class="atlas-memo">GDP · ${htmlText('中国官方序列自 {first} 年起；{year} 年暂无官方口径，下方显示世界银行序列。', { first, year: yearText })}</p>`;
  }

  const yearbookGdp = (entry?.url && entry.url === official.source?.yearbook?.url) || entry?.revision?.includes('年鉴');
  const yearbookGdpLabel = '《中国统计年鉴 2024》表 3-1（当年价）';
  const title = htmlText('中国官方经济基准');
  const gdp = Number.isFinite(entry?.gdp)
    ? `<p>${htmlText('{year} 年国内生产总值（{revision}）：{value} 亿元人民币', {
      year: yearText,
      revision: yearbookGdp ? t(entry.revision, msg(yearbookGdpLabel)) : msg(entry.revision),
      value: format(entry.gdp),
    })}</p>`
    : `<p class="atlas-memo">${htmlText('{year} 年', { year: yearText })} · GDP · ${htmlText('无数据')}</p>`;
  const industries = chinaIndustries.filter(([key]) => Number.isFinite(entry?.[key]))
    .map(([key, label]) => row(label, chinaAmount(entry[key]))).join('');
  const populationRows = chinaPopulationFields.filter(([key]) => Number.isFinite(population.values[key]))
    .map(([key, label]) => {
      const value = population.values[key];
      const shown = getLocale() === 'zh-CN'
        ? `${format(value)} 万人`
        : format(value * 10000, '人');
      return row(label, shown);
    }).join('');
  const populationSource = sources.includes(yearbookPopulationSource) && benchmarks.url
    ? `<p class="atlas-memo"><a href="${esc(benchmarks.url)}" target="_blank" rel="noopener">${esc(t(benchmarks.source, `${msg('年鉴')} · 2024 · 2-1 · ${msg('人口')}`))} ↗</a></p>` : '';
  const gdpSource = entry?.url
    ? `<a href="${esc(entry.url)}" target="_blank" rel="noopener">${htmlText(yearbookGdp ? yearbookGdpLabel : '国家统计局公告（{date}）', { date: entry.published })} ↗</a>` : '';
  const scope = official.scope ? `<p class="atlas-memo">${esc(t(official.scope, official.scopeEn))}</p>` : '';
  const gdpNotes = entry ? `${scope}${gdpSource}
    <p class="atlas-memo">${htmlText('中国官方序列覆盖 {first}–{last} 年；后续修订可能改变当年值。', { first, last: formatYear(Number(seriesYears.at(-1))) })}</p>` : '';
  const populationNote = official.populationNote && sources.length
    ? `<p class="atlas-memo">${htmlText(official.populationNote)}</p>` : '';
  const gdpSeries = entry ? `${chinaSpark(series)}<p><button type="button" class="panel-action" data-export-china>${htmlText('下载官方序列 CSV')}</button></p>` : '';
  return `<section class="inspector-section" data-china-official><h3>${title}</h3>${gdp}
    ${industries || populationRows ? `<div class="detail-list">${industries}${populationRows}</div>` : ''}
    ${entry ? renderChinaExtra(entry, yearText, open) : ''}${gdpNotes}${populationSource}${populationNote}${chinaPopulationSpark(official)}${gdpSeries}</section>`;
}

function chinaPopulationSpark(official) {
  const byYear = new Map();
  for (const [year, entry] of Object.entries(official.populationBenchmarks?.years || {})) {
    if (Number.isFinite(entry.total)) byYear.set(Number(year), entry.total);
  }
  for (const [year, entry] of Object.entries(official.series || {})) {
    if (Number.isFinite(entry.population)) byYear.set(Number(year), entry.population);
  }
  return chinaSparkline([...byYear], 'data-china-population',
    '1949–2025 年官方年末人口（万人，线性刻度）', '官方年末人口 · 1949–2025 · 万人');
}

function chinaSpark(series) {
  const points = Object.entries(series)
    .filter(([, entry]) => Number.isFinite(entry.gdp) && entry.gdp > 0)
    .map(([year, entry]) => [Number(year), Math.log10(entry.gdp)]);
  return chinaSparkline(points, 'data-china-series',
    '1978–2025 年官方 GDP（亿元人民币，对数刻度）', '官方 GDP · 1978–2025 · 对数刻度');
}

function chinaSparkline(points, attribute, label, caption) {
  if (points.length < 2) return '';
  points.sort((a, b) => a[0] - b[0]);
  const width = 320, height = 88, pad = 6;
  const values = points.map(([, value]) => value);
  const min = Math.min(...values), max = Math.max(...values);
  const first = points[0][0], last = points.at(-1)[0];
  const x = (year) => pad + ((year - first) / (last - first)) * (width - pad * 2);
  const y = (value) => height - pad - (max === min ? .5 : (value - min) / (max - min)) * (height - pad * 2);
  const coords = points.map(([year, value]) => `${x(year).toFixed(1)} ${y(value).toFixed(1)}`);
  const line = coords.map((point, index) => `${index ? 'L' : 'M'}${point}`).join(' ');
  const area = `M${pad} ${height - pad} ${coords.map((point) => `L${point}`).join(' ')} L${width - pad} ${height - pad} Z`;
  return `<figure class="china-spark" ${attribute}><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${htmlText(label)}"><path class="spark-area" d="${area}"/><path class="spark-line" d="${line}"/></svg><figcaption>${htmlText(caption)}</figcaption></figure>`;
}

export function chinaOfficialCsv(official) {
  // Preserve positional consumers of the original header. Discover additions across all GDP years.
  const prefix = ['year', 'gdp', 'primary', 'secondary', 'tertiary', 'manufacturing', 'realGrowthPercent',
    'revision', 'published', 'population', 'urban', 'rural', 'populationSource', 'perCapitaGdp', 'gni',
    'laborProductivity', 'grainOutput', 'merchandiseTrade', 'retailSales', 'rdExpenditure', 'disposableIncome',
    'urbanizationRate', 'url'];
  const years = Object.entries(official.series || {}).sort(([a], [b]) => Number(a) - Number(b));
  const added = new Set(years.flatMap(([, entry]) => Object.keys(entry)));
  for (const field of prefix) added.delete(field);
  const fields = [...prefix, ...[...added].sort()];
  const quote = (value) => {
    if (value == null || typeof value === 'number' && !Number.isFinite(value)) return '';
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [fields.map(quote).join(',')];
  for (const [year, entry] of years) {
    const population = chinaPopulation(entry, official.populationBenchmarks?.years?.[year]);
    const sources = [...new Set(Object.values(population.sources))];
    const populationSource = sources.length > 1
      ? Object.entries(population.sources).map(([key, source]) => `${key}=${source}`).join(';') : sources[0];
    const values = { ...entry, ...population.values, year, populationSource };
    lines.push(fields.map((field) => Object.hasOwn(values, field) ? quote(values[field]) : '').join(','));
  }
  return `\ufeff${lines.join('\n')}\n`;
}

function exportChinaOfficial(official) {
  const blob = new Blob([chinaOfficialCsv(official)], { type: 'text/csv;charset=utf-8' });
  downloadBlob(blob, 'orbis-china-official.csv');
}

const advisors = [
  ['人口', 'pop', '从人口总量与劳动年龄人口看地区规模和年龄结构。'],
  ['经济', 'income', '比较不同经济体的人均产出，核对汇率与观察年份。'],
  ['产业', 'industry', '对照工业、农业与服务业增加值份额。'],
  ['贸易', 'trade', '观察进出口总量占 GDP 的比例，小型经济体可能超过 100%。'],
  ['健康', 'life', '用预期寿命观察总体生存状况，结合卫生支出比较。'],
  ['教育与连接', 'school', '检查中学注册与互联网使用的覆盖差异。'],
  ['能源', 'electric', '结合电力可及率、可再生能源占比和名义装机。'],
  ['环境', 'co2', '比较人均排放、森林覆盖和格网的自然生态带。'],
  ['聚居与基础设施', 'urban', '查看城市人口比例及居民点周边机场、港口与电厂。'],
];

export function renderAdvisors(host, ctx) {
  const place = countryName(ctx.country) || msg('世界');
  const code = ctx.country?.id || 'WLD';
  host.innerHTML = `<p class="method">${htmlText('{place} · {year} 年。选择一个议题切换地图着色，可在数据台对照其他地区与历史年份。', { place, year: formatYear(ctx.year) })}</p><div class="source-grid">${advisors.map(([title, id, copy]) => {
    const metric = ctx.metrics.find((m) => m.id === id);
    const value = ctx.value(code, id, ctx.year);
    return `<article><h3>${htmlText(title)}</h3><p>${htmlText(copy)}</p><p>${esc(metric.name)} · <strong>${esc(compactNumber(value, metric.unit))}</strong></p>${button(msg('在图谱查看'), 'lens', id)}</article>`;
  }).join('')}</div>`;
}

export function renderSources(host, atlas) {
  const items = [
    ['Natural Earth', '1:10m 国界、港口、城市译名与 1:50m 河湖，公共领域。地域以地图数据集的几何要素计数。', 'https://www.naturalearthdata.com/about/terms-of-use/'],
    ['GHSL · 欧洲委员会联合研究中心', 'GHS-POP R2023A，2020 年、Mollweide 投影、1 公里人口估算。像素中心随人数归入所在 H3 格。', 'https://human-settlement.emergency.copernicus.eu/ghs_pop2023.php'],
    ['GMT / SRTM15+ 与极区补充数据', '六角格中心高程和海底深度、地形底图，采用 6 弧分全球格网。', 'https://www.generic-mapping-tools.org/remote-datasets/earth-relief.html'],
    ['RESOLVE Ecoregions 2017', '陆域生态区提供主要生态带。数据按 CC BY 4.0 使用。', 'https://ecoregions.appspot.com/'],
    ['世界银行 · World Development Indicators', '保留各经济体各年份的原始报告值。无记录的年份和地域显示缺失，世界合计使用 WLD 序列。须通过指标元数据了解来源和特殊条款。', 'https://datatopics.worldbank.org/world-development-indicators/'],
    ['GeoNames', '居民点位置、人口和别名，按 CC BY 4.0 使用。选取达到 4.2 万人口的居民点、首都及每个源数据双字母地域代码的前六名。各地居民点口径可能不同。', 'https://www.geonames.org/export/'],
    ['OurAirports', '定期航班中的大、中型机场，公共领域数据。', 'https://ourairports.com/data/'],
    ['WRI Global Power Plant Database', 'v1.3.0，CC BY 4.0。位置、燃料和名义装机反映数据库发布时点。', 'https://datasets.wri.org/dataset/globalpowerplantdatabase'],
    ['UNESCO 世界遗产名录', '从 WHC001 提取名称、年份、分类和名录组件坐标。衍生坐标表以相同的 CC BY-SA 4.0 许可提供；复合遗产在地图上可能有多个点。', 'https://data.unesco.org/explore/dataset/whc001/'],
    ['H3', '球面分层格网，R2、R3、R4 随缩放切换。R4 平均边长约 26 公里。', 'https://h3geo.org/docs/core-library/restable/'],
    ['usaciv · Andrej Karpathy', '沿用 Python 与 Canvas 2D 的组合，并以 MIT 许可复用城市、地形、港口和机场的绘制代码。建筑表示数据等级，轮廓为示意。', 'https://karpathy.ai/usaciv/'],
  ];
  host.innerHTML = `<p class="method">${htmlText('地图边界沿用 Natural Earth。国家或地区层以面状着色表示同一统计单位的观测。格网人口来自单独的 {year} 年估算，与世界银行年度合计的口径有差异。R2/R3 人口按 H3 父子关系聚合。', { year: formatYear(atlas.gridYear) })}</p>
    <div class="source-grid">${items.map(([name, text, url]) => `<article><h3>${htmlText(name)}</h3><p>${htmlText(text)}</p><a href="${url}" target="_blank" rel="noopener">${htmlText('查看数据与条款')} ↗</a></article>`).join('')}</div>
    <p class="method">${htmlText('年度指标和事件推演分别使用观测数据与公开模型假设。推演计算运行在你的浏览器中。')}<br>${htmlText('可视化方法：按指标分布自动选择等距、分位数、自然断点、对数与发散分级，并在图例公开断点。')} <a href="https://github.com/XucroYuri/planet-hex-atlas/blob/main/docs/visualization.md" target="_blank" rel="noopener">${htmlText('查看分级方法')} ↗</a></p>
    <div class="panel-buttons"><a class="panel-action" href="./data/atlas.json" download="orbis-atlas-sources.json">${htmlText('下载指标与来源清单')}</a><a class="panel-action" href="./data/ATTRIBUTION.txt" target="_blank" rel="noopener">${htmlText('完整署名与许可')}</a><a class="panel-action" href="./data/source-lock.json" download>${htmlText('下载源文件校验值')}</a>${button(msg('标准与声明'), 'standards')}${button(msg('反馈与数据建议'), 'feedback')}</div>
    <section class="about-build"><h3>${htmlText('关于与版本')}</h3>
      <div data-changelog><h4>${htmlText('数据更新')}</h4><p>${htmlText('更新日志载入中…')}</p></div>
      <div data-citation hidden><h4>${htmlText('引用本站')}</h4><p data-citation-text></p><div class="panel-buttons"><button type="button" class="panel-action" data-copy-citation>${htmlText('复制引用')}</button><span class="citation-status" data-citation-status role="status"></span></div></div>
      <p data-build>${htmlText('版本信息载入中…')}</p>
      <p>${htmlText('数据规模：{regions} 个地域、{metrics} 项指标、{years} 年、{cells} 个 H3 R4 格网', {
        regions: formatCount(atlas.countries.length), metrics: formatCount(atlas.metrics.length),
        years: formatCount(atlas.years.length), cells: formatCount(atlas.counts.cells),
      })}</p>
      <p>${htmlText('无第三方分析或广告脚本；所有交互在你的浏览器中运行。')}</p>
      <p>${htmlText('代码以 MIT 许可发布；数据按各来源许可使用。')} <a href="https://github.com/XucroYuri/planet-hex-atlas/blob/main/LICENSE" target="_blank" rel="noopener">MIT License ↗</a> · <a href="./data/ATTRIBUTION.txt" target="_blank" rel="noopener">${htmlText('完整署名与许可')} ↗</a></p>
      <div class="panel-buttons"><a class="panel-action" href="https://github.com/XucroYuri/planet-hex-atlas" target="_blank" rel="noopener">${htmlText('开源仓库')} ↗</a><a class="panel-action" href="https://github.com/XucroYuri/planet-hex-atlas/issues" target="_blank" rel="noopener">${htmlText('反馈与数据建议')} ↗</a></div>
    </section>`;
  const build = host.querySelector('[data-build]');
  const changelog = host.querySelector('[data-changelog]');
  fetch('data/changelog.json', { cache: 'no-store' }).then((response) => response.ok ? response.json() : null).then((log) => {
    if (!changelog?.isConnected) return;
    if (!Array.isArray(log?.entries) || !log.entries.length) { changelog.hidden = true; return; }
    const zhInterface = /^zh/i.test(document.documentElement.lang || '');
    changelog.innerHTML = `<h4>${htmlText('数据更新')}</h4><ol>${log.entries.map((entry) => {
      const text = zhInterface ? entry.zh : entry.en;
      const link = entry.url ? ` <a href="${esc(entry.url)}" target="_blank" rel="noopener">↗</a>` : '';
      return `<li><time datetime="${esc(entry.date)}">${esc(entry.date)}</time> ${esc(text)}${link}</li>`;
    }).join('')}</ol>`;
  }).catch(() => { if (changelog) changelog.hidden = true; });
  // A page already open (or restored offline) may belong to an older release.
  const snapshot = new URL(document.baseURI).pathname.match(/^\/r\/([0-9a-f]{16})\/$/)?.[1];
  if (snapshot) build.textContent = snapshot;
  fetch('/release.json', { cache: 'no-store' }).then((response) => response.ok ? response.json() : null).catch(() => null).then((info) => {
    if (!build.isConnected) return;
    if (snapshot && info?.snapshot !== snapshot) info = { snapshot };
    if (!info?.snapshot) { build.textContent = msg('版本信息暂不可用。'); return; }
    const date = info.builtAt ? new Date(info.builtAt) : null;
    const shown = date && Number.isFinite(date.valueOf())
      ? new Intl.DateTimeFormat(document.documentElement.lang || 'zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
      : '';
    build.innerHTML = (shown ? htmlText('当前快照 {snapshot} · 构建于 {date}', { snapshot: info.snapshot, date: shown }) : esc(info.snapshot))
      + (info.previous ? `<br>${htmlText('上一版快照 {previous}', { previous: info.previous })}` : '');
    const citation = host.querySelector('[data-citation]');
    const citationText = host.querySelector('[data-citation-text]');
    const status = host.querySelector('[data-citation-status]');
    const copy = host.querySelector('[data-copy-citation]');
    if (citation && citationText && copy) {
      const url = 'https://earth.xuyu.net/';
      const text = shown ? msg('寰宇图志（Orbis Atlas），快照 {snapshot}，构建于 {date}。{url}', {
        snapshot: info.snapshot, date: shown, url,
      }) : `${msg('寰宇图志')} · ${info.snapshot} · ${url}`;
      citationText.textContent = text;
      citation.hidden = false;
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(text); status.textContent = msg('引用已复制'); }
        catch { status.textContent = msg('复制失败，请手动选择引用文本。'); }
      });
    }
  });
}
