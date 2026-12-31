const CACHE_NAME = 'mech-design-quiz-v19';
const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css?v=19',
  './app.js?v=19',
  './questions.js?v=19',
  './qrcode.js?v=19',
  './manifest.json',
  './icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        CORE_ASSETS.map((asset) =>
          fetch(new Request(asset, { cache: 'no-cache' })).then((resp) => {
            if (resp && resp.status === 200) {
              return cache.put(asset, resp);
            }
          }).catch(() => {})
        )
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return;
  }

  // Versioned question diagrams (?v=...): cache-first within the active version,
  // fetching with cache:'no-cache' on miss so replaced images never get poisoned by HTTP cache.
  if (url.pathname.includes('/assets/images/') && url.searchParams.has('v')) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request, { cache: 'no-cache' }).then((resp) => {
            if (resp && resp.status === 200 && resp.type === 'basic') {
              cache.put(event.request, resp.clone());
            }
            return resp;
          });
        })
      )
    );
    return;
  }

  // Core app shell, questions.js, and unversioned assets: network-first (bypassing stale HTTP cache)
  // with full offline fallback to the active Service Worker cache.
  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then((resp) => {
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return resp;
      })
      .catch(() =>
        caches.match(event.request).then((cached) => {
          if (cached) return cached;
          if (event.request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return Response.error();
        })
      )
  );
});
