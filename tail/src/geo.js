/*
 * «Хвост Рядом» — какой район у человека прямо сейчас.
 *
 * Зачем: в шапке карты должно быть место, где человек реально находится, а не
 * демо-район из примеров. Обратный геокодер (координаты → район) спрашиваем у
 * OpenStreetMap Nominatim с сервера и кэшируем результат.
 *
 * Приватность (152-ФЗ):
 *  - точные координаты нигде не храним: ключом кэша служит округлённая до ~1 км
 *    ячейка (0,01°), сам адрес живёт максимум сутки;
 *  - имя района — публичная географическая информация, не персональные данные;
 *  - на клиент уходит только название района, координаты остаются в приложении.
 *
 * Если внешний сервис недоступен (нет сети/заблокирован) — отдаём null, и
 * приложение показывает координаты. Это деградация, а не ошибка.
 */
const NOMINATIM = 'https://nominatim.openstreetmap.org/reverse';
const UA = 'TailNearby/1.0 (+https://tail-nearby-trafer1990.msk1.amvera.tech)';
const TTL_MS = 24 * 3600e3;
const CELL = 0.01; // ≈1,1 км по широте — район от этого не меняется, адрес не восстановить

function cellKey(lat, lng) {
  const c = (v) => (Math.round(v / CELL) * CELL).toFixed(2);
  return c(lat) + ',' + c(lng);
}

/** Район из ответа Nominatim: в Москве это suburb/city_district, дальше — town/village. */
function pickDistrict(address) {
  const a = address || {};
  const parts = [
    a.suburb, a.city_district, a.district, a.borough, a.quarter, a.neighbourhood,
    a.town, a.village, a.municipality, a.county, a.city,
  ].filter(Boolean);
  return parts[0] || '';
}

function createGeocode(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS geo_cache (
    cell TEXT PRIMARY KEY,
    label TEXT,
    ts INTEGER NOT NULL
  )`);
  const get = db.prepare('SELECT label, ts FROM geo_cache WHERE cell = ?');
  const put = db.prepare('INSERT INTO geo_cache (cell, label, ts) VALUES (?, ?, ?) ON CONFLICT(cell) DO UPDATE SET label = excluded.label, ts = excluded.ts');
  const prune = db.prepare('DELETE FROM geo_cache WHERE ts < ?');

  /**
   * Название района по координатам. Возвращает { label } или { label: null }.
   * Никогда не бросает: сеть — не повод ломать карту.
   */
  async function district(lat, lng) {
    if (!isFinite(lat) || !isFinite(lng)) return { label: null };
    const cell = cellKey(lat, lng);
    const hit = get.get(cell);
    if (hit && Date.now() - hit.ts < TTL_MS) return { label: hit.label, cached: true };

    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      const url = `${NOMINATIM}?format=jsonv2&zoom=14&accept-language=ru&lat=${lat.toFixed(4)}&lon=${lng.toFixed(4)}`;
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': UA, 'Accept-Language': 'ru' },
      });
      clearTimeout(timer);
      if (!res.ok) return { label: hit ? hit.label : null };
      const data = await res.json();
      const label = pickDistrict(data.address);
      if (label) {
        put.run(cell, label, Date.now());
        if (Math.random() < 0.05) prune.run(Date.now() - 30 * 24 * 3600e3);
      }
      return { label: label || (hit ? hit.label : null) };
    } catch (e) {
      // сеть/таймаут: отдаём прошлое значение, если было
      return { label: hit ? hit.label : null };
    }
  }

  return { district };
}

module.exports = { createGeocode, pickDistrict, cellKey };
