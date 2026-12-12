/*
 * Экранирование пользовательских данных в интерфейсе.
 *
 *   node scripts/test-xss.js
 *
 * Зачем отдельный тест. Аудит релиза нашёл (docs/RELEASE-AUDIT-2026-12.md,
 * блокер B1), что имя собаки и текст сообщения вставлялись в разметку как
 * есть: достаточно было назвать питомца `<svg onload=…>` и встать в ту же
 * зону ~240 м, чтобы чужой код выполнился в браузере соседа. Проверка ниже
 * воспроизводит ровно этот сценарий в настоящем DOM и падает, если хотя бы
 * один элемент с обработчиком снова попадёт в страницу.
 *
 * Правило, которое защищаем: строка из данных попадает в разметку только
 * экранированной. Сырой HTML разрешён лишь собственный и статичный.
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
  console.log('jsdom не установлен — проверка экранирования пропущена (npm i jsdom)');
  process.exit(0);
}

const TAIL = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(TAIL, f), 'utf8');
const html = read('index.html');

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300));
}

// Два разных вектора: SVG с onload срабатывает сразу, img с onerror — на ошибке.
// В проверках смотрим на сам элемент с атрибутом-обработчиком: если он появился
// в DOM, полезная нагрузка уже в странице.
const P_SVG = '<svg onload="window.__pwned=1"></svg>';
const P_IMG = '<img src=x onerror="window.__pwned=2">';
// :is() обязателен: без него запятые разрывают селектор, и «в карточке соседа»
// превращается в «где угодно на странице» — проверка ловит чужие элементы.
const HANDLERS = ':is([onload], [onerror], [onclick], [onfocus])';

function boot() {
  const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'https://tail.test/' });
  const w = dom.window;
  // canvas/map/анимации в jsdom нет — заглушки, чтобы app.js загрузился целиком
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => {}, set: () => true });
  class RO { observe() {} unobserve() {} disconnect() {} }
  w.ResizeObserver = RO;
  w.IntersectionObserver = RO;
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  w.scrollTo = () => {};
  w.Element.prototype.scrollIntoView = function () {};
  w.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0);
  w.cancelAnimationFrame = (id) => clearTimeout(id);
  Object.defineProperty(w, 'isSecureContext', { value: true, configurable: true });
  Object.defineProperty(w.navigator, 'geolocation', {
    configurable: true,
    value: {
      getCurrentPosition: (done) => done({ coords: { latitude: 55.75, longitude: 37.61, accuracy: 10 } }),
      watchPosition: (done) => done({ coords: { latitude: 55.75, longitude: 37.61, accuracy: 10 } }),
      clearWatch() {},
    },
  });
  // Сосед по зоне отдаёт вредоносные имя, породу, аватар и заметку.
  w.fetch = (url) => {
    const u = String(url);
    if (u.includes('/nearby')) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          nearby: [{
            pet_id: 99, name: P_SVG, breed: P_IMG, avatar: P_SVG, note: P_IMG,
            zone: { lat: 55.7502, lng: 37.609 }, distance: 150, is_friend: false, owner_id: 2,
          }],
          zone: { lat: 55.75, lng: 37.61 },
        }),
      });
    }
    if (u.includes('/me')) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          owner: { id: 1, nick: 'alice' },
          pets: [{ id: 1, name: 'Mine', avatar: '🐕', breed: '' }],
          consent_at: '2026-01-01',
        }),
      });
    }
    if (u.includes('/presence')) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ presence: { pet_id: 1, until: new Date(Date.now() + 36e5).toISOString(), duration: 60 } }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  };
  for (const f of ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'api.js', 'map.js',
    'js/chat.js', 'js/people.js', 'js/push.js', 'app.js']) {
    try { w.eval(read(f)); } catch (e) { console.log('  (загрузка', f, '—', e.message, ')'); }
  }
  return w;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    console.log('\nЭкранирование данных в интерфейсе\n');

    // --- статическая проверка: места, где раньше был сырой вывод -----------
    const chatJs = read('js/chat.js');
    ok(/<b>\$\{esc\(t\.peer\.name\)\}/.test(chatJs), 'список переписок: имя собаки через esc()');
    ok(/\+\s*esc\(last\.text\)/.test(chatJs), 'список переписок: превью сообщения через esc()');

    const appJs = read('app.js');
    ok(/escapeHTML\(n\.name\)/.test(appJs), 'карточка «кто рядом»: имя через escapeHTML()');
    ok(/escapeHTML\(n\.breed/.test(appJs) && /escapeHTML\(n\.note/.test(appJs), 'карточка «кто рядом»: порода и заметка экранированы');
    const toastFn = (appJs.match(/function toast\(msg, opts\) \{[\s\S]*?\n  \}/) || [''])[0];
    ok(/escapeHTML\(msg\)/.test(toastFn), 'toast() экранирует текст по умолчанию');
    ok(/opts\.html \? escapeKeepBold\(msg\)/.test(toastFn), 'своя разметка в тосте — только через явный html: true');
    ok(/escapeKeepBold/.test(toastFn) && /replace\(\/&lt;/.test(appJs), 'escapeKeepBold пропускает только b/strong/i/em/br');

    // --- живой DOM: сценарий «сосед с вредоносным именем» -------------------
    const w = boot();
    await wait(900);
    const A = w.TailApp;
    ok(!!A, 'приложение загрузилось в DOM');
    if (!A) throw new Error('TailApp не найден');

    A.relay.owner = { id: 1, nick: 'alice' };
    A.relay.pets = [{ id: 1, name: 'Mine', avatar: '🐕', breed: '' }];
    A.goto('chats');
    if (A.openChatPanel) A.openChatPanel('people');
    const geo = w.document.getElementById('btn-nearby-geo');
    if (geo) geo.click();
    else w.eval('document.querySelector(\'[data-min="60"]\')?.click()');
    await wait(1500);

    const rows = w.document.querySelectorAll('#nearby-list .dog-row');
    ok(rows.length === 1, 'карточка соседа отрисована', rows.length);
    ok(w.document.querySelectorAll('#nearby-list ' + HANDLERS).length === 0,
      'в карточке соседа нет элементов с обработчиками');
    const nameCell = w.document.querySelector('#nearby-list .dog-main b');
    ok(nameCell && nameCell.textContent.includes('<svg'), 'имя показано текстом, а не разметкой',
      nameCell && nameCell.textContent);
    ok(!w.__pwned, 'код из имени собаки не выполнился', w.__pwned);

    // --- тост: в него попадают ники и имена из чужих данных -----------------
    w.__pwned = 0;
    A.toast('Сосед: ' + P_SVG);
    A.toast('Сосед: ' + P_IMG);
    await wait(50);
    ok(w.document.querySelectorAll('#toast-global ' + HANDLERS + ', #toast-stack-nearby ' + HANDLERS).length === 0,
      'в плашке нет элементов с обработчиками');
    ok(!w.__pwned, 'код из текста плашки не выполнился');

    // --- список переписок ---------------------------------------------------
    w.__pwned = 0;
    A.relay.threads = [{
      id: 7,
      my_pet: { id: 1 },
      peer: { id: 2, name: P_SVG, avatar: P_SVG },
      last: { text: P_IMG, from_pet: 2, created_at: new Date().toISOString() },
      unread: 1,
    }];
    A.relay.groups = [{ id: 3, title: P_SVG, owner: false, members: [{ id: 1 }], last: { text: P_IMG, from_me: false, created_at: new Date().toISOString() }, unreadCount: 1 }];
    await wait(400);
    if (A.openChatPanel) A.openChatPanel('threads');
    await wait(400);
    ok(w.document.querySelectorAll('#thread-list ' + HANDLERS).length === 0,
      'в списке переписок и групп нет элементов с обработчиками',
      w.document.querySelectorAll('#thread-list ' + HANDLERS).length);
    ok(!w.__pwned, 'код из имени собеседника не выполнился');
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nПОЛЬЗОВАТЕЛЬСКИЕ ДАННЫЕ ЭКРАНИРУЮТСЯ');
    process.exit(failures ? 1 : 0);
  }
})();
