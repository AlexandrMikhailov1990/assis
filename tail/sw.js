/* Офлайн-кэш приложения «Хвост Рядом».
   Важно: HTML и JS/CSS всегда берём из сети (иначе после обновления у пользователя
   остаётся старая версия). Из кэша отдаём только шрифты и иконки — их можно кэшировать. */
const CACHE = 'tail-nearby-v62';
const VERSION = CACHE.replace('tail-nearby-', '');
const ASSETS = [
  './', './index.html', './styles.css', './data.js', './data-ru.js', './data-regions.js', './osm-shared.js', './map.js', './api.js', './app.js',
  './js/people.js', './js/push.js',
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
    /*
     * Клиентов отсюда больше НЕ перезагружаем. Раньше здесь стояла
     * принудительная навигация окон «за старую сломанную версию» — и на медленной сети
     * установка как раз догоняла человека, когда он заполнял форму входа или
     * регистрации: страница перезагрывалась, запрос обрывался, ответ терялся
     * (аккаунт создавался, а код восстановления человек уже не видел).
     * Обновлением версии теперь занимается сама страница — в app.js, на
     * controllerchange: там видно, чем занят человек, и форма не срывается.
     */
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Внешних ресурсов у приложения больше нет (шрифт свой, в assets/fonts):
  // всё, что не с нашего origin, не перехватываем.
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
  if (event.action && event.action !== 'open') return;
  event.waitUntil((async () => {
    const scope = new URL('./', self.location.href).href;
    /*
     * Куда ведёт клик. Если приложение уже открыто и мы можем передать ему
     * сообщение — адрес не нужен. Если открываем заново — адрес должен сразу
     * вести в нужное место, потому что после открытия сообщение передать уже
     * некому: страница только загружается.
     *
     * Поэтому у личной переписки адрес — ./?open=thread&id=N (приложение
     * откроет именно этот чат), у группы — ./?open=group&id=N, у рассылки —
     * ./?open=alerts. Раньше у личной переписки был общий «#nearby»: клик по
     * уведомлению о сообщении открывал приложение, но не чат.
     */
    let url;
    if (data.open === 'alerts' || data.type === 'tail-broadcast') {
      url = scope + '?open=alerts';
    } else if (data.group_id) {
      url = scope + '?open=group&id=' + encodeURIComponent(data.group_id);
    } else if (data.thread_id) {
      url = scope + '?open=thread&id=' + encodeURIComponent(data.thread_id);
    } else {
      url = new URL(data.url || './', self.location.href).href;
    }
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (!c.url.startsWith(scope)) continue;
      await c.focus();
      // тот же адрес несёт всю информацию: и личный чат, и группа, и рассылка
      try { c.postMessage({ type: 'tail-open-thread', thread_id: data.thread_id || null, group_id: data.group_id || null }); } catch {}
      // клик по рассылке: не только фокусируем приложение, но и открываем уведомления
      if (data.open === 'alerts' || data.type === 'tail-broadcast') {
        try { c.postMessage({ type: 'tail-open-alerts' }); } catch {}
      }
      return;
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
      data: { type: 'tail-message', thread_id: item.thread_id, url: self.registration.scope + '?open=thread&id=' + encodeURIComponent(item.thread_id) },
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
/*
 * Настоящий Web Push от сервера («Хвост Рядом» → push-сервис браузера).
 * Приходит, даже когда приложение закрыто или свёрнуто, — в том числе в
 * установленном на главный экран PWA. Текст уже расшифрован браузером:
 * сервер отправляет его по протоколу Web Push (шифрование end-to-end),
 * push-сервис видит только адрес доставки.
 */
self.addEventListener('push', event => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (e) {}
  const isMessage = (payload.type || 'tail-message') === 'tail-message';
  // рассылка ведёт в уведомления кабинета — там её текст ждёт, пока не прочитают
  const isAlert = payload.alerts === true || payload.type === 'tail-broadcast';
  // адрес по умолчанию ведёт в нужное место: личный чат, группа, рассылка
  const openUrl = payload.url || (isAlert ? './?open=alerts'
    : (payload.group_id ? './?open=group&id=' + encodeURIComponent(payload.group_id)
      : (payload.thread_id ? './?open=thread&id=' + encodeURIComponent(payload.thread_id) : './#nearby')));
  const title = payload.title || 'Хвост Рядом';
  const options = {
    body: payload.body || 'Новое сообщение',
    // одна переписка = одно уведомление, иначе экран телефона «залипает»
    tag: payload.tag || 'tail-msg',
    renotify: true,
    icon: 'assets/icon-192.png',
    badge: 'assets/icon-192.png',
    timestamp: Date.now(),
    data: {
      url: openUrl,
      thread_id: payload.thread_id || null,
      group_id: payload.group_id || null,
      // «open=alerts» — приложение откроет список уведомлений из личного кабинета
      open: isAlert ? 'alerts' : null,
    },
    // на Android — кнопка «Открыть», она же ведёт в переписку
    actions: isMessage ? [{ action: 'open', title: 'Открыть' }] : [],
    // вибро — только для сообщений, не для служебных
    vibrate: isMessage ? [80, 40, 80] : undefined,
  };
  event.waitUntil((async () => {
    // если человек смотрит этот диалог прямо сейчас — не отвлекаем
    try {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const visible = wins.some(w => w.focused && w.visibilityState === 'visible');
      if (visible && payload.thread_id) {
        const open = wins.find(w => w.focused);
        if (open) {
          try { open.postMessage({ type: 'tail-push', thread_id: payload.thread_id }); } catch (e) {}
        }
      }
    } catch (e) {}
    await self.registration.showNotification(title, options);
  })());
});

/*
 * Браузер может сам обновить подписку (например, после чистки данных или
 * переустановки). Тогда мы переподписываемся на тот же ключ и отдаём новую
 * подписку открытой странице — она сохранит её на сервере.
 */
self.addEventListener('pushsubscriptionchange', event => {
  event.waitUntil((async () => {
    try {
      const old = event.oldSubscription || null;
      const fresh = await self.registration.pushManager.subscribe(old && old.options ? old.options : { userVisibleOnly: true });
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      wins.forEach(w => { try { w.postMessage({ type: 'tail-push-resubscribe', subscription: fresh.toJSON() }); } catch (e) {} });
    } catch (e) {}
  })());
});

// страница может спросить версию SW
self.addEventListener('message', e => {
  if (e.data === 'version' && e.source) e.source.postMessage({ type: 'sw-version', version: VERSION });
});
