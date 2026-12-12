/*
 * Плашки-уведомления: одна за раз, светлые, убираются тапом.
 *
 *   node scripts/test-toast.js
 *
 * Зачем отдельный тест: тост — единственная обратная связь на действия
 * («С возвращением», «Код скопирован», предупреждения GPS). Он должен
 * читаться, но не закрывать карту плитой и не собираться в стопку.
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
  console.log('jsdom не установлен — проверка плашек пропущена (npm i -D jsdom)');
  process.exit(0);
}

const TAIL = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(TAIL, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(TAIL, 'styles.css'), 'utf8');
const html = fs.readFileSync(path.join(TAIL, 'index.html'), 'utf8');

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300));
}

// забираем из app.js функции плашек as-is: так тест ловит реальное поведение.
// Начало — с escapeHTML: toast() экранирует текст (аудит релиза, блокер B1),
// и без помощника песочница падала бы на «escapeHTML is not defined».
const start = appJs.indexOf('  function escapeHTML(v) {');
const end = appJs.indexOf('  let bannerTimer = null;');
ok(start > 0 && end > start, 'в app.js найдены toastIcon/toast/hideToast');

const dom = new JSDOM(`<!doctype html><body>
  <section class="screen screen-map active" data-screen="map"></section>
  <div class="toast-stack toast-global" id="toast-global"></div>
  <div class="toast-stack" id="toast-stack-nearby"></div>
</body>`);
const { window } = dom;
const { document } = window;

const sandbox = new Function('document', 'currentScreen', `
  ${appJs.slice(start, end)}
  return { toast, hideToast };
`);

const stackOf = (id) => document.getElementById(id);

(async () => {
  try {
    console.log('\nПлашки-уведомления\n');

    // --- шапка: плашка в одном слое с приложением, а не поверх страницы
    ok(/<div class="app"[^>]*>[\s\S]*id="toast-global"[\s\S]*<\/div>\s*<!-- =* ОБЩИЕ ОВЕРЛЕИ/.test(html),
      'слой плашек лежит внутри .app (не растягивается на весь экран)');

    // --- одна плашка за раз
    let screen = 'map';
    const api = sandbox(document, screen);
    api.toast('С возвращением, @mav1990', { icon: 'shield', kind: 'ok' });
    api.toast('Код скопирован', { icon: 'shield', kind: 'ok' });
    await new Promise((r) => setTimeout(r, 30));
    // уходящая плашка ещё 0.2 с висит в DOM с классом out — считаем только живые
    const onMap = [...stackOf('toast-global').querySelectorAll('.toast:not(.out)')];
    ok(onMap.length === 1, 'вторая плашка заменяет первую, а не встаёт в стопку', onMap.length);
    ok(/Код скопирован/.test(onMap[0].textContent), 'видна именно свежая новость', onMap[0].textContent);

    // --- текст в отдельной обёртке (две строки максимум задаёт CSS)
    ok(!!onMap[0].querySelector('.t-msg'), 'текст плашки в .t-msg (ограничение двумя строками)');
    ok(/role="status"/.test(onMap[0].outerHTML), 'плашку прочитает экранный диктор');

    // --- тап убирает сразу
    onMap[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    ok(onMap[0].classList.contains('out'), 'тап по плашке сразу её убирает');

    // --- подтверждения короче предупреждений
    ok(/opts\.kind === 'warn' \|\| opts\.kind === 'alert' \? 4200 : 2600/.test(appJs),
      'подтверждения живут 2.6 с, предупреждения — 4.2 с');

    // --- вне карты плашка уходит в стек экрана
    screen = 'nearby';
    const api2 = sandbox(document, screen);
    api2.toast('GPS не отвечает — статус не включён', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
    await new Promise((r) => setTimeout(r, 20));
    ok(stackOf('toast-stack-nearby').querySelectorAll('.toast').length === 1, 'на экране «Рядом» плашка в своём стеке');

    // --- оформление: светлая строка, а не тёмная плита
    const toastRule = (css.match(/\n\.toast \{[^}]*\}/) || [''])[0];
    ok(/background:\s*rgba\(255,255,255/.test(toastRule), 'плашка светлая');
    ok(/color:\s*var\(--ink\)/.test(toastRule), 'текст тёмный, читается на светлом');
    ok(!/\.toast\.warn \{ background: #40210F/.test(css), 'тёмной «плиты» для предупреждений больше нет');
    ok(/-webkit-line-clamp:\s*2/.test(css), 'длинный текст обрезается двумя строками');
    ok(/\.toast-global[\s\S]{0,400}?top:\s*calc\(var\(--safe-top\) \+ 96px\)/.test(css),
      'на широких экранах плашка сверху, под шапкой');
    ok(/@keyframes toast-in/.test(css) && /@keyframes toast-out/.test(css),
      'появление и уход плавные (анимации объявлены)');
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nПЛАШКИ УВЕДОМЛЕНИЙ В ПОРЯДКЕ');
    process.exit(failures ? 1 : 0);
  }
})();
