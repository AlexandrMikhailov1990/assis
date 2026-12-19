/*
 * «Хвост Рядом» — переписки и общий чат.
 *
 * Здесь живёт всё, что происходит после нажатия «Переписки»: список диалогов
 * и групп, сама лента, отправка сообщений, история вверх, состав группы и
 * приглашения по ссылке.
 *
 * Почему отдельный модуль: app.js вырос до 5000 строк, и любая правка чата
 * требовала прокрутки через карту, прогулку и справочник. Правила при этом
 * не изменились: модуль пользуется публичным интерфейсом window.TailApp
 * (relay, API, toast, модалки, утилиты) и в кишки приложения не лезет —
 * ровно как js/people.js и js/push.js.
 */
(() => {
  'use strict';

  /*
   * Приложение подключает этот файл ДО app.js (так же, как people.js и
   * push.js), поэтому window.TailApp на загрузке ещё нет — берём его в
   * момент вызова, а не при инициализации.
   */
  const T = () => window.TailApp || {};
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  /*
   * Состояние переписок: список диалогов и групп, открытый чат, курсор
   * истории и счётчики исходящих. Лежит здесь, а наружу отдаётся через
   * state() и подписку — приложение не должно знать, как это устроено.
   */
  const st = {
    chatThread: null,     // { id, peer, my_pet } | { groupId, kind:'group', ... }
    chatLastId: 0,
    /*
     * История вверх. Лента грузится порциями: сначала «самое новое», и только
     * когда человек листает к началу — предыдущий кусок. hasMore говорит,
     * осталось ли что-то выше; oldestId — курсор для следующей порции.
     */
    hasMore: false,
    oldestId: 0,
    historyBusy: false,
    loadBusy: false,
    loadAgain: false,
    /*
     * Исходящие сообщения. Раньше на время отправки стоял общий флаг chatBusy,
     * и пока первое сообщение летело до сервера (в метро это секунды), второе
     * молча игнорировалось — при этом поле ввода уже было очищено, и текст
     * пропадал. Теперь сообщение сразу появляется в ленте с пометкой
     * «отправляется» и отправляется в фоне; ошибка оставляет плашку «Повторить».
     */
    outSeq: 0,
    sending: 0,
    showHidden: false,    // «Показать скрытые» в списке переписок
    filter: 'all',        // экран «Чаты»: все / личные / группы
    groupFriends: [],     // друзья для галочек в окне группы
  };

  /** Что модулю нужно от приложения. */
  function api() { return T().API || {}; }
  function relay() { return T().relay || { threads: [], groups: [], unread: 0, nearby: [] }; }
  function esc(v) { return (T().escapeHTML || String)(v == null ? '' : v); }
  function plural(n) { return T().plural ? T().plural(n) : String(n); }
  function toast(msg, kind) {
    if (!T().toast) return undefined;
    return T().toast(msg, { icon: kind === 'warn' ? 'warn' : 'send', kind: kind || 'ok', stack: '#toast-stack-nearby' });
  }
  function openModal(id) { return T().openModal(id); }
  function closeModal(id) { return T().closeModal(id); }
  function closeAllModals() { return T().closeAllModals(); }
  function openAccount() { return T().openAccount(); }
  function dayLabel(ts) {
    if (T().dayLabel) return T().dayLabel(ts);
    return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
  }
  function timeLabel(ts) {
    if (T().timeLabel) return T().timeLabel(ts);
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /*
   * История вверх. Лента грузится порциями: сначала «самое новое», и только
   * когда человек листает к началу — предыдущий кусок. st.hasMore говорит,
   * осталось ли что-то выше; st.oldestId — курсор для следующей порции.
   */
  /*
   * Исходящие сообщения. Раньше на время отправки стоял общий флаг chatBusy,
   * и пока первое сообщение летело до сервера (в метро это секунды), второе
   * молча игнорировалось — при этом поле ввода уже было очищено, и текст
   * пропадал. Теперь сообщение сразу появляется в ленте с пометкой
   * «отправляется» и отправляется в фоне; ошибка оставляет плашку «Повторить».
   */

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
  /**
   * Подпись автора в ленте (шаг 5).
   *
   * Человек сам выбирает, от чьего имени писать: кличка, ник или имя. Ник
   * помечаем «@», чтобы на глаз было понятно, что это логин, а не имя
   * (иначе два разных «Аня» в одном чате выглядят одинаково). Подпись
   * приходит снимком с сообщением — переименование потом её не меняет.
   */
  function whoLabel(m) {
    const name = String(m.author || '').trim();
    if (!name) return '';
    const shown = m.author_as === 'nick' && !name.startsWith('@') ? '@' + name : name;
    return `<span class="msg-who">${esc(m.avatar || '🐕')} ${esc(shown)}</span>`;
  }

  function paintOutgoing(text, sticker, el) {
    const node = el || document.createElement('div');
    node.className = 'msg me' + (sticker ? ' sticker' : '');
    node.innerHTML = sticker ? text : `${esc(text)}<span class="msg-time">${shortTime()} · отправляется</span>`;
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
    relay().threads.forEach(t => {
      const serverUnread = Number(t.unread) || 0;
      const localUnread = (t.last && t.last.from_pet !== t.my_pet.id && (t.last.id || 0) > (m[t.id] || 0)) ? 1 : 0;
      t.unreadCount = Math.max(serverUnread, localUnread);
      total += t.unreadCount;
    });
    // группы: в общем чате непрочитанные считает сервер (свой счётчик у каждого)
    relay().groups.forEach(g => {
      g.unreadCount = Number(g.unread) || 0;
      total += g.unreadCount;
    });
    relay().unread = total;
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
    api().markRead(t.id, t.last.id).then(res => {
      if (typeof res.unread === 'number') {
        relay().unread = res.unread;
        renderThreadBadge();
      }
    }).catch(() => {});
  }

  function renderThreadBadge() {
    const n = relay().unread || 0;
    // значок на вкладке «Чаты»: новые сообщения видно с любого экрана
    const tabBadge = $('#tab-chats-badge');
    if (tabBadge) {
      tabBadge.classList.toggle('hidden', !n);
      tabBadge.textContent = n > 9 ? '9+' : String(n);
    }
    const tab = document.querySelector('.tab[data-tab="chats"]');
    if (tab) tab.classList.toggle('has-unread', n > 0);
    // и в заголовке самой страницы, чтобы было видно даже в списке вкладок
    try {
      const base = 'Хвост Рядом';
      document.title = n ? `(${n}) ${base} — новое сообщение` : base;
    } catch (e) {}
  }

  function fetchThreads() {
    if (!relay().owner) { relay().threads = []; relay().groups = []; renderThreadBadge(); return Promise.resolve(); }
    const token = relay().token;
    // группы грузим тем же заходом: для человека это один список «переписки»
    const groups = api().groups ? api().groups().then(r => r.groups || []).catch(() => []) : Promise.resolve([]);
    return Promise.all([api().threads(), groups]).then(([res, groups]) => {
      if (token !== relay().token) return res; // ответ от прошлой сессии — игнорируем
      relay().threads = res.threads || [];
      relay().groups = groups || [];
      computeUnread();
      renderAccThreadsSub();
      // список виден, если открыт экран «Чаты»: обновляем его на месте
      if (document.querySelector('#screen-chats.active')) renderThreadList();
      return res;
    }).catch(() => {});
  }

  function renderAccThreadsSub() {
    const el = $('#acc-threads-sub');
    if (!el || !relay().owner) return;
    const n = relay().threads.length + relay().groups.length;
    const g = relay().groups.length;
    el.textContent = n
      ? `${n} ${plural(n)}${g ? ` · групп ${g}` : ''}`
      : 'диалогов пока нет';
  }
  /*
   * Список переписок теперь живёт на отдельном экране «Чаты» (вкладка в
   * нижнем меню), а не в модалке из шапки «Рядом». Поэтому openThreads()
   * просто переводит на этот экран — рендер делает приложение в goto().
   */
  function openThreads() {
    if (!relay().owner) { openAccount(); return; }
    // Экран «Общение»: сначала переход (он выставит панель), потом панель
    // «Переписки» — иначе goto() вернул бы прежнюю сохранённую панель.
    if (T().goto) T().goto('chats');
    if (T().openChatPanel) T().openChatPanel('threads');
    renderThreadList();
  }

  /** Фильтр экрана «Чаты»: все / только личные / только группы. */
  function chatFilter() {
    return ['all', 'private', 'groups'].includes(st.filter) ? st.filter : 'all';
  }
  function setChatFilter(name) {
    if (!['all', 'private', 'groups'].includes(name)) return;
    st.filter = name;
    syncChatTabs();
    renderThreadList();
  }
  function syncChatTabs() {
    $$('#chats-tabs [data-ctab]').forEach(b => b.classList.toggle('active', b.dataset.ctab === chatFilter()));
  }
  /** Показать экран «Чаты» с нужным фильтром (из списка/переписки). */
  function openChats(filter) {
    if (filter) st.filter = filter;
    syncChatTabs();
    if (T().goto) T().goto('chats');
    else renderThreadList();
  }

  function renderThreadList() {
    const box = $('#thread-list');
    if (!box) return;
    const filter = chatFilter();
    const mine = filter !== 'groups' ? relay().threads : [];
    const ours = filter !== 'private' ? relay().groups : [];
    const hasAny = mine.length || ours.length;
    if (!hasAny) {
      const empty = filter === 'private'
        ? 'Личных переписок пока нет.<br>Включите «Открыт к компании» и напишите тому, кто гуляет рядом.'
        : filter === 'groups'
          ? 'Групп пока нет.<br>Создайте общий чат — кнопка 👥 вверху.'
          : 'Пока нет переписок.<br>Включите «Открыт к компании» и напишите тому, кто гуляет рядом.<br>Или создайте групповой чат кнопкой 👥.';
      /*
       * Пустой список — самое место позвать друзей: приложение полезно, когда
       * в нём есть соседи. Кнопка ведёт в то же окно «Позвать друзей», что и
       * кабинет. Показываем её только во «Все» и «Личные»: на вкладке «Группы»
       * уместнее создать группу, а не звать всех подряд.
       */
      const invite = filter !== 'groups'
        ? '<br><button class="btn-micro muted-act" id="threads-invite-app" type="button">Позвать друзей в приложение</button>'
        : '';
      box.innerHTML = `<p class="chat-empty">${empty}${invite}</p>`;
      const inv = box.querySelector('#threads-invite-app');
      if (inv) inv.addEventListener('click', () => T().openInviteApp && T().openInviteApp());
      return;
    }
    // скрытые строки убираем, пока в них не пришло новое;
    // «Показать скрытые» выводит их обратно приглушёнными
    const showHidden = !!st.showHidden;
    const keep = (row) => showHidden || !row.hidden;
    const threadRows = mine.map(t => ({
      kind: 'thread', t, hidden: !!t.hidden, at: t.last ? new Date(t.last.created_at).getTime() : 0,
    })).filter(keep);
    const groupRows = ours.map(g => ({
      kind: 'group', g, hidden: !!g.hidden, at: g.last ? new Date(g.last.created_at).getTime() : 0,
    })).filter(keep);
    const rows = threadRows.concat(groupRows);
    const hiddenCount = relay().threads.filter(t => t.hidden).length + relay().groups.filter(g => g.hidden).length;
    if (!rows.length && hiddenCount && !showHidden) {
      box.innerHTML = `<p class="chat-empty">Все переписки скрыты (${hiddenCount}).<br><button class="btn-micro muted-act" id="threads-show-hidden" type="button">Показать скрытые</button></p>`;
      const b = box.querySelector('#threads-show-hidden');
      if (b) b.addEventListener('click', () => { st.showHidden = true; renderThreadList(); });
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
          : `общий чат · ${others} ${plural(others)}`;
        return `<button class="thread-row${row.hidden ? ' is-hidden' : ''}" data-group="${g.id}">
          <span class="t-ava group">👥</span>
          <span class="t-main"><b>${esc(g.title)}${g.owner ? ' <i class="friend-tag">создатель</i>' : ''}${g.muted ? ' <i class="t-mute" title="Уведомления выключены" aria-label="Уведомления выключены">🔕</i>' : ''}</b><small>${esc(text)}</small></span>
          <span class="t-time">${when}</span>
          ${(Number(g.unreadCount) > 0) ? '<span class="t-unread" aria-label="новое сообщение"></span>' : ''}
        </button>`;
      }
      const t = row.t;
      const last = t.last;
      const when = last ? (dayLabel(new Date(last.created_at).getTime()) + ', ' + timeLabel(new Date(last.created_at).getTime())) : '';
      // имя собаки и текст сообщения приходят от других людей — только через esc()
      return `<button class="thread-row${row.hidden ? ' is-hidden' : ''}" data-thread="${t.id}">
        <span class="t-ava">${esc(t.peer.avatar || '🐕')}</span>
        <span class="t-main"><b>${esc(t.peer.name)}</b><small>${last ? (last.from_pet === t.my_pet.id ? 'Вы: ' : '') + esc(last.text) : 'новый диалог'}</small></span>
        <span class="t-time">${when}</span>
        ${threadUnread(t) ? '<span class="t-unread" aria-label="новое сообщение"></span>' : ''}
      </button>`;
    }).join('');
    box.querySelectorAll('[data-thread]').forEach(b => b.addEventListener('click', () => {
      const t = relay().threads.find(x => x.id === Number(b.dataset.thread));
      if (t) markThreadRead(t);
      openThread(Number(b.dataset.thread));
    }));
    box.querySelectorAll('[data-group]').forEach(b => b.addEventListener('click', () => {
      const g = relay().groups.find(x => Number(x.id) === Number(b.dataset.group));
      if (g) { g.unread = 0; g.unreadCount = 0; computeUnread(); }
      openGroupThread(Number(b.dataset.group));
    }));
    // скрытые есть, но показаны — возвращаем возможность спрятать их снова
    if (showHidden && hiddenCount) {
      const foot = document.createElement('p');
      foot.className = 'chat-empty threads-hidden-foot';
      foot.innerHTML = `<button class="btn-micro muted-act" id="threads-hide-again" type="button">Скрыть скрытые</button>`;
      box.appendChild(foot);
      box.querySelector('#threads-hide-again').addEventListener('click', () => { st.showHidden = false; renderThreadList(); });
    }
  }

  /** Начать диалог с соседом: создаёт (или переиспользует) переписку и открывает чат. */
  function startChatWith(peerPetId) {
    if (!relay().owner) { openAccount(); return; }
    /*
     * Свой питомец — отправитель письма. Переменная accPetId живёт внутри
     * app.js (закрытая область модуля) и отсюда не видна: раньше здесь стояла
     * прямая ссылка, и у вошедшего человека клик «Написать» падал с
     * «Can't find variable: accPetId» — чат не открывался вовсе (у
     * незалогиненного человека код не доходил до строки и ошибки не было,
     * поэтому это долго не замечали). Приложение отдаёт готовое значение
     * через TailApp.currentAccPetId() — с теми же запасными вариантами,
     * что и в профиле.
     */
    const myPetId = typeof T().currentAccPetId === 'function' ? T().currentAccPetId() : null;
    if (!myPetId) { toast('Сначала выберите питомца в аккаунте', 'warn'); openAccount(); return; }
    api().startThread(myPetId, peerPetId)
      .then(res => { openThread(res.thread.id); fetchThreads(); })
      .catch(err => toast(err.message || 'Не удалось начать переписку', 'warn'));
  }

  /** Клик по метке соседа: если рядом один питомец сервера — открываем диалог с ним. */
  function openChat(ref) {
    if (ref && ref.petId) { startChatWith(ref.petId); return; }
    const server = relay().nearby[0];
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
    if (gid) return api().groupMessages(gid, 0, { before, limit: 40 });
    return api().thread(st.chatThread.id, 0, { before, limit: 40 });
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
    if (!st.chatThread || st.historyBusy || !st.hasMore || !st.oldestId) return Promise.resolve();
    const gid = st.chatThread.groupId || null;
    const tid = st.chatThread.id || null;
    st.historyBusy = true;
    const btn = $('#chat-history-more');
    if (btn) { btn.disabled = true; btn.textContent = 'Загружаем…'; }
    const log = $('#chat-log');
    const prevHeight = log.scrollHeight;
    const prevTop = log.scrollTop;
    return chatHistoryRequest(gid, st.oldestId).then(res => {
      if (!st.chatThread || (gid && st.chatThread.groupId !== gid) || (!gid && st.chatThread.id !== tid)) return;
      const msgs = res.messages || [];
      st.hasMore = !!res.has_more;
      if (msgs.length) st.oldestId = msgs[0].id;
      // старые сообщения вставляем сверху, сохраняя порядок
      const frag = document.createDocumentFragment();
      msgs.forEach(m => {
        if (log.querySelector('.msg[data-mid="' + m.id + '"]')) return;
        const el = document.createElement('div');
        el.dataset.server = '1';
        el.dataset.mid = String(m.id);
        const t = new Date(m.created_at);
        const who = (!m.from_me && m.author) ? whoLabel(m) : '';
        el.className = 'msg ' + (m.from_me ? 'me' : 'them') + (gid ? ' group-' + (m.from_me ? 'me' : 'them') : '') + (m.sticker ? ' sticker' : '');
        el.innerHTML = m.sticker ? `${who}${m.text}` : `${who}${esc(m.text)}<span class="msg-time">${timeLabel(t.getTime())}</span>`;
        frag.appendChild(el);
      });
      const firstMsg = log.querySelector('.msg');
      if (firstMsg) log.insertBefore(frag, firstMsg);
      else log.appendChild(frag);
      // держим место чтения: лента «не прыгает» вверх
      log.scrollTop = log.scrollHeight - prevHeight + prevTop;
      renderHistoryButton(log, st.hasMore);
    }).catch(err => {
      toast(err.message || 'Не удалось загрузить историю', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' });
      const b = $('#chat-history-more');
      if (b) { b.disabled = false; b.textContent = 'Показать более раннее'; }
    }).finally(() => { st.historyBusy = false; });
  }

  /** Прокрутили к самому верху — догружаем сами, без нажатия. */
  function bindHistoryScroll() {
    const log = $('#chat-log');
    if (!log || log.dataset.historyBound) return;
    log.dataset.historyBound = '1';
    log.addEventListener('scroll', () => {
      if (log.scrollTop > 24 || !st.hasMore || st.historyBusy) return;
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
  // «Показать скрытые»: по умолчанию скрытых в списке нет
  function fetchGroupFriends() {
    return api().friends().then(res => {
      st.groupFriends = res.friends || [];
      return st.groupFriends;
    }).catch(() => st.groupFriends);
  }

  /** Друг в списке с галочкой: аватар, ник, кличка собаки. */
  function friendCheckHTML(f, checked) {
    const pet = (f.pets || [])[0] || {};
    const nick = esc(f.nick || '');
    return `<label class="group-friend${checked ? ' on' : ''}" data-gf="${f.id}">
      <input type="checkbox" data-gf-box="${f.id}"${checked ? ' checked' : ''}>
      <span class="gf-ava">${esc(pet.avatar || '🐕')}</span>
      <span class="gf-main"><b>@${nick}</b><small>${pet.name ? esc(pet.name) + (pet.breed ? ' · ' + esc(pet.breed) : '') : 'друг'}</small></span>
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
    if (!relay().owner) { openAccount(); return; }
    $('#group-title').value = '';
    const box = $('#group-friends');
    box.innerHTML = '<p class="group-empty-note">Загружаем друзей…</p>';
    $('#group-friends-count').textContent = 'Друзья';
    openModal('modal-group-new');
    fetchGroupFriends().then(() => {
      if (!st.groupFriends.length) {
        box.innerHTML = '<p class="group-empty-note">Пока нет друзей. Добавьте их в «Мой кабинет → Друзья и поиск» — и отметьте галочками здесь.</p>';
        return;
      }
      box.innerHTML = st.groupFriends.map(f => friendCheckHTML(f, false)).join('');
      $('#group-friends-count').textContent = `Друзья · ${st.groupFriends.length}`;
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
    api().createGroup(title || 'Группа', members)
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
    if (!relay().owner) { openAccount(); return; }
    closeAllModals();
    const known = relay().groups.find(g => Number(g.id) === Number(groupId));
    st.chatThread = {
      id: null,
      groupId: Number(groupId),
      kind: 'group',
      peer: { id: null, name: known ? known.title : 'Группа', avatar: '👥' },
      my_pet: null,
      members: known ? known.members || [] : [],
    };
    st.chatLastId = 0;
    st.sending = 0;
    st.loadAgain = false;
    chatStatus('');
    $('#chat-log').innerHTML = '<p class="chat-empty">Загружаем переписку…</p>';
    $('#chat-sub').textContent = 'общий чат';
    $('#chat-note').textContent = api().isDemo
      ? 'Демо-режим: группа хранится только в этом браузере.'
      : 'Сообщения группы хранятся 90 дней. Добавляет и убирает людей создатель.';
    $('#sticker-row').innerHTML = api().STICKERS.map(s => `<button class="sticker-btn" data-sticker="${s}">${s}</button>`).join('');
    $('#sticker-row').querySelectorAll('[data-sticker]').forEach(b => b.addEventListener('click', () => sendChat(b.dataset.sticker, true)));
    openModal('modal-chat');
    paintChatHeader();
    loadGroup(true);
    startChatPolling();
  }

  /** Шапка группового чата: название и сколько человек внутри. */
  function paintGroupHeader(g) {
    const title = (g && g.title) || (st.chatThread && st.chatThread.peer && st.chatThread.peer.name) || 'Группа';
    const members = (g && g.members) || (st.chatThread && st.chatThread.members) || [];
    // своё название: честно говорим, что официальное другое — иначе человек
    // не поймёт, почему остальные называют чат иначе
    const shared = g && g.title_shared;
    st.groupTitleShared = shared || title;
    $('#chat-avatar').textContent = '👥';
    $('#chat-avatar').style.background = 'var(--green-soft)';
    $('#chat-name').textContent = title;
    const others = members.filter(m => !m.owner || true).length;
    $('#chat-sub').textContent = (shared && shared !== title)
      ? `групповой чат · ${others} ${plural(others)} · общее название «${shared}»`
      : `групповой чат · ${others} ${plural(others)}`;
    if (st.chatThread) {
      st.chatThread.peer = { id: null, name: title, avatar: '👥' };
      st.chatThread.members = members;
    }
    const btn = $('#btn-chat-members');
    if (btn) btn.classList.remove('hidden');
  }

  /** Лента группы: грузим так же, как личную (курсор «последнее id»). */
  function loadGroup(initial) {
    if (!st.chatThread || !st.chatThread.groupId) return Promise.resolve();
    if (st.loadBusy) { st.loadAgain = st.loadAgain || !!initial; return Promise.resolve(); }
    st.loadBusy = true;
    const gid = st.chatThread.groupId;
    const token = relay().token;
    const after = initial ? 0 : st.chatLastId;
    return api().groupMessages(gid, after).then(res => {
      if (token !== relay().token) return;
      if (!st.chatThread || st.chatThread.groupId !== gid) return;
      paintGroupHeader(res.group);
      const log = $('#chat-log');
      if (initial) {
        log.innerHTML = '';
        st.chatLastId = 0;
        st.oldestId = 0;
        st.hasMore = !!res.has_more;
        bindHistoryScroll();
        renderHistoryButton(log, st.hasMore);
      }
      const msgs = res.messages || [];
      if (!msgs.length && initial) log.innerHTML = '<p class="chat-empty">Общий чат пуст. Напишите первым: «Гуляем у площадки в 19:00 🐾»</p>';
      if (msgs.length) {
        const ph = log.querySelector('.chat-empty');
        if (ph) ph.remove();
      }
      msgs.forEach(m => {
        st.chatLastId = Math.max(st.chatLastId, m.id);
        if (!st.oldestId) st.oldestId = m.id;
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
        const who = m.from_me ? '' : whoLabel(m);
        el.innerHTML = m.sticker ? `${who}${m.text}` : `${who}${esc(m.text)}<span class="msg-time">${timeLabel(t.getTime())}</span>`;
        log.appendChild(el);
      });
      if (msgs.length) log.scrollTop = log.scrollHeight;
      if (st.chatLastId) {
        const gg = relay().groups.find(x => Number(x.id) === gid);
        if (gg) { gg.unread = 0; gg.unreadCount = 0; }
        api().markGroupRead(gid, st.chatLastId).then(r => {
          if (r && typeof r.unread === 'number') { relay().unread = r.unread; }
        }).catch(() => {});
        computeUnread();
      }
    }).catch(err => {
      if (initial) $('#chat-log').innerHTML = `<p class="chat-empty">${esc(err.message || 'Группа недоступна')}</p>`;
    }).finally(() => {
      st.loadBusy = false;
      if (st.loadAgain) {
        st.loadAgain = false;
        if (st.chatThread && st.chatThread.groupId === gid) loadGroup(false);
      }
    });
  }

  /** Отправка в группу: своя ветка, чтобы не путать с личными диалогами. */
  function sendGroupChat(text, sticker) {
    if (!st.chatThread || !st.chatThread.groupId) return;
    const value = String(text || '').trim();
    if (!value) return;
    const gid = st.chatThread.groupId;
    const node = paintOutgoing(value, sticker);
    node.classList.add('pending');
    node.dataset.text = value;
    node.dataset.sticker = sticker ? '1' : '';
    const seq = ++st.outSeq;
    st.sending += 1;
    chatStatus('отправляется…');
    api().sendGroup(gid, value, sticker)
      .then(() => { markOutgoingSent(node); if (seq === st.outSeq) chatStatus(''); })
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
      .finally(() => { st.sending = Math.max(0, st.sending - 1); });
  }

  /* ================= приглашения в группу ================= */

  /*
   * Ссылка-приглашение: создатель получает её и передаёт как удобно
   * (мессенджер, бумажка на площадке). Вступить может и не-друг — в этом
   * смысл; состав по-прежнему меняет только создатель.
   * Токен в базе не хранится, поэтому ссылку показываем ровно один раз.
   */
  function createGroupInvite() {
    if (!st.chatThread || !st.chatThread.groupId) return;
    const gid = st.chatThread.groupId;
    api().createInvite(gid, 24).then(res => {
      const link = location.origin + location.pathname + '?join=' + res.invite.token;
      const box = $('#group-invite-note');
      if (box) {
        box.classList.add('invite-shown');
        box.innerHTML = `Ссылка на сутки, до 20 вступлений:<br><b class="invite-link">${esc(link)}</b>`;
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
    api().inviteInfo(token).then(info => {
      const g = info.group || {};
      const who = (info.group && info.group.member_list) || [];
      $('#invite-title').textContent = g.title || 'Группа';
      const avatars = who.map(m => `<span class="inv-ava" title="@${esc(m.nick)}">${esc(m.avatar || '🐕')}</span>`).join('');
      let note = '';
      if (info.expired) note = '<p class="micro micro-tight invite-bad">Срок действия ссылки истёк — попросите новую.</p>';
      else if (info.used_up) note = '<p class="micro micro-tight invite-bad">По этой ссылке уже вступили все, кому можно — попросите новую.</p>';
      else if (!relay().owner) note = '<p class="micro micro-tight">Чтобы вступить, войдите в аккаунт — ссылка останется рабочей.</p>';
      $('#invite-body').innerHTML = `
        <p class="invite-lead">${esc(info.owner_nick || 'Создатель')} зовёт в общий чат</p>
        <p class="invite-members">${avatars}<span class="invite-count">${g.members || 0} ${plural(g.members || 0)}</span></p>
        ${note}`;
      const usable = info.usable && !!relay().owner;
      btn.disabled = !usable;
      if (info.usable && !relay().owner) btn.textContent = 'Войти и вступить';
    }).catch(err => {
      $('#invite-title').textContent = 'Ссылка не работает';
      $('#invite-body').innerHTML = `<p class="chat-empty">${esc(err.message || 'Ссылка недействительна или отозвана')}</p>`;
      btn.disabled = true;
    });
    btn.onclick = () => {
      if (!relay().owner) { openAccount(); return; }
      btn.disabled = true;
      api().joinInvite(token).then(res => {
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
    if (!st.chatThread || !st.chatThread.groupId) return;
    const gid = st.chatThread.groupId;
    const box = $('#group-members');
    box.innerHTML = '<p class="group-empty-note">Загружаем состав…</p>';
    $('#group-add-wrap').classList.add('hidden');
    $('#group-owner-actions').classList.add('hidden');
    openModal('modal-group');
    Promise.all([api().group(gid), fetchGroupFriends()]).then(([res]) => {
      const g = res.group;
      const isOwner = !!g.owner;
      $('#group-title-h').textContent = g.title;
      // форма переименования: у создателя — название для всех, у участника — своё
      const renameInput = $('#group-rename-input');
      if (renameInput) renameInput.value = g.title;
      const renameNote = $('#group-rename-note');
      if (renameNote) {
        renameNote.textContent = isOwner
          ? 'Название увидят все участники — оно же попадёт в уведомления о новых сообщениях.'
          : 'Название для всех меняет создатель. Здесь можно задать своё — его видите только вы.';
      }
      const resetBtn = $('#group-rename-reset');
      if (resetBtn) resetBtn.classList.toggle('hidden', !(g.my_title && g.title_shared && g.title_shared !== g.my_title));
      $('#group-owner-note').textContent = isOwner
        ? 'Вы создали группу — только вы добавляете и удаляете участников. Добавлять можно только друзей.'
        : `Группу создал(а) ${g.owner_nick || 'другой участник'}. Состав меняет только он(а).`;
      box.innerHTML = (g.members || []).map(m => {
        const canRemove = isOwner && !m.owner;
        return `<div class="group-member" data-mid="${m.id}">
          <span class="gm-ava">${esc(m.avatar || '🐕')}</span>
          <span class="gm-main">
            <b>@${esc(m.nick)}${m.owner ? '<i class="gm-tag">создатель</i>' : ''}</b>
            <small>${m.pet ? esc(m.pet.name) + (m.pet.breed ? ' · ' + esc(m.pet.breed) : '') : 'без питомца'}</small>
          </span>
          ${canRemove ? `<button class="gm-remove" data-remove="${m.id}" aria-label="Убрать из группы"><svg><use href="#i-trash"/></svg></button>` : ''}
        </div>`;
      }).join('');
      $$('#group-members [data-remove]').forEach(b => b.addEventListener('click', () => {
        const id = Number(b.dataset.remove);
        const m = (g.members || []).find(x => x.id === id);
        if (!window.confirm(`Убрать @${m ? m.nick : 'участника'} из группы? Он больше не увидит переписку.`)) return;
        api().removeGroupMember(gid, id)
          .then(() => { toast('Участник убран из группы', { icon: 'ok', kind: 'ok', stack: '#toast-stack-nearby' }); fetchThreads(); openGroupMembers(); })
          .catch(err => toast(err.message || 'Не удалось убрать', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
      }));
      // свои настройки: у создателя — «удалить», у участника — «выйти»
      $('#group-leave').classList.toggle('hidden', isOwner);
      $('#group-delete').classList.toggle('hidden', !isOwner);
      const gRow = relay().groups.find(x => Number(x.id) === Number(gid));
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
      box.innerHTML = `<p class="group-empty-note">${esc(err.message || 'Не удалось загрузить состав')}</p>`;
    });
  }

  function addGroupMembersFromModal() {
    const gid = st.chatThread && st.chatThread.groupId;
    if (!gid) return;
    const ids = checkedFriends('#group-add-friends');
    if (!ids.length) { toast('Отметьте друзей галочками', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }); return; }
    api().addGroupMembers(gid, ids)
      .then(res => {
        toast(res.added ? 'Добавлено: ' + res.added : 'Эти люди уже в группе', { icon: 'ok', kind: res.added ? 'ok' : 'warn', stack: '#toast-stack-nearby' });
        fetchThreads();
        openGroupMembers();
      })
      .catch(err => toast(err.message || 'Не удалось добавить', { icon: 'warn', kind: 'warn', stack: '#toast-stack-nearby' }));
  }

  function openThread(threadId) {
    closeAllModals();
    st.chatThread = { id: threadId, peer: null, my_pet: null };
    const membersBtn = $('#btn-chat-members');
    if (membersBtn) membersBtn.classList.add('hidden');
    st.chatLastId = 0;
    st.sending = 0;
    st.loadAgain = false;
    chatStatus('');
    $('#chat-log').innerHTML = '<p class="chat-empty">Загружаем переписку…</p>';
    $('#chat-sub').textContent = 'рядом';
    $('#chat-note').textContent = api().isDemo ? 'Демо-режим: переписка хранится только в этом браузере.' : 'Сообщения хранятся на сервере 90 дней. Жалоба — в меню чата.';
    $('#sticker-row').innerHTML = api().STICKERS.map(s => `<button class="sticker-btn" data-sticker="${s}">${s}</button>`).join('');
    $('#sticker-row').querySelectorAll('[data-sticker]').forEach(b => b.addEventListener('click', () => sendChat(b.dataset.sticker, true)));
    openModal('modal-chat');
    loadThread(true);
    startChatPolling();
  }

  function paintChatHeader() {
    const peer = st.chatThread && st.chatThread.peer;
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
  function loadThread(initial) {
    if (!st.chatThread) return Promise.resolve();
    if (st.loadBusy) {
      // повтор обязателен, если пришёл запрос на полную перезагрузку ленты
      st.loadAgain = st.loadAgain || !!initial;
      return Promise.resolve();
    }
    st.loadBusy = true;
    const id = st.chatThread.id;
    const token = relay().token;
    const after = initial ? 0 : st.chatLastId;
    return api().thread(id, after).then(res => {
      if (token !== relay().token) return;
      if (!st.chatThread || st.chatThread.id !== id) return;   // чат уже другой
      st.chatThread.peer = res.thread.peer;
      st.chatThread.my_pet = res.thread.my_pet;
      paintChatHeader();
      const log = $('#chat-log');
      if (initial) {
        log.innerHTML = '';
        st.chatLastId = 0;
        st.oldestId = 0;
        st.hasMore = !!res.has_more;
        bindHistoryScroll();
        renderHistoryButton(log, st.hasMore);
      }
      const msgs = res.messages || [];
      if (!msgs.length && initial) log.innerHTML = '<p class="chat-empty">Начните переписку: «Привет! Мы у площадки 🐾»</p>';
      if (msgs.length) {
        const ph = log.querySelector('.chat-empty');
        if (ph) ph.remove();
      }
      msgs.forEach(m => {
        st.chatLastId = Math.max(st.chatLastId, m.id);
        if (!st.oldestId) st.oldestId = m.id;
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
        /*
         * В личном диалоге подпись обычно лишняя — в шапке и так видно, с кем
         * переписка. Но если собеседник пишет от ника или имени (а не от
         * клички), подпись нужна: иначе непонятно, кто это по имени, а
         * «Бублик» в шапке перестаёт совпадать с автором реплик.
         */
        const peerName = (st.chatThread && st.chatThread.peer && st.chatThread.peer.name) || '';
        const who = (!m.from_me && m.author && m.author !== peerName) ? whoLabel(m) : '';
        el.innerHTML = m.sticker ? `${who}${m.text}` : `${who}${esc(m.text)}<span class="msg-time">${timeLabel(t.getTime())}</span>`;
        log.appendChild(el);
      });
      if (msgs.length) log.scrollTop = log.scrollHeight;
      if (st.chatLastId) {
        // открытый диалог считается прочитанным: если он на экране и вкладка
        // активна, отметка уходит на сервер — значок гаснет и на других устройствах
        markRead(id, st.chatLastId);
        if (document.visibilityState === 'visible' && $('#modal-chat').classList.contains('on')) {
          const t = relay().threads.find(x => x.id === id);
          if (t) { t.last = t.last || {}; t.last.id = st.chatLastId; markThreadRead(t); }
          computeUnread();
        }
      }
    }).catch(err => {
      if (initial) $('#chat-log').innerHTML = `<p class="chat-empty">${esc(err.message || 'Переписка недоступна')}</p>`;
    }).finally(() => {
      st.loadBusy = false;
      if (st.loadAgain) {
        st.loadAgain = false;
        if (st.chatThread && st.chatThread.id === id) loadThread(false);
      }
    });
  }

  function sendChat(text, sticker) {
    if (!st.chatThread) return;
    // групповой чат живёт на отдельном маршруте: общий текст, разная доставка
    if (st.chatThread.groupId) { sendGroupChat(text, sticker); return; }
    const value = String(text || '').trim();
    if (!value) return;
    const threadId = st.chatThread.id;
    // сразу рисуем сообщение: человек видит, что оно принято, до ответа сервера
    const node = paintOutgoing(value, sticker);
    node.classList.add('pending');
    node.dataset.text = value;
    node.dataset.sticker = sticker ? '1' : '';
    deliverMessage(threadId, value, sticker, node);
  }

  /** Отправка одного сообщения с повтором и понятной ошибкой. */
  function deliverMessage(threadId, value, sticker, node) {
    const seq = ++st.outSeq;
    st.sending += 1;
    chatStatus('отправляется…');
    api().send(threadId, value, sticker)
      .then(() => {
        markOutgoingSent(node);
        if (seq === st.outSeq) chatStatus('');
        // подтягиваем ответы собеседника, но не сбрасываем ленту
        if (st.chatThread && st.chatThread.id === threadId) loadThread(false);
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
        st.sending = Math.max(0, st.sending - 1);
        if (st.sending === 0 && $('#chat-status') && !$('#chat-status').classList.contains('err')) chatStatus('');
      });
  }

  /* Повтор неотправленного: тап по плашке «не отправлено». */
  document.addEventListener('click', (e) => {
    const msg = e.target && e.target.closest ? e.target.closest('.msg.failed') : null;
    if (!msg || !st.chatThread) return;
    const text = msg.dataset.text || '';
    const sticker = !!msg.dataset.sticker;
    msg.classList.remove('failed');
    msg.classList.add('pending');
    const t = msg.querySelector('.msg-time');
    if (t) t.textContent = shortTime() + ' · отправляется';
    chatStatus('отправляется…');
    if (st.chatThread.groupId) {
      const gid = st.chatThread.groupId;
      api().sendGroup(gid, text, sticker)
        .then(() => { markOutgoingSent(msg); chatStatus(''); })
        .catch(() => { msg.classList.remove('pending'); msg.classList.add('failed'); chatStatus('Не отправлено — проверьте связь', 'err'); })
        .finally(() => { st.sending = Math.max(0, st.sending - 1); });
      st.sending += 1;
      return;
    }
    deliverMessage(st.chatThread.id, text, sticker, msg);
  });

  function startChatPolling() {
    stopChatPolling();
    relay().chatTimer = setInterval(() => {
      if (!$('#modal-chat').classList.contains('on')) { stopChatPolling(); return; }
      if (st.chatThread && st.chatThread.groupId) loadGroup(false);
      else loadThread(false);
    }, 3000);
  }
  function stopChatPolling() {
    if (relay().chatTimer) clearInterval(relay().chatTimer);
    relay().chatTimer = null;
  }

  /* Публичный интерфейс модуля: приложение зовёт только эти функции. */
  window.TailChat = {
    state: () => st,
    // список и переходы
    fetchThreads, renderThreadList, openThreads, openChats, setChatFilter, syncChatTabs, openThread, startChatWith, openChat,
    renderThreadBadge, computeUnread, threadUnread, markThreadRead, renderAccThreadsSub,
    createGroup, createGroupInvite, addGroupMembersFromModal,
    // окно чата
    sendChat, deliverMessage, loadThread, startChatPolling, stopChatPolling, paintChatHeader,
    // групповые чаты
    openGroupThread, openGroupNew, openGroupMembers, loadGroup, addGroupMembersFromModal, fetchGroupFriends,
    // приглашения
    openInvite, createGroupInvite,
  };
})();
