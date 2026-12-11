/*
 * «Хвост Рядом» — самостоятельный сервер приложения.
 *
 * Запуск:  node tail/src/server.js        (из корня репозитория)
 *          node src/server.js             (изнутри папки tail/)
 *
 * Приложение независимо от сервиса рассылок (public/, src/db.js, src/sender.js):
 * у него свои зависимости (tail/package.json), своя база (TAIL_DB_PATH),
 * свой Dockerfile (tail/Dockerfile) — можно развернуть отдельным сервисом.
 *
 * Раздаёт:
 *   /              интерфейс PWA (index.html)
 *   /api/tail/*    REST: аккаунты, «кто рядом», переписка, права субъекта ПДн
 *   /api/health    проверка живости для хостинга
 */
require('dotenv').config({ quiet: true, path: require('path').join(__dirname, '..', '..', '.env') });
const path = require('path');
const express = require('express');
const { tailRouter } = require('./api');
const { db: tailDb } = require('./db');

const app = express();

// За обратным прокси (Amvera, nginx) один хоп: доверяем только ему, иначе
// клиент подделает X-Forwarded-For и обойдёт лимит попыток входа.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));
app.set('x-powered-by', false);
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (req, res) => res.json({ ok: true, app: 'tail' }));

// API монтируется в двух местах: /api/tail (как в общем сервере) и /api
// (когда «Хвост Рядом» развёрнут отдельно и домен принадлежит только ему).
const router = tailRouter();
app.use('/api/tail', router);
app.use('/api', router);

const root = path.join(__dirname, '..');
app.use(express.static(root, {
  setHeaders: (res, filePath) => {
    res.setHeader('Service-Worker-Allowed', '/');
    // Страницы не кэшируем: раньше /admin.html отдавал index.html, и этот
    // ответ успевал осесть в кэше браузера/прокси. После исправления старый
    // «карта вместо панели» прилетал именно из кэша.
    if (/\.html$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  },
  extensions: ['html'],
}));

// Всё остальное — главная страница (у приложения один экран и модалки).
// Но НЕ для пропавших файлов: запрос /admin.html, которого нет в сборке,
// молча возвращал index.html — панель владельца открывала карту, и причины
// этого по сети было не увидеть. Теперь такой запрос честно даёт 404.
app.get('/{*splat}', (req, res, next) => {
  if (/\.[a-z0-9]{2,5}$/i.test(req.path)) {
    res.status(404).type('text/plain').send('Not found: ' + req.path);
    return;
  }
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(root, 'index.html'), (err) => { if (err) next(err); });
});

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';

app.listen(port, host, () => {
  // Видно в «Логи → Лог приложения»: сразу понятно, попал ли файл базы
  // на постоянное хранилище (/data) или в контейнер (пропадёт при рестарте).
  let dbFile = '';
  try { dbFile = tailDb.prepare('PRAGMA database_list').get().file || ''; } catch { /* не критично */ }
  console.log(`«Хвост Рядом» запущен: http://${host}:${port}`);
  if (dbFile) console.log(`База данных: ${dbFile}`);
  if (dbFile && !dbFile.startsWith('/data')) {
    console.warn('⚠️  База данных не на постоянном хранилище — при перезапуске аккаунты исчезнут. Задайте TAIL_DB_PATH=/data/tail.db');
  }
  if (process.env.TAIL_SECURE_COOKIE === '1' && process.env.NODE_ENV !== 'production') {
    console.warn('TAIL_SECURE_COOKIE=1 при NODE_ENV != production: cookie Secure не будет выставлена по http');
  }
});
