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
const health = require('./health');
const { mountLegal } = require('./legal');
const { compressText } = require('./compress');
const { db: tailDb } = require('./db');

const app = express();

// trust proxy оставлен для корректного req.secure (Secure-cookie за HTTPS),
// но IP для лимитов считается по сокету — см. TAIL_TRUST_FORWARDED в api.js.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));
app.set('x-powered-by', false);

/*
 * Заголовки безопасности. Helmet не подключаем: нужен один осознанный набор,
 * а не 15 директив по умолчанию, которые ломают карту и шрифты.
 *
 * CSP собирается из того, что приложение реально использует:
 *   - шрифты Manrope — свои, из assets/fonts (раньше грузились с Google: это
 *     отправляло IP посетителя за границу, от чего мы отказались);
 *   - картинки: свои + data: (иконки/превью в base64) + тайлы карты;
 *   - connect-src 'self': API и sw на своём домене, внешних запросов из JS нет.
 * 'unsafe-inline' в style-src нужен из-за inline-стилей в разметке (позиции
 * на карте); скриптов это не касается — тут только 'self'.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // data: нужен для иконок, вшитых в CSS; внешних хостов у шрифтов нет
  "font-src 'self' data:",
  // тайлы карты грузятся через new Image() — это img-src, без этих хостов
  // карта осталась бы пустой, а причина была бы видна только в консоли
  "img-src 'self' data: blob: https://tile.openstreetmap.org https://a.tile.openstreetmap.fr https://tile.openstreetmap.de https://*.tile.openstreetmap.org",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CSP);
  // Кликджекинг: кнопки «Открыт к компании» и удаления аккаунта нельзя прятать в iframe.
  res.setHeader('X-Frame-Options', 'DENY');
  // Браузер не должен угадывать тип файла: это второй барьер для загруженных данных.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Ссылки наружу не должны выдавать, на какой странице и с какими параметрами мы были.
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Геолокация — только самому приложению; камера и микрофон не используются.
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=()');
  // HSTS: домен уже по HTTPS (Amvera выдаёт сертификат), иначе Secure-cookie не работает.
  if (process.env.TAIL_NO_HSTS !== '1') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  next();
});

/*
 * Сжатие ответов: первый экран приложения — ~965 КБ текста, и без gzip
 * он ехал на медленном мобильном интернете целиком (жалоба «долгая
 * загрузка»). Правила — в src/compress.js: только текст, только 200,
 * всегда Vary: Accept-Encoding.
 */
app.use(compressText);

app.use(express.json({ limit: '1mb' }));

/*
 * Тело запроса к API — всегда объект. express.json() не заполняет req.body,
 * если Content-Type не JSON (так приходит CSRF-форма с text/plain), и тогда
 * обработчик падал на req.body.nick с 500 (аудит релиза, W2). Пустой объект
 * даёт обычный 400 «Ник не подходит» — без внутренностей и без 500 в логах.
 */
app.use('/api', (req, res, next) => {
  if (req.body == null || typeof req.body !== 'object' || Array.isArray(req.body)) req.body = {};
  next();
});

// Битый JSON и превышение размера — тоже JSON-ответ, а не HTML-страница Express.
app.use((err, req, res, next) => {
  if (!err) return next();
  const status = err.status || err.statusCode || 500;
  if (status === 413) return res.status(413).json({ error: 'Слишком большой запрос' });
  if (status === 400) return res.status(400).json({ error: 'Некорректный запрос' });
  console.error('[tail] http', err.message);
  return res.status(status >= 400 && status < 600 ? status : 500).json({ error: 'Ошибка сервера' });
});

// Считаем запросы и 5xx: без этого «мониторинг» — это только «процесс жив».
app.use((req, res, next) => {
  health.noteRequest();
  res.on('finish', () => { if (res.statusCode >= 500) health.noteError(); });
  next();
});

/*
 * Живость для хостинга и внешнего пинга. 200 — всё в порядке; 503 — база не
 * отвечает или на диске меньше 50 МБ (тогда запись и копии скоро начнут
 * падать). Считать 5xx за «мёртв» нельзя: orchestration перезапустит сервис
 * по кругу из-за временного всплеска.
 */
const dbFileOf = () => {
  try { return tailDb.prepare('PRAGMA database_list').get().file || ''; } catch { return ''; }
};
app.get('/api/health', (req, res) => {
  const report = health.healthReport(tailDb, dbFileOf());
  // Публичный эндпоинт: минимум подробностей, максимум сигнала
  res.status(report.ok ? 200 : 503).json({
    ok: report.ok,
    app: report.app,
    db: report.db,
    disk_free_mb: report.disk_free_mb,
    errors_5xx_5m: report.errors_5xx_5m,
    degraded: !!report.degraded,
    uptime_sec: report.uptime_sec,
  });
});

// Подробные счётчики — только своему мониторингу, по токену.
app.get('/api/metrics', (req, res) => {
  const need = process.env.TAIL_METRICS_TOKEN;
  if (!need) return res.status(404).json({ error: 'Не найдено' });
  const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (got !== need) return res.status(401).json({ error: 'Нужен токен' });
  res.json(health.metricsReport(tailDb, dbFileOf()));
});

// API монтируется в двух местах: /api/tail (как в общем сервере) и /api
// (когда «Хвост Рядом» развёрнут отдельно и домен принадлежит только ему).
const router = tailRouter();
app.use('/api/tail', router);
app.use('/api', router);

const root = path.join(__dirname, '..');

/*
 * Наружу — только интерфейс. express.static(root) раздавал весь каталог
 * приложения: /src/db.js (вся схема БД), /src/auth.js, /scripts/*.js,
 * /package-lock.json и /Dockerfile отдавались по 200 любому желающему.
 * Это карта для атакующего, поэтому список закрытый: всё, что не перечислено
 * ниже, получает 404. Новый файл интерфейса — сразу добавьте сюда (и в
 * tail/Dockerfile, там такой же поимённый список).
 */
const PUBLIC_FILES = new Set([
  'index.html', 'admin.html', 'admin.js',
  'styles.css', 'data.js', 'data-ru.js', 'data-regions.js', 'osm-shared.js',
  'map.js', 'api.js', 'app.js', 'sw.js', 'manifest.webmanifest',
  'favicon.ico',
]);
// Каталоги, которые браузеру действительно нужны.
const PUBLIC_DIRS = ['assets/', 'js/'];
// Служебные каталоги: не отдаём никогда, даже если файл «похож на публичный».
const PRIVATE_DIRS = ['src/', 'scripts/', 'node_modules/', 'data/', 'docs/', '.git/'];
const PRIVATE_NAMES = new Set([
  'dockerfile', 'docker-entrypoint.sh', 'docker-compose.yml', 'amvera.yaml',
  'package.json', 'package-lock.json', 'readme.md', 'procfile', '.env',
]);

/**
 * Можно ли отдать путь статикой. Возвращает true для интерфейса, false —
 * для служебного. Расширением считаем только «настоящий» файл: адреса без
 * точки (/admin, /map) уходят в SPA-fallback, как раньше.
 */
function isPublicPath(reqPath) {
  let p;
  try { p = decodeURIComponent(reqPath); } catch { return false; }
  p = p.replace(/^\/+/, '');
  if (!p) return true;
  if (p.includes('..') || p.includes('\\') || p.includes('\0')) return false;
  if (PRIVATE_DIRS.some((d) => p.startsWith(d))) return false;
  if (p.split('/').some((seg) => seg.startsWith('.'))) return false;
  // Публичные тексты (/privacy, /terms) отдают свои маршруты, а не файлы;
  // без этого фильтр считал их «неизвестными» и отдавал приложение
  if (p === 'privacy' || p === 'terms' || p.startsWith('legal/')) return true;
  if (PUBLIC_FILES.has(p)) return true;
  if (PUBLIC_DIRS.some((d) => p.startsWith(d))) return true;
  // Служебные файлы без расширения (Dockerfile, docker-entrypoint.sh)
  const name = p.split('/').pop().toLowerCase();
  if (PRIVATE_NAMES.has(name)) return false;
  // расширение есть — значит запрошен файл; неизвестные файлы не отдаём
  return !/\.[a-z0-9]{1,8}$/i.test(p);
}

// Политика и условия: открываются без JS, без входа и без приложения.
mountLegal(app);

// Отсекаем служебное до статики: даже 404 не должен подтверждать,
// что такой файл существует.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (/^\/api(\/|$)/.test(req.path)) return next();
  if (isPublicPath(req.path)) return next();
  // Каталог без завершающего слэша (/src, /scripts) — тоже не подтверждаем.
  res.status(404).type('text/plain').send('Not found: ' + req.path);
});

app.use(express.static(root, {
  setHeaders: (res, filePath) => {
    res.setHeader('Service-Worker-Allowed', '/');
    /*
     * Свежесть против скорости.
     *
     * Страницы и сам service worker не кэшируем: раньше /admin.html отдавал
     * index.html, и этот ответ успевал осесть в кэше — старый «карта вместо
     * панели» прилетал именно оттуда. sw.js всегда читается из сети
     * (register с updateViaCache: 'none'), поэтому версия обновляется сразу.
     *
     * Остальное отдаём с запасом свежести: service worker и так перепроверяет
     * код в сети при каждом запуске (fetch с cache: 'no-cache' → 304 при
     * неизменном файле), а установка кэша service worker перестаёт качать
     * те же файлы второй раз. Сроки консервативные: файлы не версионированы,
     * поэтому часами не кэшируем ничего, кроме шрифтов и картинок — они
     * меняются только вместе с редизайном.
     */
    if (/\.html$/i.test(filePath)) { res.setHeader('Cache-Control', 'no-cache, must-revalidate'); return; }
    if (/[\\/]sw\.js$/.test(filePath)) { res.setHeader('Cache-Control', 'no-cache, must-revalidate'); return; }
    if (/\.(woff2?|ttf|otf)$/i.test(filePath)) { res.setHeader('Cache-Control', 'public, max-age=604800'); return; }
    if (/\.(png|jpe?g|gif|svg|webp|ico)$/i.test(filePath)) { res.setHeader('Cache-Control', 'public, max-age=86400'); return; }
    if (/\.(js|css|webmanifest|json)$/i.test(filePath)) { res.setHeader('Cache-Control', 'public, max-age=600'); return; }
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
  /*
   * Лимиты частоты (регистрация, вход) считают по адресу клиента. За прокси
   * без TAIL_TRUST_FORWARDED это адрес прокси — ОДИН на всех посетителей, и
   * квота 20 регистраций в час кончается за пару десятков минут (жалоба
   * «не могу зарегистрироваться»). Строку видно в логе хостинга, чтобы
   * режим не приходилось восстанавливать по памяти.
   */
  const byForwarded = process.env.TAIL_TRUST_FORWARDED === '1';
  console.log(`Лимиты частоты: по ${byForwarded ? 'X-Forwarded-For (реальный IP клиента)' : 'адресу соединения (за прокси — общий на всех)'}`);
  if (!byForwarded && Number(process.env.TRUST_PROXY_HOPS ?? 1) > 0 && process.env.NODE_ENV === 'production') {
    console.warn('⚠️  Все посетители делят один лимит попыток. Если прокси перезаписывает X-Forwarded-For, задайте TAIL_TRUST_FORWARDED=1 (README, «IP для лимитов») — и лимиты пойдут по реальным IP.');
  }
  startBackups(dbFile);
  // Состояние почты видно одной строкой в логе: без этого «забыл пароль» молча
  // не работает, и на хостинге не понять, дошла ли переменная до контейнера.
  const mailState = require('./mail').state();
  if (mailState.enabled) {
    console.log(`Почта для восстановления пароля: включена (${mailState.from})`);
  } else {
    console.warn(`Почта для восстановления пароля выключена — не задано: ${mailState.missing.join(', ')}`);
  }
});

/*
 * Ежедневная копия базы. Раньше её не было вовсе: потеря диска = потеря
 * аккаунтов и переписки, восстановить нечем.
 *
 * Что важно:
 *  - по умолчанию копии лежат рядом с базой (<папка базы>/backups), то есть
 *    на том же постоянном хранилище; каталог можно вынести через TAIL_BACKUP_DIR;
 *  - первая копия снимается через минуту после старта, потом раз в сутки:
 *    сразу при старте не нужно, чтобы не тормозить запуск контейнера;
 *  - таймер unref(), чтобы он не держал процесс при остановке;
 *  - отключается TAIL_BACKUP=0 (например, в тестах и на статике).
 */
function startBackups(dbFile) {
  if (process.env.TAIL_BACKUP === '0') return;
  /*
   * Копии нужны там, где данные живут долго. Признак постоянного хранилища —
   * каталог /data (Amvera) или /var/data (Render), либо явно заданный
   * TAIL_BACKUP_DIR: тогда владелец сам решил, что место постоянное.
   * Если база внутри контейнера, копировать нечего — файл исчезнет вместе с ним,
   * и вместо тишины говорим об этом одной строкой в логе.
   */
  const persistent = !!dbFile && (dbFile.startsWith('/data') || dbFile.startsWith('/var/data'));
  if (!persistent && !process.env.TAIL_BACKUP_DIR) {
    console.warn('[backup] копии выключены: база не на постоянном диске. Задайте TAIL_DB_PATH=/data/tail.db');
    return;
  }
  let backup;
  try { backup = require('./backup'); } catch (e) { console.warn('[backup] модуль недоступен:', e.message); return; }
  const dir = backup.backupDir();
  console.log(`Резервные копии: ${dir} (раз в сутки, храним ${process.env.TAIL_BACKUP_KEEP || backup.DEFAULT_KEEP})`);
  const once = () => { backup.runBackup().catch(() => {}); };
  const first = setTimeout(once, 60e3);
  if (first.unref) first.unref();
  const timer = setInterval(once, 24 * 3600e3);
  if (timer.unref) timer.unref();
}
