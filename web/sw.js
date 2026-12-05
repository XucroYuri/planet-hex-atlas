// Offline shell for the atlas. Immutable release assets are cached on first use;
// navigations are network-first with the cached shell as fallback.
const CACHE = 'orbis-atlas-v1';

self.addEventListener('install', () => { self.skipWaiting(); });

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function isRootShell(response) {
  return response?.ok && !response.redirected && response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() === 'text/html';
}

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
  }
});
