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
/* Пустой тип, подтверждённый повтором (площадок для собак в городе нет),
   не ошибка: ответ кэшируем на 3 часа, без подписи «часть мест догружается».
   Через 3 часа переспросим — вдруг сообщество добавило объекты. */
const EMPTY_TTL_MS = 3 * 3600e3;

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

/* Сколько запросов к чужому сервису держим одновременно. Зеркало maps.mail.ru
   обрывает соединение, если заваливать его пачкой, а десять параллельных
   маленьких рамок держит спокойно. */
const PARALLEL = 6;

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/* Один тип мест = один запрос на плитку, плитки идут с ограничением
   параллельности. Часть зеркал может не ответить — тогда список будет
   неполным, но не пустым: пустой справочник хуже, чем справочник без пары
   зоомагазинов.

   Возвращает { elements, missing, empty, error }:
   - missing — по типу не ответила хоть одна плитка: ответ точно неполный;
   - empty — по типу ответили, но мест нет (или они кончились): в городе их
     просто нет, это не ошибка. */
async function fetchEveryType(lat, lng, radiusKm) {
  const types = OSM.SOURCES.map(s => s.type);
  const groups = OSM.tileGroups(lat, lng, radiusKm);
  const started = Date.now();
  /* Порядок — плитка за плиткой: если бюджет кончится на второй плите,
     у каждого типа уже будет хоть что-то из центральной. */
  const jobs = [];
  groups.forEach((g) => { types.forEach((t) => jobs.push([t, g])); });
  const ask = (t, b) => {
    const left = Math.max(2000, BUDGET_MS - (Date.now() - started));
    return withDeadline(fetchOverpass(OSM.queryOne(lat, lng, radiusKm, t, b)), left, t)
      .then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
  };
  /* Дома для адресов спрашиваем ПАРАЛЛЕЛЬНО с местами: если ждать все типы и
     потом просить дома, бюджет уже кончился и адреса не приходят вовсе. */
  /* Дома нужны по всему городу, а не по первой группе плиток: иначе адреса
     достанутся только объектам в одном углу. Запрашиваем по группам, но
     не больше четырёх сразу. */
  let near = [];
  const housesPromise = mapLimit(groups, 4, (g) => withDeadline(
    fetchOverpass(OSM.queryAddresses(lat, lng, radiusKm, g)), BUDGET_MS, 'houses',
  ).then((v) => OSM.houses(v), () => []))
    .then((parts) => { near = [].concat(...parts); }, () => { /* без адресов, но справочник живой */ });

  const answers = await mapLimit(jobs, PARALLEL, ([t, b]) => ask(t, b));

  /* Группа из четырёх плиток — это четверть города. Если такая пачка упала
     (зеркало всё-таки не тянет несколько рамок), переспрашиваем плитки по
     одной: четыре маленьких запроса лучше, чем целая окраина без клиник.
     Группа считается ответившей, только если ответили все её плитки. */
  const tileOk = new Map();
  jobs.forEach(([t, b], i) => {
    const a = answers[i];
    if (a && a.ok && a.v && Array.isArray(a.v.elements)) tileOk.set(t + '|' + i, a.v.elements);
  });
  const retry = [];
  jobs.forEach(([t, b], i) => {
    if (tileOk.has(t + '|' + i) || !Array.isArray(b) || b.length < 2) return;
    b.forEach(tile => retry.push([t, i, tile]));
  });
  if (retry.length) {
    const again = await mapLimit(retry, 4, ([t, , tile]) => ask(t, tile));
    const byGroup = new Map();
    again.forEach((a, k) => {
      const [t, gi] = retry[k];
      if (!byGroup.has(gi)) byGroup.set(gi, { els: [], ok: 0, total: 0 });
      const box = byGroup.get(gi);
      box.total += 1;
      if (a && a.ok && a.v && Array.isArray(a.v.elements)) {
        box.ok += 1;
        box.els.push(...a.v.elements);
      }
    });
    byGroup.forEach((box, gi) => {
      if (!box.ok) return;                       // вся пачка плиток молчит
      answers[gi] = { ok: true, v: { elements: box.els } };
      // часть плиток группы так и не ответила — тип всё равно неполный
      if (box.ok < box.total) answers[gi].incomplete = true;
    });
  }

  const elements = [];
  const got = {};
  const answered = {};
  const failed = {};
  let firstErr = null;
  jobs.forEach(([t], i) => {
    const a = answers[i];
    if (a && a.ok && a.v && Array.isArray(a.v.elements)) {
      elements.push(...a.v.elements);
      answered[t] = (answered[t] || 0) + 1;
      got[t] = (got[t] || 0) + a.v.elements.length;
    } else {
      failed[t] = (failed[t] || 0) + 1;
      if (!firstErr) firstErr = (a && a.e) || new Error('overpass: пустой ответ');
    }
    if (a && a.incomplete) failed[t] = (failed[t] || 0) + 1;
  });

  /* Тип ответил, но ни одного элемента не нашлось — возможно, зеркало отдало
     пустой список раньше времени. Перепроверяем один раз, центральной плиткой. */
  const silent = types.filter(t => answered[t] && !failed[t] && !got[t]);
  const empty = [];
  await mapLimit(silent, 3, async (t) => {
    const a = await ask(t, groups[0]);
    if (a.ok && a.v && Array.isArray(a.v.elements) && a.v.elements.length) {
      elements.push(...a.v.elements);
      return;
    }
    if (a.ok) empty.push(t);
    else { failed[t] = 1; if (!firstErr) firstErr = a.e; }
  });

  /* Тип неполный, если по нему не пришло ни одного элемента или хоть одна
     плитка не ответила: иначе «клиники пропали» застряло бы в кэше на неделю. */
  const missing = types.filter(t => !answered[t] || failed[t]);
  if (!elements.length) throw firstErr || new Error('overpass недоступен');
  await housesPromise;
  return { elements, missing, empty, near, error: firstErr };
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
    const emptyHit = hitData && hitData.empty && hitData.empty.length;
    const ttl = partialHit ? PARTIAL_TTL_MS : (emptyHit ? EMPTY_TTL_MS : TTL_MS);
    if (hit && hitData && Date.now() - hit.ts < ttl) {
      return {
        places: hitData.places || [],
        available: true,
        cached: true,
        partial: !!partialHit,
        missing: hitData.missing || [],
        empty: hitData.empty || [],
      };
    }
    try {
      const json = await fetchEveryType(lat, lng, radius);
      /* Клиники без addr:* подписываем ближайшим домом: «около проспект
         Победы, 43» честнее, чем «адрес уточняется» при наличии координат. */
      const housesNear = json.near || [];
      let approxHit = 0;
      const parsed = OSM.pick(OSM.parse(json, { cityId: o.cityId || '', cityName: o.cityName || '' }), {
        lat, lng, radiusKm: radius, perType: 40,
      }).map((p) => {
        if (!/^адрес не указан/.test(p.address)) return p;
        const near = housesNear.length ? OSM.nearAddress(p, housesNear) : null;
        if (!near) return p;
        approxHit += 1;
        // расстояние до дома нужно только для отладки — наружу не отдаём
        return { ...p, address: near.address, addrApprox: true };
      });
      /* Частичный ответ (какой-то тип не успел) кэшируем ненадолго: иначе
         «клиники не пришли» висело бы в справочнике неделю — ровно так и
         вышло с Иркутском, где пришли одни парки. */
      const partial = !!(json.missing && json.missing.length);
      put.run(cell, JSON.stringify({ places: parsed, missing: json.missing || [], empty: json.empty || [] }), Date.now());
      if (process.env.TAIL_DEBUG_OSM) console.log('[osm] approx-адресов:', approxHit, 'из', parsed.length);
      if (Math.random() < 0.05) prune.run(Date.now() - 30 * 24 * 3600e3);
      return {
        places: parsed,
        available: true,
        cached: false,
        partial,
        missing: json.missing || [],
        empty: json.empty || [],
      };
    } catch (e) {
      // сеть/таймаут: отдаём прошлый ответ, если он был
      if (hitData) return { places: hitData.places || [], available: true, cached: true, stale: true, partial: !!(hitData.missing || []).length, missing: hitData.missing || [] };
      return { places: [], available: false, error: e && e.message };
    }
  }

  return { places };
}

module.exports = { createOsm, cellKey, ENDPOINTS, endpoints };
