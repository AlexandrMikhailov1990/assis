/*
 * «Хвост Рядом» — аутентификация и приватность.
 *
 * Принципы (по ТЗ приложения):
 *  - пароли храним только как scrypt-хеш, сессия — HttpOnly-cookie;
 *  - «кто рядом» считаем по приблизительной зоне (~200 м), точные координаты
 *    на сервер не пишем и другим не отдаём;
 *  - у каждого аккаунта виден только его питомец, чужие особенности
 *    (агрессия, страхи) не публикуются никогда;
 *  - запросы ограничиваем по частоте, сообщения — по длине и количеству.
 */
const crypto = require('crypto');

const SESSION_COOKIE = 'tail_sid';
const SESSION_TTL_MS = 90 * 24 * 3600 * 1000; // 90 дней — как у обычного мессенджера
const ZONE_DEG = 0.0022; // ≈ 240 м по широте: сетка «приблизительной зоны»

/* ---------- пароли ---------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hash] = parts;
  const check = crypto.scryptSync(String(password), salt, 64).toString('hex');
  const a = Buffer.from(check, 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------- сессии ---------- */
function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((pair) => {
    const i = pair.indexOf('=');
    if (i < 0) return;
    const k = pair.slice(0, i).trim();
    if (!k) return;
    out[k] = decodeURIComponent(pair.slice(i + 1).trim());
  });
  return out;
}

/*
 * Cookie должна лежать на том же пути, что и API: /api/tail (сервер отдаёт
 * интерфейс по /tail/) или /api (самостоятельное приложение на своём домене).
 * Путь вычисляется из запроса, иначе после входа браузер её не пришлёт.
 */
function cookiePath(req) {
  return req.baseUrl && req.baseUrl.startsWith('/api/tail') ? '/api/tail' : '/';
}

function sessionCookie(token, req, { maxAgeMs = SESSION_TTL_MS } = {}) {
  // По умолчанию Secure — только за HTTPS. NODE_ENV=production сам по себе не
  // признак TLS: локальный `docker run` по http иначе теряет cookie.
  const secure = process.env.TAIL_SECURE_COOKIE === '1';
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    `Path=${cookiePath(req)}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearCookie(req) {
  return `${SESSION_COOKIE}=; Path=${cookiePath(req)}; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/* ---------- приблизительная зона ---------- */
/** Округляем координату до центра ячейки ~240 м: точное место не восстановить. */
function zoneCoord(v) {
  return Math.round(v / ZONE_DEG) * ZONE_DEG;
}
function toZone(lat, lng) {
  return { lat: zoneCoord(lat), lng: zoneCoord(lng) };
}
/** Расстояние между центрами двух зон в метрах (приблизительное). */
function zoneDistanceM(aLat, aLng, bLat, bLng) {
  const R = 6371000;
  const dLat = (bLat - aLat) * Math.PI / 180;
  const dLng = (bLng - aLng) * Math.PI / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}

/* ---------- ограничитель частоты ---------- */
const buckets = new Map();
/** Простой лимит «N действий за окно» на ключ (ip+action). */
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now > b.reset) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.n += 1;
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
  }
  return b.n <= limit;
}

/* ---------- санитайзинг ---------- */
const AVATARS = ['🐕', '🐩', '🦮', '🐕‍🦺', '🐶', '🦴'];
const STICKERS = ['🐾', '👋', '🌳', '⏱', '🦴', '☀️', '📍', '😊'];

function cleanText(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ') // управляющие символы
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '')) && String(email).length <= 160;
}

module.exports = {
  AVATARS, STICKERS, SESSION_COOKIE, SESSION_TTL_MS, ZONE_DEG,
  hashPassword, verifyPassword, newToken, parseCookies, sessionCookie, clearCookie,
  toZone, zoneCoord, zoneDistanceM, rateLimit, cleanText, isValidEmail,
};
