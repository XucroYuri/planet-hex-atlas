import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DATA, load } from '../web/js/data.js';
import { createObservationStore } from '../web/js/observation-store.js';

test('deduplicates pending reads, retains zero and does not mix year data', async () => {
  let reads=0;
  const store=createObservationStore(async(name)=>{ reads++;await Promise.resolve();const year=Number(name.match(/(\d{4})/)[0]);return {year,regions:{AAA:{value:year===2000?0:year}}};},2000,2001);
  await Promise.all([store.ensureYear(2000),store.ensureYear(2000)]);
  assert.equal(reads,1);
  assert.equal(store.value('AAA','value',2000),0);
  assert.equal(store.value('AAA','value',2001),null);
  await store.ensureYear(2001);
  assert.equal(store.value('AAA','value',2001),2001);
  await assert.rejects(store.ensureYear(1999));
});

test('a failed year fetch can be retried and history becomes the authoritative store', async () => {
  let fail=true;
  const store=createObservationStore(async(name)=>{
    if (name==='observations.json') return {WLD:{pop:[12,14]}};
    if (fail) { fail=false;throw Error('temporary'); }
    return {year:2000,regions:{WLD:{pop:12}}};
  },2000,2001);
  await assert.rejects(store.ensureYear(2000));
  await store.ensureYear(2000);
  assert.equal(store.value('WLD','pop',2000),12);
  await store.ensureHistory();
  assert.equal(store.value('WLD','pop',2001),14);
});

const annualPath = year => `annual/${year}.json`;
const historyPath = 'observations.json';
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function scheduledStore(first, last) {
  const reads = [];
  const pending = new Map();
  const store = createObservationStore(path => {
    reads.push(path);
    assert.ok(!pending.has(path), `duplicate pending read of ${path}`);
    return new Promise((resolve, reject) => pending.set(path, { resolve, reject }));
  }, first, last);
  function take(path) {
    const response = pending.get(path);
    assert.ok(response, `no pending read of ${path}`);
    pending.delete(path);
    return response;
  }
  return { store, reads, take };
}

function watch(promise) {
  let status = 'pending';
  promise.then(() => { status = 'fulfilled'; }, () => { status = 'rejected'; });
  return () => status;
}

const paths = [annualPath(2000), annualPath(2001), historyPath];
const valid = [
  { year: 2000, regions: { WLD: { pop: 0 }, AAA: { share: -2.5 } } },
  { year: 2001, regions: { WLD: { pop: 3 } } },
  { WLD: { pop: [20, 21] }, AAA: { share: [null, 0] } },
];
const invalid = [valid[1], { year: 2001, regions: { AAA: [] } }, { WLD: { pop: [20, 21] }, AAA: { share: [4] } }];

async function checkSchedule(order, outcomes) {
  const { store, reads, take } = scheduledStore(2000, 2001);
  const starts = [() => store.ensureYear(2000), () => store.ensureYear(2001), () => store.ensureHistory()];
  const waiters = starts.map(start => [watch(start()), watch(start())]);
  const completed = [];
  // The first terminal event for an annual waiter is its own result or a complete history.
  function checkPrefix() {
    const context = `order=${order} outcomes=${outcomes} completed=${completed}`;
    const historyReady = completed.includes(2) && outcomes[2] === 'ok';
    for (const [source, pair] of waiters.entries()) {
      const first = completed.find(i => i === source || (i === 2 && outcomes[i] === 'ok'));
      const settled = { ok: 'fulfilled', offline: 'rejected', invalid: 'rejected' };
      const expected = settled[outcomes[first]] ?? 'pending';
      assert.deepEqual(pair.map(status => status()), [expected, expected], context);
    }
    for (const [i, year] of [2000, 2001].entries()) {
      const yearReady = completed.includes(i) && outcomes[i] === 'ok';
      assert.equal(store.ready(year), historyReady || yearReady, context);
      for (const [region, metric] of [['WLD', 'pop'], ['AAA', 'share'], ['XXX', 'pop']]) {
        let value;
        if (historyReady) value = valid[2][region]?.[metric]?.[i];
        else if (yearReady) value = valid[i].regions[region]?.[metric];
        assert.equal(store.value(region, metric, year), value ?? null, context);
      }
    }
  }
  await nextTurn();
  assert.deepEqual(reads.toSorted(), paths.toSorted());
  checkPrefix();
  for (const source of order) {
    const response = take(paths[source]);
    if (outcomes[source] === 'offline') response.reject(new Error('offline'));
    else response.resolve(outcomes[source] === 'ok' ? valid[source] : invalid[source]);
    // Drain promise reactions before checking waiters whose transport is still held open.
    await nextTurn();
    completed.push(source);
    checkPrefix();
  }

  // Retry years first so a failed history attempt cannot hide an annual retry.
  const expectedReads = [...paths];
  for (const [i, start] of starts.entries()) {
    const retry = start();
    await nextTurn();
    if (outcomes[2] !== 'ok' && outcomes[i] !== 'ok') {
      expectedReads.push(paths[i]);
      take(paths[i]).resolve(valid[i]);
    }
    assert.deepEqual(reads.toSorted(), expectedReads.toSorted());
    await retry;
  }
  assert.equal(store.value('AAA', 'share', 2001), 0);
}

test('all settlement orders of two years and history preserve values, waiters and retries', async () => {
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const results = ['ok', 'offline', 'invalid'];
  for (const order of orders) {
    for (const a of results) for (const b of results) for (const history of results) {
      await checkSchedule(order, [a, b, history]);
    }
  }
});

test('the production loader satisfies a map year from history before the shard returns HTTP 404', async t => {
  const responses = new Map();
  const fetch = t.mock.method(globalThis, 'fetch', url => new Promise(resolve => responses.set(String(url), resolve)));
  const store = createObservationStore(load, 2000, 2001);
  const selected = watch(store.ensureYear(2001));
  const panel = store.ensureHistory();
  await nextTurn();
  responses.get(new URL(historyPath, DATA).href)(Response.json(valid[2]));
  await panel;
  await nextTurn();
  const beforeShard = selected();
  responses.get(new URL(annualPath(2001), DATA).href)(new Response(null, { status: 404 }));
  await nextTurn();
  assert.deepEqual([beforeShard, selected()], ['fulfilled', 'fulfilled']);
  assert.equal(store.ready(2001), true);
  assert.equal(store.value('WLD', 'pop', 2001), 21);
  assert.equal(fetch.mock.callCount(), 2);
});

test('a map cache hit protects the revisited year on the next eviction', async () => {
  const reads = [];
  const store = createObservationStore(async path => {
    reads.push(path);
    const year = Number(path.match(/\d{4}/)[0]);
    return { year, regions: { WLD: { pop: year } } };
  }, 2000, 2008);
  async function select(year) {
    if (!store.ready(year)) await store.ensureYear(year);
    assert.equal(store.value('WLD', 'pop', year), year);
  }
  for (let year = 2000; year <= 2007; year++) await select(year);
  await select(2000);
  await select(2008);
  assert.equal(store.ready(2000), true);
  assert.equal(store.ready(2001), false);
  await select(2000);
  assert.equal(reads.length, 9);
});

function seededIndex(seed) {
  let state = seed;
  return length => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * length);
  };
}

test('out-of-order annual loads retain the eight most recently demanded available years', async () => {
  const years = Array.from({ length: 12 }, (_, i) => 2000 + i);
  for (let seed = 0; seed <= 32; seed++) {
    const { store, reads, take } = scheduledStore(2000, 2011);
    const pick = seededIndex(seed);
    const demands = [...years];
    if (seed) for (let i = 0; i < 12; i++) demands.push(years[pick(years.length)]);
    const waiters = years.map(() => []);
    for (const year of demands) waiters[year - 2000].push(store.ensureYear(year));
    await nextTurn();
    assert.deepEqual(reads.toSorted(), years.map(annualPath));

    const remaining = [...years];
    const completed = [];
    while (remaining.length) {
      const index = seed ? pick(remaining.length) : remaining.length - 1;
      const [year] = remaining.splice(index, 1);
      take(annualPath(year)).resolve({ year, regions: { WLD: { pop: year - 2000 } } });
      await Promise.all(waiters[year - 2000]);
      completed.push(year);
      // Rank the completed years from the public demand log, independently of cache insertion.
      const ranked = [...completed].sort((a, b) => demands.lastIndexOf(b) - demands.lastIndexOf(a));
      const expected = ranked.slice(0, 8).sort((a, b) => a - b);
      const context = `seed=${seed} completed=${completed} demands=${demands}`;
      assert.deepEqual(years.filter(y => store.ready(y)), expected, context);
      if (seed) {
        const probe = years[pick(years.length)];
        const hit = expected.includes(probe);
        assert.equal(store.value('WLD', 'pop', probe), hit ? probe - 2000 : null, context);
        if (hit) demands.push(probe);
      }
    }
  }
});

test('a look-ahead read never evicts the year the map shows next', async () => {
  const { store, reads, take } = scheduledStore(2000, 2011);
  async function load(year) {
    const read = store.ensureYear(year);
    await nextTurn();
    take(annualPath(year)).resolve({ year, regions: { WLD: { pop: year } } });
    await read;
  }
  await load(2000);
  // The profile shows 2000 without asking the store again for each other year.
  assert.equal(store.value('WLD', 'pop', 2000), 2000);
  for (let year = 2001; year <= 2007; year++) await load(year);
  const ahead = store.ensureYear(2008);
  await nextTurn();
  take(annualPath(2008)).resolve({ year: 2008, regions: { WLD: { pop: 2008 } } });
  await ahead;
  assert.equal(store.value('WLD', 'pop', 2000), 2000, 'look-ahead evicted the displayed year');
  assert.equal(store.ready(2001), false, 'the oldest demand should be evicted instead');
  assert.equal(reads.length, 9);
});

test('every published map year agrees with the full panel for every catalog region and indicator', async () => {
  const load = async path => JSON.parse(await readFile(new URL(`../web/data/${path}`, import.meta.url), 'utf8'));
  const { years, countries, metrics } = await load('atlas.json');
  const panel = await load(historyPath);
  const regions = new Set(['WLD', ...countries.map(country => country.id)]);
  const annual = createObservationStore(load, years[0], years.at(-1));
  const history = createObservationStore(async () => panel, years[0], years.at(-1));
  await history.ensureHistory();
  for (const [i, year] of years.entries()) {
    await annual.ensureYear(year);
    for (const region of regions) for (const { id } of metrics) {
      const expected = panel[region]?.[id]?.[i] ?? null;
      assert.equal(annual.value(region, id, year), expected, `annual ${year}/${region}/${id}`);
      assert.equal(history.value(region, id, year), expected, `history ${year}/${region}/${id}`);
    }
  }
});
