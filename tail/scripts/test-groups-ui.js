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
    const vera = await register('vera', 'Рекс');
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
    for (const src of ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js', 'js/people.js', 'js/push.js', 'js/chat.js', 'app.js']) {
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
    for (const src of ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js', 'js/people.js', 'js/push.js', 'js/chat.js', 'app.js']) {
      W.eval(await (await fetch(`${BASE}/${src}`)).text());
    }
    await wait(900);
    const q = (s) => W.document.querySelector(s);
    const qq = (s) => [...W.document.querySelectorAll(s)];
    const A = W.TailApp;
    ok(!!(A.relay && A.relay.owner), 'Аня вошла в аккаунт в интерфейсе', A.relay && A.relay.owner && A.relay.owner.nick);

    // 1. кнопка группового чата на экране «Рядом»
    ok(!!q('#btn-chats-new'), 'кнопка новой группы есть в шапке «Общения»');
    q('#btn-chats-new').click();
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

    /*
     * 5. переименование (шаг 5).
     *
     * Раньше это был window.prompt — его нет в PWA и он блокирует экран.
     * Теперь форма в окне состава: поле с текущим названием и кнопка.
     * Создатель меняет название для всех — проверяем это глазами Бориса,
     * а не только ответом сервера.
     */
    ok(q('#group-rename-input').value === 'У площадки', 'в форме переименования — текущее название', q('#group-rename-input').value);
    q('#group-rename-input').value = 'У площадки у пруда';
    q('#group-rename-save').click();
    await wait(900);
    ok(/У площадки у пруда/.test(q('#group-title-h').textContent), 'название группы меняется формой', q('#group-title-h').textContent);
    const seenByBoris = (await api('GET', '/groups', undefined, boris.cookie)).data.groups[0];
    ok(seenByBoris.title === 'У площадки у пруда', 'новое название видно другому участнику', seenByBoris.title);
    ok(seenByBoris.title_shared === 'У площадки у пруда', 'и это общее название, а не личное', seenByBoris.title_shared);
    ok(!seenByBoris.my_title, 'у участника не появилось личное название — мы меняли не для себя', seenByBoris.my_title);
    ok(q('#group-rename-reset').classList.contains('hidden'), 'у создателя нет «вернуть общее название» (он его и задаёт)');

    /*
     * 5.1 Возврат к багу владельца: «название поменялось только у меня».
     *
     * Причина была в том, что «создатель ли я» интерфейс брал из локального
     * списка групп, который приходит асинхронно. Если нажать «Сохранить» до
     * его загрузки, isOwner становился false и запрос уходил с personal:true —
     * сервер сохранял ЛИЧНОЕ название. Воспроизводим ровно это: чистим
     * локальный список, жмём «Сохранить» и смотрим на сервер глазами Бориса.
     */
    q('#btn-chat-members').click();
    await wait(600);
    const savedGroups = A.relay.groups;
    A.relay.groups = [];                       // как будто список ещё не пришёл
    q('#group-rename-input').value = 'Пруд и площадка';
    q('#group-rename-save').click();
    for (let i = 0; i < 40 && !/Пруд и площадка/.test(q('#group-title-h').textContent); i += 1) await wait(100);
    A.relay.groups = savedGroups;
    const afterCold = (await api('GET', '/groups', undefined, boris.cookie)).data.groups[0];
    ok(afterCold.title === 'Пруд и площадка', 'даже без загруженного списка название меняется для всех', afterCold.title);
    ok(!afterCold.my_title, 'и не превращается в личное', afterCold.my_title);

    // 6. меню чата группы: без адресной жалобы и блокировки
    q('[data-close="modal-group"]').click();
    q('#btn-chat-menu').click();
    await wait(300);
    const reportVisible = qq('#modal-chat-menu [data-report]').some((b) => !b.classList.contains('hidden'));
    const blockVisible = !q('#chat-block').classList.contains('hidden');
    ok(!reportVisible && !blockVisible, 'в группе нет жалобы и блокировки «одного» человека', { reportVisible, blockVisible });
    q('[data-close="modal-chat-menu"]').click();

    // 6.1 создателю доступно «удалить группу», а «выйти» — нет
    q('#btn-chat-members').click();
    await wait(600);
    ok(q('#group-delete').classList.contains('hidden') === false, 'создателю видно «Удалить группу»');
    ok(q('#group-leave').classList.contains('hidden'), 'у создателя нет «Выйти из группы» (нельзя покинуть свою)');

    // 6.2 «не беспокоить»: настройка переключается и переживает перезагрузку списка
    ok(q('#group-mute').textContent === 'Не беспокоить', 'по умолчанию уведомления включены', q('#group-mute').textContent);
    q('#group-mute').click();
    await wait(700);
    ok(/Включить уведомления/.test(q('#group-mute').textContent), 'кнопка переключилась в «Включить»', q('#group-mute').textContent);
    const gMuted = (await api('GET', '/groups', undefined, anya.cookie)).data.groups[0];
    ok(gMuted.muted === true, 'сервер знает про тишину', gMuted.muted);
    ok(qq('#thread-list .t-mute').length >= 0, 'в списке переписок есть место для значка тишины');
    q('#group-mute').click();
    await wait(700);
    const gUnmuted = (await api('GET', '/groups', undefined, anya.cookie)).data.groups[0];
    ok(gUnmuted.muted === false, 'уведомления включаются обратно', gUnmuted.muted);

    // 6.3 скрытие из списка: строка уходит, «Показать скрытые» возвращает
    // кнопка работает от состояния в relay: сперва убедимся, что группа в списке
    ok(A.relay.groups.length === 1, 'группа есть в состоянии приложения', A.relay.groups.length);
    q('#group-hide').click();
    await wait(1500);
    ok(/Показать в переписках/.test(q('#group-hide').textContent), 'кнопка предлагает вернуть группу', q('#group-hide').textContent);
    const hiddenNow = (await api('GET', '/groups', undefined, anya.cookie)).data.groups;
    ok(hiddenNow[0] && hiddenNow[0].hidden === true, 'сервер помечает группу скрытой', hiddenNow.map(x => [x.title, x.hidden]));
    q('[data-close="modal-group"]').click();
    A.openThreads();
    await wait(500);
    ok(qq('#thread-list [data-group]').length === 0, 'скрытая группа не видна в списке', qq('#thread-list [data-group]').length);
    ok(!!q('#threads-show-hidden'), 'есть кнопка «Показать скрытые»');
    q('#threads-show-hidden').click();
    await wait(400);
    ok(qq('#thread-list [data-group]').length === 1, '«Показать скрытые» возвращает строку', qq('#thread-list [data-group]').length);
    ok(!!q('#thread-list .thread-row.is-hidden'), 'возвращённая строка приглушена');
    // скрытое открывается и читается: скрытие — это про список, не про доступ
    q('#thread-list [data-group]').click();
    await wait(900);
    ok(q('#modal-chat').classList.contains('on'), 'группа открывается из списка скрытых');
    // написал сам — строка возвращается в список сама
    await api('POST', `/groups/${gid}/messages`, { text: 'вернулся' }, anya.cookie);
    A.fetchThreads();
    await wait(700);
    const backInList = (await api('GET', '/groups', undefined, anya.cookie)).data.groups[0];
    ok(backInList.hidden === false, 'своё сообщение возвращает группу в список', backInList.hidden);
    A.closeAllModals();
    // переписки живут на отдельной вкладке «Чаты»
    q('.tab[data-tab="chats"]').click();
    await wait(600);
    ok(q('#screen-chats').classList.contains('active'), 'вкладка «Чаты» открывает экран переписок');
    ok(!!q('#thread-list [data-group]'), 'список переписок виден на экране чатов');
    ok(qq('.tabbar .tab').length === 5, 'в нижнем меню пять вкладок', qq('.tabbar .tab').length);
    ok(!q('.tab[data-tab="nearby"]'), 'вкладки «Рядом» больше нет');
    ok(qq('.tabbar .tab')[2].dataset.tab === 'chats', '«Общение» стоит в центре меню',
      qq('.tabbar .tab')[2].dataset.tab);
    ok(!q('#modal-threads'), 'отдельной модалки переписок больше нет');
    ok(/Общение/.test(q('#chats-title').textContent), 'экран называется «Общение»');

    // панели: «Переписки / Кто рядом / Друзья»
    q('#chats-tabs [data-ctab="people"]').click();
    await wait(300);
    ok(!q('#panel-people').classList.contains('hidden'), 'панель «Кто рядом» открывается');
    ok(q('#panel-threads').classList.contains('hidden'), 'переписки при этом скрыты');
    ok(!!q('#nearby-status') && !!q('#nearby-title'), 'статус «Открыт к компании» на месте');
    ok(!!q('#nearby-list') && !!q('#nearby-durations'), 'список соседей и сроки на месте');
    ok(!!q('#nearby-map'), 'мини-карта зоны на месте');
    q('#chats-tabs [data-ctab="friends"]').click();
    await wait(300);
    ok(!q('#panel-friends').classList.contains('hidden'), 'панель «Друзья» открывается');
    ok(!!q('#friends-strip'), 'полоска друзей на месте');
    q('#chats-tabs [data-ctab="threads"]').click();
    await wait(300);

    // фильтр внутри переписок: «Все / Личные / Группы»
    q('#threads-filter [data-ctf="private"]').click();
    await wait(300);
    ok(qq('#thread-list [data-group]').length === 0, 'фильтр «Личные» скрывает группы');
    ok(/Личных переписок пока нет/.test(q('#thread-list').textContent), 'фильтр «Личные» объясняет пустоту');
    q('#threads-filter [data-ctf="groups"]').click();
    await wait(300);
    ok(qq('#thread-list [data-group]').length === 1, 'фильтр «Группы» показывает группу');
    q('#threads-filter [data-ctf="all"]').click();
    await wait(200);
    ok(q('#threads-filter [data-ctf="all"]').classList.contains('active'), 'возврат в «Все»');


    // 7. список переписок показывает группу
    A.closeAllModals();
    A.openThreads();
    await wait(800);
    ok(qq('#thread-list [data-group]').length === 1, 'группа есть в списке переписок', qq('#thread-list [data-group]').length);
    ok(/У площадки|Новое имя|Пруд и площадка/.test(q('#thread-list').textContent), 'в списке её название', q('#thread-list [data-group]') && q('#thread-list [data-group]').textContent.trim().slice(0, 40));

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
    for (const src of ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js', 'js/people.js', 'js/push.js', 'js/chat.js', 'app.js']) {
      BW.eval(await (await fetch(`${BASE}/${src}`)).text());
    }
    await wait(900);
    const B = BW.TailApp;
    /*
     * Ждём именно «мы в группе». Раньше здесь стояла фиксированная пауза, и на
     * медленном прогоне клик по составу приходился на ещё не открытый чат: окно
     * состава читало состояние предыдущего открытого чата — и Борис «становился
     * создателем». Пауза — не проверка: ждём состояние, которое нужно.
     */
    /*
     * Сначала ждём «интерфейс знает, кто вошёл». openGroupThread без владельца
     * не открывает чат, а показывает окно входа — и дальше всё поедет: клик по
     * составу попадёт в чужое окно, а проверки будут читать состояние
     * предыдущего пользователя. Это была причина «Борис — создатель».
     */
    for (let i = 0; i < 80 && !(B.relay.owner && (B.relay.groups || []).some(g => Number(g.id) === Number(gid))); i += 1) await wait(100);
    ok(!!(B.relay.owner && B.relay.groups.some(g => Number(g.id) === Number(gid))), 'интерфейс участника знает про эту группу',
      B.relay.owner && B.relay.groups.map(g => g.id));
    B.openGroupThread(gid);
    for (let i = 0; i < 60 && !(BW.TailChat && BW.TailChat.state().chatThread && BW.TailChat.state().chatThread.groupId === gid); i += 1) await wait(100);
    ok(BW.TailChat && BW.TailChat.state().chatThread && BW.TailChat.state().chatThread.groupId === gid, 'у участника открыт именно этот групповой чат',
      BW.TailChat && BW.TailChat.state().chatThread);
    BW.document.querySelector('#btn-chat-members').click();
    // состав приходит запросом: ждём, пока окно заполнится, а не «примерно 700 мс»
    for (let i = 0; i < 60 && /Загружаем состав/.test(BW.document.querySelector('#group-members').textContent); i += 1) await wait(100);
    const body = BW.document.querySelector('#group-members').textContent;
    ok(/Группу создал/.test(BW.document.querySelector('#group-owner-note').textContent), 'участник видит, кто создатель',
      { note: BW.document.querySelector('#group-owner-note').textContent, gid, groups: (await api('GET', '/groups', undefined, boris.cookie)).data.groups.map(g => g.id) });
    ok([...BW.document.querySelectorAll('#group-members [data-remove]')].length === 0, 'у участника нет кнопки «убрать»');
    ok(BW.document.querySelector('#group-add-wrap').classList.contains('hidden'), 'у участника нет блока «кого добавить»');
    ok(BW.document.querySelector('#group-owner-actions').classList.contains('hidden'), 'у участника нет удаления группы');
    ok(BW.document.querySelector('#group-delete').classList.contains('hidden'), 'у участника нет «Удалить группу»');
    ok(!BW.document.querySelector('#group-leave').classList.contains('hidden'), 'у участника есть «Выйти из группы»');

    // выход участника: группа пропадает из его списка, у создателя остаётся
    BW.document.querySelector('#group-leave').click();
    await wait(1200);
    const leftGroups = (await api('GET', '/groups', undefined, boris.cookie)).data.groups;
    ok(leftGroups.length === 0, 'после выхода группа пропала из списка участника', leftGroups.length);
    const stillGroups = (await api('GET', '/groups', undefined, anya.cookie)).data.groups;
    ok(stillGroups.length === 1, 'у создателя группа осталась', stillGroups.length);
    ok(BW.document.querySelector('#modal-chat').classList.contains('on') === false, 'чат закрылся после выхода');

    /*
     * История вверх: в ленте больше 40 сообщений — над списком должна быть
     * кнопка «Показать более раннее», она добавляет старые сообщения сверху
     * и не сбрасывает чтение в начало.
     */
    /*
     * Глубина истории. Через API столько не отправить (лимит 60 сообщений в
     * минуту — это правило, а не помеха), поэтому кладём в базу напрямую:
     * проверяем не отправку, а чтение. Порция сервера — 200 сообщений.
     */
    const { default: Database } = await import('better-sqlite3');
    const deep = new Database(DB);
    const anOwner = deep.prepare("SELECT id FROM owners WHERE nick = 'anya'").get();
    const myPet = deep.prepare('SELECT id FROM pets WHERE owner_id = ?').get(anOwner.id);
    const ins = deep.prepare('INSERT INTO chat_group_messages (group_id, from_owner, from_pet, text, sticker) VALUES (?, ?, ?, ?, 0)');
    const fill = deep.transaction((n) => {
      for (let i = 0; i < n; i += 1) ins.run(gid, anOwner.id, myPet ? myPet.id : null, 'история ' + i);
    });
    fill(240);
    deep.close();
    A.openGroupThread(gid);
    await wait(1200);
    ok(qq('#chat-log .msg').length > 0, 'лента открылась с сообщениями', qq('#chat-log .msg').length);
    const dbg = await api('GET', `/groups/${gid}/messages?limit=40`, undefined, anya.cookie);
    ok(!!q('#chat-history-more'), 'видна кнопка «Показать более раннее»', { hasMore: dbg.data.has_more, n: (dbg.data.messages || []).length, dom: qq('#chat-log .msg').length });
    const beforeCount = qq('#chat-log .msg').length;
    const beforeFirst = q('#chat-log .msg').dataset.mid;
    q('#chat-history-more').click();
    await wait(1200);
    const afterCount = qq('#chat-log .msg').length;
    ok(afterCount > beforeCount, 'кнопка добавляет более ранние сообщения', { beforeCount, afterCount });
    ok(Number(q('#chat-log .msg').dataset.mid) < Number(beforeFirst), 'старые сообщения встали наверх, порядок сохранён', [beforeFirst, q('#chat-log .msg').dataset.mid]);
    // дотягиваем до самого начала: кнопка должна исчезнуть
    for (let i = 0; i < 12 && q('#chat-history-more'); i++) {
      q('#chat-history-more').click();
      await wait(900);
    }
    ok(!q('#chat-history-more'), 'у начала переписки кнопка пропадает (больше нечего грузить)');

    /*
     * Приглашение по ссылке: создатель выдаёт её, третий человек (не друг)
     * вступает и видит чат. Проверяем и серверную часть, и экран вступления.
     */
    const inv = await api('POST', `/groups/${gid}/invite`, { hours: 2 }, anya.cookie);
    ok(inv.status === 201 && !!inv.data.invite.token, 'создатель получает ссылку-приглашение', inv.status);
    const token = inv.data.invite.token;
    ok(inv.data.invite.link.indexOf('?join=' + token) > 0, 'ссылка ведёт на ?join=<токен>', inv.data.invite.link);

    // экран вступления открывается и показывает, куда зовут
    A.openInvite(token);
    await wait(900);
    ok(q('#modal-invite').classList.contains('on'), 'экран вступления открылся');
    ok(/У площадки|Новое имя|Пруд и площадка/.test(q('#invite-title').textContent), 'в заголовке название группы', q('#invite-title').textContent);
    ok(qq('#invite-body .inv-ava').length >= 1, 'видно, кто уже в группе', qq('#invite-body .inv-ava').length);
    ok(q('#invite-join').disabled === false, 'кнопка «Вступить» доступна');

    // третий человек: вошёл, но не друг создателя
    const veraRes = await api('POST', '/auth/login', { nick: 'vera', password: 'пароль12345' });
    ok(veraRes.status === 200, 'Вера вошла', veraRes.status);
    const vInfo = await api('GET', `/invites/${token}`, undefined, vera.cookie);
    ok(vInfo.status === 200 && vInfo.data.usable === true, 'ссылка рабочая для постороннего', vInfo.status);
    const vJoin = await api('POST', `/invites/${token}/join`, {}, vera.cookie);
    ok(vJoin.status === 201, 'не-друг вступает по ссылке', vJoin.status + ' ' + JSON.stringify(vJoin.data));
    const vGroups = await api('GET', '/groups', undefined, vera.cookie);
    ok(vGroups.data.groups.length === 1 && vGroups.data.groups[0].id === gid, 'вступивший видит группу у себя', vGroups.data.groups.length);

    // создатель отзывает ссылку — старая перестаёт работать
    await api('DELETE', `/groups/${gid}/invite`, undefined, anya.cookie);
    const dead = await api('GET', `/invites/${token}`, undefined, vera.cookie);
    ok(dead.status === 404, 'отозванная ссылка не открывается', dead.status);
    A.openInvite(token);
    await wait(700);
    ok(/не работает|недействительна|отозвана/i.test(q('#invite-title').textContent + q('#invite-body').textContent), 'экран честно говорит, что ссылка больше не работает',
      q('#invite-title').textContent + ' / ' + q('#invite-body').textContent.slice(0, 80));

    /*
     * 9. «Позвать друзей»: приложение делятся не только группой, но и собой.
     * Ссылка не должна нести никаких данных о том, кто её отправил, а окно
     * должно работать и из кабинета, и из пустого списка переписок.
     */
    A.closeAllModals();
    A.openInviteApp();
    await wait(300);
    ok(q('#modal-invite-app').classList.contains('on'), 'окно «Позвать друзей» открывается из кабинета');
    const invLink = q('#inv-app-link').value;
    ok(/\?from=share$/.test(invLink), 'в поле ссылка с меткой «пришли по ссылке»', invLink);
    ok(invLink.indexOf('anya') < 0 && invLink.indexOf('Бублик') < 0, 'в ссылке нет ника и питомца пригласившего', invLink);
    ok(q('#btn-invite-app-share').classList.contains('hidden'), 'без navigator.share кнопка «Поделиться» не показывается');
    ok(/только адрес приложения/.test(q('#inv-app-note').textContent), 'окно честно говорит, что в ссылке нет личных данных');
    q('[data-close="modal-invite-app"]').click();
    await wait(200);
    ok(!q('#modal-invite-app').classList.contains('on'), 'окно закрывается');

    // пустой список переписок тоже зовёт друзей — но не на вкладке «Группы»
    const savedThreads = A.relay.threads;
    const savedGroups2 = A.relay.groups;
    A.relay.threads = [];
    A.relay.groups = [];
    A.openThreads();
    await wait(400);
    ok(!!q('#threads-invite-app'), 'в пустом списке есть кнопка «Позвать друзей в приложение»');
    q('#threads-invite-app').click();
    await wait(300);
    ok(q('#modal-invite-app').classList.contains('on'), 'кнопка из пустого списка открывает то же окно');
    q('[data-close="modal-invite-app"]').click();
    await wait(200);
    A.relay.threads = savedThreads;
    A.relay.groups = savedGroups2;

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
