/*
 * Сжатие ответов (gzip) — без внешних зависимостей.
 *
 * Зачем своё, а не пакет `compression`:
 *   - нужен один понятный набор правил, а не 200 строк чужой обвязки;
 *   - проект и так обходит helmet по той же причине (см. server.js);
 *   - ответы приложения маленькие (статика ≤ 350 КБ, JSON — десятки КБ),
 *     поэтому буферизуем целиком: кода потоковых ответов нет (SSE и
 *     отдача файлов на скачивание в API не используются).
 *
 * Что сжимаем: только текст (HTML, JS, CSS, JSON, SVG, webmanifest)
 * от 1 КБ и только полный ответ 200. Картинки и шрифты уже сжаты
 * (png/woff2) — повторное сжатие ест CPU и не даёт выигрыша.
 *
 * Почему это важно для жалобы «долгая загрузка»: первый экран приложения —
 * ~965 КБ текста (index.html + styles.css + 10 скриптов), а сервер отдавал
 * их как есть. В gzip это ~236 КБ, то есть в 4 раза меньше трафика на
 * каждую загрузку, включая повторные (service worker перепроверяет файлы
 * в сети и получает 200 с телом после кэша).
 *
 * Vary: Accept-Encoding ставим всегда — даже когда не сжимаем: иначе прокси
 * сможет закэшировать несжатый ответ и отдать его клиенту, который просил
 * gzip (и наоборот).
 */
'use strict';

const zlib = require('node:zlib');

// Типы, которые имеет смысл сжимать. Всё остальное (картинки, шрифты,
// бинарь) либо уже сжато, либо отдаётся слишком маленькими кусками.
const COMPRESSIBLE = /^(text\/|application\/(?:javascript|json|xml|webmanifest|manifest\+json)|image\/svg\+xml)/i;
const MIN_BYTES = 1024;

function compressText(req, res, next) {
  res.vary('Accept-Encoding');

  // Клиент или прокси прямо просил не менять тело ответа.
  const cacheControl = String(req.headers['cache-control'] || '');
  if (/\bno-transform\b/i.test(cacheControl)) return next();

  // Сжимаем только то, что клиент умеет распаковать.
  const accept = String(req.headers['accept-encoding'] || '');
  if (!/\bgzip\b/i.test(accept)) return next();

  const chunks = [];
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  let ended = false;

  res.write = (chunk, ...rest) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  };

  res.end = (chunk, ...rest) => {
    // повторный end() не должен отправить тело дважды
    if (ended) return;
    ended = true;
    res.write = origWrite;
    res.end = origEnd;
    if (chunk && typeof chunk !== 'function') chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));

    const body = Buffer.concat(chunks);
    const type = String(res.getHeader('content-type') || '');
    const status = res.statusCode;
    // Только 200: 206 (Range) и 304 (кэш) сжимать нельзя — это сломает
    // и диапазон, и ревалидацию. Уже сжатое не трогаем.
    const compressible = status === 200
      && !res.getHeader('content-encoding')
      && body.length >= MIN_BYTES
      && COMPRESSIBLE.test(type);

    if (!compressible) return origEnd(body, ...rest.filter((a) => typeof a === 'string' || typeof a === 'function'));

    // Заголовки могли уйти в сеть раньше (res.flushHeaders) — тогда
    // Content-Encoding уже не добавить: отдаём как есть, без сжатия.
    if (res.headersSent) return origEnd(body);

    zlib.gzip(body, (err, gz) => {
      if (err) return origEnd(body);
      try {
        res.setHeader('Content-Encoding', 'gzip');
        res.removeHeader('Content-Length');
      } catch {
        return origEnd(body);
      }
      const cb = rest.find((a) => typeof a === 'function');
      origEnd(gz, cb);
    });
  };

  next();
}

module.exports = { compressText, COMPRESSIBLE, MIN_BYTES };
