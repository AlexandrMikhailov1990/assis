/* Офлайн-кэш приложения «Хвост Рядом».
   Важно: HTML и JS/CSS всегда берём из сети (иначе после обновления у пользователя
   остаётся старая версия). Из кэша отдаём только шрифты и иконки — их можно кэшировать. */
const CACHE = 'tail-nearby-v26';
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

/* ---------- уведомления о новых сообщениях ---------- */

// клик по уведомлению: фокусируем открытое приложение или открываем его
self.addEventListener('notificationclick', event => {
  const data = (event.notification && event.notification.data) || {};
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const url = new URL(data.url || './', self.location.href).href;
    for (const c of all) {
      if (c.url.startsWith(new URL('./', self.location.href).href)) {
        await c.focus();
        try { c.postMessage({ type: 'tail-open-thread', thread_id: data.thread_id }); } catch {}
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});

/*
 * Фоновая проверка непрочитанных. Браузер вызывает это редко и без гарантий
 * (Periodic Background Sync есть не везде), поэтому это дополнение к опросу
 * со страницы, а не замена. Персональных данных не сохраняем: только id
 * последнего сообщения, чтобы не показывать одно и то же дважды.
 */
const SEEN_KEY = 'tail-sw-seen-v1';

async function checkInbox() {
  let res;
  try {
    res = await fetch('/api/inbox', { credentials: 'same-origin', cache: 'no-store' });
  } catch (e) { return; }
  if (!res.ok) return; // не вошли или нет сети — молча выходим
  let data;
  try { data = await res.json(); } catch (e) { return; }
  const cache = await caches.open(CACHE);
  const seenRes = await cache.match(SEEN_KEY);
  let seen = {};
  try { seen = seenRes ? await seenRes.json() : {}; } catch (e) { seen = {}; }
  let changed = false;
  for (const item of data.items || []) {
    if (!item.last) continue;
    if ((seen[item.thread_id] || 0) >= item.last.id) continue;
    seen[item.thread_id] = item.last.id;
    changed = true;
    const title = (item.peer && item.peer.avatar ? item.peer.avatar + ' ' : '') + ((item.peer && item.peer.name) || 'Сосед');
    const body = item.unread > 1 ? item.last.text + ' (+' + (item.unread - 1) + ')' : item.last.text;
    await self.registration.showNotification(title, {
      body,
      tag: 'tail-msg-' + item.thread_id,
      data: { type: 'tail-message', thread_id: item.thread_id, url: self.registration.scope + '#nearby' },
      icon: 'assets/icon-192.png',
      badge: 'assets/icon-192.png',
      renotify: true,
    });
  }
  if (changed) {
    await cache.put(SEEN_KEY, new Response(JSON.stringify(seen), { headers: { 'Content-Type': 'application/json' } }));
  }
}

self.addEventListener('periodicsync', event => {
  if (event.tag === 'tail-inbox') event.waitUntil(checkInbox());
});
self.addEventListener('sync', event => {
  if (event.tag === 'tail-inbox') event.waitUntil(checkInbox());
});
self.addEventListener('push', event => {
  // серверного пуша у нас нет; если он появится — показываем аккуратно
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (e) {}
  event.waitUntil(self.registration.showNotification(payload.title || 'Хвост Рядом', {
    body: payload.body || 'Новое сообщение', tag: payload.tag || 'tail-msg', data: payload.data || {},
    icon: 'assets/icon-192.png',
  }));
});

// страница может спросить версию SW
self.addEventListener('message', e => {
  if (e.data === 'version' && e.source) e.source.postMessage({ type: 'sw-version', version: VERSION });
});
