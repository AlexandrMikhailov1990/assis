/* «Хвост Рядом» — демо-логика MVP.
   Данные хранятся локально (localStorage). В боевой версии: NestJS + PostGIS + Redis,
   гео-запросы «кто рядом» через Redis GEO, метки анонимны, точные координаты не публикуются. */
(function () {
  'use strict';

  if (!window.TAIL_DATA || !window.TailMap) {
    const fb = document.getElementById('map-fallback');
    if (fb) {
      fb.classList.add('on');
      fb.innerHTML = '<em>🐾</em><div>Не загрузился движок приложения.<br>Проверьте связь и обновите страницу.</div><button class="btn-ghost" onclick="location.reload()">Обновить</button>';
    }
    return;
  }

  const D = window.TAIL_DATA;
  const M = window.TailMap;
  const KEY = 'tail-nearby-v1';
  const HOUR = 3600e3, DAY = 86400e3;
  const BUILD = '2026-12-13.28';

  /* ---------------- Россия: города и точка отсчёта ----------------
   * Раньше без геолокации приложение считало всё от «демо-района» в
   * Хамовниках — за пределами Москвы это давало «≈ 700 км» до ближайшей
   * клиники. Теперь точки отсчёта две: реальные координаты, когда геолокация
   * разрешена, и выбранный город, когда нет. Демо-района нет вовсе.
   */
  const RU = window.TAIL_RU || { CITIES: [{ id: 'moscow', name: 'Москва', region: 'Москва', lat: 55.7558, lng: 37.6173, radius: 30 }], REGION_PARKS: [] };
  const CITIES = RU.CITIES;
  const CITY_KEY = 'tail-city-v1';
  function cityById(id) { return CITIES.find(c => c.id === id) || CITIES[0]; }
  /* Выбранный город: последний выбор или Москва — как и было по умолчанию. */
  const CITY = { id: 'moscow' };
  try { const saved = localStorage.getItem(CITY_KEY); if (saved && cityById(saved).id === saved) CITY.id = saved; } catch { /* приватный режим */ }
  /* Точка отсчёта: настоящие координаты или центр выбранного города. */
  const USER = { lat: cityById(CITY.id).lat, lng: cityById(CITY.id).lng };
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];
  const fmt = n => n.toFixed(2).replace('.', ',');

  function cityName() { return cityById(CITY.id).name; }
  /** Точка, от которой считаются расстояния и списки «рядом». */
  function originPoint() {
    return GEO.real ? USER : { lat: cityById(CITY.id).lat, lng: cityById(CITY.id).lng };
  }
  function inCity(p, city) {
    if (!p || !isFinite(p.lat) || !isFinite(p.lng)) return false;
    const c = city || cityById(CITY.id);
    const radius = (c.radius || 20) * 1000;
    return M.metersBetween(c.lat, c.lng, p.lat, p.lng) <= radius;
  }
  /** Радиус, в котором показываем офлайн-каталог: вокруг вас или города. */
  function originRadiusM() {
    return (GEO.real ? 40 : (cityById(CITY.id).radius || 20)) * 1000;
  }
  /* Офлайн-каталог Москвы не должен всплывать в Казани: «Ветклиника
     Хамовники» за 800 км — не «рядом». Региональные парки берём по id города. */
  function nearOrigin(p) {
    if (!p || !isFinite(p.lat) || !isFinite(p.lng)) return false;
    const f = originPoint();
    return M.metersBetween(f.lat, f.lng, p.lat, p.lng) <= originRadiusM();
  }
  function catalog(list) { return list.filter(nearOrigin); }
  function setCity(id, opts) {
    const city = cityById(id);
    CITY.id = city.id;
    try { localStorage.setItem(CITY_KEY, city.id); } catch { /* приватный режим */ }
    if (!GEO.real) { USER.lat = city.lat; USER.lng = city.lng; }
    osmPlaces = [];
    osmState.loaded = false;
    osmState.error = '';
    if (!GEO.real) {
      map.centerOn(city.lat, city.lng, map.zoom || 15);
      map.setData({ user: { lat: city.lat, lng: city.lng } });
      map.draw();
    }
    try { syncMap(); } catch (e) {}
    try { renderGuide(); } catch (e) {}
    try { fitPlaces('all'); } catch (e) {}
    renderCityChip();
    loadOsmPlaces({ force: true });
    if (!(opts && opts.silent)) {
      toast(`Город: ${city.name} — расстояния от его центра`, { icon: 'pin', stack: '#toast-stack-guide', time: 3200 });
    }
  }
  function renderCityChip() {
    const city = cityById(CITY.id);
    $$('[data-city-name]').forEach(el => { el.textContent = city.name; });
    const note = $('#guide-city-note');
    if (note) {
      note.textContent = GEO.real
        ? 'Расстояния — от вас'
        : 'Геолокация выключена: считаем от центра города';
      note.classList.toggle('city-note-geo', GEO.real);
    }
  }

  /* ---------------- места из OpenStreetMap ----------------
   * Офлайн-каталог (data.js, data-ru.js) знает Москву и крупные парки страны.
   * Всё остальное — клиники, магазины, груминг, площадки — приходит из OSM
   * вокруг выбранного города либо вокруг человека, если геолокация включена.
   * Загрузка асинхронная: справочник рисуется сразу без неё, а когда места
   * пришли — тихо перерисовывается (renderGuide) и на карте.
   */
  let osmPlaces = [];
  const osmState = { loading: false, loaded: false, error: '', at: 0, partial: false };

  function osmFocus() {
    if (GEO.real) {
      const city = nearestCity(USER.lat, USER.lng);
      return { lat: USER.lat, lng: USER.lng, radius: 8, city: city || null };
    }
    const city = cityById(CITY.id);
    return { lat: city.lat, lng: city.lng, radius: city.radius || 20, city };
  }
  /** Ближайший город из списка — чтобы подписать, где мы (и в каком регионе). */
  function nearestCity(lat, lng) {
    let best = null, bestD = Infinity;
    CITIES.forEach((c) => {
      const d = M.metersBetween(lat, lng, c.lat, c.lng);
      if (d < bestD) { bestD = d; best = c; }
    });
    return best && bestD < 120 * 1000 ? best : null;
  }
  function loadOsmPlaces(opts) {
    const o = opts || {};
    if (osmState.loading) return Promise.resolve(osmPlaces);
    if (osmState.loaded && !o.force) return Promise.resolve(osmPlaces);
    if (!window.TailApi || !window.TailApi.placesNear) return Promise.resolve(osmPlaces);
    const f = osmFocus();
    osmState.loading = true;
    osmState.error = '';
    renderOsmNote();
    return window.TailApi.placesNear({
      lat: f.lat, lng: f.lng, radius: f.radius,
      cityId: f.city ? f.city.id : '', cityName: f.city ? f.city.name : '',
      force: !!o.force,
    }).then((res) => {
      osmPlaces = (res && res.places) || [];
      osmState.loaded = true;
      osmState.at = Date.now();
      /* Часть типов не пришла (зеркало не успело) — это не ошибка связи, но и
         кэшировать такой ответ надолго нельзя: в следующий заход доберём. */
      osmState.partial = !!(res && res.partial);
      if (res && res.available === false) osmState.error = 'нет связи с OpenStreetMap';
      osmState.loading = false;
      renderOsmNote();
      try { renderGuide(); } catch (e) {}
      try { syncMap(); } catch (e) {}
      try { map.draw(); } catch (e) {}
      return osmPlaces;
    }).catch(() => {
      osmState.loading = false;
      osmState.loaded = true;
      osmState.error = 'нет связи с OpenStreetMap';
      renderOsmNote();
      return osmPlaces;
    });
  }
  /** Подпись под справочником: откуда места и чего не хватает. */
  function renderOsmNote() {
    const boxes = ['#osm-note', '#osm-note-clinics'].map(sel => $(sel)).filter(Boolean);
    if (!boxes.length) return;
    const n = osmPlaces.length;
    const vets = osmPlaces.filter(p => p.type === 'vet').length;
    const base = regionOsmPlaces().length;
    let text, cls = 'data-note osm-note';
    if (osmState.loading) {
      text = base
        ? `Показываем ${base} ${placesWord(base)} из сохранённого набора OpenStreetMap, ищем ещё…`
        : 'Ищем клиники, магазины и площадки рядом в OpenStreetMap…';
    } else if (osmState.error) {
      text = base
        ? `${base} ${placesWord(base)} из сохранённого набора OpenStreetMap · живые данные сейчас не пришли, проверьте связь`
        : `OpenStreetMap не ответил (${osmState.error}) — показываем основной каталог. Проверьте связь и обновите.`;
      cls += ' warn';
    } else if (n) {
      const tail = osmState.partial
        ? 'данные сообщества, часть мест ещё догружается — обновите чуть позже'
        : 'данные сообщества, уточняйте часы и адрес';
      text = GEO.real
        ? `Ещё ${n} ${placesWord(n)} из OpenStreetMap вокруг вас, клиник ${vets} · ${tail}`
        : `Ещё ${n} ${placesWord(n)} из OpenStreetMap в городе «${cityName()}», клиник ${vets} · ${tail}`;
    } else if (base) {
      const tail = 'данные сообщества, уточняйте часы и адрес';
      text = `Сохранённый набор OpenStreetMap: ${base} ${placesWord(base)} в городе «${cityName()}», клиник ${regionOsmPlaces().filter(p => p.type === 'vet').length} · ${tail}`;
    } else {
      text = `Каталог городов: Москва и крупные парки страны. Клиники и магазины подтягиваются из OpenStreetMap, когда есть связь.`;
    }
    boxes.forEach((box) => { box.textContent = text; box.className = cls; });
  }
  /** Места, догруженные из OSM, — в общий список справочника и карты. */
  function osmAll() {
    return osmPlaces.map(p => ({ ...p, type: p.type, src: 'osm' }));
  }
  /* Снимок OpenStreetMap по городам (data-regions.js): базовый набор клиник,
     магазинов и площадок, который виден сразу, не дожидаясь живого Overpass.
     Показываем только объекты выбранного города, иначе в Казани всплывали бы
     клиники Питера. */
  function regionOsmPlaces() {
    const all = (window.TAIL_RU_OSM && window.TAIL_RU_OSM.PLACES) || [];
    if (!all.length) return [];
    // без геолокации — только выбранный город (в Казани не нужны клиники
    // Питера); с геолокацией — всё, что в радиусе вокруг человека, даже если
    // город в списке другой (приехал в Омск, а в настройках осталась Казань)
    if (!GEO.real) {
      const id = CITY.id;
      return all.filter(p => p.city === id);
    }
    const f = originPoint();
    const radius = originRadiusM();
    return all.filter(p => M.metersBetween(f.lat, f.lng, p.lat, p.lng) <= radius);
  }
  function regionParks() {
    return (RU.REGION_PARKS || []).map(p => ({ ...p, type: 'park', kind: 'park', src: 'region' }));
  }
  /* Парки страны — только те, что рядом с точкой отсчёта: иначе в Казани
     висел бы калининградский «Парк Юность» за 2000 км. */
  function nearRegionParks() {
    const f = originPoint();
    const radius = originRadiusM();
    return regionParks().filter(p => M.metersBetween(f.lat, f.lng, p.lat, p.lng) <= radius);
  }


  /* ---------------- геолокация ---------------- */
  const GEO = { real: false, status: 'idle', accuracy: null, at: 0, watchId: null, error: '', zone: '', presenceAt: 0 };

  const geoFmt = (v) => v.toFixed(5).replace('.', ',');

  /*
   * PLACE — только район для карточки места. В шапке карты места нет:
   * по IP и грубому GPS он определялся неверно, а координаты в приветствии
   * выглядели как ошибка приложения.
   */
  const PLACE = { district: '', at: 0, asked: false, cell: '', pending: null };

  /** Район по координатам: кэш на ~1 км ячейку, не чаще раза в 15 минут. */
  function refreshPlace(lat, lng, opts) {
    const o = Object.assign({ force: false }, opts || {});
    const cell = lat.toFixed(2) + ',' + lng.toFixed(2);
    if (!o.force && PLACE.district && cell === PLACE.cell && Date.now() - PLACE.at < 15 * 60e3) return Promise.resolve(PLACE.district);
    if (!o.force && PLACE.pending && cell === PLACE.cell) return PLACE.pending;
    PLACE.cell = cell;
    PLACE.at = Date.now();
    if (!window.TailApi || !window.TailApi.district) { PLACE.district = ''; return Promise.resolve(''); }
    PLACE.pending = window.TailApi.district(lat, lng)
      .then(res => {
        PLACE.district = res && res.district ? res.district : '';
        return PLACE.district;
      })
      .catch(() => { PLACE.district = ''; return ''; })
      .then((d) => { PLACE.pending = null; return d; });
    return PLACE.pending;
  }

  function setGeoStatus(text, kind) {
    const box = $('#geo-status');
    if (!box) return;
    box.textContent = text;
    box.className = 'geo-status' + (kind ? ' ' + kind : '');
  }

  function applyPosition(pos, source) {
    const lat = pos.coords.latitude, lng = pos.coords.longitude;
    if (!isFinite(lat) || !isFinite(lng)) return;
    const firstFix = !GEO.real;
    // насколько далеко от точки отсчёта (выбранный город): далёкая точка —
    // повод переставить карту, а не ломать её
    const from = originPoint();
    const kmFromOrigin = M.metersBetween(from.lat, from.lng, lat, lng) / 1000;
    USER.lat = lat; USER.lng = lng;
    GEO.real = true;
    GEO.status = 'on';
    GEO.accuracy = Math.round(pos.coords.accuracy || 0);
    GEO.at = Date.now();
    GEO.error = '';
    if (S.settings.geo != null ? !S.settings.geo : false) return;
    // переезд в другую ячейку: соседи вокруг изменились — обновляем список
    const z = window.TailApi ? window.TailApi.toZone(lat, lng) : null;
    const nowZone = z ? z.lat + ',' + z.lng : '';
    const moved = !!GEO.zone && GEO.zone !== nowZone;
    GEO.zone = nowZone;
    if (moved && relay.owner && isNearbyOn()) {
      // зона в статусе «рядом» должна ехать за человеком, а не застывать
      // на точке включения; обновляем не чаще раза в 30 секунд
      if (!GEO.presenceAt || Date.now() - GEO.presenceAt > 30000) {
        GEO.presenceAt = Date.now();
        syncPresenceOnServer(S.nearbyDuration);
      }
      fetchNearby(true);
    }
    // переехали в другую ячейку — метки опасностей вокруг другие: подтягиваем.
    // Без этого радиус поиска оставался привязан к точке первого запроса.
    if (moved && relay.owner) loadHazards(true);
    // сначала координаты (мгновенно), затем район с сервера — как только придёт
    refreshPlace(lat, lng);
    const acc = GEO.accuracy ? ` ±${GEO.accuracy} м` : '';
    setGeoStatus(`Геолокация включена${acc}${source === 'watch' ? ' · слежение' : ''}`, 'ok');
    map.setData({ user: { lat, lng }, places: mapPlaces(), vets: mapVets() });
    map.draw();
    if (firstFix) {
      // первый реальный фикс — карта переезжает на человека
      map.centerOn(lat, lng, map.zoom);
      if (nearbyMap) nearbyMap.centerOn(lat, lng, 0.7);
      if (walkMap && !S.walk) walkMap.center = { lat: lat - 0.0008, lng };
      map.draw();
      map._tileSig = '';
      map._tileFailShown = false;
      document.querySelectorAll('.map-canvas').forEach(c => c.classList.remove('tile-fail'));
      map.drawTiles();
      try { syncMap(); } catch (e) {}
      try { fitPlaces('all'); } catch (e) {}
      try { renderNearby(); } catch (e) {}
      // места вокруг реальной точки, а не вокруг выбранного города
      loadOsmPlaces({ force: osmPlaces.length === 0 });
      renderCityChip();
    }
    syncGeoRow();
    if (!map.follow && kmFromOrigin > 25) map.flyTo(lat, lng, 1.6);
    if (wdMap) wdMap.setData({ user: { lat, lng } });
    document.body.classList.add('has-geo');
  }

  function geoError(err) {
    GEO.status = 'error';
    GEO.error = err && err.code === 1 ? 'denied' : 'unavailable';
    const msg = err && err.code === 1
      ? `Геолокация выключена — считаем от города «${cityName()}». Разрешите её в браузере: замок у адреса → «Местоположение».`
      : err && err.code === 3
        ? 'GPS не отвечает — попробуйте на улице или включите его в настройках телефона.'
        : `Не удалось определить местоположение. Считаем от города «${cityName()}».`;
    setGeoStatus(msg, 'err');
    syncGeoRow();
    try { renderNearby(); } catch (e) {} // экран «Рядом» объясняет, что нужна геолокация
    // без геолокации никакого «района» не показываем вовсе
    PLACE.district = ''; PLACE.cell = '';
    if (err && err.code === 1 && !S.settings.geoAsked) {
      S.settings.geoAsked = true; store.save();
      toast(`Геолокация запрещена — считаем от города «${cityName()}»`, { icon: 'warn', kind: 'warn' });
    }
    renderCityChip();
  }

  function askGeo(opts) {
    const o = Object.assign({ silent: false }, opts || {});
    if (!('geolocation' in navigator)) {
      setGeoStatus('Браузер не поддерживает геолокацию', 'err');
      return;
    }
    // HTTPS обязателен (кроме localhost)
    if (!window.isSecureContext) {
      setGeoStatus('Геолокация работает только по HTTPS. Откройте приложение по защищённой ссылке.', 'err');
      return;
    }
    GEO.status = 'loading';
    setGeoStatus(o.silent ? 'Уточняем местоположение…' : 'Запрашиваем доступ к геолокации…');
    navigator.geolocation.getCurrentPosition(
      pos => applyPosition(pos, 'single'),
      err => geoError(err),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
    );
  }

  function startGeoWatch() {
    if (!('geolocation' in navigator) || !window.isSecureContext) return;
    if (GEO.watchId != null) return;
    if (S.settings.geo === false) return;
    GEO.watchId = navigator.geolocation.watchPosition(
      pos => applyPosition(pos, 'watch'),
      err => { if (err && err.code === 1) stopGeoWatch(); geoError(err); },
      { enableHighAccuracy: S.walk ? !S.settings.balanced : false, timeout: 20000, maximumAge: 5000 }
    );
    GEO.status = 'watching';
  }
  function stopGeoWatch() {
    if (GEO.watchId != null && navigator.geolocation) navigator.geolocation.clearWatch(GEO.watchId);
    GEO.watchId = null;
    if (GEO.status === 'watching') GEO.status = GEO.real ? 'on' : 'idle';
  }

  /* ---------------- состояние ---------------- */
  const defaultState = () => ({
    onboarded: false,
    pet: {
      name: 'Бублик', breed: 'Корги', age: '2 года', weight: '12', gender: 'Мальчик',
      avatar: '🐕', note: 'Боится салютов и громкой техники. Не ладит с крупными кобелями — всегда на поводке.'
    },
    hazards: [
      { id: 'h1', type: 'bait', lat: 55.7368, lng: 37.5827, createdAt: Date.now() - 6 * HOUR, confirms: 4, comment: 'Куски колбасы у 2-го подъезда', approx: true },
      { id: 'h2', type: 'glass', lat: 55.7342, lng: 37.5856, createdAt: Date.now() - 18 * HOUR, confirms: 2, comment: 'Разбитая бутылка у площадки' },
      { id: 'h3', type: 'dog', lat: 55.7357, lng: 37.5877, createdAt: Date.now() - 30 * HOUR, confirms: 1, comment: '' },
      { id: 'h4', type: 'construction', lat: 55.7331, lng: 37.5801, createdAt: Date.now() - 12 * HOUR, confirms: 3, comment: 'Узкий проход, шум техники' },
      { id: 'h5', type: 'manhole', lat: 55.7373, lng: 37.5850, createdAt: Date.now() - 50 * HOUR, confirms: 0, comment: '' },
      { id: 'h6', type: 'bait', lat: 55.7322, lng: 37.5880, createdAt: Date.now() - 70 * HOUR, confirms: 6, comment: 'Яд в фарше, будьте осторожны' },
      { id: 'hQ1', lat: 55.7349, lng: 37.5841, type: 'glass', createdAt: Date.now() - 3 * HOUR, confirms: 0, comment: '', queued: true }
    ],
    queue: 1,
    walk: null,
    walks: [
      { id: 'w1', startedAt: Date.now() - 1 * DAY - 3 * HOUR, duration: 1860, distance: 1.42, points: sampleRoute(1), photos: [], routeName: null, safeRoute: false, recorded: true },
      { id: 'w2', startedAt: Date.now() - 2 * DAY - 5 * HOUR, duration: 2400, distance: 2.05, points: sampleRoute(2), photos: [], routeName: null, safeRoute: false, recorded: true },
      { id: 'w3', startedAt: Date.now() - 4 * DAY - 2 * HOUR, duration: 1320, distance: 0.96, points: sampleRoute(3), photos: [], routeName: null, safeRoute: false, recorded: true }
    ],
    routes: [
      { id: 'r1', name: 'Тихий круг у прудов', author: 'Владелец Тофу', distance: 2.4, duration: 2700, points: D.DEMO_ROUTE, hazards: 0, savedAt: Date.now() - 5 * DAY },
      { id: 'r2', name: 'До площадки и обратно', author: 'Анонимно', distance: 1.1, duration: 1200, points: D.DEMO_ROUTE.slice(0, 5), hazards: 1, savedAt: Date.now() - 2 * DAY }
    ],
    nearbyUntil: 0,
    nearbyDuration: 30,
    reminders: [
      { id: 'rm1', type: 'ticks', title: 'Обработка от клещей', interval: 30, last: Date.now() - 27 * DAY, next: Date.now() - 2 * DAY },
      { id: 'rm2', type: 'vaccine', title: 'Прививка от бешенства', interval: 365, last: Date.now() - 300 * DAY, next: Date.now() + 65 * DAY },
      { id: 'rm3', type: 'meds', title: 'Курс «Фронтлайн», таблетка', interval: 0, last: Date.now() - 1 * DAY, next: Date.now() + 9 * HOUR }
    ],
    vaccines: [
      { name: 'Бешенство (Нобивак Rabies)', date: Date.now() - 300 * DAY, valid: true },
      { name: 'Комплекс CHPPi (Нобивак DHPPi)', date: Date.now() - 300 * DAY, valid: true },
      { name: 'Лептоспироз', date: Date.now() - 118 * DAY, valid: true },
      { name: 'Клещевой энцефалит (по эпидпоказаниям)', date: Date.now() - 420 * DAY, valid: false }
    ],
    chats: {},
    reports: 0,
    settings: { push: true, offline: false, balanced: true, geo: true }
  });
  const store = {
    state: null,
    load() {
      try {
        const raw = localStorage.getItem(KEY);
        this.state = raw ? Object.assign(defaultState(), JSON.parse(raw)) : defaultState();
        // первый запуск на этом устройстве: прогулки «из коробки» — демо-примеры,
        // их нельзя приклеивать к аккаунту при входе
        if (!raw) this.state.demoSeed = true;
      } catch { this.state = defaultState(); }
      return this.state;
    },
    save() {
      try { localStorage.setItem(KEY, JSON.stringify(this.state)); } catch {}
    }
  };
  const S = store.load();

  /* ---------------- питомцы ----------------
     В состоянии живёт массив S.pets, а у каждого питомца — свои прогулки,
     напоминания и прививки. Старые одиночные поля (pet / walks / reminders /
     vaccines) переносим в первого питомца один раз, чтобы данные не потерялись. */
  const PET_FIELDS = ['walks', 'reminders', 'vaccines'];
  function migratePets() {
    let changed = false;
    if (!Array.isArray(S.pets) || !S.pets.length) {
      const base = Object.assign({}, S.pet || {});
      base.id = base.id || 'pet-1';
      base.walks = Array.isArray(S.walks) ? S.walks : [];
      base.reminders = Array.isArray(S.reminders) ? S.reminders : [];
      base.vaccines = Array.isArray(S.vaccines) ? S.vaccines : [];
      S.pets = [base];
      changed = true;
    }
    S.pets.forEach((pet, i) => {
      if (!pet.id) { pet.id = 'pet-' + (i + 1); changed = true; }
      PET_FIELDS.forEach(f => { if (!Array.isArray(pet[f])) { pet[f] = []; changed = true; } });
      pet.walks.forEach(w => {
        if (!w.petId) { w.petId = pet.id; changed = true; }
      });
      // напоминания и прививки могли остаться от старых версий без пет-привязки
      pet.reminders.forEach(r => { if (!r.petId) { r.petId = pet.id; changed = true; } });
    });
    if (!S.pets.some(p => p.id === S.petId)) { S.petId = S.pets[0].id; changed = true; }
    // «прогулки с кем угодно» и старые ссылки: раздаём записи по питомцам
    if (Array.isArray(S.walks)) {
      S.walks.forEach(w => {
        const owner = S.pets.find(p => p.id === w.petId) || S.pets[0];
        if (!owner.walks.some(x => x.id === w.id)) owner.walks.push(w);
      });
      delete S.walks; changed = true;
    }
    delete S.pet; delete S.reminders; delete S.vaccines;
    if (changed) store.save();
  }
  migratePets();

  /* активный питомец: S.pet читается как getter, все старые обращения работают */
  function activePet() { return S.pets.find(p => p.id === S.petId) || S.pets[0]; }
  function petWalkList(pet) { return (pet || activePet()).walks; }
  function petsList() { return S.pets; }
  function petById(id) { return S.pets.find(p => p.id === id) || null; }
  Object.defineProperty(S, 'pet', { get: activePet, enumerable: false, configurable: true });
  ['walks', 'reminders', 'vaccines'].forEach(field => {
    Object.defineProperty(S, field, {
      get: () => activePet()[field],
      set: v => { activePet()[field] = Array.isArray(v) ? v : []; },
      enumerable: false, configurable: true
    });
  });

  /* ---------------- утилиты ---------------- */
  function sampleRoute(seed) {
    const out = [];
    let lat = 55.7352, lng = 37.5820;
    for (let i = 0; i < 26; i++) {
      lat += Math.sin(i * 0.7 + seed) * 0.00028 + 0.00006;
      lng += Math.cos(i * 0.55 + seed) * 0.00042 + 0.00014;
      out.push([lat, lng]);
    }
    return out;
  }
  function isoDay(ts) {
    const d = new Date(ts);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function dayLabel(ts) {
    const t = new Date(), d = new Date(ts);
    d.setHours(0, 0, 0, 0); const today = new Date(t); today.setHours(0, 0, 0, 0);
    const diff = Math.round((today - d) / DAY);
    if (diff === 0) return 'Сегодня';
    if (diff === 1) return 'Вчера';
    const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
    return d.getDate() + ' ' + months[d.getMonth()];
  }
  function timeLabel(ts) { const d = new Date(ts); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
  function mmss(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }
  function dur(sec) {
    if (sec < 60) return Math.round(sec) + ' сек';
    const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    if (!h && m < 1) return '< 1 мин';
    return h ? h + ' ч ' + m + ' мин' : m + ' мин';
  }
  function daysWord(n) {
    const a = Math.abs(n) % 100, b = a % 10;
    if (a > 10 && a < 20) return 'дней';
    if (b === 1) return 'день';
    if (b >= 2 && b <= 4) return 'дня';
    return 'дней';
  }
  function uid(p) { return (p || 'x') + Math.random().toString(36).slice(2, 8); }
  // демо-метки сообщества: показываем и в панели, но в реальной точке помечаем как демо
  const DEMO_HAZARD_IDS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hQ1'];
  /*
   * Метки опасностей: сервер — источник правды.
   *
   * Раньше здесь был только localStorage: отметка жила в браузере автора,
   * соседи её не видели, хотя интерфейс обещает «помогайте друг другу». Теперь
   * метки приходят с /hazards (общие для всех) и складываются в relay.hazards.
   *
   * Демо-примеры (h1…h6) в аккаунте не показываем: это выдуманные точки
   * района, и в реальном городе человек принял бы их за настоящие отметки
   * соседей. Без входа (демо-режим, «просто посмотреть») они остаются.
   */
  function serverHazards() {
    return (relay.owner && Array.isArray(relay.hazards)) ? relay.hazards : [];
  }
  function isDemoHazard(h) {
    return !relay.owner || DEMO_HAZARD_IDS.includes(h.id);
  }
  /*
   * Живые метки = локальные (свои, в т.ч. из офлайн-очереди) + серверные
   * (общие). Свои остаются в S.hazards, чтобы работали офлайн и очередь:
   * отметить опасность без сети по-прежнему можно, она отправится позже.
   *
   * Формат серверной метки приводим к тому же виду, что локальная (createdAt
   * вместо created_at, mine/счётчики), — иначе интерфейс пришлось бы
   * раздваивать по всему коду.
   */
  function fromServerHazard(h) {
    return {
      id: 's' + h.id,
      serverId: h.id,
      type: h.type,
      lat: Number(h.lat),
      lng: Number(h.lng),
      // место точное (его поставили булавкой на карте). approx = true только
      // у старых меток, которые сохранились центром зоны ~240 м
      approx: !!h.approx,
      createdAt: new Date(h.created_at).getTime(),
      confirms: Number(h.confirms) || 0,
      comment: h.comment || '',
      mine: !!h.mine,
      confirmedByMe: !!h.confirmed_by_me,
    };
  }
  /*
   * Скрыть метку у этого человека.
   *
   * Человек пожаловался — значит не хочет больше видеть эту точку. Храним id
   * меток (серверных и локальных) в S.hiddenHazards: это не «удаление» и не
   * «модерация», только личный фильтр на этом устройстве. Модератор решает
   * судьбу метки для всех, а человек не спорит с картой каждый раз.
   */
  function hideHazardFromMe(hz) {
    const ids = Array.isArray(S.hiddenHazards) ? S.hiddenHazards : [];
    if (hz.serverId) ids.push('s' + hz.serverId);
    if (hz.id) ids.push(String(hz.id));
    S.hiddenHazards = [...new Set(ids)].slice(-200);
    store.save();
    syncMap();
  }
  function isHazardHidden(hz) {
    if (!Array.isArray(S.hiddenHazards) || !S.hiddenHazards.length) return false;
    return S.hiddenHazards.includes(String(hz.id))
      || (hz.serverId && S.hiddenHazards.includes('s' + hz.serverId));
  }

  function liveHazards() {
    const now = Date.now();
    const own = S.hazards.filter(h => {
      if (relay.owner && DEMO_HAZARD_IDS.includes(h.id)) return false;
      if (h.queued) return false;
      if (isHazardHidden(h)) return false;
      const ttl = (D.HAZARD_TYPES[h.type] || D.HAZARD_TYPES.bait).ttl;
      return now - h.createdAt < ttl * HOUR;
    });
    if (!relay.owner) return own;
    /*
     * Серверные метки берём ВСЕ, включая свои.
     *
     * Раньше «свои» отбрасывались: считалось, что локальная копия их уже
     * нарисовала. Но локальная копия живёт только в этом браузере, и после
     * перезагрузки, очистки данных или на втором устройстве свои же метки
     * исчезали с карты — при том, что счётчик их честно считал. Теперь
     * серверная метка рисуется всегда, а дубликат локальной отсекаем по
     * serverId: свежая локальная копия (в очереди или только что поставленная)
     * главнее.
     */
    /*
     * Локальная копия серверной метки — только пока сервер её отдаёт.
     *
     * Раньше копия в localStorage жила своей жизнью: метку снимали в панели
     * (или она истекала), сервер её больше не отдавал, а карта продолжала
     * рисовать её из памяти устройства — «в панели снял, а на карте осталась».
     * Поэтому копия серверной метки нужна лишь до первого ответа сервера:
     *   - пока ответа не было (relay.hazardsAt = 0) — рисуем, чтобы своя свежая
     *     метка не пропала, пока идёт запрос;
     *   - после ответа рисуем только те, что сервер прислал (и только со
     *     свежими данными: подтверждения и место берём у сервера).
     */
    const serverIds = new Set(serverHazards().map(h => Number(h.id)));
    const synced = relay.hazardsAt > 0;
    const alive = h => !synced || (h.serverId && serverIds.has(Number(h.serverId)));
    const ownAlive = own.filter(alive);
    const localServerIds = new Set(ownAlive.filter(h => h.serverId).map(h => Number(h.serverId)));
    const shared = serverHazards()
      .filter(h => !localServerIds.has(Number(h.id)))
      .map(fromServerHazard)
      .filter(h => !isHazardHidden(h));
    return ownAlive.concat(shared);
  }
  /* Офлайн — это реальное отсутствие сети, а не ручной переключатель. */
  function isOffline() { return !navigator.onLine; }

  /* ---------------- тосты ---------------- */
  /*
   * Экранирование стоит здесь, а не в escapeHTML ниже, потому что тосты
   * вызываются раньше — из загрузчика и из обработчиков событий. Правило
   * простое: строка из данных попадает в разметку только экранированной.
   * Ник и имя собаки приходят от других людей, и именно через них раньше
   * проходил исполняемый HTML (аудит релиза, блокер B1).
   */
  function escapeHTML(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  /* Для мест, где разметка своя и нужна намеренно: сначала экранируем всё,
     потом возвращаем небольшой белый список тегов. Так нельзя протащить
     атрибуты и обработчики, даже если строка пришла извне. */
  function escapeKeepBold(v) {
    return escapeHTML(v)
      .replace(/&lt;(\/?)(b|strong|i|em|br)&gt;/g, '<$1$2>');
  }
  function toastIcon(kind) {
    const name = { layers: 'i-layers', ok: 'i-check', warn: 'i-warn', alert: 'i-warn', off: 'i-wifi-off', doc: 'i-doc', paw: 'i-paw', shield: 'i-shield', star: 'i-star', cloud: 'i-share', pill: 'i-pill', eyeoff: 'i-eyeoff', cross: 'i-cross', tree: 'i-tree', battery: 'i-battery', flag: 'i-flag', camera: 'i-camera', route: 'i-route', loc: 'i-pin', bell: 'i-bell', lock: 'i-lock', plus: 'i-plus', send: 'i-send' }[kind] || 'i-paw';
    return `<svg><use href="#${name}"/></svg>`;
  }
  /* Плашка-уведомление: одна за раз, тонкой светлой строкой сверху.
     Сообщения теперь короткие (≤ 2 строк), поэтому старая плашка убирается
     сразу, как пришла новая, — стопка больше не наезжает на карту. */
  function hideToast(el) {
    if (!el || !el.isConnected || el.classList.contains('out')) return;
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }
  function toast(msg, opts) {
    opts = opts || {};
    const onMap = currentScreen === 'map';
    const stack = document.querySelector(onMap ? '#toast-global' : (opts.stack || '#toast-global'));
    if (!stack) return;
    stack.querySelectorAll('.toast').forEach(hideToast);
    const el = document.createElement('div');
    el.className = 'toast ' + (opts.kind || '');
    if (onMap) stack.classList.add('map-toasts');
    // role=status: плашку прочитает экранный диктор, но фокус она не забирает
    el.setAttribute('role', 'status');
    // По умолчанию текст экранируется: в сообщения тоста попадают ники и
    // имена собак из чужих данных. Своя разметка — только opts.html = true.
    const safe = opts.html ? escapeKeepBold(msg) : escapeHTML(msg);
    el.innerHTML = `<span class="t-ico">${toastIcon(opts.icon || opts.kind)}</span><span class="t-msg">${safe}</span>`;
    // кнопка действия у тоста (например, «Открыть» переписку с новым сообщением)
    if (opts.action && opts.action.run) {
      const btn = document.createElement('button');
      btn.className = 'toast-action';
      btn.type = 'button';
      btn.textContent = opts.action.label || 'Открыть';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        try { opts.action.run(); } finally { el.remove(); }
      });
      el.appendChild(btn);
    }
    // тап по самой плашке убирает её — не нужно ждать, пока сама уйдёт
    el.addEventListener('click', () => hideToast(el));
    stack.appendChild(el);
    // Подтверждения живут недолго, предупреждения — чуть дольше: их читают.
    const fallback = opts.kind === 'warn' || opts.kind === 'alert' ? 4200 : 2600;
    setTimeout(() => hideToast(el), opts.time || fallback);
  }
  let bannerTimer = null;
  function hazardBanner(hz, dist) {
    const box = $('#toast-float');
    const type = D.HAZARD_TYPES[hz.type];
    box.innerHTML = `<span class="t-ico">${toastIcon('warn')}</span><div><b>Опасность в ${Math.round(dist)} м</b>${escapeHTML(type.label)}${hz.comment ? ' · ' + escapeHTML(hz.comment) : ''}</div>`;
    box.classList.add('on');
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => box.classList.remove('on'), 5200);
    if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
    if (Notification && Notification.permission === 'granted') {
      try { new Notification('Хвост Рядом · опасность рядом', { body: `${type.label} — ${Math.round(dist)} м от вас`, tag: 'tail-hazard' }); } catch {}
    }
  }

  /* ---------------- модалки ---------------- */
  let openModals = 0;
  function openModal(id) {
    const el = document.getElementById(id);
    if (!el || el.classList.contains('on')) return;
    // клавиатура могла быть уже открыта (например, из поля поиска): размеры
    // видимой части обновляем сразу, а не ждём следующего resize
    if (typeof applyViewport === 'function') applyViewport();
    el.classList.add('on'); openModals++;
    $('#scrim').classList.add('on');
    if (el.dataset.back) history.pushState({ m: id }, '');
  }
  function closeModal(id) {
    const el = document.getElementById(id);
    if (!el || !el.classList.contains('on')) return;
    el.classList.remove('on');
    openModals = Math.max(0, openModals - 1);
    if (!openModals) $('#scrim').classList.remove('on');
  }
  function closeAllModals() {
    $$('.modal.on').forEach(m => m.classList.remove('on'));
    openModals = 0; $('#scrim').classList.remove('on');
  }
  $$('[data-close]').forEach(b => b.addEventListener('click', () => closeModal(b.dataset.close)));
  document.querySelectorAll('#modal-hazard-detail [data-close]').forEach(b => b.addEventListener('click', () => {
    if (window.TailApp) { window.TailApp.map.selectedId = null; window.TailApp.map.draw(); }
  }));
  $('#scrim').addEventListener('click', closeAllModals);
  window.addEventListener('popstate', () => { if (openModals) closeAllModals(); });
  // Esc закрывает окна — как обычные модалки. Экрана выбора точки это тоже
  // касается: он выглядит как окно, и Esc должен его отменять, а не молчать.
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const pin = $('#pin-pick');
    if (pin && !pin.classList.contains('hidden')) { closePinPicker(false); return; }
    if (openModals) closeAllModals();
  });

  /* ---------------- навигация ---------------- */
  let currentScreen = 'map';
  function goto(name) {
    // «Рядом» больше нет отдельным экраном: это панель «Кто рядом» в «Общении»
    if (name === 'nearby') name = 'chats';
    if (!['map', 'walk', 'chats', 'health', 'guide'].includes(name)) name = 'map';
    currentScreen = name;
    $$('.screen').forEach(sc => sc.classList.toggle('active', sc.dataset.screen === name));
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
    if (name === 'map') { syncMap(); setTimeout(() => { map.resize(); map.draw(); }, 30); }
    if (name === 'chats') { setTimeout(() => { nearbyMap.resize(); nearbyMap.draw(); }, 30); }
    if (name === 'walk') { renderWalk(); setTimeout(() => { walkMap.resize(); renderWalkMap(); }, 40); }
    if (name === 'health') { renderHealth(); }
    if (name === 'guide') { renderGuide(); loadOsmPlaces(); }
    // «Общение»: переписки + «кто рядом» + друзья, переключаются сегментами
    if (name === 'chats') { renderChatsScreen(); }
    window.scrollTo(0, 0);
  }
  $$('.tab').forEach(t => t.addEventListener('click', () => goto(t.dataset.tab)));

  /* ---------------- карта ---------------- */
  const map = new M.MapView($('#map-canvas'), { interactive: true, pins: true, scale: 'top' });
  map.onTileOk = () => { document.querySelectorAll('.map-tile-warn').forEach(el => el.remove()); };

  map.onTileStats = st => {
    const box = $('#map-diag');
    if (box && !box.classList.contains('hidden')) {
      const prov = window.TailMap.TILES.providers.osm;
      const host = prov.hosts ? prov.hosts[st.host] || prov.hosts[0] : '';
      box.querySelector('[data-diag="tiles"]').textContent = `${st.ok} ок / ${st.err} ошибок`;
      box.querySelector('[data-diag="host"]').textContent = host.replace('https://', '');
    }
  };


  /*
   * Тайлы не пришли. Демо-подложку больше не включаем: движок сам рисует
   * схему района из памяти, поверх неё работают метки и маршруты.
   * Плашку показываем только если не загрузился ни один тайл — иначе один
   * «дырявый» тайл пугал бы зря.
   */
  map.onTileError = () => {
    const st = map.tileStats || { ok: 0 };
    if (st.ok > 0) return;
    const holder = $('#screen-map');
    if (holder && !$('.map-tile-warn')) {
      const hint = document.createElement('div');
      hint.className = 'map-tile-warn';
      const c = originPoint();
      hint.textContent = M.isMoscow && M.isMoscow(c.lat, c.lng)
        ? 'Карта не загрузилась — показываем схему района'
        : 'Карта не загрузилась — нужен интернет для подложки';
      hint.dataset.born = String(Date.now());
      holder.appendChild(hint);
      setTimeout(() => hint.remove(), 6000);
    }
  };
  map.onBackground = () => { map.selectedId = null; map.draw(); };
  /* клиники + сервисные точки в одном списке */
  /* Офлайн-каталог: клиники и места Москвы из data.js + парки страны из
     data-ru.js. Места из OpenStreetMap лежат в osmAll() и regionOsmPlaces() и подмешиваются ниже,
     в uniqPlaces(), — так они не дублируют каталог. */
  function localClinics() { return D.CLINICS.map(c => ({ type: 'vet', ...c })); }
  function localPlaces() { return D.PLACES.map(p => ({ ...p, type: p.type || p.kind })); }
  function chainVets() { return (D.CHAIN_PLACES || []).filter(p => p.type === 'vet'); }
  function dogAreas() {
    // площадки рядом с выбранным районом + специализированные по Москве
    return (D.DOG_AREAS || []).concat(D.CITY_DOG_AREAS || []).map(a => ({
      ...a, type: 'dogpark',
      open: a.open || 'круглосуточно',
      note: a.note || ''
    }));
  }
  /** Парки Москвы: свободный выгул и длинные маршруты. */
  function cityParks() {
    return (D.CITY_PARKS || []).map(p => ({ ...p, type: 'park', kind: 'park' }));
  }
  /* «Парк «Сокольники»» встречается и площадкой, и парком, «Ходынское поле» —
     и в старом списке, и в новом. Склеиваем по значимой части названия,
     оставляя запись с районом (в новых данных он заполнен). */
  const NAME_NOISE = /^(площадка|парк|сквер|зона|отдыха|для|выгула|собак|усадьба|ландшафтный)$/;
  function placeKey(p) {
    const w = String(p.name || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim().split(' ')
      .filter(x => x && !NAME_NOISE.test(x));
    return w.join(' ') || String(p.name || '').toLowerCase();
  }
  /* Порог ~110 м: это «одна и та же точка, названная по-разному» (сеть и
     подборка «рядом», площадка и парк с общим названием). Точки в 200–300 м
     друг от друга — разные магазины одной сети, их не склеиваем. */
  const SAME_PLACE_M = 110;
  function samePlace(a, b) {
    if (!a || !b) return false;
    if (a.lat == null || b.lat == null) return false;
    return M.metersBetween(a.lat, a.lng, b.lat, b.lng) <= SAME_PLACE_M;
  }
  /* «Усадьба Трубецких» и «Усадьба Трубецких в Хамовниках» — одна запись:
     одно название плюс уточнение, тип тот же, точки рядом. */
  function namePrefix(a, b) {
    const x = placeKey(a), y = placeKey(b);
    if (!x || !y || x === y) return false;
    const short = x.length < y.length ? x : y;
    const long = x.length < y.length ? y : x;
    return short.length >= 6 && long.startsWith(short + ' ');
  }
  function typeOf(p) { return p.type || p.kind || ''; }
  /* Парк и площадка для выгула — родственные типы; клиника и магазин — нет. */
  function compatibleTypes(a, b) {
    const ranks = { dogpark: 3, shop: 3, grooming: 3, vet: 3, park: 2 };
    const ta = typeOf(a), tb = typeOf(b);
    return ta !== tb && ranks[ta] && ranks[tb] && Math.min(ranks[ta], ranks[tb]) === 2;
  }
  /* «адрес не указан · Казань» в карточке читается как ошибка: если улицы
     нет, показываем город и подпись, что адрес уточняется по телефону. */
  function withAddress(p) {
    if (!p) return p;
    /* Адрес добыт по соседнему дому OSM — так и подписываем: «около …».
       Точный адрес клиники мы не знаем и выдумывать не будем. */
    if (p.addrApprox) return { ...p, address: `${p.address} · около, по дому` };
    if (p.address && !/^адрес не указан/.test(p.address)) return p;
    const city = p.cityName || p.district || cityName();
    /* Координаты есть — значит объект на карте найдётся, даже если улицы в
       OSM нет. Пишем это прямо, а не «адрес уточняется» без всякой пользы. */
    if (isFinite(p.lat) && isFinite(p.lng) && p.src === 'osm') {
      return { ...p, address: city ? `${city} · точку смотрите на карте` : 'точку смотрите на карте' };
    }
    return { ...p, address: city ? `${city} · адрес уточняется` : 'адрес уточняется' };
  }
  function uniqPlaces(list) {
    const out = [];
    list.forEach((incoming) => {
      // расстояния считались до склейки: после неё карточка могла остаться без
      // «≈ 1,6 км». Переносим _d на итоговую запись.
      const p = incoming;
      const k = placeKey(p);
      const hit = out.findIndex(o => placeKey(o) === k
        || (samePlace(o, p) && typeOf(o) === typeOf(p))
        || ((o.type || o.kind) === (p.type || p.kind) && namePrefix(o, p)
            && M.metersBetween(o.lat, o.lng, p.lat, p.lng) < 900)
        // один и тот же объект разными типами: «Красная Пресня» парком и
        // площадкой. Оставляем более конкретный тип (площадка/магазин), но не
        // склеиваем, например, клинику и парк по общему слову в названии.
        || (samePlace(o, p) && compatibleTypes(o, p) && namePrefix(o, p)));
      if (hit < 0) { out.push(p); return; }
      // оставляем запись, где больше полезного: район, телефон, заметка
      const old = out[hit];
      /* Точный адрес весомее всего: снимок часто знает улицу и дом, а живой
         ответ — нет (клиника в OSM «висит» точкой без addr:*). */
      const exactAddr = x => !!x.address && !/^адрес (не указан|уточняется)|точку смотрите|около/.test(x.address);
      const score = x => (typeOf(x) === 'dogpark' ? 4 : 0) + (x.district ? 2 : 0)
        + (x.phone ? 1 : 0) + (x.note ? 1 : 0) + (x.metro ? 1 : 0)
        + (exactAddr(x) ? 6 : 0) + (x.addrApprox ? 1 : 0);
      const winner = score(p) > score(old) ? { ...p } : { ...old };
      // добираем то, чего у победителя нет: телефон, часы, сайт, точный адрес
      const other = score(p) > score(old) ? old : p;
      if (!winner.phone && other.phone) winner.phone = other.phone;
      if (!winner.open && other.open) winner.open = other.open;
      if (!winner.site && other.site) winner.site = other.site;
      if (exactAddr(other) && !exactAddr(winner)) {
        winner.address = other.address;
        delete winner.addrApprox;
      }
      const keep = [old, p].filter(x => x._d != null);
      if (keep.length) winner._d = keep.length > 1 ? Math.min(old._d, p._d) : keep[0]._d;
      out[hit] = winner;
    });
    return out;
  }
  function chainShops() {
    // CORE_SHOPS — подборка «рядом», часть точек дублирует сети по Москве
    const key = p => (p.name + '|' + (p.address || '')).toLowerCase();
    const seen = new Set((D.CORE_SHOPS || []).map(key));
    return (D.CORE_SHOPS || []).concat((D.CHAIN_PLACES || []).filter(p => p.type !== 'vet' && !seen.has(key(p))));
  }
  /** Весь справочник: офлайн-каталог + парки страны + места из OSM. */
  function allPlaces() {
    return uniqPlaces(catalog(localClinics()).concat(catalog(localPlaces()), catalog(dogAreas()),
      catalog(cityParks()), nearRegionParks(), catalog(D.CHAIN_PLACES || []), osmAll().concat(regionOsmPlaces())));
  }
  /* На карту попадают только объекты рядом с точкой отсчёта: парки страны и
     догруженные из OSM места иначе раздували бы карту до границ региона.
     В справочнике они видны всегда (и ищутся). */
  function onMap(p) {
    if (!p) return false;
    const from = originPoint();
    return M.metersBetween(from.lat, from.lng, p.lat, p.lng) <= 40 * 1000;
  }
  function mapPlaces() {
    return uniqPlaces(catalog(localPlaces()).concat(catalog(chainShops()), catalog(dogAreas()),
      catalog(cityParks()), nearRegionParks(), osmAll().concat(regionOsmPlaces()))).filter(onMap);
  }
  function mapVets() {
    return uniqPlaces(catalog(localClinics()).concat(catalog(chainVets()), osmAll().concat(regionOsmPlaces()).filter(p => p.type === 'vet'))).filter(onMap);
  }
  const PLACE_LABEL = {
    vet: 'Ветклиника', shop: 'Зоомагазин', grooming: 'Груминг', park: 'Парк',
    dogpark: 'Площадка для выгула', water: 'Вода', metro: 'Метро'
  };
  const PLACE_ICON = { vet: 'i-cross', shop: 'i-bag', grooming: 'i-scissors', park: 'i-tree', water: 'i-drop', metro: 'i-pin' };

  /* показать окрестности в масштабе «дворы и улицы».
     Для тайлов zoom = 2^z/65536 (так его считает drawTiles), без тайлов zoom — px на метр.
     Карточка снизу занимает треть экрана, поэтому точки опускаем в верхнюю часть. */
  function centerOn(lat, lng, tileZoom) {
    /*
     * Без координат центрировать не на чем. Раньше сюда могли прийти
     * undefined (например, из карточки метки до геолокации), и карта
     * превращалась в {lat: null}: пропадали тайлы, а «Показать на карте»
     * молча ничего не делало. Теперь такой вызов — просто «ничего».
     */
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    /*
     * Одно и то же число значит разное для карты с тайлами и для схемы района:
     * у тайлов масштаб это номер зума, у схемы — множитель пикселей.
     * Раньше ветка «без тайлов» подставляла 0.18 при любом z, и карта
     * оказывалась в 13 раз мельче нужного — точка уезжала за экран.
     */
    const z = Math.max(12, Math.min(18, tileZoom || 16));
    if (map.tiles) {
      map.tilesZoom = z;
      map.zoom = Math.pow(2, z) / 65536;          // так масштаб считает drawTiles
    } else {
      /*
       * Схема района без тайлов: масштаб в пикселях на метр. Пересчитываем из
       * зума тайлов, чтобы «17» значило одно и то же с картой и без неё:
       * при 256 px на тайл и 111320 м в градусе это 2^z / 156495.
       */
      map.zoom = Math.max(0.18, Math.min(2.8, Math.pow(2, z) / 156495));
    }
    // точка должна попасть в середину видимой полосы: сверху чипы, снизу карточка
    const sheet = $('#map-sheet');
    const sh = sheet ? Math.min(sheet.getBoundingClientRect().height, map.h * 0.45) : 0;
    const top = 200, bottom = Math.max(top + 160, map.h - sh - 12);
    const mid = (top + bottom) / 2;
    const pxPerM = map.tiles
      ? 256 * Math.pow(2, z) / (40075016 * Math.cos(lat * Math.PI / 180))
      : map.zoom;
    const dLat = (map.h / 2 - mid) / pxPerM / 110540;   // > 0: центр южнее, точка выше
    map.center = { lat: lat - dLat, lng };
    map.draw();
  }

  /* места рядом: подбираем масштаб так, чтобы в кадре было 4+ значка, но не мельче города */
  function fitPlaces(filter) {
    const from = originPoint();
    const list = allPlaces().filter(p => !filter || filter === 'all' || p.type === filter);
    const sheet = $('#map-sheet');
    const sh = sheet ? Math.min(sheet.getBoundingClientRect().height, map.h * 0.45) : 0;
    const top = 200, bottom = Math.max(top + 160, map.h - sh - 12);
    let chosen = 15;
    for (let z = 17; z >= 12; z--) {
      centerOn(from.lat, from.lng, z);
      const halfW = (map.w / 2 - 26) / (map.tiles
        ? 256 * Math.pow(2, z) / (40075016 * Math.cos(from.lat * Math.PI / 180))
        : map.zoom);
      const halfH = (bottom - top) / 2 / (map.tiles
        ? 256 * Math.pow(2, z) / (40075016 * Math.cos(from.lat * Math.PI / 180))
        : map.zoom);
      const n = list.filter(p => {
        const q = map.project(p.lat, p.lng);
        return q.x > 14 && q.x < map.w - 14 && q.y > top && q.y < bottom;
      }).length;
      chosen = z;
      if (n >= 4) break;
    }
    centerOn(from.lat, from.lng, chosen);
  }

  function openPlaceById(id) {
    const p = allPlaces().find(x => x.id === id);
    if (p) openPlaceWithDist(p);
  }
  window.TailPlaces = { allPlaces, fitPlaces, openPlaceById, centerOn };
  map.onMarker = mk => {
    // пока выбираем место новой метки, чужие карточки не открываем: палец
    // промахивается по значкам, а человек в этот момент ставит точку
    if (!$('#pin-pick').classList.contains('hidden')) return;
    if (mk.kind === 'hazard') openHazardDetail(mk.ref);
    // несколько опасностей в одной зоне: сначала список, иначе человек видит
    // «3 метки», жмёт и попадает в случайную из них
    else if (mk.kind === 'hazardGroup') openHazardList(mk.ref);
    else if (mk.kind === 'place') openPlace(mk.ref);
    else if (mk.kind === 'dog') openChat(mk.ref);
  };
  /* Подложка одна — OpenStreetMap. Выбора «демо-карта / OSM» больше нет:
     если тайлы не пришли, движок сам рисует схему района из памяти. */
  function applyMapLayer() {
    document.querySelectorAll('.map-canvas').forEach(c => c.classList.remove('tile-fail'));
    document.querySelectorAll('.map-tile-warn').forEach(el => el.remove());
    const provider = M.TILES.providers.osm;
    const ok = map.setTiles(provider);
    if (walkMap) walkMap.setTiles(provider);
    if (nearbyMap) nearbyMap.setTiles(provider);
    if (wdMap) wdMap.setTiles(provider);
    updateAttrib();
    return ok;
  }

  /* Атрибуция OSM обязательна по лицензии — одна короткая строка, без настроек. */
  function updateAttrib() {
    const prov = M.TILES.providers.osm;
    const box = $('#map-attrib');
    if (!box) return;
    box.classList.toggle('hidden', !prov.attribution);
    box.textContent = prov.attribution || '';
  }

  /* ---------------- фильтры карты ----------------
     Один компактный ряд чипов сверху + кнопка «Фильтры»: типы мест
     (клиники, магазины, парки…) больше не висят второй строкой на карте. */
  function openFilters() {
    syncFilterUI();
    openModal('modal-filters');
  }

  function syncFilterUI() {
    $$('#modal-filters [data-layer-check]').forEach(input => {
      input.checked = !!layers[input.dataset.layerCheck];
    });
    $$('#place-chips .chip').forEach(c => c.classList.toggle('active', c.dataset.pfilter === map.placeFilter));
    // отметка на кнопке «Фильтры»: выбран конкретный тип мест
    const btn = $('#btn-filters');
    if (btn) btn.classList.toggle('on', map.placeFilter !== 'all');
    const dot = $('#filter-count');
    if (dot) dot.classList.toggle('hidden', map.placeFilter === 'all');
    // в «Фильтрах» тоже видно, что выбран тип мест
    const lbl = $('#place-filter-label');
    if (lbl) {
      const active = $$('#place-chips .chip').find(c => c.dataset.pfilter === map.placeFilter);
      lbl.textContent = map.placeFilter === 'all' ? 'Все места' : ((active && active.textContent) || 'Все места').trim();
    }
  }

  function syncSheetMetrics() {
    const sheet = $('#map-sheet');
    if (!sheet) return;
    const down = sheet.classList.contains('down');

    $('#map-tools-row') && $('#map-tools-row').classList.remove('low');
    document.querySelector('.map-tools').classList.toggle('low', down);
    const h = Math.round(sheet.getBoundingClientRect().height);
    if (h > 10) document.documentElement.style.setProperty('--sheet-h', h + 'px');
  }

  let recoverTries = 0;
  function ensureMapSized() {
    const box = $('#map-canvas').getBoundingClientRect();
    if (box.width > 1 && box.height > 1) {
      map.resize();
      $('#map-fallback') && $('#map-fallback').classList.remove('on');
      return true;
    }
    if (recoverTries++ > 12) {
      const fb = $('#map-fallback');
      if (fb) fb.classList.add('on');
      return true;
    }
    return false;
  }

  function syncMap() {
    const live = liveHazards();
    map.setData({
      // не режем список «сверху»: свои и свежие могли не попасть в первые 40,
      // и на карте пропадала метка, которую человек только что поставил
      hazards: live.filter(h => !h.queued).slice(-80),
      places: mapPlaces(), vets: mapVets(),
      dogs: isNearbyOn() ? nearbyDogs() : [],
      selected: map.selectedId, user: USER
    });
    const near = live.filter(h => M.metersBetween(USER.lat, USER.lng, h.lat, h.lng) <= 600);
    const dogsNear = nearbyDogs().length;
    // в точке отсчёта показываем все метки сообщества вокруг, а не только свои
    $('#stat-hazards').textContent = near.length;
    // радиус тот же, что у баннера ниже (600 м): подпись «в 500 м» при подсчёте
    // по 600 м давала расхождение с числом, которое человек видит на карте
    $('#stat-hazards-label') && ($('#stat-hazards-label').textContent = 'опасностей в 600 м');
    $('#stat-dogs').textContent = isNearbyOn() ? dogsNear : 0;
    const banner = $('#safety-banner');
    if (near.length) {
      banner.classList.remove('calm');
      const types = [...new Set(near.map(h => D.HAZARD_TYPES[h.type].short))];
      $('#safety-title').textContent = `На маршруте ${near.length} ${near.length === 1 ? 'метка' : (near.length < 5 ? 'метки' : 'меток')}`;
      $('#safety-text').textContent = types.slice(0, 3).join(' · ') + ' в радиусе 600 м';
    } else {
      banner.classList.add('calm');
      $('#safety-title').textContent = 'Свежих меток рядом нет';
      $('#safety-text').textContent = GEO.real
        ? 'В этой точке сообщество пока ничего не отметило. Поставьте первую метку — её увидят соседи.'
        : `Геолокация выключена: карта стоит на городе «${cityName()}». Включите её, чтобы видеть метки вокруг себя и отмечать свои.`;
    }
    renderQueueChip();
    syncSheetMetrics();
  }

  /* слои */
  const layers = { hazards: true, places: true, vets: true, dogs: false };

  /** Включить/выключить слой. Понимает и чип на карте, и переключатель в «Фильтрах». */
  function setLayer(l, on) {
    layers[l] = !!on;
    const chip = document.querySelector(`#layer-chips .chip[data-layer="${l}"]`);
    if (chip) chip.classList.toggle('active', layers[l]);
    const box = document.querySelector(`#modal-filters [data-layer-check="${l}"]`);
    if (box) box.checked = layers[l];
    map.setLayers({ [l]: layers[l] });
    if (l === 'dogs' || l === 'hazards') {
      if (l === 'dogs' && layers.dogs && !isNearbyOn()) { toast('Включите «Открыт к компании» на вкладке «Рядом»', { icon: 'paw' }); }
      syncMap();
    }
  }
  $$('#layer-chips .chip[data-layer]').forEach(chip => chip.addEventListener('click', () => {
    setLayer(chip.dataset.layer, !layers[chip.dataset.layer]);
  }));

  /* типы мест: чипы в «Фильтрах» — на карте не занимают место */
  $$('#place-chips .chip').forEach(chip => chip.addEventListener('click', () => {
    $$('#place-chips .chip').forEach(c => c.classList.toggle('active', c === chip));
    map.setPlaceFilter(chip.dataset.pfilter);
    fitPlaces(chip.dataset.pfilter);
    syncFilterUI();
  }));
  $$('#modal-filters [data-layer-check]').forEach(input => input.addEventListener('change', () => {
    setLayer(input.dataset.layerCheck, input.checked);
  }));
  $('#btn-filters').addEventListener('click', openFilters);
  $('#set-diag-row').addEventListener('click', () => {
    closeModal('modal-settings');
    const box = $('#map-diag');
    if (!box) return;
    box.classList.remove('hidden');
    runDiag();
  });
  $('#diag-retry').addEventListener('click', () => {
    const box = $('#map-diag');
    if (box) box.classList.add('hidden');
    map._tileFailShown = false;
    map._tileSig = '';
    applyMapLayer();
    setTimeout(() => { const b = $('#map-diag'); if (b) { b.classList.remove('hidden'); runDiag(); } }, 3000);
  });

  function runDiag() {
    const box = $('#map-diag');
    if (!box) return;
    const prov = M.TILES.providers.osm;
    const st = map.tileStats || { ok: 0, err: 0, host: 0 };
    box.querySelector('[data-diag="tiles"]').textContent = `${st.ok} ок / ${st.err} ошибок`;
    box.querySelector('[data-diag="host"]').textContent = prov.hosts ? (prov.hosts[st.host || 0] || prov.hosts[0]).replace('https://', '') : '';
    const net = box.querySelector('[data-diag="net"]');
    net.textContent = navigator.onLine ? 'онлайн' : 'нет сети';
    // реально проверяем доступность серверов тайлов
    if (prov.hosts) {
      const z = 13, x = 4960, y = 2550;
      const checks = prov.hosts.map(h => new Promise(res => {
        const img = new Image();
        const t = setTimeout(() => res([h, 'таймаут']), 6000);
        img.onload = () => { clearTimeout(t); res([h, 'ok']); };
        img.onerror = () => { clearTimeout(t); res([h, 'недоступен']); };
        img.src = prov.url(z, x, y, h);
      }));
      Promise.all(checks).then(rows => {
        const okHost = rows.find(r => r[1] === 'ok');
        net.textContent = rows.map(r => r[0].replace('https://', '').replace(/\/.*/, '') + ': ' + r[1]).join(' · ').slice(0, 120);
        box.dataset.ok = okHost ? '1' : '0';
      });
    }
  }

  /* Строка в настройках: всегда запрашивает GPS заново и закрывает окно —
     так видно, что действие сработало (карта, метка района, статус). */
  $('#set-geo-row').addEventListener('click', () => {
    askGeo();
    startGeoWatch();
    closeModal('modal-settings');
    toast('Запрашиваем GPS — разрешите доступ в браузере', { icon: 'loc', stack: '#toast-stack', time: 2600 });
  });
  function syncGeoRow() {
    const row = $('#set-geo-name');
    if (!row) return;
    row.textContent = GEO.real
      ? `${geoFmt(USER.lat)}, ${geoFmt(USER.lng)} · точность ±${GEO.accuracy || 0} м`
      : GEO.status === 'error'
        ? 'выключена — нажмите, чтобы запросить снова'
        : 'определяем…';
  }
  $('#btn-clear-cache').addEventListener('click', async () => {
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
    } catch {}
    localStorage.removeItem('tail-nearby-v1');
    location.replace(location.pathname + '?v=' + Date.now());
  });
  $('#btn-locate').addEventListener('click', () => {
    const btn = $('#btn-locate');
    btn.classList.add('pulse');
    if (!GEO.real) {
      askGeo();
      toast('Запрашиваем GPS — разрешите доступ в браузере', { icon: 'loc', stack: '#toast-stack', time: 2600 });
      setTimeout(() => btn.classList.remove('pulse'), 3000);
      return;
    }
    map.centerOn(USER.lat, USER.lng, 2.0);
    map.follow = true;
    map.draw();
    // район мог не ответить при первом фиксе — пробуем ещё раз по нажатию
    refreshPlace(USER.lat, USER.lng);
    spawnLivePoint();
    setTimeout(() => btn.classList.remove('pulse'), 900);
    toast(GEO.accuracy ? `Вы здесь · точность ±${GEO.accuracy} м` : 'Вы здесь', { icon: 'loc', stack: '#toast-stack', time: 2200 });
  });
  $('#btn-zoom-in').addEventListener('click', () => { map.zoomAt(map.w / 2, map.h / 2, 1.45); map.draw(); });
  $('#btn-zoom-out').addEventListener('click', () => { map.zoomAt(map.w / 2, map.h / 2, 0.68); map.draw(); });
  $('#btn-route').addEventListener('click', openRoutes);
  $('#btn-walk-flag').addEventListener('click', openRoutes);
  $('#map-sheet-grab').addEventListener('click', () => {
    $('#map-sheet').classList.toggle('down');
    syncSheetMetrics();
  });
  /* Одна кнопка в правом верхнем углу: профиль, аккаунт и настройки.
     Раньше их было две (аватар + настройки) — человек не понимал разницы. */
  function openMe() {
    const who = $('#me-who');
    if (who) who.textContent = relay.owner ? '@' + relay.owner.nick : 'Гость';
    const loginBtn = $('#me-login');
    const cabBtn = $('#me-cabinet');
    if (loginBtn) loginBtn.classList.toggle('hidden', !!relay.owner);
    if (cabBtn) cabBtn.classList.toggle('hidden', !relay.owner);
    const ava = $('#me-ava');
    if (ava) ava.textContent = (relay.pets[0] && relay.pets[0].avatar) || (S.pet && S.pet.avatar) || '🐕';
    const pet = $('#me-pet');
    if (pet) {
      pet.textContent = relay.owner
        ? ((relay.pets[0] && relay.pets[0].name) || (S.pet && S.pet.name) || 'питомец не добавлен')
        : 'войдите, чтобы писать соседям';
    }
    const badge = $('#me-friends-badge');
    if (badge) badge.classList.toggle('hidden', !(relay.friendsIncoming > 0));
    renderAlertsBadge();
    if (relay.owner) fetchAlerts();
    openModal('modal-me');
  }
  const profileBtn = $('#btn-profile');
  if (profileBtn) profileBtn.addEventListener('click', openMe);
  /* Из меню профиля — в аккаунт, настройки и к друзьям (без дублей в шапке). */
  const meThen = (id, fn) => { const b = $(id); if (b) b.addEventListener('click', () => { closeModal('modal-me'); fn(); }); };
  /* Уведомления: значок в шапке (карта и «Рядом») и строка в «Моём» */
  ['#btn-alerts', '#btn-alerts-nearby'].forEach(sel => {
    const b = $(sel);
    if (b) b.addEventListener('click', openAlerts);
  });
  meThen('#me-alerts', openAlerts);
  const alertsReadAll = $('#alerts-read-all');
  if (alertsReadAll) alertsReadAll.addEventListener('click', () => markAlertsRead('all'));
  const alertsClearAll = $('#alerts-clear-all');
  if (alertsClearAll) alertsClearAll.addEventListener('click', () => {
    if (!alerts.items.length) return;
    if (!confirm('Удалить все уведомления? Вернуть их будет нельзя.')) return;
    dismissAlert('all');
  });

  meThen('#me-settings', openSettings);
  meThen('#me-account', openAccount);
  meThen('#me-login', openAccount);
  meThen('#me-people', () => { if (window.TailUi) window.TailUi.openPeople(); });
  meThen('#me-nearby', () => { goto('chats'); openChatPanel('people'); });

  /* ---------- аккаунт и личный кабинет в шапке ---------- */
  /** «Аккаунт» в шапке: вошли — личный кабинет, нет — форма входа (это одно окно). */
  function openCabinet() { openAccount(); }
  ['#nearby-account'].forEach(sel => {
    const el = $(sel);
    if (el) el.addEventListener('click', openCabinet);
  });
  const accPeople = $('#acc-people');
  if (accPeople) accPeople.addEventListener('click', () => { closeModal('modal-account'); if (window.TailUi) window.TailUi.openPeople(); });
  const accPush = $('#btn-acc-push');
  if (accPush) accPush.addEventListener('click', () => { if (window.TailPush) window.TailPush.toggle(); });
  $('#btn-goto-walk').addEventListener('click', () => goto('walk'));

  function spawnLivePoint() {
    const p = map.project(USER.lat, USER.lng);
    const el = document.createElement('div');
    el.className = 'live-dot';
    el.style.cssText = `position:absolute;left:${p.x}px;top:${p.y}px;width:10px;height:10px;border-radius:50%;background:#1F6B4E;box-shadow:0 0 0 6px rgba(31,107,78,.2);transform:translate(-50%,-50%);pointer-events:none;`;
    const holder = $('#screen-map');
    holder.appendChild(el);
    setTimeout(() => el.remove(), 1400);
  }

  /* ---------------- метки опасностей ---------------- */

  /*
   * Точное место опасности.
   *
   * Раньше место нельзя было выбрать: метка ставилась на «моё местоположение
   * плюс случайный сдвиг», а сервер ещё и округлял его до зоны ~240 м. Владелец
   * попросил обратное — «отметить точное место опасности». Поэтому:
   *
   *   - в окне новой метки есть кнопка «Указать место на карте»;
   *   - открывается та же карта с неподвижной булавкой в центре: человек
   *     двигает карту, а не таскает булавку пальцем (так точнее и привычнее);
   *   - координаты под булавкой показываются сразу и сохраняются как есть.
   *
   * placePick = { lat, lng } — выбранная точка, null — «где я сейчас».
   */
  let pendingType = null;
  let placePick = null;

  function hazardPlaceText() {
    if (placePick) return `Точка: ${geoFmt(placePick.lat)}, ${geoFmt(placePick.lng)} · место опасности, не ваше`;
    if (GEO.real) return `Точка: ${geoFmt(USER.lat)}, ${geoFmt(USER.lng)} · публикуется без привязки к вам`;
    return `Точка: центр города «${cityName()}» (геолокация выключена). Включите геолокацию или укажите место на карте`;
  }

  function openHazardModal() {
    const grid = $('#hazard-grid');
    grid.innerHTML = D.HAZARD_ORDER.map(id => {
      const t = D.HAZARD_TYPES[id];
      return `<button class="hazard-opt" data-type="${id}">
        <span class="h-ico" style="background:${t.bg}">${t.icon}</span>
        <b>${t.label}</b><small>скрывается через 72 ч</small></button>`;
    }).join('');
    grid.querySelectorAll('.hazard-opt').forEach(b => b.addEventListener('click', () => {
      pendingType = b.dataset.type;
      grid.querySelectorAll('.hazard-opt').forEach(x => x.classList.toggle('sel', x === b));
    }));
    pendingType = null;
    placePick = null;
    $('#hazard-comment').value = '';
    $('#hazard-coords').textContent = hazardPlaceText();
    openModal('modal-hazard');
  }
  /*
   * Экран выбора точки: карта двигается, булавка стоит в центре.
   *
   * Почему не «тап по карте»: палец закрывает точку касания, а на телефоне
   * промах в 20 пикселей — это десятки метров. С неподвижной булавкой человек
   * видит место под ней и может двигать карту сколько нужно.
   *
   * Пока экран открыт, карта работает на «выбор точки»: центр экрана — это и
   * есть место метки (карта под булавкой). Метки при этом двигаются вместе с
   * картой, так что видно, не занято ли место.
   */
  let pinPickFrom = null;
  function openPinPicker() {
    pinPickFrom = placePick || { lat: USER.lat, lng: USER.lng };
    // карта уже стоит на человеке; если человек указал точку — показываем её
    closeModal('modal-hazard');
    $('#pin-pick').classList.remove('hidden');
    // кнопка честно говорит, что произойдёт: с выбранным типом это «Поставить
    // метку здесь», без типа — «Здесь» и возврат к выбору типа
    const ok = $('#pin-pick-ok');
    ok.innerHTML = pendingType
      ? '<svg><use href="#i-check"/></svg> Поставить метку здесь'
      : '<svg><use href="#i-check"/></svg> Здесь';
    const from = placePick || pinPickFrom;
    if (Number.isFinite(from.lat) && Number.isFinite(from.lng)) {
      // 17 — масштаб, на котором видно дворы и подъезды: именно на нём ставят
      // точное место. Сравнивать map.zoom с этим числом нельзя: у карты с
      // тайлами масштаб другой, поэтому просто центрируем всегда
      centerOn(from.lat, from.lng, 17);
    }
    updatePinPickCoords();
    syncMap();
  }

  /** Координата под булавкой: центр карты (или центр видимой части, если низ закрыт панелью). */
  function pinPickPoint() {
    /*
     * Координаты берём из центра самой карты, а не из центра оверлея:
     * карта живёт в холсте, чей центр совпадает с центром экрана приложения.
     * Оверлей — отдельный слой, и его геометрия (особенно в jsdom и при
     * клавиатуре) может отличаться от холста.
     */
    return map.unproject(map.w / 2, map.h * 0.46);
  }

  function updatePinPickCoords() {
    const p = pinPickPoint();
    $('#pin-pick-coords').textContent = `${geoFmt(p.lat)}, ${geoFmt(p.lng)} · точное место`;
  }

  /*
   * Закрыть выбор точки.
   *
   * «Здесь» (apply = true) при уже выбранном типе СРАЗУ ставит метку. Раньше
   * оно просто возвращало в окно «Что случилось?», хотя тип и комментарий уже
   * были выбраны, — и выглядело это как «нажал "Здесь", а мне снова открыли
   * меню опасности». Лишний круг убран: место выбрано → метка поставлена.
   *
   * Если тип ещё не выбран (человек открыл карту сразу), возвращаемся в форму:
   * там место уже подписано, остаётся выбрать тип.
   */
  function closePinPicker(apply) {
    const box = $('#pin-pick');
    if (box.classList.contains('hidden')) return;
    if (apply) {
      const p = pinPickPoint();
      placePick = { lat: Math.round(p.lat * 1e5) / 1e5, lng: Math.round(p.lng * 1e5) / 1e5 };
    }
    box.classList.add('hidden');
    $('#hazard-coords').textContent = hazardPlaceText();
    if (apply && pendingType) { submitHazard(); return; }
    // возвращаемся в окно новой метки: тип и комментарий не должны потеряться
    openModal('modal-hazard');
  }

  $('#hazard-pick-place').addEventListener('click', openPinPicker);
  $('#pin-pick-ok').addEventListener('click', () => closePinPicker(true));
  $('#pin-pick-cancel').addEventListener('click', () => closePinPicker(false));
  // карта под булавкой двигается — координаты обновляем на лету
  map.onMoved = () => {
    if ($('#pin-pick').classList.contains('hidden')) return;
    // draw() зовётся часто (анимация): текст координат обновляем не чаще 10 раз в секунду
    const now = Date.now();
    if (now - (map.onMoved._at || 0) < 100) return;
    map.onMoved._at = now;
    updatePinPickCoords();
  };

  $('#btn-add-hazard').addEventListener('click', openHazardModal);
  $('#btn-walk-hazard').addEventListener('click', openHazardModal);
  /*
   * Поставить метку. Вынесено из обработчика кнопки: тот же путь нужен
   * экрану выбора точки, где «Здесь» ставит метку сразу (см. closePinPicker).
   */
  function submitHazard() {
    if (!pendingType) { toast('Выберите тип опасности', { icon: 'warn' }); return; }
    const type = D.HAZARD_TYPES[pendingType];
    /*
     * Место — выбранное на карте, если человек его указал. Иначе «где я»,
     * и только тогда имеет смысл сдвиг: две метки, поставленные подряд с
     * одной точки, не должны слипнуться в одну.
     */
    const base = placePick || { lat: USER.lat, lng: USER.lng };
    const jitter = placePick ? 0 : (GEO.real ? 0.00004 : 0.0002);
    const hz = {
      id: uid('h'), type: pendingType,
      lat: base.lat + (Math.random() - .5) * jitter,
      lng: base.lng + (Math.random() - .5) * jitter,
      createdAt: Date.now(), confirms: 0,
      exact: true,
      comment: $('#hazard-comment').value.trim()
    };
    if (isOffline()) {
      hz.queued = true; S.queue = (S.queue || 0) + 1;
      toast(`Метка сохранена офлайн. Отправится при восстановлении связи`, { icon: 'off', kind: 'warn' });
    } else {
      toast(`Метка «${type.short}» поставлена. Спасибо!`, { icon: type.icon, kind: 'ok' });
    }
    S.hazards.unshift(hz);
    // то же самое уходит на сервер: иначе метку видит только автор, а соседи —
    // нет (ровно на это и была жалоба владельца)
    if (!hz.queued) sendHazard(hz);
    store.save();
    closeModal('modal-hazard');
    syncMap(); renderQueueChip();
    if (navigator.vibrate) navigator.vibrate(40);
  }
  $('#hazard-submit').addEventListener('click', submitHazard);

  /*
   * Отправка метки на сервер.
   *
   * Метка сразу появляется на карте (её видит автор), а запрос уходит следом.
   * Возможные исходы разбираем честно:
   *   - 201 — метка стала общей, координаты подменяем центром зоны с сервера;
   *   - 409 duplicate — такую опасность здесь уже отметили; не молчим, а
   *     говорим человеку: пусть подтвердит существующую;
   *   - 401 — не вошёл: метка остаётся локальной (видно только вам) и об этом
   *     сказано прямо, иначе выглядит как «сервер сломался»;
   *   - 429 — лимит: 5 меток в час на аккаунт, чтобы карта не превращалась
   *     в спам-поле;
   *   - нет сети/сервер недоступен — метка уходит в очередь и отправится
   *     при восстановлении связи (flushQueue).
   *
   * Промис возвращает true, только если сервер метку принял: по нему
   * flushQueue считает, сколько действительно ушло, а не сколько попробовали.
   */
  function sendHazard(hz) {
    if (!API || !API.addHazard) return Promise.resolve(false);
    return API.addHazard(hz.type, hz.lat, hz.lng, hz.comment || '')
      .then(res => {
        const srv = res && res.hazard;
        if (!srv) return false;
        hz.serverId = srv.id;
        // место и время берём у сервера: он округлил координату до ~1 м и
        // поставил своё created_at. Свою копию подменяем, чтобы точка не
        // прыгала после перезагрузки
        hz.lat = Number(srv.lat);
        hz.lng = Number(srv.lng);
        hz.createdAt = new Date(srv.created_at).getTime();
        hz.confirms = Number(srv.confirms) || 0;
        store.save();
        loadHazards();
        return true;
      })
      .catch(err => {
        const status = err && err.status;
        if (status === 401) {
          toast('Метка видна только вам: войдите в аккаунт, чтобы её увидели соседи', { icon: 'lock', kind: 'warn', stack: '#toast-stack', time: 4200 });
          return false;
        }
        if (status === 409) {
          toast('Такую опасность здесь уже отметили — подтвердите её на карте', { icon: 'warn', kind: 'warn', stack: '#toast-stack' });
          // своей копии не нужно: ниже она удаляется, чтобы не было двух точек
          S.hazards = S.hazards.filter(x => x !== hz);
          store.save(); syncMap(); loadHazards();
          return false;
        }
        if (status === 429) {
          toast('Слишком много меток за час — подождите', { icon: 'warn', kind: 'warn', stack: '#toast-stack', time: 4200 });
          S.hazards = S.hazards.filter(x => x !== hz);
          store.save(); syncMap(); loadHazards();
          return false;
        }
        // сеть или сервер: в очередь, отправим при связи
        if (!hz.queued) { hz.queued = true; S.queue = (S.queue || 0) + 1; store.save(); renderQueueChip(); }
        return false;
      });
  }

  /*
   * Общие метки вокруг меня. Без координат запрос не имеет смысла (сервер
   * отвечает «нужны координаты»), поэтому до геолокации просто нет вызова:
   * свои метки и демо-режим при этом работают как раньше.
   */
  function loadHazards(force) {
    if (!relay.owner) return Promise.resolve();
    if (!API || !API.hazards) return Promise.resolve();
    if (!Number.isFinite(USER.lat) || !Number.isFinite(USER.lng)) return Promise.resolve();
    const now = Date.now();
    if (!force && relay.lastHazardsAt && now - relay.lastHazardsAt < 15000) return Promise.resolve();
    relay.lastHazardsAt = now;
    return API.hazards(USER.lat, USER.lng)
      .then(res => {
        relay.hazards = (res && res.hazards) || [];
        // ответ получен: с этого момента сервер — единственный источник правды
        // о чужих и снятых метках (локальные копии отбрасываются в liveHazards)
        relay.hazardsAt = Date.now();
        // копии серверных меток синхронизируем: подтверждения и место — с сервера
        const byId = new Map(relay.hazards.map(h => [Number(h.id), h]));
        S.hazards.forEach(h => {
          if (!h.serverId) return;
          const srv = byId.get(Number(h.serverId));
          if (!srv) return;
          h.lat = Number(srv.lat);
          h.lng = Number(srv.lng);
          h.confirms = Number(srv.confirms) || 0;
          h.comment = srv.comment || '';
        });
        store.save();
        syncMap();
        return relay.hazards;
      })
      .catch(() => { /* сети нет — остаются локальные метки */ });
  }

  /*
   * Список опасностей в одной точке.
   *
   * Сервер отдаёт не точное место, а центр зоны ~240 м: несколько разных
   * опасностей в одной зоне приходят с одинаковыми координатами. На карте они
   * разведены по кругу с числом в центре, а по нажатию на кучку открывается
   * этот список — иначе человек видит «3 метки», жмёт и попадает в одну из них,
   * не понимая, куда делись остальные.
   */
  function openHazardList(list) {
    const items = (list || []).slice().sort((a, b) => (Number(!!b.mine) - Number(!!a.mine)) || (b.createdAt - a.createdAt));
    if (!items.length) return;
    if (items.length === 1) { openHazardDetail(items[0]); return; }
    const box = $('#hl-items');
    box.innerHTML = items.map((hz, i) => {
      const t = D.HAZARD_TYPES[hz.type] || D.HAZARD_TYPES.bait;
      const ageH = Math.max(0, Math.round((Date.now() - hz.createdAt) / HOUR));
      const who = hz.mine ? '<span class="hz-mine">моя</span>' : '';
      const conf = Number(hz.confirms) || 0;
      return `<button class="hazard-item" data-hz-index="${i}">
        <span class="h-ico" style="background:${t.bg}">${t.icon}</span>
        <span>
          <b>${escapeHTML(t.short)}</b>
          <small>${ageH < 1 ? 'меньше часа назад' : ageH + ' ч назад'}${conf ? ` · ${conf} ${conf === 1 ? 'подтверждение' : 'подтверждения'}` : ''}</small>
        </span>
        ${who}
        <svg class="hz-caret" width="18" height="18"><use href="#i-chevron"/></svg>
      </button>`;
    }).join('');
    box.querySelectorAll('[data-hz-index]').forEach(btn => btn.addEventListener('click', () => {
      const hz = items[Number(btn.dataset.hzIndex)];
      closeModal('modal-hazard-list');
      openHazardDetail(hz);
    }));
    $('#hl-title').textContent = `В этой точке ${items.length} ${items.length < 5 ? 'метки' : 'меток'}`;
    $('#hl-meta').textContent = 'Место показано зоной ~240 м, поэтому точки рядом. Выберите, что посмотреть.';
    openModal('modal-hazard-list');
  }

  function openHazardDetail(hz) {
    const t = D.HAZARD_TYPES[hz.type];
    const ageH = (Date.now() - hz.createdAt) / HOUR;
    const left = Math.max(0, t.ttl - ageH);
    $('#hd-top').innerHTML = `<span class="d-ico" style="background:${t.bg}">${t.icon}</span><span class="d-badge">анонимная метка</span>`;
    $('#hd-name').textContent = t.label;
    // у серверной метки место — центр зоны ~240 м: пишем «рядом», а не «здесь»,
    // чтобы не выдавать приблизительную точку за адрес
    // точное место или приблизительное — говорим прямо, а не «зона ~240 м»
    // у каждой старой метки: у новых оно точное
    $('#hd-meta').textContent = `Поставлена ${Math.floor(ageH)} ч назад · ${Number(hz.confirms) || 0} подтверждений`
      + (hz.approx ? ' · место примерное (зона ~240 м)' : ' · точное место');
    // textContent — значит теги из комментария не исполнятся; ссылки сервер к
    // этому моменту уже вырезал, но текст всё равно чужой
    $('#hd-hint').textContent = t.hint + (hz.comment ? ` · «${hz.comment}»` : '');
    $('#hd-ttl-label').textContent = left > 1 ? `Скрыть автоматически через ${Math.round(left)} ч` : 'Срок жизни истекает — продлите, если опасно';
    $('#hd-ttl-fill').style.width = Math.max(4, (left / t.ttl) * 100) + '%';
    $('#hd-confirms').textContent = hz.confirms >= 3 ? 'Метка подтверждена несколькими соседями — показывается в первую очередь.' : 'Точное местоположение автора не раскрывается.';
    $('#hd-report-box').classList.add('hidden');
    $('#hd-reasons').innerHTML = ['Не актуально', 'Не по теме', 'Спам', 'Опасно для сообщества'].map(r => `<button class="reason-chip" data-r="${r}">${r}</button>`).join('');
    $('#hd-reasons').querySelectorAll('.reason-chip').forEach(b => b.addEventListener('click', () => {
      const reason = { 'Не актуально': 'wrong', 'Не по теме': 'other', 'Спам': 'spam', 'Опасно для сообщества': 'rude' }[b.dataset.r] || 'other';
      /*
       * Жалоба отправляется на сервер, и ответ сервера — правда о том, что
       * произошло. Раньше тост «отправлена» показывался сразу, до запроса, а
       * повторная жалоба того же человека падала с 409 — и человек думал, что
       * жалоба ушла в панель, хотя её там не было.
       *
       * После жалобы метка скрывается у пожаловавшегося (S.hiddenHazards):
       * человек сказал, что опасности нет, — показывать её ему дальше значит
       * спорить с ним. Модератор видит жалобу в панели и решает сам.
       */
      const done = (text, kind) => {
        closeModal('modal-hazard-detail');
        toast(text, { icon: kind === 'warn' ? 'warn' : 'shield', kind });
      };
      if (!hz.serverId || !API || !API.reportHazard) {
        S.reports++;
        hideHazardFromMe(hz);
        done('Жалоба отправлена на модерацию', 'ok');
        return;
      }
      API.reportHazard(hz.serverId, reason)
        .then(() => { S.reports++; hideHazardFromMe(hz); done('Жалоба отправлена на модерацию', 'ok'); })
        .catch(err => {
          const status = err && err.status;
          if (status === 409) {
            // уже жаловались: не обманываем «отправлено», а говорим как есть
            hideHazardFromMe(hz);
            done('Вы уже жаловались на эту метку — её посмотрит модератор', 'warn');
            return;
          }
          if (status === 404) {
            // метку уже сняли с карты
            hideHazardFromMe(hz);
            loadHazards(true);
            done('Метку уже сняли с карты', 'warn');
            return;
          }
          done('Жалоба не ушла — попробуйте ещё раз', 'warn');
        });
    }));
    /*
     * «Всё ещё актуально» у чужой метки — это подтверждение на сервере, а не
     * продление срока: продлевать чужую метку бесконечно нельзя, иначе карта
     * зарастает точками, которых давно нет. Свою метку подтверждать не надо —
     * кнопка так и говорит.
     */
    const confirmBtn = $('#hd-confirm');
    if (hz.mine && hz.serverId) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Это ваша метка';
      confirmBtn.onclick = null;
    } else if (hz.confirmedByMe) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Вы уже подтвердили';
      confirmBtn.onclick = null;
    } else {
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = '<svg><use href="#i-check"/></svg> Всё ещё актуально';
      confirmBtn.onclick = () => {
        confirmBtn.disabled = true;
        const doneLocal = () => {
          hz.confirms = (hz.confirms || 0) + 1;
          hz.confirmedByMe = true;
          hz.createdAt = Math.max(hz.createdAt, Date.now() - 20 * HOUR);
          store.save(); syncMap();
          toast('Спасибо! Подтверждение записано', { icon: 'ok', kind: 'ok' });
          closeModal('modal-hazard-detail');
        };
        if (!hz.serverId || !API || !API.confirmHazard) { doneLocal(); return; }
        API.confirmHazard(hz.serverId)
          .then(doneLocal)
          .catch(err => {
            const status = err && err.status;
            if (status === 409) {
              // уже подтверждено (или это своя метка) — говорим как есть
              toast(err.message || 'Вы уже подтвердили эту метку', { icon: 'warn', kind: 'warn' });
              closeModal('modal-hazard-detail');
              return;
            }
            toast('Подтверждение не ушло — попробуйте ещё раз', { icon: 'warn', kind: 'warn' });
            confirmBtn.disabled = false;
          });
      };
    }
    /*
     * «Показать на карте»: раньше метку нельзя было найти глазами — карточка
     * открывалась из списка, а где именно точка, оставалось загадкой.
     */
    const showBtn = $('#hd-show');
    if (showBtn) {
      showBtn.onclick = () => {
        closeModal('modal-hazard-detail');
        map.selectedId = hz.id;
        // у метки место всегда есть; если нет — просто закрываем карточку
        if (Number.isFinite(hz.lat) && Number.isFinite(hz.lng)) {
          // центр — самой карте: утилита centerOn ещё и сдвигает точку под
          // панель, а здесь нужно «метка на виду», без пересчёта полосы
          map.centerOn(hz.lat, hz.lng, map.tiles ? map.zoom : Math.max(0.6, map.zoom));
          syncMap();
        }
      };
    }
    $('#hd-report').onclick = () => $('#hd-report-box').classList.toggle('hidden');
    $('#modal-hazard-detail').onclose = () => {};
    openModal('modal-hazard-detail');
    map.selectedId = hz.id; map.draw();
  }

  /* ---------------- прогулка ---------------- */
  const walkMap = new M.MapView($('#walk-map'), { interactive: false, pins: true, scale: false });
walkMap.layers.places = true; walkMap.layers.vets = true;
  let liveWalk = null; // несохранённая активная прогулка
  const walk = {
    get active() { return !!S.walk; },
    points() { return S.walk ? S.walk.points : (liveWalk ? liveWalk.points : null); }
  };

  function startWalk() {
    if (!GEO.real && 'geolocation' in navigator && window.isSecureContext) askGeo({ silent: true });
    startGeoWatch();
    S.walk = { id: uid('w'), petId: activePet().id, startedAt: Date.now(), points: [[USER.lat, USER.lng]], distance: 0, photos: [], lastTick: Date.now() };
    store.save();
    $('#rec-badge').classList.remove('hidden');
    $('#btn-walk-toggle').classList.add('recording');
    $('#walk-toggle-icon').innerHTML = '<use href="#i-stop"/>';
    $('#walk-toggle-label').textContent = 'Стоп';
    $('#walk-title').textContent = 'Прогулка идёт';
    $('#tab-walk-live').classList.remove('hidden');
    $('#walk-accuracy').innerHTML = '<svg><use href="#i-battery"/></svg> ' + (S.settings.balanced ? 'balanced в фоне' : 'high accuracy') + (GEO.real ? ' · GPS' : ' · демо-трек');
    toast('Запись маршрута началась', { icon: 'paw', kind: 'ok', stack: '#toast-stack-walk' });
    renderWalk();
  }
  function stopWalk() {
    if (!S.walk) return;
    const w = S.walk;
    const duration = Math.round((Date.now() - w.startedAt) / 1000);
    if (duration < 5) {
      // слишком короткая — просто сбрасываем
      S.walk = null; store.save(); resetWalkUI(); return;
    }
    const rec = { id: w.id, petId: w.petId || activePet().id, startedAt: w.startedAt, duration, distance: Math.max(0.02, w.distance), points: w.points.slice(), photos: w.photos.slice(), recorded: true, safeRoute: false };
    const owner = petById(rec.petId) || activePet();
    owner.walks.unshift(rec);
    S.walk = null; store.save();
    resetWalkUI();
    toast(`Прогулка сохранена: ${fmt(rec.distance)} км за ${dur(duration)}`, { icon: 'ok', kind: 'ok', stack: '#toast-stack-walk' });
    renderWalk();
    setTimeout(() => openWalkDetail(rec.id), 500);
  }
  function resetWalkUI() {
    $('#rec-badge').classList.add('hidden');
    $('#btn-walk-toggle').classList.remove('recording');
    $('#walk-toggle-icon').innerHTML = '<use href="#i-play"/>';
    $('#walk-toggle-label').textContent = 'Старт';
    $('#walk-title').textContent = 'Готовы гулять?';
    $('#tab-walk-live').classList.add('hidden');
    $('#walk-distance').textContent = '0,00';
    $('#walk-time').textContent = '00:00';
    $('#walk-pace').textContent = '—';
  }
  $('#btn-walk-toggle').addEventListener('click', () => { S.walk ? stopWalk() : startWalk(); });

  // симуляция GPS-точек, а также реальная геолокация при наличии разрешения
  let geoWatch = null;
  let lastGeoTick = 0;
  function tickWalk() {
    if (!S.walk) return;
    const w = S.walk;
    const last = w.points[w.points.length - 1];
    if (GEO.real) {
      // реальные координаты: добавляем точку только при заметном смещении
      const d = M.metersBetween(last[0], last[1], USER.lat, USER.lng);
      if (d > 0.8) { w.points.push([USER.lat, USER.lng]); w.distance += d / 1000; }
      w.lastTick = Date.now();
      if (w.points.length % 5 === 0) store.save();
      renderWalkStats(); renderWalkMap();
      return;
    }
    // геолокация недоступна — демонстрационный дрейф, чтобы механика была видна
    const t = Date.now() / 1000;
    const lat = last[0] + Math.sin(t * 0.9) * 0.00007 + 0.000035;
    const lng = last[1] + Math.cos(t * 0.62) * 0.00008 + 0.000045;
    const d = M.metersBetween(last[0], last[1], lat, lng);
    if (d > 1.2) { w.points.push([lat, lng]); w.distance += d / 1000; }
    w.lastTick = Date.now();
    if (w.points.length % 5 === 0) store.save();
    renderWalkStats(); renderWalkMap();
  }
  function renderWalkStats() {
    const w = S.walk;
    if (!w) return;
    const sec = Math.round((Date.now() - w.startedAt) / 1000);
    $('#walk-distance').textContent = fmt(w.distance);
    $('#walk-time').textContent = String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
    const pace = w.distance > 0.03 ? (sec / 60) / w.distance : 0;
    $('#walk-pace').textContent = pace ? String(Math.floor(pace)).padStart(2, '0') + ':' + String(Math.round((pace % 1) * 60)).padStart(2, '0') : '—';
    $('#walk-battery').textContent = (S.settings.balanced ? 4 : 7) + '%';
  }
  function ptObj(p) { return p && Array.isArray(p) ? { lat: p[0], lng: p[1] } : p; }
  function renderWalkMap() {
    const pts = walk.points();
    const lastPt = S.walk ? ptObj(S.walk.points[S.walk.points.length - 1]) : { lat: USER.lat, lng: USER.lng };
    walkMap.setData({
      hazards: liveHazards().filter(h => !h.queued), places: mapPlaces(), vets: mapVets(),
      user: lastPt || { lat: USER.lat, lng: USER.lng },
      route: pts && pts.length > 1 ? { points: pts } : null, follow: true
    });
    if (S.walk) {
      const pts = S.walk.points;
      const last = pts[pts.length - 1];
      const first = pts[0];
      const span = M.metersBetween(first[0], first[1], last[0], last[1]);
      if (span < 120) {
        // короткий трек: показываем окрестности с метками и местами, точку — ниже центра
        walkMap.follow = false;
        walkMap.center = { lat: last[0] - 0.00048, lng: last[1] };
        walkMap.zoom = 2.1;
        walkMap.draw();
      } else {
        walkMap.fitBounds(pts, 34);
      }
    }
  }

  function renderWalk() {
    const active = !!S.walk;
    if (active) {
      $('#rec-badge').classList.remove('hidden');
      $('#btn-walk-toggle').classList.add('recording');
      $('#walk-toggle-icon').innerHTML = '<use href="#i-stop"/>';
      $('#walk-toggle-label').textContent = 'Стоп';
      $('#walk-title').textContent = 'Прогулка идёт';
      $('#tab-walk-live').classList.remove('hidden');
    }
    renderWalkStats();
    renderWalkMap();
    renderRoutes();
    renderDiary();
    $('#walk-open-sub').textContent = isNearbyOn() ? 'статус включён' : 'на 30 минут';
    $('#btn-walk-open').classList.toggle('on', isNearbyOn());
  }
  setInterval(() => { if (document.querySelector('#screen-walk.active')) { tickWalk(); renderWalkStats(); } }, 2500);
  setInterval(() => { if (S.walk) renderWalkStats(); }, 1000);

  // радиус 50 м: предупреждения о метках
  let warned = new Set();
  setInterval(() => {
    if (!S.walk || !S.settings.push) return;
    const last = S.walk.points[S.walk.points.length - 1];
    liveHazards().forEach(hz => {
      if (warned.has(hz.id) || hz.queued) return;
      const d = M.metersBetween(last[0], last[1], hz.lat, hz.lng);
      if (d < 55) { warned.add(hz.id); hazardBanner(hz, d); }
    });
  }, 1600);
  // продвижение симуляции даже на других экранах (для реалистичного дневника)
  setInterval(() => { if (S.walk) { tickWalk(); store.save(); } }, 3200);

  $('#btn-walk-photo').addEventListener('click', () => openPhotoPicker(S.walks[0] ? S.walks[0].id : null));
  $('#btn-walk-open').addEventListener('click', () => {
    goto('chats'); openChatPanel('people');
    setTimeout(() => toggleNearby(S.nearbyDuration || 30), 200);
  });
  $('#btn-walk-settings').addEventListener('click', openSettings);

  /* маршруты */
  function renderRoutes() {
    const list = $('#route-list');
    $('#routes-count').textContent = S.routes.length + ' в сообществе';
    list.innerHTML = S.routes.map(r => `
      <button class="route-card" data-route="${r.id}">
        <span class="route-thumb"><canvas data-thumb="${r.id}"></canvas></span>
        <span class="route-info">
          <b>${escapeHTML(r.name)}</b>
          <small>${escapeHTML(r.author)} · ${dayLabel(r.savedAt)}</small>
          <span class="route-meta">
            <span><svg><use href="#i-route"/></svg>${fmt(r.distance)} км</span>
            <span><svg><use href="#i-clock"/></svg>${dur(r.duration)}</span>
            <span><svg><use href="#i-warn"/></svg>${r.hazards} метки</span>
          </span>
        </span>
        <svg class="go"><use href="#i-chevron"/></svg>
      </button>`).join('');
    list.querySelectorAll('.route-card').forEach(b => b.addEventListener('click', () => showRoute(b.dataset.route)));
    S.routes.forEach(r => drawThumb(document.querySelector(`[data-thumb="${r.id}"]`), r.points));
  }
  function drawThumb(canvas, pts) {
    if (!canvas || !pts || pts.length < 2) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || 64, h = canvas.clientHeight || 56;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#E7EFE5'; ctx.fillRect(0, 0, w, h);
    const lats = pts.map(p => p[0]), lngs = pts.map(p => p[1]);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
    const sx = (w - 14) / Math.max(1e-5, maxLng - minLng), sy = (h - 14) / Math.max(1e-5, maxLat - minLat);
    const s = Math.min(sx, sy);
    const ox = (w - (maxLng - minLng) * s) / 2, oy = (h - (maxLat - minLat) * s) / 2;
    ctx.beginPath();
    pts.forEach((p, i) => {
      const x = ox + (p[1] - minLng) * s, y = h - oy - (p[0] - minLat) * s;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.strokeStyle = '#1F6B4E'; ctx.lineWidth = 2.4; ctx.stroke();
  }
  function showRoute(id) {
    const r = S.routes.find(x => x.id === id);
    if (!r) return;
    goto('map');
    closeAllModals();
    setTimeout(() => {
      map.flyTo(r.points[Math.floor(r.points.length / 2)][0], r.points[Math.floor(r.points.length / 2)][1], 3.4);
      map.route = { points: r.points }; map.draw();
      map.fitBounds(r.points, 40);
      toast(`Маршрут «${r.name}» · ${fmt(r.distance)} км, просмотр без навигации`, { icon: 'route', stack: '#toast-stack', time: 4200 });
    }, 120);
  }
  function openRoutes() {
    $('#route-modal-list').innerHTML = S.routes.map(r => `
      <div class="route-modal-item">
        <span class="rundeck"><svg><use href="#i-route"/></svg></span>
        <div style="flex:1;min-width:0">
          <b style="font-size:13px;font-weight:800;display:block">${escapeHTML(r.name)}</b>
          <small style="font-size:11px;color:var(--muted);font-weight:600">${fmt(r.distance)} км · ${dur(r.duration)} · ${r.hazards} метки</small>
        </div>
        <button class="link-btn" data-show="${r.id}">На карте</button>
      </div>`).join('');
    $$('#route-modal-list [data-show]').forEach(b => b.addEventListener('click', () => { closeModal('modal-routes'); showRoute(b.dataset.show); }));
    openModal('modal-routes');
  }

  /* «1 место», «2 места», «5 мест» — для подписей справочника */
  function placesWord(n) {
    const a = Math.abs(n) % 100, b = a % 10;
    if (a > 10 && a < 20) return 'мест';
    if (b === 1) return 'место';
    if (b >= 2 && b <= 4) return 'места';
    return 'мест';
  }
  /* дневник */
  function walksWord(n) {
    const a = Math.abs(n) % 100, b = a % 10;
    if (a > 10 && a < 20) return 'записей';
    if (b === 1) return 'запись';
    if (b >= 2 && b <= 4) return 'записи';
    return 'записей';
  }
  function renderPetTotals() {
    const box = $('#pet-totals');
    if (!box) return;
    const pet = S.pet;
    const walks = pet.walks;
    const km = walks.reduce((a, w) => a + (w.distance || 0), 0);
    const secs = walks.reduce((a, w) => a + (w.duration || 0), 0);
    const week = walks.filter(w => Date.now() - w.startedAt < 7 * DAY).length;
    box.innerHTML = walks.length ? `
      <div><b>${fmt(km)}</b><small>км всего</small></div>
      <div><b>${dur(secs)}</b><small>всего в пути</small></div>
      <div><b>${week}</b><small>за неделю</small></div>
      <div class="wide2"><svg><use href="#i-paw"/></svg> гул${pet.gender === 'Девочка' ? 'яла' : 'ял'} ${escapeHTML(pet.name)} · ${escapeHTML(pet.breed)}</div>` : '';
  }
  function renderDiary() {
    const box = $('#diary-list');
    renderPetTotals();
    $('#diary-total').textContent = S.walks.length ? `${S.pet.name} · ${S.walks.length} ${walksWord(S.walks.length)}` : '';
    if (!S.walks.length) { (box).innerHTML = `<p class="empty-note">У ${S.pet.name} пока нет прогулок. Нажмите «Старт» — маршрут запишется автоматически.</p>`; return; }
    box.innerHTML = S.walks.map(w => `
      <button class="diary-card" data-walk="${w.id}">
        <span class="diary-top"><b>${dayLabel(w.startedAt)}, ${timeLabel(w.startedAt)}</b><small>${w.safeRoute ? '★ безопасный маршрут' : 'запись трекера'}</small></span>
        <span class="diary-stats">
          <span><svg><use href="#i-route"/></svg>${fmt(w.distance)} км</span>
          <span><svg><use href="#i-clock"/></svg>${dur(w.duration)}</span>
        </span>
        ${w.photos && w.photos.length ? `<span class="diary-photos">${w.photos.slice(0, 3).map(p => `<img src="${p}" alt="фото прогулки">`).join('')}</span>` : ''}
        <span class="diary-spark"><canvas data-spark="${w.id}"></canvas></span>
      </button>`).join('');
    box.querySelectorAll('.diary-card').forEach(b => b.addEventListener('click', () => openWalkDetail(b.dataset.walk)));
    S.walks.forEach(w => drawSpark(document.querySelector(`[data-spark="${w.id}"]`), w.points));
  }
  function drawSpark(canvas, pts) {
    if (!canvas || !pts || pts.length < 2) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || 300, h = canvas.clientHeight || 26;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    const lats = pts.map(p => p[0]), lngs = pts.map(p => p[1]);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
    const s = Math.min((w - 8) / Math.max(1e-5, maxLng - minLng), (h - 6) / Math.max(1e-5, maxLat - minLat));
    const ox = (w - (maxLng - minLng) * s) / 2, oy = (h - (maxLat - minLat) * s) / 2;
    ctx.beginPath();
    pts.forEach((p, i) => { const x = ox + (p[1] - minLng) * s, y = h - oy - (p[0] - minLat) * s; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.strokeStyle = '#9DB8A4'; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.stroke();
  }

  let wdMap = null, wdWalkId = null;
  function openWalkDetail(id) {
    const w = S.walks.find(x => x.id === id);
    if (!w) return;
    wdWalkId = id;
    $('#wd-title').textContent = dayLabel(w.startedAt) + ', ' + timeLabel(w.startedAt);
    $('#wd-stats').innerHTML = `
      <div><b>${fmt(w.distance)}</b><small>км</small></div>
      <div><b>${dur(w.duration)}</b><small>время</small></div>
      <div><b>${Math.round((w.duration / 60) / Math.max(.01, w.distance))}</b><small>мин/км</small></div>`;
    $('#wd-save-route').classList.toggle('hidden', !!w.safeRoute);
    $('#wd-photos').innerHTML = w.photos.length
      ? w.photos.map(p => `<div class="photo-slot"><img src="${p}" alt="фото"></div>`).join('')
      : '<p class="empty-note" style="width:100%">Фото пока нет</p>';
    openModal('modal-walk-detail');
    setTimeout(() => {
      if (!wdMap) wdMap = new M.MapView($('#wd-map'), { interactive: false, pins: false });
      wdMap.resize(); wdMap.fitBounds(w.points, 22);
      wdMap.setData({ hazards: [], places: [], vets: [], route: { points: w.points } });
    }, 120);
    $('#wd-add-photo').onclick = () => openPhotoPicker(id);
    $('#wd-save-route').onclick = () => {
      const name = prompt('Название безопасного маршрута', 'Мой обычный маршрут');
      if (name === null) return;
      const clean = w.points.filter((_, i) => i % 2 === 0);
      S.routes.unshift({ id: uid('r'), name: name.trim().slice(0, 40) || 'Без названия', author: 'Анонимно', distance: w.distance, duration: w.duration, points: clean.length > 1 ? clean : w.points, hazards: 0, savedAt: Date.now() });
      w.safeRoute = true;
      store.save(); closeModal('modal-walk-detail');
      renderRoutes(); renderDiary();
      toast('Маршрут сохранён для соседей. Только просмотр, без навигации', { icon: 'star', kind: 'ok' });
    };
  }

  /* фото к прогулке (локально) */
  let photoTarget = null;
  function openPhotoPicker(walkId) {
    if (!walkId) { toast('Сначала завершите прогулку', { icon: 'paw' }); return; }
    photoTarget = walkId;
    const w = S.walks.find(x => x.id === walkId);
    renderPhotoGrid();
    openModal('modal-photo');
  }
  function renderPhotoGrid() {
    const w = S.walks.find(x => x.id === photoTarget);
    if (!w) return;
    const slots = w.photos.map((p, i) => `<div class="photo-slot"><img src="${p}" alt="фото"><button class="rm" data-rm="${i}"><svg><use href="#i-close"/></svg></button></div>`);
    if (w.photos.length < 3) slots.push(`<button class="photo-slot" id="photo-add"><svg><use href="#i-camera"/></svg></button>`);
    $('#photo-grid').innerHTML = slots.join('');
    const add = $('#photo-add');
    if (add) add.onclick = () => $('#photo-input').click();
    $$('#photo-grid [data-rm]').forEach(b => b.onclick = () => {
      w.photos.splice(Number(b.dataset.rm), 1); store.save(); renderPhotoGrid(); renderDiary();
    });
    $('#photo-walk-sub').textContent = `${dayLabel(w.startedAt)} · ${w.photos.length} из 3 фото`;
  }
  $('#photo-input').addEventListener('change', e => {
    const files = [...e.target.files].slice(0, 3);
    const w = S.walks.find(x => x.id === photoTarget);
    if (!w) return;
    files.forEach(f => {
      const reader = new FileReader();
      reader.onload = () => {
        if (w.photos.length >= 3) return;
        w.photos.push(reader.result); store.save(); renderPhotoGrid(); renderDiary();
      };
      reader.readAsDataURL(f);
    });
    e.target.value = '';
  });

  /* ---------------- рядом гуляют ----------------
     Статус присутствия и переписка живут на сервере (TailApi):
     «кто рядом» — соседи по зоне ~200 м, чат — сообщения между владельцами.
     Если API недоступен (статический Pages), TailApi уходит в демо-режим. */
  const API = window.TailApi;
  const nearbyMap = new M.MapView($('#nearby-map'), { interactive: false, pins: false, scale: 'bottom-right' });
  nearbyMap.layers.dogs = true;

  const relay = {
    ready: false,
    owner: null,          // { id, nick }
    pets: [],             // мои питомцы с сервера
    nearby: [],           // кто гуляет рядом
    threads: [],          // список диалогов
    groups: [],           // групповые чаты, где я состою
    hazards: [],          // общие метки опасностей (с сервера)
    hiddenHazards: [],    // id меток, скрытых после жалобы (личный фильтр)
    hazardsAt: 0,         // когда сервер в последний раз отдал список (0 — ещё нет)
    lastHazardsAt: 0,
    unread: 0,
    lastNearbyAt: 0,
    token: null,          // метка сессии: меняется при входе/выходе
    deleteRequestedAt: null, // запрос на удаление аккаунта (30 дней на отмену)
    // настроена ли отправка писем на сервере (/me → mail). Без этого кнопку
    // «прислать ссылку на почту» не показываем: она вела бы в «не удалось»
    mail: { enabled: false },
    pollTimer: null,
    chatTimer: null,
    inboxTimer: null,     // опрос «есть ли новое» (значок + уведомления)
    friendsIncoming: 0,   // заявки в друзья — точка на кнопке аккаунта
  };

  function petIdOnServer() {
    if (!relay.pets.length) return null;
    const local = S.pet;
    if (!local) return relay.pets[0].id;
    if (local.serverId && relay.pets.some(p => p.id === local.serverId)) return local.serverId;
    const byName = relay.pets.find(p => p.name === local.name);
    if (byName) return byName.id;
    const idx = Math.max(0, S.pets.findIndex(p => p.id === local.id));
    return relay.pets[Math.min(idx, relay.pets.length - 1)].id;
  }
  function serverPet(id) { return relay.pets.find(p => p.id === id) || null; }

  function isNearbyOn() { return S.nearbyUntil > Date.now(); }
  /** «Открыт к компании» дублируется на сервер: без аккаунта — только локально. */
  function syncPresenceOnServer(minutes) {
    const pid = petIdOnServer();
    if (!relay.owner || !pid) return Promise.resolve(false);
    if (minutes && !GEO.real) {
      // без GPS координаты — центр города: публиковать чужой адрес нельзя,
      // поэтому сначала просим геолокацию
      if (askGeoForNearby()) return syncAfterGeoOnFix();
      toast('Без GPS соседи не увидят вашу зону', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
      S.nearbyUntil = 0; store.save(); renderNearby();
      return Promise.resolve(false);
    }
    if (!minutes) {
      return API.closeNearby(pid).then(() => { const pet = serverPet(pid); if (pet) pet.presence = null; }).catch(() => false);
    }
    return API.openNearby(pid, USER.lat, USER.lng, minutes)
      .then(res => {
        // держим локальную копию питомцев в актуальном виде (статус в профиле)
        const pet = serverPet(pid);
        if (pet) pet.presence = res.presence;
        renderAccount();
        return fetchNearby(true);
      })
      .catch(err => { toast(err.message || 'Не удалось включить статус', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }); return false; });
  }

  /** Просим геолокацию и, когда она появится, включаем статус. */
  function askGeoForNearby() {
    if (!('geolocation' in navigator)) return false;
    if (GEO.status === 'error' && GEO.error === 'denied') return false; // запрет: ждать нечего
    if (!GEO.real) askGeo({ silent: true });
    return true;
  }
  /** Ждём первый реальный GPS-фикс и только потом публикуем зону (не дольше 12 с). */
  function syncAfterGeoOnFix() {
    const started = Date.now();
    const tick = setInterval(() => {
      if (GEO.real) {
        clearInterval(tick);
        syncPresenceOnServer(S.nearbyDuration || 30);
        return;
      }
      if (Date.now() - started > 12000) {
        clearInterval(tick);
        S.nearbyUntil = 0; store.save(); renderNearby();
        toast('GPS не отвечает — статус не включён', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
      }
    }, 400);
    return Promise.resolve(false);
  }

  /** Соседи: у сервера — живые владельцы, в демо — соседи из демо-набора. */
  /** Соседи с сервера. Демо-соседи при живом API показываются отдельно (без чата). */
  function neighbourRows() {
    return (relay.nearby || []).filter(n => n && n.zone);
  }
  function nearbyDogs() {
    if (!isNearbyOn()) return [];
    const me = { id: 'me', name: S.pet.name, breed: S.pet.breed, avatar: S.pet.avatar, color: '#1F6B4E', minutes: S.nearbyDuration, lat: USER.lat, lng: USER.lng, distance: 0, zone: true, me: true };
    const rows = neighbourRows().map(n => ({
      id: 'srv-' + n.pet_id, petId: n.pet_id, name: n.name, breed: n.breed || 'Собака', avatar: n.avatar,
      color: '#3C8DFF', minutes: 30, lat: n.zone.lat, lng: n.zone.lng, distance: n.distance || 0,
      zone: true, server: true, demoPeer: !!n.demo_peer, note: n.note || 'гуляет рядом',
      friend: !!n.is_friend,
    }));
    return rows.concat([me]);
  }

  function toggleNearby(min) {
    if (!min) { S.nearbyUntil = 0; }
    else {
      S.nearbyDuration = min;
      S.nearbyUntil = Date.now() + min * 60e3;
    }
    store.save();
    syncPresenceOnServer(min);
    renderNearby(); syncMap();
    if (min) toast(`Открыт к компании на ${min} минут`, { icon: 'paw', kind: 'ok', stack: '#toast-stack-nearby' });
    else toast('Статус скрыт', { icon: 'eyeoff', stack: '#toast-stack-nearby' });
  }

  function fetchNearby(force) {
    if (!relay.owner) return Promise.resolve();
    if (!force && relay.lastNearbyAt && Date.now() - relay.lastNearbyAt < 4000) return Promise.resolve();
    relay.lastNearbyAt = Date.now();
    if (!GEO.real) return Promise.resolve(); // без GPS сравнивать не с чем
    return API.nearby(USER.lat, USER.lng)
      .then(res => { relay.nearby = res.nearby || []; renderNearby(); syncMap(); })
      .catch(() => { relay.nearby = []; });
  }

  /** Расстояние между центрами ячеек — приблизительное, «0 м» было бы обманом. */
  function zoneLabel(m) {
    const d = Math.max(0, Math.round(Number(m) || 0));
    if (d < 120) return 'та же зона';
    if (d < 950) return '~' + (Math.round(d / 50) * 50) + ' м';
    return '~' + (Math.round(d / 100) / 10).toString().replace('.', ',') + ' км';
  }
  function zoneHint(m) {
    const d = Math.max(0, Math.round(Number(m) || 0));
    return d < 950 ? '±200 м' : 'соседняя';
  }

  function renderNearby() {
    const on = isNearbyOn();
    const st = $('#nearby-status');
    st.classList.toggle('on', on);
    $('#nearby-title').textContent = on ? 'Открыт к компании' : 'Статус выключен';
    $('#nearby-text').textContent = !relay.owner
      ? 'Войдите в аккаунт, чтобы соседи видели вас и можно было написать друг другу.'
      : on
        ? (GEO.real
          ? 'Соседи видят приблизительную зону и аватар. Точный адрес скрыт.'
          : (GEO.status === 'error'
            ? 'Без геолокации статус «рядом» включить нельзя: иначе на карте оказался бы чужой адрес. Разрешите доступ и попробуйте снова.'
            : 'Уточняем местоположение — статус включится сам, как только появится GPS.'))
        : 'Включите «Открыт к компании», чтобы увидеть собак поблизости. Точный адрес не виден никому.';
    $('#nearby-timer').classList.toggle('hidden', !on);
    $('#nearby-durations').querySelectorAll('.seg').forEach(s => s.classList.toggle('active', Number(s.dataset.min) === (on ? S.nearbyDuration : 0)));
    renderThreadBadge();
    const list = $('#nearby-list');
    if (!on) {
      list.innerHTML = '<p class="empty-note">Включите статус, чтобы увидеть, кто гуляет рядом.<br>Соседи в радиусе ~500 м · без точных адресов</p>';
    } else if (!GEO.real && relay.owner) {
      // без GPS координаты — центр города: чужие зоны смотреть нельзя
      list.innerHTML = '<p class="empty-note">Нужна геолокация: соседи видны только тем, кто отметился рядом.<br><button class="btn-ghost" id="btn-nearby-geo">Разрешить геолокацию</button></p>';
      const g = $('#btn-nearby-geo');
      if (g) g.addEventListener('click', () => { askGeo(); });
    } else {
      const dogs = neighbourRows();
      if (!dogs.length) {
        list.innerHTML = `<p class="empty-note">Пока рядом никого из приложения.<br>${relay.owner ? 'Как только сосед откроется к компании — он появится здесь.' : 'Соседи появляются, когда оба в приложении и рядом.'}</p>`;
      } else {
        list.innerHTML = dogs.map(n => `
          <div class="dog-row${n.is_friend ? ' is-friend' : ''}">
            <span class="dog-avatar" style="background:#3C8DFF22">${escapeHTML(n.avatar || '🐕')}</span>
            <div class="dog-main"><b>${escapeHTML(n.name)}${n.is_friend ? ' <em class="friend-tag">друг</em>' : ''}</b><small>${escapeHTML(n.breed || 'Собака')} · ${escapeHTML(n.note || 'гуляет рядом')}</small></div>
            <div class="dog-zone"><b>${zoneLabel(n.distance)}</b><small>${zoneHint(n.distance)}</small></div>
            ${n.demo_peer && !API.isDemo
              ? '<span class="demo-pill" title="Сосед из демо-набора">демо</span>'
              : `<button class="chat-btn" data-chat-pet="${n.pet_id}" aria-label="Написать"><svg><use href="#i-send"/></svg></button>`}
          </div>`).join('');
        list.querySelectorAll('[data-chat-pet]').forEach(b => b.addEventListener('click', () => startChatWith(b.dataset.chatPet)));
      }
    }
    nearbyMap.resize();
    nearbyMap.setData({
      hazards: [], places: [], vets: [], user: USER,
      dogs: on ? nearbyDogs() : [],
      follow: false
    });
    nearbyMap.centerOn(USER.lat, USER.lng, 0.7);
    updateNearbyTimer();
  }

  function updateNearbyTimer() {
    if (!isNearbyOn()) {
      if (S.nearbyUntil) {
        S.nearbyUntil = 0; store.save(); syncPresenceOnServer(0);
        // статус истёк — перерисовываем экран, иначе он продолжает врать
        renderNearby(); syncMap();
      }
      return;
    }
    const left = S.nearbyUntil - Date.now();
    $('#nearby-timer').textContent = String(Math.floor(left / 60000)).padStart(2, '0') + ':' + String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
    if (left <= 0) { S.nearbyUntil = 0; store.save(); syncPresenceOnServer(0); renderNearby(); syncMap(); }
  }
  setInterval(updateNearbyTimer, 1000);
  $$('#nearby-durations .seg').forEach(s => s.addEventListener('click', () => {
    if (!relay.owner) { openAccount(); return; }
    toggleNearby(Number(s.dataset.min));
  }));

  /* ================= аккаунт ================= */
  let accTab = 'register';
  let accAvatar = (API.AVATARS && API.AVATARS[0]) || '🐕';
  let accPetId = null;   // питомец, от имени которого открыт «рядом»
  let accBusy = false;

  function currentAccPetId() {
    if (accPetId && serverPet(accPetId)) return accPetId;
    const local = S.pet;
    if (local && local.serverId && serverPet(local.serverId)) return local.serverId;
    const byName = local && relay.pets.find(p => p.name === local.name);
    if (byName) return byName.id;
    const idx = Math.max(0, S.pets.findIndex(p => local && p.id === local.id));
    return relay.pets.length ? relay.pets[Math.min(idx, relay.pets.length - 1)].id : null;
  }

  function renderAccount() {
    const authed = !!relay.owner;
    $('#acc-auth').classList.toggle('hidden', authed);
    $('#acc-profile').classList.toggle('hidden', !authed);
    $('#acc-title').textContent = authed ? 'Аккаунт' : 'Вход и регистрация';

    if (!authed) {
      $$('#acc-tabs .seg').forEach(b => b.classList.toggle('active', b.dataset.atab === accTab));
      $('#acc-register-only').classList.toggle('hidden', accTab !== 'register');
      $('#acc-consent-row').classList.toggle('hidden', accTab !== 'register');
      $('#acc-recover-row').classList.toggle('hidden', accTab !== 'login');
      // «прислать ссылку на почту» — только если сервер умеет отправлять письма
      const mailReady = !!(relay.mail && relay.mail.enabled);
      const forgotBtn = $('#btn-open-forgot');
      if (forgotBtn) forgotBtn.classList.toggle('hidden', !mailReady);
      // Возврат из формы «прислать ссылку» не должен оставить пустую панель,
      // если почту выключили, пока окно было открыто.
      if (!mailReady && $('#acc-forgot-panel') && !$('#acc-forgot-panel').classList.contains('hidden')) {
        $('#acc-forgot-panel').classList.add('hidden');
        $('#acc-main-panel').classList.remove('hidden');
      }
      $('#acc-submit-label').textContent = accTab === 'register' ? 'Создать аккаунт' : 'Войти';
      $('#acc-password').setAttribute('autocomplete', accTab === 'register' ? 'new-password' : 'current-password');
      $('#acc-mode-note').innerHTML = API.isDemo
        ? '<span class="demo-pill">Демо-режим</span> сервер недоступен: аккаунт и переписка хранятся только в этом браузере. После выхода входите тем же ником и паролем — вкладка «Вход».'
        : 'Пароль уходит по HTTPS, на сервере хранится только scrypt-хеш.';
      return;
    }

    $('#acc-nick-label').textContent = '@' + relay.owner.nick;
    // панель владельца видна только аккаунту с ролью admin (сервер отдаёт роль в /me)
    const admLink = $('#acc-admin');
    if (admLink) admLink.classList.toggle('hidden', relay.owner.role !== 'admin');
    $('#acc-mode').textContent = API.isDemo ? 'демо-режим · данные в браузере' : 'аккаунт на сервере · сообщения доступны с других устройств';
    /*
     * Имя и почта: заполняем поля только пока их не трогали.
     *
     * Здесь был настоящий баг: окно аккаунта перерисовывается по опросу
     * состояния (каждые несколько секунд), и это затирало уже введённый, но
     * ещё не сохранённый адрес — человек вводит почту, жмёт «Сохранить», а
     * поля уже пустые. Поэтому у поля есть признак «правлено руками»:
     * пока он стоит, состояние с сервера поле не перезаписывает.
     */
    const nameField = $('#acc-name');
    const mailField = $('#acc-email');
    /*
     * Поле почты показываем только когда сервер умеет отправлять письма.
     * Смысл адреса — ссылка «сброс пароля»; без почтового сервера он никуда не
     * ведёт, и предлагать его — значит обещать то, чего не будет. Тот же
     * признак (relay.mail.enabled) управляет кнопкой «Прислать ссылку» на
     * вкладке входа, поэтому они не расходятся.
     */
    const mailOn = !!(relay.mail && relay.mail.enabled);
    const mailWrap = $('#acc-email-field');
    if (mailWrap) mailWrap.classList.toggle('hidden', !mailOn);
    if (!mailOn) {
      const passWrap = $('#acc-email-pass-wrap');
      if (passWrap) passWrap.classList.add('hidden');
    }
    const profileNote = $('#acc-profile-note');
    if (profileNote) {
      const hasMail = mailOn && !!relay.owner.email;
      // коротко и по делу: без почты — куда идти за паролем; с почтой — что адрес не виден другим
      profileNote.textContent = hasMail
        ? 'Почта нужна только для письма «сброс пароля», другие её не видят.'
        : (mailOn
          ? 'Почта — для восстановления пароля, другие её не видят.'
          : 'Пароль восстанавливается по коду из регистрации: «Выйти» → «Забыли пароль?».');
    }
    if (nameField && !nameField.dataset.dirty) nameField.value = relay.owner.name || '';
    if (mailField && !mailField.dataset.dirty) mailField.value = relay.owner.email || '';
    const markDirty = (field) => {
      if (!field || field.dataset.bound) return;
      field.dataset.bound = '1';
      field.addEventListener('input', () => {
        field.dataset.dirty = '1';
        // почту меняем только с паролем — поле пароля появляется, когда адрес тронули
        const pass = $('#acc-email-pass-wrap');
        if (pass) pass.classList.toggle('hidden', (mailField.value.trim().toLowerCase() || '') === (relay.owner.email || ''));
      });
    };
    markDirty(nameField);
    markDirty(mailField);
    accPetId = currentAccPetId();
    const active = serverPet(accPetId);
    const ava = $('#acc-avatar');
    if (ava) ava.textContent = active ? active.avatar : '🐕';
    const sel = $('#acc-pet-select');
    // <option> собираем узлами, а не строкой: имя и порода приходят с сервера
    sel.textContent = '';
    relay.pets.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = String(p.id);
      opt.selected = !!(active && p.id === active.id);
      opt.textContent = [p.avatar, p.name, p.breed ? '· ' + p.breed : ''].filter(Boolean).join(' ');
      sel.appendChild(opt);
    });
    sel.onchange = () => { accPetId = Number(sel.value); renderAccount(); };
    // «в чате писать от имени»: выбор хранится на питомце
    const aliasSel = $('#acc-chat-alias');
    if (aliasSel && active) {
      aliasSel.value = active.chat_alias || 'pet';
      aliasSel.onchange = () => {
        const value = aliasSel.value;
        API.savePet(active.id, { chat_alias: value })
          .then((res) => {
            relay.pets = (res && res.pets) || relay.pets;
            const fresh = relay.pets.find(p => p.id === active.id);
            if (fresh) active.chat_alias = fresh.chat_alias;
            const label = value === 'nick' ? '@' + relay.owner.nick : value === 'name' ? (relay.owner.name || 'имя не задано — будет ник') : 'кличка питомца';
            toast('В чате пишем от имени: ' + label, { icon: 'send', kind: 'ok', stack: '#toast-stack-nearby' });
          })
          .catch(err => {
            aliasSel.value = active.chat_alias || 'pet';
            toast(err.message || 'Не удалось сохранить', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
          });
      };
    }
    const open = !!(active && active.presence && new Date(active.presence.until) > new Date());
    $('#acc-nearby-sub').textContent = open
      ? `открыт до ${timeLabel(new Date(active.presence.until).getTime())} · зона 200 м`
      : 'статус выключен';
    $('#acc-threads-sub').textContent = relay.threads.length
      ? `${relay.threads.length} ${walksWord(relay.threads.length)}${relay.unread ? ' · ' + relay.unread + ' новых' : ''}`
      : 'диалогов пока нет';
  }

  function openAccount() {
    $('#acc-recover-panel').classList.add('hidden');
    $('#acc-main-panel').classList.remove('hidden');
    renderAccount();
    openModal('modal-account');
  }

  function refreshAccountMe() {
    return API.me().then(res => {
      relay.ready = true;
      relay.owner = res.owner || null;
      relay.pets = res.pets || [];
      relay.friendsIncoming = Number(res.friends_incoming) || 0;
      relay.mail = res.mail || { enabled: false };
      relay.token = 's' + Date.now();
      renderAccount();
      // вошли (в т.ч. по сохранённой cookie) — питомцы с сервера заменяют демо-набор
      adoptServerPets({});
      renderNearby();
      updateAccountHint();
      if (relay.owner) {
        fetchNearby();
        fetchThreads();
        // общие метки опасностей: после входа соседские отметки должны быть
        // на карте сразу, а не после первой перезагрузки
        loadHazards(true);
        startRelayPolling();
        // друзья и подписка на пуши — после входа (в т.ч. по сохранённой cookie)
        if (window.TailUi) window.TailUi.onLogin();
        // локальный таймер статуса мог пережить перезагрузку — продлеваем его на сервере
        if (isNearbyOn()) {
          const pet = serverPet(currentAccPetId());
          const until = pet && pet.presence && new Date(pet.presence.until).getTime();
          if (!until || until < Date.now() + 60e3) setTimeout(() => syncPresenceOnServer(S.nearbyDuration), 400);
        }
      }
      return res;
    }).catch(() => { relay.ready = true; return { owner: null, pets: [] }; });
  }

  /* ================= питомцы: сервер — источник правды =================
     Раньше профиль питомца жил в localStorage, и на сервер уходили только
     кличка/порода/пол/аватар. Из-за этого после регистрации в приложении
     оставался демо-Бублик, а на втором устройстве не было ни возраста,
     ни веса, ни особенностей, ни здоровья.

     Теперь так:
       • при входе питомцы берутся с сервера и заменяют локальный демо-набор
         (демо-заготовки — те, что пришли из defaultState, не трогаем только
         тогда, когда аккаунт новый и питомцев на сервере ещё нет);
       • любое изменение профиля/здоровья сразу уходит на сервер,
         поэтому данные одинаковы на всех устройствах владельца.

     Что ЖИВЁТ НА СЕРВЕРЕ (одинаково на всех устройствах): аккаунт (ник),
     питомцы (кличка, порода, пол, возраст, вес, аватар), приватные
     особенности, напоминания и прививки, статус «открыт к компании»,
     переписка и жалобы.
     Что остаётся на устройстве: прогулки/маршруты (GPS-трек пишется
     локально), метки опасностей, настройки карты и геолокации. */

  let syncingPets = false;

  /** Питомец сервера → питомец локального состояния (без прогулок). */
  function localFromServer(srv) {
    const health = srv.health || { reminders: [], vaccines: [] };
    return {
      id: 'srv-' + srv.id,
      serverId: srv.id,
      name: srv.name,
      breed: srv.breed || '—',
      age: srv.age || '—',
      weight: srv.weight || '—',
      gender: srv.gender || 'Мальчик',
      avatar: srv.avatar || '🐕',
      note: srv.note || '',
      walks: [],
      reminders: (health.reminders || []).map(r => ({
        id: r.id || uid('rm'), type: r.type || 'meds', title: r.title || 'Напоминание',
        interval: Number(r.interval) || 0, last: Number(r.last) || 0, next: Number(r.next) || 0,
      })),
      vaccines: (health.vaccines || []).map(v => ({ name: v.name, date: Number(v.date) || 0, valid: !!v.valid })),
    };
  }

  /** Питомец локального состояния → тело запроса на сервер. */
  function serverPayload(pet) {
    return {
      name: pet.name,
      breed: pet.breed === '—' ? '' : pet.breed,
      gender: pet.gender,
      avatar: pet.avatar,
      age: pet.age === '—' ? '' : pet.age,
      weight: pet.weight === '—' ? '' : pet.weight,
      note: pet.note || '',
      health: {
        reminders: (pet.reminders || []).map(r => ({
          id: r.id, type: r.type, title: r.title, interval: r.interval, last: r.last, next: r.next,
        })),
        vaccines: (pet.vaccines || []).map(v => ({ name: v.name, date: v.date, valid: !!v.valid })),
      },
    };
  }

  /**
   * Приводит локальный список питомцев к серверному (после входа и при
   * открытии приложения). Прогулки и локальные id сохраняются: они привязаны
   * к устройству, терять их при входе нельзя.
   */
  function adoptServerPets(opts) {
    const o = opts || {};
    if (!relay.owner) return false;
    if (!relay.pets.length) return false;
    // при регистрации прошлые локальные прогулки не наши; демо-примеры
    // с чистого устройства тоже не переносим на аккаунт
    const keepWalks = !o.fresh && !S.demoSeed;
    const prev = Array.isArray(S.pets) ? S.pets.slice() : [];
    const nextPets = relay.pets.map((srv, i) => {
      // сопоставляем по serverId, затем по кличке, затем по позиции —
      // чтобы не потерять прогулки, записанные до появления аккаунта
      const match = prev.find(p => p.serverId === srv.id)
        || prev.find(p => p.name === srv.name)
        || (keepWalks ? prev[i] : null);
      const local = localFromServer(srv);
      if (keepWalks && match) local.walks = match.walks || [];
      return local;
    });
    // питомцы, которых нет на сервере, остаются локальными только без аккаунта
    S.pets = nextPets;
    if (S.demoSeed) { delete S.demoSeed; store.save(); }
    const activeServerId = (serverPet(currentAccPetId()) || relay.pets[0]).id;
    const activeLocal = S.pets.find(p => p.serverId === activeServerId) || S.pets[0];
    S.petId = activeLocal.id;
    store.save();
    if (typeof renderPetSwitch === 'function') {
      renderPetSwitch();
      renderHealth();
      renderWalk();
      renderNearby();
      if ($('#map-dog-avatar')) $('#map-dog-avatar').textContent = S.pet.avatar;
    }
    return true;
  }

  /** Отправить питомца на сервер (ошибки не ломают интерфейс — только тост). */
  function pushPetToServer(pet) {
    if (!relay.owner || !pet || !pet.serverId) return Promise.resolve(null);
    if (syncingPets) return Promise.resolve(null);
    syncingPets = true;
    return API.savePet(pet.serverId, serverPayload(pet))
      .then(res => { relay.pets = res.pets || relay.pets; return res; })
      .catch(err => {
        toast(err.message || 'Не удалось сохранить профиль на сервере', { icon: 'warn', kind: 'warn', stack: '#toast-stack-health', time: 4200 });
        return null;
      })
      .finally(() => { syncingPets = false; renderAccount(); });
  }

  /**
   * Аккаунт «в шапке»: ник и аватар в правом верхнем углу, чтобы вход и личный
   * кабинет были очевидны. До входа кнопка зовёт войти, после — открывает кабинет.
   */
  function updateAccountHint() {
    // на узких экранах шапки «Войти» важнее ника: иначе кнопка не влезает
    const nick = relay.owner ? '@' + relay.owner.nick : 'Войти';
    const ava = (relay.pets[0] && relay.pets[0].avatar) || '🐕';
    [['#account-chip-nick', '#account-chip-ava'], ['#nearby-account-nick', '#nearby-account-ava']].forEach(pair => {
      const n = $(pair[0]); const a = $(pair[1]);
      if (n) n.textContent = relay.owner ? nick : (pair[0] === '#account-chip-nick' ? 'Вход' : 'Войти');
      // без аккаунта показываем аватар питомца с устройства — кнопка не выглядит пустой
      if (a) a.textContent = relay.owner ? ava : ((S.pet && S.pet.avatar) || ava);
    });
    // точка на кнопке профиля: есть новые заявки в друзья
    const chipTop = $('#btn-profile');
    if (chipTop) {
      chipTop.classList.toggle('signed-in', !!relay.owner);
      chipTop.classList.toggle('has-requests', relay.friendsIncoming > 0);
    }
    if ($('#nearby-account')) $('#nearby-account').classList.toggle('has-requests', relay.friendsIncoming > 0);
    if (window.TailUi && window.TailUi.syncAccountBadge) window.TailUi.syncAccountBadge();
    if (window.TailPush) window.TailPush.render();
  }

  function submitAccount() {
    if (accBusy) return;
    const nick = $('#acc-nick').value.trim().toLowerCase();
    const password = $('#acc-password').value;
    if (!nick) { toast('Введите ник', { icon: 'warn', kind: 'warn' }); $('#acc-nick').focus(); return; }
    if (accTab === 'register' && !/^[a-z0-9][a-z0-9._-]{2,19}$/.test(nick)) {
      toast('Ник: 3–20 символов, латиница, цифры, точка, дефис или подчёркивание', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 5200 });
      $('#acc-nick').focus();
      return;
    }
    if (password.length < 8) { toast('Пароль короче 8 символов', { icon: 'warn', kind: 'warn' }); $('#acc-password').focus(); return; }
    if (accTab === 'register' && !$('#acc-consent').checked) {
      toast('Нужно согласие на обработку персональных данных', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 4200 });
      $('#acc-consent-row').classList.add('nudge');
      setTimeout(() => $('#acc-consent-row').classList.remove('nudge'), 1600);
      return;
    }
    const btn = $('#btn-acc-submit');
    accBusy = true;
    btn.disabled = true;
    const req = accTab === 'register'
      ? API.register(nick, password, {
        // не подставляем демо-«Бублика»: если кличку не ввели, спросим позже в профиле
        name: $('#acc-pet-name').value.trim() || 'Собака',
        breed: $('#acc-pet-breed').value.trim(),
        gender: S.pet.gender, avatar: accAvatar,
        age: S.pet.age, weight: S.pet.weight,
      }, $('#acc-consent').checked)
      : API.login(nick, password);
    req.then(res => {
      relay.owner = Object.assign({}, res.owner, { consentAt: res.consent_at || null });
      relay.pets = res.pets || [];
      if (res.mail) relay.mail = res.mail;
      relay.lastNearbyAt = 0;
      relay.deleteRequestedAt = res.delete_requested_at || null;
      relay.token = 's' + Date.now();
      accPetId = relay.pets[0] ? relay.pets[0].id : null;
      $('#acc-password').value = '';
      // Если сервер выдал код восстановления — окно оставляем открытым:
      // он показывается на его месте, и его нужно успеть сохранить.
      if (!res.recovery_code) closeModal('modal-account');
      renderNearby();
      updateAccountHint();
      renderAccount();
      fetchThreads();
      loadHazards(true);
      startRelayPolling();
      // питомцы с сервера становятся питомцами приложения: демо-Бублик
      // (или собака с прошлого входа) больше не висит в профиле
      adoptServerPets({ fresh: accTab === 'register' });
      if (res.recovery_code) {
        // код восстановления показывается ОДИН раз: второй раз сервер его не отдаст
        showRecoveryCode(res.recovery_code, accTab === 'register' ? 'Аккаунт создан' : 'Пароль изменён');
      } else if (accTab === 'register') {
        toast(`Аккаунт создан · @${relay.owner.nick}`, { icon: 'shield', kind: 'ok', stack: '#toast-stack-nearby', time: 4200 });
      } else {
        toast(`С возвращением, @${relay.owner.nick}`, { icon: 'shield', kind: 'ok', stack: '#toast-stack-nearby', time: 4200 });
      }
      if (res.consent_at == null) {
        // аккаунт создан до появления согласия: предлагаем дать его явно
        relay.needsConsent = true;
        setTimeout(() => { openDataScreen(); toast('Подтвердите согласие на обработку данных', { icon: 'shield', kind: 'warn', stack: '#toast-stack-nearby', time: 4600 }); }, 500);
      }
      // уведомления о сообщениях: если уже разрешены — включаем фоновые проверки;
      // если ещё не спрашивали, спросим один раз после входа
      if (pushPermission() === 'granted') enableBackgroundChecks();
      else if (pushPermission() === 'default' && !S.settings.pushAsked) {
        S.settings.pushAsked = true; store.save();
        setTimeout(() => {
          toast('Разрешить уведомления о новых сообщениях?', {
            icon: 'bell', kind: 'ok', stack: '#toast-stack-nearby', time: 7000,
            action: { label: 'Разрешить', run: () => { const b = $('#btn-enable-push'); if (b) b.click(); } },
          });
        }, 1400);
      }
      if (isNearbyOn()) syncPresenceOnServer(S.nearbyDuration);
    }).catch(err => {
      toast(err.message || 'Не получилось', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 5200 });
      if (accTab === 'login' && API.isDemo) $('#acc-tabs [data-atab="register"]').classList.add('nudge');
      setTimeout(() => { const b = $('#acc-tabs [data-atab="register"]'); if (b) b.classList.remove('nudge'); }, 1600);
    }).finally(() => { accBusy = false; btn.disabled = false; renderAccount(); });
  }

  /** Показывает код восстановления и блокирует остальной экран, пока его не сохранят. */
  function showRecoveryCode(code, title) {
    // Код живёт вне формы: после регистрации форма прячется, а код должен остаться
    // на экране, пока его не сохранят.
    // после регистрации показываем код вместо формы; после восстановления
    // пользователь не вошёл — экран восстановления прячем, а код кладём в форму
    const wasRegister = accTab === 'register' && !!relay.owner;
    $('#acc-recover-panel').classList.add('hidden');
    $('#acc-main-panel').classList.remove('hidden');
    $('#acc-auth').classList.toggle('hidden', wasRegister);
    $('#recovery-sheet').classList.toggle('hidden', !wasRegister);
    $('#recovery-sheet-code').textContent = wasRegister ? code : '';
    if (!wasRegister) return rememberAfterRecover(code);
    $('#recovery-sheet').scrollIntoView({ block: 'center', behavior: 'smooth' });
    toast(`${title}. Сохраните код восстановления`, { icon: 'shield', kind: 'warn', stack: '#toast-stack-nearby', time: 6000 });
  }

  /** После восстановления пользователь не вошёл: показываем код отдельным окном. */
  function rememberAfterRecover(code) {
    closeModal('modal-account');
    $('#recovery-modal-code').textContent = code;
    setTimeout(() => openModal('modal-recovery'), 200);
  }

  /** Восстановление пароля по нику и коду: почты у нас нет, это единственный путь. */
  function openRecoverScreen() {
    $('#acc-main-panel').classList.add('hidden');
    $('#acc-recover-panel').classList.remove('hidden');
    const nick = $('#acc-nick').value.trim().toLowerCase();
    if (nick) $('#rec-nick').value = nick;
    $('#rec-nick').focus();
  }

  function submitRecover() {
    if (accBusy) return;
    const nick = $('#rec-nick').value.trim().toLowerCase();
    const code = $('#rec-code').value.trim();
    const password = $('#rec-password').value;
    if (!nick || !code) { toast('Введите ник и код восстановления', { icon: 'warn', kind: 'warn' }); return; }
    if (password.length < 8) { toast('Пароль короче 8 символов', { icon: 'warn', kind: 'warn' }); $('#rec-password').focus(); return; }
    const btn = $('#btn-recover-submit');
    accBusy = true;
    btn.disabled = true;
    API.recover(nick, code, password).then(res => {
      $('#rec-code').value = '';
      $('#rec-password').value = '';
      $('#acc-recover-panel').classList.add('hidden');
      $('#acc-main-panel').classList.remove('hidden');
      accTab = 'login';
      showRecoveryCode(res.recovery_code, 'Пароль изменён');
      setTimeout(() => toast('Войдите с новым паролем', { icon: 'lock', kind: 'ok', stack: '#toast-stack-nearby' }), 600);
    }).catch(err => {
      toast(err.message || 'Не получилось восстановить', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 5200 });
    }).finally(() => { accBusy = false; btn.disabled = false; });
  }

  /**
   * Выход. Аккаунт на сервере никуда не девается — закрывается только сессия.
   * Приватные данные, приехавшие с сервера (профиль питомца, напоминания,
   * прививки, переписка), с устройства убираем: за телефоном может сесть другой
   * человек. Прогулки остаются — это записи устройства, они никуда не уходят.
   */
  function logoutAccount(opts) {
    const o = Object.assign({ confirm: true }, opts || {});
    if (o.confirm && relay.owner
      && !window.confirm('Выйти из аккаунта @' + relay.owner.nick + '?\n\nПитомцы, напоминания и переписка исчезнут с этого устройства — войти можно снова тем же ником. Прогулки останутся.')) return;
    // пуши привязаны к аккаунту: при выходе отписываемся, иначе на телефон
    // продолжат приходить сообщения того, кто вышел
    const pushOff = window.TailPush ? window.TailPush.disable({ silent: true }) : Promise.resolve();
    pushOff.catch(() => {}).finally(() => API.logout()).catch(() => {}).finally(() => {
      const walks = (S.pets.find(p => p.id === S.petId) || S.pets[0] || {}).walks || [];
      relay.owner = null; relay.pets = []; relay.threads = []; relay.nearby = []; relay.unread = 0; accPetId = null;
      // уведомления принадлежат аккаунту: после выхода их не показываем
      alerts.items = []; alerts.unread = 0; alerts.total = 0; alerts.loaded = false;
      stopAlertPolling(); renderAlerts();
      relay.token = 's' + Date.now();
      stopRelayPolling();
      chatState().chatThread = null;
      // чистим только то, что пришло с сервера; остальное — локальные данные
      const localOnly = S.pets.filter(p => !p.serverId);
      if (localOnly.length) {
        S.pets = localOnly;
        if (!S.pets.some(p => p.id === S.petId)) S.petId = S.pets[0].id;
      } else {
        // демо-«Бублика» после выхода не показываем: это не данные пользователя
        const fresh = {
          id: 'pet-local', name: 'Мой питомец', breed: '—', age: '—', weight: '—',
          gender: 'Мальчик', avatar: '🐕', note: '',
          walks, reminders: [], vaccines: [],
        };
        S.pets = [fresh];
        S.petId = fresh.id;
      }
      store.save();
      // форма входа не должна хранить чужие значения с прошлой сессии
      accTab = 'login';
      ['#acc-nick', '#acc-password', '#acc-pet-name', '#acc-pet-breed'].forEach(sel => { const el = $(sel); if (el) el.value = ''; });
      if ($('#acc-consent')) $('#acc-consent').checked = false;
      if ($('#acc-password')) $('#acc-password').value = '';
      $('#acc-recover-panel').classList.add('hidden');
      $('#acc-main-panel').classList.remove('hidden');
      renderPetSwitch(); renderHealth(); renderWalk(); renderNearby();
      renderAccount(); updateAccountHint();
      const open = ['modal-account', 'modal-chat', 'modal-data'];
      open.forEach(id => closeModal(id));
      // на экране чатов после выхода показываем «войдите», а не чужой список
      if (currentScreen === 'chats') renderChatsScreen();
      if (window.TailUi) window.TailUi.onLogout();
      toast('Вы вышли из аккаунта. Прогулки остались на устройстве', { icon: 'lock', stack: '#toast-stack-nearby', time: 4200 });
    });
  }

  (function bindAccount() {
    $$('#acc-tabs .seg').forEach(b => b.addEventListener('click', () => {
      accTab = b.dataset.atab; renderAccount();
    }));
    const picker = $('#acc-avatars');
    if (picker) {
      picker.innerHTML = API.AVATARS.map(a => `<button class="avatar-opt ${a === accAvatar ? 'sel' : ''}" data-avatar="${a}">${a}</button>`).join('');
      picker.querySelectorAll('[data-avatar]').forEach(b => b.addEventListener('click', () => {
        accAvatar = b.dataset.avatar;
        picker.querySelectorAll('.avatar-opt').forEach(x => x.classList.toggle('sel', x === b));
      }));
    }
    $('#btn-acc-submit').addEventListener('click', submitAccount);
    // Код восстановления: показываем один раз, пока пользователь не подтвердит
    $('#btn-recovery-done').addEventListener('click', () => {
      $('#recovery-sheet').classList.add('hidden');
      $('#recovery-sheet-code').textContent = '';
      $('#acc-auth').classList.remove('hidden');
      closeModal('modal-account');
      setTimeout(() => {
        if (relay.needsConsent || !(relay.owner && relay.owner.consentAt)) openDataScreen();
      }, 200);
    });
    $('#btn-recovery-copy').addEventListener('click', () => {
      const code = $('#recovery-sheet-code').textContent;
      const fallback = () => {
        const ta = document.createElement('textarea');
        ta.value = code;
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch {}
        ta.remove();
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).catch(fallback);
      } else fallback();
      toast('Код скопирован', { icon: 'shield', kind: 'ok', stack: '#toast-stack-nearby' });
    });
    $('#btn-open-recover').addEventListener('click', openRecoverScreen);
    /* ---------- профиль: имя и почта (шаг 5) ---------- */
    /*
     * Кнопка — #btn-save-acc-profile. Раньше здесь стоял #btn-save-profile,
     * и это был баг: такой же id есть у кнопки в окне питомца выше по разметке,
     * поэтому querySelector возвращал её — обработчик вешался на неё, а
     * «Сохранить имя» в профиле аккаунта не работало вовсе.
     */
    $('#btn-save-acc-profile').addEventListener('click', () => {
      if (!relay.owner) return;
      const name = $('#acc-name').value.trim();
      // без настроенной почты адрес не трогаем: поля нет, и менять нечего
      const mailOn = !!(relay.mail && relay.mail.enabled);
      const email = mailOn ? $('#acc-email').value.trim().toLowerCase() : (relay.owner.email || '');
      const password = $('#acc-email-pass').value;
      const patch = {};
      if (name !== (relay.owner.name || '')) patch.name = name;
      if (email !== (relay.owner.email || '')) {
        if (!email) {
          // убрать почту — тоже смена адреса, но без пароля: удалить адрес
          // и так может только владелец сессии, а вреда от этого нет
          patch.email = '';
        } else {
          if (!password) {
            toast('Чтобы сохранить почту, введите текущий пароль', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 4600 });
            $('#acc-email-pass').focus();
            return;
          }
          patch.email = email;
          patch.password = password;
        }
      }
      if (!Object.keys(patch).length) { toast('Всё уже сохранено', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' }); return; }
      const btn = $('#btn-save-acc-profile');
      btn.disabled = true;
      API.saveProfile(patch)
        .then(res => {
          relay.owner = Object.assign({}, relay.owner, res.owner || {});
          $('#acc-email-pass').value = '';
          $('#acc-email-pass-wrap').classList.add('hidden');
          // сохранено — поля снова считаются «как на сервере»
          if ($('#acc-name')) delete $('#acc-name').dataset.dirty;
          if ($('#acc-email')) delete $('#acc-email').dataset.dirty;
          renderAccount();
          toast(patch.email !== undefined ? 'Почта для восстановления сохранена' : 'Имя сохранено', { icon: 'shield', kind: 'ok', stack: '#toast-stack-nearby' });
          // renderAccount уже выше обновил подпись под полями (в т.ч. про почту)
        })
        .catch(err => toast(err.message || 'Не удалось сохранить', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 5200 }))
        .finally(() => { btn.disabled = false; });
    });

    /* ---------- «забыл пароль» → ссылка на почту ---------- */
    function openForgot() {
      $('#acc-main-panel').classList.add('hidden');
      $('#acc-forgot-panel').classList.remove('hidden');
      const email = $('#forgot-email');
      if (email) { email.value = ''; email.focus(); }
    }
    $('#btn-open-forgot').addEventListener('click', openForgot);
    $('#btn-forgot-cancel').addEventListener('click', () => {
      $('#acc-forgot-panel').classList.add('hidden');
      $('#acc-main-panel').classList.remove('hidden');
    });
    $('#btn-forgot-submit').addEventListener('click', () => {
      const email = $('#forgot-email').value.trim();
      if (!email) { toast('Введите почту из профиля', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }); $('#forgot-email').focus(); return; }
      const btn = $('#btn-forgot-submit');
      btn.disabled = true;
      API.forgot(email)
        .then(res => {
          // Ответ не подтверждает, есть ли такой аккаунт: это тоже персональные данные
          const note = $('#forgot-note');
          if (note) note.textContent = (res && res.message) || 'Если такой адрес есть в аккаунте, письмо со ссылкой уже отправлено.';
          toast('Проверьте почту: письмо со ссылкой на смену пароля', { icon: 'send', kind: 'ok', stack: '#toast-stack-nearby', time: 6000 });
        })
        .catch(err => toast(err.message || 'Не удалось отправить письмо', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 5200 }))
        .finally(() => { btn.disabled = false; });
    });
    $('#forgot-email').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btn-forgot-submit').click(); });
    $('#btn-recover-submit').addEventListener('click', submitRecover);
    $('#btn-recover-cancel').addEventListener('click', () => {
      $('#acc-recover-panel').classList.add('hidden');
      $('#acc-forgot-panel').classList.add('hidden');
      $('#acc-main-panel').classList.remove('hidden');
    });
    $('#acc-password').addEventListener('keydown', e => { if (e.key === 'Enter') submitAccount(); });
    $('#btn-acc-logout').addEventListener('click', () => logoutAccount());
    $('#acc-open-nearby').addEventListener('click', () => {
      closeModal('modal-account');
      goto('chats'); openChatPanel('people');
      setTimeout(() => toggleNearby(isNearbyOn() ? 0 : 30), 260);
    });
    $('#acc-threads').addEventListener('click', () => { closeModal('modal-account'); openThreads(); });
  })();

  /* ================= данные и приватность (152-ФЗ) ================= */
  /**
   * Тексты документов. Версия должна совпадать с CONSENT_VERSION на сервере.
   *
   * Здесь только согласие — короткий текст формы. Политика и условия живут
   * единственным экземпляром на сервере (src/legal.js, /privacy и /terms):
   * раньше копия политики лежала ещё и тут, и к моменту шага 4 в ней уже
   * не было ни срока хранения жалоб, ни устройств. Две копии юридического
   * текста расходятся всегда — поэтому копия удалена, а не синхронизирована.
   */
  const DOCS = {
    consent: {
      title: 'Согласие на обработку ПДн',
      html: `
        <p class="doc-meta">Редакция от 13.12.2026 · версия ${(API.CONSENT_VERSION || '2026-12-13')}</p>
        <p>Отмечая галочку при регистрации, я свободно, своей волей и в своём интересе даю согласие на обработку моих персональных данных оператору приложения «Хвост Рядом» (${location.host}).</p>
        <h3>Состав данных</h3>
        <p>Ник, пароль (в виде хеша), кличка и витрина питомца, приблизительная зона ~200 м, текст сообщений, жалобы и блокировки.</p>
        <p><b>По желанию:</b> имя (как к вам обращаться и как подписывать сообщения). Адрес электронной почты — только если сервис отправляет письма: он нужен исключительно для восстановления пароля, не публикуется, другим владельцам не показывается, для рассылок и рекламы не используется. Телефон и точный адрес не запрашиваются.</p>
        <h3>Цели</h3>
        <p>Создание аккаунта, вход, показ владельцев рядом, переписка между владельцами, восстановление доступа к аккаунту (по коду или по ссылке на указанную вами почту), модерация и защита от злоупотреблений.</p>
        <h3>Действия</h3>
        <p>Сбор, запись, систематизация, накопление, хранение, уточнение, извлечение, использование, удаление. Обработка автоматизированная, базы — на территории РФ.</p>
        <h3>Срок и отзыв</h3>
        <p>Имя и почту можно удалить в профиле в любой момент — тогда восстановление остаётся только по коду из регистрации. Ссылка для смены пароля живёт час и хранится в виде хеша.</p>
        <p>Согласие действует до удаления аккаунта. Отозвать можно в любой момент: «Мои данные и приватность» → «Удалить аккаунт и данные». После отзыва обработка прекращается, данные стираются через 30 дней.</p>
        <p>Дата и версия согласия сохраняются в аккаунте и видны при выгрузке данных.</p>`
    },
  };

  function openDoc(kind) {
    const doc = DOCS[kind];
    if (!doc) return;
    $('#doc-title').textContent = doc.title;
    $('#doc-body').innerHTML = doc.html;
    openModal('modal-doc');
  }

  function renderDataState() {
    const until = relay.deleteRequestedAt;
    $('#data-delete-state').textContent = until ? 'Удаление запланировано' : 'Удаление аккаунта';
    $('#data-delete-box').classList.toggle('hidden', !!until);
    $('#btn-delete-account').classList.toggle('hidden', !!until);
    $('#btn-cancel-delete').classList.toggle('hidden', !until);
    $('#acc-data-sub').textContent = until ? 'аккаунт удаляется — можно отменить' : 'выгрузка и удаление аккаунта';
    const missing = $('#data-consent-missing');
    if (missing) {
      // показываем блок, если согласие не зафиксировано — независимо от того,
      // как пользователь сюда попал (регистрация, вход, старый аккаунт)
      const needsConsent = !!(relay.needsConsent || !(relay.owner && relay.owner.consentAt));
      missing.classList.toggle('hidden', !needsConsent);
      $('#btn-give-consent').classList.toggle('hidden', !needsConsent);
    }
    if (until) {
      $('#data-note').textContent = `Запрос на удаление от ${dayLabel(new Date(until).getTime())}. Данные стираются через 30 дней; вход до этой даты отменяет удаление.`;
    } else {
      $('#data-note').textContent = 'Точные координаты не хранятся: только приблизительная зона ~200 м. Пароль хранится как scrypt-хеш и в выгрузку не попадает.';
    }
  }

  /*
   * «Мои устройства»: список сессий аккаунта. Токенов сервер не отдаёт, поэтому
   * по списку нельзя войти. Отозвать текущее устройство нельзя кнопкой в списке
   * (для этого есть «Выйти»), иначе человек выкинул бы себя случайным нажатием
   * — на сервере такая попытка разрешена и просто закрывает сессию.
   */
  function deviceLabel(row) {
    const when = dayLabel(new Date(row.last_seen_at || row.created_at).getTime());
    const created = dayLabel(new Date(row.created_at).getTime());
    if (row.current) return { title: 'Это устройство', sub: `вход ${created} · активно ${when}` };
    return { title: 'Другое устройство', sub: `вход ${created} · последняя активность ${when}` };
  }
  function renderDevices() {
    const box = $('#devices-list');
    if (!box) return;
    if (!relay.owner) { box.textContent = ''; return; }
    API.sessions().then(res => {
      const list = (res && res.sessions) || [];
      const others = list.filter(x => !x.current).length;
      const btn = $('#btn-revoke-others');
      if (btn) btn.classList.toggle('hidden', others === 0);
      if (!list.length) {
        box.innerHTML = '<p class="micro">Устройств не найдено.</p>';
        return;
      }
      box.innerHTML = list.map(row => {
        const l = deviceLabel(row);
        return `<div class="device-row" data-device="${Number(row.id)}">
          <div class="device-main"><b>${escapeHTML(l.title)}</b><small>${escapeHTML(l.sub)}</small></div>
          ${row.current
            ? '<span class="device-now">сейчас</span>'
            : '<button class="device-out" type="button" data-revoke="' + Number(row.id) + '">Отозвать</button>'}
        </div>`;
      }).join('');
      $$('#devices-list [data-revoke]').forEach(b => b.addEventListener('click', () => {
        const id = Number(b.dataset.revoke);
        b.disabled = true;
        API.revokeSession(id)
          .then(() => { toast('Вход на этом устройстве закрыт', { icon: 'lock', kind: 'ok', stack: '#toast-stack-nearby' }); renderDevices(); })
          .catch(err => { b.disabled = false; toast(err.message || 'Не удалось отозвать', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }); });
      }));
    }).catch(() => {
      box.innerHTML = '<p class="micro">Список устройств сейчас недоступен.</p>';
    });
  }

  function openDataScreen() {
    if (!relay.owner) { openAccount(); return; }
    closeAllModals();
    $('#data-password').value = '';
    renderDataState();
    renderDevices();
    openModal('modal-data');
  }

  function exportData() {
    API.myData().then(data => {
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `tail-my-data-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast('Выгрузка готова: файл JSON сохранён', { icon: 'download', kind: 'ok', stack: '#toast-stack-nearby' });
    }).catch(err => toast(err.message || 'Не удалось выгрузить данные', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }

  function deleteAccount() {
    const password = $('#data-password').value;
    if (!password) { toast('Введите пароль для подтверждения', { icon: 'warn', kind: 'warn' }); $('#data-password').focus(); return; }
    if (!window.confirm('Удалить аккаунт вместе с питомцами и перепиской? Данные стираются через 30 дней, до этого можно передумать и войти снова.')) return;
    API.deleteAccount(password).then(res => {
      $('#data-password').value = '';
      relay.owner = null; relay.pets = []; relay.threads = []; relay.nearby = []; relay.unread = 0;
      relay.deleteRequestedAt = null; relay.token = 's' + Date.now();
      stopRelayPolling();
      closeAllModals();
      renderNearby(); updateAccountHint();
      toast(res.text || 'Аккаунт удаляется', { icon: 'trash', kind: 'warn', stack: '#toast-stack-nearby', time: 5200 });
    }).catch(err => toast(err.message || 'Не удалось удалить аккаунт', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }

  function cancelDelete() {
    API.cancelDelete().then(res => {
      relay.deleteRequestedAt = null;
      renderDataState();
      toast(res.text || 'Удаление отменено', { icon: 'check', kind: 'ok', stack: '#toast-stack-nearby' });
    }).catch(err => toast(err.message || 'Не удалось отменить', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }

  (function bindData() {
    $('#btn-give-consent').addEventListener('click', () => {
      API.consent(API.CONSENT_VERSION).then(() => {
        relay.needsConsent = false;
        $('#acc-consent').checked = true;
        renderDataState();
        toast('Согласие зафиксировано', { icon: 'shield', kind: 'ok', stack: '#toast-stack-nearby' });
      }).catch(err => toast(err.message || 'Не удалось', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
    });
    $('#acc-data').addEventListener('click', openDataScreen);
    $('#btn-export-data').addEventListener('click', exportData);
    const revokeOthers = $('#btn-revoke-others');
    if (revokeOthers) revokeOthers.addEventListener('click', () => {
      if (!window.confirm('Выйти на всех устройствах, кроме этого? Остальные сессии закроются сразу.')) return;
      revokeOthers.disabled = true;
      API.revokeOtherSessions()
        .then(res => {
          toast(`Закрыто устройств: ${Number(res && res.revoked) || 0}`, { icon: 'lock', kind: 'ok', stack: '#toast-stack-nearby' });
          renderDevices();
        })
        .catch(err => toast(err.message || 'Не удалось', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }))
        .finally(() => { revokeOthers.disabled = false; });
    });
    $('#btn-delete-account').addEventListener('click', deleteAccount);
    $('#btn-cancel-delete').addEventListener('click', cancelDelete);
    /*
     * Политика и условия теперь живут отдельными страницами (/privacy, /terms):
     * их можно открыть без входа и без скриптов, чего требует 152-ФЗ и что
     * просят магазины приложений. Ссылки в кабинете — обычные <a>.
     * Короткие тексты (согласие) остаются окном: это часть формы, а не
     * публичный документ.
     */
    $('#btn-doc-consent').addEventListener('click', () => openDoc('consent'));
    // Ссылки «Мне 18 лет, даю согласие…» в форме регистрации: модалка удобнее
    // перехода на другую страницу, но Ctrl/Cmd-клик должен открывать /privacy
    $$('[data-doc]').forEach(b => b.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // пусть откроется ссылка
      e.preventDefault();
      openDoc(b.dataset.doc);
    }));
  })();

  /* ---------- «Позвать друзей»: поделиться приложением ---------- */
  /*
   * Зачем отдельное окно, если можно было бы «просто скопировать ссылку».
   * Зовут обычно из мессенджера, а не из буфера обмена: на телефоне работает
   * нативное «Поделиться» (там сразу WhatsApp, Telegram, СМС), на компьютере
   * его нет — там остаётся копирование. Отправляем ОДНУ И ТУ ЖЕ ссылку и
   * никогда не подставляем в неё ник или питомца: приглашение не должно
   * раскрывать, кто именно его отправил, — иначе ссылка, пересланная дальше,
   * становится утечкой.
   *
   * Функция живёт на уровне модуля, а не внутри блока кабинета: её же зовёт
   * пустой список переписок через window.TailApp.
   */
  function inviteAppLink() {
    // ?from=share — только метка «пришли по ссылке»: никого не идентифицирует,
    // но по ней можно понять в метриках, что приглашения работают
    return location.origin + location.pathname + '?from=share';
  }
  /** Копирование с фолбэком: Clipboard API есть не везде и не всегда разрешён. */
  async function copyPlain(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* ниже — старый способ */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const done = document.execCommand('copy');
      ta.remove();
      return done;
    } catch { return false; }
  }
  function openInviteApp() {
    const link = inviteAppLink();
    const field = $('#inv-app-link');
    if (field) field.value = link;
    const btn = $('#btn-invite-app-share');
    // «Поделиться» есть не везде: на компьютере и в старых браузерах его нет —
    // тогда кнопка просто не показывается, остаётся копирование
    if (btn) btn.classList.toggle('hidden', typeof navigator.share !== 'function');
    closeModal('modal-account');
    openModal('modal-invite-app');
  }
  $('#acc-invite').addEventListener('click', openInviteApp);
  $('#btn-invite-app-share').addEventListener('click', async () => {
    const link = inviteAppLink();
    try {
      await navigator.share({
        title: 'Хвост Рядом',
        text: 'Приложение для собачников: видно, кто гуляет рядом, и можно договориться о прогулке.',
        url: link,
      });
    } catch (err) {
      // человек закрыл системное окно — это не ошибка, молчим
      if (err && err.name === 'AbortError') return;
      const ok = await copyPlain(link);
      toast(ok ? 'Ссылка скопирована' : 'Скопируйте ссылку из поля выше', { icon: 'send', kind: ok ? 'ok' : 'warn', stack: '#toast-stack-nearby' });
    }
  });
  $('#btn-invite-app-copy').addEventListener('click', async () => {
    const link = $('#inv-app-link').value || inviteAppLink();
    const ok = await copyPlain(link);
    toast(ok ? 'Ссылка скопирована — отправьте её друзьям' : 'Выделите ссылку в поле и скопируйте', { icon: 'send', kind: ok ? 'ok' : 'warn', stack: '#toast-stack-nearby' });
  });


  /* ================= переписки ================= */
  /*
   * Сами переписки и общий чат живут в js/chat.js: в app.js остались только
   * переходы из карты, кабинета и пушей. Тонкие обёртки ниже сохраняют
   * привычные имена, чтобы остальной код читался как раньше.
   */
  function chatModule() { return window.TailChat || null; }
  function chatState() { const m = chatModule(); return m ? m.state() : { chatThread: null }; }
  function openThreads() { goto('chats'); }
  const CHAT_PANELS = { threads: '#panel-threads', people: '#panel-people', friends: '#panel-friends' };
  /**
   * Панель экрана «Общение»: переписки, «кто рядом», друзья. Выбор
   * запоминается на время сессии — вернувшись на вкладку, человек видит то,
   * что смотрел, а не сбрасывается на «Переписки».
   */
  let chatPanel = 'threads';
  function showChatPanel(name) {
    if (!CHAT_PANELS[name]) name = 'threads';
    chatPanel = name;
    Object.entries(CHAT_PANELS).forEach(([key, sel]) => {
      const el = $(sel);
      if (el) el.classList.toggle('hidden', key !== name);
    });
    $$('#chats-tabs [data-ctab]').forEach(b => b.classList.toggle('active', b.dataset.ctab === name));
    if (name === 'people') setTimeout(() => { nearbyMap.resize(); nearbyMap.draw(); }, 30);
  }
  /** Открыть конкретную панель экрана «Общение» (например, «Кто рядом»). */
  function openChatPanel(name) { showChatPanel(name); }
  /** Экран «Общение»: переписки, «кто рядом» и друзья в одном месте. */
  function renderChatsScreen() {
    const m = chatModule();
    if (m && m.syncChatTabs) m.syncChatTabs();
    if (m && m.renderThreadList) m.renderThreadList();
    // полоску друзей рисует js/people.js — дергаем через его публичный API
    if (window.TailUi && window.TailUi.renderStrip) window.TailUi.renderStrip();
    showChatPanel(chatPanel);
  }
  function openThread(id) { const m = chatModule(); if (m) m.openThread(id); }
  function openGroupThread(id) { const m = chatModule(); if (m) m.openGroupThread(id); }
  function openGroupNew() { const m = chatModule(); if (m) m.openGroupNew(); }
  function openGroupMembers() { const m = chatModule(); if (m) m.openGroupMembers(); }
  function openInvite(token) { const m = chatModule(); if (m) m.openInvite(token); }
  function startChatWith(petId) { const m = chatModule(); if (m) m.startChatWith(petId); }
  function openChat(ref) { const m = chatModule(); if (m) m.openChat(ref); }
  function fetchThreads() { const m = chatModule(); return m ? m.fetchThreads() : Promise.resolve(); }
  function renderThreadBadge() { const m = chatModule(); if (m) m.renderThreadBadge(); }
  function computeUnread() { const m = chatModule(); if (m) m.computeUnread(); }
  function stopChatPolling() { const m = chatModule(); if (m) m.stopChatPolling(); }
  function deliverMessage(...args) { const m = chatModule(); if (m) m.deliverMessage(...args); }
  function sendChat(text, sticker) { const m = chatModule(); if (m) m.sendChat(text, sticker); }
  function createGroup() { const m = chatModule(); if (m) m.createGroup(); }
  function createGroupInvite() { const m = chatModule(); if (m) m.createGroupInvite(); }
  function addGroupMembersFromModal() { const m = chatModule(); if (m) m.addGroupMembersFromModal(); }
  function loadThread(initial) { const m = chatModule(); if (m) m.loadThread(initial); }

  /* ---------- уведомления в кабинете: список, значок, прочтение ---------- */

  /*
   * Пуш на телефоне — событие «прямо сейчас»: его смахивают, приложение
   * открывают позже. Поэтому каждая рассылка сохраняется в приложении:
   * в «Моём» → «Уведомления» и значком в шапке. Пока человек сам не нажмёт
   * «прочитано» или «удалить» — она на месте.
   */
  const alerts = { items: [], unread: 0, total: 0, loaded: false, busy: false };
  let alertsTimer = null;

  /** «5 минут назад» — для карточки уведомления. */
  function alertWhen(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const min = Math.round((Date.now() - d.getTime()) / 60000);
    if (min < 1) return 'только что';
    if (min < 60) return `${min} мин назад`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} ч назад`;
    const days = Math.round(h / 24);
    if (days === 1) return 'вчера';
    if (days < 7) return `${days} дн назад`;
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
  }

  /** Значок в шапке + строка в «Моём»: сколько непрочитанных. */
  function renderAlertsBadge() {
    // без аккаунта уведомлений нет — значок не показываем даже пустым
    const n = alerts.unread || 0;
    const txt = n > 9 ? '9+' : String(n);
    ['#alert-badge', '#alert-badge-nearby'].forEach(sel => {
      const b = $(sel);
      if (b) { b.textContent = txt; b.classList.toggle('hidden', !n); }
    });
    ['#btn-alerts', '#btn-alerts-nearby'].forEach(sel => {
      const b = $(sel);
      if (!b) return;
      // значок виден только вошедшему: без аккаунта уведомлений нет
      b.classList.toggle('hidden', !relay.owner);
      b.classList.toggle('has-new', !!n);
    });
    const row = $('#me-alerts-badge');
    if (row) { row.textContent = txt; row.classList.toggle('hidden', !n); }
    const sub = $('#me-alerts-sub');
    if (sub) sub.textContent = n ? `${n} новых` : (alerts.total ? `${alerts.total} ${walksWord(alerts.total)}` : 'сообщения от приложения');
  }

  function renderAlerts() {
    const box = $('#alerts-list');
    renderAlertsBadge();
    if (!box) return;
    if (!alerts.items.length) {
      box.innerHTML = '<p class="alerts-empty">Здесь появятся сообщения от приложения — например, новости и объявления. Пока ничего нет.</p>';
    } else {
      box.innerHTML = alerts.items.map(a => `
        <div class="alert-card${a.read ? '' : ' unread'}" data-alert="${Number(a.id)}">
          <span class="ac-ico">${a.kind === 'broadcast' ? '📣' : '🔔'}</span>
          <div class="ac-main">
            <div class="ac-title">${a.read ? '' : '<i class="ac-dot"></i>'}${escapeHTML(a.title || 'Хвост Рядом')}</div>
            <div class="ac-body">${escapeHTML(a.body || '')}</div>
            <div class="ac-time">${alertWhen(a.created_at)}${a.read ? ' · прочитано' : ''}</div>
          </div>
          <div class="ac-actions">
            ${a.read ? '' : `<button class="ac-btn" data-alert-read="${Number(a.id)}" aria-label="Отметить прочитанным"><svg><use href="#i-check"/></svg></button>`}
            <button class="ac-btn danger" data-alert-drop="${Number(a.id)}" aria-label="Удалить"><svg><use href="#i-trash"/></svg></button>
          </div>
        </div>`).join('');
      box.querySelectorAll('[data-alert-read]').forEach(b => b.addEventListener('click', (e) => {
        e.stopPropagation();
        markAlertsRead(Number(b.dataset.alertRead));
      }));
      box.querySelectorAll('[data-alert-drop]').forEach(b => b.addEventListener('click', (e) => {
        e.stopPropagation();
        dismissAlert(Number(b.dataset.alertDrop));
      }));
      // тап по самой карточке = «прочитал и открыл» (ссылка из рассылки)
      box.querySelectorAll('.alert-card').forEach(card => card.addEventListener('click', () => {
        const id = Number(card.dataset.alert);
        const item = alerts.items.find(a => Number(a.id) === id);
        if (!item) return;
        if (!item.read) markAlertsRead(id);
        const url = item.url || '';
        if (url && url !== './' && !/open=alerts/.test(url)) {
          const here = location.pathname.replace(/\/+$/, '');
          const target = new URL(url, location.href);
          // внешние ссылки — в новой вкладке, свои экраны — внутри приложения
          const sameApp = target.origin === location.origin && (target.pathname.replace(/\/+$/, '') === here || target.pathname.endsWith('/'));
          if (sameApp) {
            closeModal('modal-alerts');
            if (target.hash) location.hash = target.hash;
          } else {
            window.open(target.href, '_blank', 'noopener');
          }
        }
      }));
    }
    const note = $('#alerts-note');
    if (note) note.textContent = alerts.total
      ? `Всего ${alerts.total}, непрочитанных ${alerts.unread}. Хранятся 90 дней; удалённые не возвращаются.`
      : 'Уведомления от приложения хранятся здесь 90 дней. Удалённые не возвращаются.';
  }

  /** Список уведомлений с сервера. force — даже если уже загружали. */
  function fetchAlerts() {
    if (!relay.owner) return Promise.resolve(alerts);
    if (alerts.busy) return Promise.resolve(alerts);
    alerts.busy = true;
    const token = relay.token;
    return API.notifications(20).then(res => {
      if (token !== relay.token) return alerts; // ответ прошлой сессии
      alerts.items = res.items || [];
      alerts.unread = Number(res.unread || 0);
      alerts.total = Number(res.total || 0);
      alerts.loaded = true;
      renderAlerts();
      return alerts;
    }).catch(() => alerts).finally(() => { alerts.busy = false; });
  }

  function markAlertsRead(id) {
    const all = id === 'all';
    const item = !all && alerts.items.find(a => Number(a.id) === Number(id));
    if (item) { item.read = true; alerts.unread = Math.max(0, alerts.unread - 1); renderAlerts(); }
    return API.readNotification(all ? 'all' : Number(id)).then(res => {
      alerts.unread = Number(res.unread || 0);
      alerts.total = Number(res.total || 0);
      if (all) alerts.items.forEach(a => { a.read = true; });
      renderAlerts();
    }).catch(() => {});
  }

  function dismissAlert(id) {
    const all = id === 'all';
    const before = alerts.items.length;
    alerts.items = all ? [] : alerts.items.filter(a => Number(a.id) !== Number(id));
    const removed = before - alerts.items.length;
    alerts.total = Math.max(0, alerts.total - removed);
    const stillUnread = alerts.items.filter(a => !a.read).length;
    alerts.unread = stillUnread;
    renderAlerts();
    return API.dismissNotification(all ? 'all' : Number(id)).then(res => {
      alerts.unread = Number(res.unread || 0);
      alerts.total = Number(res.total || 0);
      renderAlerts();
    }).catch(() => {});
  }

  function openAlerts() {
    if (!relay.owner) { openAccount(); return; }
    if (!alerts.loaded) $('#alerts-list').innerHTML = '<p class="alerts-empty">Загружаем…</p>';
    renderAlerts();
    openModal('modal-alerts');
    // настройка уведомлений здесь же: покажем её, только если пуши не включены
    if (window.TailPush) window.TailPush.render();
    fetchAlerts();
  }

  /** Опрос уведомлений в фоне: значок обновляется и без пуша (например, на десктопе). */
  function startAlertPolling() {
    if (alertsTimer) return;
    alertsTimer = setInterval(() => {
      if (!relay.owner || document.hidden) return;
      fetchAlerts();
    }, 30000);
    fetchAlerts();
  }
  function stopAlertPolling() {
    if (alertsTimer) clearInterval(alertsTimer);
    alertsTimer = null;
  }

  /**
   * Ждём, пока приложение поймёт, кто мы (после перезагрузки это запрос /me).
   * Нужно для перехода из пуша: открывать список уведомлений до ответа сервера
   * бессмысленно — приложение ещё не знает, вошёл ли человек.
   */
  function waitForOwner(timeoutMs) {
    const limit = Date.now() + (timeoutMs || 5000);
    return new Promise((resolve) => {
      const tick = () => {
        if (relay.owner || Date.now() > limit) resolve(relay.owner || null);
        else setTimeout(tick, 120);
      };
      tick();
    });
  }

  /** Фоновое обновление: соседи и список диалогов (пока открыт экран «Рядом»). */
  /* ================= уведомления о новых сообщениях =================
     Три уровня, чтобы «новое сообщение» не терялось:
       1) значок с числом на вкладке «Рядом», в шапке «Рядом» и в заголовке окна;
       2) тост внутри приложения — виден с любого экрана;
       3) системное уведомление (Notification API): сразу, если вкладка открыта,
          и через service worker, если приложение свёрнуто/закрыто
          (регистрация Periodic Background Sync, где браузер это поддерживает).
     Пуш не персонализированный: сервер пушит только по запросу самой страницы,
     никаких push-серверов и токенов нет — тексты сообщений не покидают приложение. */

  const SEEN_KEY = 'tail-seen-msgs-v1';
  function seenMsgs() { try { return JSON.parse(localStorage.getItem(SEEN_KEY)) || {}; } catch { return {}; } }
  function markSeen(threadId, msgId) {
    const m = seenMsgs();
    if ((m[threadId] || 0) >= msgId) return;
    m[threadId] = msgId;
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(m)); } catch {}
  }
  /** Уже показывали это сообщение в уведомлении? */
  function isSeen(threadId, msgId) { return (seenMsgs()[threadId] || 0) >= msgId; }

  function pushPermission() {
    return ('Notification' in window) ? Notification.permission : 'unsupported';
  }
  function pushAllowed() {
    return S.settings.push && pushPermission() === 'granted';
  }

  /** Системное уведомление. Через service worker — чтобы работало и в фоне. */
  function notifyMessage(item) {
    if (!pushAllowed() || !item || !item.last) return false;
    if (item.group_id) {
      const title = `👥 ${item.title || 'Группа'}`;
      const body = (item.last.from_name ? item.last.from_name + ': ' : '') + (item.last.text || 'Новое сообщение');
      const tag = 'tail-group-' + item.group_id;
      const data = { type: 'tail-message', group_id: item.group_id, thread_id: null, url: location.pathname + '?open=group&id=' + item.group_id };
      const fallback = () => { try { new Notification(title, { body, tag }); } catch (e) {} };
      try {
        if (navigator.serviceWorker && navigator.serviceWorker.ready) {
          navigator.serviceWorker.ready.then(reg => {
            if (!reg.showNotification) return fallback();
            return Promise.resolve(reg.showNotification(title, {
              body, tag, data, icon: 'assets/icon-192.png', badge: 'assets/icon-192.png', renotify: true,
            })).catch(fallback);
          }).catch(fallback);
          return true;
        }
        if (Notification && Notification.permission === 'granted') { new Notification(title, { body, tag }); return true; }
      } catch (e) { /* запрещено политикой ОС */ }
      return false;
    }
    const title = `${item.peer.avatar || '🐕'} ${item.peer.name}`;
    const body = item.unread > 1 ? `${item.last.text} (+${item.unread - 1})` : (item.last.text || 'Новое сообщение');
    // адрес ведёт в этот чат: если приложение откроется заново по клику, оно
    // должно показать переписку, а не главный экран (?open=thread&id=N)
    const data = { type: 'tail-message', thread_id: item.thread_id, url: location.pathname + '?open=thread&id=' + Number(item.thread_id), tag: 'tail-msg-' + item.thread_id };
    const fallback = () => { try { new Notification(title, { body, tag: data.tag }); } catch (e) {} };
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(reg => {
          if (!reg.showNotification) return fallback();
          // showNotification возвращает промис: отказ (нет разрешения, лимит ОС)
          // не должен оставлять необработанную ошибку
          return Promise.resolve(reg.showNotification(title, {
            body, tag: data.tag, data, icon: 'assets/icon-192.png', badge: 'assets/icon-192.png', renotify: true,
          })).catch(fallback);
        }).catch(fallback);
        return true;
      }
      if (Notification && Notification.permission === 'granted') {
        new Notification(title, { body, tag: data.tag });
        return true;
      }
    } catch (e) { /* уведомления могут быть запрещены политикой ОС */ }
    return false;
  }

  /** Тост внутри приложения — виден с любого экрана. */
  function toastMessage(item) {
    const stack = currentScreen === 'nearby' ? '#toast-stack-nearby' : '#toast-stack';
    const who = item.group_id ? (item.last && item.last.from_name ? item.last.from_name + ' · ' : '') + item.title : item.peer.name;
    toast(`<b>${escapeHTML(who)}</b>: ${escapeHTML(item.last.text)}`, {
      html: true, icon: item.group_id ? 'group' : 'send', kind: 'ok', stack, time: 8000,
      action: { label: 'Открыть', run: () => (item.group_id ? openGroupThread(item.group_id) : openThread(item.thread_id)) },
    });
  }

  let inboxBusy = false;
  /**
   * Опрос «есть ли новое». Дешёвый запрос: только счётчики и последние сообщения.
   * Возвращает количество новых уведомлений, которые показали.
   */
  function pollInbox(opts) {
    const o = opts || {};
    if (!relay.owner || inboxBusy) return Promise.resolve(0);
    inboxBusy = true;
    const token = relay.token;
    return API.inbox().then(res => {
      if (token !== relay.token) return 0; // ответ прошлой сессии
      if (typeof res.unread === 'number') { relay.unread = res.unread; renderThreadBadge(); }
      let shown = 0;
      (res.items || []).forEach(item => {
        if (!item.last) return;
        const seenKey = item.group_id ? 'g' + item.group_id : item.thread_id;
        if (isSeen(seenKey, item.last.id)) return;
        markSeen(seenKey, item.last.id);
        // пока открыт этот же диалог и вкладка активна — не мешаем уведомлением
        const chatOpen = chatState().chatThread && (
          (item.group_id && chatState().chatThread.groupId === item.group_id)
          || (!item.group_id && chatState().chatThread.id === item.thread_id)
        ) && $('#modal-chat').classList.contains('on');
        if (chatOpen && document.visibilityState === 'visible') return;
        // «не беспокоить»: значок остаётся, тост и системное уведомление — нет
        if (item.muted) return;
        if (o.notify !== false) { notifyMessage(item); toastMessage(item); shown += 1; }
      });
      // полный список диалогов подтянем, если появилось новое
      if (shown || o.full) fetchThreads();
      return shown;
    }).catch(() => 0).finally(() => { inboxBusy = false; });
  }

  function startInboxPolling() {
    if (relay.inboxTimer) return;
    relay.inboxTimer = setInterval(() => {
      if (!relay.owner || document.hidden) return;
      pollInbox();
    }, 8000);
    pollInbox({ full: true });
  }
  function stopInboxPolling() {
    if (relay.inboxTimer) clearInterval(relay.inboxTimer);
    relay.inboxTimer = null;
  }
  // вернулись на вкладку — сразу проверяем, не пришло ли новое, пока было свёрнуто
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && relay.owner) pollInbox({ full: true });
  });

  /** Регистрация фоновой синхронизации: браузер будит service worker проверять /inbox. */
  async function enableBackgroundChecks() {
    if (!('serviceWorker' in navigator)) return false;
    try {
      const reg = await navigator.serviceWorker.ready;
      if (reg.periodicSync && 'permissions' in navigator) {
        const st = await navigator.permissions.query({ name: 'periodic-background-sync' }).catch(() => null);
        if (!st || st.state === 'granted') {
          await reg.periodicSync.register('tail-inbox', { minInterval: 15 * 60e3 });
          return true;
        }
      }
      // запасной вариант: одноразовая фоновая синхронизация (Chrome Android)
      if ('sync' in reg) { await reg.sync.register('tail-inbox'); return true; }
    } catch (e) { /* браузер не поддерживает — не ошибка */ }
    return false;
  }

  function startRelayPolling() {
    if (relay.pollTimer) return;
    relay.pollTimer = setInterval(() => {
      if (!relay.owner || document.hidden) return;
      if (currentScreen === 'nearby') fetchNearby();
      // метки опасностей: чужая отметка должна появиться сама, без перезагрузки
      loadHazards();
      fetchThreads();
    }, 12000);
    startInboxPolling();
    // уведомления кабинета живут отдельно от переписки: свой редкий опрос
    startAlertPolling();
  }
  function stopRelayPolling() {
    if (relay.pollTimer) clearInterval(relay.pollTimer);
    relay.pollTimer = null;
    stopInboxPolling();
    stopAlertPolling();
  }

  /*
   * Чат и клавиатура. На мобильных открытая клавиатура уменьшает видимую
   * высоту (visualViewport), и чат «уезжает»: поле ввода прячется под
   * клавиатурой, лента прыгает. При фокусе в поле ввода держим его в кадре
   * и прокручиваем ленту к последнему сообщению — но только внутри ленты,
   * страницу не двигаем.
   */
  (function bindChatViewport() {
    const input = $('#chat-text');
    if (!input) return;
    const keepInView = () => {
      const log = $('#chat-log');
      // Высота меняется после пересчёта карточки: прокручиваем ленту к низу
      // ещё раз в следующем кадре, иначе scrollTop упирается в старое значение
      // и последнее сообщение остаётся за кадром.
      const pin = () => { if (log) log.scrollTop = log.scrollHeight; };
      pin();
      requestAnimationFrame(pin);
      setTimeout(pin, 80);
      setTimeout(pin, 320);
      // iOS Safari подкручивает всю страницу к полю — возвращаем её на место
      const card = document.querySelector('#modal-chat .modal-card');
      if (card) card.scrollTop = 0;
      if (document.activeElement === input) window.scrollTo(0, 0);
    };
    input.addEventListener('focus', () => {
      keepInView();
      setTimeout(keepInView, 320);   // после анимации клавиатуры
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => {
        if (document.querySelector('#modal-chat.on')) {
          // сначала пересчитываем высоту карточки (--vvh/--kb-extra), потом
          // прокручиваем ленту: иначе прокрутка упирается в старый размер
          if (typeof window.TailApp === 'object' && window.TailApp.__syncViewport) window.TailApp.__syncViewport();
          keepInView();
        }
      });
    }
    // лента должна оставаться у последнего сообщения и при смене размера карточки
    const log = $('#chat-log');
    if (log && 'ResizeObserver' in window) {
      let raf = 0;
      new ResizeObserver(() => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => { if (document.querySelector('#modal-chat.on')) log.scrollTop = log.scrollHeight; });
      }).observe(log);
    }
  })();

  $('#chat-form').addEventListener('submit', e => {
    e.preventDefault();
    const input = $('#chat-text');
    const val = input.value;
    if (!val.trim()) return;
    // поле очищаем только когда сообщение уже нарисовано в ленте
    if (!chatState().chatThread) { toast('Откройте переписку, чтобы написать', { icon: 'send', kind: 'warn', stack: '#toast-stack-nearby' }); return; }
    input.value = '';
    sendChat(val, false);
    input.focus();   // клавиатура не должна закрываться после отправки
  });
  /* Переписки переехали в отдельную вкладку «Чаты»: из шапки «Рядом» кнопка
     убрана, там остались аккаунт и создание группы. */
  $('#btn-chats-new').addEventListener('click', () => openGroupNew());
  // сегменты «Переписки / Кто рядом / Друзья»
  $$('#chats-tabs [data-ctab]').forEach(b => b.addEventListener('click', () => showChatPanel(b.dataset.ctab)));
  // фильтр внутри переписок: «Все / Личные / Группы»
  $$('#threads-filter [data-ctf]').forEach(b => b.addEventListener('click', () => {
    const m = chatModule();
    if (m && m.setChatFilter) m.setChatFilter(b.dataset.ctf);
    $$('#threads-filter [data-ctf]').forEach(x => x.classList.toggle('active', x === b));
  }));
  // кнопка новой группы в шапке «Рядом» ушла вместе с экраном;
  // создание группы теперь всегда доступно из шапки «Общения»
  const btnGroupNew = $('#btn-group-new');
  if (btnGroupNew) btnGroupNew.addEventListener('click', openGroupNew);
  $('#group-create').addEventListener('click', createGroup);
  $('#group-friends-all').addEventListener('click', () => {
    const boxes = $$('#group-friends [data-gf-box]');
    if (!boxes.length) return;
    const allOn = boxes.every(b => b.checked);
    boxes.forEach(b => { b.checked = !allOn; const row = b.closest('.group-friend'); if (row) row.classList.toggle('on', b.checked); });
    $('#group-create').disabled = !boxes.some(b => b.checked);
  });
  $('#btn-chat-members').addEventListener('click', openGroupMembers);
  $('#group-add-btn').addEventListener('click', addGroupMembersFromModal);
  $('#group-invite').addEventListener('click', createGroupInvite);
  /*
   * Переименование группы (шаг 5).
   *
   * Форма прямо в окне состава группы, а не window.prompt: prompt блокирует
   * интерфейс, в PWA его часто нет вовсе, и на телефоне он выглядит как
   * системное «введите текст», из которого непонятно, что это про чат.
   *
   * Два права: создатель меняет название для всех, участник — только своё
   * (personal). Чужое название не перезаписывается, сервер это проверяет.
   */
  function applyGroupTitle(title, shared) {
    const ct = chatState().chatThread;
    if (ct) { ct.peer.name = title; }
    if ($('#chat-name')) $('#chat-name').textContent = title;
    if ($('#group-title-h')) $('#group-title-h').textContent = title;
    if ($('#group-rename-input')) $('#group-rename-input').value = title;
    const resetBtn = $('#group-rename-reset');
    if (resetBtn) resetBtn.classList.toggle('hidden', !(shared && shared !== title));
  }

  $('#group-rename-save').addEventListener('click', async () => {
    const ct = chatState().chatThread;
    if (!ct || !ct.groupId) return;
    const title = $('#group-rename-input').value.trim();
    if (!title) { toast('Введите название группы', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }); $('#group-rename-input').focus(); return; }
    const btn = $('#group-rename-save');
    btn.disabled = true;
    /*
     * Создатель ли я — спрашиваем у сервера, а не у локального списка.
     *
     * Здесь был настоящий баг: признак «создатель» брался из relay.groups, а
     * этот список приходит асинхронно. Если нажать «Сохранить» сразу после
     * входа (или в только что созданной группе, когда список ещё не обновился),
     * группы там не было — isOwner становился false, и запрос уходил с
     * personal: true. Сервер честно сохранял ЛИЧНОЕ название: у автора чат
     * переименовывался, у остальных — нет. Ровно то, что видел владелец.
     */
    let isOwner = false;
    try {
      const res = await API.group(ct.groupId);
      isOwner = !!(res && res.group && res.group.owner);
      if (res && res.group) {
        const mine = relay.groups.find(x => Number(x.id) === Number(ct.groupId));
        if (mine) { mine.title = res.group.title; mine.owner = isOwner; }
      }
    } catch (err) {
      toast(err.message || 'Не удалось проверить права на группу', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
      btn.disabled = false;
      return;
    }
    const g = relay.groups.find(x => Number(x.id) === Number(ct.groupId));
    API.renameGroup(ct.groupId, title, { personal: !isOwner })
      .then((res) => {
        // у создателя меняется общее название, у участника — личное
        const shared = isOwner ? title : (g && g.title_shared) || (res && res.title_shared) || '';
        applyGroupTitle(title, shared);
        // в локальном списке обновляем сразу: иначе повторное сохранение
        // (или шапка после закрытия окна) покажет старое название
        if (g) { g.title = title; g.title_shared = shared || g.title_shared; g.my_title = isOwner ? (g.my_title || null) : title; }
        // перечитываем и общее название, и свой список: сервер — источник правды
        fetchThreads();
        toast(isOwner ? 'Название группы обновлено у всех' : 'Своё название сохранено — его видите только вы', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' });
      })
      .catch(err => toast(err.message || 'Не удалось переименовать', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }))
      .finally(() => { btn.disabled = false; });
  });

  $('#group-rename-reset').addEventListener('click', () => {
    const ct = chatState().chatThread;
    if (!ct || !ct.groupId) return;
    const g = relay.groups.find(x => Number(x.id) === Number(ct.groupId));
    const shared = (g && g.title_shared) || '';
    if (!shared) return;
    API.renameGroup(ct.groupId, shared, { personal: true })
      .then(() => {
        applyGroupTitle(shared, shared);
        fetchThreads();
        toast('Снова общее название группы', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' });
      })
      .catch(err => toast(err.message || 'Не удалось вернуть название', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  });
  /** «Не беспокоить»: тишина на 8 часов — самый частый случай (вечер, работа). */
  $('#group-mute').addEventListener('click', () => {
    if (!chatState().chatThread || !chatState().chatThread.groupId) return;
    const gid = chatState().chatThread.groupId;
    const g = relay.groups.find(x => Number(x.id) === Number(gid));
    const muted = !!(g && g.muted);
    const act = muted ? API.unmuteGroup(gid) : API.muteGroup(gid, 0);
    act.then((res) => {
      if (g) g.muted = muted ? false : true;
      $('#group-mute').textContent = muted ? 'Не беспокоить' : 'Включить уведомления';
      toast(muted
        ? 'Уведомления группы снова включены'
        : `Не беспокоим до ${new Date(res.until).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })} — значок нового сообщения останется`,
        { icon: 'bell', kind: 'ok', stack: '#toast-stack-nearby' });
    }).catch(err => toast(err.message || 'Не удалось изменить настройку', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  });

  /**
   * Скрыть переписку из списка — не удалить. Общий чат остаётся у всех,
   * сообщения никуда не деваются; новое сообщение вернёт строку само.
   */
  $('#group-hide').addEventListener('click', () => {
    if (!chatState().chatThread || !chatState().chatThread.groupId) return;
    const gid = chatState().chatThread.groupId;
    const g = relay.groups.find(x => Number(x.id) === Number(gid));
    const hidden = !!(g && g.hidden);
    const act = hidden ? API.unhideChat('group', gid) : API.hideChat('group', gid);
    act.then(() => {
      if (g) g.hidden = !hidden;
      $('#group-hide').textContent = hidden ? 'Скрыть из переписок' : 'Показать в переписках';
      fetchThreads();
      toast(hidden ? 'Группа снова в переписках' : 'Группа скрыта из списка — переписка осталась', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' });
    }).catch(err => toast(err.message || 'Не удалось', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  });

  /** Выход участника: доступ к переписке закрывается, группа у остальных остаётся. */
  $('#group-leave').addEventListener('click', () => {
    if (!chatState().chatThread || !chatState().chatThread.groupId) return;
    const gid = chatState().chatThread.groupId;
    if (!window.confirm('Выйти из группы? Переписка закроется, вернуть вас может только создатель.')) return;
    leaveGroup(gid);
  });

  function leaveGroup(gid) {
    const myId = relay.owner && relay.owner.id;
    if (!myId) { toast('Не удалось определить аккаунт', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }); return; }
    API.removeGroupMember(gid, myId)
      .then(() => {
        closeModal('modal-group');
        closeModal('modal-chat');
        chatState().chatThread = null;
        stopChatPolling();
        fetchThreads();
        toast('Вы вышли из группы', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' });
      })
      .catch(err => toast(err.message || 'Не удалось выйти из группы', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }

  $('#group-delete').addEventListener('click', () => {
    if (!chatState().chatThread || !chatState().chatThread.groupId) return;
    if (!window.confirm('Удалить группу? Переписка исчезнет у всех участников.')) return;
    const gid = chatState().chatThread.groupId;
    API.deleteGroup(gid)
      .then(() => {
        closeModal('modal-group'); closeModal('modal-chat');
        chatState().chatThread = null; stopChatPolling();
        fetchThreads();
        toast('Группа удалена', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' });
      })
      .catch(err => toast(err.message || 'Не удалось удалить группу', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  });
  $('#btn-chat-menu').addEventListener('click', () => {
    if (!chatState().chatThread) return;
    // в группе нет «одного собеседника»: жалоба и блокировка адресные,
    // поэтому оставляем только «вы пишете как» и убираем остальное
    $$('#modal-chat-menu [data-report], #chat-block').forEach(el => el.classList.toggle('hidden', !!chatState().chatThread.groupId));
    const mine = chatState().chatThread.my_pet;
    if (mine) $('#chat-my-side-name').textContent = `${mine.avatar || '🐕'} ${mine.name}`;
    else if (chatState().chatThread.groupId) $('#chat-my-side-name').textContent = `${(relay.pets[0] && relay.pets[0].avatar) || '🐕'} ${(relay.pets[0] && relay.pets[0].name) || 'вы'}`;
    openModal('modal-chat-menu');
  });
  $$('#modal-chat-menu [data-report]').forEach(b => b.addEventListener('click', () => {
    const reason = b.dataset.report;
    if (!chatState().chatThread) return;
    API.report(chatState().chatThread.id, reason)
      .then(res => { closeModal('modal-chat-menu'); toast(res.text || 'Жалоба отправлена', { icon: 'shield', kind: 'ok', stack: '#toast-stack-nearby' }); })
      .catch(err => toast(err.message || 'Не удалось отправить жалобу', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }));
  $('#chat-my-side').addEventListener('click', () => {
    closeModal('modal-chat-menu');
    openAccount();
  });
  $('#chat-block').addEventListener('click', () => {
    if (!chatState().chatThread || !chatState().chatThread.peer) return;
    const peerId = chatState().chatThread.peer.id;
    if (!window.confirm(`Заблокировать ${chatState().chatThread.peer.name}? Переписка закроется и перестанет открываться.`)) return;
    API.block(peerId)
      .then(() => {
        closeModal('modal-chat-menu');
        closeModal('modal-chat');
        chatState().chatThread = null;
        stopChatPolling();
        fetchThreads();
        toast('Питомец заблокирован, переписка скрыта', { icon: 'lock', kind: 'ok', stack: '#toast-stack-nearby' });
      })
      .catch(err => toast(err.message || 'Не удалось', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  });
  window.addEventListener('tail:chat', () => { if ($('#modal-chat').classList.contains('on')) loadThread(false); });

  /* escapeHTML живёт рядом с toast() — см. комментарий там, почему именно
     там: функция нужна раньше этого места файла. */

  /* ---------------- здоровье ---------------- */
  function petSwitchHTML() {
    return S.pets.map(pet => `<button class="pet-pill ${pet.id === S.petId ? 'active' : ''}" data-pet="${pet.id}" role="tab">
        <i>${escapeHTML(pet.avatar)}</i>
        <span>${escapeHTML(pet.name)}<small>${pet.walks.length ? pet.walks.length + ' ' + walksWord(pet.walks.length) : 'нет прогулок'}</small></span>
      </button>`).join('')
      + '<button class="pet-pill add" id="btn-add-pet-pill"><svg><use href="#i-plus"/></svg> Питомец</button>';
  }
  function renderPetSwitch() {
    const box = $('#pet-switch');
    if (!box) return;
    box.innerHTML = petSwitchHTML();
    box.querySelectorAll('[data-pet]').forEach(b => b.addEventListener('click', () => setActivePet(b.dataset.pet)));
    const addBtn = $('#btn-add-pet-pill');
    if (addBtn) addBtn.addEventListener('click', openPetList);
    // активный питомец на экране прогулки
    const pet = S.pet;
    if ($('#walk-pet-avatar')) $('#walk-pet-avatar').textContent = pet.avatar;
    if ($('#walk-pet-name')) $('#walk-pet-name').textContent = pet.name;
  }
  function setActivePet(id) {
    if (S.walk) { toast('Сначала завершите прогулку — потом можно сменить питомца', { icon: 'warn', kind: 'warn', stack: '#toast-stack-walk' }); return; }
    const pet = petById(id);
    if (!pet) { closeModal('modal-pets'); return; }
    if (pet.id === S.petId) { openPetList(); return; }
    S.petId = pet.id; store.save();
    closeModal('modal-pets');
    renderPetSwitch(); renderHealth(); renderWalk(); renderNearby();
    if ($('#map-dog-avatar')) $('#map-dog-avatar').textContent = pet.avatar;
    toast(`Гуляем с ${pet.name}`, { icon: 'paw', kind: 'ok', stack: '#toast-stack-walk' });
  }
  function renderHealth() {
    const p = S.pet;
    renderPetSwitch();
    $('#pet-name').textContent = p.name;
    $('#pet-photo').textContent = p.avatar;
    $('#pet-breed').textContent = `${p.breed} · ${p.age} · ${p.weight} кг`;
    $('#map-dog-avatar').textContent = p.avatar;
    // если питомцев несколько, переключатель выше карточки — прокрутим к активному
    if (S.pets.length > 1 && currentScreen === 'health') {
      const act = $('#pet-switch .pet-pill.active');
      if (act && act.scrollIntoView) { try { act.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch {} }
    }
    const due = S.reminders.filter(r => r.next - Date.now() < 0).length;
    $('#pet-tags').innerHTML = [
      p.gender,
      due ? `<span class="warn">${due} просрочено</span>` : `<span>всё по графику</span>`,
      S.vaccines.every(v => v.valid) ? '<span>прививки в порядке</span>' : '<span class="warn">обновите прививку</span>'
    ].join('');
    $('#tab-health-badge').classList.toggle('hidden', !due);

    $('#reminder-list').innerHTML = S.reminders.sort((a, b) => a.next - b.next).map(r => {
      const diff = r.next - Date.now();
      const days = Math.ceil(diff / DAY);
      const cls = diff < 0 ? 'due' : (days <= 3 ? 'soon' : '');
      const label = diff < 0
        ? `<small class="over">просрочено на ${Math.abs(Math.ceil(diff / DAY))} ${daysWord(Math.abs(Math.ceil(diff / DAY)))}</small>`
        : (days <= 1 ? '<small class="soon">сегодня</small>' : `<small class="${cls === 'soon' ? 'soon' : ''}">через ${days} ${daysWord(days)}${r.interval ? ' · каждые ' + r.interval + ' дн.' : ''}</small>`);
      const icon = r.type === 'ticks' ? 'i-pill' : r.type === 'vaccine' ? 'i-syringe' : 'i-bell';
      return `<div class="reminder ${cls}">
        <span class="r-ico"><svg><use href="#${icon}"/></svg></span>
        <div class="r-main"><b>${escapeHTML(r.title)}</b>${label}</div>
        <button class="r-done" data-done="${r.id}" aria-label="Отметить выполненным"><svg><use href="#i-check"/></svg></button>
      </div>`;
    }).join('');
    $$('#reminder-list [data-done]').forEach(b => b.addEventListener('click', () => completeReminder(b.dataset.done)));

    $('#vaccine-list').innerHTML = S.vaccines.map(v => `
      <div class="vaccine">
        <svg><use href="#i-${v.valid ? 'check' : 'warn'}"/></svg>
        <b>${escapeHTML(v.name)}</b>
        <small>${new Date(v.date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' })}</small>
      </div>`).join('');
  }
  function completeReminder(id) {
    const r = S.reminders.find(x => x.id === id);
    if (!r) return;
    r.last = Date.now();
    if (!r.interval) { S.reminders = S.reminders.filter(x => x.id !== id); toast('Курс завершён', { icon: 'pill', kind: 'ok' }); }
    else { r.next = Date.now() + r.interval * DAY; toast(`Отмечено. Следующее — через ${r.interval} дн.`, { icon: 'ok', kind: 'ok' }); }
    store.save(); renderHealth();
    pushPetToServer(S.pet); // напоминания тоже едут за аккаунтом
  }
  let remType = 'ticks';
  $$('#reminder-types .seg').forEach(s => s.addEventListener('click', () => {
    remType = s.dataset.rt;
    $$('#reminder-types .seg').forEach(x => x.classList.toggle('active', x === s));
    const defaults = { ticks: ['Обработка от клещей', 30], vaccine: ['Вакцинация', 365], meds: ['Курс лекарств', 0] };
    $('#r-title').value = defaults[remType][0];
    $('#r-interval').value = defaults[remType][1];
  }));
  $('#btn-add-reminder').addEventListener('click', () => {
    const d = { ticks: ['Обработка от клещей', 30], vaccine: ['Вакцинация', 365], meds: ['Курс лекарств', 0] }[remType];
    $('#r-title').value = d[0]; $('#r-interval').value = d[1];
    $('#r-start').value = isoDay(Date.now() + 1000 * 60 * 60 * 24 * 30);
    openModal('modal-reminder');
  });
  $('#btn-save-reminder').addEventListener('click', () => {
    const title = $('#r-title').value.trim() || 'Напоминание';
    const interval = Math.max(0, parseInt($('#r-interval').value, 10) || 0);
    const start = $('#r-start').value ? new Date($('#r-start').value + 'T10:00:00').getTime() : Date.now() + 30 * DAY;
    S.reminders.push({ id: uid('rm'), type: remType, title, interval, last: Date.now(), next: start });
    store.save(); closeModal('modal-reminder'); renderHealth();
    pushPetToServer(S.pet);
    toast('Напоминание добавлено', { icon: 'bell', kind: 'ok', stack: '#toast-stack-health' });
  });

  let petAvatar = S.pet.avatar;
  function openProfile() {
    $('#avatar-picker').innerHTML = D.DOG_AVATARS.map(a => `<button class="avatar-opt ${a === S.pet.avatar ? 'sel' : ''}" data-avatar="${a}">${a}</button>`).join('');
    $('#avatar-picker').querySelectorAll('[data-avatar]').forEach(b => b.addEventListener('click', () => {
      petAvatar = b.dataset.avatar;
      $('#avatar-picker').querySelectorAll('.avatar-opt').forEach(x => x.classList.toggle('sel', x === b));
    }));
    petAvatar = S.pet.avatar;
    $('#p-name').value = S.pet.name;
    $('#p-breed').value = S.pet.breed;
    $('#p-age').value = S.pet.age;
    $('#p-weight').value = S.pet.weight;
    $('#p-gender').value = S.pet.gender;
    $('#p-note').value = S.pet.note;
    openModal('modal-profile');
  }
  $('#btn-edit-pet').addEventListener('click', openProfile);
  $('#btn-pet-note').addEventListener('click', () => {
    toast(`<b>Только для вас.</b> ${S.pet.note}`, { icon: 'lock', time: 5200, stack: '#toast-stack-health', html: true });
  });
  $('#btn-save-profile').addEventListener('click', () => {
    Object.assign(S.pet, {
      avatar: petAvatar, name: $('#p-name').value.trim() || 'Собака', breed: $('#p-breed').value.trim() || '—',
      age: $('#p-age').value.trim() || '—', weight: $('#p-weight').value.trim() || '—',
      gender: $('#p-gender').value, note: $('#p-note').value.trim()
    });
    store.save(); closeModal('modal-profile'); renderHealth(); renderWalk(); renderNearby();
    $('#map-dog-avatar').textContent = S.pet.avatar;
    // профиль общий для всех устройств: сразу отправляем на сервер
    pushPetToServer(S.pet);
    toast(relay.owner ? 'Профиль обновлён на всех устройствах' : 'Профиль обновлён', { icon: 'ok', kind: 'ok', stack: '#toast-stack-health' });
  });

  /* ---- добавить ещё одного питомца ---- */
  let newAvatar = D.DOG_AVATARS[1] || '🐩';
  function openNewPet() {
    newAvatar = D.DOG_AVATARS[Math.floor(Math.random() * D.DOG_AVATARS.length)];
    const picker = $('#new-avatar-picker');
    const drawPicker = () => {
      picker.innerHTML = D.DOG_AVATARS.map(a => `<button class="avatar-opt ${a === newAvatar ? 'sel' : ''}" data-avatar="${a}">${a}</button>`).join('');
      picker.querySelectorAll('[data-avatar]').forEach(b => b.addEventListener('click', () => {
        newAvatar = b.dataset.avatar;
        picker.querySelectorAll('.avatar-opt').forEach(x => x.classList.toggle('sel', x === b));
      }));
    };
    drawPicker();
    $('#np-name').value = ''; $('#np-breed').value = ''; $('#np-age').value = '';
    $('#np-weight').value = ''; $('#np-gender').value = 'Мальчик'; $('#np-note').value = '';
    closeModal('modal-pets');
    openModal('modal-pet-new');
    setTimeout(() => $('#np-name').focus(), 220);
  }
  function createPet() {
    const name = $('#np-name').value.trim();
    if (!name) { toast('Введите кличку питомца', { icon: 'warn', kind: 'warn', stack: '#toast-stack-health' }); $('#np-name').focus(); return; }
    const draft = {
      id: uid('pet'), avatar: newAvatar, name,
      breed: $('#np-breed').value.trim() || '—',
      age: $('#np-age').value.trim() || '—',
      weight: $('#np-weight').value.trim() || '—',
      gender: $('#np-gender').value,
      note: $('#np-note').value.trim(),
    };
    /** Добавляем питомца локально и сразу сохраняем на сервере (если вошли). */
    const finish = (serverId) => {
      const pet = Object.assign({}, draft, {
        id: serverId ? 'srv-' + serverId : draft.id,
        serverId: serverId || undefined,
        walks: [], reminders: [], vaccines: [],
      });
      S.pets.push(pet);
      if (!S.walk) S.petId = pet.id;
      store.save(); closeModal('modal-pet-new');
      renderPetSwitch(); renderHealth(); renderWalk(); renderNearby();
      $('#map-dog-avatar').textContent = S.pet.avatar;
      toast(`${pet.name} добавлен${pet.gender === 'Девочка' ? 'а' : ''} · прогулки теперь ведутся отдельно`, { icon: 'paw', kind: 'ok', stack: '#toast-stack-health', time: 4200 });
    };
    if (!relay.owner) { finish(null); return; }
    const btn = $('#btn-add-pet');
    if (btn) btn.disabled = true;
    API.addPet(serverPayload(draft))
      .then(res => {
        relay.pets = res.pets || relay.pets;
        renderAccount();
        finish(res.pet_id);
      })
      .catch(err => toast(err.message || 'Не удалось добавить питомца', { icon: 'warn', kind: 'warn', stack: '#toast-stack-health', time: 4800 }))
      .finally(() => { if (btn) btn.disabled = false; });
  }
  $('#btn-add-pet').addEventListener('click', createPet);

  function openPetList() {
    const box = $('#pet-list');
    box.innerHTML = S.pets.map(pet => `
      <button class="pet-row ${pet.id === S.petId ? 'active' : ''}" data-pick="${pet.id}">
        <span class="i-ava">${escapeHTML(pet.avatar)}</span>
        <span class="i-main"><b>${escapeHTML(pet.name)}</b><small>${escapeHTML(pet.breed)} · ${pet.walks.length ? pet.walks.length + ' ' + walksWord(pet.walks.length) : 'прогулок пока нет'}</small></span>
        ${pet.id === S.petId ? '<svg class="i-check"><use href="#i-check"/></svg>' : ''}
        <span class="i-edit-pet" data-edit="${pet.id}"><svg><use href="#i-edit"/></svg></span>
      </button>`).join('')
      + '<button class="pet-row" data-new-pet><span class="i-ava"><svg style="width:18px;height:18px;color:#1F6B4E"><use href="#i-plus"/></svg></span><span class="i-main"><b>Добавить питомца</b><small>отдельные прогулки и статистика</small></span></button>';
    box.querySelectorAll('[data-new-pet]').forEach(b => b.addEventListener('click', openNewPet));
    box.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', e => {
      if (e.target.closest('[data-edit]')) { setActivePet(b.dataset.pick); setTimeout(openProfile, 240); return; }
      setActivePet(b.dataset.pick);
    }));
    openModal('modal-pets');
  }
  $('#btn-walk-pet').addEventListener('click', openPetList);

  $('#btn-remove-pet').addEventListener('click', () => {
    if (S.pets.length < 2) {
      toast('Нельзя удалить единственного питомца', { icon: 'warn', kind: 'warn', stack: '#toast-stack-health' });
      return;
    }
    const pet = S.pet;
    if (S.walk && S.walk.petId === pet.id) { toast('Сначала завершите прогулку', { icon: 'warn', kind: 'warn', stack: '#toast-stack-health' }); return; }
    if (!window.confirm(`Удалить ${pet.name} и все прогулки этого питомца?`)) return;
    if (pet.serverId && relay.owner) {
      API.deletePet(pet.serverId)
        .then(res => { relay.pets = res.pets || relay.pets; })
        .catch(err => toast(err.message || 'Не удалось удалить питомца на сервере', { icon: 'warn', kind: 'warn', stack: '#toast-stack-health' }));
    }
    S.pets = S.pets.filter(p => p.id !== pet.id);
    S.petId = S.pets[0].id;
    store.save(); closeModal('modal-profile');
    renderPetSwitch(); renderHealth(); renderWalk();
    $('#map-dog-avatar').textContent = S.pet.avatar;
    toast(`Профиль ${pet.name} удалён`, { icon: 'ok', kind: 'ok', stack: '#toast-stack-health' });
  });

  /* PDF-справка о прививках (печатная версия, сохраняется как PDF из браузера) */
  function exportPDF() {
    const p = S.pet;
    const rows = S.vaccines.map(v => `<tr><td>${v.name}</td><td>${new Date(v.date).toLocaleDateString('ru-RU')}</td><td>${v.valid ? 'действительна' : 'требует обновления'}</td></tr>`).join('');
    const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Справка о прививках — ${p.name}</title>
      <style>
        @page { size: A4; margin: 18mm; }
        body { font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color:#15241D; margin:0; }
        .head { display:flex; justify-content:space-between; align-items:flex-start; border-bottom:2px solid #1F6B4E; padding-bottom:14px; }
        .brand { font-size:22px; font-weight:800; letter-spacing:-.02em; }
        .brand small { display:block; font-size:11px; color:#7B877F; font-weight:600; margin-top:3px; letter-spacing:0; }
        .paw { font-size:34px; }
        h1 { font-size:19px; margin:22px 0 4px; }
        .muted { color:#7B877F; font-size:11px; }
        .pet { display:flex; gap:18px; align-items:center; margin:16px 0 22px; padding:14px; border:1px solid #E4E1D8; border-radius:12px; }
        .pet .ava { width:56px; height:56px; border-radius:14px; background:#FBE7C7; display:grid; place-items:center; font-size:30px; }
        .pet b { font-size:17px; }
        table { width:100%; border-collapse:collapse; font-size:12px; margin-top:8px; }
        th, td { text-align:left; padding:9px 8px; border-bottom:1px solid #E9E6DD; }
        th { font-size:10px; text-transform:uppercase; letter-spacing:.08em; color:#7B877F; }
        .foot { margin-top:30px; display:flex; justify-content:space-between; font-size:10.5px; color:#7B877F; }
        .sign { margin-top:40px; border-top:1px solid #B9B4A6; width:220px; padding-top:6px; font-size:10.5px; }
        @media print { .no-print { display:none } }
      </style></head><body>
      <div class="head"><div class="brand">Хвост Рядом<small>справка о вакцинации питомца</small></div><div class="paw">🐾</div></div>
      <h1>Ветеринарный паспорт</h1>
      <div class="muted">Сформировано ${new Date().toLocaleString('ru-RU')} · документ для отеля, передержки и перевозки</div>
      <div class="pet"><div class="ava">${p.avatar}</div><div><b>${p.name}</b><div class="muted">${p.breed} · ${p.age} · ${p.weight} кг · ${p.gender}</div></div></div>
      <table><thead><tr><th>Вакцина</th><th>Дата</th><th>Статус</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="muted" style="margin-top:14px">Обработка от клещей: ${S.reminders.find(r => r.type === 'ticks') ? new Date(S.reminders.find(r => r.type === 'ticks').last).toLocaleDateString('ru-RU') : '—'}</div>
      <div class="sign">Подпись и печать ветеринарного врача</div>
      <div class="foot"><span>Хвост Рядом · демо-версия MVP</span><span>${p.name} · ${new Date().getFullYear()}</span></div>
      <div class="no-print"><button onclick="window.print()" style="margin-top:20px;padding:12px 18px;border-radius:10px;border:0;background:#1F6B4E;color:#fff;font-size:13px;font-weight:700;cursor:pointer">Сохранить как PDF</button></div>
      <script>setTimeout(function(){ window.print(); }, 350);</script>
      </body></html>`;
    let win = null;
    try { win = window.open('', '_blank'); } catch {}
    if (!win) {
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `privivki-${S.pet.name}.html`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      toast('Справка сохранена файлом · откройте и выберите «Печать → PDF»', { icon: 'doc', kind: 'ok', stack: '#toast-stack-health', time: 5000 });
      return;
    }
    win.document.write(html); win.document.close();
    toast('Справка сформирована · печать → «Сохранить как PDF»', { icon: 'doc', kind: 'ok', stack: '#toast-stack-health' });
  }
  ['#btn-export', '#btn-export-2', '#btn-export-3'].forEach(sel => $(sel).addEventListener('click', exportPDF));

  /* ---------------- справочник ---------------- */
  const FIRST_AID = [
    { title: 'Отравление', steps: ['Не вызывайте рвоту без указания врача — при кислотах и осколках это опасно.', 'Уберите остатки из пасти и сохраните образец для анализа.', 'Сразу позвоните в клинику 24/7, назовите вес и время приёма.', 'Не давайте молоко и активированный уголь «на глаз».'], warn: 'Не давайте еду и воду насильно; не оставляйте собаку без присмотра.' },
    { title: 'Порез лапы', steps: ['Промойте чистой водой, удалите видимые осколки пинцетом.', 'Прижмите стерильной салфеткой на 3–5 минут.', 'Забинтуйте, не затягивая, и наденьте носок.', 'В клинику — если кровь не останавливается 10 минут.'], warn: 'Не используйте вату — ворсинки остаются в ране.' },
    { title: 'Укус клеща', steps: ['Не капайте масло и не жгите клеща.', 'Захватите клеща как можно ближе к коже и выкрутите по часовой стрелке.', 'Обработайте место антисептиком.', 'Сохраните клеща в баночке и сдайте на анализ в течение 2 суток.'], warn: 'Следите за температурой 2 недели после укуса.' },
    { title: 'Тепловой удар', steps: ['Перенесите собаку в тень или прохладное помещение.', 'Смочите живот, лапы и уши прохладной водой.', 'Давайте пить маленькими порциями.', 'В клинику — при температуре выше 40 °C или вялости.'], warn: 'Не используйте ледяную воду — возможен спазм сосудов.' },
    { title: 'Судороги', steps: ['Уберите мебель и острые предметы, не прижимайте собаку.', 'Засеките длительность приступа.', 'Погасите яркий свет и уберите громкие звуки.', 'Если приступ дольше 2 минут — экстренно в клинику.'], warn: 'Не разжимайте пасть руками и не кладите предметы между зубов.' }
  ];
  /*
   * Поиск по справочнику. Одно поле ищет сразу везде: токсины, клиники,
   * магазины и груминг, парки и площадки для выгула. Места сортируются по
   * расстоянию от пользователя (или центра выбранного города, если геолокации нет) —
   * ближайшее первым. Логика совпадений — рядом, в GS: отдельный файл
   * когда-то не догружался, а его «мягкая» замена совпадала со всем подряд.
   */
  const GS = (() => {
    const norm = (v) => String(v == null ? '' : v)
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[^a-zа-я0-9]+/g, ' ')
      .trim();
    const words = (q) => norm(q).split(' ').filter(Boolean);
    /** 0 — не подходит; 2 — все слова нашлись; 3 — ещё и с начала строки. */
    function score(text, list) {
      if (!list.length) return 0;
      const hay = norm(text);
      if (!hay) return 0;
      for (const w of list) if (!hay.includes(w)) return 0;
      return list.every(w => hay.startsWith(w)) ? 3 : 2;
    }
    return {
      norm, words, score,
      // «Четыре» должно находить «Четыре Лапы», а не всё, где есть буква «р»
      placeText: (p, label) => [p.name, p.address, p.metro, p.district, p.note, label, p.chain]
        .filter(Boolean).join(' '),
      /* Что человек ищет в первую очередь: название, адрес, район, заметку.
         Метро и сеть — подсказка, а не повод поставить клинику на «Парк
         культуры» первым результатом по слову «парк». */
      primaryText: (p, label) => [p.name, p.address, p.district, p.note, label]
        .filter(Boolean).join(' '),
      secondaryText: (p) => [p.metro, p.chain].filter(Boolean).join(' '),
      toxinText: (t) => [t.name, (t.aliases || []).join(' '), t.group].filter(Boolean).join(' '),
    };
  })();
  let toxQuery = '';
  function guideQuery() { return toxQuery.trim(); }
  /* Синонимы: по-русски ищут «выгул», «площадка», «собачья площадка»,
     а в данных это тип dogpark. Подставляем слово-тип к тексту места. */
  const TYPE_SYNONYMS = {
    dogpark: 'площадка выгул выгула собак dogpark выгульная огороженная',
    park: 'парк сквер лесопарк прогулка park',
    vet: 'ветклиника клиника ветеринар вет помощь vet',
    shop: 'магазин зоомагазин корм shop',
    grooming: 'груминг стрижка салон grooming',
  };
  function placeSearchText(p, label) {
    const kind = p.kind || p.type || '';
    const extra = kind === 'dogpark'
      ? (p.fenced ? ' огорожено огороженная забор' : ' открытая') + (p.lighting ? ' освещение освещение есть' : ' без освещения')
      : '';
    return GS.placeText(p, label) + ' ' + (TYPE_SYNONYMS[kind] || '') + extra;
  }
  /* 0 — не подходит, 2 и 3 — совпало по названию/адресу, 1 — только по
     метро или сети (такие результаты идут после «настоящих»). */
  function matchPlaceEx(p, w, label) {
    if (!w.length) return 1;
    const lab = label || PLACE_LABEL[p.type] || '';
    const extra = placeSearchText(p, lab);
    const primary = GS.score(GS.primaryText(p, lab) + ' ' + extra, w);
    if (primary > 0) return primary;
    return GS.score(GS.secondaryText(p), w) > 0 ? 1 : 0;
  }
  function renderGuide() {
    renderCityChip();
    renderOsmNote();
    renderToxins();
    renderClinics();
    renderPlaces();
    renderFirstAid();
    renderScope();
  }
  /* Сколько нашлось в каждом разделе. Числа стоят прямо в подписях вкладок —
     отдельного ряда со счётчиками нет: он дублировал вкладки и занимал строку. */
  const SCOPE_TABS = [
    ['toxins', 'Токсины'], ['clinics', 'Клиники'], ['places', 'Места'], ['firstaid', 'Помощь']
  ];
  function countFinds() {
    const w = GS.words(guideQuery());
    const counts = { toxins: 0, clinics: 0, places: 0, firstaid: 0 };
    if (!w.length) return counts;
    counts.toxins = D.TOXINS.filter(t => GS.score(GS.toxinText(t), w) > 0).length;
    counts.clinics = uniqPlaces(catalog(localClinics()).concat(catalog(chainVets()), osmAll().concat(regionOsmPlaces()).filter(p => p.type === 'vet')))
      .filter(p => matchPlaceEx(p, w, PLACE_LABEL[p.type] || '')).length;
    counts.places = uniqPlaces(catalog(localPlaces()).concat(catalog(chainShops()), catalog(dogAreas()),
      catalog(cityParks()), nearRegionParks(), osmAll().concat(regionOsmPlaces())))
      .filter(p => p.type !== 'vet' && matchPlaceEx(p, w, PLACE_LABEL[p.type] || '')).length;
    counts.firstaid = FIRST_AID.filter(a => GS.score(a.title + ' ' + a.steps.join(' '), w) > 0).length;
    return counts;
  }
  function renderScope() {
    const q = guideQuery();
    const hint = $('#search-hint');
    if (hint) hint.classList.toggle('hidden', !!q);
    const c = q ? countFinds() : null;
    $$('#guide-tabs .seg').forEach((b) => {
      const k = b.dataset.gtab;
      const label = (SCOPE_TABS.find(x => x[0] === k) || [, k])[1];
      b.classList.toggle('empty', !!(c && !c[k]));
      b.innerHTML = c
        ? `${label} <span class="tab-n">${c[k]}</span>`
        : label;
    });
  }
  function renderToxins() {
    const w = GS.words(guideQuery());
    const list = D.TOXINS
      .map(t => ({ t, s: GS.score(GS.toxinText(t), w) }))
      .filter(x => !w.length || x.s > 0)
      .sort((a, b) => (!w.length ? 0 : b.s - a.s))
      .map(x => x.t);
    $('#toxin-list').innerHTML = list.map(t => `
      <button class="toxin-card" data-tox="${t.id}">
        <span class="t-emoji">${escapeHTML(t.icon)}</span>
        <span class="t-main"><b>${escapeHTML(t.name)}</b><small>${escapeHTML(t.summary)}</small></span>
        <span class="level-pill l${t.level}">${t.level === 3 ? 'смертельно' : t.level === 2 ? 'высокая' : 'умеренно'}</span>
      </button>`).join('');
    $('#toxin-empty').classList.toggle('hidden', !!list.length);
    $('#toxin-list').querySelectorAll('[data-tox]').forEach(b => b.addEventListener('click', () => openToxin(b.dataset.tox)));
  }
  function openToxin(id) {
    const t = D.TOXINS.find(x => x.id === id);
    if (!t) return;
    $('#tox-group').textContent = `${t.group} · проверено ветеринаром`;
    $('#tox-name').textContent = t.icon + ' ' + t.name;
    $('#tox-body').innerHTML = `
      <div class="tox-hero"><span>${escapeHTML(t.icon)}</span><p>${escapeHTML(t.summary)}</p></div>
      <h3>Симптомы</h3>
      <div class="tox-symptoms">${t.symptoms.map(s => `<span>${escapeHTML(s)}</span>`).join('')}</div>
      <div class="firstaid-box"><h3 style="margin-top:0">Что делать</h3><p>${escapeHTML(t.firstAid)}</p></div>
      <div class="dose">⚠️ Опасная доза: ${escapeHTML(t.dangerDose)}</div>`;
    openModal('modal-toxin');
  }
  $('#toxin-search').addEventListener('input', e => {
    toxQuery = e.target.value;
    $('#search-clear').classList.toggle('hidden', !toxQuery);
    // ищем по всем разделам, а не только по токсинам
    renderGuide();
    // если в текущем разделе пусто, а в другом есть — открываем тот, где нашлось
    if (guideQuery()) {
      const cur = ($('#guide-tabs .seg.active') || {}).dataset;
      const c = countFinds();
      if (cur && !c[cur.gtab]) {
        // переходим туда, где результатов больше: «парк» — это 42 места, а не
        // две клиники на метро «Парк культуры»
        const best = SCOPE_TABS.reduce((acc, [k]) => (c[k] > (acc ? c[acc] : 0) ? k : acc), null);
        if (best) switchGuideTab(best);
      }
    }
  });
  $('#search-clear').addEventListener('click', () => {
    toxQuery = ''; $('#toxin-search').value = ''; $('#search-clear').classList.add('hidden'); renderGuide();
  });
  function switchGuideTab(tab) {
    $$('#guide-tabs .seg').forEach(x => x.classList.toggle('active', x.dataset.gtab === tab));
    ['toxins', 'clinics', 'places', 'firstaid'].forEach(p => $('#panel-' + p).classList.toggle('hidden', p !== tab));
    renderScope();
  }
  $$('#guide-tabs .seg').forEach(s => s.addEventListener('click', () => switchGuideTab(s.dataset.gtab)));
  /* Расстояние, посчитанное для списка, показываем и в карточке «Подробнее»:
     openPlace() получает объект без _d, если его не подставить. */
  let cardDist = new Map();
  function openPlaceWithDist(p) {
    if (!p) return;
    // cardDist собирается при отрисовке последнего списка, поэтому для места из
    // соседнего раздела расстояния там может не быть — считаем его сами, чтобы
    // «Подробнее» всегда показывало «≈ …», как и строка в списке.
    let d = cardDist.get(p.id);
    if (d == null && isFinite(p.lat) && isFinite(p.lng)) {
      const f = originPoint();
      d = M.metersBetween(f.lat, f.lng, p.lat, p.lng);
    }
    openPlace(d != null ? { ...p, _d: d } : p);
  }
  function placeCard(p, extra) {
    const kind = p.kind || p.type || 'park';
    const tel = (p.phone || '').replace(/[^+\d]/g, '');
    return `
      <div class="clinic-card">
        <div class="clinic-top">
          <div class="place-head">
            <span class="place-kind"><span class="place-tag ${kind}">${PLACE_LABEL[kind] || 'Место'}</span></span>
            <b>${p.name}</b>
            <p>${p.address}${p.metro ? ' · ' + p.metro : (p.district && !String(p.address || '').includes(p.district) ? ' · ' + p.district : '')}</p>
            ${p._d != null ? `<p class="place-dist">${distLabel(p._d)} <span>по прямой</span></p>` : ''}
            <p class="clinic-note">${p.note || ''}${kind === 'dogpark' ? ' · ' + (p.fenced ? 'огорожено' : 'открытая зона') + (p.lighting ? ', с освещением' : '') : ''}</p>
          </div>
          <span class="place-tag ${kind} hours">${p.round ? '24/7' : (p.open || 'круглосуточно')}</span>
        </div>
        <div class="clinic-actions">
          ${tel
            ? `<a class="call" href="tel:${tel}"><svg><use href="#i-phone"/></svg>${p.phone}</a>`
            : `<button class="call muted" data-place-open="${p.id}"><svg><use href="#i-pin"/></svg>Подробнее</button>`}
          <button class="map" data-place-map="${p.id}"><svg><use href="#i-map"/></svg>На карте</button>
        </div>
      </div>`;
  }
  function bindPlaceCards(root) {
    $$(root + ' [data-place-map]').forEach(b => b.addEventListener('click', () => {
      const p = allPlaces().find(x => x.id === b.dataset.placeMap);
      if (!p) return;
      goto('map');
      setTimeout(() => { map.setPlaceFilter('all'); map.flyTo(p.lat, p.lng, 5); }, 120);
      toast(`${p.name} · ${p.open || ''}`, { icon: 'pin', stack: '#toast-stack', time: 3200 });
    }));
    $$(root + ' [data-place-open]').forEach(b => b.addEventListener('click', () => {
      const p = allPlaces().find(x => x.id === b.dataset.placeOpen);
      if (p) openPlaceWithDist(p);
    }));
  }
  /* Сортировка по расстоянию от пользователя (без геолокации — от центра выбранного города).
     Никаких «поднятий наверх»: ближайшее всегда первым. */
  function byDistance(list) {
    const from = originPoint();
    return list
      .map(p => ({ ...withAddress(p), _d: M.metersBetween(from.lat, from.lng, p.lat, p.lng) }))
      .sort((a, b) => a._d - b._d);
  }
  /* Примерное расстояние: «≈ 470 м» / «≈ 1,3 км». Точность намеренная:
     считается по прямой между зоной пользователя и адресом, а не по дорогам. */
  function distLabel(m) {
    if (!isFinite(m) || m < 0) return '';
    if (m < 100) return 'рядом';
    return '≈ ' + (m < 950
      ? Math.round(m / 10) * 10 + ' м'
      : (Math.round(m / 100) / 10).toString().replace('.', ',') + ' км');
  }
  /*
   * Отфильтровать по поиску и отсортировать. Приоритет — расстояние:
   * ближайшее к пользователю первым. Точное совпадение названия поднимается
   * наверх только среди объектов, которые и так недалеко (в пределах 1 км),
   * иначе «Парк Горького» из центра перебивал бы парк у дома.
   */
  function searched(list, w, label) {
    if (!w.length) return byDistance(list);
    const scored = list
      .map(p => ({ p, s: matchPlaceEx(p, w, label || PLACE_LABEL[p.type] || '') }))
      .filter(x => x.s > 0);
    const sorted = byDistance(scored.map(x => x.p));
    // метро-совпадения не вытесняют реальные результаты, но остаются в конце
    const weak = new Set(scored.filter(x => x.s === 1).map(x => x.p.id));
    return sorted.sort((a, b) => Number(weak.has(a.id)) - Number(weak.has(b.id)) || a._d - b._d);
  }
  /* Клиники рядом: каталог + сети + то, что нашлось в OSM вокруг точки
     отсчёта. Сначала ближайшие, потом сети — подпись честно говорит, откуда
     они (город или вся страна). */
  /* Блок «круглосуточно» над списком клиник. В Москве — проверенная
     «Био-Вет», в остальных городах показываем ближайшую круглосуточную из
     каталога/OSM, а если такой нет — честно говорим, что звонить в общий
     справочный номер. Московский телефон в Казани не подставляем. */
  function renderEmergency(all) {
    const box = $('.emergency-call');
    if (!box) return;
    const name = $('#em-name'), text = $('#em-text'), call = $('#em-call');
    if (!name || !text || !call) return;
    const isMoscow = cityById(CITY.id).id === 'moscow';
    const round = (all || []).filter(p => p.round || /круглосуточно|24\/7/i.test(p.open || ''));
    const best = round[0];
    if (isMoscow && (!best || /Био-Вет/.test(best.name))) {
      name.textContent = 'Био-Вет 24/7';
      text.textContent = 'Круглосуточная клиника в 500 м · Доватора, 3';
      call.href = 'tel:+74959891605';
      call.textContent = 'Позвонить';
      call.innerHTML = '<svg><use href="#i-phone"/></svg> Позвонить';
      box.classList.remove('general');
      return;
    }
    if (best) {
      const tel = (best.phone || '').replace(/[^+\d]/g, '');
      name.textContent = best.name;
      text.textContent = `Круглосуточно · ${best.address}`;
      call.href = `tel:${tel || '112'}`;
      call.innerHTML = `<svg><use href="#i-phone"/></svg> ${tel ? 'Позвонить' : '112'}`;
      box.classList.remove('general');
      return;
    }
    name.textContent = 'Круглосуточная клиника рядом';
    text.textContent = `В городе «${cityName()}» нет проверенного круглосуточного адреса — позвоните по общему номеру или включите геолокацию`;
    call.href = 'tel:112';
    call.innerHTML = '<svg><use href="#i-phone"/></svg> 112';
    box.classList.add('general');
  }
  function renderClinics() {
    const w = GS.words(guideQuery());
    const near = byDistance(catalog(localClinics()));
    const net = byDistance(catalog(chainVets()));
    const osmVets = byDistance(osmAll().concat(regionOsmPlaces()).filter(p => p.type === 'vet'));
    // «Белый Клык · Пресня» есть и в подборке рядом, и в сетях — одна карточка
    const all = searched(uniqPlaces(near.concat(net, osmVets)), w, 'ветклиника');
    cardDist = new Map(all.map(p => [p.id, p._d]));
    if (!w.length) renderEmergency(all);
    if (w.length) {
      $('#clinic-list').innerHTML = all.length
        ? '<p class="list-title">Найдено · ' + all.length + '</p>' + all.map(c => placeCard(c)).join('')
        : '<p class="empty-note">Клиник по запросу не нашли. Попробуйте «ветклиника», название клиники или выберите другой город.</p>';
      bindPlaceCards('#clinic-list');
      $('#btn-suggest-clinic').onclick = () => toast('Заявка отправлена. Клиника появится после проверки модератором', { icon: 'shield', kind: 'ok', stack: '#toast-stack-guide', time: 4000 });
      return;
    }
    const uniqNear = uniqPlaces(near.concat(net, osmVets));
    cardDist = new Map(uniqNear.map(p => [p.id, p._d]));
    const nearIds = new Set(uniqPlaces(near.concat(osmVets)).map(p => p.id));
    const nearList = uniqNear.filter(c => nearIds.has(c.id));
    const netList = uniqNear.filter(c => !nearIds.has(c.id));
    $('#clinic-list').innerHTML =
      nearList.map(c => placeCard(c)).join('') +
      (netList.length ? '<p class="list-title">Сети и базы клиник · ' + netList.length + '</p>' : '') +
      netList.map(c => placeCard(c)).join('') +
      (nearList.length || netList.length ? '' : '<p class="empty-note">В этом городе клиник в каталоге пока нет. Включите геолокацию — подтянем ближайшие из OpenStreetMap.</p>');
    bindPlaceCards('#clinic-list');
    $('#btn-suggest-clinic').onclick = () => toast('Заявка отправлена. Клиника появится после проверки модератором', { icon: 'shield', kind: 'ok', stack: '#toast-stack-guide', time: 4000 });
  }
  let placeTab = 'all';
  function renderPlaces() {
    const w = GS.words(guideQuery());
    if (w.length) {
      // поиск по всему разделу: магазины, груминг, парки, площадки
      const pool = uniqPlaces(catalog(localPlaces()).concat(catalog(chainShops()), catalog(dogAreas()), catalog(cityParks()), nearRegionParks(), osmAll().concat(regionOsmPlaces())));
      const hit = searched(pool, w, '');
      cardDist = new Map(hit.map(p => [p.id, p._d]));
      $('#place-list').innerHTML = hit.length
        ? '<p class="list-title">Найдено · ' + hit.length + '</p>' + hit.slice(0, 80).map(p => placeCard(p)).join('')
        : '<p class="empty-note">Ничего не нашли. Попробуйте «парк», «площадка», «выгул» или район.</p>';
      bindPlaceCards('#place-list');
      return;
    }
    // площадки-парки (у старых записей name = «Парк …») в «Парки» не попадают
    const dogs = uniqPlaces(catalog(dogAreas()).concat(osmAll().concat(regionOsmPlaces()).filter(p => p.type === 'dogpark')))
      .filter(p => placeTab === 'all' || placeTab === 'dogpark')
      .map(p => ({ ...p, type: 'dogpark' }));
    const all = uniqPlaces(catalog(localPlaces().filter(p => p.type !== 'dogpark'))
      .concat(catalog(chainShops()), catalog(cityParks()), nearRegionParks(), osmAll().concat(regionOsmPlaces()).filter(p => p.type !== 'vet' && p.type !== 'dogpark')))
      .filter(p => placeTab === 'all' || p.type === placeTab);
    const near = byDistance(all.filter(p => (p.chain ? 1 : 0) === 0));
    const net = byDistance(all.filter(p => !!p.chain));
    const dogNear = byDistance(dogs).slice(0, placeTab === 'dogpark' ? 60 : 12);
    cardDist = new Map(near.concat(net, dogNear).map(p => [p.id, p._d]));
    let html = '';
    if (dogNear.length) {
      html += '<p class="list-title">Площадки для выгула · ' + dogNear.length + '</p>' + dogNear.map(p => placeCard(p)).join('');
    }
    // Подпись честно говорит, откуда список: каталог вокруг вас или город,
    // который выбран, когда геолокации нет.
    const nearCap = near.filter(p => p.type === 'park').length ? 60 : near.length;
    if (near.length) {
      html += '<p class="list-title">' + (GEO.real ? 'Рядом с вами' : `В городе «${cityName()}»`) + ' · ' + Math.min(near.length, nearCap) + '</p>'
        + near.slice(0, nearCap).map(p => placeCard(p)).join('');
    }
    if (net.length) html += '<p class="list-title">Сети: магазины и груминг · ' + net.length + '</p>' + net.map(p => placeCard(p)).join('');
    $('#place-list').innerHTML = html || `<p class="empty-note">В городе «${cityName()}» в каталоге пока нет таких мест. Включите геолокацию — подтянем ближайшие из OpenStreetMap.</p>`;
    bindPlaceCards('#place-list');
  }
  $$('#place-tabs .seg').forEach(b => b.addEventListener('click', () => {
    placeTab = b.dataset.ptab;
    $$('#place-tabs .seg').forEach(x => x.classList.toggle('active', x === b));
    renderPlaces();
  }));
  $('#btn-suggest-place').onclick = () => toast('Заявка отправлена. Место появится после проверки модератором', { icon: 'shield', kind: 'ok', stack: '#toast-stack-guide', time: 4000 });

  /* карточка места поверх карты */
  let placeRef = null;
  function openPlace(p) {
    placeRef = p;
    const kind = p.kind || p.type || 'park';
    $('#place-kind').textContent = (PLACE_LABEL[kind] || 'Место') + (p.round ? ' · круглосуточно' : '');
    $('#place-name').textContent = p.name;
    const tel = (p.phone || '').replace(/[^+\d]/g, '');
    $('#place-body').innerHTML = `
      <div class="place-rows">
        <div class="place-row"><svg><use href="#i-pin"/></svg><div><b>${escapeHTML(p.address)}</b><small>${escapeHTML(p.metro || (p.src === 'osm' || (p.city && p.city !== 'moscow') ? (p.cityName || cityName()) : (PLACE.district || 'район рядом')))}</small></div></div>
        <div class="place-row"><svg><use href="#i-clock"/></svg><div><b>${escapeHTML(p.open || 'уточняется')}</b><small>часы работы</small></div></div>
        ${p._d != null ? `<div class="place-row"><svg><use href="#i-pin"/></svg><div><b>${distLabel(p._d)}</b><small>примерно, по прямой от вас</small></div></div>` : ''}
        ${p.phone ? `<div class="place-row"><svg><use href="#i-phone"/></svg><div><b>${escapeHTML(p.phone)}</b><small>телефон</small></div></div>` : ''}
        ${kind === 'dogpark' ? `<div class="place-row"><svg><use href="#i-shield"/></svg><div><b>${p.fenced ? 'Огороженная площадка' : 'Открытая зона'}</b><small>${p.lighting ? 'есть освещение' : 'без освещения'}${p.size ? ' · ' + p.size : ''}</small></div></div>` : ''}
        ${p.note ? `<p class="place-note">${escapeHTML(p.note)}</p>` : ''}
        ${p.verified ? '<p class="place-verified">Проверено сообществом</p>' : ''}
      </div>`;
    const call = $('#place-call');
    call.style.display = tel ? '' : 'none';
    call.setAttribute('href', 'tel:' + tel);
    call.innerHTML = `<svg><use href="#i-phone"/></svg> ${p.phone || 'Позвонить'}`;
    openModal('modal-place');
  }
  /* ---------------- выбор города ---------------- */
  /* Список городов с поиском: 60+ пунктов, искать по названию региона тоже
     нужно — «Крым» и «Татарстан» люди пишут чаще, чем «Симферополь». */
  function cityMatches(q) {
    const words = GS.words(q);
    if (!words.length) return CITIES;
    return CITIES.filter((c) => {
      const hay = GS.norm(c.name + ' ' + (c.region || ''));
      return words.every(w => hay.includes(w));
    });
  }
  function renderCityList(q) {
    const list = cityMatches(q);
    const box = $('#city-list');
    if (!box) return;
    box.innerHTML = list.length
      ? list.map(c => `
        <button class="city-opt${c.id === CITY.id ? ' sel' : ''}" data-city="${c.id}">
          <b>${escapeHTML(c.name)}</b><small>${escapeHTML(c.region || '')}</small>
          ${c.id === CITY.id ? '<span class="city-check">выбран</span>' : ''}
        </button>`).join('')
      : '<p class="empty-note">Такого города нет в списке. Включите геолокацию — места подтянутся вокруг вас из OpenStreetMap.</p>';
    box.querySelectorAll('[data-city]').forEach((b) => {
      b.addEventListener('click', () => {
        closeModal('modal-city');
        setCity(b.dataset.city);
      });
    });
  }
  function openCityPicker() {
    renderCityList('');
    const input = $('#city-search');
    if (input) input.value = '';
    openModal('modal-city');
    setTimeout(() => { if (input) input.focus({ preventScroll: true }); }, 120);
  }
  $('#city-pick').addEventListener('click', openCityPicker);
  $('#city-search').addEventListener('input', e => renderCityList(e.target.value));
  $('#place-onmap').addEventListener('click', () => {
    closeModal('modal-place');
    const p = placeRef;
    if (!p) return;
    goto('map');
    map.setPlaceFilter('all');
    setTimeout(() => map.flyTo(p.lat, p.lng, 5), 160);
  });

  function renderFirstAid() {
    const w = GS.words(guideQuery());
    const list = FIRST_AID
      .map((f, i) => ({ f, i, s: GS.score(f.title + ' ' + f.steps.join(' ') + ' ' + f.warn, w) }))
      .filter(x => !w.length || x.s > 0);
    $('#firstaid-list').innerHTML = list.length
      ? list.map(({ f, i }) => `
      <div class="fa-card">
        <b><span>${['⚠️', '🩹', '🕷', '🌡', '🧠'][i]}</span>${f.title}</b>
        <ol>${f.steps.map(s => `<li>${s}</li>`).join('')}</ol>
        <p class="warn-text">${f.warn}</p>
      </div>`).join('')
      : '<p class="empty-note">В первой помощи по запросу ничего нет. Попробуйте «отравление», «клещ» или «судороги».</p>';
  }

  /* ---------------- настройки / офлайн ---------------- */
  function openSettings() {
    const ver = $('#set-version');
    if (ver) ver.textContent = BUILD;
    syncGeoRow();
    $('#set-balanced').checked = !!S.settings.balanced;
    openModal('modal-settings');
  }
  $('#set-balanced').addEventListener('change', e => {
    S.settings.balanced = e.target.checked; store.save();
    toast(e.target.checked ? 'Фон: balanced — экономия заряда' : 'Фон: high accuracy — точнее, но больше расход', { icon: 'battery', stack: '#toast-stack', time: 2600 });
  });
  /* Реальная сеть: чип «Офлайн» и точка в кнопке профиля едут за navigator.onLine.
     Ручной «демо-офлайн» убран из настроек — он показывал офлайн, которого нет. */
  function updateOfflineUI() {
    const off = isOffline();
    $('#offline-chip').classList.toggle('hidden', !off);
    $('#net-dot').classList.toggle('off', off);
    if (off) renderQueueChip();
  }
  function renderQueueChip() {
    const q = S.hazards.filter(h => h.queued).length;
    $('#offline-queue').textContent = q ? `${q} в очереди` : '';
    if (!q && isOffline()) $('#offline-queue').textContent = 'всё синхронизировано';
  }
  /*
   * Отправка накопленных меток. Тост говорит только о том, что сервер
   * действительно принял: раньше он обещал «синхронизировано N» сразу после
   * попытки, и человек думал, что соседи уже видят метку.
   */
  function flushQueue() {
    const q = S.hazards.filter(h => h.queued);
    if (!q.length) return Promise.resolve(0);
    q.forEach(h => { delete h.queued; });
    store.save();
    return Promise.all(q.map(h => sendHazard(h))).then(results => {
      const sent = results.filter(Boolean).length;
      const left = q.length - sent;
      if (sent) toast(`Отправлено меток: ${sent}`, { icon: 'cloud', kind: 'ok', stack: '#toast-stack', time: 3400 });
      if (left) toast('Часть меток осталась в очереди — отправим, когда появится связь', { icon: 'off', kind: 'warn', stack: '#toast-stack', time: 4000 });
      syncMap();
      return sent;
    });
  }
  /* Кнопку уведомлений ведёт tail/js/push.js (там же подписка и текст состояния):
     второй обработчик здесь приводил к двойному запросу разрешения. */
  $('#btn-reset').addEventListener('click', () => {
    localStorage.removeItem(KEY);
    location.reload();
  });
  window.addEventListener('online', () => { updateOfflineUI(); flushQueue(); });
  window.addEventListener('offline', () => {
    updateOfflineUI();
    toast('Сеть пропала · метки сохранятся и отправятся позже', { icon: 'off', kind: 'warn' });
  });

  /* ---------------- старт ---------------- */
  $('#btn-onboard-start').addEventListener('click', () => {
    S.onboarded = true; store.save(); closeModal('modal-onboard');
    toast('Добро пожаловать! Отмечайте опасности — помогайте соседям', { icon: 'paw', kind: 'ok', time: 4200 });
    setTimeout(() => { askGeo(); startGeoWatch(); }, 250);
  });

  function greeting() {
    const h = new Date().getHours();
    if (h < 5) return 'Доброй ночи';
    if (h < 12) return 'Доброе утро';
    if (h < 18) return 'Добрый день';
    return 'Добрый вечер';
  }

  /*
   * Клавиатура и видимая часть экрана.
   *
   * На iPhone открытая клавиатура не меняет innerHeight и dvh: уменьшается
   * только visualViewport, а страницу Safari может ещё и подвинуть
   * (offsetTop). Поэтому видимую область считаем сами и отдаём в CSS:
   *   --vv-top — где начинается видимая часть,
   *   --vvh    — сколько её видно (модалки и чат ужимаются по ней),
   *   --app-h  — высота карточки приложения.
   * Модальный слой просто занимает эту область: поле ввода чата всегда над
   * клавиатурой, ничего не двигаем inline-стилями и не «прыгаем».
   *
   * Промежуточные значения во время анимации клавиатуры игнорируем
   * (слишком маленькая высота или масштаб) и пересчитываем ещё раз после
   * анимации — иначе карточка остаётся «сплющенной».
   */
  const VP_MIN = 240;
  function viewportMetrics() {
    const vv = window.visualViewport;
    if (vv && vv.scale > 1.02) return null;              // pinch/двойной тап — не переверстываем
    const layoutH = Math.round(window.innerHeight || document.documentElement.clientHeight || 0);
    const h = Math.round(vv ? vv.height : layoutH);
    const top = Math.max(0, Math.round(vv ? vv.offsetTop : 0));
    if (!h || h < VP_MIN) return null;                   // клавиатура ещё едет
    const kb = Math.max(0, layoutH - h - top);
    return { h, top, kb };
  }
  /*
   * Запас под панель браузера над клавиатурой.
   *
   * В Safari/iOS над клавиатурой висит accessory-панель (‹ › «Готово»), в
   * visualViewport она не входит, но лежит поверх страницы — и закрывала поле
   * ввода чата. На телефоне забираем под неё место (лента станет чуть короче,
   * это незаметно), на десктопе запас не нужен.
   */
  const TOUCH_UI = (() => {
    try { return window.matchMedia('(pointer: coarse)').matches; } catch (e) { return false; }
  })();
  function keyboardExtra(kbOpen) {
    if (!kbOpen) return 0;
    return TOUCH_UI ? 56 : 10;
  }
  function applyViewport() {
    const m = viewportMetrics();
    if (!m) return false;
    const root = document.documentElement;
    // клавиатура открыта — оставляем место под панель браузера (см. комментарий выше)
    root.style.setProperty('--kb-extra', keyboardExtra(m.kb > 40) + 'px');
    // масштаб вернулся к 1 — снимаем страховочное сужение каркаса
    if (root.style.getPropertyValue('--vvw')) {
      root.style.setProperty('--vvw', '');
      if (typeof fitTabLabels === 'function') fitTabLabels();
    }
    root.style.setProperty('--vvh', m.h + 'px');
    root.style.setProperty('--vv-top', m.top + 'px');
    root.style.setProperty('--app-h', m.h + 'px');
    return true;
  }
  function syncViewportHeight() {
    applyViewport();
    // iOS отдаёт размеры не сразу: добираем финальное состояние после анимации
    clearTimeout(syncViewportHeight._t);
    syncViewportHeight._t = setTimeout(applyViewport, 320);
  }
  /*
   * Поле ввода в модалке и клавиатура.
   *
   * Та же история, что была с чатом, но заметнее: в форме входа и регистрации
   * человек касается поля «Пароль» или «Кличка собаки», клавиатура выезжает,
   * видимая часть экрана ужимается — и поле вместе с кнопкой «Создать аккаунт»
   * оказывается под клавиатурой. Safari не всегда сам прокручивает ВНУТРЕННИЙ
   * скролл карточки (модалка живёт в fixed-слое), а иногда сдвигает страницу
   * так, что не видно ни поля, ни кнопки.
   *
   * Поэтому прокручиваем карточку сами: считаем нижнюю границу по
   * visualViewport (а не по CSS-переменной, которая обновляется с задержкой) и
   * повторяем несколько раз — сразу, в следующем кадре и после анимации
   * клавиатуры. Иначе прокрутка упирается в старое значение высоты.
   */
  function keyboardVisibleBottom() {
    const vv = window.visualViewport;
    if (!vv || !vv.height) return window.innerHeight;
    const kbOpen = window.innerHeight - vv.height - vv.offsetTop > 40;
    // accessory-панель Safari (‹ › «Готово») лежит поверх страницы и в
    // visualViewport не входит — оставляем под неё тот же запас, что в CSS
    return vv.offsetTop + vv.height - (kbOpen ? keyboardExtra(true) : 0);
  }
  function revealField(el) {
    const card = el && el.closest ? el.closest('.modal-card') : null;
    if (!card) return;
    const run = () => {
      const box = el.getBoundingClientRect();
      const cardBox = card.getBoundingClientRect();
      // 14 px воздуха под полем, чтобы подсказка и кнопка были видны целиком
      const limit = Math.min(keyboardVisibleBottom(), cardBox.bottom || keyboardVisibleBottom()) - 14;
      if (box.bottom > limit) card.scrollTop += box.bottom - limit;
      if (box.top < cardBox.top + 8) card.scrollTop -= (cardBox.top + 8) - box.top;
    };
    run();
    requestAnimationFrame(run);
    setTimeout(run, 120);
    setTimeout(run, 340);      // после анимации клавиатуры
  }
  (function bindFieldViewport() {
    const isField = (el) => !!(el && el.matches && el.matches('input, select, textarea'));
    document.addEventListener('focusin', (e) => {
      if (!isField(e.target)) return;
      // у чата своя логика: там прокручивается лента, а не карточка
      if (e.target.closest('#modal-chat')) return;
      if (!e.target.closest('.modal-card')) return;
      revealField(e.target);
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => {
        const el = document.activeElement;
        if (!isField(el) || !el.closest('.modal-card')) return;
        if (el.closest('#modal-chat')) return;
        // высоту карточки пересчитываем ДО прокрутки: иначе она считает по
        // старому --vvh и поле всё равно остаётся под клавиатурой
        applyViewport();
        revealField(el);
      });
    }
  })();

  window.addEventListener('resize', syncViewportHeight);
  window.addEventListener('orientationchange', () => setTimeout(syncViewportHeight, 250));
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      if (window.visualViewport.scale > 1.02) { guardZoom(); return; }  // зумились — вернём масштаб
      const moved = applyViewport();
      try { map.resize(); map.drawTiles(); } catch (e) {}
      if (moved) { setTimeout(applyViewport, 120); setTimeout(applyViewport, 380); }
    });
    // Safari сдвигает страницу вслед за полем ввода или жестом — держим на месте
    window.visualViewport.addEventListener('scroll', () => {
      if (window.visualViewport.scale > 1.02) { guardZoom(); return; }
      if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
      applyViewport();
    }, { passive: true });
    // Safari: сброс масштаба после жеста
    window.visualViewport.addEventListener('scroll', () => {
      if (window.visualViewport.scale > 1.02) resetZoom();
    }, { passive: true });
  }
  /*
   * Вернуть страницу к масштабу 1.
   * iOS не даёт API для этого, а запись в meta viewport той же самой строки
   * Safari игнорирует — поэтому сначала ставим заведомо другой viewport, а
   * через кадр возвращаем рабочий. Дальше держим масштаб под контролем:
   * любой resize со scale > 1 — повод сбросить (клавиатура и поворот
   * устройства отсекаются отдельно, они не меняют scale).
   */
  const VIEWPORT_META = 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover';
  const VIEWPORT_META_RESET = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover';
  let zoomTimer = 0;
  let zoomGuard = 0;
  function resetZoom() {
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => {
      const vp = document.querySelector('meta[name="viewport"]');
      if (!vp) return;
      vp.setAttribute('content', VIEWPORT_META_RESET);
      setTimeout(() => {
        vp.setAttribute('content', VIEWPORT_META);
        syncViewportHeight();
        try { map.resize(); map.draw(); map.drawTiles(); } catch (e) {}
      }, 60);
    }, 30);
  }
  /* Если масштаб всё же уехал — возвращаем его сами, не дожидаясь жеста */
  function guardZoom() {
    if (!window.visualViewport || window.visualViewport.scale <= 1.02) return;
    const now = Date.now();
    if (now - zoomGuard < 800) return;      // не чаще раза в 0.8 с
    zoomGuard = now;
    resetZoom();
    /* Safari не всегда даёт сбросить масштаб («увеличенная страница»).
       Тогда через секунду ужимаем каркас по видимой ширине: интерфейс
       останется внутри экрана, а не уедет на пол-иконки вбок. */
    clearTimeout(guardZoom._t);
    guardZoom._t = setTimeout(() => {
      const vv = window.visualViewport;
      if (!vv) return;
      const w = Math.round(vv.width);
      document.documentElement.style.setProperty('--vvw', vv.scale > 1.02 && w > 200 ? w + 'px' : '');
      fitTabLabels();
    }, 1000);
  }
  document.addEventListener('gesturestart', e => { e.preventDefault(); resetZoom(); });
  document.addEventListener('gesturechange', e => e.preventDefault());
  document.addEventListener('gestureend', e => e.preventDefault());
  /* Двойной тап по интерфейсу: iOS Safari зумит страницу, и всё «плывёт».
     Ловим второй тап за 320 мс в той же точке и гасим его — зума не будет,
     а действие выполнит первый тап. Так работает на всей странице, включая карту. */
  let lastTap = { t: 0, x: 0, y: 0 };
  function touchPoint(e) {
    const t = (e.changedTouches && e.changedTouches[0]) || (e.touches && e.touches[0]);
    return t ? { x: t.clientX, y: t.clientY } : null;
  }
  document.addEventListener('touchend', e => {
    const p = touchPoint(e);
    if (!p) return;
    const now = Date.now();
    const fast = now - lastTap.t < 320;
    const same = Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 34;
    if (fast && same) {
      e.preventDefault();                                  // второй тап — без клика и без зума
      lastTap = { t: 0, x: 0, y: 0 };
      if (window.visualViewport && window.visualViewport.scale > 1.02) resetZoom();
      return;
    }
    lastTap = { t: now, x: p.x, y: p.y };
  }, { passive: false });
  window.addEventListener('blur', resetZoom);
  /*
   * Подписи вкладок. На узком экране «Справочник» и «Прогулка» длиннее
   * своей колонки на пару пикселей (а вкладок теперь шесть), и раньше они
   * либо обрезались, либо вылезали за экран. Ужимаем подпись по ширине
   * колонки (не больше 14%), чтобы ничего не обрезалось и не наезжало.
   */
  function fitTabLabels() {
    $$('.tab-label').forEach((el) => {
      el.classList.remove('fit');
      el.style.removeProperty('--fit');
      const avail = el.parentElement.clientWidth - 2;
      const width = el.getBoundingClientRect().width;
      if (!avail || !width || width <= avail) return;
      const scale = Math.max(0.86, Math.round((avail / width) * 1000) / 1000);
      el.style.setProperty('--fit', scale);
      el.classList.add('fit');
    });
  }
  window.addEventListener('resize', fitTabLabels);
  document.addEventListener('DOMContentLoaded', () => { fitTabLabels(); syncViewportHeight(); });
  document.fonts && document.fonts.ready && document.fonts.ready.then(fitTabLabels);

  function init() {
    syncViewportHeight();
    fitTabLabels();
    $('#map-greeting').textContent = greeting();
    // приветствие зависит от часов: обновляем, если приложение открыто долго
    setInterval(() => {
      const el = $('#map-greeting');
      if (el) el.textContent = greeting();
    }, 10 * 60e3);
    $('#map-dog-avatar').textContent = S.pet.avatar;
    map.setData({ hazards: liveHazards().filter(h => !h.queued).slice(-80), places: mapPlaces(), vets: mapVets(), dogs: [], user: USER });
    if (!S.settings.geoAsked || !GEO.real) setTimeout(() => fitPlaces('all'), 260);
    map.centerOn(USER.lat - 0.0011, USER.lng, 0.95);
    map.start();
    // контейнер мог быть ещё не измерен (шрифты/анимация/старый iOS) — доводим размер
    [0, 60, 200, 600, 1500].forEach(ms => setTimeout(() => { ensureMapSized(); syncSheetMetrics(); }, ms));
    if (window.ResizeObserver) {
      try { new ResizeObserver(() => { map.resize(); if (currentScreen === 'map') map.draw(); }).observe($('#screen-map')); } catch {}
    }
    walkMap.setData({ hazards: [], places: [], vets: [], user: SERVICE_USER(), route: null });
    walkMap.fitBounds([[55.7300, 37.5780], [55.7400, 37.5900]], 16);
    syncMap();
    renderWalk();
    renderNearby();
    renderHealth();
    renderGuide();
    updateOfflineUI();
    delete S.settings.basemap; delete S.settings.basemapKey;
    try { store.save(); } catch (e) {}
    setTimeout(() => applyMapLayer(), 300);
    if (!S.onboarded) openModal('modal-onboard');
    // геолокация: просим сразу, чтобы карта открылась «на вас», а не на выбранном городе
    if (S.settings.geo !== false) setTimeout(() => { askGeo({ silent: true }); startGeoWatch(); }, S.onboarded ? 400 : 1200);
    window.addEventListener('resize', () => {
      map.resize(); walkMap.resize(); nearbyMap.resize(); if (wdMap) wdMap.resize();
      map.resizeTiles(); walkMap.resizeTiles(); nearbyMap.resizeTiles(); if (wdMap && wdMap.resizeTiles) wdMap.resizeTiles();
    });
    // проверка обновления при каждом возврате к приложению
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && 'serviceWorker' in navigator) {
        navigator.serviceWorker.getRegistration().then(r => r && r.update()).catch(() => {});
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { map.active = false; map.stop(); }
      else { map.active = true; map.start(); }
    });
    // первый визит: предупреждение о демо-природе данных
    if (!localStorage.getItem('tail-welcome')) {
      localStorage.setItem('tail-welcome', '1');
    }
    // аккаунт и переписка: сначала спрашиваем сервер, кто мы
    if (API) {
      API.init()
        .then(() => refreshAccountMe())
        .catch(() => {})
        .finally(() => { window.TailApp.ready = true; });
    }
    // QR / deep link: #map, #walk ...
    const hash = location.hash.replace('#', '');
    if (hash && ['map', 'walk', 'nearby', 'chats', 'health', 'guide'].includes(hash)) goto(hash);
    /*
     * Клик по пушу рассылки ведёт в уведомления кабинета: ?open=alerts.
     * Открываем после того, как выяснили, вошли ли мы, — иначе вместо списка
     * человек увидит форму входа. Параметр убираем, чтобы обновление страницы
     * не открывало окно снова.
     */
    /*
     * Пуш группы ведёт сразу в общий чат: ?open=group&id=7.
     * Как и у уведомлений, сначала ждём ответа «кто мы», иначе человек увидит
     * форму входа вместо переписки. Параметры из адреса убираем.
     */
    /*
     * Ссылка из письма «сброс пароля»: ?reset=<token>.
     *
     * Токен одноразовый и живёт час. Параметр из адреса сразу убираем: ссылка
     * из письма не должна остаться в истории браузера, в закладках и в
     * заголовке Referer при переходе наружу.
     */
    const resetToken = new URLSearchParams(location.search).get('reset');
    if (resetToken) {
      try {
        const clean = new URL(location.href);
        clean.searchParams.delete('reset');
        history.replaceState(null, '', clean.pathname + (clean.search ? clean.search : '') + clean.hash);
      } catch (e) {}
      setTimeout(() => openResetScreen(resetToken), 300);
    }
    // ссылка-приглашение: экран вступления показываем в любом случае —
    // человек должен видеть, куда его зовут, даже до входа
    const joinToken = new URLSearchParams(location.search).get('join');
    if (joinToken) waitForOwner().then(() => openInvite(joinToken));
    const openParam = new URLSearchParams(location.search).get('open');
    /*
     * ?open=thread&id=N — клик по уведомлению о сообщении в личной переписке.
     *
     * Service worker, когда приложение было закрыто, открывает именно этот
     * адрес. Раньше такого параметра не было: клик открывал приложение, но не
     * чат. Параметры из адреса убираем — обновление страницы не должно снова
     * распахивать окно чата.
     */
    if (openParam === 'thread') {
      const tid = Number(new URLSearchParams(location.search).get('id'));
      try {
        const clean = new URL(location.href);
        clean.searchParams.delete('open');
        clean.searchParams.delete('id');
        history.replaceState(null, '', clean.pathname + (clean.search ? clean.search : '') + clean.hash);
      } catch (e) {}
      if (tid) openThreadFromNotice(tid, 0);
    }
    if (openParam === 'group') {
      const gid = Number(new URLSearchParams(location.search).get('id'));
      try {
        const clean = new URL(location.href);
        clean.searchParams.delete('open');
        clean.searchParams.delete('id');
        history.replaceState(null, '', clean.pathname + (clean.search ? clean.search : '') + clean.hash);
      } catch (e) {}
      if (gid) waitForOwner().then(() => openGroupThread(gid));
    }
    /*
     * Пришли по ссылке «Позвать друзей» (?from=share). Метку из адреса убираем
     * сразу: она не должна оставаться в истории и в закладках. Ничего не
     * показываем — человек просто попадает в приложение, куда его и звали.
     */
    if (new URLSearchParams(location.search).get('from') === 'share') {
      try {
        const clean = new URL(location.href);
        clean.searchParams.delete('from');
        history.replaceState(null, '', clean.pathname + (clean.search ? clean.search : '') + clean.hash);
      } catch (e) {}
    }
    /*
     * ?hz=<id> — открыть метку опасности на карте.
     *
     * Нужно панели владельца: по жалобе видно «метка #12», но не видно, где
     * она. Модератор должен посмотреть место перед тем, как снимать метку.
     * Ссылка никого не выделяет: метка и так видна всем вошедшим в радиусе.
     */
    const hzParam = Number(new URLSearchParams(location.search).get('hz'));
    if (hzParam) {
      try {
        const clean = new URL(location.href);
        clean.searchParams.delete('hz');
        history.replaceState(null, '', clean.pathname + (clean.search ? clean.search : '') + clean.hash);
      } catch (e) {}
      waitForOwner().then(() => {
        loadHazards(true).then(() => {
          const hz = (relay.hazards || []).find((h) => Number(h.id) === hzParam);
          if (!hz) { toast('Метка уже исчезла или вы далеко от неё', { icon: 'warn' }); return; }
          goto('map');
          map.selectedId = 's' + hz.id;
          map.centerOn(hz.lat, hz.lng, map.tiles ? map.zoom : Math.max(0.6, map.zoom));
          syncMap();
          openHazardDetail(fromServerHazard(hz));
        });
      });
    }
    if (new URLSearchParams(location.search).get('open') === 'alerts') {
      try {
        const clean = new URL(location.href);
        clean.searchParams.delete('open');
        history.replaceState(null, '', clean.pathname + (clean.search ? clean.search : '') + clean.hash);
      } catch (e) {}
      waitForOwner().then(() => openAlerts());
    }
  }
  /*
   * Экран сброса пароля по ссылке из письма.
   *
   * Что важно для безопасности и неочевидно:
   *   - проверка ссылки идёт ДО показа формы: мёртвую ссылку человек должен
   *     увидеть сразу, а не после ввода пароля;
   *   - пароль не отправляется, пока не подтверждена валидность токена;
   *   - после смены пароля сервер закрывает все сессии, поэтому здесь же
   *     предлагаем войти — а не делаем вид, что человек уже вошёл.
   */
  function openResetScreen(token) {
    const note = $('#reset-note');
    const who = $('#reset-who');
    const form = $('#reset-form');
    const submit = $('#btn-reset-submit');
    const loginBtn = $('#btn-reset-login');
    if (!note || !who || !form || !submit) return;
    form.classList.add('hidden');
    submit.classList.add('hidden');
    if (loginBtn) loginBtn.classList.add('hidden');
    who.textContent = 'Проверяем ссылку…';
    note.textContent = 'Ссылка действует час и работает один раз.';
    openModal('modal-reset');
    let nick = '';
    API.resetInfo(token).then(res => {
      if (!res || !res.valid) {
        who.textContent = 'Ссылка недействительна или уже использована';
        note.textContent = 'Запросите новую ссылку: «Забыли пароль? → Прислать ссылку на почту».';
        return;
      }
      nick = res.nick || '';
      who.textContent = nick ? `Аккаунт @${nick}. Придумайте новый пароль.` : 'Придумайте новый пароль.';
      form.classList.remove('hidden');
      submit.classList.remove('hidden');
      note.textContent = 'Ссылка одноразовая. После смены пароля все устройства выйдут из аккаунта.';
      $('#reset-password').focus();
      submit.onclick = () => {
        const password = $('#reset-password').value;
        if (password.length < 8) { toast('Пароль короче 8 символов', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }); $('#reset-password').focus(); return; }
        submit.disabled = true;
        API.resetPassword(token, password)
          .then(() => {
            $('#reset-password').value = '';
            form.classList.add('hidden');
            submit.classList.add('hidden');
            who.textContent = nick ? `Пароль для @${nick} изменён` : 'Пароль изменён';
            note.textContent = 'Войдите с новым паролем. Все прежние устройства уже вышли из аккаунта.';
            if (loginBtn) {
              loginBtn.classList.remove('hidden');
              loginBtn.onclick = () => { closeModal('modal-reset'); openAccount(); };
            }
            toast('Пароль изменён — войдите заново', { icon: 'lock', kind: 'ok', stack: '#toast-stack-nearby', time: 6000 });
          })
          .catch(err => {
            const msg = err.message || 'Не удалось сменить пароль';
            note.textContent = msg;
            toast(msg, { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 5200 });
          })
          .finally(() => { submit.disabled = false; });
      };
    }).catch(() => {
      who.textContent = 'Не удалось проверить ссылку';
      note.textContent = 'Проверьте связь и попробуйте открыть ссылку из письма ещё раз.';
    });
  }

  function SERVICE_USER() { return { lat: USER.lat, lng: USER.lng }; }

  /*
   * Открыть чат по клику на уведомление.
   *
   * Уведомление о новом сообщении должно вести в этот самый чат, а не просто
   * «куда-нибудь в приложение». Путь один для всех случаев: страница уже
   * открыта (service worker присылает сообщение) или приложение открывается
   * заново (service worker открывает ./?open=thread&id=N).
   *
   * Ждём ответа «кто мы»: до него список диалогов пуст, а окно чата открылось
   * бы человеку, который ещё не вошёл. Если владельца нет — чат не открываем,
   * но и не молчим: подсказываем, что нужно войти.
   */
  function openThreadFromNotice(threadId, groupId) {
    const id = Number(threadId) || 0;
    const gid = Number(groupId) || 0;
    if (!id && !gid) return;
    waitForOwner(3500).then(owner => {
      if (!owner) {
        toast('Войдите в аккаунт, чтобы открыть переписку', { icon: 'lock', kind: 'warn' });
        return;
      }
      if (gid) { openGroupThread(gid); return; }
      openThread(id);
      /*
       * Окно чата открылось раньше, чем пришёл список переписок, — тогда в
       * шапке было бы «Бублик» (своя собака) вместо собеседника. Догоняем:
       * как только список появился, шапка и лента перерисовываются из него.
       */
      const t = (relay.threads || []).find(x => Number(x.id) === id);
      if (t && t.peer) chatModule().openThread(id);
    });
  }

  // клик по уведомлению из service worker: открыть нужный диалог
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', e => {
      const d = e.data || {};
      if (d.type === 'tail-open-thread') {
        setTimeout(() => openThreadFromNotice(d.thread_id, d.group_id), 120);
      }
      // сервер прислал пуш: обновляем значки/список, не мешая человеку
      if (d.type === 'tail-push') { pollInbox(true); fetchAlerts(); }
      // клик по пушу рассылки, когда приложение уже открыто
      if (d.type === 'tail-open-alerts') { setTimeout(() => openAlerts(), 120); }
      // клик по пушу группы: открываем общий чат этой группы
      if (d.type === 'tail-open-group' && d.group_id) { setTimeout(() => openGroupThread(Number(d.group_id)), 120); }
      // браузер обновил подписку на пуши — сразу сохраняем на сервере
      if (d.type === 'tail-push-resubscribe' && d.subscription
        && window.TailPush && window.TailPush.savePushSubscription) {
        window.TailPush.savePushSubscription(d.subscription);
      }
    });
  }

  init();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', async () => {
      try {
        /*
         * Был ли service worker ещё до этой загрузки. При ПЕРВОЙ установке
         * controllerchange сработает тоже (claim забирает страницу), но тогда
         * страница только что загрузилась со свежих файлов — перезагрузка не
         * нужна и вредна: на медленной сети установка догоняла человека, когда
         * он заполнял форму, и обрывала его запрос (жалоба «не могу
         * зарегистрироваться»).
         */
        const hadController = !!navigator.serviceWorker.controller;
        const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
        reg.update().catch(() => {});
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (!hadController) return; // первая установка: страница и так свежая
          if (window.__swReloading) return;
          /*
           * Не срываем то, чем занят человек: открытая модалка (вход,
           * регистрация, чат) или положенный на что-то фокус. Версия
           * догонит при следующем запуске — это лучше потерянного ответа
           * от сервера. Раньше здесь была безусловная перезагрузка.
           */
          const focus = document.activeElement;
          const busy = document.querySelector('.modal.on') || (focus && focus !== document.body);
          if (busy) return;
          window.__swReloading = true;
          // новый SW взял управление — показываем актуальную версию (раз за сессию)
          if (!sessionStorage.getItem('tail-sw-reloaded')) {
            sessionStorage.setItem('tail-sw-reloaded', '1');
            location.reload();
          }
        });
      } catch (e) {}
    });
  }
  /* Публичный интерфейс для модулей интерфейса (js/*.js): они не должны
     лезть во внутренности, а пользуются этим набором. */
  window.TailApp = {
    openSettings, openMe,
    S, map, walkMap, nearbyMap, syncMap, goto, toast, relay, API,
    // текущий питомец аккаунта: им пользуется js/chat.js (своя область видимости у модулей)
    currentAccPetId,
    openAccount, openChatPanel, openThreads, openThread, openGroupThread, openGroupNew, openGroupMembers, openInvite, startChatWith, fetchNearby, fetchThreads, refreshAccountMe, renderNearby,
    // модалки и экраны
    openModal, closeModal, closeAllModals, get screen() { return currentScreen; },
    // пересчёт видимой высоты (--vvh/--kb-extra): нужен чату при клавиатуре
    __syncViewport: () => syncViewportHeight(),
    __revealField: revealField,
    // опасности: окно карточки, набор точек и загрузка общих меток — для тестов
    // и для случаев, когда их нужно открыть из другого модуля
    openHazardDetail, openHazardList, openHazardModal, liveHazards, loadHazards, syncMap, flushQueue, S,
    // клик по уведомлению: открыть конкретный чат (нужно тестам и sw-сообщению)
    openThreadFromNotice,
    // координаты, от которых считается «вокруг меня»: нужны тестам и фиксам
    get user() { return USER; },
    // «Позвать друзей»: одно окно для кабинета и пустого списка переписок
    openInviteApp,
    // экран сброса пароля: нужен и тестам, и вызову по ?reset=
    openResetScreen,
    // утилиты
    $, $$, escapeHTML, dayLabel, timeLabel, plural: walksWord, regionOsmPlaces, cityName,
    // вход/выход и питомцы
    logoutAccount, renderAccount, updateAccountHint, adoptServerPets,
    // уведомления и непрочитанные
    pollInbox, renderThreadBadge, pushPermission, enableBackgroundChecks, notifyMessage,
    openAlerts, fetchAlerts, alerts,
    // «Мои данные»: выгрузка, устройства и отзыв сессий
    openDataScreen, renderDevices, exportData,
  };
})();
