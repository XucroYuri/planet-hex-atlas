// Offline shell for the atlas. Immutable release assets are cached on first use;
// navigations are network-first with the cached shell as fallback.
const CACHE = 'orbis-atlas-v1';
const FIRST_SHELL = '/.orbis-first-shell';

self.addEventListener('install', () => { self.skipWaiting(); });

const RELEASE = /^\/r\/([0-9a-f]{16})\//;

// Content-addressed releases never change, but old ones accumulate storage. Keep exactly the
// releases the server still publishes, plus any release a first-visit shell depends on.
async function pruneReleases() {
  // A first-visit save in flight may still publish the shell this cleanup has to protect.
  await firstVisits;
  const cache = await caches.open(CACHE).catch(() => null);
  if (!cache?.keys) return;
  let published;
  try {
    const response = await fetch('/release.json', { cache: 'no-store' });
    // Only a direct same-origin document may decide which releases are deleted.
    if (!response.ok || response.redirected) return;
    if (response.type && !['basic', 'default'].includes(response.type)) return;
    if (response.url && new URL(response.url).origin !== self.location.origin) return;
    const { snapshot, previous } = await response.json();
    if (typeof snapshot !== 'string' || !RELEASE.test(`/r/${snapshot}/`)) return;
    // The first deploy of a project has no previous release; otherwise both entries must be plausible.
    if (previous != null && (typeof previous !== 'string' || !RELEASE.test(`/r/${previous}/`))) return;
    published = new Set(previous == null ? [snapshot] : [snapshot, previous]);
  } catch { return; }
  const first = await cache.match(FIRST_SHELL).catch(() => undefined);
  try {
    const base = first && (await first.text()).match(/<base href="\/r\/([0-9a-f]{16})\/">/)?.[1];
    if (base) published.add(base);
  } catch {}

  const keys = await cache.keys().catch(() => []);
  for (const request of keys) {
    const release = RELEASE.exec(new URL(request.url).pathname);
    if (release && !published.has(release[1])) await cache.delete(request).catch(() => {});
  }
}

let lastPrune = 0;
function pruneOccasionally() {
  if (Date.now() - lastPrune < 3600_000) return;
  lastPrune = Date.now();
  return pruneReleases().catch(() => {});
}

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    await self.clients.claim();
    await pruneReleases();
  })());
});

function isRootShell(response) {
  return response?.ok && !response.redirected && response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() === 'text/html';
}

async function saveFirstVisit(client, { base, assets }) {
  if (client?.type !== 'window' || !/^\/r\/[0-9a-f]{16}\/$/.test(base) || !Array.isArray(assets) || !assets.length) return;
  const page = new URL(client.url);
  if (page.origin !== self.location.origin || page.pathname !== '/') return;
  page.hash = '';
  const local = { mode: 'same-origin', cache: 'only-if-cached' };
  const shell = await fetch(page.href, local);
  if (!isRootShell(shell) || !(await shell.clone().text()).includes(`<base href="${base}">`)) return;
  const cache = await caches.open(CACHE);
  for (const name of assets) {
    const url = new URL(name);
    if (url.origin !== page.origin || !url.pathname.startsWith(base)) return;
    if (await cache.match(url.href)) continue;
    const response = await fetch(url.href, local);
    if (!response.ok || response.redirected) return;
    await cache.put(url.href, response);
  }
  // A late first page must never replace the root obtained by a newer controlled navigation.
  if (!await cache.match(FIRST_SHELL)) await cache.put(FIRST_SHELL, shell);
}

let firstVisits = Promise.resolve();
self.addEventListener('message', event => {
  if (event.data?.type !== 'first-visit') return;
  firstVisits = firstVisits.then(() => saveFirstVisit(event.source, event.data)).catch(() => {});
  event.waitUntil(firstVisits);
});

async function fetchCached(request, { immutable = false, useShell = false, rootNavigation = false }) {
  // Cache Storage may be unavailable or full even when the network works.
  const cache = await caches.open(CACHE).catch(() => null);
  const match = (url, options) => cache?.match(url, options).catch(() => undefined);
  if (immutable) {
    const hit = await match(request);
    if (hit) return hit;
  }
  try {
    const response = await fetch(request);
    // The static root serves one shell. Language, year and shortcuts are interpreted by the app.
    if (response.ok && (!rootNavigation || isRootShell(response))) {
      await cache?.put(rootNavigation ? '/' : request, response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    if (!immutable) {
      // Prefer the latest shared root shell to older query-specific entries from previous workers.
      const fallback = rootNavigation ? await match('/') ?? await match(request)
        : await match(request) ?? (useShell ? await match('/') : undefined);
      if (fallback) return fallback;
      if (rootNavigation) {
        // Older workers may only have cached /?lang=… before this worker took control.
        const legacy = await match('/', { ignoreSearch: true });
        if (isRootShell(legacy)) return legacy;
        // The first tab may have closed while its local copies were still being committed.
        await firstVisits;
        const first = await match(FIRST_SHELL);
        if (isRootShell(first)) return first;
      }
    }
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Release assets are content-addressed and immutable.
  if (url.pathname.startsWith('/r/')) {
    event.respondWith(fetchCached(request, { immutable: true }));
    return;
  }
  const releaseManifest = url.pathname === '/release.json';
  if (request.mode === 'navigate' || releaseManifest) {
    event.respondWith(fetchCached(request, { useShell: !releaseManifest, rootNavigation: url.pathname === '/' }));
    // A new release can arrive without a new worker; trim old ones after the page is served.
    if (request.mode === 'navigate' && url.pathname === '/' && typeof event.waitUntil === 'function') {
      event.waitUntil(pruneOccasionally());
    }
  }
});
