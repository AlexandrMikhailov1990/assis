/*
 * Скорость загрузки и регистрация — то, на что пожаловались новые клиенты:
 * «долгая загрузка приложения» и «некоторые не могут зарегистрироваться».
 *
 *   node scripts/test-load-speed.js
 *
 * Четыре правки и что под ними проверяем:
 *
 *   1. Сжатие (src/compress.js). Первый экран — ~965 КБ текста; сервер
 *      отдавал его как есть. Проверяем: gzip включается по Accept-Encoding,
 *      распакованное тело байт-в-байт совпадает с файлом, картинки и шрифты
 *      (уже сжатые) не трогаются, у всех ответов есть Vary: Accept-Encoding,
 *      а маленькие ответы не сжимаются зря.
 *
 *   2. Кэш статики (server.js). Каждый запуск качал одни и те же файлы.
 *      Проверяем: страницы и sw.js — всегда из сети (no-cache), код —
 *      с запасом свежести (max-age=600, service worker всё равно
 *      перепроверяет его и получает 304), шрифты и картинки — надолго.
 *
 *   3. Лимиты регистрации (src/api.js). Раньше любая опечатка сгорала
 *      в квоте 20/час, а за общим адресом прокси квота была на весь
 *      сайт — и человек получал «Слишком много попыток». Проверяем:
 *      неудачные попытки квоту создания не едят, квота работает,
 *      потолок поднимается переменной TAIL_RATE_REG_PER_HOUR.
 *
 *   4. Обновление service worker (sw.js + app.js). sw.js при активации
 *      перезагружал страницу и обрывал форму регистрации на медленной
 *      сети. Проверяем: принудительной перезагрузки в sw.js больше нет,
 *      а на странице она осталась — с защитой первой установки и занятого
 *      человека (открытая модалка, фокус в поле).
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const TAIL = path.join(__dirname, '..');
const PORT_A = 4400 + (process.pid % 80);
const PORT_B = 4600 + (process.pid % 80);
const DB_A = path.join(os.tmpdir(), `tail-load-a-${process.pid}.db`);
const DB_B = path.join(os.tmpdir(), `tail-load-b-${process.pid}.db`);

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Запрос без обвязки: сами задаём заголовки (fetch сам шлёт gzip). */
function ask(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: urlPath,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function startServer(port, db, env = {}) {
  const proc = spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
    cwd: TAIL,
    env: {
      ...process.env, PORT: String(port), TAIL_DB_PATH: db,
      TAIL_SECURE_COOKIE: '0', TAIL_OSM_ENDPOINTS: 'off', TAIL_BACKUP: '0',
      ...env,
    },
    stdio: 'ignore',
  });
  return proc;
}

async function waitHealth(port) {
  for (let i = 0; i < 120; i += 1) {
    try { const r = await ask(port, 'GET', '/api/health'); if (r.status === 200) return true; } catch { /* ещё не поднялся */ }
    await wait(100);
  }
  return false;
}

(async () => {
  const serverA = startServer(PORT_A, DB_A);
  const serverB = startServer(PORT_B, DB_B, { TAIL_RATE_REG_PER_HOUR: '3', TAIL_RATE_LOGIN_PER_15MIN: '2' });
  try {
    ok(await waitHealth(PORT_A), 'сервер A поднялся');
    ok(await waitHealth(PORT_B), 'сервер B поднялся (с малыми лимитами)');

    const fileApp = fs.readFileSync(path.join(TAIL, 'app.js'));
    const fileIndex = fs.readFileSync(path.join(TAIL, 'index.html'));
    const fileCss = fs.readFileSync(path.join(TAIL, 'styles.css'));
    const font = fs.readdirSync(path.join(TAIL, 'assets', 'fonts')).find((f) => f.endsWith('.woff2'));

    /* ---------------- 1. Сжатие ---------------- */
    console.log('\n— сжатие —');
    const gzApp = await ask(PORT_A, 'GET', '/app.js', { headers: { 'Accept-Encoding': 'gzip' } });
    ok(gzApp.status === 200, 'app.js отдан', gzApp.status);
    ok(gzApp.headers['content-encoding'] === 'gzip', 'app.js сжат', gzApp.headers['content-encoding']);
    ok(String(gzApp.headers.vary || '').includes('Accept-Encoding'), 'у gzip-ответа есть Vary', gzApp.headers.vary);
    ok(gzApp.body.length < fileApp.length / 2, 'сжатый app.js меньше половины исходного', `${gzApp.body.length} < ${fileApp.length / 2}`);
    let roundTrip = false;
    try { roundTrip = zlib.gunzipSync(gzApp.body).equals(fileApp); } catch { roundTrip = false; }
    ok(roundTrip, 'распакованное тело совпадает с файлом байт-в-байт');

    const rawApp = await ask(PORT_A, 'GET', '/app.js');
    ok(!rawApp.headers['content-encoding'] && rawApp.body.equals(fileApp), 'без Accept-Encoding — обычное несжатое тело');

    const gzCss = await ask(PORT_A, 'GET', '/styles.css', { headers: { 'Accept-Encoding': 'gzip' } });
    ok(gzCss.headers['content-encoding'] === 'gzip' && zlib.gunzipSync(gzCss.body).equals(fileCss), 'styles.css сжат и совпадает');

    const gzIndex = await ask(PORT_A, 'GET', '/', { headers: { 'Accept-Encoding': 'gzip' } });
    ok(gzIndex.headers['content-encoding'] === 'gzip' && zlib.gunzipSync(gzIndex.body).equals(fileIndex), 'index.html сжат и совпадает');

    const gzPng = await ask(PORT_A, 'GET', '/assets/icon-512.png', { headers: { 'Accept-Encoding': 'gzip' } });
    ok(gzPng.status === 200 && !gzPng.headers['content-encoding'], 'картинка не сжимается (уже сжата)');
    ok(String(gzPng.headers.vary || '').includes('Accept-Encoding'), 'но Vary у неё есть', gzPng.headers.vary);

    const gzFont = await ask(PORT_A, 'GET', `/assets/fonts/${font}`, { headers: { 'Accept-Encoding': 'gzip' } });
    ok(gzFont.status === 200 && !gzFont.headers['content-encoding'], 'шрифт не сжимается', gzFont.status);

    const gzHealth = await ask(PORT_A, 'GET', '/api/health', { headers: { 'Accept-Encoding': 'gzip' } });
    ok(!gzHealth.headers['content-encoding'] && String(gzHealth.headers.vary || '').includes('Accept-Encoding'),
      'маленький JSON не сжат, но Vary есть');

    const noTransform = await ask(PORT_A, 'GET', '/app.js', { headers: { 'Accept-Encoding': 'gzip', 'Cache-Control': 'no-transform' } });
    ok(!noTransform.headers['content-encoding'], 'no-transform уважается');

    /* ---------------- 2. Кэш ---------------- */
    console.log('\n— кэш статики —');
    const hdr = async (p) => (await ask(PORT_A, 'GET', p)).headers['cache-control'] || '';
    ok((await hdr('/')) === 'no-cache, must-revalidate', 'страница всегда из сети', await hdr('/'));
    ok((await hdr('/sw.js')) === 'no-cache, must-revalidate', 'sw.js всегда из сети (обновляется сразу)', await hdr('/sw.js'));
    ok((await hdr('/app.js')) === 'public, max-age=600', 'код: час свежести, без повторной скачки', await hdr('/app.js'));
    ok((await hdr('/styles.css')) === 'public, max-age=600', 'стили: час свежести', await hdr('/styles.css'));
    ok((await hdr('/manifest.webmanifest')) === 'public, max-age=600', 'манифест: час свежести', await hdr('/manifest.webmanifest'));
    ok((await hdr(`/assets/fonts/${font}`)) === 'public, max-age=604800', 'шрифт: неделя', await hdr(`/assets/fonts/${font}`));
    ok((await hdr('/assets/icon-512.png')) === 'public, max-age=86400', 'картинка: сутки', await hdr('/assets/icon-512.png'));

    /* ---------------- 3. Лимиты регистрации ---------------- */
    console.log('\n— лимиты —');
    // Неудачные попытки: квоту создания (20/час) они есть не должны.
    let invalid = 0;
    for (let i = 0; i < 25; i += 1) {
      const r = await ask(PORT_A, 'POST', '/api/tail/auth/register', {
        body: { nick: 'Тест' + i, password: 'короткий', consent: true, pet: { name: 'Пёс' } },
      });
      if (r.status === 400) invalid += 1;
      if (r.status === 429) { invalid = -1; break; }
    }
    ok(invalid === 25, '25 неудачных попыток не упираются в лимит (400, не 429)', invalid);

    const firstValid = await ask(PORT_A, 'POST', '/api/tail/auth/register', {
      body: { nick: 'loadok1', password: 'пароль12345', consent: true, pet: { name: 'Бублик' } },
    });
    ok(firstValid.status === 201, 'после неудачных попыток регистрация проходит', firstValid.status);

    // Квота: всего 20 созданий в час,21-е — 429.
    let created = firstValid.status === 201 ? 1 : 0;
    let limitedAt = 0;
    for (let i = 2; i <= 21; i += 1) {
      const r = await ask(PORT_A, 'POST', '/api/tail/auth/register', {
        body: { nick: `loadok${i}`, password: 'пароль12345', consent: true, pet: { name: 'Пёс' } },
      });
      if (r.status === 201) created += 1;
      else if (r.status === 429) { limitedAt = i; break; }
    }
    ok(created === 20, 'квота создания — 20 в час', created);
    ok(limitedAt === 21, '21-я регистрация получает 429', limitedAt);

    // Потолок поднимается переменной окружения (сервер B: 3/час).
    let bCreated = 0;
    let bLimited = 0;
    for (let i = 1; i <= 4; i += 1) {
      const r = await ask(PORT_B, 'POST', '/api/tail/auth/register', {
        body: { nick: `small${i}`, password: 'пароль12345', consent: true, pet: { name: 'Пёс' } },
      });
      if (r.status === 201) bCreated += 1;
      else if (r.status === 429) bLimited += 1;
    }
    ok(bCreated === 3 && bLimited === 1, 'TAIL_RATE_REG_PER_HOUR=3 задаёт потолок', { bCreated, bLimited });

    // Вход: неудачные попытки считаются (защита от перебора), потолок тоже настраивается.
    let login401 = 0;
    let login429 = 0;
    for (let i = 0; i < 3; i += 1) {
      const r = await ask(PORT_B, 'POST', '/api/tail/auth/login', { body: { nick: 'small1', password: 'неверныйпароль' } });
      if (r.status === 401) login401 += 1;
      if (r.status === 429) login429 += 1;
    }
    ok(login401 === 2 && login429 === 1, 'вход: квота считает неудачи,3-я попытка — 429', { login401, login429 });

    /* ---------------- 4. Обновление service worker ---------------- */
    console.log('\n— обновление service worker —');
    const sw = fs.readFileSync(path.join(TAIL, 'sw.js'), 'utf8');
    const app = fs.readFileSync(path.join(TAIL, 'app.js'), 'utf8');
    const activate = sw.slice(sw.indexOf("addEventListener('activate'"), sw.indexOf("addEventListener('fetch'"));
    ok(!activate.includes('.navigate('), 'sw.js больше не перезагружает страницу при активации');
    ok(app.includes('controllerchange'), 'страница обрабатывает controllerchange');
    ok(app.includes('hadController'), 'первая установка не вызывает перезагрузку (hadController)');
    ok(app.includes("'.modal.on'") && app.includes('activeElement'), 'перезагрузка не срывает открытую модалку и заполняемую форму');
    ok(/BUILD = '[^']+'/.test(app), 'версия сборки обновлена', (app.match(/BUILD = '[^']+'/) || [])[0]);
    ok(/tail-nearby-v\d+/.test(sw), 'версия кэша service worker обновлена', (sw.match(/tail-nearby-v\d+/) || [])[0]);
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    for (const p of [serverA, serverB]) { try { p.kill('SIGKILL'); } catch { /* уже умер */ } }
    for (const db of [DB_A, DB_B]) { try { fs.rmSync(db, { force: true }); } catch { /* нет файла */ } }
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nЗАГРУЗКА И РЕГИСТРАЦИЯ В ПОРЯДКЕ');
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
