import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, Script } from 'node:vm';
import { DATA, load } from '../web/js/data.js';

test('asset loading stops on success, a permanent error, or the attempt limit, in every response order', async (t) => {
  let pending, attempts, delays;
  const asset = 'annual/2023.json';
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(String(url), new URL(asset, DATA).href);
    attempts++;
    const step = pending.shift();
    if (step === 'network') throw new TypeError('connection lost');
    return new Response(step === 304 ? null : '{"v":1}', { status: step });
  });
  t.mock.method(globalThis, 'setTimeout', (resolve, delay) => {
    delays.push(delay);
    queueMicrotask(resolve);
  });

  async function check(sequence, limit, binary) {
    pending = [...sequence];
    attempts = 0;
    delays = [];
    const expected = [];
    for (const step of sequence.slice(0, limit)) {
      expected.push(step);
      if (typeof step === 'number' && step < 500) break;
    }
    const end = expected.at(-1);
    const request = load(asset, binary, limit === 3 ? undefined : limit);
    if (end === 200) {
      const result = await request;
      assert.deepEqual(binary ? JSON.parse(new TextDecoder().decode(result)) : result, { v: 1 });
    } else {
      await assert.rejects(request, { message: end === 'network' ? 'connection lost' : `HTTP ${end}: ${asset}` });
    }
    assert.equal(attempts, expected.length);
    assert.deepEqual(delays, [150, 300].slice(0, attempts - 1));
  }

  const outcomes = [200, 404, 503, 'network'];
  for (const first of outcomes) for (const second of outcomes) for (const third of outcomes) {
    for (const limit of [1, 2, 3]) for (const binary of [false, true]) {
      await check([first, second, third], limit, binary);
    }
  }
  for (let status = 300; status <= 599; status++) await check([status, 200], 2, false);
});

test('boot guard leaves running pages alone and retries each run of module failures once', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const script = html.match(/<script>\s*([\s\S]*?orbis\.boot-retry[\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, 'boot guard script is missing');
  const boot = new Script(script);
  const key = 'orbis.boot-retry';
  const states = [
    { dataset: null, running: false },
    { dataset: {}, running: false },
    { dataset: { boot: 'interactive' }, running: true },
    { dataset: { boot: 'interactive', ready: 'true' }, running: true },
    { dataset: { ready: 'true' }, running: true },
  ];

  function check(saved, sequence) {
    const storage = new Map(saved ? [[key, saved]] : []);
    let workspace, onTimeout;
    let reloads = 0;
    const sandbox = createContext({
      document: { querySelector: selector => selector === '#workspace' ? workspace : null },
      sessionStorage: {
        getItem: name => storage.get(name) ?? null,
        setItem: (name, value) => storage.set(name, value),
        removeItem: name => storage.delete(name),
      },
      location: { reload: () => { reloads++; } },
      setTimeout: (callback, delay) => { assert.equal(delay, 9000); onTimeout = callback; },
    });
    for (const { dataset, running } of sequence) {
      const shouldReload = !running && !storage.has(key);
      const previousReloads = reloads;
      workspace = null; // The guard is installed in <head>, before the workspace exists.
      onTimeout = undefined;
      boot.runInContext(sandbox);
      workspace = dataset && { dataset };
      onTimeout();
      assert.equal(reloads - previousReloads, Number(shouldReload), `reload with ${JSON.stringify(dataset)}`);
      assert.equal(storage.get(key), running ? undefined : '1', `retry marker with ${JSON.stringify(dataset)}`);
    }
  }

  for (const first of states) for (const second of states) for (const third of states) {
    for (const saved of [null, '1']) check(saved, [first, second, third]);
  }
});
