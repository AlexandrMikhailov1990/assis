/*
 * Интерфейс профиля и восстановления доступа (шаг 5) в настоящем DOM.
 *
 *   node scripts/test-profile-ui.js
 *
 * Зачем отдельно от test-api: самые обидные поломки — не в ответах сервера,
 * а на экране. Здесь проверяется то, что видит человек:
 *
 *   - в профиле есть имя; почта появляется только если сервер умеет
 *     отправлять письма (без SMTP адрес никуда не ведёт);
 *   - поле пароля появляется только когда почту действительно меняют —
 *     иначе человек вводит пароль впустую;
 *   - «прислать ссылку на почту» не показывается, если сервер не умеет
 *     отправлять письма (иначе кнопка ведёт в «не удалось»);
 *   - оба случая — и «почта выключена», и «почта настроена» — проверяются
 *     по-настоящему: два запуска сервера, два окна;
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
    // основной сценарий — почта НЕ настроена: поля адреса быть не должно
    ok($('#acc-email-field').classList.contains('hidden'), 'без настроенной почты поля почты нет (адрес никуда не ведёт)');
    ok($('#acc-email-pass-wrap').classList.contains('hidden'), 'и поля пароля для смены почты тоже нет');
    ok(!!$('#acc-chat-alias'), 'есть выбор «в чате писать от имени»');
    const aliasValues = $$('#acc-chat-alias option').map((o) => o.value);
    ok(aliasValues.join(',') === 'pet,nick,name', 'три варианта подписи: кличка, ник, имя', aliasValues);
    ok($('#acc-chat-alias').value === 'pet', 'по умолчанию — кличка питомца', $('#acc-chat-alias').value);

    // имя сохраняется без пароля
    $('#acc-name').value = 'Аня';
    $('#btn-save-acc-profile').click();
    await wait(700);
    const me = await (await fetch(BASE + '/api/tail/me', { headers: { Cookie: cookie } })).json();
    ok(me.owner.name === 'Аня', 'имя сохранилось на сервере', me.owner);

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

    /* ------------------------------------------------------------------ */
    /* Второй запуск: почта настроена — поле и кнопка должны появиться      */
    /* ------------------------------------------------------------------ */
    console.log('\nПочта настроена\n');
    stop();
    await wait(300);
    const DB2 = DB.replace(/\.db$/, '-mail.db');
    const PORT2 = PORT + 100;
    const BASE2 = `http://127.0.0.1:${PORT2}`;
    const server2 = spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
      cwd: TAIL,
      env: Object.assign({}, process.env, {
        PORT: String(PORT2),
        TAIL_DB_PATH: DB2,
        TAIL_SECURE_COOKIE: '0',
        TRUST_PROXY_HOPS: '0',
        TAIL_OSM_ENDPOINTS: 'off',
        // отправлять письма некуда, но настроек хватает, чтобы сервер считал
        // почту включённой: проверяем именно интерфейс «почта есть»
        TAIL_SMTP_HOST: '127.0.0.1',
        TAIL_SMTP_PORT: '2525',
        TAIL_SMTP_USER: 'test',
        TAIL_SMTP_PASS: 'test',
        TAIL_SMTP_FROM: 'Хвост <no-reply@example.test>',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log2 = '';
    server2.stdout.on('data', (d) => { log2 += d; });
    server2.stderr.on('data', (d) => { log2 += d; });
    const stop2 = () => { try { server2.kill('SIGKILL'); } catch {} };
    try {
      let up2 = false;
      for (let i = 0; i < 120; i += 1) {
        try { if ((await fetch(`${BASE2}/api/health`)).ok) { up2 = true; break; } } catch { /* стартует */ }
        await wait(100);
      }
      ok(up2, 'второй сервер поднялся с настройками почты', log2.slice(-300));
      ok(/Почта для восстановления пароля: включена/.test(log2), 'в логе «почта включена»', log2.split('\n').filter((l) => /Почт/.test(l)));

      const reg2 = await fetch(BASE2 + '/api/tail/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nick: 'mailuser', password: 'korgi2026', consent: true, pet: { name: 'Тофу' } }),
      });
      const cookie2 = (reg2.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
      ok(reg2.status === 201, 'аккаунт для проверки почты создан', reg2.status);

      const html2 = await (await fetch(BASE2 + '/index.html')).text();
      const errors2 = [];
      const vc2 = new VirtualConsole();
      vc2.on('jsdomError', (e) => errors2.push(String(e.message || e)));
      const dom2 = new JSDOM(html2, {
        url: BASE2 + '/', runScripts: 'outside-only', virtualConsole: vc2, pretendToBeVisual: true,
        beforeParse: stub,
      });
      const w2 = dom2.window;
      w2.fetch = (url, opts = {}) => fetch(new URL(url, BASE2).href, {
        ...opts, headers: { ...(opts.headers || {}), Cookie: cookie2 },
      });
      for (const src of FILES) w2.eval(await (await fetch(`${BASE2}/${src}`)).text());
      await wait(900);
      const q = (sel) => w2.document.querySelector(sel);
      const A2 = w2.TailApp;
      ok(!!(A2 && A2.relay && A2.relay.owner), 'вошли в аккаунт на сервере с почтой');
      ok(A2.relay.mail && A2.relay.mail.enabled === true, 'интерфейс знает, что почта включена', A2.relay.mail);

      A2.openAccount();
      await wait(300);
      ok(!q('#acc-email-field').classList.contains('hidden'), 'с настроенной почтой поле почты показано');
      ok(q('#acc-email').getAttribute('type') === 'email', 'это поле адреса почты');
      ok(q('#acc-email-pass-wrap').classList.contains('hidden'), 'пароль пока не требуется — адрес не меняли');

      // адрес без пароля не сохраняется, и это объяснено
      q('#acc-email').value = 'nya@example.test';
      q('#acc-email').dispatchEvent(new w2.Event('input', { bubbles: true }));
      await wait(150);
      ok(!q('#acc-email-pass-wrap').classList.contains('hidden'), 'при смене адреса появляется поле пароля');
      q('#btn-save-acc-profile').click();
      await wait(500);
      const empty2 = await (await fetch(BASE2 + '/api/tail/me', { headers: { Cookie: cookie2 } })).json();
      ok(!empty2.owner.email, 'без пароля адрес не сохранился', empty2.owner.email);

      q('#acc-email-pass').value = 'korgi2026';
      q('#btn-save-acc-profile').click();
      await wait(900);
      const saved2 = await (await fetch(BASE2 + '/api/tail/me', { headers: { Cookie: cookie2 } })).json();
      ok(saved2.owner.email === 'nya@example.test', 'с паролем адрес сохранён', saved2.owner.email);
      ok(q('#acc-email-pass-wrap').classList.contains('hidden'), 'после сохранения поле пароля снова скрыто');

      // кнопка «прислать ссылку» теперь есть на вкладке входа
      // вкладки «Вход/Регистрация» — только для не вошедших; здесь выходим,
      // иначе форма входа не показывается вовсе
      await fetch(BASE2 + '/api/tail/auth/logout', { method: 'POST', headers: { Cookie: cookie2 } });
      A2.closeAllModals();
      A2.refreshAccountMe();
      for (let i = 0; i < 40 && A2.relay.owner; i += 1) await wait(100);
      ok(!A2.relay.owner, 'вышли из аккаунта, чтобы увидеть форму входа');
      A2.openAccount();
      await wait(400);
      q('#acc-tabs [data-atab="login"]').click();
      await wait(250);
      ok(!q('#btn-open-forgot').classList.contains('hidden'), 'с почтой появилась кнопка «прислать ссылку»');
      q('#btn-open-forgot').click();
      await wait(300);
      ok(!q('#acc-forgot-panel').classList.contains('hidden'), 'форма «прислать ссылку» открывается');
      ok(q('#acc-main-panel').classList.contains('hidden'), 'и заменяет основную панель');

      // сброс по мёртвой ссылке — по-прежнему честно
      A2.closeAllModals();
      A2.openResetScreen('dead-token');
      await wait(900);
      ok(/недействительна|уже использована/i.test(q('#reset-who').textContent), 'мёртвая ссылка объяснена и при включённой почте', q('#reset-who').textContent);
      ok(errors2.length === 0, 'ошибок JS во втором окне нет', errors2.slice(0, 3));
    } finally {
      stop2();
      try { fs.rmSync(DB2, { force: true }); } catch {}
    }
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
