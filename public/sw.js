const CACHE = 'seattle-stride-offline-v1';
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const prefix = `${CACHE}:${new URL(self.registration.scope).pathname}`;
    if (!await caches.has(`${prefix}:meta`)) return fetch(event.request);
    const metadata = await caches.open(`${prefix}:meta`);
    const selected = await metadata.match(new URL('offline-ready', self.registration.scope));
    if (!selected) return fetch(event.request);
    const config = await selected.json();
    if (typeof config.cache !== 'string' || !config.cache.startsWith(`${prefix}:snapshot:`) || !await caches.has(config.cache))
      return fetch(event.request);
    const cache = await caches.open(config.cache);
    const cached = await cache.match(event.request);
    const versioned = url.searchParams.has('v') || /\/assets\/[a-z0-9-]+\.(?:js|css)$/i.test(url.pathname);
    if (versioned && cached) return cached;
    try { return await fetch(event.request); }
    catch (error) {
      if (cached) return cached;
      if (event.request.mode === 'navigate') {
        const home = await cache.match(new URL('./', self.registration.scope));
        if (home) return home;
      }
      throw error;
    }
  })());
});
