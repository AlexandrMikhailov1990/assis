/*
 * Клавиатура и поля ввода в модальных окнах (вход, регистрация, профиль).
 *
 *   node scripts/test-keyboard-ui.js
 *
 * Зачем отдельный тест. Владелец дважды присылал одно и то же: сначала в чате,
 * потом в форме входа — «клавиатура закрывает». Причина одна и та же:
 *   - в Safari/iOS над клавиатурой висит accessory-панель (‹ › «Готово»),
 *     она лежит ПОВЕРХ страницы и в visualViewport.height не входит;
 *   - Safari не всегда сам прокручивает внутренний скролл карточки в
 *     fixed-слое, поэтому поле и кнопка «Войти» остаются под клавиатурой.
 *
 * Проверяем ровно это, без браузера:
 *   1) в CSS карточка любой модалки короче видимой части на --kb-extra;
 *   2) при фокусе в поле карточка прокручивается так, что поле выше клавиатуры;
 *   3) запас считается и для accessory-панели на телефоне (pointer: coarse);
 *   4) у чата своя логика — фокус в поле сообщения не двигает карточку.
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
  console.log('jsdom не установлен — проверка клавиатуры пропущена (npm i -D jsdom)');
  process.exit(0);
}

const TAIL = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(TAIL, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(TAIL, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(TAIL, 'styles.css'), 'utf8');

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('Клавиатура и формы входа (jsdom)\n');

/* ---------- 1. CSS: запас под панель браузера у всех модалок ---------- */
{
  const base = /\.modal-card\s*\{[^}]*max-height:\s*calc\([^;]*--kb-extra/.test(css);
  ok(base, 'карточка модалки короче видимой части на --kb-extra (запас под панель браузера)');
  const people = /#modal-people \.modal-card \{ max-height: calc\([^;]*--kb-extra/.test(css);
  ok(people, 'у окна людей тот же запас — оно тоже длинное и с полями');
  const chat = /#modal-chat \.modal-card\.chat-card \{[\s\S]{0,2000}?height: calc\([^;]*--kb-extra/.test(css);
  ok(chat, 'у чата запас остался (правило не потерялось при общей правке)');
  const extra = /function keyboardExtra\(kbOpen\) \{[\s\S]{0,200}?TOUCH_UI \? 56 : 10/.test(appJs);
  ok(extra, 'на телефоне (pointer: coarse) запас 56px, на десктопе 10px');
}

/* ---------- 2. Живой DOM: фокус в поле прокручивает карточку ---------- */
const errors = [];
const dom = new JSDOM(html, {
  url: 'https://example.test/',
  runScripts: 'outside-only',
  pretendToBeVisual: true,
  beforeParse(window) {
    // jsdom не рисует canvas и не знает наблюдателей — заглушки как в других тестах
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
    window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
    window.scrollTo = () => {};
    window.Element.prototype.scrollIntoView = function stubbed() {};
    window.confirm = () => true;
    // окно телефона: 780 px экрана, клавиатура забрала 340
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 780 });
    window.visualViewport = {
      height: 440, offsetTop: 0, scale: 1, width: 390,
      addEventListener() {}, removeEventListener() {},
    };
  },
});
const { window } = dom;
const { document } = window;
window.fetch = () => Promise.reject(new Error('сеть не нужна: проверяем вёрстку'));

// app.js работает вместе с остальными модулями: порядок тот же, что в index.html
const FILES = ['data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js', 'map.js', 'api.js', 'js/people.js', 'js/push.js', 'js/chat.js'];

(async () => {
  try {
    for (const f of FILES) window.eval(fs.readFileSync(path.join(TAIL, f), 'utf8'));
    window.eval(appJs);
    await wait(300);
    const $ = (s) => document.querySelector(s);
    const T = window.TailApp;
    ok(!!(T && T.__revealField), 'app.js загрузился и умеет подкручивать карточку к полю', !!T);

    T.openAccount();
    await wait(300);
    ok($('#modal-account').classList.contains('on'), 'окно входа/регистрации открылось');

    const card = $('#modal-account .modal-card');
    const pass = $('#acc-password');
    ok(!!card && !!pass, 'в форме есть карточка и поле пароля');

    // Геометрия «как в Safari»: карточка высотой 440 (видимая часть), а поле
    // пароля и кнопка «Создать аккаунт» уехали ниже — под клавиатуру и панель.
    // Поле стоит в карточке на 520 px; прокрутка карточки визуально поднимает его.
    card.getBoundingClientRect = () => ({ top: 0, bottom: 440, height: 440, left: 0, right: 390, width: 390 });
    pass.getBoundingClientRect = () => {
      const top = 520 - card.scrollTop;
      return { top, bottom: top + 48, height: 48, left: 0, right: 390, width: 390 };
    };

    pass.focus();
    await wait(500);

    // видимый низ: 440 − 56 (панель на телефоне) − 14 (воздух) = 370
    ok(card.scrollTop > 0, 'фокус в поле прокручивает карточку, а не оставляет поле под клавиатурой', card.scrollTop);
    ok(card.scrollTop >= 568 - 370, 'поле прокручено выше клавиатуры и панели браузера', {
      scrollTop: card.scrollTop, нужно: 568 - 370,
    });

    // поле уже в кадре — лишней прокрутки «назад» быть не должно
    const afterFirst = card.scrollTop;
    T.__revealField(pass);
    await wait(100);
    ok(Math.abs(card.scrollTop - afterFirst) < 2, 'повторный вызов не дёргает карточку', card.scrollTop - afterFirst);

    /* ---------- 3. У чата своя логика: карточка не прыгает ---------- */
    T.closeAllModals();
    T.openThread ? T.openThread(1) : null;
    await wait(200);
    const chatOpen = $('#modal-chat').classList.contains('on');
    ok(chatOpen, 'окно чата открылось для проверки');
    const chatCard = $('#modal-chat .modal-card');
    chatCard.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400, left: 0, right: 390, width: 390 });
    const chatInput = $('#chat-text');
    chatInput.getBoundingClientRect = () => ({ top: 900, bottom: 940, height: 40, left: 0, right: 390, width: 390 });
    const before = chatCard.scrollTop;
    chatInput.focus();
    await wait(400);
    ok(chatCard.scrollTop === before, 'фокус в поле сообщения не прокручивает карточку чата (там своя логика)', chatCard.scrollTop);

    ok(errors.length === 0, 'ошибок JS нет', errors.slice(0, 2));
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nПОЛЯ НЕ ПРЯЧУТСЯ ПОД КЛАВИАТУРУ');
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
