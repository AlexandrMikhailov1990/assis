/*
 * Проверка интерфейса панели владельца (/admin.html) в настоящем DOM.
 *
 *   node scripts/test-admin-ui.js
 *
 * Зачем отдельно от test-api.js: тот проверяет только API, а самые обидные
 * поломки панели были именно в интерфейсе — «страница не скроллится» и
 * «клик по человеку ничего не открывает». Это нельзя увидеть в ответах
 * сервера, зато видно в jsdom: он выполняет настоящие admin.js и api.js
 * против живого сервера и проверяет, что происходит на экране.
 *
 * jsdom — зависимость только для разработки (devDependencies), в образ не
 * попадает: без неё скрипт честно говорит «пропущено», а не падает.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PARENT = path.join(__dirname, '..');
const TAIL = fs.existsSync(path.join(PARENT, 'tail', 'src', 'server.js')) ? path.join(PARENT, 'tail') : PARENT;

let JSDOM;
let VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch {
  console.log('jsdom не установлен — проверка интерфейса пропущена (npm i -D jsdom)');
  process.exit(0);
}

const PORT = 4050 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `tail-ui-${process.pid}.db`);

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(nick, pass) {
  const res = await fetch(BASE + '/api/tail/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nick, password: pass }),
  });
  return (res.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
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
      // владелец создаётся переменной: панель должна работать «из коробки»
      TAIL_ADMIN_SETUP: 'boss:пароль12345',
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
      try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch { /* ещё стартует */ }
      await wait(100);
    }
    if (!up) throw new Error('сервер не поднялся: ' + log.slice(-500));

    console.log('Интерфейс панели владельца (jsdom)');
    const cookie = await login('boss', 'пароль12345');
    // пара обычных аккаунтов и одна жалоба: проверяем и списки, и проваливание
    for (const nick of ['anya', 'petya']) {
      await fetch(BASE + '/api/tail/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nick, password: 'пароль12345', consent: true, pet: { name: 'Пёс' } }),
      });
    }
    const Database = require('better-sqlite3');
    const raw = new Database(DB);
    const anyaId = raw.prepare("SELECT id FROM owners WHERE nick = 'anya'").get().id;
    raw.prepare("INSERT INTO reports (owner_id, thread_id, pet_id, reason) VALUES (?, NULL, NULL, 'spam')").run(anyaId);
    // метка опасности и жалоба на неё: панель должна давать по жалобе действие
    raw.prepare(`INSERT INTO hazards (type, zone_lat, zone_lng, exact_pos, comment, owner_id)
      VALUES ('manhole', 55.7352, 37.5843, 1, 'люк открыт', ?, )`.replace(', )', ')')).run(anyaId);
    const hzRow = raw.prepare('SELECT id FROM hazards ORDER BY id DESC LIMIT 1').get();
    raw.prepare("INSERT INTO hazard_reports (hazard_id, owner_id, reason) VALUES (?, ?, 'wrong')").run(hzRow.id, anyaId);
    raw.close();
    const hazardId = hzRow.id;

    const html = await (await fetch(BASE + '/admin.html')).text();
    const errors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', (e) => errors.push(String(e.message || e)));

    const dom = new JSDOM(html, {
      url: BASE + '/admin.html',
      runScripts: 'outside-only',
      virtualConsole: vc,
      pretendToBeVisual: true,
    });
    const { window } = dom;
    // jsdom не умеет cookie-jar как браузер — подставляем сессию владельца
    window.fetch = (url, opts = {}) => fetch(new URL(url, BASE).href, {
      ...opts,
      headers: { ...(opts.headers || {}), Cookie: cookie },
    });
    window.history.pushState = (s) => { window.__pushed = (window.__pushed || 0) + 1; };
    window.history.replaceState = (s, t, u) => { window.__replaced = u || ''; };
    window.confirm = () => true;
    window.prompt = () => 'проверено';
    window.scrollTo = () => {};
    window.Element.prototype.scrollIntoView = function stubbed() {};

    for (const src of ['api.js', 'admin.js']) {
      window.eval(await (await fetch(`${BASE}/${src}`)).text());
    }
    await wait(700);

    const $ = (s) => window.document.querySelector(s);
    const $$ = (s) => [...window.document.querySelectorAll(s)];
    // кнопка ↻ в шапке перезагружает и сводку, и получателей рассылки
    const loadBroadcastForTest = async () => { $('#adm-refresh').click(); await wait(800); };

    ok(!$('#adm-body').classList.contains('hidden'), 'панель загрузила данные под владельцем');
    ok(/\d/.test($('#adm-audience').textContent), 'раздел «Кто пользуется» заполнен');
    ok(/\d/.test($('#adm-push').textContent), 'раздел «Пуши и доставка» заполнен');
    ok($$('#adm-people [data-owner]').length >= 2, 'список людей отрисован', $$('#adm-people [data-owner]').length);
    ok($('#adm-reports [data-report-view]') !== null, 'у жалобы есть «Подробнее»');

    // проваливание
    ok($('#adm-sheet').classList.contains('hidden'), 'экран деталей сначала скрыт');
    $('#adm-people [data-owner]').click();
    await wait(500);
    ok(!$('#adm-sheet').classList.contains('hidden'), 'клик по человеку открывает экран деталей');
    ok(!/Загрузка/.test($('#adm-sheet-title').textContent), 'карточка человека загрузилась', $('#adm-sheet-title').textContent);
    ok(window.document.body.classList.contains('adm-noscroll'), 'фон не прокручивается под экраном');
    ok($$('#adm-sheet-body [data-act]').length >= 2, 'в карточке есть действия');
    ok(/#owner=\d+/.test(window.__replaced || ''), 'адрес карточки можно скопировать', window.__replaced);

    $('#adm-sheet-back').click();
    await wait(250);
    ok($('#adm-sheet').classList.contains('hidden'), '«Назад» закрывает экран деталей');
    ok(!window.document.body.classList.contains('adm-noscroll'), 'скролл фона восстановлен');

    // жалоба
    $('#adm-reports [data-report-view]').click();
    await wait(250);
    ok(/Жалоба/.test($('#adm-sheet-title').textContent), 'жалоба открывается отдельным экраном', $('#adm-sheet-title').textContent);
    ok(/Причина/.test($('#adm-sheet-body').textContent), 'в жалобе видны поля');
    $('#adm-sheet-back').click();
    await wait(200);

    /*
     * Жалоба на метку: раньше в панели была только подсказка с SQL, и владелец
     * не мог ничего сделать из интерфейса. Теперь есть кнопка «Снять метку».
     */
    const hzBox = $('#adm-hazard-reports');
    ok(!!hzBox && hzBox.querySelector('[data-hz-remove]') !== null, 'у жалобы на метку есть кнопка «Снять метку»');
    ok(!!hzBox && /Открытый люк/.test(hzBox.textContent), 'тип метки подписан по-человечески, а не «manhole»', hzBox && hzBox.textContent.slice(0, 120));
    ok(!!hzBox && hzBox.querySelector('[data-hz-goto]') !== null, 'есть кнопка «Где это» — посмотреть место перед снятием');
    if (hzBox && hzBox.querySelector('[data-hz-remove]')) {
      hzBox.querySelector('[data-hz-remove]').click();
      await wait(900);
      // метка ушла с карты и из списка жалоб, а действие попало в журнал
      const left = await (await fetch(`${BASE}/api/tail/hazards?lat=55.7352&lng=37.5843`, {
        headers: { Cookie: cookie },
      })).json();
      ok(!(left.hazards || []).some((h) => h.id === hazardId), 'метка снята с карты у всех');
      ok(!$('#adm-hazard-reports').querySelector('[data-hz-remove]'), 'список жалоб обновился без снятой метки');
      ok(/снята/i.test($('#adm-toast') ? $('#adm-toast').textContent : ''), 'панель подтверждает действие сообщением', $('#adm-toast') && $('#adm-toast').textContent);
      ok(/метка снята с карты|hazard\.remove/.test($('#adm-audit').textContent), 'в журнале появилась запись о снятии', $('#adm-audit').textContent.slice(0, 160));
    }

    // метрика-переход
    const jump = $('#adm-audience [data-jump-filter="noconsent"]');
    if (jump) {
      jump.click();
      await wait(500);
      ok($('#adm-filters .seg.active').dataset.filter === 'noconsent', 'клик по метрике включает нужный фильтр');
    } else {
      ok(false, 'метрика «без согласия» кликабельна');
    }

    // поиск по нику
    $('#adm-search').value = 'pet';
    $('#adm-search').dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait(500);
    const names = $$('#adm-people [data-owner] b').map((b) => b.textContent);
    ok(names.length === 1 && /petya/.test(names[0]), 'поиск по нику сужает список', names.join(','));

    // ---- рассылка: получатели по никам с чекбоксами ----
    // подписки: anya — 2 устройства, petya — 1 (как в жизни, у людей их 1–2)
    for (const [nick, n] of [['anya', 2], ['petya', 1]]) {
      const c = await login(nick, 'пароль12345');
      for (let i = 0; i < n; i++) {
        await fetch(BASE + '/api/tail/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: c },
          body: JSON.stringify({ subscription: { endpoint: `https://push.example/${nick}-${i}`, keys: { p256dh: 'p', auth: 'a' } } }),
        });
      }
    }
    await loadBroadcastForTest();
    await wait(500);
    ok($$('#adm-bc-people [data-rcp]').length === 2, 'получатели показаны списком ников', $$('#adm-bc-people .adm-rcp-nick').map((n) => n.textContent).join(','));
    ok(/@anya/.test($('#adm-bc-people').textContent) && /@petya/.test($('#adm-bc-people').textContent), 'видно имена, а не «N человек»');
    ok($('#adm-bc-send').disabled, 'без выбранных получателей отправка закрыта');

    // отметить одного
    const cbAnya = $$('#adm-bc-people [data-rcp]').find((cb) => cb.closest('.adm-rcp').textContent.includes('@anya'));
    cbAnya.click();
    await wait(100);
    ok(/1 человеку/.test($('#adm-bc-sum').textContent) && /2 устройства/.test($('#adm-bc-sum').textContent), 'счётчик выбора: человек и устройства', $('#adm-bc-sum').textContent);
    ok($('#adm-bc-reach').textContent.includes('@anya'), 'в «кому» виден ник', $('#adm-bc-reach').textContent);

    // «Выбрать всех» и «Снять все»
    $('#adm-bc-all').click();
    await wait(100);
    ok(/2 человекам/.test($('#adm-bc-sum').textContent), '«Выбрать всех» отмечает всех', $('#adm-bc-sum').textContent);
    $('#adm-bc-none').click();
    await wait(100);
    ok(/никого не выбрано/.test($('#adm-bc-sum').textContent), '«Снять все» очищает выбор');

    // подтверждение показывает ники
    let asked = '';
    window.confirm = (text) => { asked = text; return true; };
    $('#adm-bc-body').value = 'Проверка адресной рассылки';
    $('#adm-bc-body').dispatchEvent(new window.Event('input', { bubbles: true }));
    // после «Снять все» перерисовка заменила чекбокс — берём актуальный
    const cbAnya2 = $$('#adm-bc-people [data-rcp]').find((cb) => cb.closest('.adm-rcp').textContent.includes('@anya'));
    cbAnya2.click();
    $('#adm-bc-confirm').checked = true;
    $('#adm-bc-confirm').dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(100);
    ok(!$('#adm-bc-send').disabled, 'с выбранным получателем и подтверждением отправка доступна');
    $('#adm-bc-send').click();
    await wait(900);
    ok(/@anya/.test(asked) && !/@petya/.test(asked), 'в подтверждении перечислены ники получателей', asked.split('\n')[2]);

    // отправилось ровно одному: 2 устройства anya, petya не тронут
    const hist = await (await window.fetch('/api/tail/admin/broadcast')).json();
    const last = hist.history[0];
    ok(last && last.devices === 2 && last.recipients === 1, 'ушло ровно одному человеку (2 устройства)', last && { devices: last.devices, recipients: last.recipients });
    ok(/anya/.test(last.audience), 'в истории записано, кому именно', last.audience);

    /*
     * Уведомления в личном кабинете: пуш увидели на телефоне — тот же текст
     * должен ждать в приложении, пока человек сам его не прочитает/удалит.
     */
    const anyaCookie = await login('anya', 'пароль12345');
    const notesRes = await fetch(BASE + '/api/tail/notifications', { headers: { Cookie: anyaCookie } });
    const notes = await notesRes.json();
    ok(notesRes.status === 200 && notes.unread === 1 && notes.items.length === 1,
      'после рассылки у получателя есть уведомление в кабинете', notes);
    ok(notes.items[0] && /Проверка адресной рассылки/.test(notes.items[0].body), 'в кабинете тот же текст, что в пушe', notes.items[0]);
    const petyaNotes = await (await fetch(BASE + '/api/tail/notifications', { headers: { Cookie: await login('petya', 'пароль12345') } })).json();
    ok(petyaNotes.total === 0, 'у кого галочки не было — уведомления нет', petyaNotes);

    // в приложении есть куда его показать: значок в шапке, строка в «Моём», список
    const indexHtml = await (await fetch(BASE + '/index.html')).text();
    ok(/id="btn-alerts"/.test(indexHtml) && /id="alert-badge"/.test(indexHtml), 'в шапке приложения есть значок уведомлений');
    ok(/id="modal-alerts"/.test(indexHtml) && /id="alerts-list"/.test(indexHtml), 'есть экран со списком уведомлений');
    ok(/id="me-alerts"/.test(indexHtml), 'в профиле есть пункт «Уведомления»');
    ok(/id="alerts-push"/.test(indexHtml) && /id="alerts-push-turn"/.test(indexHtml),
      'в окне уведомлений есть настройка, которую включают по месту');
    const appJs = await (await fetch(BASE + '/app.js')).text();
    ok(/API\.notifications\(/.test(appJs) && /function openAlerts\(/.test(appJs), 'приложение запрашивает и открывает уведомления');
    ok(/open === 'alerts'|get\('open'\) === 'alerts'/.test(appJs), 'клик по пушу открывает уведомления кабинета');
    const swJs = await (await fetch(BASE + '/sw.js')).text();
    ok(/tail-open-alerts/.test(swJs) && /open=alerts/.test(swJs), 'service worker ведёт клик по рассылке в кабинет');

    ok(errors.length === 0, 'ошибок JS в панели нет', errors.join(' | ').slice(0, 200));

    // скролл: CSS должен разрешать прокрутку документа панели
    const css = await (await fetch(`${BASE}/styles.css`)).text();
    ok(/html:has\(\.admin-body\)[\s\S]{0,200}?overflow-y:\s*auto/.test(css), 'в CSS панели скролл документа включён');
    ok(/\.adm-sheet\s*\{[^}]*position:\s*fixed/.test(css), 'экран деталей лежит поверх страницы');

    // шапка «Общения»: заголовок не должен рваться по буквам, а правая группа —
    // выдавливать его в столбик (на скриншоте «Рядом гуляют» стояло по букве)
    ok(/#screen-chats \.page-head > div:first-child \{[^}]*min-width:\s*min-content/.test(css),
      'заголовок шапки «Общения» не сжимается уже самого длинного слова');
    ok(!/\.page-head h1[^{]*\{[^}]*overflow-wrap:\s*anywhere/.test(css),
      'в шапках нет переноса по буквам (overflow-wrap: anywhere)');
    ok(/\.chats-head-right \{[^}]*display:\s*flex/.test(css),
      'правая группа шапки «Общения» — flex-строка из кнопок');
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    stop();
    try { fs.rmSync(DB, { force: true }); } catch {}
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nИНТЕРФЕЙС ПАНЕЛИ В ПОРЯДКЕ');
    if (failures) console.log(log.slice(-1200));
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
