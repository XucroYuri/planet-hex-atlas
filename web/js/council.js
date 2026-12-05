import { esc, formatCount as count, formatPercent, formatYear, getLocale, htmlText, msg, numberFormat, yearLabel } from './i18n.js';
import { countryName } from './i18n-places.js';
import { ensureStylesheet } from './data.js';
import {
  advanceCouncil, checkProposal, COUNCIL_RULES, createCouncil, observeCouncil,
} from './council-model.js';

const STYLESHEET = new URL('../council.css', import.meta.url).href;
const { budget, edges, goals, policies, roles, signal, survey } = COUNCIL_RULES;
const BRANCHES = [
  { id: 'a', name: '甲线', opening: 'services' },
  { id: 'b', name: '乙线', opening: 'industry' },
];
const MEASUREMENTS = { pop: '人口', urban: '城镇化率', electric: '通电率' };
const number = numberFormat({ maximumFractionDigits: 2 });
const signed = numberFormat({ maximumFractionDigits: 0, signDisplay: 'exceptZero' }).format;
const countryOrder = new Intl.Collator(getLocale());
const pointText = (value) => msg('{count} 点', { count: count(value) });
const roundText = (value) => msg('第 {round} 轮', { round: count(value) });

function markup() {
  const routes = BRANCHES.map(({ id, name }) => `<option value="${id}">${htmlText(name)}</option>`).join('');
  const circles = Object.entries(roles).map(([id, name]) => `<option value="${id}">${htmlText(name)}</option>`).join('');
  const options = Object.entries(policies)
    .map(([id, { name, cost }]) => `<option value="${id}">${htmlText(name)} · ${esc(pointText(cost))}</option>`).join('');
  return `<header class="council-header">
    <div>
      <p>${htmlText('地区和年份确定物质起点。生活圈、初始态度及传播门槛均为游戏假设。')}</p>
    </div>
    <p class="council-clock" data-view="clock"></p>
  </header>
  <section class="council-sheet" aria-label="${htmlText('观测起点')}">
    <form class="council-origin">
      <label>${htmlText('地区')}<select name="region"></select></label>
      <label>${htmlText('起始年份')}<select name="year"></select></label>
      <label>${htmlText('实验种子')}<input dir="auto" name="seed" type="text" value="atlas-1" required></label>
      <button type="submit">${htmlText('采用起点')}</button>
    </form>
    <p class="council-note" data-view="origin"></p>
    <dl class="council-origin-data" data-view="measurements"></dl>
  </section>
  <section class="council-sheet" aria-label="${htmlText('双线议案')}">
    <div class="council-heading">
      <h3>${htmlText('双线议案')}</h3>
      <p>${htmlText('两线同步推进。每年补充至多 {recovery} 点，上限 {capacity} 点。', {
        recovery: count(budget.recovery), capacity: count(budget.capacity),
      })}</p>
    </div>
    <div class="council-branches">${BRANCHES.map(({ id, name }) => `<div class="council-branch" data-branch="${id}">
      <p class="council-balance" data-view="balance-${id}"></p>
      <label>${htmlText('{name}行动', { name: msg(name) })}<select name="policy-${id}">${options}</select></label>
      <p class="council-note" data-view="effect-${id}"></p>
      <ul class="council-checks" data-view="check-${id}"></ul>
    </div>`).join('')}</div>
    <div class="council-actions">
      <button type="button" class="council-primary" data-action="advance">${htmlText('推进 1 年')}</button>
      <button type="button" data-action="reset">${htmlText('重置两线')}</button>
      <button type="button" data-action="undo" hidden>${htmlText('恢复上次议事')}</button>
    </div>
    <p class="council-note council-status" data-view="status" role="status"></p>
  </section>
  <section class="council-sheet" aria-label="${htmlText('目标对照')}">
    <div class="council-heading">
      <h3>${htmlText('目标对照')}</h3>
      <p>${htmlText('同年对照，括号内为相对共同起点的变化。各项目标范围为 0–100 点。')}</p>
    </div>
    <div class="council-goals" data-view="goals"></div>
  </section>
  <div class="council-workbench">
    <section class="council-sheet" aria-label="${htmlText('生活圈观察')}">
      <div class="council-heading"><h3>${htmlText('生活圈观察')}</h3></div>
      <div class="council-lens-controls">
        <label>${htmlText('观察路线')}<select name="branch">${routes}</select></label>
        <label>${htmlText('观察圈')}<select name="role">${circles}</select></label>
      </div>
      <div class="council-lens" data-view="lens"></div>
    </section>
    <section class="council-sheet" aria-label="${htmlText('回合账本')}">
      <div class="council-heading">
        <h3>${htmlText('回合账本')}</h3>
        <label>${htmlText('查看回合')}<select name="record"></select></label>
      </div>
      <div class="council-record" data-view="record"></div>
    </section>
  </div>
  <details class="council-sheet council-details">
    <summary>${htmlText('规则与复演')}</summary>
    <div>
      <p>${htmlText('先按开年状态检查预算和发起圈门槛，再扣费、处理到期信号、执行行动，最后补充预算。')}</p>
      <p>${htmlText('新信号强度为 {strength}。过边会衰减。接收值为本圈态度加到达强度，门槛为本圈门槛加边阻力。越过门槛后，本圈态度上升并继续转送。每波信号在每圈只触发一次。', { strength: count(signal.strength) })}</p>
      <p>${htmlText('发起与接收分别将相关态度提高 {sponsor} 和 {receiver} 点，其余议题态度各降低 {other} 点，范围均为 0–100。初始态度和门槛由实验种子扰动。', {
        sponsor: count(signal.sponsorGain), receiver: count(signal.receiverGain), other: count(signal.otherLoss),
      })}</p>
      <p>${htmlText('模型版本、起点输入和两线行动序列可用于复演。')}</p>
      <pre dir="ltr" data-view="replay" tabindex="0" aria-label="${htmlText('复演数据')}"></pre>
      <button type="button" data-action="replay">${htmlText('按记录复演')}</button>
      <p class="council-note" data-view="replay-status" role="status"></p>
    </div>
  </details>`;
}

function setOptions(document, select, options, selected) {
  select.replaceChildren(...options.map(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  select.value = selected;
}

function routeMarkup(from, name, to) {
  const arrow = getLocale() === 'ar' ? '←' : '→';
  return `<span class="council-route">${htmlText(roles[from])} <span>${arrow} ${htmlText(name)} ${arrow}</span> ${htmlText(roles[to])}</span>`;
}

function effectText(policy) {
  if (policy === 'survey') return msg('接下来 {years} 年的门槛减 {relief} 点，邻圈摘要延 {delay} 年公布。', {
    years: count(survey.rounds), relief: count(survey.relief), delay: count(survey.reportDelay),
  });
  if (policy === 'hold') return msg('等待在途信号并恢复预算。');
  return Object.entries(policies[policy]?.effects ?? {}).map(([id, value]) => `${msg(goals[id])} ${signed(value)}`).join(' · ');
}

function comparisonMarkup(start, states) {
  return Object.entries(goals).map(([id, name]) => {
    const readings = BRANCHES.map(branch => {
      const value = states[branch.id].goals[id];
      return `<div data-branch="${branch.id}" class="council-readout">
        <p>${htmlText(branch.name)} <strong class="council-numeric">${count(value)}</strong> (${signed(value - start.goals[id])})</p>
        <meter min="0" max="100" value="${value}" aria-label="${htmlText(branch.name)} · ${htmlText(name)}">${count(value)}</meter>
      </div>`;
    });
    return `<div class="council-goal">
      <div><h4>${htmlText(name)}</h4><p class="council-note">${htmlText('起点 {value}', { value: count(start.goals[id]) })}</p></div>
      ${readings.join('')}
    </div>`;
  }).join('');
}

function lensMarkup(view, originYear) {
  const { beliefs, links, relief, role, survey: { pending, report } } = view;
  const proposal = Object.values(policies).find(policy => policy.sponsor === role);
  return `<p class="council-note">${htmlText('本圈发起「{proposal}」。以下为本圈态度与当前门槛。', { proposal: msg(proposal.name) })}
    ${relief ? htmlText('调研减免 {relief} 点。', { relief: count(relief) }) : ''}</p>
  <dl class="council-beliefs">${Object.entries(beliefs).map(([id, belief]) => `<div>
    <dt>${htmlText(policies[id].name)}</dt>
    <dd><span class="council-numeric" dir="ltr">${count(belief.support)} / ${count(belief.threshold)}</span>
      <span class="council-result" data-result="${belief.accepts ? 'passed' : 'blocked'}">${htmlText(belief.accepts ? '达标' : '待达标')}</span>
    </dd>
  </div>`).join('')}</dl>
  <h4>${htmlText('直连路径')}</h4>
  <ul class="council-links">${links.map(({ from, name, to, delay, loss, barrier }) =>
    `<li>${routeMarkup(from, name, to)} <span class="council-note">${htmlText('延 {delay} 年 · 衰减 {loss} · 阻力 {barrier}', {
      delay: count(delay), loss: count(loss), barrier: count(barrier),
    })}</span></li>`).join('')}</ul>
  <h4>${htmlText('调研摘录')}</h4>
  <p class="council-note">${report
    ? htmlText('{year} 年抽样。{circle}对「{policy}」的态度在 {min}–{max} 点。', {
      year: formatYear(originYear + report.sampledAt), circle: msg(roles[report.circle]), policy: msg(policies[report.policy].name),
      min: count(report.minimum), max: count(report.maximum),
    }) : htmlText(pending ? '本次调研已采样。' : '走访调研可取得一项邻圈态度区间。')}</p>
  ${pending ? `<p class="council-note">${htmlText('新摘录将于 {year} 年公布。', { year: formatYear(originYear + pending.availableAt) })}</p>` : ''}`;
}

function signalMarkup(event, originYear) {
  const { from, edge, to, status, direction, policy, wave, hop, arrivesAt } = event;
  const result = { sent: '已发出', passed: '已传递', blocked: '被挡下' }[status];
  const route = edges.find(link => link.id === edge);
  const arrival = formatYear(originYear + arrivesAt);
  const receipt = direction === 'receipt' ? msg('回执确认 {year} 年送达。', { year: arrival }) : '';
  let reason;
  if (status === 'sent') {
    reason = msg('过边后强度 {strength}，预计 {year} 年送达。', { strength: count(event.strength), year: arrival });
  } else if (event.reason === 'already-reached') {
    reason = msg('本波信号已在目的圈触发。');
  } else if (direction === 'receipt') {
    reason = msg(status === 'passed' ? '接收值达到对方门槛。' : '接收值未达对方门槛。');
  } else {
    reason = msg('本圈态度 {support} + 到达强度 {strength} = {score} {comparison} 接收门槛 {threshold}。', {
      support: count(event.support), strength: count(event.strength), score: count(event.score),
      comparison: status === 'passed' ? '≥' : '<', threshold: count(event.threshold),
    });
  }
  return `<li>
    <div class="council-signal-head">${routeMarkup(from, route.name, to)}
      <span class="council-result" data-result="${status}">${htmlText(result)}</span>
    </div>
    <p class="council-note">${htmlText(policies[policy].name)} · ${htmlText('第 {wave} 轮发起 · 第 {hop} 跳', { wave: count(wave), hop: count(hop) })}</p>
    <p>${esc(receipt ? `${receipt} ${reason}` : reason)}</p>
  </li>`;
}

function recordMarkup(entry, originYear) {
  if (!entry) return `<p class="council-note">${htmlText('推进首轮后可查看行动、收支、目标变化与本圈信号。')}</p>`;
  const { opening, spent, restored, closing } = entry.budget;
  const outcome = Object.entries(entry.goals).map(([id, { change }]) => `${msg(goals[id])} ${signed(change)}`).join(' · ');
  const changes = entry.localChanges.map(({ wave, cause, before, after }) => {
    const deltas = Object.entries(after).filter(([id, value]) => before[id] !== value)
      .map(([id, value]) => `${msg(policies[id].name)} \u2066${count(before[id])} → ${count(value)}\u2069`).join(' · ');
    return deltas ? `<li>${htmlText(cause === 'policy' ? '第 {wave} 轮信号发起' : '第 {wave} 轮信号传入', { wave: count(wave) })} · ${esc(deltas)}</li>` : '';
  }).filter(Boolean);
  return `<dl class="council-entry">
    <dt>${htmlText('行动')}</dt><dd>${htmlText(policies[entry.policy].name)}</dd>
    <dt>${htmlText('点数')}</dt><dd dir="ltr" class="council-numeric">${count(opening)} − ${count(spent)} + ${count(restored)} = ${count(closing)}</dd>
    <dt>${htmlText('目标变化')}</dt><dd>${esc(outcome)}</dd>
  </dl>
  <h4>${htmlText('本圈可见的信号')}</h4>
  ${entry.signals.length ? `<ol class="council-signals">${entry.signals.map(event => signalMarkup(event, originYear)).join('')}</ol>`
    : `<p class="council-note">${htmlText('本轮无可见信号。发件圈可在送达后 {delay} 年看到回执。', { delay: count(signal.receiptDelay) })}</p>`}
  ${changes.length ? `<h4>${htmlText('本圈态度变化')}</h4><ul class="council-changes">${changes.join('')}</ul>` : ''}`;
}

export function renderCouncil(host, ctx) {
  const document = host.ownerDocument;
  ensureStylesheet(document, STYLESHEET);
  const root = document.createElement('div');
  root.className = 'oa-council';
  root.lang = getLocale();
  host.replaceChildren(root);

  const countries = new Map(ctx.countries.map(country => [String(country.id), country]));
  const years = [...new Set(ctx.years)].sort((first, second) => second - first);
  if (!countries.size || !years.length) {
    root.textContent = msg('地图暂未提供可选地区或起点年份。');
    return;
  }
  root.innerHTML = markup();
  const slot = name => root.querySelector(`[data-view="${name}"]`);
  const field = name => root.querySelector(`[name="${name}"]`);
  const action = name => root.querySelector(`[data-action="${name}"]`);
  const regionField = field('region');
  const yearField = field('year');
  const seedField = field('seed');
  const recordField = field('record');
  const undoButton = action('undo');
  const regionOptions = [...countries].map(([id, country]) => [id, countryName(country)])
    .sort((first, second) => countryOrder.compare(first[1], second[1]));
  const defaultRegion = countries.has(String(ctx.country?.id)) ? String(ctx.country.id) : String(ctx.countries[0].id);
  const defaultYear = years.includes(ctx.year) ? ctx.year : years[0];
  setOptions(document, regionField, regionOptions, defaultRegion);
  setOptions(document, yearField, years.map(year => [year, yearLabel(year)]), defaultYear);

  let start;
  let states;
  let view;
  let previousExperiment;

  const originForm = root.querySelector('.council-origin');
  const adoptButton = originForm.querySelector('button[type=submit]');
  function sameOrigin() {
    return start?.origin.region === regionField.value && start.origin.year === Number(yearField.value)
      && start.origin.seed === seedField.value.trim();
  }
  function clearUndo() {
    previousExperiment = null;
    undoButton.hidden = true;
  }

  function hasTrackEdits() {
    return states.a.round > 0 || BRANCHES.some(({ id, opening }) => field(`policy-${id}`).value !== opening);
  }

  function rememberExperiment(trigger) {
    clearUndo();
    const { region, year, seed } = start.origin;
    const editedOrigin = region !== defaultRegion || year !== defaultYear || seed !== seedField.defaultValue;
    if (!hasTrackEdits() && !(trigger === adoptButton && editedOrigin)) return;
    previousExperiment = {
      start, states, trigger, record: recordField.value,
      policies: Object.fromEntries(BRANCHES.map(({ id }) => [id, field(`policy-${id}`).value])),
    };
    trigger.after(undoButton);
    undoButton.hidden = false;
    undoButton.focus();
  }

  function renderOrigin() {
    const { region, year } = start.origin;
    const country = countries.get(region);
    slot('origin').textContent = msg('当前起点 {country} · {year} 年。人口仅供查阅，比例以整数点进入物质起点。', {
      country: countryName(country), year: formatYear(year),
    });
    slot('measurements').innerHTML = Object.entries(MEASUREMENTS).map(([id, name]) => {
      const data = start.measurements[id];
      const observed = id === 'pop' ? ctx.value(country.id, id, year) : data.observed;
      const value = !Number.isFinite(observed) ? msg('缺少该年观测')
        : id === 'pop' ? `${number.format(observed)} ${msg('人')}` : formatPercent(observed);
      const rule = data?.source === 'fictional'
        ? `<small>${data.reason === 'outside-range' ? `${htmlText('超出游戏范围')} · ` : ''}${htmlText('游戏假设采用 {value}', { value: formatPercent(data.used) })}</small>` : '';
      const code = ctx.metrics?.find(metric => metric.id === id)?.code;
      return `<div><dt>${htmlText(name)}${code ? `<small>${esc(code)}</small>` : ''}</dt><dd>${esc(value)}${rule}</dd></div>`;
    }).join('');
  }

  function adoptOrigin() {
    if (sameOrigin()) return;
    const region = regionField.value;
    const year = Number(yearField.value);
    const seed = seedField.value.trim();
    if (!seed) {
      seedField.setCustomValidity(msg('请输入实验种子。'));
      seedField.reportValidity();
      return;
    }
    const country = countries.get(region);
    const observed = id => {
      const value = ctx.value(country.id, id, year);
      return Number.isFinite(value) ? value : null;
    };
    const next = createCouncil({ region, year, seed, urban: observed('urban'), electric: observed('electric') });
    if (start) rememberExperiment(adoptButton);
    start = next;
    renderOrigin();
    adoptButton.disabled = true;
    restart(msg('已采用起点。'));
  }

  function renderChoices() {
    let allowed = true;
    for (const { id } of BRANCHES) {
      const state = states[id];
      const policy = field(`policy-${id}`).value;
      const review = checkProposal(state, policy);
      allowed = allowed && review.ok;
      slot(`balance-${id}`).textContent = msg('可用 {budget} 点', { budget: count(state.budget) });
      slot(`effect-${id}`).textContent = effectText(policy);
      slot(`check-${id}`).innerHTML = review.rules.map(rule =>
        `<li data-result="${rule.ok ? 'passed' : 'blocked'}">${esc(rule.reason)}</li>`).join('');
    }
    action('advance').disabled = !allowed;
    action('reset').disabled = !hasTrackEdits();
  }

  function showRecord() {
    slot('record').innerHTML = recordMarkup(view.history[Number(recordField.value) - 1], start.year);
  }

  function renderObservation(selectedRound) {
    view = observeCouncil(states[field('branch').value], field('role').value);
    if (selectedRound !== undefined) {
      const rounds = view.history.map(({ round, year }) => [round, `${roundText(round)} · ${yearLabel(year)}`]).reverse();
      setOptions(document, recordField, rounds.length ? rounds : [[0, msg('起始年')]], selectedRound);
    }
    slot('lens').innerHTML = lensMarkup(view, start.year);
    showRecord();
  }

  function refresh(status, selectedRound = states.a.round) {
    const { year, round } = states.a;
    slot('clock').textContent = `${yearLabel(year)} · ${round ? roundText(round) : msg('起点')}`;
    renderChoices();
    renderObservation(selectedRound);
    slot('goals').innerHTML = comparisonMarkup(start, states);
    slot('replay').textContent = JSON.stringify({
      modelVersion: start.modelVersion,
      origin: start.origin,
      actions: Object.fromEntries(BRANCHES.map(({ id }) => [id, states[id].ledger.map(entry => entry.policy)])),
    }, null, 2);
    slot('status').textContent = status;
    slot('replay-status').textContent = '';
  }

  function restart(status) {
    states = { a: start, b: start };
    for (const { id, opening } of BRANCHES) field(`policy-${id}`).value = opening;
    refresh(status);
  }

  originForm.addEventListener('submit', event => {
    event.preventDefault();
    adoptOrigin();
  });
  originForm.addEventListener('input', () => {
    clearUndo();
    adoptButton.disabled = sameOrigin();
  });
  seedField.addEventListener('input', () => seedField.setCustomValidity(''));
  seedField.addEventListener('invalid', () => {
    if (seedField.validity.valueMissing) seedField.setCustomValidity(msg('请输入实验种子。'));
  });
  for (const { id } of BRANCHES) {
    field(`policy-${id}`).addEventListener('change', () => {
      clearUndo();
      renderChoices();
    });
  }
  field('branch').addEventListener('change', () => renderObservation());
  field('role').addEventListener('change', () => renderObservation());
  recordField.addEventListener('change', showRecord);
  action('advance').addEventListener('click', () => {
    states = Object.fromEntries(BRANCHES.map(({ id }) => [id, advanceCouncil(states[id], field(`policy-${id}`).value)]));
    clearUndo();
    refresh(msg('两线已推进至 {year} 年。', { year: formatYear(states.a.year) }));
  });
  action('reset').addEventListener('click', event => {
    rememberExperiment(event.currentTarget);
    restart(msg('两线已回到共同起点。'));
  });
  undoButton.addEventListener('click', () => {
    if (!previousExperiment) return;
    const { policies, record, trigger } = previousExperiment;
    ({ start, states } = previousExperiment);
    clearUndo();
    if (trigger === adoptButton) {
      regionField.value = start.origin.region;
      yearField.value = start.origin.year;
      seedField.value = start.origin.seed;
      adoptButton.disabled = true;
      renderOrigin();
    }
    for (const { id } of BRANCHES) field(`policy-${id}`).value = policies[id];
    refresh(msg('已恢复上次议事。'), record);
    (trigger.disabled ? seedField : trigger).focus();
  });
  action('replay').addEventListener('click', () => {
    states = Object.fromEntries(BRANCHES.map(({ id }) => [
      id, states[id].ledger.reduce((state, entry) => advanceCouncil(state, entry.policy), createCouncil(start.origin)),
    ]));
    refresh(msg('两线已复演至 {year} 年。', { year: formatYear(states.a.year) }));
    slot('replay-status').textContent = msg('已从相同输入重建两线各 {rounds} 轮。', { rounds: count(states.a.round) });
  });
  adoptOrigin();
}
