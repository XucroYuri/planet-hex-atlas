// Offline shell for the atlas. Immutable release assets are cached on first use;
// navigations are network-first with the cached shell as fallback.
const CACHE = 'orbis-atlas-v1';

self.addEventListener('install', () => { self.skipWaiting(); });

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

async function fetchCached(request, { immutable = false, useShell = false }) {
  // Cache Storage may be unavailable or full even when the network works.
  const cache = await caches.open(CACHE).catch(() => null);
  const match = url => cache?.match(url).catch(() => undefined);
  if (immutable) {
    const hit = await match(request);
    if (hit) return hit;
  }
  try {
    const response = await fetch(request);
    if (response.ok) await cache?.put(request, response.clone()).catch(() => {});
    return response;
  } catch (error) {
    if (!immutable) {
      const fallback = await match(request) ?? (useShell ? await match('/') : undefined);
      if (fallback) return fallback;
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
    event.respondWith(fetchCached(request, { useShell: !releaseManifest }));
  }
});
