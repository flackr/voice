const CACHE_VERSION = 15;
const CACHE_NAME = `lobby-voice-v${CACHE_VERSION}`;

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './app.min.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(
          APP_SHELL_ASSETS.map((url) => new Request(url, { cache: 'reload' }))
        )
      )
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Never intercept cross-origin API/SDK requests or OAuth/room query callbacks.
  if (url.origin !== self.location.origin) return;
  if (url.search && req.mode !== 'navigate') return;

  // Serve the cached app shell atomically for navigations so index.html always
  // matches the cached app.min.js and style.css until the user activates a new
  // service worker (query strings like ?room=CODE or OAuth ?code= stay intact).
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match('./index.html').then((cached) => {
          if (cached) {
            return cached;
          }
          return fetch(req).then((res) => {
            if (res && res.status === 200 && res.type === 'basic') {
              cache.put('./index.html', res.clone());
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // Serve static app shell assets from this version's cache so assets stay
  // consistent until the user activates a newly installed service worker.
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(req).then((cached) => {
        if (cached) {
          return cached;
        }
        return fetch(req).then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            cache.put(req, res.clone());
          }
          return res;
        });
      })
    )
  );
});
