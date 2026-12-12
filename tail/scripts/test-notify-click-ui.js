/*
 * Клик по уведомлению о новом сообщении — открывается именно этот чат.
 *
 *   node scripts/test-notify-click-ui.js
 *
 * Почему отдельный тест. Сервер и раньше присылал пуш с thread_id, а
 * service worker на клик фокусировал приложение — но не открывал переписку.
 * Человек видел «Новое сообщение от Ани», нажимал и попадал на главный
 * экран: приходилось самому искать диалог в списке.
 *
 * Проверяем оба пути, потому что они разные:
 *   1. приложение уже открыто — service worker присылает странице сообщение
 *      (tail-open-thread) и она открывает нужный диалог;
 *   2. приложение закрыто — service worker открывает ./?open=thread&id=N, и
 *      после загрузки (и входа) приложение открывает тот же чат.
 *
 * Сам service worker в jsdom не живёт, поэтому его логику проверяем по
 * тексту файла (какой адрес он открывает), а поведение приложения — в jsdom.
 * Без jsdom скрипт честно говорит «пропущено», а не падает.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let JSDOM;
let VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch {
  console.log('jsdom не установлен — проверка клика по уведомлению пропущена (npm i -D jsdom)');
  process.exit(0);
}

const PARENT = path.join(__dirname, '..');
const TAIL = fs.existsSync(path.join(PARENT, 'tail', 'src', 'server.js')) ? path.join(PARENT, 'tail') : PARENT;
const PORT = 4200 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `tail-notify-${process.pid}.db`);

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, url, body, cookie) {
  const res = await fetch(BASE + '/api/tail' + url, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* пусто */ }
  return { status: res.status, data };
}

async function register(nick, pet) {
  const res = await fetch(BASE + '/api/tail/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nick, password: 'пароль12345', consent: true, pet: { name: pet } }),
  });
  const cookie = (res.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
  const data = await res.json().catch(() => ({}));
  return { cookie, id: data.owner && data.owner.id, petId: data.pets && data.pets[0] && data.pets[0].id };
}

/** Общие заглушки jsdom: canvas, ResizeObserver, прокрутка. */
function stubCanvas(window) {
  window.HTMLCanvasElement.prototype.getContext = function stub() {
    return new Proxy({}, { get: (t, k) => {
      if (k === 'canvas') return { width: 300, height: 300 };
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k === 'measureText') return () => ({ width: 10 });
      if (k === 'getImageData') return () => ({ data: [] });
      if (k === 'isPointInPath') return () => false;
      return () => {};
    } });
  };
  class RO { observe() {} unobserve() {} disconnect() {} }
  window.ResizeObserver = RO;
  window.IntersectionObserver = RO;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.scrollTo = () => {};
  window.Element.prototype.scrollIntoView = function stubbed() {};
  window.confirm = () => true;
  window.prompt = () => 'Новое имя';
}

/** Загрузить приложение в jsdom с сессией указанного человека. */
async function boot(html, srcs, cookie, errors) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(String(e.message || e)));
  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'outside-only',
    virtualConsole: vc,
    pretendToBeVisual: true,
    beforeParse: stubCanvas,
  });
  const { window } = dom;
  window.fetch = (url, opts = {}) => fetch(new URL(url, BASE).href, {
    ...opts,
    headers: { ...(opts.headers || {}), Cookie: cookie },
  });
  for (const src of srcs) {
    window.eval(await (await fetch(`${BASE}/${src}`)).text());
  }
  return window;
}

const SRCS = ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js',
  'js/people.js', 'js/push.js', 'js/chat.js', 'app.js'];

(async () => {
  const server = spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
    cwd: TAIL,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      TAIL_DB_PATH: DB,
      TAIL_SECURE_COOKIE: '0',
      TRUST_PROXY_HOPS: '0',
      TAIL_OSM_ENDPOINTS: 'off',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  const stop = () => { try { server.kill('SIGKILL'); } catch {} };
  process.on('exit', () => { stop(); try { fs.rmSync(DB, { force: true }); } catch {} });

  try {
    let up = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch { /* стартует */ }
      await wait(100);
    }
    if (!up) throw new Error('сервер не поднялся: ' + log.slice(-400));

    console.log('Клик по уведомлению открывает чат (jsdom)\n');

    const anya = await register('anya', 'Бублик');
    const boris = await register('boris', 'Тофу');
    await api('POST', '/friends', { nick: 'boris' }, anya.cookie);
    await api('POST', '/friends', { nick: 'anya' }, boris.cookie);
    // личная переписка: Борис пишет Ане (pet_id — собака адресата)
    const sent = await api('POST', '/threads', { pet_id: boris.petId, peer_pet_id: anya.petId }, boris.cookie);
    const newThreadId = sent.data && sent.data.thread && sent.data.thread.id;
    const msg = await api('POST', `/threads/${newThreadId}/messages`, { text: 'Привет! Гуляем?' }, boris.cookie);
    ok(sent.status === 201 && msg.status === 201, 'Борис написал Ане', sent.status + '/' + msg.status);
    const inbox = await api('GET', '/inbox', undefined, anya.cookie);
    const threadId = inbox.data.items[0].thread_id;
    ok(!!threadId, 'у Ани есть непрочитанное в личной переписке', inbox.data.items.map((i) => i.thread_id));
    const full = await api('GET', '/threads', undefined, anya.cookie);
    const peerName = full.data.threads[0].peer.name;
    ok(!!peerName, 'переписка есть в списке Ани', peerName);

    const html = await (await fetch(BASE + '/index.html')).text();
    const swJs = await (await fetch(BASE + '/sw.js')).text();

    /*
     * 0. Service worker: адрес клика ведёт в конкретный чат.
     *
     * Это статическая проверка текста, потому что notificationclick в jsdom
     * не срабатывает. Важно именно то, какой URL открывается, когда окна
     * приложения нет: раньше там был общий «#nearby».
     */
    ok(/\?open=thread&id=/.test(swJs), 'service worker открывает личный чат адресом ?open=thread&id=');
    ok(/\?open=group&id=/.test(swJs), 'service worker открывает группу адресом ?open=group&id=');
    ok(/\?open=alerts/.test(swJs), 'service worker ведёт рассылку в уведомления кабинета');
    ok(!/scope \+ '#nearby'/.test(swJs), 'уведомление о сообщении больше не ведёт на общий экран');

    /*
     * 1. Приложение уже открыто: service worker присылает странице сообщение.
     *    Раньше обработчик требовал relay.owner прямо в момент сообщения и
     *    молча выходил, если владелец ещё не подгрузился (или переписка
     *    открывалась поверх формы входа).
     */
    const errors = [];
    const W = await boot(html, SRCS, anya.cookie, errors);
    await wait(900);
    const q = (s) => W.document.querySelector(s);
    const A = W.TailApp;
    ok(!!(A.relay && A.relay.owner), 'Аня вошла в аккаунт в интерфейсе', A.relay && A.relay.owner && A.relay.owner.nick);
    ok(typeof A.openThreadFromNotice === 'function', 'приложение умеет открывать чат по уведомлению');

    A.openThreadFromNotice(threadId, 0);
    await wait(900);
    ok(q('#modal-chat').classList.contains('on'), 'клик по уведомлению открыл окно чата');
    ok(/Тофу/.test(q('#chat-name').textContent), 'в шапке именно тот собеседник', q('#chat-name').textContent);
    await wait(700);
    ok(/Гуляем/.test(q('#chat-log').textContent), 'в ленте сообщение из уведомления', q('#chat-log').textContent.slice(0, 120));
    q('#modal-chat [data-close]').click();
    await wait(200);

    /*
     * 2. Приложение было закрыто: service worker открыл ?open=thread&id=N.
     *    Страница должна сама дойти до этого чата и убрать параметр из адреса
     *    (обновление страницы не должно снова распахивать чат).
     */
    const vc2 = new VirtualConsole();
    const errors2 = [];
    vc2.on('jsdomError', (e) => errors2.push(String(e.message || e)));
    const dom2 = new JSDOM(html, {
      url: BASE + '/?open=thread&id=' + threadId,
      runScripts: 'outside-only',
      virtualConsole: vc2,
      pretendToBeVisual: true,
      beforeParse: stubCanvas,
    });
    const W2 = dom2.window;
    W2.fetch = (url, opts = {}) => fetch(new URL(url, BASE).href, {
      ...opts,
      headers: { ...(opts.headers || {}), Cookie: anya.cookie },
    });
    for (const src of SRCS) W2.eval(await (await fetch(`${BASE}/${src}`)).text());
    await wait(2600);
    const q2 = (s) => W2.document.querySelector(s);
    ok(q2('#modal-chat').classList.contains('on'), 'открытие по ссылке из уведомления открыло чат');
    ok(/Тофу/.test(q2('#chat-name').textContent), 'в шапке тот же собеседник', q2('#chat-name').textContent);
    ok(!/[?&]open=/.test(W2.location.search), 'параметр open убран из адреса', W2.location.search);

    /*
     * 3. Уведомление пришло без входа: приложение не открывает чат поверх
     *    формы входа, но и не молчит — говорит, что нужно войти.
     */
    const W3 = await boot(html, SRCS, '', []);
    await wait(700);
    const A3 = W3.TailApp;
    A3.openThreadFromNotice(threadId, 0);
    // текст ищем в самой плашке: подменять A3.toast бессмысленно — внутри
    // модуля вызывается его собственная функция, а не экспорт
    let told = '';
    for (let i = 0; i < 50 && !/Войдите/.test(told); i += 1) {
      await wait(120);
      told = W3.document.body.textContent || '';
    }
    ok(!W3.document.querySelector('#modal-chat').classList.contains('on'), 'без входа чат не открывается поверх формы входа');
    ok(/Войдите в аккаунт/.test(told), 'человеку сказано, что нужно войти', told.slice(0, 120));

    ok(errors.length === 0, 'ошибок JS при клике по уведомлению нет', errors.join(' | ').slice(0, 300));
    ok(errors2.length === 0, 'ошибок JS при открытии по ссылке нет', errors2.join(' | ').slice(0, 300));
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    stop();
    try { fs.rmSync(DB, { force: true }); } catch {}
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nКЛИК ПО УВЕДОМЛЕНИЮ ОТКРЫВАЕТ ЧАТ');
    if (failures) console.log(log.slice(-1200));
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
