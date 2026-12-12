/*
 * Здоровье приложения для мониторинга.
 *
 *   GET /api/health  — живо ли (200/503), база и диск, сколько ошибок за 5 минут
 *   GET /api/metrics — то же плюс счётчики для графика (только с токеном)
 *
 * Зачем отдельный модуль. Пока проверка отвечала `{ok:true}` безусловно,
 * «приложение живо» ничего не значило: при нечитаемой базе, кончившемся
 * месте на диске или потоке 500-х мониторинг молчал бы зелёным.
 *
 * Что отдаём наружу: только счётчики и флаги. Ни ников, ни путей, ни версий
 * зависимостей — этот эндпоинт публичный, его дергает внешний пинг.
 */
'use strict';

const fs = require('fs');

const WINDOW_MS = 5 * 60e3;

/** Счётчики процесса: считаем в памяти, при перезапуске начинаем с нуля. */
const stats = {
  startedAt: Date.now(),
  requests: 0,
  errors5xx: 0,
  recent5xx: [],   // метки времени последних 500-х
  last5xxAt: null,
};

function noteRequest() {
  stats.requests += 1;
}

function noteError() {
  const now = Date.now();
  stats.errors5xx += 1;
  stats.last5xxAt = now;
  stats.recent5xx.push(now);
  if (stats.recent5xx.length > 500) stats.recent5xx = stats.recent5xx.slice(-200);
}

function errorsInWindow(now) {
  const from = (now || Date.now()) - WINDOW_MS;
  stats.recent5xx = stats.recent5xx.filter((t) => t >= from);
  return stats.recent5xx.length;
}

/** Свободное место на диске с базой, в мегабайтах (или null). */
function diskFreeMb(dir) {
  try {
    const st = fs.statfsSync(dir);
    return Math.round((st.bavail * st.bsize) / (1024 * 1024));
  } catch {
    return null;
  }
}

/**
 * Проверка состояния. `db` — открытая база better-sqlite3, `dbFile` — её путь.
 * Не бросает: любая проблема превращается в поле отчёта.
 */
function healthReport(db, dbFile) {
  const now = Date.now();
  const out = { ok: true, app: 'tail', uptime_sec: Math.round((now - stats.startedAt) / 1000) };

  // База: простой запрос. Ошибка = приложение фактически не работает.
  try {
    const row = db.prepare('SELECT 1 AS ok').get();
    out.db = row && row.ok === 1 ? 'ok' : 'fail';
  } catch (e) {
    out.db = 'fail';
    out.ok = false;
  }

  // Диск: если места меньше 50 МБ, копии и запись начнут падать.
  const freeMb = dbFile ? diskFreeMb(require('path').dirname(dbFile)) : null;
  if (freeMb !== null) {
    out.disk_free_mb = freeMb;
    if (freeMb < 50) {
      out.disk_low = true;
      out.ok = false;
    }
  }

  // Ошибки: всплеск 5xx — повод посмотреть логи, но не повод считать сервис
  // мёртвым (иначе orchestration начнёт перезапускать его по кругу).
  out.errors_5xx_5m = errorsInWindow(now);
  out.last_error_at = stats.last5xxAt ? new Date(stats.last5xxAt).toISOString() : null;
  if (out.errors_5xx_5m >= 50) out.degraded = true;

  return out;
}

/** Подробности для своего мониторинга: закрыто токеном TAIL_METRICS_TOKEN. */
function metricsReport(db, dbFile) {
  const base = healthReport(db, dbFile);
  return Object.assign(base, {
    requests_total: stats.requests,
    errors_5xx_total: stats.errors5xx,
    mem_mb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
  });
}

module.exports = { noteRequest, noteError, healthReport, metricsReport, stats, WINDOW_MS };
