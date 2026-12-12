/*
 * Интерфейс профиля и восстановления доступа (шаг 5) в настоящем DOM.
 *
 *   node scripts/test-profile-ui.js
 *
 * Зачем отдельно от test-api: самые обидные поломки — не в ответах сервера,
 * а на экране. Здесь проверяется то, что видит человек:
 *
 *   - в профиле есть имя, почта и выбор «в чате писать от имени»;
 *   - поле пароля появляется только когда почту действительно меняют —
 *     иначе человек вводит пароль впустую;
 *   - «прислать ссылку на почту» не показывается, если сервер не умеет
 *     отправлять письма (иначе кнопка ведёт в «не удалось»);
 *   - мёртвая ссылка сброса говорит об этом сразу, а не после ввода пароля;
 *   - в окне состава группы два разных права: «для всех» и «своё название».
 *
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
  console.log('jsdom не установлен — проверка интерфейса профиля пропущена (npm i -D jsdom)');
  process.exit(0);
}

const PARENT = path.join(__dirname, '..');
const TAIL = fs.existsSync(path.join(PARENT, 'tail', 'src', 'server.js')) ? path.join(PARENT, 'tail') : PARENT;
const PORT = 4200 + Math.floor(Math.random() * 60);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `tail-profile-${process.pid}.db`);

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const FILES = ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js', 'js/people.js', 'js/push.js', 'js/chat.js', 'app.js'];

/** Заглушки, без которых app.js не живёт в jsdom (canvas, наблюдатели, видимость). */
function stub(window) {
  window.HTMLCanvasElement.prototype.getContext = function stubCtx() {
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
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = () => {};
  window.Element.prototype.scrollIntoView = function stubbed() {};
  window.confirm = () => true;
}

(async () => {
  const server = spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
    cwd: TAIL,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      TAIL_DB_PATH: DB,
      TAIL_SECURE_COOKIE: '0',
      TRUST_PROXY_HOPS: '0',
      TAIL_OSM_ENDPOINTS: 'off',
      // почта намеренно НЕ настроена: проверяем честное «кнопки нет»
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  const stop = () => { try { server.kill('SIGKILL'); } catch {} };
  process.on('exit', () => { stop(); try { fs.rmSync(DB, { force: true }); } catch {} });

  for (let i = 0; i < 120; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) break; } catch { /* стартует */ }
    await wait(100);
    if (i === 119) { console.error('Сервер не поднялся:\n' + log); process.exit(1); }
  }

  try {
    console.log('Профиль и восстановление доступа (jsdom)\n');
    ok(/Почта для восстановления пароля выключена/.test(log), 'в логе видно, что почта не настроена (для хостинга)', log.split('\n').filter((l) => /Почт/.test(l)));

    // аккаунт создаём через API, вход — тоже
    const reg = await fetch(BASE + '/api/tail/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nick: 'uiuser', password: 'korgi2026', consent: true, pet: { name: 'Бублик' } }),
    });
    const cookie = (reg.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
    ok(reg.status === 201, 'аккаунт для проверки создан', reg.status);

    const html = await (await fetch(BASE + '/index.html')).text();
    const errors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', (e) => errors.push(String(e.message || e)));
    const dom = new JSDOM(html, {
      url: BASE + '/', runScripts: 'outside-only', virtualConsole: vc, pretendToBeVisual: true,
      beforeParse: stub,
    });
    const { window } = dom;
    window.fetch = (url, opts = {}) => fetch(new URL(url, BASE).href, {
      ...opts, headers: { ...(opts.headers || {}), Cookie: cookie },
    });
    for (const src of FILES) window.eval(await (await fetch(`${BASE}/${src}`)).text());
    await wait(900);
    const $ = (s) => window.document.querySelector(s);
    const $$ = (s) => [...window.document.querySelectorAll(s)];
    const T = window.TailApp;

    ok(!!(T && T.relay && T.relay.owner), 'вошли в аккаунт в интерфейсе', T && T.relay && T.relay.owner);
    ok(T.relay.mail && T.relay.mail.enabled === false, 'интерфейс знает, что почта выключена', T.relay.mail);

    console.log('\nПрофиль\n');
    T.openAccount();
    await wait(300);
    ok($('#modal-account').classList.contains('on'), 'окно аккаунта открылось');
    ok(!!$('#acc-name'), 'в профиле есть поле имени');
    ok(!!$('#acc-email') && $('#acc-email').getAttribute('type') === 'email', 'в профиле есть поле почты');
    ok($('#acc-email-pass-wrap').classList.contains('hidden'), 'поле пароля скрыто, пока почту не меняют');
    ok(!!$('#acc-chat-alias'), 'есть выбор «в чате писать от имени»');
    const aliasValues = $$('#acc-chat-alias option').map((o) => o.value);
    ok(aliasValues.join(',') === 'pet,nick,name', 'три варианта подписи: кличка, ник, имя', aliasValues);
    ok($('#acc-chat-alias').value === 'pet', 'по умолчанию — кличка питомца', $('#acc-chat-alias').value);

    // имя сохраняется без пароля
    $('#acc-name').value = 'Аня';
    $('#btn-save-profile').click();
    await wait(700);
    const me = await (await fetch(BASE + '/api/tail/me', { headers: { Cookie: cookie } })).json();
    ok(me.owner.name === 'Аня', 'имя сохранилось на сервере', me.owner);

    // почта без пароля: подсказка, а не тихая ошибка
    $('#acc-email').value = 'anya@example.test';
    $('#acc-email').dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait(150);
    ok(!$('#acc-email-pass-wrap').classList.contains('hidden'), 'при смене почты появляется поле пароля');
    $('#btn-save-profile').click();
    await wait(400);
    const stillEmpty = await (await fetch(BASE + '/api/tail/me', { headers: { Cookie: cookie } })).json();
    ok(!stillEmpty.owner.email, 'без пароля почта не сохранилась', stillEmpty.owner.email);

    $('#acc-email-pass').value = 'korgi2026';
    $('#btn-save-profile').click();
    await wait(900);
    const withMail = await (await fetch(BASE + '/api/tail/me', { headers: { Cookie: cookie } })).json();
    ok(withMail.owner.email === 'anya@example.test', 'с паролем почта сохранилась', withMail.owner.email);
    ok($('#acc-email-pass-wrap').classList.contains('hidden'), 'после сохранения поле пароля снова скрыто');

    // подпись: выбор отправляется на сервер
    $('#acc-chat-alias').value = 'nick';
    $('#acc-chat-alias').dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(700);
    const pets = await (await fetch(BASE + '/api/tail/me', { headers: { Cookie: cookie } })).json();
    ok(pets.pets[0].chat_alias === 'nick', 'выбор «от ника» сохранён на сервере', pets.pets[0].chat_alias);

    console.log('\nВосстановление доступа\n');
    T.closeAllModals();
    T.openAccount();
    await wait(300);
    // при выключенной почте кнопки нет — иначе она ведёт в «не удалось»
    $('#acc-tabs [data-atab="login"]').click();
    await wait(200);
    ok($('#btn-open-forgot').classList.contains('hidden'), 'без почты кнопки «прислать ссылку» нет');
    ok(!$('#btn-open-recover').classList.contains('hidden'), 'восстановление по коду остаётся доступным');

    // мёртвая ссылка сброса: экран сразу говорит, что она не работает
    window.eval('void 0');
    T.openResetScreen ? T.openResetScreen('dead-token') : null;
    await wait(900);
    const resetOpen = $('#modal-reset').classList.contains('on');
    ok(resetOpen, 'окно сброса по ссылке открывается');
    ok(/недействительна|уже использована/i.test($('#reset-who').textContent), 'мёртвая ссылка объяснена сразу', $('#reset-who').textContent);
    ok($('#reset-form').classList.contains('hidden'), 'поле пароля при мёртвой ссылке не показывается');
    ok($('#btn-reset-submit').classList.contains('hidden'), 'и кнопки «сохранить» тоже нет');
    T.closeAllModals();

    console.log('\nПереименование группы\n');
    // группу создаём напрямую через API: интерфейс групп проверен в test-groups-ui
    const egor = await fetch(BASE + '/api/tail/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nick: 'egor', password: 'korgi2026', consent: true, pet: { name: 'Лео' } }),
    });
    const egorCookie = (egor.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
    await fetch(BASE + '/api/tail/friends', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ nick: 'egor' }) });
    await fetch(BASE + '/api/tail/friends/1/accept', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: egorCookie }, body: '{}' });
    const meId = (await (await fetch(BASE + '/api/tail/me', { headers: { Cookie: cookie } })).json()).owner.id;
    const egorId = (await (await fetch(BASE + '/api/tail/me', { headers: { Cookie: egorCookie } })).json()).owner.id;
    const group = await (await fetch(BASE + '/api/tail/groups', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: 'Площадка', members: [egorId] }),
    })).json();
    ok(group.group && group.group.id, 'группа создана для проверки', group.group && group.group.id);
    void meId;

    T.fetchThreads();
    await wait(700);
    T.openGroupThread(group.group.id);
    await wait(700);
    $('#btn-chat-members').click();
    await wait(700);
    ok($('#modal-group').classList.contains('on'), 'окно состава открылось');
    ok($('#group-rename-input').value === 'Площадка', 'в форме переименования — текущее название', $('#group-rename-input').value);
    ok(/Название увидят все/.test($('#group-rename-note').textContent), 'создателю объяснено, что название видят все', $('#group-rename-note').textContent);
    $('#group-rename-input').value = 'Площадка у пруда';
    $('#group-rename-save').click();
    await wait(900);
    const renamed = await (await fetch(BASE + '/api/tail/groups', { headers: { Cookie: egorCookie } })).json();
    ok(renamed.groups[0].title === 'Площадка у пруда', 'название изменилось и у другого участника', renamed.groups[0].title);

    ok(errors.length === 0, 'ошибок JS при работе с профилем и группами нет', errors.slice(0, 3));
  } catch (e) {
    failures += 1;
    console.error('Ошибка выполнения:', e.message);
    console.log(log.slice(-1200));
  } finally {
    stop();
    try { fs.rmSync(DB, { force: true }); } catch {}
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nПРОФИЛЬ И ВОССТАНОВЛЕНИЕ ДОСТУПА В ПОРЯДКЕ');
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
