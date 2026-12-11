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
    other: 'Другое',
  };

  let range = 14;
  let showAllReports = false;
  let showEmptyThreads = false;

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
      </div>`).join('');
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
      </div>`).join('');
  }

  function renderOwners(list) {
    $('#adm-owners').innerHTML = list.length
      ? list.map((o) => `
        <div class="adm-row compact">
          <div class="adm-row-top">
            <b>${esc(o.nick)}${o.admin ? ' <span class="adm-tag role">владелец</span>' : ''}</b>
            <time>${esc(when(o.created_at))}</time>
          </div>
          <p class="adm-sub">${o.pets} ${plural(o.pets, 'питомец', 'питомца', 'питомцев')}${o.delete_requested_at ? ' · <span class="adm-warn">удаляется</span>' : ''}${o.last_seen_at ? ` · был(а) ${esc(when(o.last_seen_at))}` : ' · ни разу не заходил(а)'}</p>
        </div>`).join('')
      : '<p class="empty-note">Аккаунтов нет.</p>';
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
