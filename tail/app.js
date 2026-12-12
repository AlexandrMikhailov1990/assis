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
  const BUILD = '2026-12-12.5';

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
      toast(`Город: ${city.name}. Расстояния считаются от центра города — включите геолокацию, чтобы видеть «рядом»`, { icon: 'pin', stack: '#toast-stack-guide', time: 3800 });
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
      toast(`Геолокация запрещена — карта и расстояния от города «${cityName()}». Город можно сменить в справочнике`, { icon: 'warn', kind: 'warn' });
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
      { id: 'h1', type: 'bait', lat: 55.7368, lng: 37.5827, createdAt: Date.now() - 6 * HOUR, confirms: 4, comment: 'Куски колбасы у 2-го подъезда' },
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
  function liveHazards() {
    const now = Date.now();
    return S.hazards.filter(h => {
      if (h.queued) return false;
      const ttl = (D.HAZARD_TYPES[h.type] || D.HAZARD_TYPES.bait).ttl;
      return now - h.createdAt < ttl * HOUR;
    });
  }
  /* Офлайн — это реальное отсутствие сети, а не ручной переключатель. */
  function isOffline() { return !navigator.onLine; }

  /* ---------------- тосты ---------------- */
  function toastIcon(kind) {
    const name = { layers: 'i-layers', ok: 'i-check', warn: 'i-warn', alert: 'i-warn', off: 'i-wifi-off', doc: 'i-doc', paw: 'i-paw', shield: 'i-shield', star: 'i-star', cloud: 'i-share', pill: 'i-pill', eyeoff: 'i-eyeoff', cross: 'i-cross', tree: 'i-tree', battery: 'i-battery', flag: 'i-flag', camera: 'i-camera', route: 'i-route', loc: 'i-pin', bell: 'i-bell', lock: 'i-lock', plus: 'i-plus', send: 'i-send' }[kind] || 'i-paw';
    return `<svg><use href="#${name}"/></svg>`;
  }
  function toast(msg, opts) {
    opts = opts || {};
    const onMap = currentScreen === 'map';
    const stack = document.querySelector(onMap ? '#toast-global' : (opts.stack || '#toast-global'));
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'toast ' + (opts.kind || '');
    if (onMap) stack.classList.add('map-toasts');
    el.innerHTML = `<span class="t-ico">${toastIcon(opts.icon || opts.kind)}</span><span>${msg}</span>`;
    // кнопка действия у тоста (например, «Открыть» переписку с новым сообщением)
    if (opts.action && opts.action.run) {
      const btn = document.createElement('button');
      btn.className = 'toast-action';
      btn.type = 'button';
      btn.textContent = opts.action.label || 'Открыть';
      btn.addEventListener('click', () => {
        try { opts.action.run(); } finally { el.remove(); }
      });
      el.appendChild(btn);
    }
    stack.appendChild(el);
    // на карте держим максимум 2 сообщения, иначе они закрывают карту на телефоне
    if (onMap) {
      const all = [...stack.querySelectorAll('.toast')];
      if (all.length > 2) all.slice(0, all.length - 2).forEach(t => t.remove());
    }
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 260); }, opts.time || 3200);
  }
  let bannerTimer = null;
  function hazardBanner(hz, dist) {
    const box = $('#toast-float');
    const type = D.HAZARD_TYPES[hz.type];
    box.innerHTML = `<span class="t-ico">${toastIcon('warn')}</span><div><b>Опасность в ${Math.round(dist)} м</b>${type.label}${hz.comment ? ' · ' + hz.comment : ''}</div>`;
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

  /* ---------------- навигация ---------------- */
  let currentScreen = 'map';
  function goto(name) {
    if (!['map', 'walk', 'nearby', 'health', 'guide'].includes(name)) name = 'map';
    currentScreen = name;
    $$('.screen').forEach(sc => sc.classList.toggle('active', sc.dataset.screen === name));
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
    if (name === 'map') { syncMap(); setTimeout(() => { map.resize(); map.draw(); }, 30); }
    if (name === 'nearby') { setTimeout(() => { nearbyMap.resize(); nearbyMap.draw(); }, 30); }
    if (name === 'walk') { renderWalk(); setTimeout(() => { walkMap.resize(); renderWalkMap(); }, 40); }
    if (name === 'health') { renderHealth(); }
    if (name === 'guide') { renderGuide(); loadOsmPlaces(); }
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
    const z = Math.max(12, Math.min(18, tileZoom || 16));
    if (map.tiles) {
      map.tilesZoom = z;
      map.zoom = Math.pow(2, z) / 65536;          // так масштаб считает drawTiles
    } else {
      map.zoom = Math.max(0.18, Math.min(2.6, 0.95 * Math.pow(2, z - 15)));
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
    if (mk.kind === 'hazard') openHazardDetail(mk.ref);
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
      hazards: live.filter(h => !h.queued).slice(0, 40),
      places: mapPlaces(), vets: mapVets(),
      dogs: isNearbyOn() ? nearbyDogs() : [],
      selected: map.selectedId, user: USER
    });
    const near = live.filter(h => M.metersBetween(USER.lat, USER.lng, h.lat, h.lng) <= 600);
    const dogsNear = nearbyDogs().length;
    // в точке отсчёта показываем все метки сообщества вокруг, а не только свои
    $('#stat-hazards').textContent = near.length;
    $('#stat-hazards-label') && ($('#stat-hazards-label').textContent = 'опасностей в 500 м');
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
  meThen('#me-nearby', () => { goto('nearby'); });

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
  let pendingType = null;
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
    $('#hazard-comment').value = '';
    $('#hazard-coords').textContent = GEO.real
      ? `Точка: ${geoFmt(USER.lat)}, ${geoFmt(USER.lng)} · публикуется без привязки к вам`
      : `Точка: центр города «${cityName()}» (геолокация выключена). Включите геолокацию, чтобы метка встала там, где вы`;
    openModal('modal-hazard');
  }
  $('#btn-add-hazard').addEventListener('click', openHazardModal);
  $('#btn-walk-hazard').addEventListener('click', openHazardModal);
  $('#hazard-submit').addEventListener('click', () => {
    if (!pendingType) { toast('Выберите тип опасности', { icon: 'warn' }); return; }
    const type = D.HAZARD_TYPES[pendingType];
    const hz = {
      id: uid('h'), type: pendingType, lat: USER.lat + (Math.random() - .5) * (GEO.real ? 0.00004 : 0.0002),
      lng: USER.lng + (Math.random() - .5) * (GEO.real ? 0.00004 : 0.0002), createdAt: Date.now(), confirms: 0,
      comment: $('#hazard-comment').value.trim()
    };
    if (isOffline()) {
      hz.queued = true; S.queue = (S.queue || 0) + 1;
      toast(`Метка сохранена офлайн. Отправится при восстановлении связи`, { icon: 'off', kind: 'warn' });
    } else {
      toast(`Метка «${type.short}» поставлена. Спасибо!`, { icon: type.icon, kind: 'ok' });
    }
    S.hazards.unshift(hz);
    store.save();
    closeModal('modal-hazard');
    syncMap(); renderQueueChip();
    if (navigator.vibrate) navigator.vibrate(40);
  });

  function openHazardDetail(hz) {
    const t = D.HAZARD_TYPES[hz.type];
    const ageH = (Date.now() - hz.createdAt) / HOUR;
    const left = Math.max(0, t.ttl - ageH);
    $('#hd-top').innerHTML = `<span class="d-ico" style="background:${t.bg}">${t.icon}</span><span class="d-badge">анонимная метка</span>`;
    $('#hd-name').textContent = t.label;
    $('#hd-meta').textContent = `Поставлена ${Math.floor(ageH)} ч назад · ${hz.confirms} подтверждений`;
    $('#hd-hint').textContent = t.hint + (hz.comment ? ` · «${hz.comment}»` : '');
    $('#hd-ttl-label').textContent = left > 1 ? `Скрыть автоматически через ${Math.round(left)} ч` : 'Срок жизни истекает — продлите, если опасно';
    $('#hd-ttl-fill').style.width = Math.max(4, (left / t.ttl) * 100) + '%';
    $('#hd-confirms').textContent = hz.confirms >= 3 ? 'Метка подтверждена несколькими соседями — показывается в первую очередь.' : 'Точное местоположение автора не раскрывается.';
    $('#hd-report-box').classList.add('hidden');
    $('#hd-reasons').innerHTML = ['Не актуально', 'Не по теме', 'Спам', 'Опасно для сообщества'].map(r => `<button class="reason-chip" data-r="${r}">${r}</button>`).join('');
    $('#hd-reasons').querySelectorAll('.reason-chip').forEach(b => b.addEventListener('click', () => {
      S.reports++;
      toast('Жалоба отправлена на модерацию', { icon: 'shield', kind: 'ok' });
      closeModal('modal-hazard-detail');
      hz.hiddenForModeration = true;
      store.save(); syncMap();
    }));
    $('#hd-confirm').onclick = () => {
      hz.confirms++; hz.createdAt = Math.max(hz.createdAt, Date.now() - 20 * HOUR);
      store.save(); syncMap();
      toast('Спасибо! Метка продлена на 72 часа', { icon: 'ok', kind: 'ok' });
      closeModal('modal-hazard-detail');
    };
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
  $('#btn-walk-open').addEventListener('click', () => { goto('nearby'); setTimeout(() => toggleNearby(S.nearbyDuration || 30), 200); });
  $('#btn-walk-settings').addEventListener('click', openSettings);

  /* маршруты */
  function renderRoutes() {
    const list = $('#route-list');
    $('#routes-count').textContent = S.routes.length + ' в сообществе';
    list.innerHTML = S.routes.map(r => `
      <button class="route-card" data-route="${r.id}">
        <span class="route-thumb"><canvas data-thumb="${r.id}"></canvas></span>
        <span class="route-info">
          <b>${r.name}</b>
          <small>${r.author} · ${dayLabel(r.savedAt)}</small>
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
          <b style="font-size:13px;font-weight:800;display:block">${r.name}</b>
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
      <div class="wide2"><svg><use href="#i-paw"/></svg> гул${pet.gender === 'Девочка' ? 'яла' : 'ял'} ${pet.name} · ${pet.breed}</div>` : '';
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
    unread: 0,
    lastNearbyAt: 0,
    token: null,          // метка сессии: меняется при входе/выходе
    deleteRequestedAt: null, // запрос на удаление аккаунта (30 дней на отмену)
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
      toast('Не удалось определить местоположение — включите геолокацию, чтобы соседи видели вашу зону', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 5200 });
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
        toast('Геолокация не отвечает — статус не включён. Точный адрес без GPS отправить нельзя', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby', time: 5200 });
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
    if (min) toast(`Открыт к компании на ${min} минут · соседи видят только зону ~200 м`, { icon: 'paw', kind: 'ok', stack: '#toast-stack-nearby' });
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
            <span class="dog-avatar" style="background:#3C8DFF22">${n.avatar || '🐕'}</span>
            <div class="dog-main"><b>${n.name}${n.is_friend ? ' <em class="friend-tag">друг</em>' : ''}</b><small>${n.breed || 'Собака'} · ${n.note || 'гуляет рядом'}</small></div>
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
    accPetId = currentAccPetId();
    const active = serverPet(accPetId);
    const ava = $('#acc-avatar');
    if (ava) ava.textContent = active ? active.avatar : '🐕';
    const sel = $('#acc-pet-select');
    sel.innerHTML = relay.pets.map(p => `<option value="${p.id}" ${active && p.id === active.id ? 'selected' : ''}>${p.avatar} ${p.name}${p.breed ? ' · ' + p.breed : ''}</option>`).join('');
    sel.onchange = () => { accPetId = Number(sel.value); renderAccount(); };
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
      relay.token = 's' + Date.now();
      renderAccount();
      // вошли (в т.ч. по сохранённой cookie) — питомцы с сервера заменяют демо-набор
      adoptServerPets({});
      renderNearby();
      updateAccountHint();
      if (relay.owner) {
        fetchNearby();
        fetchThreads();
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
      chatThread = null;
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
      const open = ['modal-account', 'modal-threads', 'modal-chat', 'modal-data'];
      open.forEach(id => closeModal(id));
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
    $('#btn-recover-submit').addEventListener('click', submitRecover);
    $('#btn-recover-cancel').addEventListener('click', () => {
      $('#acc-recover-panel').classList.add('hidden');
      $('#acc-main-panel').classList.remove('hidden');
    });
    $('#acc-password').addEventListener('keydown', e => { if (e.key === 'Enter') submitAccount(); });
    $('#btn-acc-logout').addEventListener('click', () => logoutAccount());
    $('#acc-open-nearby').addEventListener('click', () => {
      closeModal('modal-account');
      goto('nearby');
      setTimeout(() => toggleNearby(isNearbyOn() ? 0 : 30), 260);
    });
    $('#acc-threads').addEventListener('click', () => { closeModal('modal-account'); openThreads(); });
  })();

  /* ================= данные и приватность (152-ФЗ) ================= */
  /** Тексты документов. Версия должна совпадать с CONSENT_VERSION на сервере. */
  const DOCS = {
    privacy: {
      title: 'Политика обработки ПДн',
      html: `
        <p class="doc-meta">Редакция от 10.12.2026</p>
        <h3>1. Кто оператор</h3>
        <p>Оператор — владелец приложения «Хвост Рядом» (${location.host}). Контакт для запросов по персональным данным: <a href="mailto:privacy@tail-nearby.ru">privacy@tail-nearby.ru</a>.</p>
        <h3>2. Какие данные обрабатываются</h3>
        <ul>
          <li>ник (выдуманный логин) и пароль (хранится только как scrypt-хеш);</li>
          <li>витрина питомца: кличка, порода, пол, аватар, публичная заметка;</li>
          <li>приблизительная зона ~200 м (центр ячейки сетки, без точного адреса) и срок статуса «открыт к компании»;</li>
          <li>переписка между владельцами: текст сообщений, стикеры, время;</li>
          <li>жалобы и блокировки.</li>
        </ul>
        <p>Точные координаты, адреса, телефоны и данные о здоровье человека не собираются. Заметки о страхах и агрессии питомца доступны только владельцу.</p>
        <h3>3. Зачем</h3>
        <ul>
          <li>регистрация и вход в аккаунт — исполнение договора (п. 5 ч. 1 ст. 6 152-ФЗ);</li>
          <li>показ соседей рядом и переписка — исполнение договора;</li>
          <li>модерация и безопасность — законный интерес и обязанность оператора (ст. 18.1, 21 152-ФЗ).</li>
        </ul>
        <h3>4. Сроки хранения</h3>
        <ul>
          <li>сообщения — 90 дней, затем удаляются автоматически;</li>
          <li>статус «рядом» — до 60 минут, затем удаляется;</li>
          <li>аккаунт и питомцы — пока вы не удалите аккаунт;</li>
          <li>после запроса удаления данные стираются через 30 дней (это время на отмену);</li>
          <li>жалобы — до 1 года для разбора инцидентов.</li>
        </ul>
        <h3>5. Кому передаются</h3>
        <p>Никому. Данные не продаются, не передаются рекламным сетям и не выгружаются за пределы РФ. Серверы — в России (ч. 5 ст. 18 152-ФЗ). Трансграничной передачи нет.</p>
        <h3>6. Ваши права</h3>
        <ul>
          <li>получить копию своих данных — кнопка «Скачать мои данные» (ст. 14, 20 152-ФЗ);</li>
          <li>исправить данные — профиль питомца в аккаунте;</li>
          <li>удалить аккаунт и все данные — «Удалить аккаунт» (ст. 21);</li>
          <li>отозвать согласие — удалением аккаунта; обработка по договору прекращается вместе с аккаунтом.</li>
        </ul>
        <p>Ответ на обращение — в течение 10 рабочих дней (ст. 20 152-ФЗ).</p>
        <h3>7. Как защищены данные</h3>
        <ul>
          <li>пароли — scrypt с солью, сравнение без утечки по времени;</li>
          <li>сессия — HttpOnly-cookie, SameSite=Lax, только по HTTPS;</li>
          <li>все запросы к базе — параметризованные;</li>
          <li>лимиты попыток входа и регистрации;</li>
          <li>файл базы доступен только процессу приложения (права 0600).</li>
        </ul>
        <h3>8. Утечки</h3>
        <p>При инциденте оператор уведомляет Роскомнадзор в течение 24 часов о факте и 72 часов — о результатах расследования (ч. 3.1 ст. 21 152-ФЗ) и сообщает пользователям.</p>`
    },
    consent: {
      title: 'Согласие на обработку ПДн',
      html: `
        <p class="doc-meta">Редакция от 10.12.2026 · версия ${(API.CONSENT_VERSION || '2026-12-10')}</p>
        <p>Отмечая галочку при регистрации, я свободно, своей волей и в своём интересе даю согласие на обработку моих персональных данных оператору приложения «Хвост Рядом» (${location.host}).</p>
        <h3>Состав данных</h3>
        <p>Ник, пароль (в виде хеша), кличка и витрина питомца, приблизительная зона ~200 м, текст сообщений, жалобы и блокировки. Почта, телефон и иные контактные данные не запрашиваются.</p>
        <h3>Цели</h3>
        <p>Создание аккаунта, вход, показ владельцев рядом, переписка между владельцами, модерация и защита от злоупотреблений.</p>
        <h3>Действия</h3>
        <p>Сбор, запись, систематизация, накопление, хранение, уточнение, извлечение, использование, удаление. Обработка автоматизированная, базы — на территории РФ.</p>
        <h3>Срок и отзыв</h3>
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

  function openDataScreen() {
    if (!relay.owner) { openAccount(); return; }
    closeAllModals();
    $('#data-password').value = '';
    renderDataState();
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
    $('#btn-delete-account').addEventListener('click', deleteAccount);
    $('#btn-cancel-delete').addEventListener('click', cancelDelete);
    $('#btn-doc-privacy').addEventListener('click', () => openDoc('privacy'));
    $('#btn-doc-consent').addEventListener('click', () => openDoc('consent'));
    $$('[data-doc]').forEach(b => b.addEventListener('click', () => openDoc(b.dataset.doc)));
  })();

  /* ================= переписки ================= */
  /*
   * Уведомления в личном кабинете.
   *
   * Пуш на телефоне — событие «прямо сейчас»: его смахивают, телефон лежит в
   * кармане, приложение открывают позже. Поэтому каждое уведомление (рассылку)
   * приложение забирает у сервера и показывает в «Моём» → «Уведомления» и
   * значком в шапке. Живёт, пока человек сам не нажмёт «прочитано»/«удалить».
   */
  const alerts = { items: [], unread: 0, total: 0, loaded: false, busy: false };
  let alertsTimer = null;

  let chatThread = null;      // { id, peer, my_pet } | { groupId, kind:'group', ... }
  let chatLastId = 0;
  /*
   * История вверх. Лента грузится порциями: сначала «самое новое», и только
   * когда человек листает к началу — предыдущий кусок. chatHasMore говорит,
   * осталось ли что-то выше; chatOldestId — курсор для следующей порции.
   */
  let chatHasMore = false;
  let chatOldestId = 0;
  let historyBusy = false;
  /*
   * Исходящие сообщения. Раньше на время отправки стоял общий флаг chatBusy,
   * и пока первое сообщение летело до сервера (в метро это секунды), второе
   * молча игнорировалось — при этом поле ввода уже было очищено, и текст
   * пропадал. Теперь сообщение сразу появляется в ленте с пометкой
   * «отправляется» и отправляется в фоне; ошибка оставляет плашку «Повторить».
   */
  let outSeq = 0;
  let chatSending = 0;        // сколько сообщений сейчас в пути

  /** Сколько сейчас времени в коротком виде — для плашки «отправляется». */
  function shortTime(d) {
    const x = d || new Date();
    return String(x.getHours()).padStart(2, '0') + ':' + String(x.getMinutes()).padStart(2, '0');
  }

  /** Плашка под полем ввода: «отправляется» / «не отправлено». */
  function chatStatus(text, kind) {
    const el = $('#chat-status');
    if (!el) return;
    if (!text) { el.textContent = ''; el.classList.add('hidden'); el.className = 'chat-status hidden'; return; }
    el.textContent = text;
    el.className = 'chat-status on' + (kind ? ' ' + kind : '');
  }

  /**
   * Найти в ленте неотправленную плашку с тем же текстом. Нужна, чтобы после
   * ответа сервера не появлялся дубль: сообщение уже висит с пометкой.
   */
  function pickPending(log, text, sticker) {
    // сообщения из API помечены data-server — их самих не подбираем
    const all = [...log.querySelectorAll('.msg.me:not([data-server])')];
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const el = all[i];
      if ((el.dataset.text || '') !== text) continue;
      if (!!el.dataset.sticker !== !!sticker) continue;
      return el;
    }
    return null;
  }

  /** Нарисовать исходящее сообщение (сразу, до ответа сервера). */
  function paintOutgoing(text, sticker, el) {
    const node = el || document.createElement('div');
    node.className = 'msg me' + (sticker ? ' sticker' : '');
    node.innerHTML = sticker ? text : `${escapeHTML(text)}<span class="msg-time">${shortTime()} · отправляется</span>`;
    if (el) return node;
    const log = $('#chat-log');
    const empty = log.querySelector('.chat-empty');
    if (empty) empty.remove();
    log.appendChild(node);
    log.scrollTop = log.scrollHeight;
    return node;
  }

  /** Сообщение ушло: убираем пометку «отправляется». */
  function markOutgoingSent(el) {
    if (!el) return;
    // запоминаем, что это сообщение уже подтверждено сервером
    el.dataset.sent = '1';
    el.classList.remove('pending');
    const t = el.querySelector('.msg-time');
    if (t && /отправляется/.test(t.textContent)) t.textContent = shortTime();
  }

  function markOutgoingFailed(el) {
    if (!el) return;
    el.classList.remove('pending');
    el.classList.add('failed');
    const t = el.querySelector('.msg-time');
    if (t) t.textContent = shortTime() + ' · не отправлено';
    chatStatus('Не удалось отправить — нажмите «Повторить» под сообщением', 'err');
  }

  const READ_KEY = 'tail-read-v1';
  function readMarks() { try { return JSON.parse(localStorage.getItem(READ_KEY)) || {}; } catch { return {}; } }
  function markRead(threadId, lastId) {
    if (!lastId) return;
    const m = readMarks();
    if ((m[threadId] || 0) >= lastId) return;
    m[threadId] = lastId;
    try { localStorage.setItem(READ_KEY, JSON.stringify(m)); } catch {}
  }
  /**
   * Непрочитанные. Считает сервер (таблица reads): так значок появляется и на
   * другом устройстве, где чат не открывали. Локальные отметки остаются
   * фолбэком для демо-режима и старых ответов без поля unread.
   */
  function computeUnread() {
    const m = readMarks();
    let total = 0;
    relay.threads.forEach(t => {
      const serverUnread = Number(t.unread) || 0;
      const localUnread = (t.last && t.last.from_pet !== t.my_pet.id && (t.last.id || 0) > (m[t.id] || 0)) ? 1 : 0;
      t.unreadCount = Math.max(serverUnread, localUnread);
      total += t.unreadCount;
    });
    // группы: в общем чате непрочитанные считает сервер (свой счётчик у каждого)
    relay.groups.forEach(g => {
      g.unreadCount = Number(g.unread) || 0;
      total += g.unreadCount;
    });
    relay.unread = total;
    renderThreadBadge();
  }
  function threadUnread(t) {
    if (Number(t.unreadCount) > 0) return true;
    const m = readMarks();
    return !!(t.last && t.last.from_pet !== t.my_pet.id && (t.last.id || 0) > (m[t.id] || 0));
  }
  /** Отметка прочтения на сервере (чтобы значок гас на всех устройствах). */
  function markThreadRead(t) {
    if (!t || !t.last) return;
    markRead(t.id, t.last.id);
    // гасим и серверный счётчик диалога, иначе computeUnread() вернёт старое значение
    t.unread = 0;
    t.unreadCount = 0;
    computeUnread();
    API.markRead(t.id, t.last.id).then(res => {
      if (typeof res.unread === 'number') {
        relay.unread = res.unread;
        renderThreadBadge();
      }
    }).catch(() => {});
  }

  function renderThreadBadge() {
    const n = relay.unread || 0;
    const badge = $('#thread-badge');
    if (badge) {
      badge.classList.toggle('hidden', !n);
      badge.textContent = n > 9 ? '9+' : String(n);
    }
    // значок на вкладке «Рядом»: новые сообщения видно с любого экрана
    const tabBadge = $('#tab-nearby-badge');
    if (tabBadge) {
      tabBadge.classList.toggle('hidden', !n);
      tabBadge.textContent = n > 9 ? '9+' : String(n);
    }
    const tab = document.querySelector('.tab[data-tab="nearby"]');
    if (tab) tab.classList.toggle('has-unread', n > 0);
    // и в заголовке самой страницы, чтобы было видно даже в списке вкладок
    try {
      const base = 'Хвост Рядом';
      document.title = n ? `(${n}) ${base} — новое сообщение` : base;
    } catch (e) {}
  }

  function fetchThreads() {
    if (!relay.owner) { relay.threads = []; relay.groups = []; renderThreadBadge(); return Promise.resolve(); }
    const token = relay.token;
    // группы грузим тем же заходом: для человека это один список «переписки»
    const groups = API.groups ? API.groups().then(r => r.groups || []).catch(() => []) : Promise.resolve([]);
    return Promise.all([API.threads(), groups]).then(([res, groups]) => {
      if (token !== relay.token) return res; // ответ от прошлой сессии — игнорируем
      relay.threads = res.threads || [];
      relay.groups = groups || [];
      computeUnread();
      renderAccThreadsSub();
      if ($('#modal-threads').classList.contains('on')) renderThreadList();
      return res;
    }).catch(() => {});
  }

  function renderAccThreadsSub() {
    const el = $('#acc-threads-sub');
    if (!el || !relay.owner) return;
    const n = relay.threads.length + relay.groups.length;
    const g = relay.groups.length;
    el.textContent = n
      ? `${n} ${walksWord(n)}${g ? ` · групп ${g}` : ''}`
      : 'диалогов пока нет';
  }

  /* ---------- уведомления в кабинете: список, значок, прочтение ---------- */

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

  function openThreads() {
    if (!relay.owner) { openAccount(); return; }
    renderThreadList();
    openModal('modal-threads');
  }

  function renderThreadList() {
    const box = $('#thread-list');
    const hasAny = relay.threads.length || relay.groups.length;
    if (!hasAny) {
      box.innerHTML = '<p class="chat-empty">Пока нет переписок.<br>Включите «Открыт к компании» и напишите тому, кто гуляет рядом.<br>Или создайте групповой чат кнопкой 👥.</p>';
      return;
    }
    // скрытые строки убираем, пока в них не пришло новое;
    // «Показать скрытые» выводит их обратно приглушёнными
    const showHidden = !!relayShowHidden;
    const keep = (row) => showHidden || !row.hidden;
    const threadRows = relay.threads.map(t => ({
      kind: 'thread', t, hidden: !!t.hidden, at: t.last ? new Date(t.last.created_at).getTime() : 0,
    })).filter(keep);
    const groupRows = relay.groups.map(g => ({
      kind: 'group', g, hidden: !!g.hidden, at: g.last ? new Date(g.last.created_at).getTime() : 0,
    })).filter(keep);
    const rows = threadRows.concat(groupRows);
    const hiddenCount = relay.threads.filter(t => t.hidden).length + relay.groups.filter(g => g.hidden).length;
    if (!rows.length && hiddenCount && !showHidden) {
      box.innerHTML = `<p class="chat-empty">Все переписки скрыты (${hiddenCount}).<br><button class="btn-micro muted-act" id="threads-show-hidden" type="button">Показать скрытые</button></p>`;
      const b = box.querySelector('#threads-show-hidden');
      if (b) b.addEventListener('click', () => { relayShowHidden = true; renderThreadList(); });
      return;
    }
    rows.sort((a, b) => Number(b.kind === 'group' && b.g.unreadCount > 0) - Number(a.kind === 'group' && a.g.unreadCount > 0) || b.at - a.at);
    box.innerHTML = rows.map(row => {
      if (row.kind === 'group') {
        const g = row.g;
        const last = g.last;
        const when = last ? (dayLabel(new Date(last.created_at).getTime()) + ', ' + timeLabel(new Date(last.created_at).getTime())) : '';
        const others = (g.members || []).length;
        const text = last
          ? `${last.from_me ? 'Вы: ' : (last.from_name ? last.from_name + ': ' : '')}${last.sticker ? last.text : last.text}`
          : `общий чат · ${others} ${walksWord(others)}`;
        return `<button class="thread-row${row.hidden ? ' is-hidden' : ''}" data-group="${g.id}">
          <span class="t-ava group">👥</span>
          <span class="t-main"><b>${escapeHTML(g.title)}${g.owner ? ' <i class="friend-tag">создатель</i>' : ''}${g.muted ? ' <i class="t-mute" title="Уведомления выключены" aria-label="Уведомления выключены">🔕</i>' : ''}</b><small>${escapeHTML(text)}</small></span>
          <span class="t-time">${when}</span>
          ${(Number(g.unreadCount) > 0) ? '<span class="t-unread" aria-label="новое сообщение"></span>' : ''}
        </button>`;
      }
      const t = row.t;
      const last = t.last;
      const when = last ? (dayLabel(new Date(last.created_at).getTime()) + ', ' + timeLabel(new Date(last.created_at).getTime())) : '';
      return `<button class="thread-row${row.hidden ? ' is-hidden' : ''}" data-thread="${t.id}">
        <span class="t-ava">${t.peer.avatar || '🐕'}</span>
        <span class="t-main"><b>${t.peer.name}</b><small>${last ? (last.from_pet === t.my_pet.id ? 'Вы: ' : '') + last.text : 'новый диалог'}</small></span>
        <span class="t-time">${when}</span>
        ${threadUnread(t) ? '<span class="t-unread" aria-label="новое сообщение"></span>' : ''}
      </button>`;
    }).join('');
    box.querySelectorAll('[data-thread]').forEach(b => b.addEventListener('click', () => {
      const t = relay.threads.find(x => x.id === Number(b.dataset.thread));
      if (t) markThreadRead(t);
      openThread(Number(b.dataset.thread));
    }));
    box.querySelectorAll('[data-group]').forEach(b => b.addEventListener('click', () => {
      const g = relay.groups.find(x => Number(x.id) === Number(b.dataset.group));
      if (g) { g.unread = 0; g.unreadCount = 0; computeUnread(); }
      openGroupThread(Number(b.dataset.group));
    }));
    // скрытые есть, но показаны — возвращаем возможность спрятать их снова
    if (showHidden && hiddenCount) {
      const foot = document.createElement('p');
      foot.className = 'chat-empty threads-hidden-foot';
      foot.innerHTML = `<button class="btn-micro muted-act" id="threads-hide-again" type="button">Скрыть скрытые</button>`;
      box.appendChild(foot);
      box.querySelector('#threads-hide-again').addEventListener('click', () => { relayShowHidden = false; renderThreadList(); });
    }
  }

  /** Начать диалог с соседом: создаёт (или переиспользует) переписку и открывает чат. */
  function startChatWith(peerPetId) {
    if (!relay.owner) { openAccount(); return; }
    if (!accPetId) { toast('Сначала выберите питомца в аккаунте', { icon: 'warn', kind: 'warn' }); openAccount(); return; }
    API.startThread(accPetId, peerPetId)
      .then(res => { openThread(res.thread.id); fetchThreads(); })
      .catch(err => toast(err.message || 'Не удалось начать переписку', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }

  /** Клик по метке соседа: если рядом один питомец сервера — открываем диалог с ним. */
  function openChat(ref) {
    if (ref && ref.petId) { startChatWith(ref.petId); return; }
    const server = relay.nearby[0];
    if (server) { startChatWith(server.pet_id); return; }
    openThreads();
  }

  /* ================= история чата ================= */

  /*
   * «Показать более раннее»: догружаем кусок истории над лентой.
   * Сообщения вставляются в начало, а scrollTop сдвигается на высоту
   * добавленного — иначе человека выбросит в начало ленты в момент, когда он
   * читает середину (самая частая ошибка таких подгрузок).
   */
  function chatHistoryRequest(gid, before) {
    if (gid) return API.groupMessages(gid, 0, { before, limit: 40 });
    return API.thread(chatThread.id, 0, { before, limit: 40 });
  }

  function renderHistoryButton(log, hasMore) {
    const old = log.querySelector('.chat-history');
    if (old) old.remove();
    if (!hasMore) return;
    const btn = document.createElement('div');
    btn.className = 'chat-history';
    btn.innerHTML = '<button class="btn-micro" type="button" id="chat-history-more">Показать более раннее</button>';
    log.insertBefore(btn, log.firstChild);
    btn.querySelector('#chat-history-more').addEventListener('click', () => loadOlder());
  }

  function loadOlder() {
    if (!chatThread || historyBusy || !chatHasMore || !chatOldestId) return Promise.resolve();
    const gid = chatThread.groupId || null;
    const tid = chatThread.id || null;
    historyBusy = true;
    const btn = $('#chat-history-more');
    if (btn) { btn.disabled = true; btn.textContent = 'Загружаем…'; }
    const log = $('#chat-log');
    const prevHeight = log.scrollHeight;
    const prevTop = log.scrollTop;
    return chatHistoryRequest(gid, chatOldestId).then(res => {
      if (!chatThread || (gid && chatThread.groupId !== gid) || (!gid && chatThread.id !== tid)) return;
      const msgs = res.messages || [];
      chatHasMore = !!res.has_more;
      if (msgs.length) chatOldestId = msgs[0].id;
      // старые сообщения вставляем сверху, сохраняя порядок
      const frag = document.createDocumentFragment();
      msgs.forEach(m => {
        if (log.querySelector('.msg[data-mid="' + m.id + '"]')) return;
        const el = document.createElement('div');
        el.dataset.server = '1';
        el.dataset.mid = String(m.id);
        const t = new Date(m.created_at);
        const who = (!m.from_me && m.author) ? `<span class="msg-who">${escapeHTML(m.avatar || '🐕')} ${escapeHTML(m.author)}</span>` : '';
        el.className = 'msg ' + (m.from_me ? 'me' : 'them') + (gid ? ' group-' + (m.from_me ? 'me' : 'them') : '') + (m.sticker ? ' sticker' : '');
        el.innerHTML = m.sticker ? `${who}${m.text}` : `${who}${escapeHTML(m.text)}<span class="msg-time">${timeLabel(t.getTime())}</span>`;
        frag.appendChild(el);
      });
      const firstMsg = log.querySelector('.msg');
      if (firstMsg) log.insertBefore(frag, firstMsg);
      else log.appendChild(frag);
      // держим место чтения: лента «не прыгает» вверх
      log.scrollTop = log.scrollHeight - prevHeight + prevTop;
      renderHistoryButton(log, chatHasMore);
    }).catch(err => {
      toast(err.message || 'Не удалось загрузить историю', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
      const b = $('#chat-history-more');
      if (b) { b.disabled = false; b.textContent = 'Показать более раннее'; }
    }).finally(() => { historyBusy = false; });
  }

  /** Прокрутили к самому верху — догружаем сами, без нажатия. */
  function bindHistoryScroll() {
    const log = $('#chat-log');
    if (!log || log.dataset.historyBound) return;
    log.dataset.historyBound = '1';
    log.addEventListener('scroll', () => {
      if (log.scrollTop > 24 || !chatHasMore || historyBusy) return;
      loadOlder();
    });
  }

  /* ================= групповые чаты =================
     Общий чат — тот же экран переписки, но собеседников несколько. Правила:
       - создатель отмечает друзей галочками, остальные попадают в группу
         только по его выбору;
       - добавлять и убирать участников, переименовывать и удалять группу
         может только создатель (на сервере это проверяется, здесь — чтобы
         человек не нажимал кнопку, которая всё равно откажет);
       - в ленте видно автора каждого сообщения: без этого групповой чат
         читается как каша.
  */

  /** Список друзей для галочек. Друзья приходят из API /friends. */
  let groupFriends = [];
  // «Показать скрытые»: по умолчанию скрытых в списке нет
  let relayShowHidden = false;
  function fetchGroupFriends() {
    return API.friends().then(res => {
      groupFriends = res.friends || [];
      return groupFriends;
    }).catch(() => groupFriends);
  }

  /** Друг в списке с галочкой: аватар, ник, кличка собаки. */
  function friendCheckHTML(f, checked) {
    const pet = (f.pets || [])[0] || {};
    const nick = escapeHTML(f.nick || '');
    return `<label class="group-friend${checked ? ' on' : ''}" data-gf="${f.id}">
      <input type="checkbox" data-gf-box="${f.id}"${checked ? ' checked' : ''}>
      <span class="gf-ava">${pet.avatar || '🐕'}</span>
      <span class="gf-main"><b>@${nick}</b><small>${pet.name ? escapeHTML(pet.name) + (pet.breed ? ' · ' + escapeHTML(pet.breed) : '') : 'друг'}</small></span>
    </label>`;
  }

  function bindFriendChecks(root, onChange) {
    $$(root + ' [data-gf-box]').forEach(box => box.addEventListener('change', () => {
      const row = box.closest('.group-friend');
      if (row) row.classList.toggle('on', box.checked);
      if (onChange) onChange();
    }));
  }

  function checkedFriends(root) {
    return $$(root + ' [data-gf-box]').filter(b => b.checked).map(b => Number(b.dataset.gfBox));
  }

  /** Окно «Новая группа»: название и галочки друзей. */
  function openGroupNew() {
    if (!relay.owner) { openAccount(); return; }
    $('#group-title').value = '';
    const box = $('#group-friends');
    box.innerHTML = '<p class="group-empty-note">Загружаем друзей…</p>';
    $('#group-friends-count').textContent = 'Друзья';
    openModal('modal-group-new');
    fetchGroupFriends().then(() => {
      if (!groupFriends.length) {
        box.innerHTML = '<p class="group-empty-note">Пока нет друзей. Добавьте их в «Мой кабинет → Друзья и поиск» — и отметьте галочками здесь.</p>';
        return;
      }
      box.innerHTML = groupFriends.map(f => friendCheckHTML(f, false)).join('');
      $('#group-friends-count').textContent = `Друзья · ${groupFriends.length}`;
      bindFriendChecks('#group-friends', () => {
        const n = checkedFriends('#group-friends').length;
        $('#group-create').disabled = !n;
      });
      $('#group-create').disabled = true;
    });
  }

  function createGroup() {
    const title = $('#group-title').value.trim();
    const members = checkedFriends('#group-friends');
    if (!members.length) { toast('Отметьте хотя бы одного друга', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }); return; }
    const btn = $('#group-create');
    btn.disabled = true;
    API.createGroup(title || 'Группа', members)
      .then(res => {
        closeModal('modal-group-new');
        toast('Группа создана — можно писать', { icon: 'group', kind: 'ok', stack: '#toast-stack-nearby' });
        fetchThreads();
        openGroupThread(res.group.id);
      })
      .catch(err => toast(err.message || 'Не удалось создать группу', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }))
      .finally(() => { btn.disabled = false; });
  }

  /** Открыть групповой чат: тот же экран, но с составом в шапке. */
  function openGroupThread(groupId) {
    if (!relay.owner) { openAccount(); return; }
    closeAllModals();
    const known = relay.groups.find(g => Number(g.id) === Number(groupId));
    chatThread = {
      id: null,
      groupId: Number(groupId),
      kind: 'group',
      peer: { id: null, name: known ? known.title : 'Группа', avatar: '👥' },
      my_pet: null,
      members: known ? known.members || [] : [],
    };
    chatLastId = 0;
    chatSending = 0;
    chatLoadAgain = false;
    chatStatus('');
    $('#chat-log').innerHTML = '<p class="chat-empty">Загружаем переписку…</p>';
    $('#chat-sub').textContent = 'общий чат';
    $('#chat-note').textContent = API.isDemo
      ? 'Демо-режим: группа хранится только в этом браузере.'
      : 'Сообщения группы хранятся 90 дней. Добавляет и убирает людей создатель.';
    $('#sticker-row').innerHTML = API.STICKERS.map(s => `<button class="sticker-btn" data-sticker="${s}">${s}</button>`).join('');
    $('#sticker-row').querySelectorAll('[data-sticker]').forEach(b => b.addEventListener('click', () => sendChat(b.dataset.sticker, true)));
    openModal('modal-chat');
    paintChatHeader();
    loadGroup(true);
    startChatPolling();
  }

  /** Шапка группового чата: название и сколько человек внутри. */
  function paintGroupHeader(g) {
    const title = (g && g.title) || (chatThread && chatThread.peer && chatThread.peer.name) || 'Группа';
    const members = (g && g.members) || (chatThread && chatThread.members) || [];
    $('#chat-avatar').textContent = '👥';
    $('#chat-avatar').style.background = 'var(--green-soft)';
    $('#chat-name').textContent = title;
    const others = members.filter(m => !m.owner || true).length;
    $('#chat-sub').textContent = `групповой чат · ${others} ${walksWord(others)}`;
    if (chatThread) {
      chatThread.peer = { id: null, name: title, avatar: '👥' };
      chatThread.members = members;
    }
    const btn = $('#btn-chat-members');
    if (btn) btn.classList.remove('hidden');
  }

  /** Лента группы: грузим так же, как личную (курсор «последнее id»). */
  function loadGroup(initial) {
    if (!chatThread || !chatThread.groupId) return Promise.resolve();
    if (chatLoadBusy) { chatLoadAgain = chatLoadAgain || !!initial; return Promise.resolve(); }
    chatLoadBusy = true;
    const gid = chatThread.groupId;
    const token = relay.token;
    const after = initial ? 0 : chatLastId;
    return API.groupMessages(gid, after).then(res => {
      if (token !== relay.token) return;
      if (!chatThread || chatThread.groupId !== gid) return;
      paintGroupHeader(res.group);
      const log = $('#chat-log');
      if (initial) {
        log.innerHTML = '';
        chatLastId = 0;
        chatOldestId = 0;
        chatHasMore = !!res.has_more;
        bindHistoryScroll();
        renderHistoryButton(log, chatHasMore);
      }
      const msgs = res.messages || [];
      if (!msgs.length && initial) log.innerHTML = '<p class="chat-empty">Общий чат пуст. Напишите первым: «Гуляем у площадки в 19:00 🐾»</p>';
      if (msgs.length) {
        const ph = log.querySelector('.chat-empty');
        if (ph) ph.remove();
      }
      msgs.forEach(m => {
        chatLastId = Math.max(chatLastId, m.id);
        if (!chatOldestId) chatOldestId = m.id;
        if (log.querySelector('.msg[data-mid="' + m.id + '"]')) return;
        if (m.from_me) {
          const pending = pickPending(log, m.text, !!m.sticker);
          if (pending) { pending.dataset.mid = String(m.id); markOutgoingSent(pending); return; }
        }
        const el = document.createElement('div');
        el.dataset.server = '1';
        el.dataset.mid = String(m.id);
        el.className = 'msg ' + (m.from_me ? 'me' : 'them') + ' group-' + (m.from_me ? 'me' : 'them') + (m.sticker ? ' sticker' : '');
        const t = new Date(m.created_at);
        // в группе видно, кто написал: иначе непонятно, кому отвечать
        const who = m.from_me ? '' : `<span class="msg-who">${escapeHTML(m.avatar || '🐕')} ${escapeHTML(m.author || '')}</span>`;
        el.innerHTML = m.sticker ? `${who}${m.text}` : `${who}${escapeHTML(m.text)}<span class="msg-time">${timeLabel(t.getTime())}</span>`;
        log.appendChild(el);
      });
      if (msgs.length) log.scrollTop = log.scrollHeight;
      if (chatLastId) {
        const gg = relay.groups.find(x => Number(x.id) === gid);
        if (gg) { gg.unread = 0; gg.unreadCount = 0; }
        API.markGroupRead(gid, chatLastId).then(r => {
          if (r && typeof r.unread === 'number') { relay.unread = r.unread; }
        }).catch(() => {});
        computeUnread();
      }
    }).catch(err => {
      if (initial) $('#chat-log').innerHTML = `<p class="chat-empty">${escapeHTML(err.message || 'Группа недоступна')}</p>`;
    }).finally(() => {
      chatLoadBusy = false;
      if (chatLoadAgain) {
        chatLoadAgain = false;
        if (chatThread && chatThread.groupId === gid) loadGroup(false);
      }
    });
  }

  /** Отправка в группу: своя ветка, чтобы не путать с личными диалогами. */
  function sendGroupChat(text, sticker) {
    if (!chatThread || !chatThread.groupId) return;
    const value = String(text || '').trim();
    if (!value) return;
    const gid = chatThread.groupId;
    const node = paintOutgoing(value, sticker);
    node.classList.add('pending');
    node.dataset.text = value;
    node.dataset.sticker = sticker ? '1' : '';
    const seq = ++outSeq;
    chatSending += 1;
    chatStatus('отправляется…');
    API.sendGroup(gid, value, sticker)
      .then(() => { markOutgoingSent(node); if (seq === outSeq) chatStatus(''); })
      .catch(err => {
        const status = err && err.status;
        const msg = status === 429 ? 'Слишком много сообщений — подождите минуту'
          : status === 403 ? 'Вы больше не в этой группе'
            : 'Не отправлено — проверьте связь';
        node.classList.remove('pending');
        node.classList.add('failed');
        chatStatus(msg + ' · нажмите на сообщение, чтобы повторить', 'err');
        if (status !== 429) toast(msg, { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
      })
      .finally(() => { chatSending = Math.max(0, chatSending - 1); });
  }

  /* ================= приглашения в группу ================= */

  /*
   * Ссылка-приглашение: создатель получает её и передаёт как удобно
   * (мессенджер, бумажка на площадке). Вступить может и не-друг — в этом
   * смысл; состав по-прежнему меняет только создатель.
   * Токен в базе не хранится, поэтому ссылку показываем ровно один раз.
   */
  function createGroupInvite() {
    if (!chatThread || !chatThread.groupId) return;
    const gid = chatThread.groupId;
    API.createInvite(gid, 24).then(res => {
      const link = location.origin + location.pathname + '?join=' + res.invite.token;
      const box = $('#group-invite-note');
      if (box) {
        box.classList.add('invite-shown');
        box.innerHTML = `Ссылка на сутки, до 20 вступлений:<br><b class="invite-link">${escapeHTML(link)}</b>`;
      }
      copyText(link)
        .then(() => toast('Ссылка скопирована — отправьте её тем, кого зовёте', { icon: 'send', kind: 'ok', stack: '#toast-stack-nearby' }))
        .catch(() => toast('Ссылка готова: скопируйте её из окна', { icon: 'send', kind: 'ok', stack: '#toast-stack-nearby' }));
    }).catch(err => toast(err.message || 'Не удалось создать ссылку', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }

  /** Копирование без падений: Clipboard API есть не везде и не всегда. */
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return Promise.reject(new Error('clipboard'));
  }

  /**
   * Экран вступления по ссылке. Показываем, куда зовут, даже до входа:
   * человек должен понимать, по какой ссылке он перешёл.
   */
  function openInvite(token) {
    if (!token) return;
    $('#invite-title').textContent = 'Приглашение в группу';
    $('#invite-body').innerHTML = '<p class="chat-empty">Проверяем ссылку…</p>';
    openModal('modal-invite');
    const btn = $('#invite-join');
    btn.disabled = true;
    btn.textContent = 'Вступить в группу';
    API.inviteInfo(token).then(info => {
      const g = info.group || {};
      const who = (info.group && info.group.member_list) || [];
      $('#invite-title').textContent = g.title || 'Группа';
      const avatars = who.map(m => `<span class="inv-ava" title="@${escapeHTML(m.nick)}">${escapeHTML(m.avatar || '🐕')}</span>`).join('');
      let note = '';
      if (info.expired) note = '<p class="micro micro-tight invite-bad">Срок действия ссылки истёк — попросите новую.</p>';
      else if (info.used_up) note = '<p class="micro micro-tight invite-bad">По этой ссылке уже вступили все, кому можно — попросите новую.</p>';
      else if (!relay.owner) note = '<p class="micro micro-tight">Чтобы вступить, войдите в аккаунт — ссылка останется рабочей.</p>';
      $('#invite-body').innerHTML = `
        <p class="invite-lead">${escapeHTML(info.owner_nick || 'Создатель')} зовёт в общий чат</p>
        <p class="invite-members">${avatars}<span class="invite-count">${g.members || 0} ${walksWord(g.members || 0)}</span></p>
        ${note}`;
      const usable = info.usable && !!relay.owner;
      btn.disabled = !usable;
      if (info.usable && !relay.owner) btn.textContent = 'Войти и вступить';
    }).catch(err => {
      $('#invite-title').textContent = 'Ссылка не работает';
      $('#invite-body').innerHTML = `<p class="chat-empty">${escapeHTML(err.message || 'Ссылка недействительна или отозвана')}</p>`;
      btn.disabled = true;
    });
    btn.onclick = () => {
      if (!relay.owner) { openAccount(); return; }
      btn.disabled = true;
      API.joinInvite(token).then(res => {
        closeModal('modal-invite');
        fetchThreads();
        toast(res.already ? 'Вы уже в этой группе' : 'Вы вступили в группу', { icon: 'group', kind: 'ok', stack: '#toast-stack-nearby' });
        openGroupThread(res.group.id);
      }).catch(err => {
        toast(err.message || 'Не удалось вступить', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
        btn.disabled = false;
      });
      // адрес чистим: ссылка одноразовая по смыслу, пусть не висит в истории
      try {
        const clean = new URL(location.href);
        clean.searchParams.delete('join');
        history.replaceState(null, '', clean.pathname + (clean.search ? clean.search : '') + clean.hash);
      } catch (e) {}
    };
  }

  /** Окно состава группы: список участников и (для создателя) добавление. */
  function openGroupMembers() {
    if (!chatThread || !chatThread.groupId) return;
    const gid = chatThread.groupId;
    const box = $('#group-members');
    box.innerHTML = '<p class="group-empty-note">Загружаем состав…</p>';
    $('#group-add-wrap').classList.add('hidden');
    $('#group-owner-actions').classList.add('hidden');
    openModal('modal-group');
    Promise.all([API.group(gid), fetchGroupFriends()]).then(([res]) => {
      const g = res.group;
      const isOwner = !!g.owner;
      $('#group-title-h').textContent = g.title;
      $('#group-owner-note').textContent = isOwner
        ? 'Вы создали группу — только вы добавляете и удаляете участников. Добавлять можно только друзей.'
        : `Группу создал(а) ${g.owner_nick || 'другой участник'}. Состав меняет только он(а).`;
      box.innerHTML = (g.members || []).map(m => {
        const canRemove = isOwner && !m.owner;
        return `<div class="group-member" data-mid="${m.id}">
          <span class="gm-ava">${escapeHTML(m.avatar || '🐕')}</span>
          <span class="gm-main">
            <b>@${escapeHTML(m.nick)}${m.owner ? '<i class="gm-tag">создатель</i>' : ''}</b>
            <small>${m.pet ? escapeHTML(m.pet.name) + (m.pet.breed ? ' · ' + escapeHTML(m.pet.breed) : '') : 'без питомца'}</small>
          </span>
          ${canRemove ? `<button class="gm-remove" data-remove="${m.id}" aria-label="Убрать из группы"><svg><use href="#i-trash"/></svg></button>` : ''}
        </div>`;
      }).join('');
      $$('#group-members [data-remove]').forEach(b => b.addEventListener('click', () => {
        const id = Number(b.dataset.remove);
        const m = (g.members || []).find(x => x.id === id);
        if (!window.confirm(`Убрать @${m ? m.nick : 'участника'} из группы? Он больше не увидит переписку.`)) return;
        API.removeGroupMember(gid, id)
          .then(() => { toast('Участник убран из группы', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' }); fetchThreads(); openGroupMembers(); })
          .catch(err => toast(err.message || 'Не удалось убрать', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
      }));
      // свои настройки: у создателя — «удалить», у участника — «выйти»
      $('#group-leave').classList.toggle('hidden', isOwner);
      $('#group-delete').classList.toggle('hidden', !isOwner);
      const gRow = relay.groups.find(x => Number(x.id) === Number(gid));
      const muted = !!(gRow && gRow.muted);
      $('#group-mute').textContent = muted ? 'Включить уведомления' : 'Не беспокоить';
      $('#group-hide').textContent = (gRow && gRow.hidden) ? 'Показать в переписках' : 'Скрыть из переписок';
      if (isOwner) {
        $('#group-owner-actions').classList.remove('hidden');
        const candidates = g.friends || [];
        const addWrap = $('#group-add-wrap');
        const addBox = $('#group-add-friends');
        if (!candidates.length) {
          addWrap.classList.add('hidden');
          return;
        }
        addWrap.classList.remove('hidden');
        addBox.innerHTML = candidates.map(f => friendCheckHTML(f, false)).join('');
        bindFriendChecks('#group-add-friends');
        $('#group-add-btn').disabled = false;
      }
    }).catch(err => {
      box.innerHTML = `<p class="group-empty-note">${escapeHTML(err.message || 'Не удалось загрузить состав')}</p>`;
    });
  }

  function addGroupMembersFromModal() {
    const gid = chatThread && chatThread.groupId;
    if (!gid) return;
    const ids = checkedFriends('#group-add-friends');
    if (!ids.length) { toast('Отметьте друзей галочками', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }); return; }
    API.addGroupMembers(gid, ids)
      .then(res => {
        toast(res.added ? 'Добавлено: ' + res.added : 'Эти люди уже в группе', { icon: 'ok', kind: res.added ? 'ok' : 'warn', stack: '#toast-stack-nearby' });
        fetchThreads();
        openGroupMembers();
      })
      .catch(err => toast(err.message || 'Не удалось добавить', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }

  function openThread(threadId) {
    closeAllModals();
    chatThread = { id: threadId, peer: null, my_pet: null };
    const membersBtn = $('#btn-chat-members');
    if (membersBtn) membersBtn.classList.add('hidden');
    chatLastId = 0;
    chatSending = 0;
    chatLoadAgain = false;
    chatStatus('');
    $('#chat-log').innerHTML = '<p class="chat-empty">Загружаем переписку…</p>';
    $('#chat-sub').textContent = 'рядом';
    $('#chat-note').textContent = API.isDemo ? 'Демо-режим: переписка хранится только в этом браузере.' : 'Сообщения хранятся на сервере 90 дней. Жалоба — в меню чата.';
    $('#sticker-row').innerHTML = API.STICKERS.map(s => `<button class="sticker-btn" data-sticker="${s}">${s}</button>`).join('');
    $('#sticker-row').querySelectorAll('[data-sticker]').forEach(b => b.addEventListener('click', () => sendChat(b.dataset.sticker, true)));
    openModal('modal-chat');
    loadThread(true);
    startChatPolling();
  }

  function paintChatHeader() {
    const peer = chatThread && chatThread.peer;
    if (!peer) return;
    $('#chat-avatar').textContent = peer.avatar || '🐕';
    $('#chat-avatar').style.background = '#3C8DFF22';
    $('#chat-name').textContent = peer.name;
    $('#chat-sub').textContent = [peer.breed, peer.note].filter(Boolean).join(' · ') || 'гуляет рядом';
  }

  /*
   * Загрузка ленты. Запросы идут строго по одному: курсор «последнее id»
   * читается в момент запроса, и два параллельных запроса с одинаковым
   * курсором приносили одни и те же сообщения — в переписке появлялись
   * дубли. Если во время запроса попросили обновление, оно выполнится сразу
   * после текущего (и с уже сдвинутым курсором).
   */
  let chatLoadBusy = false;
  let chatLoadAgain = false;
  function loadThread(initial) {
    if (!chatThread) return Promise.resolve();
    if (chatLoadBusy) {
      // повтор обязателен, если пришёл запрос на полную перезагрузку ленты
      chatLoadAgain = chatLoadAgain || !!initial;
      return Promise.resolve();
    }
    chatLoadBusy = true;
    const id = chatThread.id;
    const token = relay.token;
    const after = initial ? 0 : chatLastId;
    return API.thread(id, after).then(res => {
      if (token !== relay.token) return;
      if (!chatThread || chatThread.id !== id) return;   // чат уже другой
      chatThread.peer = res.thread.peer;
      chatThread.my_pet = res.thread.my_pet;
      paintChatHeader();
      const log = $('#chat-log');
      if (initial) {
        log.innerHTML = '';
        chatLastId = 0;
        chatOldestId = 0;
        chatHasMore = !!res.has_more;
        bindHistoryScroll();
        renderHistoryButton(log, chatHasMore);
      }
      const msgs = res.messages || [];
      if (!msgs.length && initial) log.innerHTML = '<p class="chat-empty">Начните переписку: «Привет! Мы у площадки 🐾»</p>';
      if (msgs.length) {
        const ph = log.querySelector('.chat-empty');
        if (ph) ph.remove();
      }
      msgs.forEach(m => {
        chatLastId = Math.max(chatLastId, m.id);
        if (!chatOldestId) chatOldestId = m.id;
        // уже нарисовано? (ответ на отправку пришёл раньше этого запроса)
        if (log.querySelector('.msg[data-mid="' + m.id + '"]')) return;
        // своё сообщение уже нарисовано плашкой при отправке («отправляется» или
        // «не отправлено») — не дублируем его, а только снимаем пометку
        if (m.from_me) {
          const pending = pickPending(log, m.text, !!m.sticker);
          if (pending) {
            pending.dataset.mid = String(m.id);
            markOutgoingSent(pending);
            return;
          }
        }
        const el = document.createElement('div');
        el.dataset.server = '1';
        el.dataset.mid = String(m.id);
        el.className = 'msg ' + (m.from_me ? 'me' : 'them') + (m.sticker ? ' sticker' : '');
        const t = new Date(m.created_at);
        el.innerHTML = m.sticker ? m.text : `${escapeHTML(m.text)}<span class="msg-time">${timeLabel(t.getTime())}</span>`;
        log.appendChild(el);
      });
      if (msgs.length) log.scrollTop = log.scrollHeight;
      if (chatLastId) {
        // открытый диалог считается прочитанным: если он на экране и вкладка
        // активна, отметка уходит на сервер — значок гаснет и на других устройствах
        markRead(id, chatLastId);
        if (document.visibilityState === 'visible' && $('#modal-chat').classList.contains('on')) {
          const t = relay.threads.find(x => x.id === id);
          if (t) { t.last = t.last || {}; t.last.id = chatLastId; markThreadRead(t); }
          computeUnread();
        }
      }
    }).catch(err => {
      if (initial) $('#chat-log').innerHTML = `<p class="chat-empty">${escapeHTML(err.message || 'Переписка недоступна')}</p>`;
    }).finally(() => {
      chatLoadBusy = false;
      if (chatLoadAgain) {
        chatLoadAgain = false;
        if (chatThread && chatThread.id === id) loadThread(false);
      }
    });
  }

  function sendChat(text, sticker) {
    if (!chatThread) return;
    // групповой чат живёт на отдельном маршруте: общий текст, разная доставка
    if (chatThread.groupId) { sendGroupChat(text, sticker); return; }
    const value = String(text || '').trim();
    if (!value) return;
    const threadId = chatThread.id;
    // сразу рисуем сообщение: человек видит, что оно принято, до ответа сервера
    const node = paintOutgoing(value, sticker);
    node.classList.add('pending');
    node.dataset.text = value;
    node.dataset.sticker = sticker ? '1' : '';
    deliverMessage(threadId, value, sticker, node);
  }

  /** Отправка одного сообщения с повтором и понятной ошибкой. */
  function deliverMessage(threadId, value, sticker, node) {
    const seq = ++outSeq;
    chatSending += 1;
    chatStatus('отправляется…');
    API.send(threadId, value, sticker)
      .then(() => {
        markOutgoingSent(node);
        if (seq === outSeq) chatStatus('');
        // подтягиваем ответы собеседника, но не сбрасываем ленту
        if (chatThread && chatThread.id === threadId) loadThread(false);
      })
      .catch(err => {
        const status = err && err.status;
        const msg = status === 429 ? 'Слишком много сообщений — подождите минуту'
          : status === 403 ? 'Нет доступа к переписке'
            : 'Не отправлено — проверьте связь';
        markOutgoingFailed(node);
        chatStatus(msg + ' · нажмите на сообщение, чтобы повторить', 'err');
        if (status !== 429) toast(msg, { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
      })
      .finally(() => {
        chatSending = Math.max(0, chatSending - 1);
        if (chatSending === 0 && $('#chat-status') && !$('#chat-status').classList.contains('err')) chatStatus('');
      });
  }

  /* Повтор неотправленного: тап по плашке «не отправлено». */
  document.addEventListener('click', (e) => {
    const msg = e.target && e.target.closest ? e.target.closest('.msg.failed') : null;
    if (!msg || !chatThread) return;
    const text = msg.dataset.text || '';
    const sticker = !!msg.dataset.sticker;
    msg.classList.remove('failed');
    msg.classList.add('pending');
    const t = msg.querySelector('.msg-time');
    if (t) t.textContent = shortTime() + ' · отправляется';
    chatStatus('отправляется…');
    if (chatThread.groupId) {
      const gid = chatThread.groupId;
      API.sendGroup(gid, text, sticker)
        .then(() => { markOutgoingSent(msg); chatStatus(''); })
        .catch(() => { msg.classList.remove('pending'); msg.classList.add('failed'); chatStatus('Не отправлено — проверьте связь', 'err'); })
        .finally(() => { chatSending = Math.max(0, chatSending - 1); });
      chatSending += 1;
      return;
    }
    deliverMessage(chatThread.id, text, sticker, msg);
  });

  function startChatPolling() {
    stopChatPolling();
    relay.chatTimer = setInterval(() => {
      if (!$('#modal-chat').classList.contains('on')) { stopChatPolling(); return; }
      if (chatThread && chatThread.groupId) loadGroup(false);
      else loadThread(false);
    }, 3000);
  }
  function stopChatPolling() {
    if (relay.chatTimer) clearInterval(relay.chatTimer);
    relay.chatTimer = null;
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
    const data = { type: 'tail-message', thread_id: item.thread_id, url: location.pathname + '#' + 'nearby', tag: 'tail-msg-' + item.thread_id };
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
      icon: item.group_id ? 'group' : 'send', kind: 'ok', stack, time: 8000,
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
        const chatOpen = chatThread && (
          (item.group_id && chatThread.groupId === item.group_id)
          || (!item.group_id && chatThread.id === item.thread_id)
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
        if (document.querySelector('#modal-chat.on')) keepInView();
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
    if (!chatThread) { toast('Откройте переписку, чтобы написать', { icon: 'send', kind: 'warn', stack: '#toast-stack-nearby' }); return; }
    input.value = '';
    sendChat(val, false);
    input.focus();   // клавиатура не должна закрываться после отправки
  });
  $('#btn-threads').addEventListener('click', openThreads);
  $('#btn-group-new').addEventListener('click', openGroupNew);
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
  $('#group-rename').addEventListener('click', () => {
    if (!chatThread || !chatThread.groupId) return;
    const cur = $('#group-title-h').textContent;
    const title = (window.prompt('Новое название группы', cur) || '').trim();
    if (!title || title === cur) return;
    API.renameGroup(chatThread.groupId, title)
      .then(() => { $('#group-title-h').textContent = title; chatThread.peer.name = title; $('#chat-name').textContent = title; fetchThreads(); toast('Название обновлено', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' }); })
      .catch(err => toast(err.message || 'Не удалось переименовать', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  });
  /** «Не беспокоить»: тишина на 8 часов — самый частый случай (вечер, работа). */
  $('#group-mute').addEventListener('click', () => {
    if (!chatThread || !chatThread.groupId) return;
    const gid = chatThread.groupId;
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
    if (!chatThread || !chatThread.groupId) return;
    const gid = chatThread.groupId;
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
    if (!chatThread || !chatThread.groupId) return;
    const gid = chatThread.groupId;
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
        chatThread = null;
        stopChatPolling();
        fetchThreads();
        toast('Вы вышли из группы', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' });
      })
      .catch(err => toast(err.message || 'Не удалось выйти из группы', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }

  $('#group-delete').addEventListener('click', () => {
    if (!chatThread || !chatThread.groupId) return;
    if (!window.confirm('Удалить группу? Переписка исчезнет у всех участников.')) return;
    const gid = chatThread.groupId;
    API.deleteGroup(gid)
      .then(() => {
        closeModal('modal-group'); closeModal('modal-chat');
        chatThread = null; stopChatPolling();
        fetchThreads();
        toast('Группа удалена', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' });
      })
      .catch(err => toast(err.message || 'Не удалось удалить группу', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  });
  $('#btn-chat-menu').addEventListener('click', () => {
    if (!chatThread) return;
    // в группе нет «одного собеседника»: жалоба и блокировка адресные,
    // поэтому оставляем только «вы пишете как» и убираем остальное
    $$('#modal-chat-menu [data-report], #chat-block').forEach(el => el.classList.toggle('hidden', !!chatThread.groupId));
    const mine = chatThread.my_pet;
    if (mine) $('#chat-my-side-name').textContent = `${mine.avatar || '🐕'} ${mine.name}`;
    else if (chatThread.groupId) $('#chat-my-side-name').textContent = `${(relay.pets[0] && relay.pets[0].avatar) || '🐕'} ${(relay.pets[0] && relay.pets[0].name) || 'вы'}`;
    openModal('modal-chat-menu');
  });
  $$('#modal-chat-menu [data-report]').forEach(b => b.addEventListener('click', () => {
    const reason = b.dataset.report;
    if (!chatThread) return;
    API.report(chatThread.id, reason)
      .then(res => { closeModal('modal-chat-menu'); toast(res.text || 'Жалоба отправлена', { icon: 'shield', kind: 'ok', stack: '#toast-stack-nearby' }); })
      .catch(err => toast(err.message || 'Не удалось отправить жалобу', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }));
  $('#chat-my-side').addEventListener('click', () => {
    closeModal('modal-chat-menu');
    openAccount();
  });
  $('#chat-block').addEventListener('click', () => {
    if (!chatThread || !chatThread.peer) return;
    const peerId = chatThread.peer.id;
    if (!window.confirm(`Заблокировать ${chatThread.peer.name}? Переписка закроется и перестанет открываться.`)) return;
    API.block(peerId)
      .then(() => {
        closeModal('modal-chat-menu');
        closeModal('modal-chat');
        chatThread = null;
        stopChatPolling();
        fetchThreads();
        toast('Питомец заблокирован, переписка скрыта', { icon: 'lock', kind: 'ok', stack: '#toast-stack-nearby' });
      })
      .catch(err => toast(err.message || 'Не удалось', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  });
  window.addEventListener('tail:chat', () => { if ($('#modal-chat').classList.contains('on')) loadThread(false); });

  function escapeHTML(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ---------------- здоровье ---------------- */
  function petSwitchHTML() {
    return S.pets.map(pet => `<button class="pet-pill ${pet.id === S.petId ? 'active' : ''}" data-pet="${pet.id}" role="tab">
        <i>${pet.avatar}</i>
        <span>${pet.name}<small>${pet.walks.length ? pet.walks.length + ' ' + walksWord(pet.walks.length) : 'нет прогулок'}</small></span>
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
        <div class="r-main"><b>${r.title}</b>${label}</div>
        <button class="r-done" data-done="${r.id}" aria-label="Отметить выполненным"><svg><use href="#i-check"/></svg></button>
      </div>`;
    }).join('');
    $$('#reminder-list [data-done]').forEach(b => b.addEventListener('click', () => completeReminder(b.dataset.done)));

    $('#vaccine-list').innerHTML = S.vaccines.map(v => `
      <div class="vaccine">
        <svg><use href="#i-${v.valid ? 'check' : 'warn'}"/></svg>
        <b>${v.name}</b>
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
    toast(`<b>Только для вас.</b> ${S.pet.note}`, { icon: 'lock', time: 5200, stack: '#toast-stack-health' });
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
        <span class="i-ava">${pet.avatar}</span>
        <span class="i-main"><b>${pet.name}</b><small>${pet.breed} · ${pet.walks.length ? pet.walks.length + ' ' + walksWord(pet.walks.length) : 'прогулок пока нет'}</small></span>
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
        <span class="t-emoji">${t.icon}</span>
        <span class="t-main"><b>${t.name}</b><small>${t.summary}</small></span>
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
      <div class="tox-hero"><span>${t.icon}</span><p>${t.summary}</p></div>
      <h3>Симптомы</h3>
      <div class="tox-symptoms">${t.symptoms.map(s => `<span>${s}</span>`).join('')}</div>
      <div class="firstaid-box"><h3 style="margin-top:0">Что делать</h3><p>${t.firstAid}</p></div>
      <div class="dose">⚠️ Опасная доза: ${t.dangerDose}</div>`;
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
        <div class="place-row"><svg><use href="#i-pin"/></svg><div><b>${p.address}</b><small>${p.metro || (p.src === 'osm' || (p.city && p.city !== 'moscow') ? (p.cityName || cityName()) : (PLACE.district || 'район рядом'))}</small></div></div>
        <div class="place-row"><svg><use href="#i-clock"/></svg><div><b>${p.open || 'уточняется'}</b><small>часы работы</small></div></div>
        ${p._d != null ? `<div class="place-row"><svg><use href="#i-pin"/></svg><div><b>${distLabel(p._d)}</b><small>примерно, по прямой от вас</small></div></div>` : ''}
        ${p.phone ? `<div class="place-row"><svg><use href="#i-phone"/></svg><div><b>${p.phone}</b><small>телефон</small></div></div>` : ''}
        ${kind === 'dogpark' ? `<div class="place-row"><svg><use href="#i-shield"/></svg><div><b>${p.fenced ? 'Огороженная площадка' : 'Открытая зона'}</b><small>${p.lighting ? 'есть освещение' : 'без освещения'}${p.size ? ' · ' + p.size : ''}</small></div></div>` : ''}
        ${p.note ? `<p class="place-note">${p.note}</p>` : ''}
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
          <b>${c.name}</b><small>${c.region || ''}</small>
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
  function flushQueue() {
    const q = S.hazards.filter(h => h.queued);
    if (!q.length) return;
    q.forEach(h => delete h.queued);
    store.save(); syncMap();
    toast(`Синхронизировано меток: ${q.length}`, { icon: 'cloud', kind: 'ok', stack: '#toast-stack', time: 3400 });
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
  function applyViewport() {
    const m = viewportMetrics();
    if (!m) return false;
    const root = document.documentElement;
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
   * Подписи вкладок. Пять колонок на узком экране — «Справочник» длиннее
   * своей колонки на пару пикселей, и раньше он либо обрезался, либо вылезал
   * за экран. Ужимаем подпись по ширине колонки (не больше 10%), чтобы
   * ничего не обрезалось и не наезжало друг на друга.
   */
  function fitTabLabels() {
    $$('.tab-label').forEach((el) => {
      el.classList.remove('fit');
      el.style.removeProperty('--fit');
      const avail = el.parentElement.clientWidth - 2;
      const width = el.getBoundingClientRect().width;
      if (!avail || !width || width <= avail) return;
      const scale = Math.max(0.9, Math.round((avail / width) * 1000) / 1000);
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
    map.setData({ hazards: liveHazards().filter(h => !h.queued), places: mapPlaces(), vets: mapVets(), dogs: [], user: USER });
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
    if (hash && ['map', 'walk', 'nearby', 'health', 'guide'].includes(hash)) goto(hash);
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
    // ссылка-приглашение: экран вступления показываем в любом случае —
    // человек должен видеть, куда его зовут, даже до входа
    const joinToken = new URLSearchParams(location.search).get('join');
    if (joinToken) waitForOwner().then(() => openInvite(joinToken));
    const openParam = new URLSearchParams(location.search).get('open');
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
    if (new URLSearchParams(location.search).get('open') === 'alerts') {
      try {
        const clean = new URL(location.href);
        clean.searchParams.delete('open');
        history.replaceState(null, '', clean.pathname + (clean.search ? clean.search : '') + clean.hash);
      } catch (e) {}
      waitForOwner().then(() => openAlerts());
    }
  }
  function SERVICE_USER() { return { lat: USER.lat, lng: USER.lng }; }

  // клик по уведомлению из service worker: открыть нужный диалог
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', e => {
      const d = e.data || {};
      if (d.type === 'tail-open-thread' && d.thread_id && relay.owner) {
        setTimeout(() => openThread(Number(d.thread_id)), 120);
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
        const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
        reg.update().catch(() => {});
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (window.__swReloading) return;
          window.__swReloading = true;
          // новый SW взял управление — показываем актуальную версию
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
    openAccount, openThreads, openThread, openGroupThread, openGroupNew, openGroupMembers, openInvite, startChatWith, fetchNearby, fetchThreads, refreshAccountMe, renderNearby,
    // модалки и экраны
    openModal, closeModal, closeAllModals, get screen() { return currentScreen; },
    // утилиты
    $, $$, escapeHTML, plural: walksWord, regionOsmPlaces, cityName,
    // вход/выход и питомцы
    logoutAccount, renderAccount, updateAccountHint, adoptServerPets,
    // уведомления и непрочитанные
    pollInbox, renderThreadBadge, pushPermission, enableBackgroundChecks, notifyMessage,
    openAlerts, fetchAlerts, alerts,
  };
})();
