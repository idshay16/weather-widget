// Offline app shell. Same-origin GET requests go to the network first, and the copy is kept; when the network fails
// (no connection), the kept copy is served. Asset URLs carry a version stamp, so a new deploy is fetched fresh.
// Forecast data is not cached here: the app keeps the last search in localStorage and shows it from the current hour.
const CACHE = 'shell-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return; // APIs, tiles: untouched
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch {
      const hit = await cache.match(req) || (req.mode === 'navigate' ? await cache.match('./') || await cache.match('index.html') : null);
      return hit || Response.error();
    }
  })());
});
