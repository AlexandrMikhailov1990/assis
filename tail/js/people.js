/*
 * «Хвост Рядом» — люди: поиск по нику, друзья, приватность, блокировки.
 *
 * Правила, которые здесь живут (и дублируются на сервере — сервер главный):
 *  - друга можно найти через поиск и добавить заявкой;
 *  - написать можно любому, кого нашёл, даже если он далеко;
 *  - в приватном режиме ник не виден в поиске и в «Рядом» — только друзьям;
 *  - заблокированный не пишет и не находится поиском.
 *
 * Модуль пользуется публичным интерфейсом window.TailApp и window.TailPush,
 * в кишки приложения не лезет.
 */
(() => {
  'use strict';

  const T = () => window.TailApp;
  const $ = (sel) => document.querySelector(sel);

  const state = { friends: null, blocks: [], busy: false };

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  function toast(text, kind) {
    T().toast(text, { icon: kind === 'warn' ? 'warn' : 'check', kind: kind || 'ok' });
  }

  /** Открыть кабинет людей; если не вошли — сперва окно входа в аккаунт. */
  function openPeople(then) {
    const app = T();
    if (!app.relay.owner) {
      app.toast('Сначала войдите в аккаунт — по нику, без телефона и почты', { icon: 'lock', kind: 'warn' });
      window.TailUi.openAccount ? window.TailUi.openAccount(then) : app.openAccount();
      return;
    }
    app.openModal('modal-people');
    loadFriends();
    if (then) state.afterLogin = then;
  }

  /* ---------------- рендер ---------------- */

  function petLine(person) {
    const pet = (person.pets || [])[0];
    return pet ? `${esc(pet.avatar || '🐕')} ${esc(pet.name)}${pet.breed ? ' · ' + esc(pet.breed) : ''}` : 'без питомца';
  }

  function actionButtons(person) {
    const st = person.state || 'none';
    const id = esc(person.id);
    const write = `<button class="person-btn primary" data-act="write" data-id="${id}" data-nick="${esc(person.nick)}">Написать</button>`;
    if (st === 'friends') {
      return `${write}<button class="person-btn" data-act="unfriend" data-id="${id}">Удалить из друзей</button>
        <button class="person-btn danger-ghost" data-act="block" data-id="${id}" data-nick="${esc(person.nick)}">Заблокировать</button>`;
    }
    if (st === 'pending_out') {
      return `${write}<button class="person-btn" data-act="cancel" data-id="${id}">Отменить заявку</button>`;
    }
    if (st === 'pending_in') {
      return `${write}<button class="person-btn primary" data-act="accept" data-id="${id}">Принять заявку</button>
        <button class="person-btn" data-act="decline" data-id="${id}">Отклонить</button>`;
    }
    return `${write}<button class="person-btn" data-act="add" data-nick="${esc(person.nick)}">В друзья</button>
      <button class="person-btn danger-ghost" data-act="block" data-id="${id}" data-nick="${esc(person.nick)}">Заблокировать</button>`;
  }

  function personRow(person, note) {
    const badge = (person.state === 'friends' || person.is_friend) ? '<span class="person-badge">друг</span>'
      : person.state === 'pending_out' ? '<span class="person-badge muted">заявка отправлена</span>'
        : person.state === 'pending_in' ? '<span class="person-badge hot">хочет дружить</span>' : '';
    const pres = person.presence;
    const walk = pres
      ? `<span class="person-walk">гуляет рядом${pres.pet && pres.pet.name ? ' · ' + esc(pres.pet.name) : ''}</span>`
      : '';
    return `<div class="person-row">
      <div class="person-ava">${esc((person.pets && person.pets[0] && person.pets[0].avatar) || '🐕')}</div>
      <div class="person-main">
        <b>@${esc(person.nick)} ${badge}</b>
        <small>${note || petLine(person)} ${walk}</small>
      </div>
      <div class="person-actions">${actionButtons(person)}</div>
    </div>`;
  }

  /** Список заблокированных: видно, кого можно вернуть. */
  function renderBlocks() {
    const box = $('#people-blocked');
    if (!box) return;
    const list = state.blocks || [];
    const wrap = $('#people-blocked-block');
    if (wrap) wrap.classList.toggle('hidden', !list.length);
    box.innerHTML = list.map((p) => `<div class="person-row">
      <div class="person-ava">🚫</div>
      <div class="person-main"><b>@${esc(p.nick)}</b><small>не может писать и находить вас</small></div>
      <div class="person-actions"><button class="person-btn" data-act="unblock" data-id="${esc(p.id)}">Разблокировать</button></div>
    </div>`).join('');
  }

  function renderFriends() {
    const f = state.friends;
    if (!f) return;
    const incoming = $('#friends-incoming');
    const all = $('#friends-all');
    const outgoing = $('#friends-outgoing');
    if (incoming) {
      incoming.innerHTML = f.incoming.length
        ? f.incoming.map((p) => personRow(p, 'хочет добавить вас в друзья')).join('')
        : '<p class="people-empty">Новых заявок нет</p>';
    }
    if (all) {
      all.innerHTML = f.friends.length
        ? f.friends.map((p) => personRow(p, p.presence ? 'гуляет рядом' : 'можно написать в любой момент')).join('')
        : '<p class="people-empty">Пока нет друзей. Найдите человека по нику — и добавьте.</p>';
    }
    if (outgoing) {
      outgoing.innerHTML = f.outgoing.map((p) => personRow(p, 'ждём ответа')).join('');
      const block = $('#friends-outgoing-block');
      if (block) block.classList.toggle('hidden', !f.outgoing.length);
    }
    const incCount = $('#friends-incoming-count');
    if (incCount) incCount.textContent = f.incoming.length ? `${f.incoming.length} новых` : '';
    const cnt = $('#friends-count');
    if (cnt) cnt.textContent = f.friends.length ? `${f.friends.length}` : '';
    renderStrip();
    renderBlocks();
    const privacy = $('#set-privacy');
    if (privacy) privacy.checked = f.privacy === 'friends';
    renderPrivacy(f.privacy);
    syncAccountBadge();
  }

  function renderPrivacy(value) {
    const hidden = value === 'friends';
    const st = $('#privacy-state');
    const desc = $('#privacy-desc');
    if (st) st.textContent = hidden ? 'только друзья' : 'ник открыт';
    if (desc) {
      desc.textContent = hidden
        ? 'В поиске и в «Рядом» вас не видно. Друзья могут найти, увидеть и написать'
        : 'Вас можно найти по нику и увидеть в «Рядом»';
    }
  }

  /** Полоска друзей на экране «Рядом»: гуляют рядом — первыми. */
  function renderStrip() {
    const box = $('#friends-strip');
    if (!box) return;
    const list = (state.friends && state.friends.friends) || [];
    if (!list.length) {
      box.innerHTML = '<button class="friend-add" data-act="find"><span>+</span> Найти друга по нику</button>';
      return;
    }
    const sorted = list.slice().sort((a, b) => (b.presence ? 1 : 0) - (a.presence ? 1 : 0));
    box.innerHTML = sorted.map((p) => `<button class="friend-chip ${p.presence ? 'walking' : ''}" data-act="write" data-id="${esc(p.id)}" data-nick="${esc(p.nick)}">
        <span class="fc-ava">${esc((p.pets && p.pets[0] && p.pets[0].avatar) || '🐕')}</span>
        <span class="fc-nick">@${esc(p.nick)}</span>
        ${p.presence ? '<span class="fc-dot" title="гуляет рядом"></span>' : ''}
      </button>`).join('') + '<button class="friend-add" data-act="find"><span>+</span> ещё</button>';
  }

  /* ---------------- данные ---------------- */

  async function loadFriends() {
    const app = T();
    if (!app.relay.owner) { state.friends = null; renderStrip(); return null; }
    try {
      const [friends, blocks] = await Promise.all([app.API.friends(), app.API.blocks().catch(() => ({ blocked: [] }))]);
      state.friends = friends;
      state.blocks = blocks.blocked || [];
      renderFriends();
      return state.friends;
    } catch (e) {
      state.friends = { friends: [], incoming: [], outgoing: [], privacy: 'public' };
      renderFriends();
      return null;
    }
  }

  function syncAccountBadge() {
    const inc = (state.friends && state.friends.incoming.length) || 0;
    const people = $('#set-people-name');
    if (people) {
      people.textContent = inc ? `${inc} заявк${inc === 1 ? 'а' : 'и'} в друзья · поиск по нику` : 'найти по нику, заявки, приватность';
    }
    const row = $('#set-people-row');
    if (row) row.classList.toggle('has-badge', inc > 0);
    const app = T();
    app.relay.friendsIncoming = inc;
    ['#btn-account-top', '#nearby-account'].forEach((sel) => {
      const el = document.querySelector(sel);
      if (el) el.classList.toggle('has-requests', inc > 0);
    });
  }

  /** Поиск по нику. */
  async function search() {
    const app = T();
    const input = $('#people-q');
    const box = $('#people-results');
    const q = (input && input.value || '').trim().toLowerCase();
    if (!box) return;
    if (q.length < 2) {
      box.innerHTML = '<p class="people-empty">Введите хотя бы 2 символа ника</p>';
      return;
    }
    box.innerHTML = '<p class="people-empty">Ищем…</p>';
    try {
      const res = await app.API.search(q);
      if (!res.results.length) {
        box.innerHTML = `<p class="people-empty">Никого с ником «${esc(q)}» не нашли.<br><span class="micro">Возможно, человек включил приватный режим — тогда его видно только друзьям.</span></p>`;
        return;
      }
      box.innerHTML = res.results.map((p) => personRow(p, null)).join('');
    } catch (e) {
      box.innerHTML = `<p class="people-empty">${esc(e.message || 'Поиск не удался')}</p>`;
    }
  }

  /** Начать переписку с человеком: через его питомца (диалог всегда про собак). */
  async function writeTo(personId, nick) {
    const app = T();
    try {
      let person = (state.friends ? [...state.friends.friends, ...state.friends.incoming, ...state.friends.outgoing] : [])
        .find((p) => String(p.id) === String(personId));
      if (!person || !person.pets || !person.pets.length) {
        const res = await app.API.person(nick);
        person = res.person;
      }
      const pet = (person.pets || [])[0];
      if (!pet) { toast('У этого человека нет питомца — переписка недоступна', 'warn'); return; }
      app.closeModal('modal-people');
      app.startChatWith(pet.id);
    } catch (e) {
      toast(e.message || 'Не удалось открыть переписку', 'warn');
    }
  }

  /* ---------------- действия ---------------- */

  async function act(act_, el) {
    const app = T();
    if (state.busy) return;
    const id = el.dataset.id;
    const nick = el.dataset.nick;
    const run = async (fn, okText) => {
      state.busy = true;
      try {
        await fn();
        if (okText) toast(okText);
        await loadFriends();
        if ($('#people-q') && $('#people-q').value.trim().length >= 2) search();
      } catch (e) {
        toast(e.message || 'Не получилось', 'warn');
      } finally {
        state.busy = false;
      }
    };
    switch (act_) {
      case 'find':
        openPeople();
        setTimeout(() => { const i = $('#people-q'); if (i) i.focus(); }, 150);
        break;
      case 'add':
        await run(() => app.API.addFriend(nick), 'Заявка в друзья отправлена');
        break;
      case 'accept':
        await run(() => app.API.acceptFriend(id), 'Теперь вы друзья');
        break;
      case 'decline':
        await run(() => app.API.declineFriend(id), 'Заявка отклонена');
        break;
      case 'cancel':
      case 'unfriend':
        if (act_ === 'unfriend' && !window.confirm(`Удалить @${nick || ''} из друзей?`)) break;
        await run(() => app.API.removeFriend(id), act_ === 'unfriend' ? 'Удалено из друзей' : 'Заявка отменена');
        break;
      case 'block': {
        const label = nick ? '@' + nick : 'этого человека';
        if (!window.confirm(`Заблокировать ${label}?\n\nОн не сможет писать и находить вас, а переписка закроется.`)) break;
        await run(() => app.API.blockPerson(id), 'Человек заблокирован');
        break;
      }
      case 'unblock':
        await run(() => app.API.unblockPerson(id), 'Человек разблокирован');
        break;
      case 'write':
        await writeTo(id, nick);
        break;
      default:
        break;
    }
  }

  async function setPrivacy(hidden) {
    const app = T();
    try {
      const res = await app.API.setPrivacy(hidden ? 'friends' : 'public');
      toast(res.text || 'Настройка сохранена');
      if (state.friends) state.friends.privacy = res.privacy;
      renderPrivacy(res.privacy);
      // «рядом» мог измениться сразу: обновим список, если он открыт
      app.fetchNearby();
    } catch (e) {
      toast(e.message || 'Не удалось сохранить настройку', 'warn');
      const toggle = $('#set-privacy');
      if (toggle) toggle.checked = !hidden;
    }
  }

  /* ---------------- события ---------------- */

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (btn) {
      const inPeople = btn.closest('#modal-people, #friends-strip');
      if (inPeople) {
        e.preventDefault();
        act(btn.dataset.act, btn);
        return;
      }
    }
    // открытие кабинета людей
    if (e.target.closest('#btn-people-search, #set-people-row')) {
      e.preventDefault();
      openPeople();
    }
    if (e.target.closest('#btn-friends-all')) {
      e.preventDefault();
      openPeople();
    }
  });

  document.addEventListener('submit', (e) => {
    if (e.target && e.target.id === 'people-search-form') {
      e.preventDefault();
      search();
    }
  });

  document.addEventListener('change', (e) => {
    if (e.target && e.target.id === 'set-privacy') setPrivacy(e.target.checked);
  });

  window.TailUi = Object.assign(window.TailUi || {}, {
    openPeople,
    loadFriends,
    renderStrip,
    renderPrivacy,
    searchPeople: search,
    syncAccountBadge,
    /** После входа в аккаунт: подтянуть друзей и, если человек шёл за поиском, открыть его. */
    onLogin() {
      if (!T().relay.owner) { state.friends = null; renderStrip(); return; }
      loadFriends().then(() => {
        if (state.afterLogin) { const f = state.afterLogin; state.afterLogin = null; f(); }
      });
      if (window.TailPush) window.TailPush.syncOnLogin();
    },
    onLogout() {
      state.friends = null;
      state.blocks = [];
      renderStrip();
      syncAccountBadge();
      if ($('#people-results')) $('#people-results').innerHTML = '';
      if ($('#friends-incoming')) $('#friends-incoming').innerHTML = '';
      if ($('#friends-all')) $('#friends-all').innerHTML = '';
    },
  });
})();
