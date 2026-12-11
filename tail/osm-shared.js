/* «Хвост Рядом» — OpenStreetMap (Overpass): запрос и разбор ответа.
 *
 * Один и тот же файл работает и на сервере (tail/src/osm.js подключает его через
 * require), и в браузере (демо-версия без бэкенда спрашивает Overpass напрямую —
 * у него открыт CORS). Поэтому здесь нет ни DOM, ни Node-специфики.
 *
 * Наружу: TailOsm.query(lat, lng, radiusKm) — строка Overpass QL,
 *          TailOsm.parse(json) — нормализованные места,
 *          TailOsm.pick(list, opts) — обрезка по радиусу и расстоянию.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TailOsm = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* Что берём из OSM и во что превращаем. Ключи — теги OSM. */
  const SOURCES = [
    { type: 'vet', tags: [['amenity', 'veterinary']] },
    { type: 'shop', tags: [['shop', 'pet']] },
    { type: 'grooming', tags: [['shop', 'pet_grooming'], ['amenity', 'grooming']] },
    { type: 'dogpark', tags: [['leisure', 'dog_park']] },
    { type: 'park', tags: [['leisure', 'park']] },
  ];

  /** Overpass QL: только точки и площадки внутри радиуса, без лишних тегов. */
  function query(lat, lng, radiusKm) {
    const r = Math.round(Math.max(1, Math.min(50, Number(radiusKm) || 15)) * 1000);
    const around = `(around:${r},${Number(lat).toFixed(5)},${Number(lng).toFixed(5)})`;
    const parts = [];
    SOURCES.forEach((s) => {
      s.tags.forEach(([k, v]) => {
        parts.push(`node["${k}"="${v}"]${around};`);
        parts.push(`way["${k}"="${v}"]${around};`);
        if (k === 'leisure') return; // парки-отношения нужны, площадки — нет
        parts.push(`relation["${k}"="${v}"]${around};`);
      });
    });
    return `[out:json][timeout:20];(${parts.join('')});out center tags 200;`;
  }

  function metersBetween(lat1, lng1, lat2, lng2) {
    const R = 6371000, toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad, dLng = (lng2 - lng1) * toRad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  function typeOf(tags) {
    for (const s of SOURCES) {
      if (s.tags.some(([k, v]) => tags[k] === v)) return s.type;
    }
    return '';
  }

  function street(tags) {
    const parts = [];
    if (tags['addr:street']) parts.push(tags['addr:street']);
    if (tags['addr:housenumber']) parts.push(tags['addr:housenumber']);
    return parts.join(', ');
  }

  /* Часы OSM обычно в виде «Mo-Su 10:00-22:00» — переводим дни на русский,
     остальное оставляем как есть. Не поняли формат — оставляем строку целиком. */
  const DAYS = [['Mo', 'пн'], ['Tu', 'вт'], ['We', 'ср'], ['Th', 'чт'], ['Fr', 'пт'], ['Sa', 'сб'], ['Su', 'вс']];
  function opening(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^24\/7$/.test(s)) return 'круглосуточно';
    const m = s.match(/^(Mo-Su|Mo-Sa|Mo-Fr|Sa-Su|Mo|Tu|We|Th|Fr|Sa|Su)\s+(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
    if (m) {
      const days = m[1] === 'Mo-Su' ? 'ежедневно' : m[1] === 'Mo-Sa' ? 'пн–сб'
        : m[1] === 'Mo-Fr' ? 'пн–пт' : m[1] === 'Sa-Su' ? 'сб–вс'
          : (DAYS.find(d => d[0] === m[1]) || [, m[1]])[1];
      return days + ' ' + m[2] + '–' + m[3];
    }
    return s;
  }

  /** Один элемент Overpass → место в формате приложения (или null). */
  function toPlace(el, opts) {
    const tags = el && el.tags;
    if (!tags || !tags.name) return null;
    const type = typeOf(tags);
    if (!type) return null;
    /* Overpass отдаёт lon (не lng) у точек и center.lon у контуров —
       поддерживаем оба написания, чтобы не потерять координату молча. */
    const c = el.center || {};
    const lat = el.lat != null ? el.lat : c.lat;
    const lng = el.lon != null ? el.lon : (el.lng != null ? el.lng : c.lon);
    if (!isFinite(lat) || !isFinite(lng)) return null;
    if (!isFinite(lat) || !isFinite(lng)) return null;
    const o = opts || {};
    const streetLine = street(tags);
    const district = tags['addr:suburb'] || tags['addr:district'] || tags['addr:city'] || (o.cityName || '');
    const note = [
      type === 'vet' ? 'Ветеринарная клиника' : type === 'shop' ? 'Зоомагазин' : type === 'grooming' ? 'Груминг' : '',
      tags['dog'] === 'yes' ? 'с собаками можно' : '',
      tags['dog'] === 'no' ? 'с собаками нельзя' : '',
      tags.wheelchair === 'yes' ? 'доступно на коляске' : '',
    ].filter(Boolean).join(' · ');
    return {
      id: 'osm-' + type + '-' + el.type + el.id,
      type,
      src: 'osm',
      name: String(tags.name).slice(0, 120),
      address: (streetLine || tags['addr:place'] || 'адрес не указан') + (district ? ' · ' + district : ''),
      city: o.cityId || '',
      district,
      cityName: tags['addr:city'] || (o.cityName || ''),
      open: opening(tags.opening_hours),
      phone: tags.phone || tags['contact:phone'] || '',
      site: tags.website || tags['contact:website'] || '',
      note: note || (type === 'park' ? 'Парк по данным OpenStreetMap' : ''),
      fenced: tags.barrier === 'fence' || tags.fenced === 'yes' || undefined,
      lighting: tags.lit === 'yes' || undefined,
      lat, lng,
    };
  }

  /* Один объект может прийти дважды (точка и контур здания). Склеиваем по
     названию и близости, оставляя запись с адресом и часами. */
  function sameObject(a, b) {
    if (a.type !== b.type) return false;
    const name = x => String(x.name || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
    if (name(a) && name(a) === name(b) && metersBetween(a.lat, a.lng, b.lat, b.lng) < 200) return true;
    return metersBetween(a.lat, a.lng, b.lat, b.lng) < 25;
  }

  function parse(json, opts) {
    const out = [];
    const els = (json && json.elements) || [];
    for (const el of els) {
      const p = toPlace(el, opts);
      if (!p) continue;
      const hit = out.findIndex(x => sameObject(x, p));
      if (hit < 0) { out.push(p); continue; }
      const score = x => (x.address !== 'адрес не указан' ? 2 : 0) + (x.open ? 1 : 0) + (x.phone ? 1 : 0);
      if (score(p) > score(out[hit])) out[hit] = p;
    }
    return out;
  }

  /** Обрезка по радиусу (км), сортировка по расстоянию и лимит на тип. */
  function pick(list, opts) {
    const o = Object.assign({ lat: 0, lng: 0, radiusKm: 15, perType: 40 }, opts || {});
    const radius = o.radiusKm * 1000;
    const byType = {};
    return (list || [])
      .map(p => ({ ...p, _d: metersBetween(o.lat, o.lng, p.lat, p.lng) }))
      .filter(p => p._d <= radius)
      .sort((a, b) => a._d - b._d)
      .filter((p) => {
        byType[p.type] = (byType[p.type] || 0) + 1;
        return byType[p.type] <= o.perType;
      });
  }

  return { SOURCES, query, parse, pick, toPlace, opening, metersBetween };
});
