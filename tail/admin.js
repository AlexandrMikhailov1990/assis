/* «Хвост Рядом» — панель владельца (/admin).
 *
 * Отдельная страница, а не экран клиентского приложения: доступ только у
 * аккаунтов с ролью admin (ставится вручную в базе), и сюда не попадают
 * тексты переписки — только счётчики, ники, причины жалоб.
 *
 * Страница ничего не пишет и никого не блокирует: решения принимает владелец,
 * а панель показывает, где смотреть. Так проще объяснить доступ к чужим
 * данным — «очередь модерации», а не «ещё один админ».
 */
(function () {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const API = window.TailApi;

  const REASONS = {
    spam: 'Спам или реклама',
    rude: 'Грубость и оскорбления',
    adult: 'Неприемлемый контент',
    // причины жалоб на метки опасностей (сервер: wrong / spam / rude / other)
    wrong: 'Метки здесь нет или опасность уже убрали',
    other: 'Другое',
  };

  // Названия типов меток — те же, что в интерфейсе (data.js, HAZARD_TYPES).
  // id совпадают с HAZARD_TYPES в data.js: bait, glass, dog, manhole,
  // construction. Раньше здесь были hole/works — таких типов не существует, и
  // модератор видел сырое «manhole» вместо «Открытый люк».
  const HAZARD_LABELS = {
    bait: 'Приманка или отрава',
    glass: 'Стекло и острые предметы',
    dog: 'Агрессивная собака',
    manhole: 'Открытый люк',
    construction: 'Стройка и техника',
  };

  let range = 14;
  let showAllReports = false;
  let showEmptyThreads = false;

  // Люди: страница списка, поиск и фильтр. Сервер отдаёт по 30 за раз —
  // держим это в состоянии, чтобы «Показать ещё» не сбрасывало фильтр.
  const people = { offset: 0, limit: 30, filter: 'all', q: '', total: 0, busy: false };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  function when(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return '—';
    const diff = Date.now() - d.getTime();
    const min = Math.round(diff / 60000);
    if (min < 1) return 'только что';
    if (min < 60) return `${min} ${plural(min, 'минуту', 'минуты', 'минут')} назад`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} ${plural(h, 'час', 'часа', 'часов')} назад`;
    const days = Math.round(h / 24);
    if (days < 7) return `${days} ${plural(days, 'день', 'дня', 'дней')} назад`;
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  let gateShown = false;
  function showLoading(on) {
    $('#adm-loading').classList.toggle('hidden', !on);
    // пока показана заглушка (нет входа/роли), данные не показываем
    $('#adm-body').classList.toggle('hidden', on || gateShown);
  }

  const GATE_TITLES = {
    login: 'Нужно войти под аккаунтом владельца',
    denied: 'Доступ только у владельца',
    demo: 'Это демо-страница без сервера',
  };
  function showGate(kind, text, hint) {
    gateShown = true;
    $('#adm-loading').classList.add('hidden');
    $('#adm-body').classList.add('hidden');
    const gate = $('#adm-gate');
    gate.classList.remove('hidden');
    $('#adm-gate-title').textContent = GATE_TITLES[kind] || GATE_TITLES.denied;
    $('#adm-gate-text').textContent = text || '';
    $('#adm-gate-hint').textContent = hint || '';
    $('#adm-gate-login').classList.toggle('hidden', kind !== 'login');
  }

  /* ---------- отрисовка ---------- */

  function renderKpi(t) {
    const items = [
      { k: 'owners', label: 'Аккаунтов', sub: t.owners_deleting ? `${t.owners_deleting} на удалении` : 'удаления нет' },
      { k: 'pets', label: 'Питомцев', sub: 'витрины в «рядом»' },
      { k: 'online', label: 'Рядом сейчас', sub: 'активных статусов' },
      { k: 'threads', label: 'Диалогов', sub: `${t.messages} ${plural(t.messages, 'сообщение', 'сообщения', 'сообщений')}` },
      { k: 'reports_open', label: 'Жалоб в очереди', sub: `${t.reports} всего`, warn: t.reports_open > 0 },
      { k: 'blocks', label: 'Блокировок', sub: 'за всё время' },
    ];
    $('#adm-kpi').innerHTML = items.map((i) => `
      <div class="kpi${i.warn ? ' warn' : ''}">
        <b>${Number(t[i.k] || 0)}</b>
        <span>${i.label}</span>
        <small>${esc(i.sub)}</small>
      </div>`).join('');
  }

  function renderChart(days) {
    const max = Math.max(1, ...days.map((d) => d.n));
    const total = days.reduce((s, d) => s + d.n, 0);
    $('#adm-chart-title').textContent = `Регистрации · ${total} за ${days.length} ${plural(days.length, 'день', 'дня', 'дней')}`;
    $('#adm-chart').innerHTML = days.map((d) => {
      const h = Math.round((d.n / max) * 100);
      const label = new Date(d.day + 'T00:00:00Z').toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
      return `<div class="bar" title="${esc(d.day)}: ${d.n}">
        <div class="bar-fill" style="height:${d.n ? Math.max(6, h) : 2}%"></div>
        <span class="bar-n">${d.n || ''}</span>
        <span class="bar-d">${esc(label)}</span>
      </div>`;
    }).join('');
  }

  function renderReports(list) {
    const box = $('#adm-reports');
    $('#adm-reports-count').textContent = list.length ? `${list.length}` : '';
    if (!list.length) {
      box.innerHTML = '<p class="empty-note">Очередь пуста — жалоб нет.</p>';
      return;
    }
    box.innerHTML = list.map((r) => `
      <div class="adm-row">
        <div class="adm-row-top">
          <span class="adm-tag ${r.resolved_at ? 'done' : 'open'}">${r.resolved_at ? 'разобрана' : 'в очереди'}</span>
          <b>${esc(REASONS[r.reason] || r.reason)}</b>
          <time>${esc(when(r.created_at))}</time>
        </div>
        <p class="adm-sub">
          пожаловался <b>${esc(r.reporter_nick || '—')}</b>
          ${r.pet_name ? `на <b>${esc(r.pet_name)}</b>` : ''}
          · диалог #${Number(r.thread_id) || '—'}
          · ${r.thread_messages} ${plural(r.thread_messages, 'сообщение', 'сообщения', 'сообщений')}
          ${r.same_thread > 1 ? ` · <span class="adm-warn">${r.same_thread} жалобы на этот диалог</span>` : ''}
          ${r.resolved_at ? ` · закрыта ${esc(when(r.resolved_at))}` : ''}
        </p>
        ${!r.resolved_at ? `<p class="adm-hint">Смотреть переписку — в базе: <code>SELECT * FROM messages WHERE thread_id = ${Number(r.thread_id) || 0} ORDER BY id</code></p>` : ''}
        <div class="adm-actions">
          <button class="btn-ghost" data-report-view="${Number(r.id)}">Подробнее</button>
          ${r.resolved_at
            ? `<button class="btn-ghost" data-report="${Number(r.id)}" data-open="1">Вернуть в очередь</button>`
            : `<button class="btn-primary" data-report="${Number(r.id)}">Разобрана</button>`}
        </div>
      </div>`).join('');

    // «Подробнее»: отдельный экран с полным контекстом жалобы
    box.querySelectorAll('[data-report-view]').forEach((btn) => btn.addEventListener('click', () => {
      const r = list.find((x) => Number(x.id) === Number(btn.dataset.reportView));
      if (!r) return;
      const rows = [
        ['Причина', REASONS[r.reason] || r.reason],
        ['Статус', r.resolved_at ? 'разобрана ' + when(r.resolved_at) : 'в очереди'],
        ['Пожаловался', r.reporter_nick || '—'],
        ['На питомца', r.pet_name || '—'],
        ['Диалог', '#' + (r.thread_id || '—')],
        ['Сообщений в диалоге', String(r.thread_messages)],
        ['Жалоб на этот диалог', String(r.same_thread || 1)],
        ['Когда', when(r.created_at)],
      ];
      openSheet('Жалоба #' + r.id, `
        <div class="adm-kv">${rows.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
        <p class="adm-hint">Тексты сообщений панель не показывает. Если для решения нужен контекст — откройте диалог в базе: <code>SELECT * FROM messages WHERE thread_id = ${Number(r.thread_id) || 0} ORDER BY id</code></p>
        <div class="adm-actions">
          ${r.resolved_at
            ? `<button class="btn-ghost" data-sheet-act="reopen">Вернуть в очередь</button>`
            : `<button class="btn-primary" data-sheet-act="resolve">Разобрана</button>`}
        </div>
        <p class="micro" id="adm-one-note">Решение попадает в журнал владельца.</p>
      `);
      const body = $('#adm-sheet-body');
      body.querySelectorAll('[data-sheet-act]').forEach((b) => b.addEventListener('click', async () => {
        const open = b.dataset.sheetAct === 'reopen';
        const note = open ? '' : (prompt('Что сделали? (необязательно)', '') || '');
        b.disabled = true;
        try {
          await API.adminResolveReport(r.id, { open, note });
          closeSheet();
          load();
        } catch (e) {
          b.disabled = false;
          const n = $('#adm-one-note'); if (n) n.textContent = 'Не получилось: ' + (e.message || 'ошибка');
        }
      }));
    }));

    // решение по жалобе фиксируется в базе и попадает в журнал владельца
    box.querySelectorAll('[data-report]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.report;
      const open = btn.dataset.open === '1';
      const note = open ? '' : (prompt('Что сделали? (необязательно)', '') || '');
      btn.disabled = true;
      try {
        await API.adminResolveReport(id, { open, note });
        load();
      } catch (e) {
        btn.disabled = false;
        alert('Не получилось: ' + (e.message || 'ошибка'));
      }
    }));
  }

  function renderThreads(list) {
    const box = $('#adm-threads');
    if (!list.length) {
      box.innerHTML = '<p class="empty-note">Переписок пока нет.</p>';
      return;
    }
    box.innerHTML = list.map((t) => `
      <div class="adm-row">
        <div class="adm-row-top">
          <b>#${t.id} · ${esc(t.owner_a_nick)} ↔ ${esc(t.owner_b_nick)}</b>
          <time>${esc(when(t.last_at || t.created_at))}</time>
        </div>
        <p class="adm-sub">${esc(t.pet_a_name)} и ${esc(t.pet_b_name)} · ${t.messages} ${plural(t.messages, 'сообщение', 'сообщения', 'сообщений')}</p>
        <div class="adm-actions">
          <button class="btn-ghost" data-thread-view="${Number(t.id)}">Подробнее</button>
        </div>
      </div>`).join('');

    box.querySelectorAll('[data-thread-view]').forEach((btn) => btn.addEventListener('click', () => {
      const t = list.find((x) => Number(x.id) === Number(btn.dataset.threadView));
      if (!t) return;
      const rows = [
        ['Диалог', '#' + t.id],
        ['Участники', `${t.owner_a_nick} (${t.pet_a_name}) ↔ ${t.owner_b_nick} (${t.pet_b_name})`],
        ['Сообщений', String(t.messages) + (t.last_id ? ', последнее #' + t.last_id : '')],
        ['Начат', when(t.created_at)],
        ['Последнее', t.last_at ? when(t.last_at) : '—'],
      ];
      openSheet('Переписка #' + t.id, `
        <div class="adm-kv">${rows.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
        <p class="adm-hint">Тексты не выгружаются. Пометки прочтения и число сообщений — в базе: <code>SELECT * FROM messages WHERE thread_id = ${Number(t.id)} ORDER BY id</code></p>
      `);
    }));
  }

  function renderOwners(list) {
    const box = $('#adm-owners');
    box.innerHTML = list.length
      ? list.map((o) => `
        <button class="adm-row compact adm-row-btn" data-owner="${Number(o.id)}">
          <div class="adm-row-top">
            <b>${esc(o.nick)}${o.admin ? ' <span class="adm-tag role">владелец</span>' : ''}</b>
            <time>${esc(when(o.created_at))}</time>
          </div>
          <p class="adm-sub">${o.pets} ${plural(o.pets, 'питомец', 'питомца', 'питомцев')}${o.delete_requested_at ? ' · <span class="adm-warn">удаляется</span>' : ''}${o.last_seen_at ? ` · был(а) ${esc(when(o.last_seen_at))}` : ' · ни разу не заходил(а)'}</p>
        </button>`).join('')
      : '<p class="empty-note">Аккаунтов нет.</p>';
    box.querySelectorAll('[data-owner]').forEach((row) => row.addEventListener('click', () => openOwner(Number(row.dataset.owner))));
  }

  function renderBlocks(list) {
    $('#adm-blocks').innerHTML = list.length
      ? list.map((b) => `
        <div class="adm-row compact">
          <div class="adm-row-top">
            <b>${esc(b.owner_nick)} → ${esc(b.blocked_owner_nick || b.pet_name || '—')}</b>
            <time>${esc(when(b.created_at))}</time>
          </div>
          ${b.pet_name ? `<p class="adm-sub">заблокирован питомец «${esc(b.pet_name)}»</p>` : ''}
        </div>`).join('')
      : '<p class="empty-note">Блокировок нет.</p>';
  }

  /* ---------- кто пользуется и пуши ---------- */

  function pct(n, total) {
    if (!total) return '—';
    return Math.round((n / total) * 100) + '%';
  }

  function stat(label, value, sub, tone) {
    return `<div class="adm-stat${tone ? ' ' + tone : ''}">
      <b>${esc(value)}</b>
      <span>${esc(label)}</span>
      ${sub ? `<small>${esc(sub)}</small>` : ''}
    </div>`;
  }

  function renderAudience(m) {
    const a = m.audience;
    $('#adm-audience').innerHTML = [
      stat('Всего аккаунтов', a.total, `за 7 дней: +${m.today.registrations} сегодня`),
      stat('Живых за сутки', a.active_1d, pct(a.active_1d, a.total) + ' от всех'),
      stat('За 7 дней', a.active_7d, pct(a.active_7d, a.total) + ' от всех'),
      stat('За 30 дней', a.active_30d, pct(a.active_30d, a.total) + ' от всех'),
      stat('Спят > 30 дней', a.sleeping, 'не заходили давно', a.sleeping ? 'warn' : ''),
      `<button class="adm-stat${a.silent ? ' warn' : ''} adm-stat-btn" data-jump-filter="silent"><b>${a.silent}</b><span>Ни разу не заходили</span><small>зарегистрировался и ушёл · открыть</small></button>`,
      stat('Сообщений сегодня', m.today.messages, 'новые за сутки'),
      `<button class="adm-stat${m.consent.missing ? ' warn' : ''} adm-stat-btn" data-jump-filter="noconsent">
        <b>${m.consent.missing}</b><span>Без согласия на ПДн</span><small>из ${m.consent.total} · открыть список</small>
      </button>`,
    ].join('');
  }

  function renderPush(m) {
    const p = m.push;
    const b = m.broadcasts;
    $('#adm-push').innerHTML = [
      stat('Устройств с пушами', p.devices, `${p.owners} ${plural(p.owners, 'аккаунт', 'аккаунта', 'аккаунтов')}`),
      stat('Охват', p.reach + '%', 'доля аккаунтов с подпиской', p.reach < 30 ? 'warn' : ''),
      stat('Доставка за 30 дней', b.delivery_30d == null ? '—' : b.delivery_30d + '%', `${b.ok_30d} из ${b.ok_30d + b.fail_30d}`, (b.delivery_30d != null && b.delivery_30d < 80) ? 'warn' : ''),
      stat('Мёртвых подписок', p.failing, 'были ошибки доставки', p.failing ? 'warn' : ''),
      stat('Рассылок за 30 дней', b.total_30d, b.last_at ? 'последняя ' + when(b.last_at) : 'ещё не было'),
      stat('База', m.health.db_size_bytes ? Math.round(m.health.db_size_bytes / 1024 / 1024 * 10) / 10 + ' МБ' : '—', `uptime ${Math.round(m.health.uptime_sec / 3600)} ч`),
    ].join('');
  }

  /* ---------- люди: список и карточка ---------- */

  function ownerRow(o) {
    const tags = [
      o.role === 'admin' ? '<span class="adm-tag role">владелец</span>' : '',
      o.delete_requested_at ? '<span class="adm-tag open">удаляется</span>' : '',
      o.no_consent ? '<span class="adm-tag open">нет согласия</span>' : '',
      o.push_devices ? `<span class="adm-tag push">${o.push_devices} 🔔</span>` : '<span class="adm-tag done">без пушей</span>',
    ].filter(Boolean).join(' ');
    const seen = o.last_seen_at ? `был(а) ${when(o.last_seen_at)}` : 'ни разу не заходил(а)';
    return `<button class="adm-row compact adm-row-btn" data-owner="${Number(o.id)}">
      <div class="adm-row-top">
        <b>${esc(o.nick)}</b>
        <time>${esc(when(o.created_at))}</time>
      </div>
      <p class="adm-sub">${o.pets} ${plural(o.pets, 'питомец', 'питомца', 'питомцев')} · ${esc(seen)} · ${tags}</p>
    </button>`;
  }

  async function loadPeople({ append } = {}) {
    if (people.busy) return;
    people.busy = true;
    if (!append) people.offset = 0;
    try {
      const res = await API.adminOwners({
        filter: people.filter, q: people.q, limit: people.limit, offset: people.offset,
      });
      people.total = res.total;
      const html = res.owners.map(ownerRow).join('');
      if (append) $('#adm-people').insertAdjacentHTML('beforeend', html);
      else $('#adm-people').innerHTML = html || '<p class="empty-note">Никого не нашли.</p>';
      people.offset += res.owners.length;
      $('#adm-people-count').textContent = res.total ? `${res.total}` : '';
      $('#adm-people-more').classList.toggle('hidden', people.offset >= res.total);
    } catch (e) {
      $('#adm-people').innerHTML = `<p class="empty-note">Не удалось загрузить список: ${esc(e.message || 'ошибка сети')}</p>`;
    } finally {
      people.busy = false;
    }
  }

  /**
   * Карточка человека. Здесь только то, что помогает решить «нужно ли
   * вмешательство»: активность, питомцы, с кем переписывается (без текстов)
   * и три безопасных действия с записью в журнал.
   */
  /* ---- проваливание: экран поверх панели ---- */

  // Историю ведём сами: «Назад» браузера и системный жест должны закрывать
  // экран, а не выбрасывать из панели. Плюс это позволяет ссылаться на
  // карточку (#owner=12) — удобно, когда разбираешь случай в другой вкладке.
  let sheetOpen = false;
  function openSheet(title, html) {
    $('#adm-sheet-title').textContent = title;
    $('#adm-sheet-body').innerHTML = html;
    $('#adm-sheet').classList.remove('hidden');
    document.body.classList.add('adm-noscroll');
    if (!sheetOpen) {
      sheetOpen = true;
      history.pushState({ admSheet: true }, '');
    }
    $('#adm-sheet').scrollTop = 0;
  }
  function closeSheet(fromHistory) {
    if (!sheetOpen && $('#adm-sheet').classList.contains('hidden')) return;
    $('#adm-sheet').classList.add('hidden');
    document.body.classList.remove('adm-noscroll');
    sheetOpen = false;
    if (/^#owner=\d+$/.test(location.hash || '')) {
      try { history.replaceState({}, '', location.pathname + location.search); } catch { /* не критично */ }
    }
    if (!fromHistory) {
      try { history.back(); } catch { /* нет истории — просто закрыли */ }
    }
  }
  window.addEventListener('popstate', () => { if (sheetOpen) closeSheet(true); });

  async function openOwner(id) {
    $('#adm-sheet-title').textContent = 'Загрузка…';
    openSheet('Загрузка…', '<p class="empty-note">Загружаем карточку…</p>');
    try {
      const [data, audit] = await Promise.all([API.adminOwner(id), API.adminAudit(20)]);
      const o = data.owner;
      const flags = [
        o.role === 'admin' ? '<span class="adm-tag role">владелец</span>' : '',
        o.no_consent ? '<span class="adm-tag open">нет согласия на ПДн</span>' : '<span class="adm-tag done">согласие есть</span>',
        o.delete_requested_at ? '<span class="adm-tag open">просил удалить</span>' : '',
        o.privacy === 'friends' ? '<span class="adm-tag done">приватный</span>' : '',
      ].filter(Boolean).join(' ');
      $('#adm-sheet-title').textContent = '@' + o.nick;
      // ссылку на карточку можно скопировать и переслать: #owner=12
      try { history.replaceState({ admSheet: true, owner: o.id }, '', '#owner=' + o.id); } catch { /* не критично */ }
      $('#adm-sheet-body').innerHTML = `
        <div class="adm-stats">
          ${stat('Аккаунт с', new Date(o.created_at).toLocaleDateString('ru-RU'), o.admin ? 'роль владельца' : 'обычный')}
          ${stat('Был(а)', o.last_seen_at ? when(o.last_seen_at) : 'никогда', `${o.sessions} ${plural(o.sessions, 'сессия', 'сессии', 'сессий')}`)}
          ${stat('Сообщений', o.messages, o.last_message_at ? 'последнее ' + when(o.last_message_at) : 'не писал(а)')}
          ${stat('Пуши', o.push_devices ? o.push_devices + ' 🔔' : 'нет', o.push_devices ? 'устройств подписано' : 'достать пушем нельзя', o.push_devices ? '' : 'warn')}
          ${stat('Жалоб подал(а)', o.reports_made, 'на других')}
          ${stat('Жалоб на него', o.reports_against, 'на его питомцев', o.reports_against ? 'warn' : '')}
        </div>
        <p class="adm-sub" style="margin-top:8px">${flags}</p>

        <h3 class="adm-h3">Питомцы</h3>
        <div class="adm-list">${data.pets.length ? data.pets.map((p) => `
          <div class="adm-row compact">
            <div class="adm-row-top"><b>${esc(p.avatar || '🐕')} ${esc(p.name)}</b></div>
            <p class="adm-sub">${[p.breed, p.gender, p.age, p.weight].filter(Boolean).map(esc).join(' · ') || 'без подробностей'}</p>
          </div>`).join('') : '<p class="empty-note">Питомцев нет.</p>'}</div>

        <h3 class="adm-h3">Переписки (без текстов)</h3>
        <div class="adm-list">${data.threads.length ? data.threads.map((t) => `
          <button class="adm-row compact adm-row-btn" data-card-thread="${Number(t.id)}">
            <div class="adm-row-top"><b>#${t.id} · с ${esc(t.peer_nick)} (${esc(t.peer_pet)})</b><time>${esc(when(t.last_at || t.created_at))}</time></div>
            <p class="adm-sub">${t.messages} ${plural(t.messages, 'сообщение', 'сообщения', 'сообщений')}</p>
          </button>`).join('') : '<p class="empty-note">Переписок нет.</p>'}</div>

        <h3 class="adm-h3">Действия</h3>
        <div class="adm-actions">
          ${o.no_consent ? '<button class="btn-ghost" data-act="consent">Зафиксировать согласие</button>' : ''}
          <button class="btn-ghost" data-act="logout">Закрыть все сессии</button>
          ${o.role === 'admin'
            ? '<button class="btn-ghost" data-act="revoke">Снять роль владельца</button>'
            : '<button class="btn-ghost" data-act="grant">Выдать роль владельца</button>'}
        </div>
        <p class="micro" id="adm-one-note">Действия записываются в журнал владельца. Тексты переписки панель не показывает — это осознанно.</p>

        <h3 class="adm-h3">Последние действия владельца</h3>
        <div class="adm-list">${audit.actions.slice(0, 6).map((a) => `
          <div class="adm-row compact">
            <div class="adm-row-top"><b>${esc(a.action)}</b><time>${esc(when(a.created_at))}</time></div>
            <p class="adm-sub">${esc(a.actor_nick || '—')}${a.target ? ' → ' + esc(a.target) : ''}${a.note ? ' · ' + esc(a.note) : ''}</p>
          </div>`).join('') || '<p class="empty-note">Пока ничего не делали.</p>'}</div>
      `;

      // из карточки можно провалиться глубже — в конкретную переписку
      $('#adm-sheet-body').querySelectorAll('[data-card-thread]').forEach((row) => row.addEventListener('click', () => {
        const t = data.threads.find((x) => Number(x.id) === Number(row.dataset.cardThread));
        if (!t) return;
        openThreadSheet(t, o);
      }));

      $('#adm-sheet-body').querySelectorAll('[data-act]').forEach((btn) => btn.addEventListener('click', async () => {
        const act = btn.dataset.act;
        const labels = { consent: 'зафиксировать согласие', logout: 'закрыть все сессии', grant: 'выдать роль владельца', revoke: 'снять роль владельца' };
        if (!confirm(`Точно ${labels[act]} для @${o.nick}?`)) return;
        btn.disabled = true;
        try {
          await API.adminOwnerAction(o.id, act);
          await openOwner(o.id);
          await loadAudit();
          await loadPeople({ append: false });
        } catch (e) {
          const note = $('#adm-one-note');
          if (note) note.textContent = 'Не получилось: ' + (e.message || 'ошибка');
          btn.disabled = false;
        }
      }));
    } catch (e) {
      $('#adm-sheet-title').textContent = 'Аккаунт';
      $('#adm-sheet-body').innerHTML = `<p class="empty-note">Не удалось открыть: ${esc(e.message || 'ошибка сети')}</p>`;
    }
  }

  // клик по «тревожной» метрике — сразу список этих людей
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-jump-filter]');
    if (!btn) return;
    people.filter = btn.dataset.jumpFilter;
    people.q = '';
    $('#adm-search').value = '';
    $$('#adm-filters .seg').forEach((x) => x.classList.toggle('active', x.dataset.filter === people.filter));
    loadPeople({ append: false });
    const card = document.querySelector('#adm-people');
    const target = card && card.closest ? card.closest('.adm-card') : null;
    if (target && target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  /** Экран переписки. Без текстов — только участники, объём и время. */
  function openThreadSheet(t, owner) {
    const rows = [
      ['Диалог', '#' + t.id],
      ['Собеседник', `${t.peer_nick} (${t.peer_pet})`],
      ['Открыт', (owner && owner.nick ? 'аккаунтом @' + owner.nick : '—')],
      ['Сообщений', String(t.messages)],
      ['Последнее', t.last_at ? when(t.last_at) : '—'],
    ];
    openSheet('Переписка #' + t.id, `
      <div class="adm-kv">${rows.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
      <p class="adm-hint">Тексты панель не выгружает. Если нужен контекст для решения — в базе: <code>SELECT * FROM messages WHERE thread_id = ${Number(t.id)} ORDER BY id</code></p>
    `);
  }

  /* ---------- журнал ---------- */

  const AUDIT_LABELS = {
    'report.resolve': 'жалоба разобрана',
    'report.reopen': 'жалоба возвращена в очередь',
    'owner.consent': 'зафиксировано согласие',
    'owner.logout': 'сессии закрыты',
    'owner.grant': 'выдана роль владельца',
    'owner.revoke': 'снята роль владельца',
    'broadcast.send': 'рассылка',
    'hazard.remove': 'метка снята с карты',
  };

  async function loadAudit() {
    try {
      const { actions } = await API.adminAudit(30);
      $('#adm-audit').innerHTML = actions.length
        ? actions.map((a) => `
          <div class="adm-row compact">
            <div class="adm-row-top"><b>${esc(AUDIT_LABELS[a.action] || a.action)}</b><time>${esc(when(a.created_at))}</time></div>
            <p class="adm-sub">${esc(a.actor_nick || '—')}${a.target ? ' → ' + esc(a.target) : ''}${a.note ? ' · ' + esc(a.note) : ''}</p>
          </div>`).join('')
        : '<p class="empty-note">Журнал пуст: вы ещё ничего не меняли из панели.</p>';
    } catch { /* журнал не критичен для остальных блоков */ }
  }

  /*
   * Жалобы на метки опасностей. Отдельный блок, потому что это другой объект:
   * у метки нет диалога и питомца, зато есть тип, место и комментарий.
   *
   * Раньше здесь была только подсказка с SQL: владелец видел жалобу, но ничего
   * не мог с ней сделать из интерфейса. Теперь есть кнопка «Снять метку» —
   * одна на жалобу, потому что действие применяется к метке: если на неё
   * пожаловались четверо, снимается одна метка и закрываются все четыре
   * жалобы (об этом кнопка и предупреждает).
   */
  async function loadHazardReports() {
    const box = $('#adm-hazard-reports');
    if (!box) return;
    try {
      const { reports } = await API.adminHazardReports();
      $('#adm-hazard-reports-count').textContent = reports.length ? String(reports.length) : '';
      box.innerHTML = reports.length
        ? reports.map((r) => {
          const hid = Number(r.hazard_id) || 0;
          const many = Number(r.same_hazard) > 1;
          return `
          <div class="adm-row compact">
            <div class="adm-row-top">
              <b>${esc(HAZARD_LABELS[r.type] || r.type)}</b>
              <time>${esc(when(r.created_at))}</time>
            </div>
            <p class="adm-sub">
              ${esc(REASONS[r.reason] || r.reason)}
              · пожаловался <b>${esc(r.reporter_nick || '—')}</b>
              · метка #${hid}
              · ${Number(r.confirms) || 0} ${plural(r.confirms || 0, 'подтверждение', 'подтверждения', 'подтверждений')}
              ${many ? ` · <span class="adm-warn">${r.same_hazard} жалобы на эту метку</span>` : ''}
            </p>
            ${r.comment ? `<p class="adm-sub">«${esc(r.comment)}»</p>` : ''}
            <div class="adm-actions">
              <button class="btn-ghost" data-hz-goto="${hid}">Где это</button>
              <button class="btn-primary" data-hz-remove="${hid}" data-hz-many="${many ? r.same_hazard : 0}">
                ${many ? `Снять метку (закроет ${r.same_hazard} жалобы)` : 'Снять метку'}
              </button>
            </div>
          </div>`;
        }).join('')
        : '<p class="empty-note">Жалоб на метки нет.</p>';

      // «Где это»: открываем место метки на карте приложения — модератор должен
      // видеть, что снимает, а не только тип и номер
      box.querySelectorAll('[data-hz-goto]').forEach((btn) => btn.addEventListener('click', () => {
        const hid = Number(btn.dataset.hzGoto);
        const url = `./?hz=${hid}`;
        window.open(url, '_blank', 'noopener');
      }));

      // «Снять метку»: подтверждение → запрос → перерисовка списка и журнала
      box.querySelectorAll('[data-hz-remove]').forEach((btn) => btn.addEventListener('click', async () => {
        const hid = Number(btn.dataset.hzRemove);
        const many = Number(btn.dataset.hzMany) || 0;
        const ok = window.confirm(
          many > 1
            ? `Снять метку #${hid} с карты у всех? Жалобы на неё (${many}) будут закрыты. Цена ошибки: соседи перестанут видеть опасность.`
            : `Снять метку #${hid} с карты у всех?`,
        );
        if (!ok) return;
        btn.disabled = true;
        try {
          const res = await API.adminRemoveHazard(hid, 'снята по жалобе из панели');
          toastMini(res.text || 'Метка снята');
          await Promise.all([loadHazardReports(), loadAudit()]);
        } catch (e) {
          btn.disabled = false;
          toastMini(e && e.message ? e.message : 'Не получилось снять метку', true);
        }
      }));
    } catch { /* блок не должен ронять остальную панель */ }
  }

  /* Короткое сообщение над списком: в панели нет общего тоста. */
  function toastMini(text, bad) {
    let el = $('#adm-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'adm-toast';
      el.className = 'adm-toast';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.toggle('bad', !!bad);
    el.classList.add('on');
    clearTimeout(toastMini._t);
    toastMini._t = setTimeout(() => el.classList.remove('on'), 3200);
  }

  /* ---------- рассылка ---------- */

  let bcState = null;
  // Отмеченные получатели: id аккаунтов. Храним отдельно от отрисованного
  // списка, чтобы галочки не терялись при поиске и смене фильтра.
  const bcSelected = new Set();

  function bcPeople() {
    return (bcState && bcState.recipients) || [];
  }

  function bcSelectedRows() {
    const byId = new Map(bcPeople().map((r) => [Number(r.id), r]));
    return [...bcSelected].map((id) => byId.get(id)).filter(Boolean);
  }

  /** Итог выбора: сколько человек и устройств получит уведомление. */
  function bcSummary() {
    const rows = bcSelectedRows();
    const devices = rows.reduce((n, r) => n + Number(r.devices || 0), 0);
    const sum = $('#adm-bc-sum');
    if (!rows.length) {
      sum.textContent = 'никого не выбрано';
      sum.classList.remove('on');
    } else {
      sum.textContent = `уйдёт ${rows.length} ${plural(rows.length, 'человеку', 'человекам', 'человекам')} · ${devices} ${plural(devices, 'устройство', 'устройства', 'устройств')}`;
      sum.classList.add('on');
    }
    const nicks = rows.slice(0, 6).map((r) => '@' + r.nick).join(', ');
    $('#adm-bc-reach').textContent = rows.length
      ? (rows.length > 6 ? nicks + ' и ещё ' + (rows.length - 6) : nicks)
      : 'выберите получателей';
    $('#adm-bc-status').textContent = rows.length ? String(rows.length) : '';
    return { rows, devices };
  }

  /** Список получателей с чекбоксами — «на какие ники уйдёт». */
  function renderBcPeople() {
    const box = $('#adm-bc-people');
    const rows = bcPeople();
    if (!rows.length) {
      box.innerHTML = '<p class="empty-note">Некому отправлять: нет подписок на пуши'
        + (bcState && bcState.q ? ' по этому поиску' : '') + '.</p>';
      bcSummary();
      return;
    }
    box.innerHTML = rows.map((r) => {
      const on = bcSelected.has(Number(r.id));
      const badges = [
        r.devices > 1 ? `${r.devices} устр.` : '1 устр.',
        r.last_seen_at ? 'был(а) ' + when(r.last_seen_at) : 'ни разу не заходил(а)',
        r.no_consent ? 'нет согласия' : '',
        r.deleting ? 'удаляется' : '',
        r.privacy === 'friends' ? 'приватный' : '',
      ].filter(Boolean);
      return `<label class="adm-rcp${on ? ' on' : ''}">
        <input type="checkbox" data-rcp="${Number(r.id)}"${on ? ' checked' : ''}>
        <span class="adm-rcp-nick">@${esc(r.nick)}</span>
        <span class="adm-rcp-meta">${esc(badges.join(' · '))}</span>
      </label>`;
    }).join('');
    box.querySelectorAll('[data-rcp]').forEach((cb) => cb.addEventListener('change', () => {
      const id = Number(cb.dataset.rcp);
      if (cb.checked) bcSelected.add(id); else bcSelected.delete(id);
      cb.closest('.adm-rcp').classList.toggle('on', cb.checked);
      bcSummary();
      bcValidate();
    }));
    bcSummary();
    bcValidate();
  }

  /** Смена фильтра/поиска: список перерисовывается, галочки сохраняются. */
  async function reloadBcPeople({ keep = true } = {}) {
    const filter = $('#adm-bc-audience').value || 'all';
    const q = $('#adm-bc-search').value.trim();
    try {
      const state = await API.adminBroadcastState({
        filter: filter === 'none' ? 'all' : filter,
        q,
      });
      bcState = state;
      // «Выбрать всех» из фильтра: по умолчанию отмечаем именно тех, кого видно
      if (!keep) { /* выбор не трогаем */ }
      renderBcPeople();
    } catch (e) {
      $('#adm-bc-people').innerHTML = `<p class="empty-note">Не удалось получить список: ${esc(e.message || 'ошибка сети')}</p>`;
    }
  }

  function bcValidate() {
    const ok = $('#adm-bc-confirm').checked
      && $('#adm-bc-body').value.trim().length > 0
      && bcSelected.size > 0
      && bcState && bcState.enabled;
    $('#adm-bc-send').disabled = !ok;
  }

  /** Подпись «кому» для истории: аудитория или перечень отмеченных ников. */
  function audienceLabel(audience) {
    if (!audience) return '—';
    if (audience.startsWith('owners:')) {
      const rest = audience.slice(7);
      const num = /^\d+/.exec(rest);
      return 'выбрано ' + (num ? num[0] + ' чел.' : 'вручную') + (rest.slice(num ? num[0].length : 0));
    }
    if (audience === 'active7') return 'активные за 7 дней';
    if (audience === 'silent') return 'ни разу не заходили';
    return 'все с подпиской';
  }

  function renderBroadcast(state) {
    bcState = state;
    const enabled = state.enabled;
    const sub = $('#adm-bc-note');
    if (!enabled) {
      sub.textContent = 'Пуши недоступны на сервере: ' + (state.reason || 'модуль выключен');
    } else {
      sub.textContent = `Пауза между рассылками — ${Math.round(state.min_interval_sec / 60)} мин, длина — до ${state.max_chars} символов.`;
    }
    renderBcPeople();
    const hist = $('#adm-bc-history');
    hist.innerHTML = state.history.length
      ? state.history.map((b) => `
        <button class="adm-row compact adm-row-btn" data-broadcast="${Number(b.id)}">
          <div class="adm-row-top">
            <b>${esc(b.title)}</b>
            <time>${esc(when(b.created_at))}</time>
          </div>
          <p class="adm-sub">${esc(b.body)}</p>
          <p class="adm-sub">${esc(audienceLabel(b.audience))} ·
            доставлено ${b.sent_ok} из ${b.devices} устройств
            ${b.sent_fail ? ` · <span class="adm-warn">${b.sent_fail} ошибок</span>` : ''}
            · ${b.recipients} ${plural(b.recipients, 'человек', 'человека', 'человек')}</p>
        </button>`).join('')
      : '<p class="empty-note">Рассылок ещё не было.</p>';

    hist.querySelectorAll('[data-broadcast]').forEach((row) => row.addEventListener('click', () => {
      const b = state.history.find((x) => Number(x.id) === Number(row.dataset.broadcast));
      if (!b) return;
      const rows = [
        ['Заголовок', b.title],
        ['Текст', b.body],
        ['Ссылка при открытии', b.url || './'],
        ['Кому', audienceLabel(b.audience)],
        ['Отправил', b.actor_nick || '—'],
        ['Когда', when(b.created_at)],
        ['Устройств', String(b.devices)],
        ['Доставлено', `${b.sent_ok} (${b.devices ? Math.round((b.sent_ok / b.devices) * 100) : 0}%)`],
        ['Ошибок', String(b.sent_fail)],
        ['Получателей', `${b.recipients} ${plural(b.recipients, 'человек', 'человека', 'человек')}`],
      ];
      openSheet('Рассылка #' + b.id, `
        <div class="adm-kv">${rows.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
        <p class="adm-hint">Мёртвые подписки (404/410 от push-сервиса) удаляются автоматически — поэтому следующие рассылки точнее.</p>
        <div class="adm-actions">
          <button class="btn-ghost" data-repeat="${Number(b.id)}">Повторить текст</button>
        </div>
      `);
      const rep = document.querySelector('[data-repeat]');
      if (rep) rep.addEventListener('click', () => {
        $('#adm-bc-title').value = b.title;
        $('#adm-bc-body').value = b.body;
        $('#adm-bc-url').value = b.url || './';
        $('#adm-bc-left').textContent = String(b.body.length);
        $('#adm-bc-confirm').checked = false;
        bcValidate();
        closeSheet();
        const card = document.getElementById('adm-bc-card');
        if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }));
    bcValidate();
  }

  async function loadBroadcast() {
    try {
      renderBroadcast(await API.adminBroadcastState({
        filter: $('#adm-bc-audience').value === 'none' ? 'all' : ($('#adm-bc-audience').value || 'all'),
        q: $('#adm-bc-search').value.trim(),
      }));
    } catch (e) {
      $('#adm-bc-note').textContent = 'Не удалось получить состояние рассылки: ' + (e.message || 'ошибка сети');
    }
  }

  /* ---------- загрузка ---------- */

  let busy = false;
  async function load() {
    if (busy) return;
    busy = true;
    showLoading(true);
    try {
      const me = await API.me();
      if (!me.owner) {
        showGate('login', 'Нужно войти в аккаунт владельца',
          'Войдите в приложении «Хвост Рядом» под ником с ролью admin, затем вернитесь сюда.');
        return;
      }
      if (me.owner.role !== 'admin') {
        showGate('denied',
          `Аккаунт «${me.owner.nick}» — обычный пользователь. Роль admin выдаётся вручную в базе: `
          + "UPDATE owners SET role = 'admin' WHERE nick = '…'; (см. tail/README.md).");
        return;
      }
      gateShown = false;
      $('#adm-gate').classList.add('hidden');
      $('#adm-body').classList.remove('hidden');
      $('#adm-nick').textContent = me.owner.nick;

      const data = await API.adminOverview({
        days: range,
        reports: showAllReports ? 'all' : 'open',
        threads: showEmptyThreads ? 'all' : 'active',
      });
      renderKpi(data.totals);
      renderChart(data.registrations);
      renderReports(data.reports);
      renderThreads(data.threads);
      renderOwners(data.recentOwners);
      renderBlocks(data.blocks);
      $('#adm-updated').textContent = 'обновлено ' + new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      // новые блоки не должны ронять основные цифры, если один из них отвалится
      await Promise.all([refreshExtras(), loadPeople({ append: false }), loadBroadcast(), loadAudit(), loadHazardReports()]);
      // прямая ссылка на карточку: #owner=12 — удобно, когда разбираешь случай
      // в другой вкладке или пересылаешь коллеге конкретного человека
      const deep = /^#owner=(\d+)$/.exec(location.hash || '');
      if (deep && !sheetOpen) openOwner(Number(deep[1]));
      $('#adm-error').classList.add('hidden');
    } catch (e) {
      if (e && e.status === 401) {
        showGate('login', 'Сессия закончилась', 'Снова войдите в приложении под аккаунтом владельца.');
        return;
      }
      if (e && e.status === 403) {
        showGate('denied', 'У этого аккаунта нет роли admin.', 'Роль выдаётся в базе: UPDATE owners SET role = …');
        return;
      }
      const box = $('#adm-error');
      box.classList.remove('hidden');
      box.textContent = 'Не удалось загрузить данные: ' + (e && e.message ? e.message : 'ошибка сети');
    } finally {
      showLoading(false);
      busy = false;
    }
  }

  /**
   * Метрики, которые грузятся отдельно от сводки: если что-то из них
   * отвалится (например, журнал рассылок на старой базе), основные
   * счётчики всё равно должны остаться на экране.
   */
  async function refreshExtras() {
    try {
      const m = await API.adminMetrics();
      renderAudience(m);
      renderPush(m);
    } catch (e) {
      $('#adm-audience').innerHTML = `<p class="empty-note">Метрики недоступны: ${esc(e.message || 'ошибка')}</p>`;
    }
  }

  /* ---------- управление ---------- */
  $$('#adm-range .seg').forEach((b) => b.addEventListener('click', () => {
    range = Number(b.dataset.days) || 14;
    $$('#adm-range .seg').forEach((x) => x.classList.toggle('active', x === b));
    load();
  }));
  $('#adm-reports-all').addEventListener('change', (e) => {
    showAllReports = e.target.checked;
    load();
  });
  $('#adm-threads-all').addEventListener('change', (e) => {
    showEmptyThreads = e.target.checked;
    load();
  });
  $('#adm-refresh').addEventListener('click', load);

  // люди: фильтр, поиск (с паузой, чтобы не дёргать сервер на каждую букву)
  $$('#adm-filters .seg').forEach((b) => b.addEventListener('click', () => {
    people.filter = b.dataset.filter;
    $$('#adm-filters .seg').forEach((x) => x.classList.toggle('active', x === b));
    loadPeople({ append: false });
  }));
  let searchTimer = 0;
  $('#adm-search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const val = e.target.value.trim();
    searchTimer = setTimeout(() => {
      people.q = val;
      // ищем по всей базе, а не внутри выбранного фильтра: иначе «нет
      // результатов» выглядит как «такого человека нет», хотя он есть
      if (val && people.filter !== 'all') {
        people.filter = 'all';
        $$('#adm-filters .seg').forEach((x) => x.classList.toggle('active', x.dataset.filter === 'all'));
      }
      loadPeople({ append: false });
    }, 250);
  });
  $('#adm-people-more').addEventListener('click', () => loadPeople({ append: true }));
  $('#adm-people').addEventListener('click', (e) => {
    const row = e.target.closest('[data-owner]');
    if (row) openOwner(Number(row.dataset.owner));
  });
  $('#adm-sheet-back').addEventListener('click', () => closeSheet());

  // рассылка: счётчик символов, подтверждение и отправка
  $('#adm-bc-body').addEventListener('input', (e) => {
    $('#adm-bc-left').textContent = String(e.target.value.length);
    bcValidate();
  });
  $('#adm-bc-confirm').addEventListener('change', bcValidate);

  // «Быстрый выбор»: не отправляет, а отмечает галочки — что видно в счётчике
  $('#adm-bc-audience').addEventListener('change', async (e) => {
    const mode = e.target.value;
    await reloadBcPeople();
    if (mode === 'none') {
      bcSelected.clear();
    } else {
      bcPeople().forEach((r) => bcSelected.add(Number(r.id)));
    }
    renderBcPeople();
    e.target.value = 'all';
  });
  $('#adm-bc-all').addEventListener('click', () => {
    bcPeople().forEach((r) => bcSelected.add(Number(r.id)));
    renderBcPeople();
  });
  $('#adm-bc-none').addEventListener('click', () => {
    bcSelected.clear();
    renderBcPeople();
  });
  let bcSearchTimer = 0;
  $('#adm-bc-search').addEventListener('input', () => {
    clearTimeout(bcSearchTimer);
    bcSearchTimer = setTimeout(() => reloadBcPeople(), 250);
  });
  $('#adm-bc-send').addEventListener('click', async () => {
    const btn = $('#adm-bc-send');
    const chosen = bcSelectedRows();
    const devices = chosen.reduce((n, r) => n + Number(r.devices || 0), 0);
    const payload = {
      title: $('#adm-bc-title').value.trim(),
      body: $('#adm-bc-body').value.trim(),
      url: $('#adm-bc-url').value.trim() || './',
      owners: chosen.map((r) => Number(r.id)),
      confirm: 'SEND',
    };
    // В подтверждении — имена, а не «N человек»: промахнуться невозможно
    const nicks = chosen.map((r) => '@' + r.nick);
    const list = nicks.length > 12 ? nicks.slice(0, 12).join(', ') + ` и ещё ${nicks.length - 12}` : nicks.join(', ');
    const ask = `Уйдёт ${chosen.length} ${plural(chosen.length, 'человеку', 'человекам', 'человекам')} (${devices} ${plural(devices, 'устройство', 'устройства', 'устройств')}):\n\n${list}\n\nТекст: «${payload.body.slice(0, 80)}»\n\nОтменить будет нельзя.`;
    if (!confirm(ask)) return;
    btn.disabled = true;
    $('#adm-bc-note').textContent = 'Отправляем…';
    try {
      const res = await API.adminBroadcastSend(payload);
      $('#adm-bc-note').textContent = `Готово: принято ${res.ok} из ${res.devices} устройств (${res.recipients} чел.), ошибок ${res.fail}.`;
      $('#adm-bc-body').value = '';
      $('#adm-bc-title').value = '';
      $('#adm-bc-left').textContent = '0';
      $('#adm-bc-confirm').checked = false;
      bcSelected.clear();
      await loadBroadcast();
      await refreshExtras();
      await loadAudit();
    } catch (e) {
      $('#adm-bc-note').textContent = 'Не отправлено: ' + (e.message || 'ошибка');
    } finally {
      bcValidate();
    }
  });
  $('#adm-gate-login').addEventListener('click', () => { location.href = './index.html'; });

  // демо-режим (GitHub Pages): сервера нет, панель честно об этом говорит
  API.init()
    .then(() => {
      if (API.isDemo) {
        showGate('demo', 'В демо на GitHub Pages аккаунты живут в браузере, и контролировать там нечего.',
          'Панель владельца работает только на сервере с базой: Amvera или локальный запуск. '
          + 'В демо на GitHub Pages аккаунты живут в браузере, и контролировать там нечего.');
        return;
      }
      load();
    });
})();
