import { AtlasMap } from './map.js';
import { LANDING_CITIES, LOCAL_LENSES, SITES, TERRAIN, TILE_KM, clamp, coordinates, downloadBlob, esc, format, formatDistance, load, localizeMetric } from './data.js';
import { formatCount, formatPercent, formatYear, getLocale, htmlText, localizePage, msg, saveLocalePreference, yearLabel, t, loadLocalePack } from './i18n.js';
import { createObservationStore } from './observation-store.js';
import { researchModes } from './research.js';
import { cityName, citySearchNames, continentName, countryName, countrySearchNames, createPlaceSearch, regionName, searchKey, siteName } from './i18n-places.js';
import { renderAdvisors, renderInspector, renderSources } from './inspector.js';

const $ = (id) => document.getElementById(id);
const state = {
  lens: TERRAIN,
  year: 2023,
  selection: null,
  options: { grid: true, labels: true, art: true, sites: new Set() },
  cities: [],
  level: 2,
};
const dialog = $('overlay');
const dialogBody = $('overlay-body');
const canvas = $('atlas-map');
const readNumber = (value) => value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
let atlas;
let map;
let byId;
let lenses;
let playback = null;
let toastTimer;
let feedbackRevision = 0;
let latestMapAction;
let mapInputRevision = 0;
let sitePromise;
let heritagePromise;
let searchPlaces;
let focusBeforeDialog;
let navigationRevision = 0;
let yearRequest = 0;
let failedYear;
let detailPromise;
let cityPromise;
let observations;
let dialogRequest;

const value = (id, metric, year) => observations?.value(id, metric, year) ?? null;
const itemCountry = () => state.selection?.country || byId.get(state.selection?.item?.[3]) || null;

function notify(message, revision = ++feedbackRevision) {
  if (revision !== feedbackRevision) return;
  const toast = $('map-toast');
  const status = $('map-feedback');
  if (toast.textContent !== message) toast.textContent = message;
  if (status.textContent !== message) status.textContent = message;
  toast.setAttribute('data-visible', '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.removeAttribute('data-visible');
    status.textContent = '';
  }, 4200);
}

function annualStatus() {
  if (observations.ready(state.year)) return '';
  return msg(failedYear === state.year ? '加载失败' : '观测数据加载中');
}

let renderedProfile;
let annualDetailsOpen = false;

function controlSelector(control) {
  if (control.matches('[data-action]')) {
    const action = `[data-action="${CSS.escape(control.dataset.action)}"]`;
    return control.hasAttribute('data-value') ? `${action}[data-value="${CSS.escape(control.dataset.value)}"]` : `${action}:not([data-value])`;
  }
  if (control.matches('a[href]')) return `a[href="${CSS.escape(control.getAttribute('href'))}"]`;
  if (control.matches('summary')) return '.atlas-extra > summary';
  if (control.matches('[data-export-china]')) return '[data-export-china]';
}

function render() {
  const host = $('inspector');
  const { selection } = state;
  const id = selection?.type === 'site' ? `${selection.item[1]}:${selection.item[0]}`
    : selection?.cell?.id ?? selection?.item?.[0] ?? selection?.country?.id;
  const profile = selection ? `${selection.type}:${id}` : 'world';
  const same = profile === renderedProfile;
  const active = document.activeElement;
  const ownsFocus = host.contains(active);
  const ownsReturn = host.contains(focusBeforeDialog);
  const previousControl = ownsFocus ? active : ownsReturn ? focusBeforeDialog : null;
  const selector = same && previousControl && controlSelector(previousControl);
  annualDetailsOpen = same && (host.querySelector('.atlas-extra')?.open ?? annualDetailsOpen);
  renderedProfile = profile;
  renderInspector(host, { ...state, atlas, byId, value, annualDetailsOpen, annualStatus: annualStatus() });
  const target = (selector && host.querySelector(selector)) || host;
  if (ownsFocus && active !== target) target.focus({ preventScroll: true });
  if (ownsReturn) focusBeforeDialog = target;
}

function changeLens(lens, annualChanged = false) {
  const previous = map.lens;
  if (lens === previous && !annualChanged) return;
  state.lens = lens;
  if (lens !== previous) {
    $('lens-label').textContent = lens.name;
    for (const button of $('lens-panel').querySelectorAll('[data-lens]')) button.setAttribute('aria-pressed', String(button.dataset.lens === lens.id));
  }
  // Terrain, biomes and grid measurements are independent of the observation year.
  if (lens !== previous || lens.code) {
    const values = new Map();
    if (lens.code && observations.ready(state.year)) for (const country of atlas.countries) values.set(country.id, value(country.id, lens.id, state.year));
    const classifier = map.setLens(lens, values);
    if (lens.code && !map.detailsReady) void loadDetails().catch(() => {});
    renderLegend(classifier, lens);
  }
  const status = annualStatus();
  $('year-status').classList.toggle('year-unavailable', Boolean(status));
  $('retry-year').hidden = !status || failedYear !== state.year;
  $('export-map').disabled = Boolean(lens.code && status);
  const note = status ? `${formatYear(state.year)} · ${status}` : lens.code ? msg('着色按同一观测年份')
    : msg('格网人口固定为 {year} 年估算', { year: formatYear(atlas.gridYear) });
  if ($('time-note').textContent !== note) $('time-note').textContent = note;
  // Only a country shows the selected metric. Both world and country show annual data.
  const countryProfile = state.selection?.type === 'country';
  if ((annualChanged && (!state.selection || countryProfile)) || (countryProfile && (previous?.code || lens.code))) render();
}

const METHOD_LABELS = {
  equal: ['等距分级', 'Equal interval'],
  jenks: ['自然断点', 'Natural breaks'],
  quantile: ['分位数分级', 'Quantile'],
  logEqual: ['对数等距分级', 'Log interval'],
  logJenks: ['自然断点（对数）', 'Natural breaks (log)'],
  logQuantile: ['分位数（对数）', 'Quantile (log)'],
  percentEqual: ['百分比等距', 'Equal percent'],
  percentQuantile: ['百分比分位数', 'Quantile percent'],
  diverging: ['对称发散', 'Diverging'],
  fixed: ['固定分级', 'Fixed classes'],
  empty: ['无数据', 'No data'],
};
const methodLabel = (method) => { const [zh, en] = METHOD_LABELS[method] || METHOD_LABELS.equal; return t(zh, en); };

function renderLegend(classifier, lens) {
  const { year, options } = state;
  const legend = $('legend');
  if (lens.id === 'terrain' || lens.id === 'biome') {
    const colors = lens.id === 'terrain'
      ? [['#5c8799', '海洋'], ['#6e957c', '低地'], ['#c7a77d', '高地'], ['#d8e2d8', '冰盖']]
      : [1, 3, 6, 7, 11, 13, 15].map((key) => atlas.biomes[key]).map(([label, color]) => [color, label]);
    if (lens.id === 'terrain') colors.push(['#fbdb92', '城市']);
    for (const index of options.sites) colors.push([['#7bd4d7', '#f1ead4', '#eead69', '#e7a7a8'][index], SITES[index]]);
    legend.innerHTML = `<div class="legend-title">${htmlText(lens.id === 'terrain' ? '地形与居民点' : '主要生态带')}</div><div class="legend-keys">${colors.map(([color, label]) => `<span><i style="--key:${color}"></i>${htmlText(label)}</span>`).join('')}</div>`;
    return;
  }
  const suffix = lens.code ? ` · ${formatYear(year)}` : ['gridPop', 'density'].includes(lens.id) ? ` · ${formatYear(atlas.gridYear)}` : '';
  if (!classifier || classifier.method === 'empty') {
    const description = (lens.code && annualStatus()) || msg('当前视图无可用数据');
    legend.innerHTML = `<div class="legend-title">${esc(lens.name + suffix)}</div><div class="legend-sub"><span>${esc(description)}</span></div>`;
    return;
  }
  const unit = lens.unit;
  const legendNumber = new Intl.NumberFormat(getLocale(), { maximumSignificantDigits: 3 });
  const legendCompact = new Intl.NumberFormat(getLocale(), { notation: 'compact', maximumSignificantDigits: 2 });
  const number = (n) => (Math.abs(n) >= 1e4 ? legendCompact.format(n) : legendNumber.format(n));
  const label = (n) => (unit === '%' ? `${number(n)}%` : `${number(n)} ${msg(unit || '')}`.trim());
  const signed = classifier.domain[0] < 0;
  const joinRange = (a, b) => (signed
    ? htmlText('{a} 至 {b}', { a: label(a), b: label(b) })
    : `${esc(label(a))}–${esc(label(b))}`);
  const visible = classifier.entries;
  const zeroClass = classifier.entries[0]?.zero === true;
  const maxShare = Math.max(...visible.map((entry) => entry.count), 1);
  const classes = visible.map((entry, index) => {
    let text;
    if (entry.zero) text = esc(label(0));
    else if (index === (zeroClass ? 1 : 0)) text = `≤ ${esc(label(entry.to))}`;
    else if (index === visible.length - 1) text = `≥ ${esc(label(entry.from))}`;
    else text = joinRange(entry.from, entry.to);
    const share = classifier.total ? entry.count / classifier.total : 0;
    return `<li class="legend-class${entry.count ? '' : ' legend-empty'}" title="${text} · ${formatPercent(share * 100)} · ${htmlText('{n} 个', { n: formatCount(entry.count) })}"><i style="--key:${entry.color}"></i><span class="legend-range">${text}</span>${entry.count ? `<span class="legend-share" aria-hidden="true"><b style="--share:${(entry.count / maxShare * 100).toFixed(1)}%;--key:${entry.color}"></b></span>` : `<span class="legend-count">${htmlText('{n} 个', { n: formatCount(0) })}</span>`}</li>`;
  }).join('');
  const missing = classifier.missing;
  legend.innerHTML = `<div class="legend-title">${esc(lens.name + suffix)}</div>
    <div class="legend-method">${htmlText('{method} · {n} 级', { method: methodLabel(classifier.method), n: formatCount(classifier.entries.length) })}${classifier.transform === 'log' ? ' · ' + htmlText('对数轴') : ''}</div>
    <ul class="legend-classes">${classes}${missing ? `<li class="legend-class legend-missing"><i style="--key:${classifier.missingColor}"></i><span class="legend-range">${htmlText('缺失 {n}', { n: formatCount(missing) })}</span><span class="legend-share" aria-hidden="true"></span></li>` : ''}</ul>
    ${lens.code ? `<div class="legend-sub"><span>${htmlText('{count}/{total} 地域有数据', {
      count: formatCount(classifier.total), total: formatCount(atlas.countries.length),
    })}</span><span>${htmlText('2–98% 截尾分级')}</span></div>` : `<div class="legend-sub"><span>${htmlText('按当前视图抽样标定')}</span><span>${htmlText('2–98% 截尾分级')}</span></div>`}`;
}

const readYear = year => observations.ensureYear(year).then(() => true, () => false);

async function changeYear(year, pending) {
  const chosen = clamp(year, atlas.years[0], atlas.years.at(-1));
  const request = ++yearRequest;
  state.year = chosen;
  $('year').value = chosen;
  const yearText = formatYear(chosen);
  if ($('year-label').textContent !== yearText) $('year-label').textContent = yearText;
  $('year').setAttribute('aria-valuetext', yearLabel(chosen));
  if (!observations.ready(chosen)) {
    failedYear = undefined;
    changeLens(state.lens, true);
    updatePlayButton();
    const loaded = await (pending ?? readYear(chosen));
    if (!loaded && request === yearRequest && !observations.ready(chosen)) {
      failedYear = chosen;
      setPlaying(false);
    }
  }
  if (request === yearRequest) {
    changeLens(state.lens, true);
    updatePlayButton();
  }
}

function summarizeMap(camera, level) {
  state.level = level;
  const flat = map?.projection === 'flat';
  $('projection').textContent = msg(flat ? '球面' : '展图');
  $('projection').setAttribute('aria-label', msg(flat ? '切换为球面' : '切换为平面地图'));
  $('bearing').textContent = coordinates(camera.lat, camera.lon);
  $('scale-indicator').textContent = `H3 R${level} · \u2068${formatDistance(TILE_KM[level])}\u2069`;
}

function captureMapProblem() {
  const action = latestMapAction;
  return message => { if (action === latestMapAction) notify(message); };
}

async function loadSites() {
  if (!sitePromise) {
    const report = captureMapProblem();
    if (state.sitesFailed) {
      state.sitesFailed = false;
      if (state.selection?.type === 'city') render();
    }
    sitePromise = Promise.all([load('sites.json'), loadHeritage()]).then(([facilities, heritage]) => {
      const items = facilities.concat(heritage);
      state.sitesFailed = false;
      state.sites = items;
      map.setSites(items);
      if (state.selection?.type === 'city') render();
      return items;
    }).catch(() => {
      sitePromise = null;
      state.sitesFailed = true;
      if (state.selection?.type === 'city') render();
      report(msg('设施数据加载失败。可再次打开设施图层。'));
      return [];
    });
  }
  return sitePromise;
}

function setCities(cities) {
  state.cities = cities;
  map.setCities(cities);
  if (!state.selection || ['country', 'cell'].includes(state.selection.type)) render();
}

function loadCities() {
  if (!cityPromise) {
    cityPromise = load('cities.json').then((cities) => {
      setCities(cities);
      return cities;
    }).catch((error) => { cityPromise = null; throw error; });
  }
  return cityPromise;
}

function loadDetails() {
  if (!detailPromise) {
    const report = captureMapProblem();
    detailPromise = Promise.all([load('outlines.json'), load('water.json'), loadCities()]).then(([outlines,water]) => {
      map.setGeography(outlines,water); map.detailsReady = true;
    }).catch((error) => {
      detailPromise = null;
      map.detailRequested = true; // Wait for the next camera change before retrying a failed detail load.
      report(t('地图细节加载失败，请缩放重试。','Map details could not be loaded. Zoom to retry.'));
      throw error;
    });
  }
  return detailPromise;
}

function loadHeritage() {
  if (!heritagePromise) {
    heritagePromise = load('heritage-points.json').then((items) => { state.heritage = items; return items; }).catch((error) => { heritagePromise = null; throw error; });
  }
  return heritagePromise;
}

function setSelection(selection) {
  navigationRevision++;
  state.selection = selection;
  map.setSelection(selection);
  render();
  if (selection?.type === 'cell' && !map.detailsReady) void loadDetails().catch(() => {});
  if (selection?.type === 'city') void loadSites();
  const profile = $('view-selection');
  profile.hidden = !selection;
  if (selection) profile.textContent = msg('打开{name}档案', { name: $('inspector').querySelector('h1').textContent });
}

function chooseCountry(id, center = true) {
  const country = byId.get(id);
  if (!country) return;
  setSelection({ type: 'country', country });
  if (center) {
    const [west, south, east, north] = country.bounds;
    const span = Math.max(north - south, east - west > 175 ? (north - south) * 1.7 : east - west, 3);
    map.focus(country.lat, country.lon, clamp((map.width || 700) / (span * 1.38), map.minScale || 1, 85));
  }
}

function chooseCity(id, center = true) {
  const city = state.cities.find((item) => item[0] === id);
  if (!city) return;
  if (center) map.focus(city[4], city[5], 59);
  setSelection({ type: 'city', item: city });
}

async function chooseCell(lat, lon, precise = true) {
  const request = ++navigationRevision;
  if (precise) map.focus(lat, lon, 77);
  const result = await map.details(lat, lon, precise ? 4 : state.level);
  if (result && request === navigationRevision) setSelection(result);
}

let hoverTarget;
let hoverDismissed = false;

function showHover(x, y, label, description, target) {
  const tip = $('map-tooltip');
  if (target !== hoverTarget && (target !== undefined || !map?.pointers.size)) {
    hoverDismissed = false;
    hoverTarget = target;
  }
  tip.hidden = !label || hoverDismissed;
  if (tip.hidden) return;
  const left = clamp(x + 12, 8, Math.max(8, map.width - 225));
  const top = clamp(y + 12, 8, Math.max(8, map.height - 60));
  tip.style.transform = `translate(${left}px, ${top}px)`;
  if (tip.firstElementChild.textContent !== label) tip.firstElementChild.textContent = label;
  if (tip.lastElementChild.textContent !== description) tip.lastElementChild.textContent = description;
}

function renderLenses() {
  const container = $('lens-panel');
  const groups = new Map();
  for (const lens of lenses) {
    if (!groups.has(lens.group)) groups.set(lens.group, []);
    groups.get(lens.group).push(lens);
  }
  container.innerHTML = Array.from(groups, ([group, entries]) => `<h3>${esc(group)}</h3><div class="lens-grid">${entries.map((lens) => `<button data-lens="${esc(lens.id)}" aria-pressed="${state.lens.id === lens.id}">${esc(lens.name)}</button>`).join('')}</div>`).join('');
  container.insertAdjacentHTML('beforeend', `<div class="lens-flags">
    <label><input type="checkbox" data-option="grid" checked> ${htmlText('格网')}</label>
    <label><input type="checkbox" data-option="labels" checked> ${htmlText('地名')}</label>
    <label><input type="checkbox" data-option="art" checked> ${htmlText('文明地块绘制')}</label>
    ${SITES.map((name, index) => `<label><input type="checkbox" data-site="${index}"> ${esc(name)}</label>`).join('')}
  </div>`);
}

function showLenses(visible, returnFocus = false) {
  $('lens-button').setAttribute('aria-expanded', String(visible));
  $('lens-panel').hidden = !visible;
  if (visible) $('lens-panel').querySelector('[aria-pressed="true"]')?.focus();
  else if (returnFocus) $('lens-button').focus();
}

function syncOptions() {
  for (const input of $('lens-panel').querySelectorAll('[data-site]')) input.checked = state.options.sites.has(+input.dataset.site);
  map.setOptions(state.options);
  if (['terrain', 'biome'].includes(state.lens.id)) renderLegend(map.classifier, state.lens);
  if (state.options.sites.size) void loadSites();
}

function updatePlayButton() {
  const button = $('play-years');
  const replay = !playback && state.year === atlas.years.at(-1) && observations.ready(state.year);
  let label = msg(playback ? '暂停历史年份' : '播放历史年份');
  if (replay) label += ` · ${formatYear(atlas.years[0])}–${formatYear(state.year)}`;
  const icon = playback ? 'Ⅱ' : replay ? '↻' : '▶';
  if (button.title !== label) {
    button.setAttribute('aria-label', label);
    button.title = label;
  }
  if (button.firstElementChild.textContent !== icon) button.firstElementChild.textContent = icon;
}

function setPlaying(playing) {
  if (Boolean(playback) === playing) return;
  if (playback) clearTimeout(playback.timer);
  const run = playback = playing ? {} : null;
  // The year output remains live during playback. Avoid queuing an entire profile for each frame.
  $('inspector').setAttribute('aria-live', playing ? 'off' : 'polite');
  updatePlayButton();
  if (!run) return;
  const last = atlas.years.at(-1);
  function scheduleNext() {
    if (playback !== run) return;
    if (state.year === last) { setPlaying(false); return; }
    const next = state.year + 1;
    // Read one frame ahead while the current year is visible. An error belongs to its own year.
    const pending = readYear(next);
    run.timer = setTimeout(async () => {
      if (playback !== run) return;
      await changeYear(next, pending);
      scheduleNext();
    }, 540);
  }
  const start = () => {
    if (playback !== run) return;
    if (state.year === last) void changeYear(atlas.years[0]).then(scheduleNext);
    else scheduleNext();
  };
  if (!observations.ready(state.year)) void changeYear(state.year).then(() => {
    if (playback === run) start();
  });
  else start();
}

function changeTabs(mode) {
  for (const button of document.querySelectorAll('[data-view]')) {
    const active = button.dataset.view === mode;
    button.classList.toggle('current', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function chooseLanguage(tag) {
  const locale = saveLocalePreference(tag);
  if (!locale || locale === getLocale()) return;
  const url = new URL($('workspace').dataset.ready === 'true' ? mapLink() : location.href);
  url.searchParams.set('lang', locale);
  location.replace(url);
}

const modeTitles = { council: '地方议事', explorer: '数据台', scenario: '百年推演', advisors: '数据顾问', sources: '数据来源与方法', search: '搜索地图', standards: '标准与声明', feedback: '反馈与数据建议', history:'更多研究', space:'更多研究', markets:'更多研究', coverage:'更多研究' };
const REPOSITORY = 'https://github.com/XucroYuri/planet-hex-atlas';

function insertStandards(host, official) {
  host.innerHTML = `
    <p class="method">${htmlText('本图是使用公开数据制作的科学可视化交互地图，不是经自然资源主管部门审核的标准地图，尚未取得审图号，也不作为任何领土主张或边界表达的依据。正式发布标准地图请使用自然资源部标准地图服务。')}</p>
    <section class="standard-status" data-standard-status hidden><h3>${htmlText('标准核查状态')}</h3><p class="method" data-standard-summary></p><ul data-standard-items></ul></section>
    <div class="source-grid">
      <article><h3>${htmlText('地图审核与标准地图')}</h3><p>${htmlText('《地图管理条例》要求公开的世界地图、历史地图等依法送审。自然资源部提供免费标准地图与审核服务，并说明规范用图需经审核、标准地图可免费下载。')}</p><a href="https://www.ngcc.cn/xwzx/ywcg/202401/t20240103_1233.html" target="_blank" rel="noopener">${htmlText('自然资源部：标准地图服务说明')} ↗</a><br><a href="http://bzdt.ch.mnr.gov.cn/" target="_blank" rel="noopener">${htmlText('标准地图服务系统')} ↗</a><br><a href="http://bzdt.ch.mnr.gov.cn/download.html?superclassName=%E4%B8%96%E7%95%8C%E5%9C%B0%E5%9B%BE" target="_blank" rel="noopener">${htmlText('世界地图标准图幅（37 幅，含审图号）')} ↗</a></article>
      <article><h3>${htmlText('中国官方经济基准')}</h3><p>${htmlText('中国档案优先展示国家统计局的年度 GDP 公告，并区分初步核算、修订与最终核实。跨地区比较仍使用世界银行序列，两个口径不混算。')}</p><a href="https://www.stats.gov.cn/" target="_blank" rel="noopener">${htmlText('国家统计局')} ↗</a></article>
    </div>
    <h3>${htmlText('合规状态')}</h3>
    <div class="detail-list">${[
      [msg('中国省级以上行政区划与规范命名'), msg('已按官方名称与行政层级标注')],
      [msg('全国经济总量中国官方基准'), official ? htmlText('已接入 {n} 个年度官方值', { n: formatCount(Object.keys(official.series).length) }) : msg('未载入')],
      [msg('官方标准地图几何与审图号'), msg('未完成：当前底图来自 Natural Earth，需替换或送审')],
      [msg('中国主张岛礁的权威图幅核对'), msg('未完成：需对照标准地图逐幅核实')],
      [msg('历史与统计缺失显示'), msg('缺失保持为空，不填补')],
    ].map(([label, value]) => `<div><span class="row-label">${esc(label)}</span><span class="row-value">${esc(value)}</span></div>`).join('')}</div>
    <h3>${htmlText('无障碍与键盘操作')}</h3>
    <p class="method">${htmlText('地图、地区档案、标准弹窗与研究页通过 axe-core 的 WCAG A/AA 自动审计。可用 Tab 导航，按 / 打开搜索，按 Esc 关闭弹窗；地图画布可聚焦后用方向键、+/- 缩放与 Enter 选择。界面尊重系统的“减少动态效果”偏好。')}</p>
    <h3>${htmlText('标准地图对照（仅本机）')}</h3>
    <p class="method">${htmlText('图片仅在本机预览，不上传、不保存。请以自然资源部标准地图服务发布的图幅与审图号为准。')}</p>
    <div class="standard-compare" data-standard-compare>
      <label class="panel-action file-label">${htmlText('选择标准地图图片')}<input type="file" name="standard-map-image" accept="image/*"></label>
      <label class="approval-field">${htmlText('审图号')}<input name="approval-number" maxlength="40" placeholder="GS(2024)1234" autocomplete="off"></label>
      <figure hidden><img alt="${htmlText('所选标准地图局部预览')}"><figcaption data-caption></figcaption></figure>
    </div>
    <p class="atlas-memo">${htmlText('在取得审图号和权威几何之前，本站不会声称符合中国标准地图；相关检查可重复运行于 pipeline/china_source_audit.py。')}</p>
    <div class="panel-buttons"><button class="panel-action" data-action="feedback">${htmlText('提交数据来源或纠错建议')}</button><a class="panel-action" href="${REPOSITORY}/blob/main/docs/china-standards.md" target="_blank" rel="noopener">${htmlText('查看标准核查记录')} ↗</a><a class="panel-action" href="${REPOSITORY}/tree/main/docs/china-map-submission" target="_blank" rel="noopener">${htmlText('送审路径与材料清单')} ↗</a></div>`;
  const status = host.querySelector('[data-standard-status]');
  fetch('data/standard-map-status.json').then((response) => response.ok ? response.json() : null).then((info) => {
    if (!status?.isConnected || !info) return;
    const zh = /^zh/i.test(document.documentElement.lang || '');
    const label = (entry) => (zh ? entry.zh : entry.en);
    status.querySelector('[data-standard-summary]').textContent = htmlText('自动核查：{passed} 项通过，{blocked} 项待解决', {
      passed: info.passed.length, blocked: info.blockers.length,
    });
    const items = info.blockers.map((blocker) => {
      const item = document.createElement('li');
      item.dataset.blocker = blocker.id;
      item.innerHTML = `<strong>${esc(blocker.id)}</strong> · ${esc(label(blocker))} <span class="status-pill">${htmlText('待解决')}</span>`;
      return item;
    });
    status.querySelector('[data-standard-items]').replaceChildren(...items);
    status.hidden = false;
  }).catch(() => {});
  const compare = host.querySelector('[data-standard-compare]');
  const compareFile = compare.querySelector('input[type=file]');
  const compareImage = compare.querySelector('img');
  const compareFigure = compare.querySelector('figure');
  const compareCaption = compare.querySelector('[data-caption]');
  const approval = compare.querySelector('[name=approval-number]');
  let compareUrl = null;
  dialogRequest.signal.addEventListener('abort', () => { if (compareUrl) URL.revokeObjectURL(compareUrl); }, { once: true });
  const caption = () => {
    const code = approval.value.trim();
    compareCaption.textContent = code
      ? msg('审图号：{code} · 仅本机预览', { code })
      : msg('未填写审图号 · 仅本机预览');
  };
  compareFile.addEventListener('change', () => {
    const selected = compareFile.files?.[0];
    if (!selected) return;
    if (compareUrl) URL.revokeObjectURL(compareUrl);
    compareUrl = URL.createObjectURL(selected);
    compareImage.src = compareUrl;
    compareImage.alt = msg('所选标准地图局部预览');
    compareFigure.hidden = false;
    caption();
  });
  approval.addEventListener('input', caption);
}

function insertFeedback(host) {
  const categories = [
    ['data', '数据来源或数值纠错'], ['map', '地图标准、区划或命名'], ['feature', '功能建议'], ['other', '其他反馈'],
  ];
  host.innerHTML = `<p class="method">${htmlText('表单只在本机整理内容，点击提交后在 GitHub 打开预填的 issue，由你确认并提交。需要 GitHub 账号；请勿填写个人信息、联系方式或任何凭据。')}</p>
    <form class="feedback-form" novalidate>
      <label>${htmlText('反馈类型')}<select name="category">${categories.map(([v, l]) => `<option value="${v}">${esc(msg(l))}</option>`).join('')}</select></label>
      <label>${htmlText('意见或建议')}<textarea name="message" rows="6" maxlength="1500" required placeholder="${esc(msg('例如：某地人口与官方公报不一致，或某处地名应按规范写法调整。'))}"></textarea></label>
      <label>${htmlText('来源链接（可选）')}<input name="source" type="url" inputmode="url" maxlength="500" placeholder="https://"></label>
      <p class="method" data-role="feedback-status" role="status"></p>
      <div class="panel-buttons"><button type="submit" class="panel-action is-primary">${htmlText('在 GitHub 打开并提交')}</button><a class="panel-action" href="${REPOSITORY}/issues" target="_blank" rel="noopener">${htmlText('查看已有反馈')} ↗</a><a class="panel-action" href="${REPOSITORY}/tree/main/docs/feedback-recommendations" target="_blank" rel="noopener">${htmlText('开发者建议记录')} ↗</a></div>
    </form>`;
  const form = host.querySelector('form');
  const status = form.querySelector('[data-role=feedback-status]');
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const message = String(data.get('message') || '').trim();
    if (message.length < 8) { status.textContent = msg('请至少填写 8 个字符，并说明问题所在位置。'); form.querySelector('textarea').focus(); return; }
    const source = String(data.get('source') || '').trim();
    if (source && !/^https?:\/\//i.test(source)) { status.textContent = msg('来源链接必须以 http:// 或 https:// 开头。'); return; }
    const category = categories.find(([id]) => id === data.get('category'))?.[1] ?? '其他反馈';
    const title = `[反馈] ${msg(category)}`;
    const body = `${msg(category)}\n\n${message}\n\n${source ? `来源：${source}\n\n` : ''}提交自寰宇图志网站反馈入口。请勿包含个人信息或凭据。`;
    const url = new URL(`${REPOSITORY}/issues/new`);
    url.searchParams.set('title', title);
    url.searchParams.set('body', body);
    url.searchParams.set('labels', 'feedback');
    status.textContent = msg('正在打开 GitHub，请确认后提交。');
    window.open(url.href, '_blank', 'noopener');
  });
}

async function openDialog(mode) {
  if (!atlas) return;
  setPlaying(false);
  if (!dialog.open) focusBeforeDialog = document.activeElement;
  showLenses(false);
  changeTabs(researchModes.includes(mode) ? 'history' : ['explorer','scenario'].includes(mode) ? mode : 'map');
  $('overlay-title').textContent = researchModes.includes(mode) ? t('更多研究','Research') : msg(modeTitles[mode]);
  dialogRequest?.abort();
  dialogRequest = new AbortController();
  const current = dialogRequest;
  dialog.dataset.mode = mode;
  const body = document.createElement('div');
  dialogBody.replaceChildren(body);
  if (!dialog.open) {
    dialog.inert = false;
    dialog.showModal();
  } else $('close-overlay').focus({ preventScroll: true });
  dialog.scrollTop = 0;
  if (mode === 'search') { insertSearch(body); return; }
  if (mode === 'sources') { renderSources(body, atlas); return; }
  if (mode === 'standards') { insertStandards(body, state.chinaOfficial); return; }
  if (mode === 'feedback') { insertFeedback(body); return; }
  body.textContent = msg('正在载入…');
  if (['explorer', 'scenario', 'council', 'advisors'].includes(mode)) {
    const needsYear = !observations.ready(state.year);
    try {
      await observations.ensureHistory();
      if (needsYear) changeLens(state.lens, true);
    }
    catch { if (body.isConnected) body.textContent = msg('模块未能载入。关闭弹窗后重试。'); return; }
    if (current.signal.aborted || !body.isConnected) return;
  }
  const ctx = {
    countries: atlas.countries,
    country: itemCountry() || (['scenario','council'].includes(mode) ? byId.get('CHN') : null),
    metrics: atlas.metrics,
    years: atlas.years,
    year: state.year,
    value,
    locale: getLocale(), t, signal: current.signal,
    onSelect: (id) => { chooseCountry(id); dialog.close(); },
    onLens: (id, year = state.year) => {
      const lens = lenses.find((entry) => entry.id === id);
      if (lens) { state.lens = lens; changeYear(year); }
      dialog.close();
    },
  };
  if (mode === 'advisors') { renderAdvisors(body, ctx); return; }
  body.textContent = msg('正在载入…');
  try {
    if (researchModes.includes(mode)) {
      const { renderResearch } = await import('./research.js');
      if (body.isConnected && !current.signal.aborted) await renderResearch(body, ctx, mode);
      return;
    }
    if (mode === 'explorer') {
      const { renderExplorer } = await import('./explorer.js');
      if (body.isConnected) { body.replaceChildren(); renderExplorer(body, ctx); }
    }
    if (mode === 'council') {
      const { renderCouncil } = await import('./council.js');
      if (body.isConnected) { body.replaceChildren(); renderCouncil(body, ctx); }
    }
    if (mode === 'scenario') {
      const { renderScenario } = await import('./scenario.js');
      if (body.isConnected) {
        body.replaceChildren();
        const switcher = document.createElement('button');
        switcher.className = 'panel-action council-entry';
        switcher.textContent = msg('进入地方议事');
        switcher.onclick = () => void openDialog('council');
        const lab = document.createElement('div');
        body.append(switcher, lab);
        renderScenario(lab, ctx);
      }
    }
  } catch (error) {
    console.error(error);
    body.textContent = msg('模块未能载入。关闭弹窗后重试。');
  }
}

function buildSearch(cities, heritage) {
  const entries = [
    ...atlas.countries.map((country) => ({
      names: countrySearchNames(country), name: countryName(country), type: 'country', id: country.id,
      hint: `${msg('地区')} · ${continentName(country.continent)}`, weight: 4,
    })),
    ...cities.map((city) => ({
      names: citySearchNames(city), name: cityName(city), type: 'city', id: city[0],
      hint: `${msg('城市')} · ${countryName(byId.get(city[3])) || regionName(city[8]) || city[1]}`,
      weight: Math.min(3, Math.log10(Math.max(1, city[6])) / 3),
    })),
    ...lenses.map((lens) => ({
      names: [lens.name, lens.id].map(searchKey).filter(Boolean), name: lens.name, type: 'lens', id: lens.id,
      hint: `${msg(lens.code ? '指标' : '图层')} · ${lens.group}`, weight: 2,
    })),
  ];
  const found = new Set();
  for (const site of heritage || []) {
    if (found.has(site[9])) continue;
    found.add(site[9]);
    entries.push({
      names: [site[2], site[8]].map(searchKey), name: siteName(site), type: 'heritage', id: site[0],
      hint: `${SITES[3]} · ${msg(site[7])}`, weight: 1,
    });
  }
  return { cities, heritage, match: createPlaceSearch(entries) };
}

function matchSearch(query) {
  const { cities, heritage } = state;
  if (!query) return LANDING_CITIES.map((id) => cities.find((city) => city[0] === id)).filter(Boolean)
    .map((city) => ({ name: cityName(city), hint: msg('城市'), type: 'city', id: city[0] }));
  if (!searchPlaces || searchPlaces.cities !== cities || searchPlaces.heritage !== heritage) {
    searchPlaces = buildSearch(cities, heritage);
  }
  return searchPlaces.match(query);
}

function insertSearch(host) {
  host.innerHTML = `<label class="search-field"><span class="magnifier" aria-hidden="true"></span><input dir="auto" autocomplete="off" placeholder="${htmlText('输入城市、地区、遗产、指标或代码')}" aria-label="${htmlText('搜索城市或地区')}"></label><div class="search-issues"><span role="status"></span><button type="button" class="text-button" hidden>${htmlText('重试')}</button></div><div class="search-results" aria-live="polite"></div>`;
  const input = host.querySelector('input');
  const results = host.querySelector('.search-results');
  function refresh() {
    const active = document.activeElement;
    const selected = results.contains(active) && controlSelector(active);
    const matches = matchSearch(searchKey(input.value));
    results.innerHTML = matches.length ? matches.map(({ name, hint, id, type }) => `<button data-action="search-${type}" data-value="${esc(id)}"><strong dir="auto">${esc(name)}</strong><small>${esc(hint)}</small></button>`).join('') : `<p class="search-empty">${htmlText('没有匹配结果。试试其他名称或地区代码。')}</p>`;
    if (selected) (results.querySelector(selected) || input).focus({ preventScroll: true });
  }
  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); results.querySelector('button')?.focus(); }
    if (event.key === 'Enter') { event.preventDefault(); results.querySelector('button')?.click(); }
  });
  refresh();
  const current = () => input.isConnected && dialog.open && dialog.dataset.mode === 'search';
  const status = host.querySelector('.search-issues [role=status]');
  const retry = host.querySelector('.search-issues button');
  const failures = new Map();
  async function readDirectory(load, message) {
    try {
      await load();
      if (current()) refresh();
    } catch {
      if (!current()) return;
      failures.set(load, message);
      status.textContent = [...failures.values()].join(' · ');
      retry.hidden = false;
    }
  }
  retry.onclick = () => {
    input.focus({ preventScroll: true });
    const pending = [...failures];
    failures.clear();
    status.textContent = '';
    retry.hidden = true;
    for (const [load, message] of pending) void readDirectory(load, message);
  };
  void readDirectory(loadCities, t('城市目录加载失败','City index unavailable'));
  void readDirectory(loadHeritage, msg('遗产名录暂未载入'));
  input.focus();
}

function mapLink() {
  const params = new URLSearchParams({ lens: state.lens.id, year: String(state.year), projection: map.projection });
  const { lat, lon, scale } = map.camera;
  params.set('view', [lat.toFixed(4), lon.toFixed(4), scale.toFixed(3)].join(','));
  const picked = state.selection;
  if (picked?.type === 'country') params.set('region', picked.country.id);
  if (picked?.type === 'city') params.set('city', picked.item[0]);
  if (picked?.type === 'cell') params.set('cell', [picked.lat.toFixed(5), picked.lon.toFixed(5), picked.level].join(','));
  if (picked?.type === 'site' && picked.item[0]) params.set('site', `${picked.item[1]},${picked.item[0]}`);
  if (state.options.sites.size) params.set('sites', [...state.options.sites].join(','));
  if (!state.options.grid) params.set('grid', '0');
  if (!state.options.labels) params.set('labels', '0');
  if (!state.options.art) params.set('art', '0');
  const url = new URL(location.href);
  url.searchParams.set('lang', getLocale());
  url.hash = params.toString();
  return url.href;
}

async function share() {
  const url = mapLink();
  const revision = latestMapAction = ++feedbackRevision;
  const prior = dialogRequest;
  const trigger = document.activeElement;
  const inputRevision = mapInputRevision;
  try {
    await navigator.clipboard.writeText(url);
    if (!dialog.open && dialogRequest === prior) notify(msg('当前地图链接已复制'), revision);
  } catch {
    if (revision !== latestMapAction || mapInputRevision !== inputRevision || dialog.open || dialogRequest !== prior || document.activeElement !== trigger) return;
    prior?.abort();
    dialogRequest = new AbortController();
    focusBeforeDialog = document.activeElement;
    $('overlay-title').textContent = msg('分享当前地图');
    dialog.dataset.mode = 'search';
    dialogBody.innerHTML = `<label class="search-field"><input dir="ltr" readonly aria-label="${htmlText('当前地图链接')}"></label>`;
    const input = dialogBody.querySelector('input');
    input.value = url;
    dialog.inert = false;
    dialog.showModal();
    input.focus();
    input.select();
  }
}

function openLinkedMode(mode) {
  if (['explorer', 'scenario', 'council', 'sources', 'advisors', ...researchModes].includes(mode)) return openDialog(mode);
}

async function restoreLink() {
  if (!location.hash) return openLinkedMode(new URLSearchParams(location.search).get('mode'));
  let request = ++navigationRevision;
  const previousDialog = dialogRequest;
  const wasOpen = dialog.open;
  const args = new URLSearchParams(location.hash.slice(1));
  const lens = lenses.find((item) => item.id === args.get('lens'));
  const year = readNumber(args.get('year'));
  if (lens) state.lens = lens;
  await changeYear(year == null ? state.year : Math.round(year));
  if (request !== navigationRevision) return;
  if (args.has('city')) {
    await loadCities().catch(() => {});
    if (request !== navigationRevision) return;
  }
  const view = args.get('view')?.split(',').map(readNumber);
  if (view?.length === 3 && view.every(Number.isFinite)) {
    await new Promise(requestAnimationFrame);
    if (request !== navigationRevision) return;
    map.focus(...view, args.get('projection') === 'globe' ? 'globe' : 'flat');
  }
  state.options.grid = args.get('grid') !== '0';
  state.options.labels = args.get('labels') !== '0';
  state.options.art = args.get('art') !== '0';
  state.options.sites = new Set((args.get('sites') || '').split(',').filter(Boolean).map(Number).filter((id) => [0,1,2,3].includes(id)));
  for (const input of $('lens-panel').querySelectorAll('[data-option]')) input.checked = state.options[input.dataset.option];
  syncOptions();
  if (args.has('region')) chooseCountry(args.get('region'), !view);
  if (args.has('city')) chooseCity(args.get('city'), !view);
  request = navigationRevision;
  const cell = args.get('cell')?.split(',').map(readNumber);
  if (cell?.length === 3 && cell.every(Number.isFinite) && [2,3,4].includes(cell[2])) {
    const hit = await map.details(cell[0], cell[1], cell[2]);
    if (request !== navigationRevision) return;
    if (hit) setSelection(hit);
    request = navigationRevision;
  }
  if (args.has('site')) {
    const [type, ...parts] = args.get('site').split(',');
    const sites = await loadSites();
    if (request !== navigationRevision) return;
    const item = sites.find((site) => site[0] === parts.join(',') && String(site[1]) === type);
    if (item) setSelection({ type: 'site', item });
  }
  if (dialogRequest === previousDialog && dialog.open === wasOpen) await openLinkedMode(args.get('mode'));
}

function bind() {
  // These controls can be used before a slow overview, shared link or tile has arrived.
  const interruptNavigation = () => { navigationRevision++; mapInputRevision++; };
  map.onInput = interruptNavigation;
  window.addEventListener('hashchange', () => {
    setPlaying(false);
    setSelection(null);
    if (location.hash) void restoreLink();
    else { map.world('globe'); void changeYear(atlas.year); }
  });
  for (const id of ['zoom-in', 'zoom-out', 'projection', 'play-years']) $(id).addEventListener('click', interruptNavigation);
  $('view-selection').onclick = () => {
    $('inspector').focus({ preventScroll: true });
    $('inspector').scrollIntoView({ block: 'start', behavior: 'instant' });
  };
  $('lens-button').onclick = () => showLenses($('lens-panel').hidden, true);
  $('lens-panel').addEventListener('click', (event) => {
    const id = event.target.closest('[data-lens]')?.dataset.lens;
    if (!id) return;
    interruptNavigation();
    changeLens(lenses.find((lens) => lens.id === id));
    showLenses(false, true);
  });
  $('lens-panel').addEventListener('change', (event) => {
    interruptNavigation();
    const { site, option } = event.target.dataset;
    if (option) state.options[option] = event.target.checked;
    if (site !== undefined) event.target.checked ? state.options.sites.add(+site) : state.options.sites.delete(+site);
    syncOptions();
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.map-tools') && !$('lens-panel').hidden) showLenses(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !dialog.open) {
      if (!$('lens-panel').hidden) showLenses(false, true);
      else if (!$('map-tooltip').hidden) {
        hoverDismissed = true;
        $('map-tooltip').hidden = true;
      }
    }
    if (event.key === '/' && !dialog.open && !event.target.closest('input,select,textarea,[contenteditable]')) { event.preventDefault(); void openDialog('search'); }
  });
  $('year').addEventListener('input', (event) => { interruptNavigation(); setPlaying(false); changeYear(+event.target.value); });
  $('year-jump').addEventListener('focus', () => setPlaying(false));
  $('year-jump').addEventListener('input', interruptNavigation);
  $('year-jump').addEventListener('change', (event) => {
    const value = event.target.valueAsNumber;
    if (!Number.isFinite(value)) return;
    interruptNavigation();
    setPlaying(false);
    void changeYear(Math.round(value));
    event.target.value = '';
  });
  $('retry-year').onclick = () => {
    $('year').focus({ preventScroll: true });
    void changeYear(state.year);
  };
  $('play-years').onclick = () => setPlaying(!playback);
  document.addEventListener('visibilitychange', () => { if (document.hidden) setPlaying(false); });
  window.addEventListener('pagehide', () => setPlaying(false));
  $('launch-search').onclick = () => void openDialog('search');
  $('show-sources').onclick = () => void openDialog('sources');
  $('zoom-in').onclick = () => map.zoom(1.65);
  $('zoom-out').onclick = () => map.zoom(1 / 1.65);
  $('world-view').onclick = () => { map.world('globe'); setSelection(null); };
  $('projection').onclick = () => map.setProjection(map.projection === 'globe' ? 'flat' : 'globe');
  $('share').onclick = () => void share();
  $('export-map').onclick = () => exportMap();
  function exportMap() {
    const revision = latestMapAction = ++feedbackRevision;
    if (!canvas.width || !canvas.height) { notify(msg('地图尚未就绪，请稍后再试。'), revision); return; }
    const output = document.createElement('canvas');
    output.width = canvas.width;
    output.height = canvas.height;
    const ctx = output.getContext('2d');
    if (!ctx) { notify(msg('导出失败，请重试。'), revision); return; }
    ctx.drawImage(canvas, 0, 0);
    const scale = canvas.width / (canvas.clientWidth || canvas.width);
    const bar = Math.max(28, Math.round(36 * scale));
    ctx.fillStyle = 'rgba(16, 40, 48, .85)';
    ctx.fillRect(0, output.height - bar, output.width, bar);
    ctx.fillStyle = '#f5f4eb';
    ctx.textBaseline = 'middle';
    ctx.font = `600 ${Math.round(13 * scale)}px "PingFang SC", "Noto Sans SC", sans-serif`;
    const caption = `${state.lens.name} · ${formatYear(state.year)} · 寰宇图志 · earth.xuyu.net`;
    const filename = `orbis-map-${state.year}-${state.lens.id}.png`;
    ctx.fillText(caption, Math.round(14 * scale), output.height - bar / 2);
    output.toBlob((blob) => {
      if (!blob) { notify(msg('导出失败，请重试。'), revision); return; }
      downloadBlob(blob, filename);
      notify(msg('已导出当前地图图像。'), revision);
    }, 'image/png');
  }

  $('close-overlay').onclick = () => dialog.close();
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    dialog.inert = true;
    const closedRequest = dialogRequest;
    closedRequest?.abort();
    changeTabs('map');
    if (focusBeforeDialog?.isConnected) focusBeforeDialog.focus({ preventScroll: true });
    focusBeforeDialog = undefined;
    const clearing = () => {
      if (!dialog.open && dialogRequest === closedRequest) dialogBody.replaceChildren();
    };
    const transitions = dialog.getAnimations?.() ?? [];
    if (transitions.length) void Promise.allSettled(transitions.map(transition => transition.finished)).then(clearing);
    else clearing();
  });
  document.querySelector('.views').addEventListener('click', (event) => {
    const mode = event.target.closest('[data-view]')?.dataset.view;
    if (mode === 'map') { if (dialog.open) dialog.close(); else canvas.focus({ preventScroll: true }); }
    else if (mode) void openDialog(mode);
  });
  const selectAction = (event) => {
    const action = event.target.closest('button[data-action]');
    if (!action) return;
    const { action: name, value } = action.dataset;
    if (name === 'clear') setSelection(null);
    else if (name === 'heritage' || name === 'search-heritage') {
      const site = state.heritage?.find((record) => record[0] === value);
      if (site) { map.focus(site[4], site[5], 66); state.options.sites.add(3); syncOptions(); setSelection({ type: 'site', item: site }); }
    }
    else if (name === 'city' || name === 'search-city') chooseCity(value);
    else if (name === 'country' || name === 'search-country') chooseCountry(value);
    else if (name === 'lens' || name === 'search-lens') {
      const lens = lenses.find((entry) => entry.id === value);
      if (lens) { interruptNavigation(); changeLens(lens); dialog.close(); }
    }
    else if (name === 'fine-cell') void chooseCell(...value.split(',').map(Number));
    else if (name === 'show-sites') { interruptNavigation(); state.options.sites = new Set([0,1,2,3]); syncOptions(); }
    else if (Object.hasOwn(modeTitles, name)) void openDialog(name);
    if (name.startsWith('search-')) dialog.close();
  };
  $('inspector').addEventListener('click', selectAction);
  dialogBody.addEventListener('click', selectAction);
}

async function init() {
  await loadLocalePack();
  localizePage(document);
  for (const mark of $('timeline-marks').children) mark.textContent = formatYear(Number(mark.textContent));
  $('year-label').textContent = formatYear(state.year);
  $('language').onchange = ({ target }) => chooseLanguage(target.value);
  try {
    atlas = await load('atlas.json');
    atlas = { ...atlas, metrics: atlas.metrics.map(localizeMetric) };
    byId = new Map(atlas.countries.map((row) => [row.id, row]));
    lenses = [...LOCAL_LENSES, ...atlas.metrics];
    state.year = atlas.year;
    observations = createObservationStore(load, atlas.years[0], atlas.years.at(-1));
    map = new AtlasMap(canvas, atlas, summarizeMap, setSelection, showHover, captureMapProblem());
    map.captureProblem = captureMapProblem;
    map.onDetailNeeded = loadDetails;
    map.onScale = (classifier) => renderLegend(classifier, state.lens);
    renderLenses();
    const initialCities = state.cities;
    const initialNavigation = navigationRevision;
    const initialDialog = dialogRequest;
    bind();
    $('workspace').dataset.boot = 'interactive';
    const [official, missingNotes] = await Promise.all([load('china-official.json'), load('missing-notes.json')]);
    state.chinaOfficial = official;
    state.missingNotes = missingNotes;
    // Paint the inspector and map theme from the smaller annual payload first; the
    // larger overview (cities, coastlines, water) arrives after first paint.
    await changeYear(state.year);
    const overview = await load('overview.json');
    if (state.cities === initialCities) setCities(overview.cities);
    if (!map.detailsReady) map.setGeography(overview.outlines, overview.water);
    if (navigationRevision === initialNavigation && dialogRequest === initialDialog) await restoreLink();
    $('map-status').hidden = true;
    $('workspace').dataset.ready = 'true';
  } catch (error) {
    console.error(error);
    $('map-status').textContent = msg('图谱未能加载。请刷新页面重试。');
  }
}

const initialized = init();

// The first navigation and its early resources precede service-worker control.
if ('serviceWorker' in navigator && window.isSecureContext) {
  // A worker can claim this page after its navigation but before the module starts.
  const navigation = performance.getEntriesByType('navigation')[0];
  const firstVisit = location.pathname === '/' && (!navigator.serviceWorker.controller || navigation?.workerStart === 0);
  window.addEventListener('load', async () => {
    try {
      await navigator.serviceWorker.register('/sw.js');
      const base = new URL(document.baseURI);
      if (!firstVisit || base.origin !== location.origin || !/^\/r\/[0-9a-f]{16}\/$/.test(base.pathname)) return;
      const registration = await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
      const controlledAt = performance.now();
      await initialized;
      if ($('workspace').dataset.ready !== 'true') return;
      const used = entry => entry.name.startsWith(base.href) && !(entry.responseStatus >= 400);
      const assets = new Set(performance.getEntriesByType('resource').filter(used).map(entry => entry.name));
      registration.active?.postMessage({ type: 'first-visit', base: base.pathname, assets: [...assets] });
      // A request started before control can finish after this snapshot. Replay only its local copy
      // through the now-controlling worker. Subsequent ordinary requests already pass through it.
      const late = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          if (entry.startTime > controlledAt || !used(entry) || assets.has(entry.name)) continue;
          assets.add(entry.name);
          void fetch(entry.name, { mode: 'same-origin', cache: 'only-if-cached' }).catch(() => {});
        }
      });
      late.observe({ type: 'resource', buffered: true });
      window.addEventListener('pagehide', () => late.disconnect(), { once: true });
    } catch { /* Offline storage is optional. */ }
  }, { once: true });
}
