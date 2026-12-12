/* «Хвост Рядом» — связь с сервером (аккаунты, присутствие, чат).
 *
 * Работает в двух режимах:
 *   1) боевой — тот же домен, REST /api/tail/*, cookie-сессия (см. src/tail/api.js);
 *   2) демо — если API недоступен (например, статический GitHub Pages), все
 *      запросы обслуживает localStorage-«сервер» с теми же методами и проверками
 *      приватности. Демо-режим явно помечается в интерфейсе.
 *
 * Наружу не уходит ничего, кроме: ника, хеш-пароля (по HTTPS), витрины питомца,
 * центра приблизительной зоны ~200 м и текста сообщений.
 */
(function () {
  'use strict';

  // Один и тот же файл работает и в общем сервере (/tail/ + /api/tail),
  // и в самостоятельном приложении (/ + /api). Определяем по пути страницы:
  // если интерфейс отдан из корня домена — API живёт в /api.
  const BASE = /^\/tail(\/|$)/.test(location.pathname) ? '/api/tail' : '/api';
  const DEMO_KEY = 'tail-demorelay-v1';
  const ZONE_DEG = 0.0022;
  const MAX_MESSAGE = 200;
  const CONSENT_VERSION = '2026-12-13';
  const STICKERS = ['🐾', '👋', '🌳', '⏱', '🦴', '☀️', '📍', '😊'];
  const AVATARS = ['🐕', '🐩', '🦮', '🐕‍🦺', '🐶', '🦴'];

  const zoneCoord = v => Math.round(v / ZONE_DEG) * ZONE_DEG;
  const toZone = (lat, lng) => ({ lat: zoneCoord(lat), lng: zoneCoord(lng) });
  function zoneDistanceM(aLat, aLng, bLat, bLng) {
    const R = 6371000;
    const dLat = (bLat - aLat) * Math.PI / 180;
    const dLng = (bLng - aLng) * Math.PI / 180;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.sqrt(s)));
  }
  const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const bad = (msg, status) => Object.assign(new Error(msg), { status: status || 400 });
  const clone = o => JSON.parse(JSON.stringify(o));

  /* ================= демо-«сервер» в localStorage ================= */
  const demo = {
    state: null,
    load() {
      if (this.state) return this.state;
      try { this.state = JSON.parse(localStorage.getItem(DEMO_KEY)); } catch { this.state = null; }
      if (!this.state) {
        this.state = { seq: { pet: 100, thread: 100, msg: 1000, owner: 10, group: 10 }, owner: null, accounts: [], pets: [], presence: [], threads: [], messages: [], reports: [], blocks: [], friends: [], blockedOwners: [], pushSubs: [], groups: [], groupMembers: [], groupMessages: [], groupReads: {}, groupMutes: {}, hidden: [], invites: {} };
        this.save();
      }
      // старый формат (один аккаунт прямо в состоянии) — переносим в accounts
      if (!Array.isArray(this.state.accounts)) this.state.accounts = [];
      // новые коллекции (друзья, блокировки людей, пуши) — для старых демо-данных
      ['friends', 'blockedOwners', 'pushSubs', 'groups', 'groupMembers', 'groupMessages', 'hazards'].forEach((k) => { if (!Array.isArray(this.state[k])) this.state[k] = []; });
      if (!this.state.groupReads || typeof this.state.groupReads !== 'object') this.state.groupReads = {};
      if (!this.state.seq.group) this.state.seq.group = 10;
      this.state.accounts.forEach((a) => { if (!a.privacy) a.privacy = 'public'; });
      // старые демо-аккаунты заводились с email — переводим логин в ник и стираем почту
      this.state.accounts.forEach((a) => {
        if (!a.nick && a.email) a.nick = String(a.email).split('@')[0].toLowerCase().replace(/[^.a-z0-9_-]/g, '') || 'owner';
        delete a.email;
      });
      if (this.state.owner && this.state.owner.email && !this.state.owner.nick) {
        this.state.owner = { nick: String(this.state.owner.email).split('@')[0].toLowerCase() };
      }
      if (this.state.owner && this.state.password && !this.state.accounts.some(a => a.nick === this.state.owner.nick)) {
        this.state.accounts.push({ id: 'acc1', nick: this.state.owner.nick, password: this.state.password, pets: this.state.pets || [] });
        this.state.ownerId = this.state.ownerId || 'acc1';
      }
      if (this.state.owner && !this.state.ownerId) {
        const acc = this.state.accounts.find(a => a.nick === this.state.owner.nick);
        if (acc) this.state.ownerId = acc.id;
      }
      delete this.state.password;
      return this.state;
    },
    /** Аккаунт в «базе» демо-сервера: регистрация остаётся после выхода. */
    account(nick) { return this.load().accounts.find(a => a.nick === nick) || null; },
    accountById(id) { return this.load().accounts.find(a => a.id === id) || null; },
    /** Питомцы активного аккаунта (все данные — только этого демо-владельца). */
    myPets() {
      const s = this.load();
      const acc = s.ownerId ? this.accountById(s.ownerId) : null;
      if (acc) return acc.pets || [];
      return s.pets || [];
    },
    save() { try { localStorage.setItem(DEMO_KEY, JSON.stringify(this.state)); } catch {} },
    next(k) { const s = this.load(); s.seq[k] = (s.seq[k] || 0) + 1; return s.seq[k]; },
    mePets() {
      const s = this.load();
      if (!s.owner) return [];
      return this.myPets().map(p => {
        const pres = s.presence.find(x => x.pet_id === p.id && new Date(x.until) > new Date());
        return Object.assign({}, p, {
          age: p.age || '', weight: p.weight || '', note: p.note || '',
          health: p.health || { reminders: [], vaccines: [] },
          // от чьего имени писать в чате: кличка, ник или имя (шаг 5)
          chat_alias: p.chat_alias === 'nick' || p.chat_alias === 'name' ? p.chat_alias : 'pet',
          presence: pres ? { until: pres.until, duration: pres.duration, zone: { lat: pres.zone_lat, lng: pres.zone_lng } } : null,
        });
      });
    },

    /* ---- друзья и приватность (демо) ---- */
    /** Демо-соседи как «люди»: у каждого ник и один питомец. */
    neighbours() {
      return demoNeighbours(55.7353, 37.5838).map((n, i) => ({
        id: n.pet_id, nick: DEMO_NICKS[i], pet: { id: n.pet_id, name: n.name, breed: n.breed, avatar: n.avatar },
        privacy: 'public',
      }));
    },
    neighbourByNick(nick) { return this.neighbours().find(p => p.nick === String(nick || '').toLowerCase()) || null; },
    neighbourById(id) { return this.neighbours().find(p => p.id === id) || null; },
    personCard(p) { return { id: p.id, nick: p.nick, privacy: p.privacy, pets: [p.pet] }; },
    /** Участник группы в демо-режиме: я — из своего аккаунта, остальные — соседи. */
    memberCard(id) {
      const st = this.load();
      // владелец может приходить и как 'me', и как id своего аккаунта
      if (id === 'me' || (st.ownerId && id === st.ownerId)) {
        const pet = this.myPets()[0] || null;
        const acc = this.accountById(st.ownerId) || {};
        // id как у /me: интерфейс шлёт его в DELETE /groups/:id/members/:ownerId
        return { id: st.ownerId || 'me', nick: acc.nick || st.owner.nick, avatar: (pet && pet.avatar) || '🐕', pet: pet ? { id: pet.id, name: pet.name, avatar: pet.avatar || '🐕' } : null, owner: true };
      }
      const p = this.neighbourById(id);
      if (!p) return null;
      return { id: p.id, nick: p.nick, avatar: p.pet.avatar || '🐕', pet: { id: p.pet.id, name: p.pet.name, avatar: p.pet.avatar || '🐕' } };
    },
    /**
     * Своё название группы (демо): у сервера это chat_group_alias. Возвращает
     * { title, title_shared } — «моё» и «общее», как в ответах сервера.
     */
    groupTitle(g) {
      const st = this.load();
      const me = st.ownerId || 'me';
      const mine = ((st.groupAliases || {})[me] || {})[g.id];
      return { title: mine || g.title, title_shared: g.title };
    },
    /**
     * Кто из «соседей» пишет под каким именем. В демо сосед — это карточка
     * питомца (nb1…), а имя владельца берём из справочника; для своих
     * аккаунтов — их собственное имя из профиля.
     */
    neighbourNick(id) {
      const st = this.load();
      const acc = (st.accounts || []).find(a => a.pets && a.pets.some(p => p.id === id));
      if (acc) return acc.nick;
      const n = NEIGHBOUR_NICKS[id];
      return n || 'Сосед';
    },
    /** Имя владельца (для подписи «от имени») по id питомца. */
    neighbourName(id) {
      const st = this.load();
      const acc = (st.accounts || []).find(a => a.pets && a.pets.some(p => p.id === id));
      return (acc && acc.name) || '';
    },
    /** Занят ли адрес почты другим аккаунтом демо (на сервере — unique-индекс). */
    emailTaken(email) {
      const st = this.load();
      const me = st.ownerId;
      return (st.accounts || []).some(a => a.id !== me && (a.email || '').toLowerCase() === String(email).toLowerCase());
    },
    /** Как я подписываюсь в чате: pet | nick | name (настройка питомца в профиле). */
    myAlias() {
      const pet = this.myPets()[0];
      const v = pet && pet.chat_alias;
      return v === 'nick' || v === 'name' ? v : 'pet';
    },
    /** Подпись автора: при выборе «от ника» — с «@», иначе как есть. */
    authorName(petName, as) {
      const st = this.load();
      const acc = this.accountById(st.ownerId) || {};
      const nick = acc.nick || (st.owner && st.owner.nick) || '';
      if (as === 'nick' && nick) return '@' + nick;
      if (as === 'name' && acc.name) return acc.name;
      return petName || nick || 'Вы';
    },
    /** Группа «молчит»: minutes = 0 — до утра, -1 — пока не включу. */
    muted(groupId) {
      const st = this.load();
      const until = (st.groupMutes || {})[groupId];
      if (until === undefined) return false;
      if (until === null) return true;
      if (new Date(until).getTime() > Date.now()) return true;
      delete st.groupMutes[groupId];
      this.save();
      return false;
    },
    /** Скрыта ли переписка из списка (скрытие снимается новым сообщением). */
    hidden(kind, id, last) {
      const st = this.load();
      const row = (st.hidden || []).find(h => h.kind === kind && h.ref_id === id);
      if (!row) return false;
      if (last && String(last.created_at) > String(row.at)) return false;
      return true;
    },
    /** Статус отношений с демо-соседом. */
    friendState(id) {
      const f = this.load().friends.find(x => x.with === id);
      if (!f) return 'none';
      if (f.status === 'accepted') return 'friends';
      return f.by === 'me' ? 'pending_out' : 'pending_in';
    },
    acceptFriend(id) {
      const s2 = this.load();
      const f = s2.friends.find(x => x.with === id);
      if (f) { f.status = 'accepted'; f.at = new Date().toISOString(); }
      else s2.friends.push({ with: id, status: 'accepted', by: 'them', at: new Date().toISOString() });
      this.save();
    },
    pendingIn() { return this.load().friends.filter(f => f.status === 'pending' && f.by !== 'me'); },
    blocksMe() { return false; }, // демо-соседи не блокируют нас
    friendLists() {
      const st = this.load();
      const card = (f) => {
        const p = this.neighbourById(f.with);
        if (!p) return null;
        const c = Object.assign(this.personCard(p), { state: f.status === 'accepted' ? 'friends' : (f.by === 'me' ? 'pending_out' : 'pending_in') });
        if (f.status === 'accepted') c.since = f.at;
        return c;
      };
      return {
        friends: st.friends.filter(f => f.status === 'accepted').map(card).filter(Boolean),
        incoming: st.friends.filter(f => f.status === 'pending' && f.by !== 'me').map(card).filter(Boolean),
        outgoing: st.friends.filter(f => f.status === 'pending' && f.by === 'me').map(card).filter(Boolean),
        privacy: (this.accountById(st.ownerId) || {}).privacy || 'public', demo: true,
      };
    },
  };

  /* ники демо-соседей: по ним работает поиск в демо-режиме */
  const DEMO_NICKS = ['anya', 'lucky', 'tofu', 'matilda'];

  /* Демо-соседи: как в приложении «кто рядом», но с серверной семантикой. */
  /* Ники «соседей» в демо: по ним их добавляют в друзья и подписывают сообщения. */
  const NEIGHBOUR_NICKS = { nb1: 'anya', nb2: 'olga', nb3: 'vera', nb4: 'matilda' };

  function demoNeighbours(lat, lng) {
    const z = toZone(lat, lng);
    return [
      { id: 'nb1', name: 'Бублик', breed: 'Корги', avatar: '🐕', dlat: 0.0009, dlng: 0.0012, note: 'Любит бегать за мячом' },
      { id: 'nb2', name: 'Лаки', breed: 'Джек-рассел', avatar: '🐶', dlat: -0.0011, dlng: 0.0007, note: 'Активный, тянет поводок' },
      { id: 'nb3', name: 'Тофу', breed: 'Самоед', avatar: '🦮', dlat: 0.0004, dlng: -0.0014, note: 'Спокойный, гуляет с хозяйкой' },
      { id: 'nb4', name: 'Матильда', breed: 'Французский бульдог', avatar: '🐩', dlat: -0.0008, dlng: -0.0009, note: 'Не любит крупных собак' },
    ].map(n => {
      const zz = toZone(lat + n.dlat, lng + n.dlng);
      return {
        pet_id: n.id, name: n.name, breed: n.breed, avatar: n.avatar, note: n.note,
        zone: zz, distance: zoneDistanceM(z.lat, z.lng, zz.lat, zz.lng),
        until: new Date(Date.now() + 30 * 60e3).toISOString(), demo: true,
      };
    });
  }

  /** Поля питомца в демо-«базе»: витрина + приватный профиль и здоровье. */
  function demoHealth(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
    return {
      reminders: (Array.isArray(src.reminders) ? src.reminders : []).slice(0, 50).map(r => ({
        id: clean(r && r.id, 40), type: ['ticks', 'vaccine', 'meds'].includes(r && r.type) ? r.type : 'meds',
        title: clean(r && r.title, 60) || 'Напоминание',
        interval: Math.max(0, num(r && r.interval)), last: num(r && r.last), next: num(r && r.next),
      })),
      vaccines: (Array.isArray(src.vaccines) ? src.vaccines : []).slice(0, 50).map(v => ({
        name: clean(v && v.name, 60), date: num(v && v.date), valid: !!(v && v.valid),
      })).filter(v => v.name),
    };
  }

  function petRecord(id, body, base) {
    const b = base || {};
    return {
      id, owner_id: 'me',
      name: clean(body.name, 24) || b.name || 'Собака',
      breed: body.breed === undefined ? (b.breed || '') : clean(body.breed, 30),
      gender: body.gender === undefined ? (b.gender || 'Мальчик') : clean(body.gender, 12),
      avatar: AVATARS.includes(body.avatar) ? body.avatar : (b.avatar || '🐕'),
      age: body.age === undefined ? (b.age || '') : clean(body.age, 10),
      weight: body.weight === undefined ? (b.weight || '') : clean(body.weight, 10),
      note_public: clean(body.note_public, 120) || (b.note_public || null),
      note: body.note === undefined ? (b.note || '') : clean(body.note, 220),
      health: body.health === undefined ? (b.health || { reminders: [], vaccines: [] }) : demoHealth(body.health),
    };
  }

  /** Непрочитанные в демо: читаем отметки из состояния демо-«сервера». */
  function demoUnread(s, mine) {
    const reads = s.reads || {};
    const stMe = s.ownerId || 'me';
    const out = [];
    s.threads.forEach(t => {
      if (!mine.some(p => p.id === t.pet_a || p.id === t.pet_b)) return;
      const lastRead = reads[t.id] || 0;
      // в демо сообщения «соседа» хранятся с from_pet = 0, мои — с id питомца
      const mineIds = mine.map(p => p.id);
      const msgs = s.messages.filter(m => m.thread_id === t.id && !mineIds.includes(m.from_pet) && m.id > lastRead);
      if (!msgs.length) return;
      const last = s.messages.filter(m => m.thread_id === t.id).slice(-1)[0];
      out.push({ thread_id: t.id, peer: t.peer, unread: msgs.length, last: last ? { id: last.id, text: last.text, from_pet: last.from_pet, created_at: last.created_at } : null });
    });
    // группы: общий чат тоже должен зажигать значок «новое сообщение»
    (s.groups || []).forEach((g) => {
      if (!(s.groupMembers || []).some(m => m.group_id === g.id && m.owner_id === stMe)) return;
      const read = (s.groupReads || {})[g.id] || 0;
      const msgs = s.groupMessages.filter(x => x.group_id === g.id && x.from_owner !== 'me' && x.id > read);
      if (!msgs.length) return;
      const last = s.groupMessages.filter(x => x.group_id === g.id).slice(-1)[0];
      const card = (x) => (x ? (x.pet && x.pet.name) : '');
      out.push({
        thread_id: null,
        group_id: g.id,
        kind: 'group',
        title: demo.groupTitle(g).title,
        title_shared: g.title,
        peer: { id: null, name: g.title, avatar: '👥' },
        unread: msgs.length,
        muted: demo.muted(g.id),
        last: last ? {
          id: last.id,
          text: last.text,
          from_pet: null,
          from_name: card(last.from_owner === 'me' ? demo.memberCard('me') : demo.memberCard(last.from_owner)),
          created_at: last.created_at,
        } : null,
      });
    });
    return out;
  }

  /*
   * Демо-«сервер» опасностей (без аккаунта/без сети). Метки живут в
   * localStorage и видны только на этом устройстве — так же, как раньше жили
   * все метки. Честно помечаем demo: интерфейс говорит «видно только вам».
   */
  function demoHazardCall(method, path, body) {
    const s = demo.load();
    if (!Array.isArray(s.hazards)) s.hazards = [];
    if (method === 'GET' && path.startsWith('/hazards')) {
      // срок жизни 72 часа соблюдаем и в демо: иначе на карте копились бы
      // вечные метки, а интерфейс обещает, что они «скрываются через 72 ч»
      const ttl = 72 * 3600e3;
      const alive = s.hazards.filter(h => Date.now() - new Date(h.created_at || 0).getTime() < ttl);
      if (alive.length !== s.hazards.length) { s.hazards = alive; demo.save(); }
      const qs = new URLSearchParams(path.split('?')[1] || '');
      const lat = Number(qs.get('lat'));
      const lng = Number(qs.get('lng'));
      const near = s.hazards
        .filter(h => !Number.isFinite(lat) || !Number.isFinite(lng) || zoneDistanceM(lat, lng, h.lat, h.lng) <= 1600)
        .slice(-200);
      return { hazards: near, demo: true };
    }
    let m = path.match(/^\/hazards\/(\d+)\/confirm$/);
    if (m && method === 'POST') {
      const h = s.hazards.find(x => String(x.id) === m[1]);
      if (!h) throw bad('Метка не найдена', 404);
      if (h.mine) throw bad('Свою метку подтверждать не нужно', 409);
      if (h.confirmed_by_me) throw bad('Вы уже подтвердили эту метку', 409);
      h.confirms = (h.confirms || 0) + 1;
      h.confirmed_by_me = true;
      demo.save();
      return { hazard: h, demo: true };
    }
    m = path.match(/^\/hazards\/(\d+)\/report$/);
    if (m && method === 'POST') {
      const h = s.hazards.find(x => String(x.id) === m[1]);
      if (!h) throw bad('Метка не найдена', 404);
      h.reported = true;
      demo.save();
      return { ok: true, text: 'Жалоба отправлена модератору', demo: true };
    }
    if (path === '/hazards' && method === 'POST') {
      if (!s.seq.hazard) s.seq.hazard = 100;
      /*
       * Место метки — точное, как на сервере: человек ставит его булавкой на
       * карте. Раньше здесь (и на сервере) точка округлялась до центра зоны
       * ~240 м, и разные опасности одного двора слипались в одну.
       */
      const z = {
        lat: Math.round(Number(body.lat) * 1e5) / 1e5,
        lng: Math.round(Number(body.lng) * 1e5) / 1e5,
      };
      /*
       * Одна и та же беда рядом: сервер отвечает 409 «уже отметили,
       * подтвердите» — демо обязано вести себя так же, иначе человек в демо
       * заваливает карту одинаковыми точками и удивляется, что в аккаунте так
       * нельзя.
       */
      // «рядом» — ~60 м, как на сервере: место теперь ставит человек,
      // поэтому точное совпадение центра зоны уже не годится
      const dLat = 60 / 111320;
      const dLng = 60 / (111320 * Math.cos(z.lat * Math.PI / 180));
      const same = s.hazards.find(h => h.type === body.type
        && Math.abs(Number(h.lat) - z.lat) <= dLat && Math.abs(Number(h.lng) - z.lng) <= dLng
        && Date.now() - new Date(h.created_at).getTime() < 24 * 3600e3);
      if (same) throw bad('Здесь уже есть такая метка — подтвердите её, если опасность на месте', 409);
      const id = (s.seq.hazard = (s.seq.hazard || 100) + 1);
      const h = {
        id, type: body.type, lat: z.lat, lng: z.lng, approx: false, comment: clean(body.comment, 90),
        created_at: new Date().toISOString(), confirms: 0, mine: true, confirmed_by_me: false,
        // срок жизни — как у сервера: интерфейс обещает 72 часа
        expires_at: new Date(Date.now() + 72 * 3600e3).toISOString(),
      };
      s.hazards.push(h);
      demo.save();
      return { hazard: h, demo: true };
    }
    throw bad('Неизвестный запрос', 404);
  }

  function demoApi(method, path, body) {
    // опасности — до входа: их помечают и в демо без аккаунта
    if (path.startsWith('/hazards')) return demoHazardCall(method, path, body);
    const s = demo.load();
    const qs = path.includes('?') ? new URLSearchParams(path.slice(path.indexOf('?') + 1)) : new URLSearchParams();
    const route = path.split('?')[0];
    const need = () => { if (!s.owner) throw bad('Нужно войти в аккаунт', 401); return s.owner; };

    const accNow = () => (s.ownerId ? demo.accountById(s.ownerId) : null);

    if (route === '/me' && method === 'GET') {
      const acc = accNow();
      return {
        owner: s.owner ? {
          id: s.ownerId || 'me', nick: s.owner.nick, name: acc.name || '', email: acc.email || '',
          privacy: (acc && acc.privacy) || 'public',
        } : null,
        // в демо письма не уходят: кнопка «прислать ссылку» честно скрыта
        mail: { enabled: false },
        pets: demo.mePets(), stickers: STICKERS, demo: true,
        consent_at: (acc && acc.consent_at) || null,
        delete_requested_at: (acc && acc.delete_requested_at) || null,
        friends_incoming: demo.pendingIn().length,
        push_enabled: false,
      };
    }

    /*
     * Профиль (демо): те же правила, что на сервере — почту меняем только с
     * паролем, адрес уникален, имя 2–24 символа. В демо «занятость» адреса
     * проверить не по чему, поэтому проверяем формат и пароль.
     */
    if (route === '/profile' && method === 'PATCH') {
      need();
      const acc = accNow();
      if (!acc) throw bad('Аккаунт не найден', 404);
      const out = { nick: s.owner.nick, name: (acc.name || ''), email: (acc.email || ''), privacy: acc.privacy || 'public' };
      if (body.name !== undefined) {
        const name = clean(body.name, 24);
        if (name && name.length < 2) throw bad('Имя — от 2 до 24 символов');
        acc.name = name;
        out.name = name;
      }
      if (body.email !== undefined) {
        const email = String(body.email || '').trim().toLowerCase();
        if (email !== (acc.email || '')) {
          if (email) {
            if (!body.password) throw bad('Чтобы изменить почту, введите текущий пароль', 403);
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw bad('Проверьте адрес почты');
            if (demo.emailTaken && demo.emailTaken(email)) throw bad('Этот адрес уже привязан к другому аккаунту', 409);
          }
          acc.email = email;
          out.email = email;
        }
      }
      demo.save();
      return { ok: true, owner: out, demo: true };
    }

    /* ---------- сброс пароля по почте (демо) ---------- */
    if (route === '/auth/forgot' && method === 'POST') {
      // демо живёт без сервера: письмо отправить некому, честно говорим об этом
      throw bad('В демо-режиме письма не отправляются. В рабочем приложении здесь придёт ссылка на почту', 503);
    }
    {
      const rm = route.match(/^\/auth\/reset\/(.+)$/);
      if (rm && method === 'GET') {
        // ссылки демо-режима не существуют: экран сразу скажет, что она недействительна
        return { valid: false, demo: true };
      }
    }
    if (route === '/auth/reset' && method === 'POST') {
      throw bad('Ссылка для сброса недействительна. Запросите новую', 401);
    }

    /* ---------- друзья, поиск, приватность (демо-зеркало сервера) ---------- */
    const demoFriendState = (id) => demo.friendState(id);
    if (route === '/friends' && method === 'GET') {
      need();
      return demo.friendLists();
    }
    if (route === '/friends' && method === 'POST') {
      need();
      const nick = clean(body.nick, 20).toLowerCase();
      if (!nick) throw bad('Введите ник');
      if (nick === s.owner.nick) throw bad('Нельзя добавить себя в друзья');
      const target = demo.neighbourByNick(nick);
      if (!target) throw bad('Такого ника нет. Проверьте написание', 404);
      if (s.blockedOwners.some(b => b.id === target.id) || demo.blocksMe(target.id)) throw bad('Этот человек недоступен', 403);
      const st = demoFriendState(target.id);
      if (st === 'friends') throw bad('Вы уже друзья', 409);
      if (st === 'pending_out') throw bad('Заявка уже отправлена — ждём ответа', 409);
      if (st === 'pending_in') demo.acceptFriend(target.id);
      else s.friends.push({ with: target.id, status: 'pending', by: 'me', at: new Date().toISOString() });
      demo.save();
      // Демо-соседи всегда рады знакомству: через пару секунд заявка «принимается»
      // сама. Иначе единственный друг в демо так и висел бы в «ожидании» и до
      // групповых чатов было бы не добраться — а это главный сценарий демо.
      if (demoFriendState(target.id) === 'pending_out') {
        setTimeout(() => {
          const st2 = demo.load();
          const f2 = st2.friends.find(x => x.with === target.id);
          if (!f2 || f2.status !== 'pending' || f2.by !== 'me') return;
          f2.status = 'accepted';
          f2.at = new Date().toISOString();
          demo.save();
          window.dispatchEvent(new CustomEvent('tail:friends'));
        }, 1200);
      }
      return { ok: true, state: demoFriendState(target.id), friend: demo.personCard(target) };
    }
    if (/^\/friends\/[^/]+\/(accept|decline)$/.test(route) || (route.startsWith('/friends/') && method === 'DELETE')) {
      need();
      const id = decodeURIComponent(route.split('/')[2]);
      const parts = route.split('/');
      if (parts[3] === 'accept') demo.acceptFriend(id);
      else if (s.friends.some(f => f.with === id)) s.friends = s.friends.filter(f => f.with !== id);
      demo.save();
      return { ok: true, state: demoFriendState(id) };
    }
    /* ---- групповые чаты (демо): те же правила, что на сервере ---- */
    if (route === '/groups' && method === 'GET') {
      need();
      const meId = s.ownerId || 'me';
      const groups = s.groups.filter(g => (s.groupMembers || []).some(m => m.group_id === g.id && m.owner_id === meId));
      return {
        groups: groups.map(g => {
          const members = (s.groupMembers || []).filter(m => m.group_id === g.id).map(m => demo.memberCard(m.owner_id)).filter(Boolean);
          const msgs = s.groupMessages.filter(x => x.group_id === g.id);
          const last = msgs.slice(-1)[0] || null;
          const read = (s.groupReads || {})[g.id] || 0;
          return {
            id: g.id, kind: 'group', title: demo.groupTitle(g).title, title_shared: g.title, owner: g.owner_id === meId, members,
            created_at: g.created_at,
            last: last ? {
              id: last.id, text: last.text, sticker: !!last.sticker, from_owner: last.from_owner,
              from_me: last.from_owner === 'me', from_name: (demo.memberCard(last.from_owner) || {}).pet ? demo.memberCard(last.from_owner).pet.name : '', created_at: last.created_at,
            } : null,
            unread: msgs.filter(x => x.id > read && x.from_owner !== 'me').length,
            muted: demo.muted(g.id),
            hidden: demo.hidden('group', g.id, last),
          };
        }),
        demo: true,
      };
    }
    if (route === '/groups' && method === 'POST') {
      need();
      const title = clean(body.title, 40) || 'Группа';
      const ids = (Array.isArray(body.members) ? body.members : []).filter(id => id !== 'me');
      if (!ids.length) throw bad('Отметьте хотя бы одного друга');
      ids.forEach((id) => {
        if (demo.friendState(id) !== 'friends') throw bad('Добавить в группу можно только друзей', 403);
      });
      const g = { id: demo.next('group'), title, owner_id: s.ownerId || 'me', created_at: new Date().toISOString() };
      s.groups.push(g);
      const myId = s.ownerId || 'me';
      [myId, ...new Set(ids)].forEach(id => s.groupMembers.push({ group_id: g.id, owner_id: id, joined_at: new Date().toISOString() }));
      demo.save();
      return { group: { id: g.id, kind: 'group', title, owner: true, members: s.groupMembers.filter(m => m.group_id === g.id).map(m => demo.memberCard(m.owner_id)).filter(Boolean) }, demo: true };
    }
    let gm = route.match(/^\/groups\/(\d+)$/);
    if (gm && method === 'GET') {
      need();
      const meId = s.ownerId || 'me';
      const g = s.groups.find(x => x.id === Number(gm[1]) && s.groupMembers.some(m => m.group_id === x.id && m.owner_id === meId));
      if (!g) throw bad('Группа не найдена', 404);
      const members = s.groupMembers.filter(m => m.group_id === g.id)
        .map(m => { const c = demo.memberCard(m.owner_id); return c ? Object.assign(c, { owner: m.owner_id === g.owner_id }) : null; })
        .filter(Boolean);
      const friends = g.owner_id !== meId ? [] : s.friends.filter(f => f.status === 'accepted' && !s.groupMembers.some(m => m.group_id === g.id && m.owner_id === f.with))
        .map(f => demo.memberCard(f.with)).filter(Boolean);
      const invites = g.owner_id !== meId ? [] : Object.values(s.invites || {})
        .filter(i => i.group_id === g.id)
        .map(i => ({ created_at: i.created_at || i.expires_at, expires_at: i.expires_at, uses: i.uses, max_uses: i.max_uses, alive: new Date(i.expires_at).getTime() > Date.now() && i.uses < i.max_uses }));
      return { group: { id: g.id, kind: 'group', title: demo.groupTitle(g).title, title_shared: g.title, my_title: demo.groupTitle(g).title === g.title ? null : demo.groupTitle(g).title, owner: g.owner_id === meId, owner_nick: g.owner_id === meId ? s.owner.nick : '', members, friends, invites, created_at: g.created_at }, demo: true };
    }
    if (gm && method === 'PATCH') {
      need();
      const g = s.groups.find(x => x.id === Number(gm[1]));
      if (!g) throw bad('Группа не найдена', 404);
      const title = clean(body.title, 40);
      if (!title) throw bad('Введите название группы');
      // те же два права, что на сервере: создатель — для всех, участник — своё
      if (body.personal) {
        s.groupAliases = s.groupAliases || {};
        const me = s.ownerId || 'me';
        s.groupAliases[me] = s.groupAliases[me] || {};
        if (title === g.title) delete s.groupAliases[me][g.id];
        else s.groupAliases[me][g.id] = title;
        demo.save();
        return { ok: true, title, personal: true, demo: true };
      }
      if (g.owner_id !== (s.ownerId || 'me')) throw bad('Название для всех меняет только создатель. Можно задать своё название — оно видно только вам', 403);
      g.title = title;
      // как на сервере: личные названия участников устарели вместе со старым
      // общим — иначе у соседа остаётся прежнее имя и выглядит это как баг
      if (s.groupAliases) Object.keys(s.groupAliases).forEach((who) => { delete s.groupAliases[who][g.id]; });
      demo.save();
      return { ok: true, title: g.title, demo: true };
    }
    gm = route.match(/^\/groups\/(\d+)\/members$/);
    if (gm && method === 'POST') {
      need();
      const g = s.groups.find(x => x.id === Number(gm[1]));
      if (!g) throw bad('Группа не найдена', 404);
      if (g.owner_id !== (s.ownerId || 'me')) throw bad('Добавлять участников может только создатель группы', 403);
      const ids = (Array.isArray(body.members) ? body.members : []);
      if (!ids.length) throw bad('Отметьте хотя бы одного друга');
      ids.forEach((id) => {
        if (demo.friendState(id) !== 'friends') throw bad('Добавить можно только друзей', 403);
      });
      let added = 0;
      ids.forEach((id) => {
        if (s.groupMembers.some(m => m.group_id === g.id && m.owner_id === id)) return;
        s.groupMembers.push({ group_id: g.id, owner_id: id, joined_at: new Date().toISOString() });
        added += 1;
      });
      demo.save();
      return { ok: true, added, demo: true };
    }
    gm = route.match(/^\/groups\/(\d+)\/members\/([^/]+)$/);
    if (gm && method === 'DELETE') {
      need();
      const g = s.groups.find(x => x.id === Number(gm[1]));
      if (!g) throw bad('Группа не найдена', 404);
      const target = decodeURIComponent(gm[2]);
      const myId = s.ownerId || 'me';
      if (target === myId && g.owner_id === myId) throw bad('Создатель не может выйти из своей группы — удалите группу целиком', 409);
      if (target !== myId && g.owner_id !== myId) throw bad('Удалять участников может только создатель группы', 403);
      s.groupMembers = s.groupMembers.filter(m => !(m.group_id === g.id && m.owner_id === target));
      demo.save();
      return { ok: true, removed: target, demo: true };
    }
    gm = route.match(/^\/groups\/(\d+)$/);
    if (gm && method === 'DELETE') {
      need();
      const g = s.groups.find(x => x.id === Number(gm[1]));
      if (!g) throw bad('Группа не найдена', 404);
      if (g.owner_id !== (s.ownerId || 'me')) throw bad('Удалить группу может только создатель', 403);
      s.groups = s.groups.filter(x => x.id !== g.id);
      s.groupMembers = s.groupMembers.filter(m => m.group_id !== g.id);
      s.groupMessages = s.groupMessages.filter(x => x.group_id !== g.id);
      demo.save();
      return { ok: true, demo: true };
    }
    gm = route.match(/^\/groups\/(\d+)\/read$/);
    if (gm && method === 'POST') {
      need();
      const id = Number(gm[1]);
      const msgs = s.groupMessages.filter(x => x.group_id === id);
      const lastId = msgs.length ? msgs[msgs.length - 1].id : 0;
      s.groupReads = s.groupReads || {};
      s.groupReads[id] = Math.max(s.groupReads[id] || 0, Math.min(Number(body.last_id) || 0, lastId));
      s.hidden = (s.hidden || []).filter(h => !(h.kind === 'group' && h.ref_id === id));
      demo.save();
      return { ok: true, last_id: s.groupReads[id], demo: true };
    }
    gm = route.match(/^\/groups\/(\d+)\/messages$/);
    if (gm && method === 'GET') {
      need();
      const id = Number(gm[1]);
      const meId = s.ownerId || 'me';
      const g = s.groups.find(x => x.id === id && s.groupMembers.some(m => m.group_id === x.id && m.owner_id === meId));
      if (!g) throw bad('Группа не найдена', 404);
      const after = Number(qs.get('after')) || 0;
      const before = Number(qs.get('before')) || 0;
      const limit = Math.min(Math.max(Number(qs.get('limit')) || 50, 1), 100);
      const members = s.groupMembers.filter(m => m.group_id === id)
        .map(m => { const c = demo.memberCard(m.owner_id); return c ? Object.assign(c, { owner: m.owner_id === g.owner_id }) : null; })
        .filter(Boolean);
      // те же три режима, что на сервере: что нового, первая порция, история вверх
      const allMsgs = s.groupMessages.filter(x => x.group_id === id);
      let slice;
      let hasMore = false;
      if (before) {
        slice = allMsgs.filter(x => x.id < before).slice(-limit);
        hasMore = allMsgs.some(x => x.id < (slice.length ? slice[0].id : 0));
      } else if (after) {
        slice = allMsgs.filter(x => x.id > after);
      } else {
        slice = allMsgs.slice(-limit);
        hasMore = allMsgs.length > slice.length;
      }
      return {
        group: { id, title: g.title, owner: g.owner_id === meId, members },
        messages: slice.map(x => {
          const card = demo.memberCard(x.from_owner) || {};
          const mine = x.from_owner === meId;
          return {
            id: x.id, from_me: mine, from_owner: x.from_owner,
            // своя подпись — по настройке профиля, чужая — как её записали в сообщении
            author: mine
              ? demo.authorName(card.pet && card.pet.name, demo.myAlias())
              : (x.sender_name || demo.authorName(card.pet && card.pet.name, x.sender_as) || card.nick || 'Участник'),
            author_as: mine ? demo.myAlias() : (x.sender_as || 'pet'),
            avatar: card.avatar || '🐕',
            text: x.text, sticker: !!x.sticker, created_at: x.created_at,
          };
        }),
        has_more: hasMore,
        demo: true,
      };
    }
    if (gm && method === 'POST') {
      need();
      const id = Number(gm[1]);
      const g = s.groups.find(x => x.id === id);
      if (!g || !s.groupMembers.some(m => m.group_id === id && m.owner_id === (s.ownerId || 'me'))) throw bad('Группа не найдена', 404);
      const text = clean(body.text, MAX_MESSAGE);
      if (!text) throw bad('Пустое сообщение');
      if (body.sticker && !STICKERS.includes(text)) throw bad('Неизвестный стикер');
      const msg = { id: demo.next('msg'), group_id: id, from_owner: 'me', text, sticker: body.sticker ? 1 : 0, created_at: new Date().toISOString() };
      s.groupMessages.push(msg);
      // написал сам — переписка снова нужна в списке
      s.hidden = (s.hidden || []).filter(h => !(h.kind === 'group' && h.ref_id === id));
      demo.save();
      // в демо «друзья» отвечают в группе — чтобы чат был живым
      const others = s.groupMembers.filter(m => m.group_id === id && m.owner_id !== (s.ownerId || 'me')).map(m => m.owner_id);
      if (others.length) {
        const who = others[Math.floor(Math.random() * others.length)];
        setTimeout(() => {
          const st = demo.load();
          st.groupMessages.push({ id: demo.next('msg'), group_id: id, from_owner: who, text: 'Мы придём 🐾', sticker: 0, created_at: new Date().toISOString() });
          demo.save();
          window.dispatchEvent(new CustomEvent('tail:chat', { detail: { groupId: id } }));
        }, 1600 + Math.random() * 1200);
      }
      const me = demo.memberCard('me') || {};
      const as = demo.myAlias();
      return { message: { id: msg.id, from_me: true, from_owner: 'me', author: demo.authorName(me.pet && me.pet.name, as), author_as: as, avatar: me.avatar || '🐕', text, sticker: !!msg.sticker, created_at: msg.created_at }, demo: true };
    }

    /* ---- приглашения в группу (демо): те же правила, что на сервере ---- */
    let inv = route.match(/^\/groups\/(\d+)\/invite$/);
    if (inv) {
      need();
      const gid = Number(inv[1]);
      const g = s.groups.find(x => x.id === gid);
      if (!g) throw bad('Группа не найдена', 404);
      if (g.owner_id !== (s.ownerId || 'me')) throw bad('Приглашение создаёт только создатель группы', 403);
      s.invites = s.invites || {};
      if (method === 'POST') {
        const hours = Math.min(Math.max(Number(body.hours) || 24, 1), 24 * 14);
        const token = Math.random().toString(16).slice(2, 10) + Math.random().toString(16).slice(2, 10)
          + Math.random().toString(16).slice(2, 10) + Math.random().toString(16).slice(2, 10);
        s.invites[token] = {
          group_id: gid, created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + hours * 3600e3).toISOString(), uses: 0, max_uses: 20,
        };
        demo.save();
        return { invite: { token, link: './?join=' + token, expires_at: s.invites[token].expires_at, max_uses: 20 }, demo: true };
      }
      if (method === 'DELETE') {
        Object.keys(s.invites).forEach((t) => { if (s.invites[t].group_id === gid) delete s.invites[t]; });
        demo.save();
        return { ok: true, demo: true };
      }
    }
    inv = route.match(/^\/invites\/([0-9a-f]+)$/);
    if (inv && method === 'GET') {
      const info = (s.invites || {})[inv[1]];
      if (!info) throw bad('Ссылка недействительна или отозвана', 404);
      const g = s.groups.find(x => x.id === info.group_id);
      if (!g) throw bad('Группы больше нет', 404);
      const members = s.groupMembers.filter(m => m.group_id === g.id).map(m => demo.memberCard(m.owner_id)).filter(Boolean);
      const expired = new Date(info.expires_at).getTime() < Date.now();
      return {
        group: { id: g.id, title: g.title, members: members.length, member_list: members.slice(0, 6).map(m => ({ nick: m.nick, avatar: m.avatar })) },
        owner_nick: (demo.memberCard(g.owner_id) || {}).nick || '',
        expired,
        used_up: info.uses >= info.max_uses,
        usable: !expired && info.uses < info.max_uses,
        expires_at: info.expires_at,
        demo: true,
      };
    }
    inv = route.match(/^\/invites\/([0-9a-f]+)\/join$/);
    if (inv && method === 'POST') {
      need();
      const info = (s.invites || {})[inv[1]];
      if (!info) throw bad('Ссылка недействительна или отозвана', 404);
      if (new Date(info.expires_at).getTime() < Date.now()) throw bad('Срок действия ссылки истёк', 410);
      const g = s.groups.find(x => x.id === info.group_id);
      if (!g) throw bad('Группы больше нет', 404);
      const meId = s.ownerId || 'me';
      if (s.groupMembers.some(m => m.group_id === g.id && m.owner_id === meId)) {
        return { ok: true, group: { id: g.id, title: g.title }, already: true, demo: true };
      }
      if (info.uses >= info.max_uses) throw bad('По этой ссылке уже вступили — попросите новую', 410);
      if (s.groupMembers.filter(m => m.group_id === g.id).length >= 21) throw bad('В группе уже 21 участник — больше нельзя', 409);
      s.groupMembers.push({ group_id: g.id, owner_id: meId, joined_at: new Date().toISOString() });
      info.uses += 1;
      demo.save();
      return { ok: true, group: { id: g.id, title: g.title }, demo: true };
    }

    /* ---- «не беспокоить» и скрытие из списка (демо) ---- */
    let mm = route.match(/^\/groups\/(\d+)\/mute$/);
    if (mm) {
      need();
      const id = Number(mm[1]);
      const g = s.groups.find(x => x.id === id && s.groupMembers.some(m => m.group_id === x.id && m.owner_id === (s.ownerId || 'me')));
      if (!g) throw bad('Группа не найдена', 404);
      s.groupMutes = s.groupMutes || {};
      if (method === 'POST') {
        const minutes = Number(body.minutes);
        let until = null;
        if (minutes > 0) until = new Date(Date.now() + Math.min(minutes, 30 * 24 * 60) * 60e3).toISOString();
        else if (minutes === 0) until = new Date(Date.now() + 8 * 3600e3).toISOString();
        s.groupMutes[id] = until;
        demo.save();
        return { ok: true, muted: true, until, demo: true };
      }
      if (method === 'DELETE') {
        delete s.groupMutes[id];
        demo.save();
        return { ok: true, muted: false, demo: true };
      }
    }
    mm = route.match(/^\/chats\/(group|thread)\/(\d+)\/hide$/);
    if (mm) {
      need();
      const kind = mm[1];
      const id = Number(mm[2]);
      if (kind === 'group' && !s.groups.some(x => x.id === id && s.groupMembers.some(m => m.group_id === x.id && m.owner_id === (s.ownerId || 'me')))) {
        throw bad('Группа не найдена', 404);
      }
      if (kind === 'thread' && !s.threads.some(x => x.id === id)) throw bad('Диалог не найден', 404);
      s.hidden = (s.hidden || []).filter(h => !(h.kind === kind && h.ref_id === id));
      if (method === 'POST') s.hidden.push({ kind, ref_id: id, at: new Date().toISOString() });
      demo.save();
      return { ok: true, kind, id, hidden: method === 'POST', demo: true };
    }

    if (route === '/search' && method === 'GET') {
      need();
      const term = String(qs.get('q') || '').trim().toLowerCase();
      if (term.length < 2) throw bad('Введите хотя бы 2 символа ника');
      const found = demo.neighbours()
        .filter(p => p.nick.includes(term) && (p.privacy !== 'friends' || demoFriendState(p.id) === 'friends'))
        .filter(p => !s.blockedOwners.some(b => b.id === p.id))
        .slice(0, 12)
        .map(p => Object.assign(demo.personCard(p), { state: demoFriendState(p.id) }));
      return { results: found, query: term, demo: true };
    }
    if (route.startsWith('/people/') && method === 'GET') {
      need();
      const p = demo.neighbourByNick(decodeURIComponent(route.slice(8)));
      if (!p) throw bad('Пользователь не найден', 404);
      const st = demoFriendState(p.id);
      if (p.privacy === 'friends' && st !== 'friends') throw bad('Профиль скрыт настройками приватности', 403);
      return { person: Object.assign(demo.personCard(p), { state: st }), demo: true };
    }
    if (route === '/settings/privacy' && method === 'POST') {
      const acc = need() && accNow();
      const value = String(body.privacy || '');
      if (!['public', 'friends'].includes(value)) throw bad('Неизвестный режим приватности');
      if (acc) { acc.privacy = value; demo.save(); }
      return { ok: true, privacy: value, demo: true, text: value === 'friends'
        ? 'Ник скрыт: находить и видеть вас в «рядом» могут только друзья'
        : 'Ник открыт: вас можно найти по нику и увидеть в «рядом»' };
    }
    if (route === '/blocks' && method === 'GET') {
      need();
      return { blocked: s.blockedOwners.slice(), demo: true };
    }
    if (route === '/blocks' && method === 'POST') {
      need();
      const target = body.owner_id ? demo.neighbourById(String(body.owner_id)) : demo.neighbourByNick(String(body.nick || '').toLowerCase());
      if (!target) throw bad('Пользователь не найден', 404);
      if (!s.blockedOwners.some(b => b.id === target.id)) s.blockedOwners.push({ id: target.id, nick: target.nick });
      s.friends = s.friends.filter(f => f.with !== target.id);
      demo.save();
      return { ok: true, blocked: { id: target.id, nick: target.nick }, demo: true };
    }
    if (route.startsWith('/blocks/') && method === 'DELETE') {
      need();
      const id = decodeURIComponent(route.slice(8));
      s.blockedOwners = s.blockedOwners.filter(b => b.id !== id);
      demo.save();
      return { ok: true, demo: true };
    }
    if (route === '/geo/district' && method === 'GET') {
      // в демо-режиме внешнего геокодера нет: узнаём только демо-район
      const lat = Number(qs.get('lat')), lng = Number(qs.get('lng'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw bad('Нужны координаты');
      const km = zoneDistanceM(55.7353, 37.5838, lat, lng) / 1000;
      return { district: km < 3 ? 'Хамовники' : null, available: false, demo: true };
    }
    if (route === '/push/key' && method === 'GET') {
      need();
      // в статической демо-версии пуши не отправляются: нет сервера
      return { enabled: false, reason: 'демо-режим', demo: true };
    }
    if (route === '/push/subscribe' && method === 'POST') {
      need();
      if (!body.subscription) throw bad('Нужна подписка браузера');
      s.pushSubs.push({ endpoint: body.subscription.endpoint, at: new Date().toISOString() });
      demo.save();
      return { ok: true, subscriptions: s.pushSubs.length, demo: true };
    }
    if (route === '/push/subscribe' && method === 'DELETE') {
      need();
      s.pushSubs = [];
      demo.save();
      return { ok: true, subscriptions: 0, demo: true };
    }

    if (route === '/auth/consent' && method === 'POST') {
      const acc = need() && accNow();
      if (!acc) throw bad('Нужно войти в аккаунт', 401);
      acc.consent_at = new Date().toISOString();
      acc.consent_ver = clean(body.version, 40) || CONSENT_VERSION;
      demo.save();
      return { ok: true, consent_at: acc.consent_at, version: acc.consent_ver, demo: true };
    }

    if (route === '/my-data' && method === 'GET') {
      need();
      const acc = accNow();
      const mine = demo.myPets();
      const threads = s.threads.filter(t => mine.some(p => p.id === t.pet_a || p.id === t.pet_b)).map(t => ({
        id: t.id, peer: t.peer, my_pet: mine.find(p => p.id === t.pet_a || p.id === t.pet_b),
        messages: s.messages.filter(m => m.thread_id === t.id).map(m => ({ id: m.id, text: m.text, from_me: m.from_pet !== 0, created_at: m.created_at })),
      }));
      return {
        exported_at: new Date().toISOString(),
        account: { nick: acc.nick, consent_at: acc.consent_at || null, consent_version: acc.consent_ver || null, delete_requested_at: acc.delete_requested_at || null },
        pets: demo.mePets(), threads, reports: s.reports, demo: true,
        note: 'Демо-режим: данные лежат в localStorage этого браузера.',
      };
    }

    if (route === '/account/delete' && method === 'POST') {
      const acc = need() && accNow();
      if (!acc || acc.password !== String(body.password)) throw bad('Пароль не совпал — удаление не начато', 403);
      acc.delete_requested_at = new Date().toISOString();
      s.owner = null; s.ownerId = null;
      demo.save();
      return { ok: true, text: 'Аккаунт удаляется. Данные стираются через 30 дней — до этого можно передумать и войти снова.', delete_after_days: 30, demo: true };
    }

    if (route === '/account/cancel-delete' && method === 'POST') {
      const acc = need() && accNow();
      if (acc) acc.delete_requested_at = null;
      demo.save();
      return { ok: true, text: 'Удаление отменено, данные на месте', demo: true };
    }

    if (route === '/auth/register' && method === 'POST') {
      const nick = clean(body.nick, 20).toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{2,19}$/.test(nick)) throw bad('Ник: 3–20 символов, латиница, цифры, точка, дефис или подчёркивание');
      if (String(body.password || '').length < 8) throw bad('Пароль короче 8 символов');
      if (demo.account(nick)) throw bad('Этот ник уже занят, придумайте другой', 409);
      const pet = body.pet || {};
      const id = demo.next('pet');
      // демо-режим: «код восстановления» тоже выдаём, чтобы сценарий совпадал с сервером
      const recovery = (Math.random().toString(36).slice(2, 6) + '-' + Math.random().toString(36).slice(2, 6) + '-' +
        Math.random().toString(36).slice(2, 6) + '-' + Math.random().toString(36).slice(2, 6)).toLowerCase();
      const account = {
        id: 'acc' + demo.next('owner'),
        nick,
        recovery,
        consent_at: body.consent ? new Date().toISOString() : null,
        consent_ver: body.consent ? (clean(body.consent_version, 40) || CONSENT_VERSION) : null,
        delete_requested_at: null,
        password: String(body.password), // демо: «сервер» живёт в браузере, это не настоящий пароль
        pets: [petRecord(id, pet, { gender: 'Мальчик', avatar: '🐕' })],
      };
      s.accounts.push(account);
      s.ownerId = account.id;
      s.owner = { nick };
      demo.save();
      return {
        owner: { id: account.id, nick }, pets: demo.mePets(), pet_id: id,
        recovery_code: account.recovery,
        consent_at: account.consent_at, delete_requested_at: null, demo: true,
      };
    }

    if (route === '/auth/login' && method === 'POST') {
      const nick = clean(body.nick, 20).toLowerCase();
      const account = demo.account(nick);
      // в демо тоже не подсказываем, что именно неверно
      if (!account) {
        if (!s.accounts.length) throw bad('В этом браузере ещё нет аккаунта — откройте вкладку «Регистрация»', 401);
        throw bad('Неверный ник или пароль. В демо-режиме аккаунт живёт только в том браузере, где его создали', 401);
      }
      if (account.password !== String(body.password)) throw bad('Неверный ник или пароль', 401);
      s.ownerId = account.id;
      s.owner = { nick: account.nick };
      demo.save();
      return {
        owner: { id: account.id, nick: account.nick }, pets: demo.mePets(), demo: true,
        consent_at: account.consent_at || null,
        delete_requested_at: account.delete_requested_at || null,
      };
    }

    // восстановление по коду — как на сервере
    if (route === '/auth/recover' && method === 'POST') {
      const nick = clean(body.nick, 20).toLowerCase();
      const account = demo.account(nick);
      if (!account || !account.recovery || account.recovery !== String(body.recovery_code || '').toLowerCase()) {
        throw bad('Ник или код восстановления не подошли', 401);
      }
      if (String(body.password || '').length < 8) throw bad('Пароль короче 8 символов');
      account.password = String(body.password);
      account.recovery = (Math.random().toString(36).slice(2, 6) + '-' + Math.random().toString(36).slice(2, 6) + '-' +
        Math.random().toString(36).slice(2, 6) + '-' + Math.random().toString(36).slice(2, 6)).toLowerCase();
      s.owner = null;
      s.ownerId = null;
      demo.save();
      return { owner: { id: account.id, nick: account.nick }, recovery_code: account.recovery, demo: true };
    }

    // выход закрывает только сессию: аккаунт, питомцы и переписка остаются в браузере
    if (route === '/auth/logout' && method === 'POST') { s.owner = null; s.ownerId = null; demo.save(); return { ok: true }; }

    if (route === '/pets' && method === 'POST') {
      need();
      const mine = demo.myPets();
      if (mine.length >= 5) throw bad('В демо-аккаунте до 5 питомцев');
      const id = demo.next('pet');
      demo.myPets().push(petRecord(id, body, { gender: 'Мальчик', avatar: '🐶' }));
      demo.save();
      return { pets: demo.mePets(), pet_id: id, demo: true };
    }

    if (/^\/pets\/\d+$/.test(route) && method === 'PATCH') {
      need();
      const id = Number(route.split('/')[2]);
      const pet = demo.myPets().find(p => p.id === id && p.owner_id === 'me');
      if (!pet) throw bad('Это не ваш питомец', 403);
      const patch = petRecord(id, body, {
        name: pet.name, breed: pet.breed, gender: pet.gender, avatar: pet.avatar,
        age: pet.age, weight: pet.weight, note: pet.note, health: pet.health,
      });
      // не переданные поля не затираем
      ['name', 'breed', 'gender', 'avatar', 'age', 'weight', 'note', 'health'].forEach(k => {
        if (body[k] === undefined) patch[k] = pet[k];
      });
      // подпись — только из списка значений, как на сервере
      if (body.chat_alias !== undefined) {
        patch.chat_alias = ['pet', 'nick', 'name'].includes(body.chat_alias) ? body.chat_alias : pet.chat_alias || 'pet';
      }
      Object.assign(pet, patch);
      demo.save();
      return { pets: demo.mePets(), demo: true };
    }

    if (/^\/pets\/\d+$/.test(route) && method === 'DELETE') {
      need();
      const id = Number(route.split('/')[2]);
      const mine = demo.myPets();
      if (!mine.some(p => p.id === id && p.owner_id === 'me')) throw bad('Это не ваш питомец', 403);
      if (mine.length < 2) throw bad('Нельзя удалить единственного питомца');
      const acc = accNow();
      if (acc) acc.pets = mine.filter(p => p.id !== id);
      s.threads = s.threads.filter(t => t.pet_a !== id && t.pet_b !== id);
      s.presence = s.presence.filter(x => x.pet_id !== id);
      demo.save();
      return { ok: true, pets: demo.mePets(), demo: true };
    }

    if (route === '/presence' && method === 'POST') {
      need();
      const pet = demo.myPets().find(p => p.id === body.pet_id && p.owner_id === 'me');
      if (!pet) throw bad('Это не ваш питомец', 403);
      const lat = Number(body.lat), lng = Number(body.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw bad('Нужны координаты');
      const minutes = [30, 60].includes(Number(body.minutes)) ? Number(body.minutes) : 30;
      const z = toZone(lat, lng);
      const until = new Date(Date.now() + minutes * 60e3).toISOString();
      s.presence = s.presence.filter(x => x.pet_id !== pet.id);
      s.presence.push({ pet_id: pet.id, owner_id: 'me', zone_lat: z.lat, zone_lng: z.lng, until, duration: minutes });
      demo.save();
      return { presence: { pet_id: pet.id, until, duration: minutes, zone: z }, demo: true };
    }

    if (route === '/presence' && method === 'DELETE') {
      need();
      const id = Number(qs.get('pet_id'));
      s.presence = s.presence.filter(x => x.pet_id !== id);
      demo.save();
      return { ok: true };
    }

    if (route === '/nearby' && method === 'GET') {
      need();
      const lat = Number(qs.get('lat')), lng = Number(qs.get('lng'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw bad('Нужны координаты');
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw bad('Координаты вне диапазона');
      // то же правило, что на сервере: смотреть соседей может только тот,
      // кто сам открыт к компании
      const mine = demo.myPets().map(p => p.id);
      const open = s.presence.some(x => mine.includes(x.pet_id) && new Date(x.until) > new Date());
      if (!open) {
        const err = bad('Сначала включите «Открыт к компании» — тогда увидите, кто рядом', 403);
        err.code = 'not_open';
        throw err;
      }
      const list = demoNeighbours(lat, lng).map(n => Object.assign(n, { demo_peer: true }));
      return { nearby: list, zone: toZone(lat, lng), ttl_sec: 60, demo: true };
    }

    if (route === '/threads' && method === 'GET') {
      need();
      const mine = demo.myPets();
      const out = s.threads.filter(t => mine.some(p => p.id === t.pet_a || p.id === t.pet_b)).map(t => {
        const my = mine.find(p => p.id === t.pet_a || p.id === t.pet_b);
        const peer = t.peer;
        const last = s.messages.filter(m => m.thread_id === t.id).slice(-1)[0] || null;
        const u = demoUnread(s, mine).find(x => x.thread_id === t.id);
        return {
          id: t.id, my_pet: { id: my.id, name: my.name, avatar: my.avatar }, peer,
          last: last ? { id: last.id, text: last.text, from_pet: last.from_pet, created_at: last.created_at } : null,
          unread: u ? u.unread : 0,
        };
      });
      out.sort((a, b) => String(b.last && b.last.created_at).localeCompare(String(a.last && a.last.created_at)));
      return { threads: out, demo: true };
    }

    if (route === '/threads' && method === 'POST') {
      need();
      const mine = demo.myPets().find(p => p.id === body.pet_id && p.owner_id === 'me');
      if (!mine) throw bad('Это не ваш питомец', 403);
      const peerId = body.peer_pet_id;
      let t = s.threads.find(x => x.peer && x.peer.pet_id === peerId && (x.pet_a === mine.id || x.pet_b === mine.id));
      if (!t) {
        const nb = demoNeighbours(55.7353, 37.5838).find(n => n.pet_id === peerId);
        if (!nb) throw bad('Питомец не найден', 404);
        t = { id: demo.next('thread'), pet_a: mine.id, pet_b: null, peer: { id: nb.pet_id, name: nb.name, breed: nb.breed, avatar: nb.avatar, note: nb.note }, created_at: new Date().toISOString() };
        s.threads.push(t);
        // демо-собеседник уже «писал» — чтобы переписка была живой
        s.messages.push({ id: demo.next('msg'), thread_id: t.id, from_pet: 0, text: `Привет! Мы с ${nb.name} как раз на площадке 🐾`, sticker: false, created_at: new Date(Date.now() - 120000).toISOString() });
        demo.save();
      }
      return { thread: { id: t.id, my_pet: { id: mine.id, name: mine.name, avatar: mine.avatar }, peer: t.peer }, demo: true };
    }

    // отметка прочтения и лёгкий опрос непрочитанных — как на сервере
    let m = route.match(/^\/threads\/(\d+)\/read$/);
    if (m && method === 'POST') {
      need();
      const id = Number(m[1]);
      const mine = demo.myPets();
      const t = s.threads.find(x => x.id === id && mine.some(p => p.id === x.pet_a || p.id === x.pet_b));
      if (!t) throw bad('Нет доступа к переписке', 403);
      const all = s.messages.filter(x => x.thread_id === id);
      const lastId = all.length ? all[all.length - 1].id : 0;
      s.reads = s.reads || {};
      s.reads[id] = Math.max(s.reads[id] || 0, Math.min(Number(body.last_id) || 0, lastId));
      demo.save();
      const un = demoUnread(s, mine);
      return { ok: true, last_id: s.reads[id], unread: un.reduce((n, x) => n + x.unread, 0), demo: true };
    }

    if (route === '/inbox' && method === 'GET') {
      need();
      const mine = demo.myPets();
      const items = demoUnread(s, mine);
      return { unread: items.reduce((n, i) => n + i.unread, 0), items, demo: true };
    }

    /* Уведомления кабинета в демо-режиме: свои, в localStorage. */
    if (route === '/notifications' && method === 'GET') {
      need();
      if (!Array.isArray(s.alerts)) s.alerts = [];
      const live = s.alerts.filter(a => !a.dismissed_at);
      return {
        unread: live.filter(a => !a.read_at).length,
        total: live.length,
        items: live.slice().reverse().map(a => ({ ...a, read: !!a.read_at })),
        demo: true,
      };
    }
    if (route === '/notifications/read' && method === 'POST') {
      need();
      if (!Array.isArray(s.alerts)) s.alerts = [];
      const now = new Date().toISOString();
      const b = body || {};
      s.alerts.forEach((a) => {
        if (a.dismissed_at) return;
        if (b.all === true || Number(a.id) === Number(b.id)) a.read_at = a.read_at || now;
      });
      demo.save();
      const live = s.alerts.filter(a => !a.dismissed_at);
      return { ok: true, unread: live.filter(a => !a.read_at).length, total: live.length, demo: true };
    }
    if (route === '/notifications/dismiss' && method === 'POST') {
      need();
      if (!Array.isArray(s.alerts)) s.alerts = [];
      const now = new Date().toISOString();
      const b = body || {};
      s.alerts.forEach((a) => {
        if (b.all === true || Number(a.id) === Number(b.id)) a.dismissed_at = now;
      });
      demo.save();
      const live = s.alerts.filter(a => !a.dismissed_at);
      return { ok: true, unread: live.filter(a => !a.read_at).length, total: live.length, demo: true };
    }

    m = route.match(/^\/threads\/(\d+)$/);
    if (m && method === 'GET') {
      need();
      const id = Number(m[1]);
      const mine = demo.myPets();
      const t = s.threads.find(x => x.id === id && mine.some(p => p.id === x.pet_a || p.id === x.pet_b));
      if (!t) throw bad('Нет доступа к переписке', 403);
      const my = mine.find(p => p.id === t.pet_a || p.id === t.pet_b);
      const after = Number(qs.get('after')) || 0;
      const before = Number(qs.get('before')) || 0;
      const limit = Math.min(Math.max(Number(qs.get('limit')) || 50, 1), 100);
      const allMsgs = s.messages.filter(x => x.thread_id === id);
      let slice;
      let hasMore = false;
      if (before) {
        slice = allMsgs.filter(x => x.id < before).slice(-limit);
        hasMore = allMsgs.some(x => x.id < (slice.length ? slice[0].id : 0));
      } else if (after) {
        slice = allMsgs.filter(x => x.id > after);
      } else {
        slice = allMsgs.slice(-limit);
        hasMore = allMsgs.length > slice.length;
      }
      /*
       * Подпись автора в демо. Своё сообщение — по настройке «от чьего имени»,
       * чужое — по сохранённой в сообщении подписи (как на сервере: снимок,
       * а не пересчёт по текущей карточке). Старые демо-сообщения подписи не
       * имеют — для них берём кличку собеседника.
       */
      const as = demo.myAlias();
      const mineCard = demo.memberCard('me') || {};
      const messages = slice
        .map(x => {
          const mineMsg = x.from_pet === my.id;
          const author = mineMsg
            ? demo.authorName(mineCard.pet && mineCard.pet.name, as)
            : (x.sender_name || (t.peer && t.peer.name) || 'Собеседник');
          return { id: x.id, from_me: mineMsg, text: x.text, sticker: !!x.sticker, created_at: x.created_at, author, author_as: mineMsg ? as : (x.sender_as || 'pet') };
        });
      return { thread: { id, my_pet: { id: my.id, name: my.name, avatar: my.avatar }, peer: t.peer }, messages, has_more: hasMore, demo: true };
    }

    m = route.match(/^\/threads\/(\d+)\/messages$/);
    if (m && method === 'POST') {
      need();
      const id = Number(m[1]);
      const mine = demo.myPets();
      const t = s.threads.find(x => x.id === id && mine.some(p => p.id === x.pet_a || p.id === x.pet_b));
      if (!t) throw bad('Нет доступа к переписке', 403);
      const my = mine.find(p => p.id === t.pet_a || p.id === t.pet_b);
      const text = clean(body.text, MAX_MESSAGE);
      if (!text) throw bad('Пустое сообщение');
      if (body.sticker && !STICKERS.includes(text)) throw bad('Неизвестный стикер');
      const msg = { id: demo.next('msg'), thread_id: id, from_pet: my.id, text, sticker: body.sticker ? 1 : 0, created_at: new Date().toISOString() };
      s.messages.push(msg);
      demo.save();
      // «сосед» отвечает — в демо у нас нет второго устройства
      setTimeout(() => {
        const replies = ['Отлично! Мы у входа на площадку 🐾', 'Давайте через 10 минут у пруда', 'Ок, берём мяч!', 'Супер, до встречи 👋'];
        const st = demo.load();
        st.messages.push({ id: demo.next('msg'), thread_id: id, from_pet: 0, text: replies[Math.floor(Math.random() * replies.length)], sticker: 0, created_at: new Date().toISOString() });
        demo.save();
        window.dispatchEvent(new CustomEvent('tail:chat', { detail: { threadId: id } }));
      }, 1400 + Math.random() * 1200);
      const as = demo.myAlias();
      msg.sender_as = as;
      msg.sender_name = demo.authorName(my.name, as);
      const mineCard2 = demo.memberCard('me') || {};
      return { message: { id: msg.id, from_me: true, text, sticker: !!msg.sticker, created_at: msg.created_at, author: msg.sender_name, author_as: as, avatar: mineCard2.avatar || '🐕' }, peer: t.peer, demo: true };
    }

    if (route === '/report' && method === 'POST') {
      need();
      if (!['spam', 'rude', 'adult', 'other'].includes(body.reason)) throw bad('Неизвестная причина');
      s.reports.push({ thread_id: body.thread_id || null, pet_id: body.pet_id || null, reason: body.reason, created_at: new Date().toISOString() });
      demo.save();
      return { ok: true, text: 'Жалоба отправлена модератору', demo: true };
    }

    if (route === '/block' && method === 'POST') {
      need();
      s.blocks.push({ pet_id: body.pet_id });
      demo.save();
      return { ok: true, demo: true };
    }

    throw bad('Не найдено', 404);
  }

  /* ================= выбор режима ================= */
  let mode = 'checking'; // live | demo
  let ready = null;

  async function probe() {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2500);
      const res = await fetch(BASE + '/me', { credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error('no api');
      const data = await res.json();
      mode = 'live';
      return data;
    } catch {
      mode = 'demo';
      return demoApi('GET', '/me');
    }
  }

  async function call(method, path, body) {
    if (mode === 'checking') await ready;
    if (mode === 'demo') {
      await new Promise(r => setTimeout(r, 60)); // имитация сети, чтобы UI успевал показать состояние
      return demoApi(method, path, body || {});
    }
    const res = await fetch(BASE + path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) throw bad(data.error || 'Ошибка сети', res.status);
    return data;
  }

  /* ================= места по всей России (OpenStreetMap) =================
   * Боевой режим: запрос к /geo/places, там кэш на сервере.
   * Демо-режим (GitHub Pages без бэкенда): Overpass напрямую из браузера, у
   * него открыт CORS. Результат одинаковый по формату, поэтому справочник о
   * режиме не думает.
   *
   * Кэш в localStorage на сутки: без него каждое открытие справочника
   * дёргало бы чужой сервис, а в электричке без сети список был бы пустым.
   */
  const PLACES_KEY = 'tail-osm-places-v1';
  const PLACES_TTL = 24 * 3600e3;
  /* Пустой ответ не кэшируем: иначе после одного сбоя зеркала справочник на
     сутки остался бы пустым. Непустой — не больше 12 ячеек. */
  /* Тот же порядок, что на сервере: первым — зеркало, доступное из России. */
  const OVERPASS = [
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass-api.de/api/interpreter',
  ];
  const placesCache = {
    read(cell) {
      try {
        const all = JSON.parse(localStorage.getItem(PLACES_KEY)) || {};
        const hit = all[cell];
        return hit && Date.now() - hit.at < PLACES_TTL ? hit : null;
      } catch { return null; }
    },
    write(cell, places) {
      try {
        const all = JSON.parse(localStorage.getItem(PLACES_KEY)) || {};
        all[cell] = { at: Date.now(), places };
        // держим не больше 12 ячеек: справочник не должен съесть всю квоту
        Object.keys(all).sort((a, b) => all[b].at - all[a].at).slice(12).forEach(k => { delete all[k]; });
        localStorage.setItem(PLACES_KEY, JSON.stringify(all));
      } catch { /* переполнение квоты — не критично */ }
    },
  };
  const osmCell = (lat, lng, radius) => lat.toFixed(1) + ',' + lng.toFixed(1) + ',' + Math.round(radius);

  async function osmDirect(query) {
    let lastErr = null;
    for (const url of OVERPASS) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 14000);
        const res = await fetch(url, { method: 'POST', signal: ctrl.signal, headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: query });
        clearTimeout(timer);
        if (!res.ok) { lastErr = new Error('overpass ' + res.status); continue; }
        return await res.json();
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('overpass недоступен');
  }

  async function placesNear(o) {
    const opts = o || {};
    const lat = Number(opts.lat), lng = Number(opts.lng);
    const radius = Math.max(1, Math.min(50, Number(opts.radius) || 15));
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { places: [], available: false };
    const cell = osmCell(lat, lng, radius);
    const cached = placesCache.read(cell);
    if (cached && !opts.force) return { places: cached.places, available: true, cached: true };
    const qs = `lat=${lat}&lng=${lng}&radius=${radius}`
      + `&city=${encodeURIComponent(opts.cityId || '')}&city_name=${encodeURIComponent(opts.cityName || '')}`;
    try {
      if (mode !== 'demo') {
        const out = await call('GET', '/geo/places?' + qs);
        if (out && Array.isArray(out.places)) {
          // частичный ответ (какой-то тип не успел) не кэшируем: иначе в
          // справочнике останутся одни парки без клиник
          if (out.places.length && !out.partial && !out.stale) placesCache.write(cell, out.places);
          return out;
        }
      }
      const OSM = window.TailOsm;
      if (!OSM) return { places: [], available: false };
      /* Те же правила, что на сервере: рамка режется на плитки (зеркало роняет
         bbox шире ~0,1°), каждый тип — отдельным запросом, тип без ответа или
         с пустым ответом помечает ответ частичным. Иначе демо на GitHub Pages
         показывало бы «нет связи» там, где живые данные есть. */
      const types = OSM.SOURCES.map(src => src.type);
      const groups = OSM.tileGroups(lat, lng, radius);
      const jobs = [];
      groups.forEach((g) => { types.forEach(t => jobs.push([t, g])); });
      // дома для адресов — параллельно с местами, иначе ждём их в самом конце
      // дома по всему городу, а не по первой группе плиток
      const housesPromise = Promise.all(groups.map(g => osmDirect(OSM.queryAddresses(lat, lng, radius, g))
        .then(OSM.houses, () => []))).then(parts => [].concat(...parts));
      const answers = await Promise.allSettled(
        jobs.map(([t, g]) => osmDirect(OSM.queryOne(lat, lng, radius, t, g))),
      );
      const elements = [];
      const answered = {};
      const got = {};
      const failed = {};
      let lastErr = null;
      answers.forEach((a, i) => {
        const t = jobs[i][0];
        if (a.status === 'fulfilled' && a.value && Array.isArray(a.value.elements)) {
          elements.push(...a.value.elements);
          answered[t] = (answered[t] || 0) + 1;
          got[t] = (got[t] || 0) + a.value.elements.length;
        } else {
          failed[t] = (failed[t] || 0) + 1;
          if (!lastErr) lastErr = (a.status === 'rejected' && a.reason) || new Error('overpass: пустой ответ');
        }
      });
      if (!elements.length) throw lastErr || new Error('overpass недоступен');
      const missing = types.filter(t => !answered[t] || failed[t]);
      // адрес клиники без addr:* — по ближайшему дому; не пришёл, значит просто нет
      const near = await housesPromise;
      const parsed = OSM.pick(OSM.parse({ elements }, { cityId: opts.cityId || '', cityName: opts.cityName || '' }), { lat, lng, radiusKm: radius, perType: 40 })
        .map((p) => {
          if (!/^адрес не указан/.test(p.address) || !near.length) return p;
          const hit = OSM.nearAddress(p, near);
          return hit ? { ...p, address: hit.address, addrApprox: true } : p;
        });
      if (parsed.length && !missing.length) placesCache.write(cell, parsed);
      return { places: parsed, available: true, cached: false, partial: !!missing.length, missing };
    } catch (e) {
      // сеть отвалилась, но прошлый ответ есть — показываем его
      return { places: cached ? cached.places : [], available: !!cached, cached: !!cached, error: e && e.message };
    }
  }

  window.TailApi = {
    STICKERS, AVATARS, ZONE_DEG, MAX_MESSAGE, CONSENT_VERSION,
    toZone, zoneDistanceM,
    get mode() { return mode; },
    get isDemo() { return mode === 'demo'; },
    init() { ready = probe(); return ready; },
    me: () => call('GET', '/me'),
    /* панель владельца: сервер отвечает 403 всем, у кого нет роли admin */
    adminOverview: (params) => {
      const qs = new URLSearchParams(params || {}).toString();
      return call('GET', '/admin/overview' + (qs ? '?' + qs : ''));
    },
    adminMetrics: () => call('GET', '/admin/metrics'),
    adminOwners: (params) => {
      const qs = new URLSearchParams(params || {}).toString();
      return call('GET', '/admin/owners' + (qs ? '?' + qs : ''));
    },
    adminOwner: (id) => call('GET', '/admin/owner/' + encodeURIComponent(id)),
    adminOwnerAction: (id, action) => call('POST', '/admin/owner/' + encodeURIComponent(id) + '/action', { action }),
    adminResolveReport: (id, { open, note } = {}) =>
      call('POST', '/admin/reports/' + encodeURIComponent(id), { open: !!open, note: note || '' }),
    adminBroadcastState: (params) => {
      const qs = new URLSearchParams(params || {}).toString();
      return call('GET', '/admin/broadcast' + (qs ? '?' + qs : ''));
    },
    adminBroadcastSend: (payload) => call('POST', '/admin/broadcast', payload),
    adminAudit: (limit) => call('GET', '/admin/audit' + (limit ? '?limit=' + limit : '')),
    adminHazardReports: () => call('GET', '/admin/hazard-reports'),
    adminRemoveHazard: (id, reason) => call('POST', '/admin/hazards/' + id + '/remove', { reason: reason || '' }),
    register: (nick, password, pet, consent) => call('POST', '/auth/register', { nick, password, pet, consent: !!consent }),
    login: (nick, password) => call('POST', '/auth/login', { nick, password }),
    recover: (nick, recovery_code, password) => call('POST', '/auth/recover', { nick, recovery_code, password }),
    /* сброс пароля по почте: письмо со ссылкой, потом новый пароль по токену */
    forgot: email => call('POST', '/auth/forgot', { email }),
    resetInfo: token => call('GET', '/auth/reset/' + encodeURIComponent(token)),
    resetPassword: (token, password) => call('POST', '/auth/reset', { token, password }),
    saveProfile: (patch) => call('PATCH', '/profile', patch),
    logout: () => call('POST', '/auth/logout'),
    addPet: pet => call('POST', '/pets', pet),
    savePet: (id, pet) => call('PATCH', '/pets/' + id, pet),
    deletePet: id => call('DELETE', '/pets/' + id),
    openNearby: (petId, lat, lng, minutes) => call('POST', '/presence', { pet_id: petId, lat, lng, minutes }),
    closeNearby: petId => call('DELETE', '/presence?pet_id=' + encodeURIComponent(petId)),
    nearby: (lat, lng) => call('GET', `/nearby?lat=${lat}&lng=${lng}`),
    /* метки опасностей: общие для всех, место — центр зоны ~240 м */
    hazards: (lat, lng) => call('GET', `/hazards?lat=${lat}&lng=${lng}`),
    addHazard: (type, lat, lng, comment) => call('POST', '/hazards', { type, lat, lng, comment: comment || '' }),
    confirmHazard: id => call('POST', '/hazards/' + id + '/confirm', {}),
    reportHazard: (id, reason) => call('POST', '/hazards/' + id + '/report', { reason }),
    threads: () => call('GET', '/threads'),
    startThread: (petId, peerPetId) => call('POST', '/threads', { pet_id: petId, peer_pet_id: peerPetId }),
    thread: (id, after, opts) => {
      // opts.before — история вверх (прокрутка к началу), opts.limit — размер куска
      const o = opts || {};
      const qs = [];
      if (o.before) qs.push('before=' + o.before, 'limit=' + (o.limit || 50));
      else if (after) qs.push('after=' + after);
      return call('GET', `/threads/${id}${qs.length ? '?' + qs.join('&') : ''}`);
    },
    send: (id, text, sticker) => call('POST', `/threads/${id}/messages`, { text, sticker: !!sticker }),
    markRead: (id, lastId) => call('POST', `/threads/${id}/read`, { last_id: lastId }),
    /* групповые чаты */
    groups: () => call('GET', '/groups'),
    createGroup: (title, members) => call('POST', '/groups', { title, members }),
    group: id => call('GET', '/groups/' + id),
    // personal: true — своё название, видно только мне (иначе меняет создатель)
    renameGroup: (id, title, opts) => call('PATCH', '/groups/' + id, { title, personal: !!(opts && opts.personal) }),
    addGroupMembers: (id, members) => call('POST', `/groups/${id}/members`, { members }),
    removeGroupMember: (id, ownerId) => call('DELETE', `/groups/${id}/members/${ownerId}`),
    deleteGroup: id => call('DELETE', '/groups/' + id),
    groupMessages: (id, after, opts) => {
      const o = opts || {};
      const qs = [];
      if (o.before) qs.push('before=' + o.before, 'limit=' + (o.limit || 50));
      else if (after) qs.push('after=' + after);
      return call('GET', `/groups/${id}/messages${qs.length ? '?' + qs.join('&') : ''}`);
    },
    sendGroup: (id, text, sticker) => call('POST', `/groups/${id}/messages`, { text, sticker: !!sticker }),
    markGroupRead: (id, lastId) => call('POST', `/groups/${id}/read`, { last_id: lastId }),
    /* «не беспокоить»: minutes = 0 — до утра, -1 — пока не включу */
    muteGroup: (id, minutes) => call('POST', `/groups/${id}/mute`, { minutes }),
    unmuteGroup: id => call('DELETE', `/groups/${id}/mute`),
    /* ссылка-приглашение: выдаёт создатель, вступить может любой получивший */
    createInvite: (id, hours) => call('POST', `/groups/${id}/invite`, { hours }),
    revokeInvites: id => call('DELETE', `/groups/${id}/invite`),
    inviteInfo: token => call('GET', `/invites/${encodeURIComponent(token)}`),
    joinInvite: token => call('POST', `/invites/${encodeURIComponent(token)}/join`),
    /* скрыть переписку из списка (не удалить): group | thread */
    hideChat: (kind, id) => call('POST', `/chats/${kind}/${id}/hide`),
    unhideChat: (kind, id) => call('DELETE', `/chats/${kind}/${id}/hide`),
    inbox: () => call('GET', '/inbox'),
    /* уведомления кабинета: рассылки, которые человек ещё не прочитал/удалил */
    notifications: (limit) => call('GET', '/notifications' + (limit ? '?limit=' + limit : '')),
    readNotification: id => call('POST', '/notifications/read', id === 'all' ? { all: true } : { id }),
    dismissNotification: id => call('POST', '/notifications/dismiss', id === 'all' ? { all: true } : { id }),
    consent: version => call('POST', '/auth/consent', { version }),
    myData: () => call('GET', '/my-data'),
    // мои устройства: список без токенов, отзыв одного и «выйти на остальных»
    sessions: () => call('GET', '/sessions'),
    revokeSession: id => call('DELETE', '/sessions/' + encodeURIComponent(id)),
    revokeOtherSessions: () => call('POST', '/sessions/revoke-others'),
    deleteAccount: password => call('POST', '/account/delete', { password }),
    cancelDelete: () => call('POST', '/account/cancel-delete'),
    report: (threadId, reason) => call('POST', '/report', { thread_id: threadId, reason }),
    block: petId => call('POST', '/block', { pet_id: petId }),
    /* друзья */
    friends: () => call('GET', '/friends'),
    addFriend: nick => call('POST', '/friends', { nick }),
    acceptFriend: id => call('POST', `/friends/${id}/accept`),
    declineFriend: id => call('POST', `/friends/${id}/decline`),
    removeFriend: id => call('DELETE', `/friends/${id}`),
    /* поиск людей и приватность */
    search: q => call('GET', '/search?q=' + encodeURIComponent(q)),
    person: nick => call('GET', '/people/' + encodeURIComponent(nick)),
    setPrivacy: privacy => call('POST', '/settings/privacy', { privacy }),
    /* блокировки по людям */
    blocks: () => call('GET', '/blocks'),
    blockPerson: id => call('POST', '/blocks', { owner_id: id }),
    unblockPerson: id => call('DELETE', '/blocks/' + id),
    /* район по координатам: только название, точный адрес не спрашиваем */
    district: (lat, lng) => call('GET', `/geo/district?lat=${lat}&lng=${lng}`),
    /* места вокруг точки по всей стране (OpenStreetMap, кэш в базе/браузере) */
    placesNear,
    clearPlacesCache() { try { localStorage.removeItem(PLACES_KEY); } catch {} },
    /* пуши */
    pushKey: () => call('GET', '/push/key'),
    pushSubscribe: subscription => call('POST', '/push/subscribe', { subscription, ua: navigator.userAgent.slice(0, 120) }),
    pushUnsubscribe: endpoint => call('DELETE', '/push/subscribe', endpoint ? { endpoint } : {}),
    resetDemo() { try { localStorage.removeItem(DEMO_KEY); } catch {} demo.state = null; },
  };
})();
