/*
 * Начать переписку с соседом: кнопка «Написать» должна открывать чат.
 *
 *   node scripts/test-start-chat-ui.js
 *
 * Пойманная ошибка (жалоба с телефона): «Can't find variable: accPetId».
 * Переменная accPetId живёт внутри app.js — в закрытой области модуля, —
 * а js/chat.js, куда переехала функция startChatWith, её не видит. Прямая
 * ссылка на чужую переменную в строгом режиме — это ReferenceError в момент
 * клика: чат не открывался вообще. У незалогиненного человека код выходил
 * раньше (проверка relay().owner), поэтому тесты и соседние сценарии это
 * не ловили.
 *
 * Что проверяем на живом сервере в jsdom:
 *   - вошедший человек нажимает «Написать» соседу — окно чата открывается,
 *     в шапке питомец соседа, ошибка «Can't find variable» не появляется;
 *   - переписка действительно создана на сервере (не только нарисована);
 *   - приложение отдаёт currentAccPetId через window.TailApp — публичный
 *     интерфейс, которым пользуется модуль чата.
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
  console.log('jsdom не установлен — проверка «Написать» пропущена (npm i -D jsdom)');
  process.exit(0);
}

const PARENT = path.join(__dirname, '..');
const TAIL = fs.existsSync(path.join(PARENT, 'tail', 'src', 'server.js')) ? path.join(PARENT, 'tail') : PARENT;
const PORT = 4350 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `tail-startchat-${process.pid}.db`);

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
  return { cookie, petId: data.pets && data.pets[0] && data.pets[0].id };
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

const SRCS = ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js',
  'js/people.js', 'js/push.js', 'js/chat.js', 'app.js'];

(async () => {
  const server = spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
    cwd: TAIL,
    env: Object.assign({}, process.env, {
      PORT: String(PORT), TAIL_DB_PATH: DB,
      TAIL_SECURE_COOKIE: '0', TRUST_PROXY_HOPS: '0', TAIL_OSM_ENDPOINTS: 'off',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  const stop = () => { try { server.kill('SIGKILL'); } catch { /* уже умер */ } };
  process.on('exit', () => { stop(); try { fs.rmSync(DB, { force: true }); } catch { /* нет файла */ } });

  try {
    let up = false;
    for (let i = 0; i < 100; i += 1) {
      try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch { /* стартует */ }
      await wait(100);
    }
    if (!up) throw new Error('сервер не поднялся: ' + log.slice(-400));

    console.log('Кнопка «Написать» открывает чат (jsdom)\n');

    const masha = await register('masha', 'Бублик');
    const gleb = await register('gleb', 'Тофу');
    ok(!!(masha.cookie && gleb.cookie && gleb.petId), 'два человека зарегистрированы', { masha: masha.petId, gleb: gleb.petId });

    const html = await (await fetch(BASE + '/index.html')).text();

    const errors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', (e) => errors.push(String(e.message || e)));
    const dom = new JSDOM(html, {
      url: BASE + '/',
      runScripts: 'outside-only',
      virtualConsole: vc,
      pretendToBeVisual: true,
      beforeParse: stubCanvas,
    });
    const { window: W } = dom;
    W.fetch = (url, opts = {}) => fetch(new URL(url, BASE).href, {
      ...opts,
      headers: Object.assign({}, opts.headers || {}, { Cookie: masha.cookie }),
    });
    for (const src of SRCS) W.eval(await (await fetch(`${BASE}/${src}`)).text());
    await wait(900);

    const q = (s) => W.document.querySelector(s);
    const A = W.TailApp;
    ok(!!(A.relay && A.relay.owner), 'Маша вошла в аккаунт в интерфейсе', A.relay && A.relay.owner && A.relay.owner.nick);
    ok(typeof A.currentAccPetId === 'function', 'приложение отдаёт currentAccPetId через TailApp');

    /*
     * Само «Написать». Раньше здесь падал ReferenceError (accPetId не виден
     * из chat.js) — окно не открывалось, на экране была жёлтая плашка
     * «Can't find variable: accPetId».
     */
    A.startChatWith(gleb.petId);
    await wait(1200);

    ok(q('#modal-chat').classList.contains('on'), 'окно чата открылось', q('#modal-chat').className);
    ok(/Тофу/.test(q('#chat-name').textContent), 'в шапке питомец соседа', q('#chat-name').textContent);
    const accErr = errors.filter((e) => /accPetId|Can't find variable/.test(e));
    ok(accErr.length === 0, 'ошибки «Can\'t find variable» нет', accErr.join(' | '));

    // Переписка создана на сервере, а не только нарисована в окне
    const threads = await api('GET', '/threads', undefined, masha.cookie);
    const t = (threads.data.threads || [])[0];
    ok(threads.status === 200 && !!t && t.peer && /Тофу/.test(t.peer.name), 'переписка создана на сервере', threads.data.threads);

    // Модалка закрывается крестиком — чат не зависает открытым
    q('#modal-chat [data-close]').click();
    await wait(200);
    ok(!q('#modal-chat').classList.contains('on'), 'окно чата закрывается крестиком');

    ok(errors.length === 0, 'ошибок JS при клике нет', errors.join(' | ').slice(0, 300));
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    stop();
    try { fs.rmSync(DB, { force: true }); } catch { /* нет файла */ }
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nКНОПКА «НАПИСАТЬ» ОТКРЫВАЕТ ЧАТ');
    if (failures) console.log(log.slice(-1200));
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
