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
  /* bbox вокруг точки: по градусу широты ~111 км, по долготе — меньше,
     поэтому долготу делим на косинус широты (в Мурманске иначе «квадрат»
     оказался бы вдвое уже радиуса). */
  function bbox(lat, lng, radiusKm) {
    const dLat = Number(radiusKm) / 111;
    const dLng = dLat / Math.max(0.2, Math.cos(Number(lat) * Math.PI / 180));
    const f = (v) => v.toFixed(5);
    return [f(lat - dLat), f(lng - dLng), f(lat + dLat), f(lng + dLng)].join(',');
  }

  /* Предел одной выборки. Зеркало maps.mail.ru падает (504) и на around-поиске,
     и на bbox шире ~0.1° по широте, а маленькую рамку отдаёт мгновенно.
     Поэтому большой радиус режем на плитки и склеиваем ответы. */
  const TILE_DEG = 0.09;
  const MAX_TILES = 18;

  /* Плитки, покрывающие bbox вокруг точки. Одна плитка для обычного города —
     это один запрос; для 50 км их будет несколько. */
  function tiles(lat, lng, radiusKm) {
    const km = Math.max(1, Math.min(50, Number(radiusKm) || 15));
    const dLat = km / 111;
    const dLng = dLat / Math.max(0.2, Math.cos(Number(lat) * Math.PI / 180));
    const north = Number(lat) + dLat, south = Number(lat) - dLat;
    const west = Number(lng) - dLng, east = Number(lng) + dLng;
    /* Шаг не мельче TILE_DEG, но и не больше, чем нужно для MAX_TILES плиток:
       иначе радиус 50 км превратился бы в три сотни запросов к чужому сервису. */
    const h = north - south, w = east - west;
    let step = Math.max(TILE_DEG, Math.sqrt((h * w) / MAX_TILES));
    const count = (st) => Math.ceil(h / st - 1e-9) * Math.ceil(w / st - 1e-9);
    while (count(step) > MAX_TILES) step *= 1.15;
    const out = [];
    for (let la = south; la < north - 1e-9; la += step) {
      for (let lo = west; lo < east - 1e-9; lo += step) {
        out.push([
          la.toFixed(5), lo.toFixed(5),
          Math.min(la + step, north).toFixed(5),
          Math.min(lo + step, east).toFixed(5),
        ].join(','));
      }
    }
    return out.length ? out : [bbox(lat, lng, km)];
  }

  /* По скольку плиток объединяем в один запрос: 4 маленькие рамки зеркало
     переваривает, а десяток уже роняет. */
  const TILES_PER_QUERY = 4;

  /* Плитки, сгруппированные в запросы. Для радиуса 12 км это 4 запроса на тип
     вместо 15 — чужой сервис не надо заваливать пачкой. */
  function tileGroups(lat, lng, radiusKm) {
    const list = tiles(lat, lng, radiusKm);
    const groups = [];
    for (let i = 0; i < list.length; i += TILES_PER_QUERY) groups.push(list.slice(i, i + TILES_PER_QUERY));
    return groups;
  }

  /* Дома с номерами внутри той же рамки: нужны, чтобы подписать клиники без
     addr:* («около проспект Победы, 43»). Только точки — контуры зданий не
     нужны, их и так много. */
  function queryAddresses(lat, lng, radiusKm, box) {
    const boxes = (Array.isArray(box) ? box : [box]).filter(Boolean);
    if (!boxes.length) boxes.push(bbox(lat, lng, Math.max(1, Math.min(50, Number(radiusKm) || 15))));
    const parts = [];
    boxes.forEach((b) => {
      parts.push(`node["addr:housenumber"]["addr:street"](${b});`);
    });
    return `[out:json][timeout:20];(${parts.join('')});out 400;`;
  }

  /* Запрос по одному типу мест и одной рамке (или пачке рамок). Точный радиус
     всё равно отсекает pick(), поэтому bbox — только грубая рамка. */
  function queryOne(lat, lng, radiusKm, type, box) {
    const boxes = (Array.isArray(box) ? box : [box]).filter(Boolean);
    if (!boxes.length) boxes.push(bbox(lat, lng, Math.max(1, Math.min(50, Number(radiusKm) || 15))));
    const src = SOURCES.filter(s => !type || s.type === type);
    const parts = [];
    src.forEach((s) => {
      s.tags.forEach(([k, v]) => {
        boxes.forEach((b) => {
          parts.push(`node["${k}"="${v}"](${b});`);
          parts.push(`way["${k}"="${v}"](${b});`);
          if (k === 'leisure') return;
          parts.push(`relation["${k}"="${v}"](${b});`);
        });
      });
    });
    if (!parts.length) return '';
    return `[out:json][timeout:20];(${parts.join('')});out center 150;`;
  }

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

  /* Клиника в OSM часто стоит точкой посреди квартала без addr:* — адрес
     восстанавливаем по ближайшему дому с номером. Это честно: «рядом с домом
     таким-то», а не выдуманный точный адрес. Дома дальше 150 м не берём:
     через дорогу — это уже другой дом. */
  function nearAddress(place, houses) {
    if (!place || !isFinite(place.lat) || !isFinite(place.lng)) return null;
    let best = null;
    (houses || []).forEach((h) => {
      if (!h || !h.street || !h.house) return;
      if (!isFinite(h.lat) || !isFinite(h.lng)) return;
      const d = metersBetween(place.lat, place.lng, h.lat, h.lng);
      if (!best || d < best.d) best = { street: h.street, house: h.house, d };
    });
    if (!best || best.d > 150) return null;
    const where = `${best.street}, ${best.house}`;
    return {
      address: where,
      approx: true,
      distance: Math.round(best.d),
      label: best.d <= 60 ? `рядом с домом ${where}` : `около ${where}`,
    };
  }

  /* Дома из ответа Overpass: addr:street + addr:housenumber. Нужны только
     координаты и адрес, ничего больше. */
  function houses(json) {
    const out = [];
    ((json && json.elements) || []).forEach((el) => {
      const t = el.tags || {};
      const st = t['addr:street'];
      const hn = t['addr:housenumber'];
      if (!st || !hn) return;
      const c = el.center || {};
      const lat = el.lat != null ? el.lat : c.lat;
      const lng = el.lon != null ? el.lon : (el.lng != null ? el.lng : c.lon);
      if (!isFinite(lat) || !isFinite(lng)) return;
      out.push({ street: st, house: hn, lat, lng });
    });
    return out;
  }

  /* Часы OSM обычно в виде «Mo-Su 10:00-22:00» — переводим дни на русский.
     Правил бывает несколько («Mo-Fr 09:00-20:00; Sa-Su 10:00-19:00») —
     переводим каждое и склеиваем через запятую. Не поняли формат — оставляем
     строку целиком: лучше сырой OSM, чем выдуманные часы. */
  const DAYS = [['Mo', 'пн'], ['Tu', 'вт'], ['We', 'ср'], ['Th', 'чт'], ['Fr', 'пт'], ['Sa', 'сб'], ['Su', 'вс']];
  const RANGES = {
    'Mo-Su': 'ежедневно', 'Mo-Sa': 'пн–сб', 'Mo-Fr': 'пн–пт', 'Sa-Su': 'сб–вс',
    'Tu-Su': 'вт–вс', 'Mo,Tu,We,Th,Fr': 'пн–пт', 'Sa,Su': 'сб–вс',
  };
  function dayName(code) {
    return RANGES[code] || (DAYS.find(d => d[0] === code) || [, ''])[1];
  }
  function oneRule(rule) {
    // «09:00-21:00» без дней в OSM значит «каждый день»
    const bare = rule.match(/^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
    if (bare) return 'ежедневно ' + bare[1] + '–' + bare[2];
    const m = rule.match(/^([A-Za-z,\-]+)\s+(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
    if (!m) return '';
    const days = dayName(m[1]);
    if (!days) return '';
    return days + ' ' + m[2] + '–' + m[3];
  }
  function opening(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^24\/7$/.test(s) || /^Mo-Su 00:00-00:00$/.test(s)) return 'круглосуточно';
    const parts = s.split(';').map(x => x.trim()).filter(Boolean)
      // «Su off» — честнее сказать, что выходной, чем промолчать про вс
      .map((x) => {
        const off = x.match(/^([A-Za-z,\-]+)\s+off$/);
        if (off) { const d = dayName(off[1]); return d ? d + ' выходной' : ''; }
        return oneRule(x);
      });
    if (parts.length && parts.every(Boolean)) return parts.join(', ');
    return s;
  }

  /* Телефон из OSM бывает «+78125705659», «+7 812 5705659», «+7 (928) 600-86-35».
     Приводим к одному виду: +7 812 570-56-59. Не разобрали — оставляем как есть. */
  function phone(raw) {
    const first = String(raw || '').split(';')[0].trim();
    if (!first) return '';
    const digits = first.replace(/[^\d+]/g, '');
    let d = digits.replace(/^\+/, '');
    if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
    if (d.length !== 11 || !d.startsWith('7')) return first;
    const r = d.slice(1);
    return `+7 ${r.slice(0, 3)} ${r.slice(3, 6)}-${r.slice(6, 8)}-${r.slice(8, 10)}`;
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
      phone: phone(tags.phone || tags['contact:phone'] || tags['contact:mobile'] || ''),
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

  return { SOURCES, query, queryOne, bbox, tiles, tileGroups, queryAddresses, parse, pick, toPlace, opening, phone, metersBetween, nearAddress, houses };
});
