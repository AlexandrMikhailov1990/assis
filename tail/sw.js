/* Офлайн-кэш приложения «Хвост Рядом».
   Важно: HTML и JS/CSS всегда берём из сети (иначе после обновления у пользователя
   остаётся старая версия). Из кэша отдаём только шрифты и иконки — их можно кэшировать. */
const CACHE = 'tail-nearby-v20';
const VERSION = CACHE.replace('tail-nearby-', '');
const ASSETS = [
  './', './index.html', './styles.css', './data.js', './map.js', './api.js', './app.js',
  './manifest.webmanifest', './assets/icon.svg', './assets/icon-192.png', './assets/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
    // если у пользователя открыта старая (сломанная) версия — перезагрузить её автоматически
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach(c => { try { c.navigate(c.url); } catch {} });
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const isFont = /(^|\.)(googleapis|gstatic)\.com$/.test(url.hostname);
  if (isFont) {
    event.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
      return res;
    }).catch(() => hit)));
    return;
  }
  if (url.origin !== location.origin) return;
  // API (аккаунт, присутствие, переписка) — никогда не кэшируем и не перехватываем:
  // ответы персональные, а Set-Cookie через синтетический ответ теряется.
  if (url.pathname.startsWith('/api/')) return;
  const isCode = /\.(js|css|html|webmanifest)$/.test(url.pathname) || url.pathname.endsWith('/') || req.mode === 'navigate';
  if (isCode) {
    // сеть → кэш только как офлайн-фолбэк (не обновляем, чтобы не залипнуть на старой версии)
    event.respondWith(fetch(req, { cache: 'no-cache' }).catch(() => caches.match(req).then(hit => hit || caches.match('./index.html'))));
    return;
  }
  event.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
    const copy = res.clone();
    caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
    return res;
  })));
});

// страница может спросить версию SW
self.addEventListener('message', e => {
  if (e.data === 'version' && e.source) e.source.postMessage({ type: 'sw-version', version: VERSION });
});
