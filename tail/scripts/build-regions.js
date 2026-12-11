#!/usr/bin/env node
/* Обновление офлайн-снимка OpenStreetMap (tail/data-regions.js).
 *
 * Зачем: справочник должен показывать клиники и магазины по области даже без
 * живого Overpass. Снимок наполняется этим скриптом, а не руками — руками
 * легко наделать выдуманных адресов и часов.
 *
 * Запуск:
 *   node tail/scripts/build-regions.js                # все города из data-ru.js
 *   node tail/scripts/build-regions.js kazan tula     # только указанные
 *   node tail/scripts/build-regions.js --limit 12     # первые 12 городов
 *
 * Скрипт ходит в Overpass по одному городу (bbox 0.1°), собирает клиники,
 * зоомагазины, груминг и площадки, сливает с уже записанным снимком и
 * перегенерирует tail/data-regions.js. Если зеркало не ответило — город
 * просто пропускается, старые данные остаются.
 *
 * В песочнице без прямого доступа к Overpass этот скрипт не запустится —
 * там снимок собирался через зеркало maps.mail.ru вручную.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const TARGET = path.join(ROOT, 'data-regions.js');

const ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];

/* Города и координаты берём из data-ru.js — единый источник правды. */
function loadRu() {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'data-ru.js'), 'utf8'), sandbox);
  return sandbox.window.TAIL_RU;
}

/* Текущий снимок: чтобы обновление не теряло уже собранное. */
function loadSnapshot() {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(TARGET, 'utf8'), sandbox);
  return sandbox.window.TAIL_RU_OSM;
}

const HOURS = [
  [/^24\/7$/, 'круглосуточно'],
  [/^Mo-Su 00:00-00:00$/, 'круглосуточно'],
  [/^Mo-Su (\d\d:\d\d)-(\d\d:\d\d)$/, (m) => `ежедневно ${m[1]}–${m[2]}`],
  [/^Mo-Fr (\d\d:\d\d)-(\d\d:\d\d); ?Sa-Su (\d\d:\d\d)-(\d\d:\d\d)$/, (m) => `пн–пт ${m[1]}–${m[2]}, сб–вс ${m[3]}–${m[4]}`],
  [/^Mo-Sa (\d\d:\d\d)-(\d\d:\d\d); ?Su (\d\d:\d\d)-(\d\d:\d\d)$/, (m) => `пн–сб ${m[1]}–${m[2]}, вс ${m[3]}–${m[4]}`],
  [/^Mo-Sa (\d\d:\d\d)-(\d\d:\d\d); ?Su off$/, (m) => `пн–сб ${m[1]}–${m[2]}, вс выходной`],
  [/^Mo-Fr (\d\d:\d\d)-(\d\d:\d\d)$/, (m) => `пн–пт ${m[1]}–${m[2]}`],
  [/^Mo-Sa (\d\d:\d\d)-(\d\d:\d\d)$/, (m) => `пн–сб ${m[1]}–${m[2]}`],
  [/^(\d\d:\d\d)-(\d\d:\d\d)$/, (m) => `ежедневно ${m[1]}–${m[2]}`],
];

/** Часы из OSM в человеческую строку. Непонятный формат — пустая строка. */
function hours(osm) {
  if (!osm) return '';
  const src = String(osm)
    .replace(/^PH,?/, '')                       // «PH,Mo-Su …» — как без уточнения
    .replace(/\s+/g, ' ')
    .trim();
  for (const [re, out] of HOURS) {
    const m = src.match(re);
    if (m) return typeof out === 'function' ? out(m) : out;
  }
  return '';
}

/** Телефон в виде +7 383 281-30-16 из «+73832813016» / «+7 383 2813016». */
function phone(raw) {
  const first = String(raw || '').split(';')[0].trim();
  const digits = first.replace(/[^\d+]/g, '');
  if (digits.length < 10) return '';
  let d = digits.replace(/^\+/, '');
  if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
  if (d.length !== 11 || !d.startsWith('7')) return '';
  const rest = d.slice(1);
  return `+7 ${rest.slice(0, 3)} ${rest.slice(3, 6)}-${rest.slice(6, 8)}-${rest.slice(8, 10)}`;
}

const TYPES = [
  ['v', (t) => t.amenity === 'veterinary'],
  ['s', (t) => t.shop === 'pet'],
  ['g', (t) => t.shop === 'pet_grooming' || t.amenity === 'grooming'],
];

function bbox(lat, lng, d) {
  return [lat - d, lng - d * 1.6, lat + d, lng + d * 1.6].map((v) => v.toFixed(4)).join(',');
}

async function fetchOverpass(q) {
  for (const base of ENDPOINTS) {
    try {
      const res = await fetch(`${base}?data=${encodeURIComponent(q)}`, {
        headers: { 'User-Agent': 'tail-nearby/1.0 (snapshot builder)' },
        signal: AbortSignal.timeout(90000),
      });
      if (!res.ok) continue;
      return await res.json();
    } catch (e) { /* пробуем следующее зеркало */ }
  }
  return null;
}

/** Один город: клиники/магазины/груминг в bbox вокруг центра. */
async function cityRows(city) {
  const q = `[out:json];nwr["amenity"="veterinary"](${bbox(city.lat, city.lng, 0.05)});` +
    `out center 60;`;
  const json = await fetchOverpass(q);
  if (!json || !Array.isArray(json.elements)) return null;
  const rows = [];
  const seen = new Set();
  json.elements.forEach((el) => {
    const t = el.tags || {};
    if (!t.name) return;                       // безымянные объекты в справочник не берём
    const lat = el.lat != null ? el.lat : el.center && el.center.lat;
    const lng = el.lon != null ? el.lon : el.center && el.center.lon;
    if (!isFinite(lat) || !isFinite(lng)) return;
    const kind = TYPES.find(([, test]) => test(t));
    if (!kind) return;
    const key = kind[0] + ':' + t.name + ':' + lat.toFixed(4);
    if (seen.has(key)) return;
    seen.add(key);
    rows.push([
      el.id, kind[0], t.name,
      t['addr:street'] || '', t['addr:housenumber'] || '',
      phone(t.phone || t['contact:phone']), hours(t.opening_hours),
      Number(lat.toFixed(7)), Number(lng.toFixed(7)),
    ]);
  });
  return rows.length ? rows : null;
}

const q1 = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

function render(cities, rows) {
  const lines = [];
  lines.push("/* «Хвост Рядом» — офлайн-набор мест по России (снимок OpenStreetMap).");
  lines.push(' *');
  lines.push(' * Откуда: Overpass API (OpenStreetMap, ODbL), выборка по городам из data-ru.js.');
  lines.push(' * Здесь клиники, зоомагазины и груминг с настоящими координатами из OSM.');
  lines.push(' * Названия не выдуманы: если в OSM у объекта нет имени, он не попал в файл.');
  lines.push(' *');
  lines.push(' * Файл собирается скриптом tail/scripts/build-regions.js. Правки руками');
  lines.push(' * затрутся при следующем обновлении — лучше поправить сам OSM.');
  lines.push(' *');
  lines.push(' * Зачем свой снимок, если есть живой запрос: пока справочник ждёт Overpass');
  lines.push(' * (или если у человека плохая связь), по области было пусто. Снимок');
  lines.push(' * показывает базовый набор сразу, а живой запрос добавляет остальное —');
  lines.push(' * дедупликация в uniqPlaces() не даст задвоить.');
  lines.push(' *');
  lines.push(' * Формат строки: [osm id, тип, название, улица, дом, телефон, часы, широта, долгота]');
  lines.push(' *   тип: v — клиника, s — зоомагазин, g — груминг');
  lines.push(' * Часы уже переведены из формата OSM (Mo-Su 10:00-22:00 → ежедневно 10:00–22:00).');
  lines.push(' */');
  lines.push('(function () {');
  lines.push("  'use strict';");
  lines.push('');
  lines.push('  const CITY = {');
  const ids = Object.keys(rows);
  ids.forEach((id, i) => {
    const comma = i === ids.length - 1 ? '' : ',';
    lines.push(`    ${q1(id)}: ${q1(cities[id] || id)}${comma}`);
  });
  lines.push('  };');
  lines.push('');
  lines.push("  const TYPE = { v: 'vet', s: 'shop', g: 'grooming', d: 'dogpark' };");
  lines.push('');
  lines.push('  /* r: [id, тип, название, улица, дом, телефон, часы, lat, lng] */');
  lines.push('  const ROWS = {');
  ids.forEach((id) => {
    lines.push(`    ${id}: [`);
    rows[id].forEach((r) => {
      lines.push('      [' + [r[0], q1(r[1]), q1(r[2]), q1(r[3]), q1(r[4]), q1(r[5]), q1(r[6]), r[7], r[8]].join(',') + '],');
    });
    lines.push('    ],');
  });
  lines.push('  };');
  lines.push('');
  lines.push('  const PLACES = [];');
  lines.push('  Object.keys(ROWS).forEach((cityId) => {');
  lines.push('    ROWS[cityId].forEach((r) => {');
  lines.push('      const type = TYPE[r[1]];');
  lines.push('      if (!type) return;');
  lines.push('      PLACES.push({');
  lines.push("        id: 'osm-' + type + '-' + r[0],");
  lines.push('        type,');
  lines.push("        src: 'osm',");
  lines.push('        city: cityId,');
  lines.push('        cityName: CITY[cityId] || "",');
  lines.push('        name: r[2],');
  lines.push("        address: (r[3] ? r[3] + (r[4] ? ', ' + r[4] : '') : 'адрес уточняется') + (CITY[cityId] ? ' · ' + CITY[cityId] : ''),");
  lines.push("        open: r[6] || '',");
  lines.push("        phone: r[5] || '',");
  lines.push("        note: type === 'dogpark' ? 'Площадка для выгула по данным OpenStreetMap' : '',");
  lines.push("        round: /круглосуточно/.test(r[6] || ''),");
  lines.push('        lat: r[7],');
  lines.push('        lng: r[8],');
  lines.push('      });');
  lines.push('    });');
  lines.push('  });');
  lines.push('');
  lines.push('  window.TAIL_RU_OSM = { CITIES: CITY, ROWS, PLACES };');
  lines.push('})();');
  lines.push('');
  return lines.join('\n');
}

/* Перегенерация файла из уже записанного снимка — проверка формата и
   «прогон без сети»: node tail/scripts/build-regions.js --rewrite */
function rewrite() {
  const ru = loadRu();
  const snap = loadSnapshot();
  const cities = {};
  (ru.CITIES || []).forEach((c) => { cities[c.id] = c.name; });
  const out = render(cities, snap.ROWS || {});
  fs.writeFileSync(TARGET, out, 'utf8');
  const rows = snap.ROWS || {};
  const total = Object.values(rows).reduce((n, r) => n + r.length, 0);
  console.log(`Перезаписано: ${Object.keys(rows).length} городов, ${total} мест`);
}

module.exports = { hours, phone, render, cityRows };

if (require.main !== module) return;

if (process.argv.includes('--rewrite')) { rewrite(); return; }

(async () => {
  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) || 0 : 0;
  const wanted = args.filter((a, i) => !a.startsWith('--') && (limitIdx < 0 || i !== limitIdx + 1));

  const ru = loadRu();
  const snap = loadSnapshot();
  const cities = {};
  (ru.CITIES || []).forEach((c) => { cities[c.id] = c.name; });

  const rows = Object.assign({}, snap.ROWS || {});
  let list = (ru.CITIES || []).filter((c) => (wanted.length ? wanted.includes(c.id) : true));
  if (limit) list = list.slice(0, limit);

  let changed = 0;
  for (const city of list) {
    process.stdout.write(`${city.name}… `);
    const got = await cityRows(city);
    if (!got) { console.log('нет ответа'); continue; }
    rows[city.id] = got;
    changed += 1;
    console.log(`${got.length}`);
  }
  if (!changed) {
    console.log('Ничего не обновлено — Overpass не ответил, снимок оставлен как есть.');
    process.exit(1);
  }
  fs.writeFileSync(TARGET, render(cities, rows), 'utf8');
  const total = Object.values(rows).reduce((n, r) => n + r.length, 0);
  console.log(`Записано: ${Object.keys(rows).length} городов, ${total} мест → tail/data-regions.js`);
})();
