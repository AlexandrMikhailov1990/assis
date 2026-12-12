/*
 * Настройка уведомлений в окне уведомлений (колокольчик).
 *
 *   node scripts/test-push-banner.js
 *
 * Требование: если у человека уведомления не включены — в окне уведомлений
 * есть та же настройка, что в «Настройках»; если включены — настройку не
 * показываем вовсе. Проверяем в jsdom на настоящем js/push.js: логика
 * «показывать или нет» живёт там, а в браузере её не увидеть в ответах API.
 *
 * Без jsdom скрипт честно говорит «пропущено», а не падает.
 */
'use strict';

const fs = require('fs');
const path = require('path');

let JSDOM;
try {
  ({ JSDOM } = require('jsdom'));
} catch {
  console.log('jsdom не установлен — проверка баннера пропущена (npm i -D jsdom)');
  process.exit(0);
}

const TAIL = path.join(__dirname, '..');
const pushJs = fs.readFileSync(path.join(TAIL, 'js', 'push.js'), 'utf8');
const html = fs.readFileSync(path.join(TAIL, 'index.html'), 'utf8');

// только нужный кусок разметки: окно уведомлений целиком
const modal = (html.match(/<div class="modal" id="modal-alerts"[\s\S]*?\n<\/div>\n/) || [''])[0];

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra));
}

/**
 * Стенд: страница с баннером и заглушками браузера.
 * sub — подписка устройства (null = не подписано), permission — разрешение.
 */
function bench({ sub, permission }) {
  // как в браузере: после subscribe() getSubscription() уже отдаёт подписку
  const state = { sub };
  const dom = new JSDOM(`<!doctype html><html><body>${modal}</body></html>`, {
    url: 'https://example.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  Object.defineProperty(window.navigator, 'serviceWorker', {
    configurable: true,
    // fetch: подписка устройства, subscribe: выдаём новую (как браузер)
    value: {
      ready: Promise.resolve({
        pushManager: {
          getSubscription: async () => state.sub,
          subscribe: async () => { state.sub = { toJSON: () => ({ endpoint: 'https://push.example/new' }) }; return state.sub; },
        },
      }),
    },
  });
  window.PushManager = function PushManager() {};
  window.Notification = { permission, requestPermission: async () => permission };
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addEventListener() {} }));
  // jsdom без pretendToBeVisual на media query отвечает сам; на всякий случай
  if (!window.matchMedia) window.matchMedia = () => ({ matches: false, addEventListener() {} });
  window.TailApp = {
    relay: { owner: { id: 1, nick: 'anya' } },
    pushPermission: () => permission,
    toast: () => {},
    S: { settings: {}, store: { save() {} } },
    // ключ VAPID — настоящая base64url-строка: с мусором urlBase64ToUint8Array
    // падает, и проверка ловила бы не то
    API: {
      pushKey: async () => ({ enabled: true, key: Buffer.alloc(65, 7).toString('base64url') }),
      pushSubscribe: async () => ({}),
      pushUnsubscribe: async () => ({}),
    },
    openAccount() {},
  };
  window.eval(pushJs);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  return window;
}

(async () => {
  console.log('Настройка уведомлений в окне уведомлений\n');

  ok(/id="alerts-push"/.test(modal) && /id="alerts-push-turn"/.test(modal), 'баннер настройки есть в разметке окна');

  // 1. Пуши не включены (нет подписки, разрешение не выдано) — баннер виден
  let w = bench({ sub: null, permission: 'default' });
  await w.TailPush.render();
  const box = w.document.getElementById('alerts-push');
  ok(!box.classList.contains('hidden'), 'без включённых пушей настройка видна');
  ok(/Включить/.test(w.document.getElementById('alerts-push-turn').textContent), 'кнопка предлагает включить');

  // 2. Пуши включены (подписка + разрешение) — настройки нет
  w = bench({ sub: { toJSON: () => ({ endpoint: 'https://push.example/1' }) }, permission: 'granted' });
  await w.TailPush.render();
  const box2 = w.document.getElementById('alerts-push');
  ok(box2.classList.contains('hidden'), 'с включёнными пушами настройка скрыта');

  // 3. Разрешение не выдано, хотя подписка есть — человеку есть что доделать
  w = bench({ sub: { toJSON: () => ({ endpoint: 'https://push.example/2' }) }, permission: 'default' });
  await w.TailPush.render();
  ok(!w.document.getElementById('alerts-push').classList.contains('hidden'),
    'подписка без разрешения — настройка видна (включено не всё)');

  // 4. Запрещено в браузере — не показываем бесполезную кнопку
  w = bench({ sub: null, permission: 'denied' });
  await w.TailPush.render();
  ok(w.document.getElementById('alerts-push').classList.contains('hidden'),
    'при запрете в браузере настройки нет (её нельзя выполнить здесь)');

  // 5. Гость: уведомления привязаны к аккаунту, баннер тоже не нужен
  w = bench({ sub: null, permission: 'default' });
  w.TailApp.relay.owner = null;
  await w.TailPush.render();
  ok(w.document.getElementById('alerts-push').classList.contains('hidden'),
    'без входа настройка не показывается');

  // 6. Включение из баннера доходит до сервера
  w = bench({ sub: null, permission: 'granted' });
  let subscribed = 0;
  w.TailApp.API.pushSubscribe = async () => { subscribed += 1; return {}; };
  await w.TailPush.render();
  w.document.getElementById('alerts-push-turn').click();
  await new Promise((r) => setTimeout(r, 150));
  ok(subscribed === 1, 'кнопка в баннере подписывает устройство и сохраняет подписку', subscribed);
  ok(w.document.getElementById('alerts-push').classList.contains('hidden'),
    'после включения настройка сразу исчезает');

  console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nНАСТРОЙКА В КОЛОКЛЬЧИКЕ РАБОТАЕТ КАК ЗАДУМАНО');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
