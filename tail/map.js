/* «Хвост Рядом» — движок демо-карты района (canvas, без внешних тайлов) */
(function () {
  'use strict';
  const D = window.TAIL_DATA;
  const B = D.BBOX;

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function metersBetween(lat1, lng1, lat2, lng2) {
    const R = 6371000, toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad, dLng = (lng2 - lng1) * toRad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  /* --- река: ломаная Москвы-реки в координатах района --- */
  const RIVER = [
    [55.7195, 37.5665], [55.7230, 37.5700], [55.7268, 37.5738], [55.7295, 37.5768], [55.7322, 37.5792],
    [55.7350, 37.5836], [55.7376, 37.5880], [55.7402, 37.5906], [55.7440, 37.5950], [55.7480, 37.6005]
  ];
  function distToRiver(lat, lng) {
    let best = Infinity;
    for (let i = 0; i < RIVER.length - 1; i++) {
      const a = RIVER[i], b = RIVER[i + 1];
      const ax = a[1] * 84000, ay = a[0] * 111000;
      const bx = b[1] * 84000, by = b[0] * 111000;
      const px = lng * 84000, py = lat * 111000;
      const dx = bx - ax, dy = by - ay;
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
      const cx = ax + dx * t, cy = ay + dy * t;
      best = Math.min(best, Math.hypot(px - cx, py - cy));
    }
    return best;
  }

  const GEN = {
    latTop: B.latTop + 0.052, latBottom: B.latBottom - 0.052,
    lngLeft: B.lngLeft - 0.072, lngRight: B.lngRight + 0.072
  };

  /* Схема района рисуется только для Москвы: кварталы, река и парки зашиты
     в координатах Хамовников. Для других городов схема была бы вымыслом —
     там сразу показываем подложку OSM, а при её отсутствии простую сетку. */
  const isMoscow = (lat, lng) => lat > 55.45 && lat < 56.05 && lng > 37.1 && lng < 38.0;

  /* Заглушка вместо схемы чужого города: сетка улиц без привязки к месту,
     честно подписанная как схема, а не карта. */
  function drawGrid(ctx, w, h, view) {
    ctx.fillStyle = '#EFEBE0';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(21,36,29,.07)';
    ctx.lineWidth = 1;
    const step = Math.max(28, 64 * (view.zoom || 1));
    for (let x = ((w / 2) % step) - step; x < w + step; x += step) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (let y = ((h / 2) % step) - step; y < h + step; y += step) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    ctx.fillStyle = 'rgba(123,135,127,.55)';
    ctx.font = '600 11px ' + EMOJI_FONT;
    ctx.textAlign = 'center';
    ctx.fillText('Схема без привязки к адресу — включите интернет для карты', w / 2, h - 16);
    ctx.textAlign = 'left';
  }

  const CITY = (() => {
    const rnd = mulberry32(1987);
    const blocks = [];
    const parks = D.PLACES.filter(p => p.type === 'park').map(p => ({ lat: p.lat, lng: p.lng, r: 105, name: p.name }));
    const latStep = 0.00058, lngStep = 0.00074;
    for (let lat = GEN.latBottom; lat < GEN.latTop; lat += latStep) {
      for (let lng = GEN.lngLeft; lng < GEN.lngRight; lng += lngStep) {
        const cLat = lat + latStep / 2, cLng = lng + lngStep / 2;
        if (distToRiver(cLat, cLng) < 82) continue;
        if (parks.some(p => metersBetween(p.lat, p.lng, cLat, cLng) < p.r + 62)) continue;
        const ins = 0.00005 + rnd() * 0.00005;
        const big = rnd() > 0.72;
        const lat2 = big ? lat + latStep * 2 - ins : lat + latStep - ins;
        const lng2 = big && rnd() > 0.5 ? lng + lngStep * 2 - ins : lng + lngStep - ins;
        if (lat2 > GEN.latTop || lng2 > GEN.lngRight) continue;
        if (big && distToRiver(lat2, lng2) < 82) continue;
        blocks.push({
          lat: lat + ins, lng: lng + ins, lat2, lng2,
          tone: Math.floor(rnd() * 4), wide: rnd() > 0.72
        });
      }
    }
    return { blocks, parks, latStep, lngStep };
  })();

  function lngToWorldX(lng) { return (lng + 180) / 360; }
  function latToWorldY(lat) {
    const s = Math.sin(Math.max(-85.05, Math.min(85.05, lat)) * Math.PI / 180);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  }
  function worldXToLng(x) { return x * 360 - 180; }
  function worldYToLat(y) {
    const n = Math.PI - 2 * Math.PI * y;
    return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }

  /* Провайдеры подложки.
     hosts — несколько независимых серверов тайлов: если один недоступен (оператор,
     блокировка, лимит), берём следующий. url принимает индекс хоста. */
  const TILES = {
    MAX_ZOOM: 18,
    MIN_ZOOM: 3,
    providers: {
      osm: {
        id: 'osm', name: 'OpenStreetMap', free: true,
        attribution: '© OpenStreetMap contributors',
        note: 'открытые данные OSM, без ключа и регистрации',
        hosts: [
          'https://tile.openstreetmap.org',
          'https://a.tile.openstreetmap.fr/osmfr',
          'https://tile.openstreetmap.de'
        ],
        url: (z, x, y, host) => `${host || 'https://tile.openstreetmap.org'}/${z}/${x}/${y}.png`
      }
    }
  };

  const TONES = ['#E5DFCE', '#E0D9C6', '#EAE4D4', '#DDD5C1'];
  const EMOJI_FONT = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';

  class MapView {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = Object.assign({ interactive: true, pins: true, scale: 'bottom-right' }, opts || {});
      this.center = { lat: (B.latTop + B.latBottom) / 2, lng: (B.lngLeft + B.lngRight) / 2 };
      this.zoom = 2;
      this.markers = [];
      this.layers = { hazards: true, places: true, vets: true, dogs: false };
      this.placeFilter = 'all';
      this.user = { lat: 55.7353, lng: 37.5838 };
      this.route = null;
      this.follow = false;
      this.active = true;
      this.selected = null;
      this.onMarker = null;
      this.onBackground = null;
      // «карта сдвинулась/приблизилась»: нужно экрану выбора точки, где
      // булавка стоит в центре, а координаты читаются из-под неё
      this.onMoved = null;
      this.hazards = []; this.places = []; this.vets = []; this.dogs = []; this.selectedId = null;
      this._raf = null;
      this._t = 0;
      this.tileCanvas = this.opts.tilesCanvas || null;
      this.tiles = null;
      this._bindInteraction();
      this.resize();
      this.fit();
    }

    /* подключить/отключить слой реальной карты */
    setTiles(provider, apiKey) {
      this.tiles = provider ? Object.assign({ apiKey: apiKey || '' }, provider) : null;
      if (this.tiles) {
        if (!this.tileCanvas) {
          this.tileCanvas = document.createElement('canvas');
          this.tileCanvas.className = 'tile-layer';
          this.tileCanvas.style.zIndex = '0';
          this.canvas.style.position = this.canvas.style.position || 'absolute';
          this.canvas.style.zIndex = '1';
          this.canvas.parentElement.insertBefore(this.tileCanvas, this.canvas);
          new ResizeObserver(() => this.resizeTiles()).observe(this.canvas.parentElement);
          this.canvas.parentElement.appendChild(this.canvas); // canvas поверх тайлов
        }
        if (!this._tileRO) this._tileRO = true;
        this._tileCache = new Map();
        this.tilesHost = 0;
        this.tileStats = { ok: 0, err: 0, host: 0 };
        this._tileFailShown = false;
        clearTimeout(this._retryTimer);
        this.tilesScale = 1;
        const lat0 = this.center.lat * Math.PI / 180;
        // стартовый зум: чтобы район ~ 1.4 км занимал экран
        // зум подбирается так, чтобы район совпадал по масштабу со схемой при zoom = 0.95
        this.tilesZoom = Math.max(13, Math.min(17, Math.round(Math.log2(65536 * (this.zoom || 0.95)))));
        this.resizeTiles();
      } else if (this.tileCanvas) {
        this.tileCanvas.style.display = 'none';
        this._tileCache = new Map();
      }
      this.draw();
      return !!this.tiles;
    }

    resizeTiles() {
      if (!this.tileCanvas) return;
      const r = this.canvas.parentElement.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.tileW = Math.max(1, Math.round(r.width));
      this.tileH = Math.max(1, Math.round(r.height));
      this.tileCanvas.width = Math.round(this.tileW * dpr);
      this.tileCanvas.height = Math.round(this.tileH * dpr);
      this.tileCanvas.style.cssText = `position:absolute;inset:0;width:100%;height:100%;display:block;`;
      this._tileDpr = dpr;
      this._tileSig = '';
      this.drawTiles();
    }

    drawTiles() {
      if (!this.tiles || !this.tileCanvas || !this.tileW) return;
      if (!this.center || !isFinite(this.center.lat) || !isFinite(this.center.lng)) return;
      const target = Math.max(TILES.MIN_ZOOM, Math.min(TILES.MAX_ZOOM, Math.round(Math.log2(Math.max(0.01, this.zoom) * 65536))));
      if (target !== this.tilesZoom) { this.tilesZoom = target; this._tileSig = ''; }
      const z = this.tileZoom();
      const sig = [z, this.center.lat.toFixed(6), this.center.lng.toFixed(6), this.tileW, this.tileH, this.tiles.id].join('|');
      if (sig === this._tileSig) return;
      this._tileSig = sig;
      const ctx = this.tileCanvas.getContext('2d');
      const dpr = this._tileDpr || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, this.tileW, this.tileH);
      ctx.fillStyle = '#eef1f4';
      ctx.fillRect(0, 0, this.tileW, this.tileH);
      const n = Math.pow(2, z);
      const S = this.tileScale();                        // пикселей на мир
      const wx = lngToWorldX(this.center.lng) * S;        // центр карты в пикселях мира
      const wy = latToWorldY(this.center.lat) * S;
      const size = 256 * (this.tilesScale || 1);
      const x0 = Math.floor((wx - this.tileW / 2) / size), x1 = Math.floor((wx + this.tileW / 2) / size);
      const y0 = Math.floor((wy - this.tileH / 2) / size), y1 = Math.floor((wy + this.tileH / 2) / size);
      // защита от «миллиона тайлов», если масштаб посчитан неверно
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 400) return;
      // подгружаем на 1 тайл шире вьюпорта, чтобы при сдвиге не было дыр
      for (let tx = x0 - 1; tx <= x1 + 1; tx++) {
        for (let ty = y0 - 1; ty <= y1 + 1; ty++) {
          if (ty < 0 || ty >= n) continue;
          if (tx >= x0 && tx <= x1 && ty >= y0 && ty <= y1) continue;
          const X = ((tx % n) + n) % n;
          this.prefetchTile(this.tiles, z, X, ty);
        }
      }
      for (let tx = x0; tx <= x1; tx++) {
        for (let ty = y0; ty <= y1; ty++) {
          if (ty < 0 || ty >= n) continue;
          const X = ((tx % n) + n) % n;
          const left = this.tileW / 2 + tx * size - wx;
          const top = this.tileH / 2 + ty * size - wy;
          this.loadTile(ctx, this.tiles, z, X, ty, left, top, size);
        }
      }
    }

    loadTile(ctx, provider, z, tx, ty, left, top, sizeArg) {
      const hostIdx = provider.hosts ? (this.tilesHost || 0) : 0;
      const key = `${provider.id}/${hostIdx}/${z}/${tx}/${ty}`;
      const size = sizeArg || 256 * (this.tilesScale || 1);
      const paint = img => {
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(img, left, top, size, size);
      };
      const cached = this._tileCache.get(key);
      const entry = cached || { img: null, host: this.tilesHost || 0 };
      if (entry.img && entry.img.complete && entry.img.naturalWidth) { paint(entry.img); return; }
      if (entry.err) return;
      if (entry.loading) return;
      const img = new Image();
      entry.img = img;                 // важно: картинка должна лежать в кэше, иначе перерисовка рисует пустоту
      entry.loading = true;
      this._tileCache.set(key, entry);
      img.decoding = 'async';
      img.onload = () => {
        entry.ok = true;
        entry.loading = false;
        if (this._tileFailShown) { this._tileFailShown = false; if (this.onTileOk) this.onTileOk(); }
        this.reportTile(provider, true, entry.host);
        if (this._pendingTileDraw) return;
        this._pendingTileDraw = true;
        // пачка догрузок → одна перерисовка кадра
        requestAnimationFrame(() => {
          this._pendingTileDraw = false;
          this._tileSig = '';
          this.drawTiles();
        });
      };
      img.onerror = () => {
        entry.err = true; entry.loading = false;
        this.reportTile(provider, false);
        // этот сервер не отвечает — переключаемся на следующий и перерисовываем один раз
        const hosts = provider.hosts || [];
        const next = (this.tilesHost || 0) + 1;
        if (next < hosts.length) {
          this.tilesHost = next;
          this._tileCache = new Map();
          this._tileSig = '';
          this.drawTiles();
        } else if (!this._tileFailShown) {
          this._tileFailShown = true;
          if (this.onTileError) this.onTileError(provider);
        }
        // сеть могла моргнуть: раз в 20 секунд пробуем снова с первого сервера
        clearTimeout(this._retryTimer);
        this._retryTimer = setTimeout(() => {
          this.tilesHost = 0; this._tileCache = new Map(); this._tileSig = '';
          this._tileFailShown = false;
          this.drawTiles();
        }, 20000);
      };
      let url;
      try { url = provider.url(z, tx, ty, provider.hosts ? provider.hosts[hostIdx] : provider.apiKey); } catch { url = null; }
      if (!url) { this._tileCache.set(key, { err: true }); return; }
      img.src = url;
      // ограничим кэш
      if (this._tileCache.size > 420) {
        const first = this._tileCache.keys().next().value;
        this._tileCache.delete(first);
      }
    }

    /* счётчики для панели «состояние карты» */
    reportTile(provider, ok, host) {
      if (!this.tileStats) this.tileStats = { ok: 0, err: 0, host: 0, last: '' };
      const st = this.tileStats;
      if (ok) { st.ok++; st.host = this.tilesHost || 0; }
      else st.err++;
      if (this.onTileStats) this.onTileStats(st);
    }

    prefetchTile(provider, z, tx, ty) {
      const hostIdx = provider.hosts ? (this.tilesHost || 0) : 0;
      const key = `${provider.id}/${hostIdx}/${z}/${tx}/${ty}`;
      if (this._tileCache.has(key)) return;
      let url = null;
      const img = new Image();
      const entry = { img, loading: true, host: 0 };
      img.onload = () => { entry.ok = true; entry.loading = false; };
      img.onerror = () => { entry.err = true; entry.loading = false; };
      try { url = provider.url(z, tx, ty, provider.hosts ? provider.hosts[hostIdx] : provider.apiKey); } catch (e) { return; }
      if (!url) return;
      img.src = url;
      this._tileCache.set(key, entry);
      if (this._tileCache.size > 700) this._tileCache.delete(this._tileCache.keys().next().value);
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      const parent = this.canvas.parentElement ? this.canvas.parentElement.getBoundingClientRect() : rect;
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      let w = Math.round(rect.width || parent.width || 0);
      let h = Math.round(rect.height || parent.height || 0);
      if (!w) w = Math.round(window.innerWidth || 390);
      if (!h) h = Math.round(window.innerHeight || 700);
      this.misfit = !rect.width || !rect.height;   /* контейнер схлопнулся — показать фолбэк */
      w = Math.max(1, w); h = Math.max(1, h);
      this.w = w; this.h = h; this.dpr = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.draw();
    }

    fit() {
      const wM = metersBetween(this.center.lat, B.lngLeft, this.center.lat, B.lngRight);
      const hM = metersBetween(B.latBottom, this.center.lng, B.latTop, this.center.lng);
      this.center = { lat: (B.latTop + B.latBottom) / 2, lng: (B.lngLeft + B.lngRight) / 2 };
      this.zoom = Math.min((this.w - 24) / wM, (this.h - 24) / hM);
    }

    project(lat, lng) {
      if (this.tiles) {
        const z = this.tileZoom(), s = 256 * Math.pow(2, z);
        return {
          x: this.w / 2 + (lngToWorldX(lng) - lngToWorldX(this.center.lng)) * s,
          y: this.h / 2 + (latToWorldY(lat) - latToWorldY(this.center.lat)) * s
        };
      }
      const dx = (lng - this.center.lng) * 111320 * Math.cos(this.center.lat * Math.PI / 180);
      const dy = (lat - this.center.lat) * 110540;
      return { x: this.w / 2 + dx * this.zoom, y: this.h / 2 - dy * this.zoom };
    }
    unproject(x, y) {
      if (this.tiles) {
        const z = this.tileZoom(), s = 256 * Math.pow(2, z);
        return {
          lng: worldXToLng(lngToWorldX(this.center.lng) + (x - this.w / 2) / s),
          lat: worldYToLat(latToWorldY(this.center.lat) + (y - this.h / 2) / s)
        };
      }
      const dx = (x - this.w / 2) / this.zoom, dy = -(y - this.h / 2) / this.zoom;
      return {
        lng: this.center.lng + dx / (111320 * Math.cos(this.center.lat * Math.PI / 180)),
        lat: this.center.lat + dy / 110540
      };
    }
    /* пикселей на мировую единицу (1 = весь мир) для текущего зума тайлов */
    tileScale() {
      return 256 * Math.pow(2, this.tileZoom()) * (this.tilesScale || 1);
    }
    /* целочисленный зум тайлов; плавный зум даёт пиксельный масштаб слоя */
    tileZoom() {
      if (!this.tiles) return 16;
      return Math.max(TILES.MIN_ZOOM, Math.min(TILES.MAX_ZOOM, Number(this.tilesZoom) || 16));
    }
    setTilesZoom(z) {
      if (!this.tiles) return;
      this.tilesZoom = Math.max(TILES.MIN_ZOOM, Math.min(TILES.MAX_ZOOM, Math.round(z)));
      this.tilesScale = 1;
      this._tileSig = '';
      if (this.tileCanvas) {
        this.tileCanvas.style.transform = 'none';
        this.tileCanvas.style.display = 'block';
      }
      this.drawTiles();
      this.draw();
    }
    metersPerPixel() {
      if (!this.tiles) return 1 / this.zoom;
      const lat = this.center.lat * Math.PI / 180;
      return 156543.03392 * Math.cos(lat) / Math.pow(2, this.tileZoom());
    }
    zoomAt(px, py, factor) {
      const before = this.unproject(px, py);
      this.zoom = Math.max(this.tiles ? 0.05 : 0.45, Math.min(this.tiles ? Math.pow(2, TILES.MAX_ZOOM - 16.2) : 14, this.zoom * factor));
      const after = this.unproject(px, py);
      this.center.lat += before.lat - after.lat;
      this.center.lng += before.lng - after.lng;
    }
    centerOn(lat, lng, zoom) {
      this.center = { lat, lng };
      if (zoom) this.zoom = zoom;
      this.draw();
    }
    fitBounds(points, pad) {
      if (!points || !points.length) return;
      const lats = points.map(p => p[0]), lngs = points.map(p => p[1]);
      const minLat = Math.min(...lats), maxLat = Math.max(...lats);
      const minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
      this.center = { lat: (minLat + maxLat) / 2, lng: (minLng + maxLng) / 2 };
      const wM = Math.max(60, metersBetween(this.center.lat, minLng, this.center.lat, maxLng));
      const hM = Math.max(60, metersBetween(minLat, this.center.lng, maxLat, this.center.lng));
      const p = pad || 26;
      if (this.tiles) {
        // подбираем «зум» тайлов, при котором трек помещается в кадр
        let z = TILES.MAX_ZOOM;
        while (z > 3) {
          const s = 256 * Math.pow(2, z);
          const px = Math.abs(lngToWorldX(maxLng) - lngToWorldX(minLng)) * s;
          const py = Math.abs(latToWorldY(maxLat) - latToWorldY(minLat)) * s;
          if (px <= this.w - p * 2 && py <= this.h - p * 2) break;
          z--;
        }
        this.zoom = Math.pow(2, z) / 65536;
        this.tilesZoom = z;
        this._tileZoomInit = true;
      } else {
        // без тайлов: держим в кадре ~1,6 км вокруг центра, чтобы влезли значки мест
      const halfM = 800;
      this.zoom = Math.min((this.w / 2) / halfM, (this.h / 2) / halfM * 1.1);
      void wM; void hM;
      }
      this.follow = false;
      this.draw();
    }
    flyTo(lat, lng, zoom) {
      this.center = { lat, lng };
      if (zoom) this.zoom = zoom;
      this.follow = false;
      this.draw();
    }

    setData({ hazards, places, vets, dogs, selected, user, route, follow } = {}) {
      // не переданное поле не затирает уже загруженные данные (иначе значки мест исчезают)
      if (Array.isArray(hazards)) this.hazards = hazards;
      /* клиники — часть общего слоя значков (тип vet) */
      if (Array.isArray(places) || Array.isArray(vets)) this.places = (places || []).concat(vets || []);
      this.vets = [];
      if (Array.isArray(dogs)) this.dogs = dogs;
      this.selectedId = selected || null;
      if (user && isFinite(user.lat) && isFinite(user.lng)) this.user = { lat: +user.lat, lng: +user.lng };
      this.route = route || null;
      if (typeof follow === 'boolean') this.follow = follow;
      if (this.follow && isFinite(this.user.lat) && isFinite(this.user.lng)) {
        this.center = { lat: +this.user.lat, lng: +this.user.lng };
        this.zoom = Math.max(this.zoom, 2.6);
      }
      this.draw();
    }

    setLayers(layers) { Object.assign(this.layers, layers); this.draw(); }

    /* фильтр значков: all | vet | shop | grooming | park | water | metro */
    setPlaceFilter(f) { this.placeFilter = f || 'all'; this.draw(); }

    _bindInteraction() {
      const c = this.canvas;
      const pts = new Map();
      let last = null, moved = 0, pinchStart = null;
      c.addEventListener('pointerdown', e => {
        if (!this.opts.interactive) return;
        c.setPointerCapture(e.pointerId);
        pts.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
        last = { x: e.offsetX, y: e.offsetY };
        moved = 0;
        if (pts.size === 2) {
          const [a, b] = [...pts.values()];
          pinchStart = { d: Math.hypot(a.x - b.x, a.y - b.y), z: this.zoom };
        }
      });
      c.addEventListener('pointermove', e => {
        if (!pts.has(e.pointerId)) return;
        pts.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
        if (pts.size === 2 && pinchStart) {
          const [a, b] = [...pts.values()];
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          const target = Math.max(this.tiles ? 0.05 : 0.45, Math.min(this.tiles ? Math.pow(2, TILES.MAX_ZOOM - 16.2) : 14, pinchStart.z * (d / (pinchStart.d || 1))));
          this.zoomAt(mid.x, mid.y, target / this.zoom);
          this.draw();
        } else if (last) {
          const dx = e.offsetX - last.x, dy = e.offsetY - last.y;
          moved += Math.abs(dx) + Math.abs(dy);
          const a = this.unproject(this.w / 2 - dx, this.h / 2 - dy);
          this.center = { lat: a.lat, lng: a.lng };
          this.follow = false;
          last = { x: e.offsetX, y: e.offsetY };
          this.draw();
        }
      });
      const up = e => {
        if (!pts.has(e.pointerId)) return;
        pts.delete(e.pointerId);
        if (pts.size < 2) pinchStart = null;
        if (pts.size === 0) {
          last = null;
          if (moved < 8) this._tap(e.offsetX, e.offsetY);
        }
      };
      c.addEventListener('pointerup', up);
      c.addEventListener('pointercancel', up);
      c.addEventListener('wheel', e => {
        if (!this.opts.interactive) return;
        e.preventDefault();
        this.zoomAt(e.offsetX, e.offsetY, e.deltaY < 0 ? 1.12 : 0.9);
        this.draw();
      }, { passive: false });
    }

    _tap(x, y) {
      let best = null, bestD = 26;
      this.markers.forEach(m => {
        const d = Math.hypot(m.x - x, m.y - y);
        if (d < bestD) { bestD = d; best = m; }
      });
      if (best) {
        if (this.onMarker) this.onMarker(best);
      } else if (this.onBackground) this.onBackground();
    }

    start() {
      if (this._raf) return;
      const loop = t => {
        this._t = t;
        if (!this._last || t - this._last > 45) { this._last = t; this.draw(); }
        this._raf = this.active ? requestAnimationFrame(loop) : null;
      };
      this._raf = requestAnimationFrame(loop);
    }
    stop() { if (this._raf) cancelAnimationFrame(this._raf); this._raf = null; }

    draw() {
      const { ctx, w, h, dpr } = this;
      if (this.onMoved) this.onMoved(this.center, this.zoom);
      if (!ctx || !w) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      this.markers = [];
      if (this.tiles) {
        if (this.tileCanvas) this.drawTiles();
      } else {
        drawBase(ctx, w, h, this);
      }
      if (this.route) this._drawRoute();
      if (this.layers.dogs && this.dogs.length) this._drawDogs();
      if (this.opts.pins) {
        if (this.layers.hazards) this._drawHazards();
        if (this.layers.places) this._drawPlaces();
      }
      this._drawUser();
      if (this.opts.scale) this._drawScale();
    }

    _pin(x, y) { if (x < -30 || y < -30 || x > this.w + 30 || y > this.h + 30) return false; return true; }

    _drawHazards() {
      /*
       * Метки опасностей стоят кучками.
       *
       * Сервер отдаёт не точное место, а центр зоны ~240 м (приватность), поэтому
       * разные опасности в одной зоне приходят с ОДИНАКОВЫМИ координатами. Раньше
       * они рисовались ровно одна поверх другой: подпись обещала три метки, а на
       * карте была одна — ровно на это и была жалоба «пишет 3, но вижу 1».
       *
       * Теперь метки в одной точке разводим по кругу, а в центре ставим число:
       * видно и сколько их, и какие они (у каждой свой значок и свой тип).
       */
      const { ctx } = this;
      const groups = new Map();
      this.hazards.forEach(hz => {
        const p = this.project(hz.lat, hz.lng);
        if (!this._pin(p.x, p.y)) return;
        // соседние пиксели считаем одной точкой: иначе дрожание тайлов
        // разваливало бы кучку на «отдельные» метки
        const key = Math.round(p.x / 10) + ':' + Math.round(p.y / 10);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(hz);
      });

      const taken = [];
      const isFree = (x, y, gap) => !taken.some(t => Math.hypot(t.x - x, t.y - y) < gap);

      groups.forEach(list => {
        // свои и свежие — первыми: если точка занята, важнее показать их
        list.sort((a, b) => (Number(!!b.mine) - Number(!!a.mine)) || (b.createdAt - a.createdAt));
        const base = this.project(list[0].lat, list[0].lng);

        if (list.length === 1) {
          const hz = list[0];
          let x = base.x, y = base.y;
          // рядом могла встать другая кучка — отодвигаем по кругу, но не больше 8 попыток
          for (let i = 0; i < 8 && !isFree(x, y, 27); i += 1) {
            const a = i * Math.PI / 4;
            x = base.x + Math.cos(a) * 26;
            y = base.y + Math.sin(a) * 26;
          }
          this._drawHazardPin(hz, x, y, this.selectedId === hz.id ? 16 : 13.5);
          taken.push({ x, y });
          return;
        }

        // несколько меток в одной зоне: по кругу, чтобы ни одна не пропала
        const ring = 15 + Math.min(9, list.length) * 2.4;
        const rr = list.length > 6 ? 9.5 : 10.5;
        list.forEach((hz, i) => {
          const a = (i / list.length) * Math.PI * 2 - Math.PI / 2;
          const x = base.x + Math.cos(a) * ring;
          const y = base.y + Math.sin(a) * ring;
          this._drawHazardPin(hz, x, y, rr);
          taken.push({ x, y });
        });
        // число в центре кучки: «здесь их несколько»
        ctx.save();
        ctx.beginPath(); ctx.arc(base.x, base.y, 9, 0, Math.PI * 2);
        ctx.fillStyle = '#1E2420'; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
        ctx.fillStyle = '#fff';
        ctx.font = '700 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(String(list.length), base.x, base.y + 0.5);
        ctx.restore();
        this.markers.push({ x: base.x, y: base.y, r: ring + 9, kind: 'hazardGroup', ref: list.slice() });
      });
    }

    /* одна метка: пульс свежей, белый кружок, цвет и глиф типа */
    _drawHazardPin(hz, x, y, r) {
      const { ctx } = this;
      const now = Date.now();
      const type = D.HAZARD_TYPES[hz.type] || D.HAZARD_TYPES.bait;
      const fresh = now - hz.createdAt < 2 * 3600e3;
      const sel = this.selectedId === hz.id;
      if (fresh) {
        const seed = (String(hz.id).length + Number(hz.serverId || 0)) % 5;
        const ph = ((this._t / 1400) + seed / 5) % 1;
        ctx.beginPath(); ctx.arc(x, y, r + ph * 20, 0, Math.PI * 2);
        ctx.fillStyle = hexA(type.color, 0.16 * (1 - ph)); ctx.fill();
      }
      ctx.save();
      ctx.shadowColor = 'rgba(20,30,20,.3)'; ctx.shadowBlur = 9; ctx.shadowOffsetY = 3;
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#fff'; ctx.fill();
      ctx.restore();
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.lineWidth = 2.6; ctx.strokeStyle = type.color; ctx.stroke();
      if (sel) {
        ctx.beginPath(); ctx.arc(x, y, r + 6, 0, Math.PI * 2);
        ctx.lineWidth = 2; ctx.strokeStyle = hexA(type.color, .55); ctx.stroke();
      }
      drawGlyph(ctx, hz.type, x, y, r * 0.92, type.color);
      this.markers.push({ x, y, r: r + 6, kind: 'hazard', ref: hz });
    }

    _drawPlaces() {
      const { ctx } = this;
      const list = this.places
        .filter(pl => {
          const type = pl.type || pl.kind || 'park';
          return !this.placeFilter || this.placeFilter === 'all' || this.placeFilter === type;
        })
        // важные точки (клиники) рисуем первыми, остальные — по близости к центру
        .map(pl => ({
          pl,
          d: Math.hypot(
            this.project(pl.lat, pl.lng).x - this.w / 2,
            this.project(pl.lat, pl.lng).y - this.h / 2)
        }))
        .sort((a, b) => {
          const pa = (a.pl.type || a.pl.kind) === 'vet' ? 0 : 1;
          const pb = (b.pl.type || b.pl.kind) === 'vet' ? 0 : 1;
          return pa - pb || a.d - b.d;
        });
      const placed = [];
      list.forEach(({ pl }) => {
        const p = this.project(pl.lat, pl.lng);
        if (!this._pin(p.x, p.y)) return;
        // не ставим значки друг на друга: ближний остаётся, остальные — в списке справочника
        if (placed.some(q => Math.hypot(q.x - p.x, q.y - p.y) < 21)) return;
        placed.push(p);
        this._drawPlacePin(p.x, p.y, pl.type || pl.kind || 'park', pl.round);
        this.markers.push({ x: p.x, y: p.y, r: 17, kind: 'place', ref: pl });
      });
    }

    /* круглый значок с глифом; выбранный — с кольцом */
    _drawPlacePin(x, y, type, round) {
      const { ctx } = this;
      const color = PLACE_COLOR[type] || '#1F6B4E';
      const selected = this.selectedId && this._selectedPlaceId === type + ':' + x + ':' + y;
      ctx.save();
      ctx.shadowColor = 'rgba(20,30,20,.24)'; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2;
      ctx.beginPath(); ctx.arc(x, y, 12, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
      ctx.restore();
      if (round) { // 24/7 — светлая окантовка-пульс
        ctx.beginPath(); ctx.arc(x, y, 15.4, 0, Math.PI * 2);
        ctx.lineWidth = 2; ctx.strokeStyle = hexA(color, .45); ctx.stroke();
      }
      ctx.save(); ctx.translate(x, y);
      const glyph = PLACE_GLYPH[type] || glyphPark;
      glyph(ctx, 1);
      ctx.restore();
      void selected;
    }
    _drawDogs() {
      const { ctx } = this;
      this.dogs.forEach(d => {
        const p = this.project(d.lat, d.lng);
        if (!this._pin(p.x, p.y)) return;
        if (d.zone) {
          ctx.save();
          ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(16, 200 * this.zoom), 0, Math.PI * 2);
          ctx.fillStyle = hexA(d.color || '#1F6B4E', .07); ctx.fill();
          ctx.setLineDash([5, 7]); ctx.lineWidth = 1.4;
          ctx.strokeStyle = hexA(d.color || '#1F6B4E', .4); ctx.stroke();
          ctx.restore();
        }
        ctx.save();
        ctx.shadowColor = 'rgba(20,30,20,.25)'; ctx.shadowBlur = 9; ctx.shadowOffsetY = 3;
        ctx.beginPath(); ctx.arc(p.x, p.y, 15, 0, Math.PI * 2);
        ctx.fillStyle = '#fff'; ctx.fill();
        ctx.restore();
        ctx.beginPath(); ctx.arc(p.x, p.y, 15, 0, Math.PI * 2);
        ctx.lineWidth = 2.6; ctx.strokeStyle = d.color || '#1F6B4E'; ctx.stroke();
        drawPawIcon(ctx, p.x, p.y, 8, d.color || '#1F6B4E');
        this.markers.push({ x: p.x, y: p.y, r: 17, kind: 'dog', ref: d });
      });
    }

    _drawRoute() {
      const { ctx } = this;
      const pts = (this.route.points || this.route).map(pt => this.project(pt[0], pt[1]));
      if (pts.length < 2) return;
      ctx.save();
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      const grad = ctx.createLinearGradient(0, 0, this.w, this.h);
      grad.addColorStop(0, '#2E8B63'); grad.addColorStop(1, '#1F6B4E');
      ctx.strokeStyle = grad; ctx.lineWidth = 5.5;
      ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.stroke();
      ctx.setLineDash([2, 9]); ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 1.8; ctx.stroke();
      ctx.restore();
      const s = pts[0], e = pts[pts.length - 1];
      dot(ctx, s.x, s.y, 5, '#2E8B63', '#fff');
      dot(ctx, e.x, e.y, 6, '#fff', '#1F6B4E', 2.6);
    }

    _drawUser() {
      const { ctx } = this;
      const p = this.project(this.user.lat, this.user.lng);
      if (!this._pin(p.x, p.y)) return;
      const pulse = (this._t / 2200) % 1;
      ctx.beginPath(); ctx.arc(p.x, p.y, 16 + pulse * 26, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(31,107,78,${0.16 * (1 - pulse)})`; ctx.fill();
      ctx.beginPath(); ctx.arc(p.x, p.y, 22, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(31,107,78,.1)'; ctx.fill();
      ctx.beginPath(); ctx.arc(p.x, p.y, 14, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(31,107,78,.16)'; ctx.fill();
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,.28)'; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2;
      ctx.beginPath(); ctx.arc(p.x, p.y, 8, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
      ctx.restore();
      ctx.beginPath(); ctx.arc(p.x, p.y, 5.4, 0, Math.PI * 2); ctx.fillStyle = '#1F6B4E'; ctx.fill();
    }

    _drawScale() {
      const { ctx } = this;
      let meters = 20;
      const mpp = this.metersPerPixel();
      for (const m of [20, 50, 100, 200, 300, 500, 1000, 2000]) { if (m / mpp <= 76) meters = m; }
      const len = meters / mpp;
      const top = this.opts.scale === 'top';
      const x = top ? 16 : this.w - 16 - len;
      const y = top ? 176 : this.h - 16;
      ctx.save();
      ctx.lineWidth = 1.6; ctx.strokeStyle = 'rgba(60,64,52,.55)';
      ctx.beginPath(); ctx.moveTo(x, y - 4); ctx.lineTo(x, y); ctx.lineTo(x + len, y); ctx.lineTo(x + len, y - 4); ctx.stroke();
      ctx.font = '600 9.5px -apple-system, Roboto, sans-serif';
      ctx.fillStyle = 'rgba(60,64,52,.75)'; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
      ctx.fillText(meters >= 1000 ? (meters / 1000) + ' км' : meters + ' м', x, y - 6);
      ctx.restore();
    }
  }

  /* векторные иконки на карте — не зависят от шрифтов эмодзи */
  function drawGlyph(ctx, type, x, y, r, color) {
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = color; ctx.fillStyle = color;
    ctx.lineWidth = 1.9; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const k = r / 10;
    if (type === 'bait') {
      // кость
      ctx.rotate(-0.7);
      ctx.beginPath(); ctx.moveTo(-4.6 * k, 0); ctx.lineTo(4.6 * k, 0); ctx.stroke();
      [[-5.4, -1.9], [-5.4, 1.9], [5.4, -1.9], [5.4, 1.9]].forEach(([x1, y1]) => {
        ctx.beginPath(); ctx.arc(x1 * k, y1 * k, 1.9 * k, 0, Math.PI * 2); ctx.fill();
      });
    } else if (type === 'glass') {
      ctx.beginPath();
      ctx.moveTo(-5.4 * k, 5 * k); ctx.lineTo(-4.2 * k, -1.4 * k); ctx.lineTo(-1.4 * k, 4.2 * k);
      ctx.lineTo(1.4 * k, -5.2 * k); ctx.lineTo(2.8 * k, 3.2 * k); ctx.lineTo(5.6 * k, 0.4 * k); ctx.lineTo(5.2 * k, 5 * k);
      ctx.closePath(); ctx.fill();
      ctx.strokeStyle = color; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(-6.4 * k, 5.4 * k); ctx.lineTo(6.4 * k, 5.4 * k); ctx.stroke();
    } else if (type === 'dog') {
      // забор
      ctx.beginPath(); ctx.moveTo(-5 * k, 4 * k); ctx.lineTo(-5 * k, -4.4 * k); ctx.moveTo(-1.6 * k, 4 * k); ctx.lineTo(-1.6 * k, -4.4 * k);
      ctx.moveTo(2 * k, 4 * k); ctx.lineTo(2 * k, -4.4 * k); ctx.moveTo(5.4 * k, 4 * k); ctx.lineTo(5.4 * k, -4.4 * k); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-6 * k, -1.2 * k); ctx.lineTo(6.2 * k, -1.2 * k); ctx.moveTo(-6 * k, 2 * k); ctx.lineTo(6.2 * k, 2 * k); ctx.stroke();
    } else if (type === 'manhole') {
      ctx.beginPath(); ctx.ellipse(0, 0, 5.6 * k, 3.4 * k, 0, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-3.2 * k, -2.2 * k); ctx.lineTo(-2 * k, 2.2 * k); ctx.moveTo(1.2 * k, -3.2 * k); ctx.lineTo(2.6 * k, 1.6 * k); ctx.stroke();
    } else {
      // стройка: полосы
      ctx.beginPath(); ctx.moveTo(-5.4 * k, 3.6 * k); ctx.lineTo(3.4 * k, -5.2 * k); ctx.lineTo(5.6 * k, -3 * k); ctx.lineTo(-3.2 * k, 5.6 * k); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.3;
      ctx.beginPath(); ctx.moveTo(-3.4 * k, 1.8 * k); ctx.lineTo(1.6 * k, -3.2 * k); ctx.moveTo(-4.4 * k, 4.8 * k); ctx.lineTo(0.2 * k, 0.2 * k); ctx.stroke();
    }
    ctx.restore();
  }
  function drawTree(ctx, x, y, r, color) {
    ctx.save();
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(x, y - r * .5, r * .72, 0, Math.PI * 2); ctx.fill();
    ctx.fillRect(x - r * .16, y, r * .32, r * .85);
    ctx.restore();
  }
  function drawPawIcon(ctx, x, y, r, color) {
    ctx.save(); ctx.fillStyle = color; ctx.translate(x, y);
    [[-1.1, -0.9], [0, -1.35], [1.1, -0.9]].forEach(([dx, dy]) => {
      ctx.beginPath(); ctx.arc(dx * r, dy * r, r * .3, 0, Math.PI * 2); ctx.fill();
    });
    ctx.beginPath(); ctx.ellipse(0, r * .35, r * .62, r * .5, 0, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  /* глифы значков мест: рисуются в локальных координатах вокруг (0,0), k — масштаб */
  function glyphVet(ctx, k) {
    ctx.lineWidth = 2.2 * k; ctx.strokeStyle = '#fff'; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(-4.4 * k, 0); ctx.lineTo(4.4 * k, 0); ctx.moveTo(0, -4.4 * k); ctx.lineTo(0, 4.4 * k); ctx.stroke();
  }
  function glyphShop(ctx, k) {
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.moveTo(-5 * k, -1.2 * k); ctx.lineTo(5 * k, -1.2 * k); ctx.lineTo(4 * k, 4.4 * k); ctx.lineTo(-4 * k, 4.4 * k); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.6 * k;
    ctx.beginPath(); ctx.arc(0, -1.6 * k, 2.4 * k, Math.PI, 0); ctx.stroke();
  }
  function glyphGroom(ctx, k) {
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.7 * k; ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-4.2 * k, -4.2 * k); ctx.lineTo(2.6 * k, 1.6 * k);
    ctx.moveTo(-4.2 * k, 4.2 * k); ctx.lineTo(2.6 * k, -1.6 * k); ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(-4.2 * k, -4.2 * k, 1.5 * k, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(-4.2 * k, 4.2 * k, 1.5 * k, 0, Math.PI * 2); ctx.fill();
  }
  function glyphPark(ctx, k) { drawTree(ctx, 0, 1.4 * k, 6.2 * k, '#fff'); }
  function glyphWater(ctx, k) {
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.moveTo(0, -5 * k); ctx.bezierCurveTo(2.6 * k, -1.6 * k, 4 * k, 0, 4 * k, 1.8 * k);
    ctx.arc(0, 1.8 * k, 4 * k, 0, Math.PI); ctx.bezierCurveTo(-4 * k, 0, -2.6 * k, -1.6 * k, 0, -5 * k); ctx.fill();
  }
  function glyphMetro(ctx, k) {
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * k; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.arc(0, 0, 4.4 * k, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(-1.8 * k, -2.4 * k); ctx.lineTo(-1.8 * k, 2.4 * k); ctx.lineTo(1.8 * k, -2.4 * k); ctx.lineTo(1.8 * k, 2.4 * k); ctx.stroke();
  }
  function glyphDogpark(ctx, k) {
    // огороженная площадка: контур с калиткой и след лапы внутри
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5 * k; ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(-5.4 * k, -4.4 * k, 10.8 * k, 8.8 * k, 2 * k)
      : ctx.rect(-5.4 * k, -4.4 * k, 10.8 * k, 8.8 * k);
    ctx.stroke();
    drawPawIcon(ctx, 0, 0.5 * k, 2.5 * k, '#fff');
  }
  const PLACE_GLYPH = { vet: glyphVet, shop: glyphShop, grooming: glyphGroom, park: glyphPark, dogpark: glyphDogpark, water: glyphWater, metro: glyphMetro };
  const PLACE_COLOR = { vet: '#B3261E', shop: '#8A5A2B', grooming: '#8A6CC7', park: '#1F6B4E', dogpark: '#0E7C6B', water: '#2C6E9B', metro: '#B3261E' };

  function hexA(hex, a) {
    const n = parseInt(hex.replace('#', ''), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }
  function dot(ctx, x, y, r, fill, stroke, lw) {
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = fill; ctx.fill();
    if (stroke) { ctx.lineWidth = lw || 2; ctx.strokeStyle = stroke; ctx.stroke(); }
  }

  /* ---------------- базовая отрисовка района ---------------- */
  function drawBase(ctx, w, h, view) {
    if (view.tiles) {
      // реальная подложка: canvas прозрачный, поверх только наши слои
      ctx.clearRect(0, 0, w, h);
      return;
    }
    // схема кварталов есть только для Москвы, для остальной страны — сетка
    if (!isMoscow(view.center.lat, view.center.lng)) {
      drawGrid(ctx, w, h, view);
      return;
    }
    ctx.fillStyle = '#EFEBE0';
    ctx.fillRect(0, 0, w, h);

    // кварталы
    CITY.blocks.forEach(bl => {
      const a = view.project(bl.lat, bl.lng), b = view.project(bl.lat2, bl.lng2);
      const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
      const bw = Math.abs(b.x - a.x), bh = Math.abs(b.y - a.y);
      if (bw < 1 || bh < 1) return;
      if (x > w + 10 || y > h + 10 || x + bw < -10 || y + bh < -10) return;
      ctx.fillStyle = TONES[bl.tone];
      roundRect(ctx, x, y + 1, bw, bh, Math.min(4, bw / 4));
      ctx.fill();
      if (bl.wide) {
        ctx.fillStyle = 'rgba(255,255,255,.35)';
        roundRect(ctx, x + bw * .18, y + bh * .2, bw * .26, bh * .6, 2); ctx.fill();
      }
    });

    // парки поверх кварталов
    CITY.parks.forEach((pr, pi) => {
      const p = view.project(pr.lat, pr.lng);
      const r = Math.max(18, pr.r * view.zoom);
      const seed = mulberry32(pi + 7);
      ctx.save();
      ctx.fillStyle = '#D8E6CE';
      ctx.beginPath();
      for (let a = 0; a < Math.PI * 2; a += Math.PI / 7) {
        const rr = r * (0.92 + seed() * 0.12);
        const x = p.x + Math.cos(a) * rr, y = p.y + Math.sin(a) * rr * 0.94;
        a ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = 'rgba(31,107,78,.5)';
      for (let i = 0; i < 14; i++) {
        const a = seed() * Math.PI * 2, rr = Math.sqrt(seed()) * r * 0.78;
        const x = p.x + Math.cos(a) * rr, y = p.y + Math.sin(a) * rr * 0.9;
        ctx.beginPath(); ctx.arc(x, y, Math.max(1.6, 3.4 * Math.min(1.4, view.zoom)), 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    });

    // сетка улиц
    ctx.strokeStyle = '#FBF9F4';
    ctx.lineCap = 'butt';
    const stepLat = 0.00058, stepLng = 0.00074;
    for (let lat = GEN.latBottom; lat < GEN.latTop; lat += stepLat) {
      const p1 = view.project(lat, GEN.lngLeft), p2 = view.project(lat, GEN.lngRight);
      if (p1.y < -10 || p1.y > h + 10) continue;
      ctx.lineWidth = Math.max(3, 9 * view.zoom);
      ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
    }
    for (let lng = GEN.lngLeft; lng < GEN.lngRight; lng += stepLng) {
      const p1 = view.project(GEN.latBottom, lng), p2 = view.project(GEN.latTop, lng);
      if (p1.x < -10 || p1.x > w + 10) continue;
      ctx.lineWidth = Math.max(3, 9 * view.zoom);
      ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
    }
    // главные магистрали
    ctx.strokeStyle = '#F7F4EC'; ctx.lineWidth = Math.max(6, 22 * view.zoom);
    [[55.7268, 37.5820, 55.7420, 37.5820], [55.7315, 37.5746, 55.7315, 37.5946], [55.7378, 37.5746, 55.7378, 37.5946]].forEach(l => {
      const p1 = view.project(l[0], l[1]), p2 = view.project(l[2], l[3]);
      ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
    });

    // река
    const pts = RIVER.map(([la, ln]) => view.project(la, ln));
    ctx.save();
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.strokeStyle = '#AECEDB'; ctx.lineWidth = Math.max(9, 74 * view.zoom);
    ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.stroke();
    ctx.strokeStyle = '#BED8E2'; ctx.lineWidth = Math.max(7, 60 * view.zoom);
    ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.stroke();
    ctx.restore();

    // подписи
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const c = view.project(55.7386, 37.5872);
    if (c.x > 20 && c.x < w - 20 && c.y > 20 && c.y < h - 20) {
      ctx.font = '700 13px -apple-system, Roboto, sans-serif';
      ctx.fillStyle = 'rgba(90,92,80,.35)';
      ctx.fillText('ХАМОВНИКИ', c.x, c.y);
    }
    const rv = view.project(55.7352, 37.5900);
    if (rv.x > 0 && rv.x < w && rv.y > 0 && rv.y < h) {
      ctx.save();
      ctx.translate(rv.x, rv.y);
      ctx.rotate(-0.6);
      ctx.font = '700 9px -apple-system, Roboto, sans-serif';
      ctx.fillStyle = 'rgba(60,110,130,.55)';
      ctx.fillText('МОСКВА-РЕКА', 0, 0);
      ctx.restore();
    }
    ctx.restore();
  }

  window.TailMap = { MapView, metersBetween, hexA, roundRect, drawBase, CITY, TILES, lngToWorldX, latToWorldY, isMoscow };
})();
