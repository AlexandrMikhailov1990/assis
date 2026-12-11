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
function endpoints() {
  // TAIL_OSM_ENDPOINTS=off — не ходить во внешнюю сеть (интеграционные тесты,
  // локальная разработка без интернета): справочник сразу берёт снимок
  if (String(process.env.TAIL_OSM_ENDPOINTS || '').toLowerCase() === 'off') return [];
  return [
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass-api.de/api/interpreter',
  ];
}
const ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];
const UA = 'TailNearby/1.0 (+https://tail-nearby-trafer1990.msk1.amvera.tech)';
const TTL_MS = 7 * 24 * 3600e3;
/* Ответ, в котором часть типов мест не пришла, живёт в кэше 15 минут:
   следующий заход попробует добрать пропущенное. */
const PARTIAL_TTL_MS = 15 * 60e3;

function safeParse(text) {
  try {
    const v = JSON.parse(text);
    // старый формат — просто массив мест
    return Array.isArray(v) ? { places: v, missing: [] } : v;
  } catch (e) { return null; }
}
const CELL = 0.05; // ≈5 км: в пределах ячейки набор клиник/парков один и тот же
const TIMEOUT_MS = 20000;

function cellKey(lat, lng, radiusKm) {
  const c = v => (Math.round(v / CELL) * CELL).toFixed(2);
  return `${c(lat)},${c(lng)},${Math.round(radiusKm)}`;
}

/* Общий бюджет на один город: даже если все зеркала «думают», справочник не
   должен ждать минуту. Что успели — то и показываем, остальное догрузится
   при следующем заходе (кэш в osm_cache). */
const BUDGET_MS = 30000;

function withDeadline(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('overpass: не успел за ' + Math.round(ms / 1000) + ' с (' + label + ')')), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function tryEndpoint(url, ql) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'User-Agent': UA, Accept: 'application/json' },
      body: ql,
    });
    if (!res.ok) throw new Error('overpass ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* Зеркала отвечают через раз: один запрос уходит в 504, следующий проходит.
   Поэтому два прохода по списку, а не один — иначе человек видел «нет связи»
   там, где данных полно. Второй проход начинаем с mail.ru: он ближе всех. */
async function fetchOverpass(ql) {
  let lastErr = null;
  const list = endpoints();
  if (!list.length) throw new Error('overpass выключен (TAIL_OSM_ENDPOINTS=off)');
  for (let pass = 0; pass < 2; pass += 1) {
    for (const url of list) {
      try {
        return await tryEndpoint(url, ql);
      } catch (e) {
        lastErr = e;
      }
    }
  }
  throw lastErr || new Error('overpass недоступен');
}

/* Один тип мест = один запрос, запросы идут параллельно. Часть зеркал может
   не ответить по отдельному типу — тогда список будет неполным, но не пустым:
   пустой справочник хуже, чем справочник без пары зоомагазинов. */
async function fetchEveryType(lat, lng, radiusKm) {
  const types = OSM.SOURCES.map(s => s.type);
  const started = Date.now();
  const answers = await Promise.allSettled(types.map((t) => {
    const left = Math.max(2000, BUDGET_MS - (Date.now() - started));
    return withDeadline(fetchOverpass(OSM.queryOne(lat, lng, radiusKm, t)), left, t);
  }));
  const elements = [];
  let firstErr = null;
  const missing = [];
  answers.forEach((a, i) => {
    if (a.status === 'fulfilled' && a.value && Array.isArray(a.value.elements)) {
      elements.push(...a.value.elements);
      /* Тип, по которому ничего не пришло, тоже считаем неполным: зеркало
         умеет отвечать 200 с пустым списком, пока данные не готовы, и тогда
         «клиники пропали» застряло бы в кэше на неделю. */
      if (!a.value.elements.length) missing.push(types[i]);
    } else {
      missing.push(types[i]);
      if (!firstErr) firstErr = (a.status === 'rejected' && a.reason) || new Error('overpass: пустой ответ');
    }
  });
  if (!elements.length) throw firstErr || new Error('overpass недоступен');
  // missing: типы, которые не пришли или пришли пустыми — кэш ненадолго
  return { elements, missing, error: firstErr };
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
    const hitData = hit ? safeParse(hit.payload) : null;
    const partialHit = hitData && hitData.missing && hitData.missing.length;
    const ttl = partialHit ? PARTIAL_TTL_MS : TTL_MS;
    if (hit && hitData && Date.now() - hit.ts < ttl) {
      return {
        places: hitData.places || [],
        available: true,
        cached: true,
        partial: !!partialHit,
        missing: hitData.missing || [],
      };
    }
    try {
      const json = await fetchEveryType(lat, lng, radius);
      const parsed = OSM.pick(OSM.parse(json, { cityId: o.cityId || '', cityName: o.cityName || '' }), {
        lat, lng, radiusKm: radius, perType: 40,
      });
      /* Частичный ответ (какой-то тип не успел) кэшируем ненадолго: иначе
         «клиники не пришли» висело бы в справочнике неделю — ровно так и
         вышло с Иркутском, где пришли одни парки. */
      const partial = json.missing && json.missing.length;
      put.run(cell, JSON.stringify({ places: parsed, missing: json.missing || [] }), Date.now());
      if (Math.random() < 0.05) prune.run(Date.now() - 30 * 24 * 3600e3);
      return {
        places: parsed,
        available: true,
        cached: false,
        partial: !!partial,
        missing: json.missing || [],
      };
    } catch (e) {
      // сеть/таймаут: отдаём прошлый ответ, если он был
      if (hitData) return { places: hitData.places || [], available: true, cached: true, stale: true, missing: hitData.missing || [] };
      return { places: [], available: false, error: e && e.message };
    }
  }

  return { places };
}

module.exports = { createOsm, cellKey, ENDPOINTS, endpoints };
