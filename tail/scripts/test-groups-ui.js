/*
 * Групповые чаты в интерфейсе: настоящий index.html + app.js в jsdom.
 *
 *   node scripts/test-groups-ui.js
 *
 * Что проверяем (и почему не в API-тесте): сервер уже проверен на правила
 * доступа, а здесь важно, что человек их видит и что кнопки делают то, что
 * написано:
 *   - кнопка группового чата открывает окно с галочками друзей;
 *   - группа появляется в списке переписок и открывается как чат;
 *   - в ленте видно автора сообщения (в группе несколько собеседников);
 *   - состав группы: создателю — кнопки «убрать» и «добавить», участнику —
 *     только просмотр;
 *   - в меню чата группы нет жалобы и блокировки (они адресные, а тут все).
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
  console.log('jsdom не установлен — проверка групп пропущена (npm i -D jsdom)');
  process.exit(0);
}

const PARENT = path.join(__dirname, '..');
const TAIL = fs.existsSync(path.join(PARENT, 'tail', 'src', 'server.js')) ? path.join(PARENT, 'tail') : PARENT;
const PORT = 4120 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `tail-groups-${process.pid}.db`);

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

    console.log('Групповые чаты в интерфейсе (jsdom)\n');

    const anya = await register('anya', 'Бублик');
    const boris = await register('boris', 'Тофу');
    await register('vera', 'Рекс');
    // друзья: Аня ↔ Борис (взаимная заявка сразу делает друзьями)
    await api('POST', '/friends', { nick: 'boris' }, anya.cookie);
    const befriend = await api('POST', '/friends', { nick: 'anya' }, boris.cookie);
    ok(befriend.data.state === 'friends', 'Аня и Борис — друзья');

    const html = await (await fetch(BASE + '/index.html')).text();
    const errors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', (e) => errors.push(String(e.message || e)));

    const dom = new JSDOM(html, {
      url: BASE + '/',
      runScripts: 'outside-only',
      virtualConsole: vc,
      pretendToBeVisual: true,
      beforeParse(window) {
        // jsdom не рисует canvas и не знает ResizeObserver — заглушки как в test-admin-ui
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
        window.matchMedia = window.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
        window.scrollTo = () => {};
        window.Element.prototype.scrollIntoView = function stubbed() {};
        window.confirm = () => true;
        window.prompt = () => 'Новое имя';
      },
    });
    const { window } = dom;
    // cookie в jsdom не хранится: подставляем сессию Ани в каждый запрос
    window.fetch = (url, opts = {}) => fetch(new URL(url, BASE).href, {
      ...opts,
      headers: { ...(opts.headers || {}), Cookie: anya.cookie },
    });
    for (const src of ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js', 'js/people.js', 'js/push.js', 'app.js']) {
      window.eval(await (await fetch(`${BASE}/${src}`)).text());
    }
    await wait(600);
    const $ = (s) => window.document.querySelector(s);
    const $$ = (s) => [...window.document.querySelectorAll(s)];
    const T = window.TailApp;

    ok(!!T && !!T.openGroupNew, 'приложение загрузилось и умеет открывать группы', !!T);

    // вход: без него групп нет
    await api('POST', '/auth/login', { nick: 'anya', password: 'пароль12345' });
    const dom2 = new JSDOM(html, {
      url: BASE + '/',
      runScripts: 'outside-only',
      virtualConsole: vc,
      pretendToBeVisual: true,
      beforeParse(w) {
        w.HTMLCanvasElement.prototype.getContext = window.HTMLCanvasElement.prototype.getContext;
        class RO { observe() {} unobserve() {} disconnect() {} }
        w.ResizeObserver = RO; w.IntersectionObserver = RO;
        w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
        w.scrollTo = () => {};
        w.Element.prototype.scrollIntoView = function stubbed() {};
        w.confirm = () => true;
        w.prompt = () => 'Новое имя';
      },
    });
    const W = dom2.window;
    W.fetch = (url, opts = {}) => fetch(new URL(url, BASE).href, {
      ...opts,
      headers: { ...(opts.headers || {}), Cookie: anya.cookie },
    });
    for (const src of ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js', 'js/people.js', 'js/push.js', 'app.js']) {
      W.eval(await (await fetch(`${BASE}/${src}`)).text());
    }
    await wait(900);
    const q = (s) => W.document.querySelector(s);
    const qq = (s) => [...W.document.querySelectorAll(s)];
    const A = W.TailApp;
    ok(!!(A.relay && A.relay.owner), 'Аня вошла в аккаунт в интерфейсе', A.relay && A.relay.owner && A.relay.owner.nick);

    // 1. кнопка группового чата на экране «Рядом»
    ok(!!q('#btn-group-new'), 'кнопка группового чата есть на экране «Рядом»');
    q('#btn-group-new').click();
    await wait(700);
    ok(q('#modal-group-new').classList.contains('on'), 'окно создания группы открылось');
    ok(qq('#group-friends [data-gf-box]').length === 1, 'в списке галочек — друзья (Борис)', qq('#group-friends [data-gf-box]').length);
    ok(q('#group-create').disabled === true, 'без выбранного друга кнопка «Создать» закрыта');

    // 2. отметить друга и создать группу
    q('#group-friends [data-gf-box]').checked = true;
    q('#group-friends [data-gf-box]').dispatchEvent(new W.Event('change', { bubbles: true }));
    ok(q('#group-create').disabled === false, 'галочка открывает создание');
    q('#group-title').value = 'У площадки';
    q('#group-create').click();
    await wait(1200);
    ok(q('#modal-chat').classList.contains('on'), 'группа сразу открылась как чат');
    ok(/У площадки/.test(q('#chat-name').textContent), 'в шапке название группы', q('#chat-name').textContent);
    ok(/групповой чат/.test(q('#chat-sub').textContent), 'видно, что это общий чат', q('#chat-sub').textContent);
    ok(!q('#btn-chat-members').classList.contains('hidden'), 'в шапке есть кнопка состава группы');

    // 3. сообщение в группу и автор в ленте (пишет Борис — со своей стороны)
    const groups = await api('GET', '/groups', undefined, anya.cookie);
    const gid = groups.data.groups[0].id;
    await api('POST', `/groups/${gid}/messages`, { text: 'Привет, гуляем?' }, anya.cookie);
    await api('POST', `/groups/${gid}/messages`, { text: 'Мы у пруда' }, boris.cookie);
    await wait(3400); // опрос открытого чата — раз в 3 секунды
    ok(qq('#chat-log .msg').length >= 2, 'сообщения группы видны в ленте', qq('#chat-log .msg').length);
    const theirs = qq('#chat-log .msg.them .msg-who').map((el) => el.textContent.trim());
    ok(theirs.length >= 1 && /Тофу/.test(theirs.join(' ')), 'у чужого сообщения видно автора (Тофу)', theirs);

    // 4. состав: создателю доступны «убрать» и «добавить»
    q('#btn-chat-members').click();
    await wait(700);
    ok(q('#modal-group').classList.contains('on'), 'окно состава открылось');
    ok(/создатель/.test(q('#group-members').textContent), 'в составе отмечен создатель');
    ok(qq('#group-members [data-remove]').length === 1, 'создатель может убрать участника (кнопка есть)', qq('#group-members [data-remove]').length);
    ok(!q('#group-owner-actions').classList.contains('hidden'), 'создателю видны переименование и удаление');
    ok(/только вы добавляете/.test(q('#group-owner-note').textContent), 'подпись объясняет права создателя', q('#group-owner-note').textContent);

    // 5. переименование
    q('#group-rename').click();
    await wait(600);
    ok(/Новое имя/.test(q('#group-title-h').textContent), 'название группы меняется', q('#group-title-h').textContent);

    // 6. меню чата группы: без адресной жалобы и блокировки
    q('[data-close="modal-group"]').click();
    q('#btn-chat-menu').click();
    await wait(300);
    const reportVisible = qq('#modal-chat-menu [data-report]').some((b) => !b.classList.contains('hidden'));
    const blockVisible = !q('#chat-block').classList.contains('hidden');
    ok(!reportVisible && !blockVisible, 'в группе нет жалобы и блокировки «одного» человека', { reportVisible, blockVisible });
    q('[data-close="modal-chat-menu"]').click();

    // 7. список переписок показывает группу
    A.closeAllModals();
    A.openThreads();
    await wait(800);
    ok(qq('#thread-list [data-group]').length === 1, 'группа есть в списке переписок', qq('#thread-list [data-group]').length);
    ok(/У площадки|Новое имя/.test(q('#thread-list').textContent), 'в списке её название', q('#thread-list [data-group]') && q('#thread-list [data-group]').textContent.trim().slice(0, 40));

    // 8. участник-не-создатель: тех же кнопок нет
    const dom3 = new JSDOM(html, {
      url: BASE + '/',
      runScripts: 'outside-only',
      virtualConsole: vc,
      pretendToBeVisual: true,
      beforeParse(w) {
        w.HTMLCanvasElement.prototype.getContext = window.HTMLCanvasElement.prototype.getContext;
        class RO { observe() {} unobserve() {} disconnect() {} }
        w.ResizeObserver = RO; w.IntersectionObserver = RO;
        w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
        w.scrollTo = () => {};
        w.Element.prototype.scrollIntoView = function stubbed() {};
        w.confirm = () => true;
      },
    });
    const BW = dom3.window;
    BW.fetch = (url, opts = {}) => fetch(new URL(url, BASE).href, {
      ...opts,
      headers: { ...(opts.headers || {}), Cookie: boris.cookie },
    });
    for (const src of ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js', 'js/people.js', 'js/push.js', 'app.js']) {
      BW.eval(await (await fetch(`${BASE}/${src}`)).text());
    }
    await wait(900);
    const B = BW.TailApp;
    B.openGroupThread(gid);
    await wait(900);
    BW.document.querySelector('#btn-chat-members').click();
    await wait(700);
    const body = BW.document.querySelector('#group-members').textContent;
    ok(/Группу создал/.test(BW.document.querySelector('#group-owner-note').textContent), 'участник видит, кто создатель', BW.document.querySelector('#group-owner-note').textContent);
    ok([...BW.document.querySelectorAll('#group-members [data-remove]')].length === 0, 'у участника нет кнопки «убрать»');
    ok(BW.document.querySelector('#group-add-wrap').classList.contains('hidden'), 'у участника нет блока «кого добавить»');
    ok(BW.document.querySelector('#group-owner-actions').classList.contains('hidden'), 'у участника нет удаления группы');

    ok(errors.length === 0, 'ошибок JS при работе с группами нет', errors.join(' | ').slice(0, 300));
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    stop();
    try { fs.rmSync(DB, { force: true }); } catch {}
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nГРУППОВЫЕ ЧАТЫ РАБОТАЮТ');
    if (failures) console.log(log.slice(-1200));
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
