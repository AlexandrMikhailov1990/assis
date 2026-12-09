/* Ночной дозор — офлайн-кэш. Меняйте версию при обновлении файлов. */
const CACHE = 'duskbound-v1.0.0';
const ROOT = new URL('./', self.location).href;
const ASSETS = [
  ROOT,
  new URL('index.html', ROOT).href,
  new URL('styles.css', ROOT).href,
  new URL('game.js', ROOT).href,
  new URL('manifest.webmanifest', ROOT).href,
  new URL('assets/menu-bg.jpg', ROOT).href,
  new URL('assets/icon-192.png', ROOT).href,
  new URL('assets/icon-512.png', ROOT).href,
  new URL('assets/apple-touch-icon.png', ROOT).href
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('duskbound-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(new URL(ROOT).pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(new URL('index.html', ROOT).href, copy));
          return response;
        })
        .catch(() => caches.match(new URL('index.html', ROOT).href))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
