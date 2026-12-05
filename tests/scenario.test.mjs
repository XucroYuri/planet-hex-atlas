import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { renderScenario } from '../web/js/scenario.js';
import {
  HORIZON, METRICS, PATHS, advanceRun, allocationIssue, createRun, decodeExperiment, encodeExperiment,
  initialDraft, readObservation, replayRun,
} from '../web/js/sim-model.js';

const country = { id: 'CN', name: 'China', zh: '中国' };
const measurements = { income: 10_000, life: 70, electric: 50, forest: 40, pop: 1_000_000, urban: 25, renew: 20 };
const economyOnly = { services: 0, production: 100, ecology: 0 };
const ecologyOnly = { services: 0, production: 0, ecology: 100 };
const servicesOnly = { services: 100, production: 0, ecology: 0 };
const unspent = { services: 0, production: 0, ecology: 0 };

function* allocationsAt(points) {
  for (const services of points) {
    for (const production of points) {
      for (const ecology of points) yield { services, production, ecology };
    }
  }
}

function observation(values = measurements, year = 2023) {
  return readObservation({
    metrics: [{ id: 'income', code: 'NY.GDP.PCAP.CD' }],
    value: (countryId, metric, requestedYear) => countryId === country.id && requestedYear === year ? values[metric] ?? null : null,
  }, country, year);
}

function plan(branchA = PATHS[1].budget, branchB = PATHS[2].budget, forestFloor = null) {
  return { allocations: { a: branchA, b: branchB }, forestFloor };
}

test('入口可作为纯 ES module 导入', () => {
  assert.equal(typeof renderScenario, 'function');
});

test('起点只读取所选国与精确年份，真实零值和缺失分别保留', () => {
  const calls = [];
  const snapshot = readObservation({
    metrics: [{ id: 'income', code: 'NY.GDP.PCAP.CD' }],
    value: (id, metric, year) => {
      calls.push([id, metric, year]);
      if (year !== 1960) return 99;
      return { income: 1234.56789123, electric: 0, forest: null, renew: NaN }[metric];
    },
  }, country, 1960);
  assert.deepEqual(calls, METRICS.map(({ id }) => ['CN', id, 1960]));
  assert.equal(snapshot.countryName, '中国');
  assert.equal(snapshot.codes.income, 'NY.GDP.PCAP.CD');
  assert.deepEqual(snapshot.values, {
    income: 1234.56789123, life: null, electric: 0, forest: null, pop: null, urban: null, renew: null,
  });
  const run = advanceRun(createRun(snapshot), 1, plan()).trajectories;
  assert.equal(run.baseline[0].electric, 0);
  assert.ok(run.baseline[1].electric > 0);
  assert.equal(run.baseline[1].forest, null);
});

test('起点保留超范围的原始观测，缺失或超范围指标永远留空', () => {
  const snapshot = observation({ ...measurements, life: 125, forest: 104, renew: null });
  const run = advanceRun(createRun(snapshot), HORIZON, plan()).trajectories;
  assert.equal(snapshot.values.life, 125);
  assert.equal(snapshot.values.forest, 104);
  for (const path of Object.values(run)) {
    assert.ok(path.every(row => row.life === null && row.forest === null && row.renew === null));
    assert.ok(path.at(-1).income > snapshot.values.income);
  }
  assert.throws(() => advanceRun(createRun(observation({})), 1, plan()), /缺少可用观测/);
});

test('七个指标的全部可用性组合独立推进，缺测和越界只影响该列', () => {
  const values = { ...measurements, electric: 0, pop: 0 };
  const reference = advanceRun(createRun(observation(values)), 3, plan()).trajectories;
  const allMissing = (1 << METRICS.length) - 1;
  for (let mask = 0; mask <= allMissing; mask++) {
    const partial = { ...values };
    for (const [index, { id, maximum }] of METRICS.entries()) {
      if (mask & (1 << index)) partial[id] = [null, -1, (maximum ?? Infinity) + 1][mask % 3];
    }
    const start = createRun(observation(partial));
    if (mask === allMissing) {
      assert.throws(() => advanceRun(start, 3, plan()), /缺少可用观测/);
      continue;
    }
    const { trajectories } = advanceRun(start, 3, plan());
    for (const { id: path } of PATHS) {
      for (const [year, row] of trajectories[path].entries()) {
        for (const [index, { id }] of METRICS.entries()) {
          const expected = (mask & (1 << index)) ? null : reference[path][year][id];
          assert.equal(row[id], expected, `${mask} ${path} ${year} ${id}`);
        }
      }
    }
  }
});

test('无上限指标上溢后保持缺测，带符号的零值经 JSON 复演一致', () => {
  const phase = { years: 2, ...plan(economyOnly, servicesOnly) };
  for (const [large, zero] of [['income', 'pop'], ['pop', 'income']]) {
    const snapshot = observation({ [large]: Number.MAX_VALUE, [zero]: -0 });
    const run = advanceRun(createRun(snapshot), phase.years, phase).trajectories;
    assert.ok(Object.is(snapshot.values[zero], -0));
    assert.equal(run.a[1][zero], 0);
    assert.equal(run.a[1][large], null);
    assert.equal(run.a[2][large], null);
    if (large === 'pop') assert.ok(run.b[2].pop > 0 && run.b[2].pop < Number.MAX_VALUE);
    const file = encodeExperiment({ observation: snapshot, phases: [phase], cursor: 2, draft: initialDraft() });
    assert.deepEqual(decodeExperiment(JSON.parse(JSON.stringify(file))).trajectories, run);
  }
});

test('七个指标按各自的公式推演，基线与两条分支呈现不同取舍', () => {
  const { trajectories } = advanceRun(createRun(observation()), 1, plan());
  const expected = { income: 10_146.5, life: 70.33, electric: 52.075, forest: 40.204, pop: 1_002_300, urban: 25.7275, renew: 21.384 };
  for (const { id } of METRICS) assert.ok(Math.abs(trajectories.baseline[1][id] - expected[id]) < 1e-8, id);
  const branchA = trajectories.a[1];
  const branchB = trajectories.b[1];
  for (const id of ['income', 'life', 'electric', 'urban']) assert.ok(branchA[id] > branchB[id], id);
  for (const id of ['forest', 'renew']) assert.ok(branchB[id] > branchA[id], id);
  assert.notEqual(branchA.pop, branchB.pop);
});

test('年度预算取非负整数并允许结余，超支方案无进度', () => {
  const start = createRun(observation());
  const overspent = { ...economyOnly, services: 1 };
  assert.equal(allocationIssue(overspent), 'budget');
  for (const sector of Object.keys(unspent)) {
    for (const value of [undefined, null, '1', -1, 1.5, 101, NaN, Infinity]) {
      assert.equal(allocationIssue({ ...unspent, [sector]: value }), 'range');
    }
  }
  assert.throws(() => advanceRun(start, 10, plan(ecologyOnly, overspent)), /分支 B/);
  for (const years of [0, -1, 1.5, '1', NaN, Infinity, 2 ** 53]) {
    assert.throws(() => advanceRun(start, years, plan()), /正整数/);
  }
  assert.ok(Object.values(start).every(path => path.length === 1));
  assert.equal(allocationIssue(unspent), null);
  assert.equal(advanceRun(start, 10, plan(unspent)).advanced, 10);
});

test('三项 0–100 整数预算的全部格点按总额判定', () => {
  const points = Array.from({ length: 101 }, (_, index) => index);
  for (const budget of allocationsAt(points)) {
    const total = budget.services + budget.production + budget.ecology;
    assert.equal(allocationIssue(budget), total <= 100 ? null : 'budget', JSON.stringify(budget));
  }
});

test('各指标的一年结果按三个投入与结余的权重插值', () => {
  const zeros = Object.fromEntries(METRICS.map(({ id }) => [id, 0]));
  const upper = Object.fromEntries(METRICS.map(({ id, maximum }) => [id, maximum ?? measurements[id]]));
  for (const values of [zeros, measurements, upper]) {
    const start = createRun(observation(values));
    const step = budget => advanceRun(start, 1, plan(budget)).trajectories.a[1];
    const vertices = [unspent, servicesOnly, economyOnly, ecologyOnly].map(step);
    for (const budget of allocationsAt([0, 1, 25, 33, 50, 99, 100])) {
      const { services, production, ecology } = budget;
      const spare = 100 - services - production - ecology;
      if (spare < 0) continue;
      const weights = [spare, services, production, ecology];
      const row = step(budget);
      for (const { id, maximum = Infinity } of METRICS) {
        const expected = vertices.reduce((sum, vertex, index) => sum + vertex[id] * weights[index] / 100, 0);
        const tolerance = 8 * Number.EPSILON * Math.max(1, Math.abs(expected));
        assert.ok(Number.isFinite(row[id]) && row[id] >= 0 && row[id] <= maximum, id);
        assert.ok(Math.abs(row[id] - expected) <= tolerance, `${id} ${JSON.stringify(budget)}`);
      }
    }
  }
});

test('森林底线截停首次违规年，三个轨迹共用安全进度', () => {
  const start = createRun(observation());
  const result = advanceRun(start, 10, plan(economyOnly, ecologyOnly, 39));
  assert.equal(result.advanced, 1);
  assert.equal(result.blocked.offset, 2);
  assert.equal(result.blocked.floor, 39);
  assert.equal(result.blocked.branches[0].id, 'a');
  assert.ok(result.blocked.branches[0].forest < 39);
  assert.ok(Object.values(result.trajectories).every(path => path.length === 2));
  assert.equal(result.trajectories.a[1].forest, 39.16);
  assert.ok(Object.values(start).every(path => path.length === 1));

  const resumed = advanceRun(result.trajectories, 5, plan(ecologyOnly, ecologyOnly, 39));
  assert.equal(resumed.advanced, 5);
  assert.equal(resumed.blocked, null);
  assert.equal(resumed.trajectories.a.length, 7);
});

test('底线只检查已建模的分支，按未舍入值判定并接受等于阈值', () => {
  const above = createRun(observation({ ...measurements, forest: 80 }));
  const allowed = advanceRun(above, 1, plan(ecologyOnly, ecologyOnly, 80));
  assert.equal(allowed.advanced, 1);
  assert.ok(allowed.trajectories.baseline[1].forest < 80);
  const forest = allowed.trajectories.a[1].forest;
  assert.equal(advanceRun(above, 1, plan(ecologyOnly, ecologyOnly, forest)).advanced, 1);
  assert.equal(advanceRun(above, 1, plan(ecologyOnly, ecologyOnly, forest + 0.00001)).advanced, 0);
  const recovering = createRun(observation({ forest: 0 }));
  assert.equal(advanceRun(recovering, 1, plan(ecologyOnly, ecologyOnly, 3.2)).advanced, 1);

  const missing = createRun(observation({ ...measurements, forest: null }));
  assert.throws(() => advanceRun(missing, 1, plan(ecologyOnly, ecologyOnly, 0)), /需要可用的森林率/);
  for (const floor of [-0.01, 100.01, '0', NaN, Infinity]) {
    assert.throws(() => advanceRun(above, 1, plan(ecologyOnly, ecologyOnly, floor)), /介于 0% 与 100%/);
  }
});

test('续推在任一分支首次低于底线前截取共同前缀，终点以百年为限', () => {
  const elapsed = HORIZON - 4;
  const prefix = advanceRun(createRun(observation()), elapsed, plan()).trajectories;
  for (const [a, b] of [[economyOnly, ecologyOnly], [ecologyOnly, economyOnly], [economyOnly, economyOnly]]) {
    const free = advanceRun(prefix, 10, plan(a, b)).trajectories;
    const future = free.a.slice(elapsed + 1).concat(free.b.slice(elapsed + 1));
    const floors = [0, 100, ...future.map(row => row.forest)];
    for (const floor of floors) {
      const result = advanceRun(prefix, 10, plan(a, b, floor));
      const offset = free.a.findIndex((row, year) => year > elapsed && (row.forest < floor || free.b[year].forest < floor));
      const end = offset === -1 ? free.a.length : offset;
      assert.equal(result.advanced, end - elapsed - 1);
      for (const { id } of PATHS) assert.deepEqual(result.trajectories[id], free[id].slice(0, end));
      if (offset === -1) {
        assert.equal(result.blocked, null);
        continue;
      }
      const branches = PATHS.slice(1).filter(({ id }) => free[id][offset].forest < floor)
        .map(({ id, name }) => ({ id, name, forest: free[id][offset].forest }));
      assert.deepEqual(result.blocked, { offset, floor, branches });
    }
  }
});

test('重复推进止于起点加一百年，全程比例和寿命有界', () => {
  const snapshot = observation({ ...measurements, electric: 100, forest: 0, urban: 99.99, renew: 100, life: 120 });
  const first = advanceRun(createRun(snapshot), 97, plan());
  const last = advanceRun(first.trajectories, 10, plan());
  assert.equal(last.advanced, 3);
  assert.equal(advanceRun(last.trajectories, 1, plan()).advanced, 0);
  assert.deepEqual(advanceRun(createRun(snapshot), Number.MAX_SAFE_INTEGER, plan()).trajectories, last.trajectories);
  for (const path of Object.values(last.trajectories)) {
    assert.equal(path.length, HORIZON + 1);
    for (const row of path) {
      for (const { id, maximum } of METRICS) {
        assert.ok(Number.isFinite(row[id]) && row[id] >= 0 && row[id] <= (maximum ?? Infinity), id);
      }
    }
  }
});

test('多阶段复演与逐步推进相同，JSON 区分起点和模拟并可恢复编辑状态', () => {
  const snapshot = observation(measurements, 1960);
  const firstPlan = plan(economyOnly, ecologyOnly, 39);
  const secondPlan = plan(ecologyOnly, ecologyOnly, 39);
  const first = advanceRun(createRun(snapshot), 10, firstPlan);
  const second = advanceRun(first.trajectories, 99, secondPlan);
  const draft = initialDraft();
  draft.allocations.a.services = '';
  draft.forestFloor = '43.5';
  const state = {
    observation: snapshot,
    phases: [{ years: first.advanced, ...firstPlan }, { years: second.advanced, ...secondPlan }],
    draft,
    cursor: 23,
  };
  assert.equal(second.advanced, 99);
  assert.deepEqual(replayRun(snapshot, state.phases), second.trajectories);
  const annual = state.phases.flatMap(phase => Array.from({ length: phase.years }, () => ({ ...phase, years: 1 })));
  assert.deepEqual(replayRun(snapshot, annual), second.trajectories);
  const swapped = state.phases.map(phase => ({ ...phase, allocations: { a: phase.allocations.b, b: phase.allocations.a } }));
  assert.deepEqual(replayRun(snapshot, swapped), {
    baseline: second.trajectories.baseline, a: second.trajectories.b, b: second.trajectories.a,
  });
  const saved = decodeExperiment(JSON.parse(JSON.stringify(encodeExperiment(state))));
  assert.deepEqual(saved, { state, trajectories: second.trajectories });

  const archive = JSON.parse(JSON.stringify(encodeExperiment(state, second.trajectories)));
  assert.equal(archive.observation.year, 1960);
  assert.equal(archive.simulation.a[0].year, 1961);
  assert.equal(archive.simulation.a.at(-1).year, 2060);
  assert.equal(archive.assumptions.metrics.length, 7);
  assert.equal(archive.assumptions.coefficients.forestRecovery.ecology, 0.032);
  archive.simulation.a[0].forest = 999;
  assert.deepEqual(decodeExperiment(archive), saved);
});

test('独立的 v1 存档按旧模型精确复演，底线相差一 ULP 即可改变结果', () => {
  // e170174 的 v1 结果，存档本身只提供输入与阶段。
  const file = {
    format: 'orbis-atlas/scenario', modelVersion: 1, cursor: 2,
    observation: {
      countryId: 'CN', countryName: '中国', year: 1960,
      values: { income: 1, life: 70, electric: 0, forest: 40, pop: 5000, urban: null, renew: 20 },
    },
    phases: [{
      years: 3, forestFloor: 37.53254955999999,
      allocations: { a: { services: 0, production: 100, ecology: 0 }, b: { services: 25, production: 0, ecology: 25 } },
    }],
    draft: {
      allocations: { a: { services: '', production: '100', ecology: '-1' }, b: { services: '25', production: '0', ecology: '25' } },
      forestFloor: '37.5',
    },
  };
  const { state, trajectories } = decodeExperiment(file);
  assert.equal(state.observation.codes.forest, '');
  assert.deepEqual(state.draft, file.draft);
  assert.deepEqual(trajectories.a[3], {
    income: 1.092727, life: 70.07028582400001, electric: 8.732700000000001, forest: 37.53254955999999,
    pop: 5136.218644999998, urban: null, renew: 20.35142912,
  });
  assert.equal(trajectories.b[3].forest, 41.06816356);
  assert.equal(trajectories.baseline[3].forest, 40.60050607084);
  file.phases[0].forestFloor = 37.53254956;
  assert.throws(() => decodeExperiment(file), /触及森林底线/);
});

test('v1 进出存档的起点需为完整百年时间轴保留安全整数年份', () => {
  const lastStart = Number.MAX_SAFE_INTEGER - HORIZON;
  const state = {
    observation: observation(measurements, lastStart), phases: [{ years: HORIZON, ...plan() }],
    draft: initialDraft(), cursor: HORIZON,
  };
  const restored = decodeExperiment(encodeExperiment(state));
  const archive = encodeExperiment(restored.state, restored.trajectories);
  const expectedYears = Array.from({ length: HORIZON }, (_, index) => lastStart + (index + 1));
  assert.deepEqual(archive.simulation.a.map(row => row.year), expectedYears);
  assert.equal(archive.simulation.a.at(-1).year, Number.MAX_SAFE_INTEGER);
  for (const year of [lastStart + 1, Number.MAX_SAFE_INTEGER]) {
    const outside = { ...state, observation: observation(measurements, year), phases: [{ years: 2, ...plan() }], cursor: 2 };
    const run = replayRun(outside.observation, outside.phases);
    assert.throws(() => decodeExperiment({ ...archive, ...outside }), /起点观测/);
    assert.throws(() => encodeExperiment(outside, run), /起点观测/);
  }
});

test('存档拒绝版本不符、无效起点和超出硬约束的历史方案', () => {
  const state = { observation: observation(), phases: [], draft: initialDraft(), cursor: 0 };
  const file = encodeExperiment(state);
  assert.throws(() => decodeExperiment({ ...file, modelVersion: 2 }), /模型版本/);
  assert.throws(() => decodeExperiment({
    ...file, observation: observation({ ...measurements, life: null }, 2023.5),
  }), /起点观测/);
  assert.throws(() => decodeExperiment({ ...file, cursor: 1 }), /查看年份/);
  for (const [invalid, reason] of [
    [plan({ ...economyOnly, ecology: 1 }), /分支 A/],
    [plan(unspent, { ...unspent, production: '1' }), /分支 B/],
    [plan(unspent, unspent, '0'), /介于 0% 与 100%/],
  ]) {
    assert.throws(() => decodeExperiment({ ...file, phases: [{ years: 1, ...invalid }] }), reason);
  }
  assert.throws(() => decodeExperiment({
    ...file, phases: [{ years: 10, ...plan(economyOnly, ecologyOnly, 39) }],
  }), /触及森林底线/);
  assert.throws(() => decodeExperiment({
    ...file, phases: [{ years: 99, ...plan() }, { years: 2, ...plan() }],
  }), /百年范围/);
});
