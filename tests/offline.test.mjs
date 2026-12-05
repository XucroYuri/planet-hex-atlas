import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const script = readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');
const origin = 'https://atlas.test';

function serviceWorker(storageError) {
  const events = new Map();
  const entries = new Map();
  const network = new Map();
  const calls = [];
  const key = request => typeof request === 'string' ? new URL(request, origin).pathname : new URL(request.url).pathname;
  const cache = {
    match: async request => {
      if (storageError === 'match') throw new Error('unavailable');
      return entries.get(key(request))?.clone();
    },
    put: async (request, response) => {
      if (storageError === 'put') throw new Error('quota exceeded');
      entries.set(key(request), response);
    },
  };
  runInNewContext(script, {
    self: { location: { origin }, addEventListener: (event, fn) => events.set(event, fn) },
    caches: { open: async () => {
      if (storageError === 'open') throw new Error('unavailable');
      return cache;
    } },
    fetch: async request => {
      const path = key(request);
      calls.push(path);
      const response = network.get(path);
      if (!response) throw new Error('offline');
      return response.clone();
    },
    URL,
  });
  return { entries, network, calls, get(path, mode = 'cors', method = 'GET') {
    let result;
    events.get('fetch')({ request: { method, mode, url: new URL(path, origin).href }, respondWith: value => { result = value; } });
    return result;
  } };
}

const shell = () => new Response('<!doctype html>atlas', { headers: { 'Content-Type': 'text/html' } });
const data = tag => Response.json({ tag });

test('offline fallback serves the shell only to navigations and keeps each immutable release separate', async () => {
  for (const cachedShell of [true, false]) for (const cachedData of [true, false]) {
    for (const online of [true, false]) for (const path of ['/release.json', '/r/abc/data.json', '/r/def/data.json']) {
      const worker = serviceWorker();
      if (cachedShell) worker.entries.set('/', shell());
      if (cachedData) worker.entries.set(path, data('cached'));
      if (online) worker.network.set(path, data('network'));
      const read = worker.get(path);
      if (cachedData || online) {
        const expected = cachedData && (!online || path.startsWith('/r/')) ? 'cached' : 'network';
        assert.deepEqual(await (await read).json(), { tag: expected }, path);
      } else await assert.rejects(read, /offline/);
      assert.equal(worker.calls.length, cachedData && path.startsWith('/r/') ? 0 : 1, path);
      worker.network.clear();
      if (cachedShell) assert.equal(await (await worker.get('/uncached-page', 'navigate')).text(), '<!doctype html>atlas');
      else await assert.rejects(worker.get('/uncached-page', 'navigate'), /offline/);
    }
  }
  const worker = serviceWorker();
  worker.entries.set('/', shell());
  await assert.rejects(worker.get('/release.json', 'navigate'), /offline/);
  worker.entries.set('/r/abc/data.json', data('abc'));
  await assert.rejects(worker.get('/r/def/data.json'), /offline/);
  for (const [path, mode, method] of [['https://other.test/release.json', 'cors', 'GET'], ['/release.json', 'cors', 'POST'], ['/other.json', 'cors', 'GET']]) {
    assert.equal(worker.get(path, mode, method), undefined);
  }
});

test('cache storage failures never discard a successful network read', async () => {
  for (const failure of ['open', 'match', 'put']) {
    for (const path of ['/', '/release.json', '/r/abc/data.json']) {
      const worker = serviceWorker(failure);
      const response = path === '/' ? shell() : data(path);
      worker.network.set(path, response.clone());
      assert.equal(await (await worker.get(path, path === '/' ? 'navigate' : 'cors')).text(), await response.text());
      assert.deepEqual(worker.calls, [path]);
    }
  }
});
