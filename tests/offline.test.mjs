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
  const httpCache = new Map();
  const localReads = [];
  const calls = [];
  const key = request => {
    const url = new URL(typeof request === 'string' ? request : request.url, origin);
    return url.pathname + url.search;
  };
  const cache = {
    match: async (request, options) => {
      if (storageError === 'match') throw new Error('unavailable');
      const path = key(request);
      const found = options?.ignoreSearch ? [...entries.keys()].find(k => k.split('?')[0] === path.split('?')[0]) : path;
      return entries.get(found)?.clone();
    },
    put: async (request, response) => {
      if (storageError === 'put') throw new Error('quota exceeded');
      entries.set(key(request), response);
    },
    keys: async () => [...entries.keys()].map(path => ({ url: new URL(path, origin).href })),
    delete: async request => entries.delete(key(request)),
  };
  runInNewContext(script, {
    self: { location: { origin }, clients: { claim: async () => {} }, addEventListener: (event, fn) => events.set(event, fn) },
    caches: { open: async () => {
      if (storageError === 'open') throw new Error('unavailable');
      return cache;
    } },
    fetch: async (request, options) => {
      const path = key(request);
      if (options?.cache === 'only-if-cached') {
        assert.equal(options.mode, 'same-origin');
        localReads.push(path);
        return httpCache.get(path)?.clone() ?? new Response(null, { status: 504 });
      }
      calls.push(path);
      const response = network.get(path);
      if (!response) throw new Error('offline');
      return response.clone();
    },
    URL,
  });
  const tasks = [];
  return { entries, network, calls, httpCache, localReads, tasks,
    seed(base, assets, path = '/?lang=en') {
      let task;
      events.get('message')({ data: { type: 'first-visit', base, assets: assets.map(name => new URL(name, origin).href) },
        source: { type: 'window', url: new URL(path, origin).href }, waitUntil: promise => { task = promise; } });
      return task;
    }, activate() {
      let task;
      events.get('activate')({ waitUntil: promise => { task = promise; } });
      return task;
    }, get(path, mode = 'cors', method = 'GET') {
    let result;
    events.get('fetch')({
      request: { method, mode, url: new URL(path, origin).href },
      respondWith: value => { result = value; },
      waitUntil: task => tasks.push(task),
    });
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

test('all online root shortcuts refresh a single offline shell without aliasing data or rollback pages', async () => {
  const roots = ['/', '/?lang=en', '/?mode=sources&lang=ar', '/?lang=ar&mode=sources'];
  const doc = name => new Response(name, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  for (const first of roots) for (const second of roots) {
    const worker = serviceWorker();
    worker.entries.set('/?legacy', data('not a document'));
    await assert.rejects(worker.get('/?mode=sources', 'navigate'), /offline/);
    worker.entries.set('/?legacy', doc('old cached query'));
    assert.equal(await (await worker.get('/?legacy', 'navigate')).text(), 'old cached query');
    assert.equal(await (await worker.get('/?mode=sources', 'navigate')).text(), 'old cached query');
    await assert.rejects(worker.get('/release.json?legacy', 'navigate'), /offline/);
    for (const [version, entry] of [first, second].entries()) {
      worker.network.set(entry, doc(`v${version}`));
      await worker.get(entry, 'navigate');
      worker.network.clear();
      // Visiting any other document online must never replace the shared shell.
      for (const path of ['/guide.html', '/r/old/', '/release.json?x']) {
        worker.network.set(path, path.includes('json') ? data('manifest') : doc(path));
        await worker.get(path, 'navigate');
      }
      worker.network.clear();
      for (const path of [...roots, '/?legacy']) {
        assert.equal(await (await worker.get(path, 'navigate')).text(), `v${version}`);
      }
      await assert.rejects(worker.get('/release.json?y', 'navigate'), /offline/);
      assert.deepEqual(await (await worker.get('/release.json?x')).json(), { tag: 'manifest' });
      assert.equal(await (await worker.get('/r/old/', 'navigate')).text(), '/r/old/');
      assert.deepEqual([...worker.entries.keys()].sort(), ['/', '/?legacy', '/guide.html', '/r/old/', '/release.json?x']);
    }
    for (const response of [data('different representation'), new Response('unavailable', { status: 503 })]) {
      worker.network.set(second, response);
      await worker.get(second, 'navigate');
      worker.network.clear();
      assert.equal(await (await worker.get(first, 'navigate')).text(), 'v1');
    }
  }
});

test('first visits copy only locally available release assets and never displace a controlled root', async () => {
  const base = '/r/1234567890abcdef/';
  const names = ['app.js', 'atlas.json', 'map.bin'].map(name => base + name);
  const first = '/.orbis-first-shell';
  const page = `<!doctype html><head><base href="${base}"></head>`;
  for (let missing = -1; missing < names.length; missing++) {
    for (const reverse of [false, true]) for (const newerRoot of [false, true]) {
      const worker = serviceWorker();
      worker.httpCache.set('/?lang=en', new Response(page, {headers: {'Content-Type': 'text/html'}}));
      names.forEach((name, i) => { if (i !== missing) worker.httpCache.set(name, data(i)); });
      if (newerRoot) worker.entries.set('/', shell());
      const assets = reverse ? [...names].reverse() : names;
      await worker.seed(base, assets);
      assert.deepEqual(worker.calls, []);
      assert.equal(worker.entries.has(first), missing === -1);
      if (missing === -1 || newerRoot) {
        const restored = await worker.get('/?mode=sources', 'navigate');
        assert.equal(await restored.text(), newerRoot ? '<!doctype html>atlas' : page);
      }
      if (missing !== -1) worker.httpCache.set(names[missing], data(missing));
      const copied = names.filter(name => worker.entries.has(name));
      worker.localReads.length = 0;
      await worker.seed(base, assets);
      assert.deepEqual(worker.localReads, ['/?lang=en', ...assets.filter(name => !copied.includes(name))]);
      for (const [i, name] of names.entries()) assert.deepEqual(await worker.entries.get(name).json(), {tag: i});
    }
  }
  for (const firstBase of [base, '/r/fedcba0987654321/']) {
    const worker = serviceWorker();
    const otherBase = firstBase === base ? '/r/fedcba0987654321/' : base;
    const visits = [firstBase, otherBase].map((version, i) => {
      const path = `/?tab=${i}`;
      worker.httpCache.set(path, new Response(`<base href="${version}">`, {headers: {'Content-Type': 'text/html'}}));
      worker.httpCache.set(version + 'app.js', data(i));
      return worker.seed(version, [version + 'app.js'], path);
    });
    const reopening = worker.get('/?mode=sources', 'navigate');
    await Promise.all(visits);
    assert.equal(await (await reopening).text(), `<base href="${firstBase}">`);
    assert.equal(worker.entries.has(otherBase + 'app.js'), true);
    worker.network.set('/', shell());
    await worker.get('/', 'navigate');
    worker.network.clear();
    await worker.seed(firstBase, [firstBase + 'app.js'], '/?tab=0');
    assert.equal(await (await worker.get('/?lang=de', 'navigate')).text(), '<!doctype html>atlas');
  }
  for (const response of [shell(), data('wrong mime'), new Response(null, {status: 503})]) {
    const worker = serviceWorker();
    worker.httpCache.set('/?lang=en', response);
    await worker.seed(base, names);
    assert.equal(worker.entries.size, 0);
    assert.deepEqual(worker.localReads, ['/?lang=en']);
  }
});

test('cache storage failures never discard a successful network read', async () => {
  for (const failure of ['open', 'match', 'put']) {
    for (const path of ['/', '/release.json', '/r/abc/data.json']) {
      const worker = serviceWorker(failure);
      const response = path === '/' ? shell() : data(path);
      worker.network.set(path, response.clone());
      assert.equal(await (await worker.get(path, path === '/' ? 'navigate' : 'cors')).text(), await response.text());
      // A root navigation also refreshes the release manifest for cache pruning.
      assert.deepEqual(worker.calls.filter(call => path !== '/' || call !== '/release.json'), [path]);
    }
  }
});

const FIRST_SHELL = '/.orbis-first-shell';
const digest = n => n.toString(16).padStart(16, '0');
const releaseFile = (id, name = 'data.json') => `/r/${digest(id)}/${name}`;
const releaseShell = id => new Response(`<!doctype html><base href="/r/${digest(id)}/">`,
  { headers: { 'Content-Type': 'text/html' } });
const published = (snapshot, previous) => Response.json({ snapshot: digest(snapshot), previous: digest(previous) });

test('activation keeps only the releases the server still publishes and the first-visit shell', async () => {
  for (let mask = 0; mask < 32; mask++) {
    const worker = serviceWorker();
    const digests = [1, 2, 3, 10, 11];
    for (const [bit, id] of digests.entries()) {
      if (mask & (1 << bit)) worker.entries.set(releaseFile(id), data(String(id)));
    }
    if (mask & 4) worker.entries.set(FIRST_SHELL, releaseShell(3));
    worker.entries.set('/', shell());
    worker.entries.set('/r/not-a-release/data.json', data('odd'));
    worker.network.set('/release.json', published(1, 2));
    await worker.activate();
    const kept = [...worker.entries.keys()];
    for (const id of digests) {
      const expected = [1, 2, 3].includes(id);
      assert.equal(kept.some(path => path.startsWith(`/r/${digest(id)}/`)), expected && Boolean(mask & (1 << digests.indexOf(id))),
        `mask=${mask} release ${id}: ${kept.join(' ')}`);
    }
    assert.ok(kept.includes('/') && kept.includes('/r/not-a-release/data.json'), `mask=${mask} removed a non-release entry`);
  }
});

test('a failed or implausible release manifest never deletes cached releases', async () => {
  const manifests = [
    undefined,
    new Response('', { status: 404 }),
    new Response('not json', { status: 200 }),
    Response.json({ snapshot: 'short', previous: digest(2) }),
    Response.json({ previous: digest(2) }),
    Response.json({ snapshot: digest(1), previous: 'short' }),
  ];
  for (const manifest of manifests) {
    const worker = serviceWorker();
    for (const id of [1, 2, 9]) worker.entries.set(releaseFile(id), data(String(id)));
    if (manifest) worker.network.set('/release.json', manifest);
    await worker.activate();
    assert.deepEqual([...worker.entries.keys()].sort(), [1, 2, 9].map(id => releaseFile(id)).sort());
  }
});

test('a root navigation prunes old releases once, so a deploy without a new worker still frees space', async () => {
  const worker = serviceWorker();
  for (const id of [1, 2, 7, 8]) worker.entries.set(releaseFile(id), data(String(id)));
  worker.network.set('/release.json', published(1, 2));
  worker.network.set('/', shell());
  await worker.get('/', 'navigate');
  await Promise.all(worker.tasks);
  assert.deepEqual([...worker.entries.keys()].filter(path => path.startsWith('/r/')).sort(), [1, 2].map(id => releaseFile(id)).sort(), 'first navigation should prune');
  worker.entries.set(releaseFile(9), data('9'));
  await worker.get('/', 'navigate');
  await Promise.all(worker.tasks);
  assert.ok(worker.entries.has(releaseFile(9)), 'the hourly throttle should avoid repeating the cleanup');
});

test('the release a saved first-visit shell points to is never pruned', async () => {
  const worker = serviceWorker();
  for (const id of [1, 2, 10]) worker.entries.set(releaseFile(id), data(String(id)));
  worker.entries.set(FIRST_SHELL, releaseShell(10));
  worker.network.set('/release.json', published(1, 2));
  await worker.activate();
  assert.deepEqual([...worker.entries.keys()].filter(path => path.startsWith('/r/')).sort(),
    [1, 2, 10].map(id => releaseFile(id)).sort());
  assert.ok(worker.entries.has(FIRST_SHELL));
});

test('only a direct same-origin release manifest may decide which releases are deleted', async () => {
  const make = () => {
    const worker = serviceWorker();
    for (const id of [1, 2, 9]) worker.entries.set(releaseFile(id), data(String(id)));
    return worker;
  };
  const manifest = fields => ({
    ...fields, ok: true, clone() { return this; },
    json: async () => ({ snapshot: digest(1), previous: digest(2) }),
  });
  const redirect = manifest({ redirected: true, type: 'basic', url: `${origin}/release.json` });
  const crossOrigin = manifest({ redirected: false, type: 'cors', url: `${origin}/release.json` });
  const foreign = manifest({ redirected: false, type: 'basic', url: 'https://elsewhere.test/release.json' });
  for (const manifest of [redirect, crossOrigin, foreign]) {
    const worker = make();
    worker.network.set('/release.json', manifest);
    await worker.activate();
    assert.deepEqual([...worker.entries.keys()].sort(), [1, 2, 9].map(id => releaseFile(id)).sort(),
      `deleted from a ${manifest.redirected ? 'redirected' : manifest.type} manifest`);
  }
});

test('cleanup waits for a first-visit save that is still committing its shell', async () => {
  const worker = serviceWorker();
  worker.entries.set(releaseFile(10), data('10'));
  worker.entries.set(releaseFile(9), data('9'));
  worker.network.set('/release.json', published(1, 2));
  worker.httpCache.set('/?lang=en', new Response(
    `<!doctype html><base href="/r/${digest(10)}/">`, { headers: { 'Content-Type': 'text/html' } }));
  for (const name of ['style.css']) worker.httpCache.set(`/r/${digest(10)}/${name}`, data(name));
  const saving = worker.seed(`/r/${digest(10)}/`, [releaseFile(10, 'style.css')]);
  await worker.activate();
  await saving;
  assert.ok(worker.entries.has(releaseFile(10)), 'the saved shell lost the release it points to');
  assert.ok(!worker.entries.has(releaseFile(9)), 'obsolete release survived');
});
