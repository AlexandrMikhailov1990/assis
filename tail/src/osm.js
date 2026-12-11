/*
 * «Хвост Рядом» — места по всей России из OpenStreetMap.
 *
 * Зачем прокси, если у Overpass открыт CORS: лимиты. Overpass не любит
 * сотни клиентов с одними и теми же координатами, поэтому ответы кэшируем в
 * базе по ~5-км ячейке (как обратный геокодер в geo.js) и отдаём всем
 * соседям мгновенно. Плюс на сервере можно поставить свой таймаут и
 * аккуратный User-Agent, а браузер не ждёт чужой сервис напрямую.
 *
 * Приватность (152-ФЗ): координаты не храним — ключ кэша округлён до 0,05°
 * (~5 км), в ответе только объекты, ни точки запроса, ни IP.
 *
 * Если Overpass недоступен — отдаём {"places": [], "available": false}:
 * приложение показывает офлайн-каталог и честную подпись. Это деградация,
 * а не ошибка.
 */
const OSM = require('../osm-shared');

/* Порядок важен: основной сервер Overpass из российского контейнера Amvera
   отвечает не всегда (а из Германии — отвечает), поэтому первым идёт зеркало
   maps.mail.ru, которое живёт в России. Дальше — kumi.systems и основной.
   Проверено 2026-12-11: в проде первые два молчали, mail.ru отдавал данные. */
const ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];
const UA = 'TailNearby/1.0 (+https://tail-nearby-trafer1990.msk1.amvera.tech)';
const TTL_MS = 7 * 24 * 3600e3;
const CELL = 0.05; // ≈5 км: в пределах ячейки набор клиник/парков один и тот же
const TIMEOUT_MS = 12000;

function cellKey(lat, lng, radiusKm) {
  const c = v => (Math.round(v / CELL) * CELL).toFixed(2);
  return `${c(lat)},${c(lng)},${Math.round(radiusKm)}`;
}

async function fetchOverpass(ql) {
  let lastErr = null;
  for (const url of ENDPOINTS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      const res = await fetch(url, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'User-Agent': UA, Accept: 'application/json' },
        body: ql,
      });
      clearTimeout(timer);
      if (!res.ok) { lastErr = new Error('overpass ' + res.status); continue; }
      return await res.json();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('overpass недоступен');
}

function createOsm(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS osm_cache (
    cell TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    ts INTEGER NOT NULL
  )`);
  const get = db.prepare('SELECT payload, ts FROM osm_cache WHERE cell = ?');
  const put = db.prepare('INSERT INTO osm_cache (cell, payload, ts) VALUES (?, ?, ?) ON CONFLICT(cell) DO UPDATE SET payload = excluded.payload, ts = excluded.ts');
  const prune = db.prepare('DELETE FROM osm_cache WHERE ts < ?');

  /**
   * Места вокруг точки. Возвращает { places, available, cached }.
   * Никогда не бросает: внешняя сеть — не повод ломать справочник.
   */
  async function places(lat, lng, radiusKm, opts) {
    const o = opts || {};
    const radius = Math.max(1, Math.min(50, Number(radiusKm) || 15));
    const cell = cellKey(lat, lng, radius);
    const hit = get.get(cell);
    if (hit && Date.now() - hit.ts < TTL_MS) {
      return { places: JSON.parse(hit.payload), available: true, cached: true };
    }
    try {
      const json = await fetchOverpass(OSM.query(lat, lng, radius));
      const parsed = OSM.pick(OSM.parse(json, { cityId: o.cityId || '', cityName: o.cityName || '' }), {
        lat, lng, radiusKm: radius, perType: 40,
      });
      put.run(cell, JSON.stringify(parsed), Date.now());
      if (Math.random() < 0.05) prune.run(Date.now() - 30 * 24 * 3600e3);
      return { places: parsed, available: true, cached: false };
    } catch (e) {
      // сеть/таймаут: отдаём прошлый ответ, если он был
      if (hit) return { places: JSON.parse(hit.payload), available: true, cached: true, stale: true };
      return { places: [], available: false, error: e && e.message };
    }
  }

  return { places };
}

module.exports = { createOsm, cellKey, ENDPOINTS };
