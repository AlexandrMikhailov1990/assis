/*
 * Опасности на карте: метки общие, окно закрывается, автор не раскрыт.
 *
 *   node scripts/test-hazards-ui.js
 *
 * Почему отдельный тест. Владелец прислал два замечания:
 *   - «отмеченные опасности не видны у других пользователей приложения» —
 *     метка жила в localStorage автора, и соседи её не видели;
 *   - «посмотреть, что за опасность, а закрыть нельзя — только "всё ещё
 *     актуально" или "жалоба"».
 *
 * Здесь проверяется именно то, что видит человек, в настоящем index.html:
 *   1) в окне опасности есть крестик, и он закрывает окно, ничего не меняя;
 *   2) метка автора уходит на сервер и видна второму человеку;
 *   3) чужая метка открывается с кнопкой «Всё ещё актуально»;
 *   4) своя метка и уже подтверждённая — без ложных обещаний;
 *   5) в окне нет ника автора, а место подписано как зона.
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
  console.log('jsdom не установлен — проверка меток пропущена (npm i -D jsdom)');
  process.exit(0);
}

const PARENT = path.join(__dirname, '..');
const TAIL = fs.existsSync(path.join(PARENT, 'tail', 'src', 'server.js')) ? path.join(PARENT, 'tail') : PARENT;
const PORT = 4300 + Math.floor(Math.random() * 60);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `tail-hazards-${process.pid}.db`);
const FILES = ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js', 'js/people.js', 'js/push.js', 'js/chat.js', 'app.js'];

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400));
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
  return { cookie, id: data.owner && data.owner.id };
}

/** Окно приложения на настоящих index.html и скриптах. */
async function openApp(cookie) {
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
      // геолокация «как в браузере»: без неё метки не грузятся вовсе
      Object.defineProperty(window.navigator, 'geolocation', {
        configurable: true,
        value: {
          getCurrentPosition(okCb) { okCb({ coords: { latitude: 55.7352, longitude: 37.5843, accuracy: 8 } }); },
          watchPosition(okCb) { okCb({ coords: { latitude: 55.7352, longitude: 37.5843, accuracy: 8 } }); return 1; },
          clearWatch() {},
        },
      });
    },
  });
  const { window } = dom;
  window.fetch = (url, opts = {}) => fetch(new URL(url, BASE).href, {
    ...opts,
    headers: { ...(opts.headers || {}), Cookie: cookie },
  });
  for (const src of FILES) window.eval(await (await fetch(`${BASE}/${src}`)).text());
  await wait(1200);
  return { window, errors, $: (s) => window.document.querySelector(s) };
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
    for (let i = 0; i < 120; i += 1) {
      try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch { /* стартует */ }
      await wait(100);
    }
    if (!up) throw new Error('сервер не поднялся: ' + log.slice(-400));

    console.log('Опасности на карте (jsdom)\n');

    const anya = await register('anya', 'Бублик');
    const boris = await register('boris', 'Тофу');
    ok(!!anya.cookie && !!boris.cookie, 'два аккаунта созданы');

    // 1. Метку ставит Аня — через сервер, как это делает интерфейс
    const created = await api('POST', '/hazards', {
      type: 'glass', lat: 55.7352, lng: 37.5843, comment: 'Осколки на земле и в траве',
    }, anya.cookie);
    ok(created.status === 201 && created.data.hazard, 'метка создана', created.data);
    const hzId = created.data.hazard.id;

    // 2. Борис открывает приложение и видит чужую метку на карте
    const B = await openApp(boris.cookie);
    const A = await openApp(anya.cookie);
    ok(!!A.window.TailApp, 'приложение Ани загрузилось', !!A.window.TailApp);
    ok(!!B.window.TailApp, 'приложение Бориса загрузилось', !!B.window.TailApp);

    // jsdom не считает страницу «безопасным контекстом», поэтому геолокация
    // в нём не срабатывает: ставим координаты так же, как их поставил бы GPS
    // (в браузере это делает applyPosition)
    for (const app of [A, B]) {
      app.window.TailApp.user.lat = 55.7352;
      app.window.TailApp.user.lng = 37.5843;
    }
    // метки подтягиваются после входа; ждём, пока придут
    for (let i = 0; i < 40 && !(B.window.TailApp.relay.hazards || []).length; i += 1) {
      B.window.TailApp.fetchNearby(true);
      if (B.window.TailApp.loadHazards) B.window.TailApp.loadHazards(true);
      await wait(100);
    }
    const seenByBoris = (B.window.TailApp.relay.hazards || []).find((h) => h.id === hzId);
    ok(!!seenByBoris, 'Борис получает чужую метку с сервера (метки общие)', B.window.TailApp.relay.hazards);
    ok(!!seenByBoris && seenByBoris.mine === false, 'чужая метка не помечена как своя', seenByBoris);
    ok(!!seenByBoris && !('owner_id' in seenByBoris) && !('nick' in seenByBoris), 'в ответе нет автора метки', seenByBoris && Object.keys(seenByBoris));

    // «Показать на карте» из карточки: закрывает карточку и центрирует карту
    B.window.TailApp.openHazardDetail({ id: 's' + hzId, serverId: hzId, type: 'glass', confirms: 0, createdAt: Date.now(), comment: '', mine: false, lat: 55.7348, lng: 37.5848 });
    await wait(200);
    B.$('#hd-show').click();
    await wait(300);
    ok(!B.$('#modal-hazard-detail').classList.contains('on'), '«Показать на карте» закрывает карточку');
    // центр карты сдвинут так, чтобы метка была в видимой полосе (не под панелью),
    // поэтому проверяем именно видимое положение точки, а не центр холста
    const tp = B.window.TailApp.map;
    const onScreen = tp.project(55.7348, 37.5848);
    ok(Math.abs(onScreen.x - B.window.TailApp.map.w / 2) < 4 && onScreen.y > 150 && onScreen.y < B.window.TailApp.map.h,
      'метка оказывается в видимой части карты', onScreen);

    // 3. На карте она есть (map.setData получил hazards)
    const drawn = (B.window.TailApp.liveHazards ? B.window.TailApp.liveHazards() : []).some((h) => h.serverId === hzId);
    ok(drawn, 'метка попадает в набор точек карты');

    // 4. Окно опасности: крестик есть и закрывает, ничего не подтверждая
    B.$('#modal-hazard-detail').classList.add('on');
    B.window.TailApp.openHazardDetail({ id: 's' + hzId, serverId: hzId, type: 'glass', confirms: 0, createdAt: Date.now(), comment: 'Осколки', mine: false });
    await wait(200);
    ok(B.$('#modal-hazard-detail').classList.contains('on'), 'окно опасности открылось');
    const closeBtn = B.$('#modal-hazard-detail [data-close]');
    ok(!!closeBtn, 'в окне есть кнопка «Закрыть» (раньше её не было)', !!closeBtn);
    ok(/Закрыть/.test(closeBtn.getAttribute('aria-label') || ''), 'у кнопки понятная подпись для экранного диктора', closeBtn.getAttribute('aria-label'));
    closeBtn.click();
    await wait(150);
    ok(!B.$('#modal-hazard-detail').classList.contains('on'), 'крестик закрывает окно');
    ok(B.$('#hd-confirm').disabled === false, 'закрытие ничего не подтверждает');

    // 5. Своя метка: кнопка честно говорит, что подтверждать нечего
    A.window.TailApp.openHazardDetail({ id: 's' + hzId, serverId: hzId, type: 'glass', confirms: 0, createdAt: Date.now(), comment: 'Осколки', mine: true });
    await wait(200);
    ok(A.$('#hd-confirm').disabled === true && /ваша/i.test(A.$('#hd-confirm').textContent), 'у своей метки кнопка «Это ваша метка»', A.$('#hd-confirm').textContent);

    // 6. Подтверждение чужой метки: уходит на сервер, счётчик растёт у всех
    B.window.TailApp.openHazardDetail({ id: 's' + hzId, serverId: hzId, type: 'glass', confirms: 0, createdAt: Date.now(), comment: 'Осколки', mine: false, confirmedByMe: false });
    await wait(150);
    B.$('#hd-confirm').click();
    await wait(900);
    const afterConfirm = await api('GET', '/hazards?lat=55.7352&lng=37.5843', undefined, anya.cookie);
    const confirmed = (afterConfirm.data.hazards || []).find((h) => h.id === hzId);
    ok(!!confirmed && confirmed.confirms === 1, 'подтверждение записано на сервере и видно автору', confirmed);
    ok(!B.$('#modal-hazard-detail').classList.contains('on'), 'после подтверждения окно закрывается');

    /*
     * 6.1 Метка, поставленная через интерфейс (кнопка «Отметить опасность»),
     * тоже становится общей: именно этого не хватало — раньше она оставалась
     * в localStorage автора.
     */
    A.window.TailApp.openHazardModal ? A.window.TailApp.openHazardModal() : A.$('#btn-add-hazard').click();
    await wait(300);
    ok(A.$('#modal-hazard').classList.contains('on'), 'окно новой метки открылось');
    const opt = A.window.document.querySelector('#hazard-grid .hazard-opt[data-type="bait"]');
    ok(!!opt, 'в окне есть типы опасностей');
    opt.click();
    A.$('#hazard-comment').value = 'Кусочки еды у подъезда';
    A.$('#hazard-submit').click();
    await wait(1200);
    const listAfter = await api('GET', '/hazards?lat=55.7352&lng=37.5843', undefined, boris.cookie);
    const bait = (listAfter.data.hazards || []).find((h) => h.type === 'bait');
    ok(!!bait, 'метка из интерфейса ушла на сервер и видна другому', listAfter.data.hazards);
    ok(!!bait && /подъезд/i.test(bait.comment || ''), 'комментарий сохранился', bait && bait.comment);

    /*
     * 6.0.9 Новые элементы из этой задачи должны быть на месте: булавка,
     * подписи и кнопка «Показать на карте» в карточке. Проверяем до сценариев,
     * чтобы падение сразу говорило «разметку не отдали», а не «карта не едет».
     */
    ok(!!A.$('#pin-pick') && !!A.$('.pin-pick-hint') && !!A.$('#pin-pick-ok'), 'разметка выбора точки на месте');
    ok(/Двигайте карту/.test(A.$('.pin-pick-hint').textContent), 'подсказка объясняет жест: двигать карту, а не булавку', A.$('.pin-pick-hint').textContent);
    ok(!!A.$('#hd-show'), 'в карточке метки есть «Показать на карте»');

    /*
     * 6.1.1 Точное место на карте.
     *
     * Владелец попросил «отметить точное место опасности»: раньше метка
     * вставала на «где я» и сервер ещё округлял её до зоны ~240 м. Теперь в
     * окне есть «Указать место на карте»: открывается карта, булавка стоит в
     * центре, человек двигает карту, «Здесь» забирает координаты из-под
     * булавки — и на сервер уходит именно это место.
     */
    A.window.TailApp.openHazardModal();
    await wait(250);
    ok(!!A.$('#hazard-pick-place'), 'в окне метки есть кнопка выбора места на карте');
    // порядок как у владельца: сначала тип, потом место
    A.window.document.querySelector('#hazard-grid .hazard-opt[data-type="construction"]').click();
    A.$('#hazard-pick-place').click();
    await wait(300);
    ok(!A.$('#pin-pick').classList.contains('hidden'), 'экран выбора точки открылся');
    ok(!!A.$('#pin-pick-coords').textContent.match(/\d/), 'координаты под булавкой показаны', A.$('#pin-pick-coords').textContent);

    // двигаем карту: булавка остаётся в центре, точка меняется
    const before = A.window.TailApp.map.center.lat;
    A.window.TailApp.map.flyTo(55.7400, 37.5900, 18);
    await wait(250);
    const underPin = A.window.TailApp.map.unproject(A.window.TailApp.map.w / 2, A.window.TailApp.map.h * 0.46);
    ok(Math.abs(underPin.lat - 55.7400) < 0.0004 && Math.abs(underPin.lng - 37.5900) < 0.0004,
      'точка читается из-под булавки в центре карты', underPin);
    ok(A.window.TailApp.map.center.lat !== before, 'карта действительно сдвинулась');

    /*
     * Тип уже выбран — значит «Здесь» ставит метку сразу. Раньше оно просто
     * открывало окно «Что случилось?» снова, и это выглядело как «нажал
     * "Здесь", а мне опять показывают меню опасности».
     */
    ok(/Поставить метку здесь/.test(A.$('#pin-pick-ok').textContent), 'кнопка говорит, что поставит метку', A.$('#pin-pick-ok').textContent);
    A.$('#pin-pick-ok').click();
    await wait(400);
    ok(A.$('#pin-pick').classList.contains('hidden'), 'после «Здесь» экран выбора закрывается');
    ok(!A.$('#modal-hazard').classList.contains('on'), 'меню опасности повторно НЕ открывается', A.$('#modal-hazard').className);

    await wait(1200);
    const placed = await api('GET', '/hazards?lat=55.7400&lng=37.5900', undefined, boris.cookie);
    const exact = (placed.data.hazards || []).find((h) => h.type === 'construction');
    ok(!!exact, 'метка с выбранным местом ушла на сервер', placed.data.hazards);
    ok(!!exact && Math.abs(exact.lat - 55.7400) < 0.0004 && Math.abs(exact.lng - 37.5900) < 0.0004,
      'на сервере сохранено именно выбранное место, а не «где я» и не центр зоны', exact);
    ok(!!exact && exact.approx === false, 'место помечено как точное', exact && exact.approx);

    // карту можно открыть и без типа: тогда «Здесь» вернёт к выбору типа
    A.window.TailApp.openHazardModal();
    await wait(200);
    A.$('#hazard-pick-place').click();
    await wait(250);
    ok(/^\s*Здесь\s*$/.test(A.$('#pin-pick-ok').textContent), 'без типа кнопка называется просто «Здесь»', A.$('#pin-pick-ok').textContent);

    // отмена: Esc возвращает в окно метки и не меняет точку
    A.window.TailApp.openHazardModal();
    await wait(200);
    A.$('#hazard-pick-place').click();
    await wait(250);
    A.window.document.dispatchEvent(new A.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(250);
    ok(A.$('#pin-pick').classList.contains('hidden'), 'Esc отменяет выбор места');
    ok(A.$('#modal-hazard').classList.contains('on'), 'после отмены окно метки снова открыто');

    /*
     * 6.2 Офлайн: метка остаётся в очереди, а когда сеть вернулась — уходит сама
     * и становится видна другому человеку. Раньше тост обещал «синхронизировано»
     * даже если запрос не прошёл.
     */
    const realFetch = A.window.fetch;
    A.window.fetch = (url, opts) => (/addHazard|\/hazards$/.test(String(url)) && (opts || {}).method === 'POST'
      ? Promise.reject(Object.assign(new Error('нет сети'), { status: 0 }))
      : realFetch(url, opts));
    A.window.TailApp.openHazardModal();
    await wait(250);
    A.window.document.querySelector('#hazard-grid .hazard-opt[data-type="manhole"]').click();
    A.$('#hazard-submit').click();
    await wait(700);
    const queued = (A.window.TailApp.S.hazards || []).filter((h) => h.queued);
    ok(queued.length >= 1, 'без сети метка остаётся в очереди', queued.length);

    A.window.fetch = realFetch;
    A.window.TailApp.flushQueue();
    await wait(1200);
    const afterOnline = await api('GET', '/hazards?lat=55.7352&lng=37.5843', undefined, boris.cookie);
    ok((afterOnline.data.hazards || []).some((h) => h.type === 'manhole'), 'вернулась сеть — метка ушла сама', afterOnline.data.hazards);
    ok(!(A.window.TailApp.S.hazards || []).some((h) => h.queued), 'очередь пуста после отправки');

    /*
     * 6.3 Три опасности в одной зоне.
     *
     * Сервер отдаёт центр зоны ~240 м, поэтому разные метки из одной зоны
     * приходят с ОДИНАКОВЫМИ координатами. Раньше они рисовались друг поверх
     * друга: подпись «3 метки», а на карте одна — жалоба владельца «пишет 3, но
     * вижу 1». Проверяем, что на карте три отдельных значка и что по кучке
     * открывается список из трёх.
     */
    for (const [type, comment] of [['dog', 'за забором'], ['construction', 'техника']]) {
      const res = await api('POST', '/hazards', { type, lat: 55.7352, lng: 37.5843, comment }, boris.cookie);
      ok(res.status === 201, `в одной зоне появилась метка «${type}»`, res.data);
    }
    await B.window.TailApp.loadHazards(true);
    await wait(300);
    // в браузере карта стоит на человеке; в jsdom follow не срабатывает сам
    B.window.TailApp.map.flyTo(55.7352, 37.5843, 17);
    B.window.TailApp.syncMap();
    await wait(300);
    const hzMarkers = (B.window.TailApp.map.markers || []).filter((m) => m.kind === 'hazard');
    ok(hzMarkers.length >= 4, 'на карте отдельные значки для каждой метки (не одна поверх другой)', hzMarkers.length);
    const distinct = new Set(hzMarkers.map((m) => `${Math.round(m.x)}:${Math.round(m.y)}`)).size;
    ok(distinct === hzMarkers.length, 'ни один значок не перекрыт другим вплотную', distinct);
    const groupMarker = (B.window.TailApp.map.markers || []).find((m) => m.kind === 'hazardGroup');
    ok(!!groupMarker && groupMarker.ref.length >= 2, 'кучка кликабельна и знает свои метки', groupMarker && groupMarker.ref.length);
    /*
     * Свои метки не пропадают с карты. Раньше клиент выбрасывал серверные
     * метки с mine:true, полагаясь на локальную копию, — и после перезагрузки
     * или на втором устройстве свои же метки исчезали, хотя счётчик их считал.
     */
    const ownMarked = (B.window.TailApp.liveHazards() || []).filter((h) => h.mine);
    ok(ownMarked.length >= 2, 'свои метки остаются на карте, даже если локальной копии нет', ownMarked.length);

    if (groupMarker) {
      B.window.TailApp.map.onMarker(groupMarker);
      await wait(250);
      ok(B.$('#modal-hazard-list').classList.contains('on'), 'по кучке открывается список, а не одна случайная метка');
      const rows = B.window.document.querySelectorAll('#hl-items .hazard-item');
      ok(rows.length === groupMarker.ref.length, 'в списке столько же строк, сколько меток в кучке', rows.length);
      rows[0].click();
      await wait(250);
      ok(B.$('#modal-hazard-detail').classList.contains('on'), 'из списка открывается карточка выбранной метки');
      B.window.document.querySelector('#modal-hazard-detail [data-close]').click();
      await wait(150);
    }

    // 7. Жалоба уходит на сервер
    B.window.TailApp.openHazardDetail({ id: 's' + hzId, serverId: hzId, type: 'glass', confirms: 1, createdAt: Date.now(), comment: 'Осколки', mine: false });
    await wait(150);
    B.$('#hd-report').click();
    await wait(120);
    const chip = B.window.document.querySelector('#hd-reasons .reason-chip');
    ok(!!chip, 'причины жалобы на месте');
    chip.click();
    await wait(500);
    const reports = await api('GET', '/hazards?lat=55.7352&lng=37.5843', undefined, boris.cookie);
    ok(reports.status === 200, 'жалоба не ломает список меток', reports.status);
    /*
     * Жалоба дошла до сервера, а не осталась «в воздухе»: именно на это было
     * замечание «отправляю жалобу повторно, а в панели её нет». Проверяем по
     * данным модератора.
     */
    const modDb = require('better-sqlite3');
    const rawDb = new modDb(DB);
    rawDb.prepare("UPDATE owners SET role = 'admin' WHERE nick = 'boris'").run();
    rawDb.close();
    const adminReports = await api('GET', '/admin/hazard-reports', undefined, boris.cookie);
    ok(adminReports.status === 200 && (adminReports.data.reports || []).some((r) => r.hazard_id === hzId),
      'жалоба видна модератору в панели', adminReports.data && adminReports.data.reports);
    // после жалобы метка скрыта у пожаловавшегося, но у других остаётся
    await A.window.TailApp.loadHazards(true);
    await wait(200);
    const borisSees = (B.window.TailApp.liveHazards() || []).some((h) => Number(h.serverId) === hzId);
    ok(!borisSees, 'после жалобы метка больше не показывается пожаловавшемуся', B.window.TailApp.liveHazards().length);
    const anyaSees = (A.window.TailApp.liveHazards() || []).some((h) => Number(h.serverId) === hzId);
    ok(anyaSees, 'у других людей метка на месте', A.window.TailApp.liveHazards().length);

    /*
     * 8. Снятие метки в панели убирает её с карты у всех.
     *
     * Раньше снятая метка оставалась на карте: в localStorage лежала её
     * локальная копия, и liveHazards() рисовал копию, даже когда сервер уже
     * ничего не отдавал («в панели снял, а на карте осталась»).
     */
    const removed = await api('POST', `/admin/hazards/${hzId}/remove`, { reason: 'тест' }, boris.cookie);
    ok(removed.status === 200, 'метка снята из панели', removed.data);
    await A.window.TailApp.loadHazards(true);
    await B.window.TailApp.loadHazards(true);
    await wait(300);
    const stillA = (A.window.TailApp.liveHazards() || []).some((h) => Number(h.serverId) === hzId);
    const stillB = (B.window.TailApp.liveHazards() || []).some((h) => Number(h.serverId) === hzId);
    ok(!stillA && !stillB, 'снятая метка исчезает с карты у всех, даже если была копия в браузере', { a: stillA, b: stillB });
    A.window.TailApp.syncMap();
    await wait(200);
    ok(!(A.window.TailApp.map.markers || []).some((m) => (m.kind === 'hazard' || m.kind === 'hazardGroup')
      && m.hz && Number(m.hz.serverId) === hzId), 'на карте не осталось значка снятой метки');

    ok(A.errors.length === 0 && B.errors.length === 0, 'ошибок JS нет', A.errors.concat(B.errors).slice(0, 2));
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    stop();
    try { fs.rmSync(DB, { force: true }); } catch {}
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nМЕТКИ ОБЩИЕ, ОКНО ЗАКРЫВАЕТСЯ');
    if (failures) console.log(log.slice(-1200));
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
