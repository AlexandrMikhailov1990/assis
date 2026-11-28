/* Рассыльщик — фронтенд (без сборки, ванильный JS) */
'use strict';

// ---------- Утилиты ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');

let META = { channels: [], variables: [], dry_run: false };
let refreshTimer = null;

async function api(path, opts = {}) {
  // Браузерная демо-версия (GitHub Pages): запросы обрабатываются локально
  if (window.DEMO_API) {
    try {
      return await window.DEMO_API(path, opts);
    } catch (e) {
      throw new Error(e.message || 'Ошибка');
    }
  }
  const res = await fetch('/api' + path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data;
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

const STATUS_LABEL = {
  scheduled: 'Запланирована', sending: 'Отправляется', completed: 'Завершена', cancelled: 'Отменена',
  pending: 'В очереди', sent: 'Доставлено', failed: 'Не доставлено', skipped: 'Пропущено',
};
const pill = (s) => `<span class="pill ${s}">${STATUS_LABEL[s] || s}</span>`;
const CH_ICON = { email: '✉️', telegram: '✈️', vk: '💬' };
const chLabel = (id) => (META.channels.find((c) => c.id === id) || {}).label || id;
const chChip = (id) => `<span class="chip ch-${id}">${CH_ICON[id] || ''} ${esc(chLabel(id))}</span>`;

const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const fmtNum = (n) => Number(n || 0).toLocaleString('ru-RU');
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

function relTime(iso) {
  const diff = new Date(iso) - Date.now();
  const abs = Math.abs(diff);
  const m = Math.round(abs / 60000);
  let s;
  if (m < 1) s = 'меньше минуты';
  else if (m < 60) s = `${m} мин`;
  else if (m < 60 * 24) s = `${Math.floor(m / 60)} ч ${m % 60} мин`;
  else s = `${Math.floor(m / 1440)} дн ${Math.floor((m % 1440) / 60)} ч`;
  return diff >= 0 ? `через ${s}` : `${s} назад`;
}

// ISO -> значение для <input type="datetime-local"> в локальном времени
function toLocalInput(iso) {
  const d = iso ? new Date(iso) : new Date(Date.now() + 3600000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderTemplate(text, contact) {
  const name = (contact.name || '').trim();
  const vars = { name, first_name: name.split(/\s+/)[0] || '', email: contact.email || '', date: new Date().toLocaleDateString('ru-RU') };
  return String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? vars[k] : m));
}

function progressBar(st) {
  const total = st.total || 0;
  if (!total) return '<div class="progress"></div>';
  return `<div class="progress" title="Доставлено ${st.sent}, не доставлено ${st.failed}, в очереди ${st.pending}, пропущено ${st.skipped}">
    <span class="p-sent" style="width:${(st.sent / total) * 100}%"></span>
    <span class="p-failed" style="width:${(st.failed / total) * 100}%"></span>
    <span class="p-pending" style="width:${(st.pending / total) * 100}%"></span>
    <span class="p-skipped" style="width:${(st.skipped / total) * 100}%"></span>
  </div>`;
}
const LEGEND = `<div class="legend"><span><i style="background:var(--green)"></i>Доставлено</span><span><i style="background:var(--red)"></i>Не доставлено</span><span><i style="background:var(--primary);opacity:.5"></i>В очереди</span><span><i style="background:#c3c8d4"></i>Пропущено (нет адреса)</span></div>`;

const emptyState = (icon, text, action = '') => `<div class="empty"><div class="big">${icon}</div><div>${text}</div>${action ? `<div class="mt">${action}</div>` : ''}</div>`;

// ---------- Модальные окна ----------
function openModal(html, { wide = false } = {}) {
  const root = $('#modalRoot');
  root.innerHTML = `<div class="modal-backdrop"><div class="modal ${wide ? 'wide' : ''}">${html}</div></div>`;
  const backdrop = root.firstElementChild;
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) closeModal(); });
  $$('[data-close]', root).forEach((b) => b.addEventListener('click', closeModal));
  return root.querySelector('.modal');
}
function closeModal() { $('#modalRoot').innerHTML = ''; }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

function confirmDialog(text, okLabel = 'Подтвердить', danger = false) {
  return new Promise((resolve) => {
    const m = openModal(`<div class="modal-head"><h2>Подтверждение</h2><button class="x" data-close>×</button></div>
      <p>${text}</p>
      <div class="modal-foot"><button class="btn" data-close>Отмена</button><button class="btn ${danger ? 'danger' : 'primary'}" id="okBtn">${okLabel}</button></div>`);
    $('#okBtn', m).onclick = () => { closeModal(); resolve(true); };
    $$('[data-close]', m).forEach((b) => b.addEventListener('click', () => resolve(false)));
  });
}

// ---------- Роутер ----------
const routes = [
  [/^\/$/, viewDashboard, 'dashboard'],
  [/^\/scheduled$/, viewScheduled, 'scheduled'],
  [/^\/campaigns$/, viewCampaigns, 'campaigns'],
  [/^\/campaigns\/new$/, (m, q) => viewCampaignForm(null, q), 'new'],
  [/^\/campaigns\/(\d+)\/edit$/, (m) => viewCampaignForm(m[1]), 'scheduled'],
  [/^\/campaigns\/(\d+)$/, (m) => viewCampaign(m[1]), 'campaigns'],
  [/^\/contacts$/, viewContacts, 'contacts'],
  [/^\/groups$/, viewGroups, 'groups'],
  [/^\/templates$/, viewTemplates, 'templates'],
  [/^\/settings$/, viewSettings, 'settings'],
];

async function router() {
  clearInterval(refreshTimer);
  refreshTimer = null;
  closeModal();
  const hash = location.hash.slice(1) || '/';
  const [path, qs] = hash.split('?');
  const query = new URLSearchParams(qs || '');
  for (const [re, view, nav] of routes) {
    const m = path.match(re);
    if (m) {
      $$('.sidebar nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === nav));
      try {
        await view(m, query);
      } catch (e) {
        app.innerHTML = `<div class="error-box">Ошибка: ${esc(e.message)}</div>`;
      }
      return;
    }
  }
  app.innerHTML = emptyState('🤷', 'Страница не найдена', '<a class="btn" href="#/">На главную</a>');
}

async function refreshMeta() {
  META = await api('/meta');
  $('#dryRunBanner').hidden = !META.dry_run;
  $('#demoBanner').hidden = !META.demo;
  const sched = await api('/campaigns?status=scheduled').catch(() => []);
  const b = $('#scheduledBadge');
  b.hidden = !sched.length;
  b.textContent = sched.length;
}

function autoRefresh(fn, ms = 4000) {
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if ($('#modalRoot').innerHTML) return; // не мешаем, пока открыто окно
    fn().catch(() => {});
  }, ms);
}

// ---------- Обзор / статистика ----------
async function viewDashboard() {
  const draw = async () => {
    const s = await api('/stats');
    const attempted = s.totals.sent + s.totals.failed;
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      const row = s.daily.find((r) => r.day === d) || { sent: 0, failed: 0 };
      days.push({ d, sent: row.sent || 0, failed: row.failed || 0 });
    }
    const maxDay = Math.max(1, ...days.map((d) => d.sent + d.failed));

    app.innerHTML = `
      <div class="page-head">
        <div><h1>Обзор</h1><div class="sub">Статистика доставки по всем рассылкам</div></div>
        <div class="actions"><a class="btn primary" href="#/campaigns/new">✉️ Новая рассылка</a></div>
      </div>

      <div class="grid grid-4">
        <div class="card stat green"><span class="label">Доставлено</span><span class="value">${fmtNum(s.totals.sent)}</span><span class="hint">${pct(s.totals.sent, attempted)}% успешных отправок</span></div>
        <div class="card stat red"><span class="label">Не доставлено</span><span class="value">${fmtNum(s.totals.failed)}</span><span class="hint">ошибки при отправке</span></div>
        <div class="card stat"><span class="label">Пропущено</span><span class="value">${fmtNum(s.totals.skipped)}</span><span class="hint">нет адреса в канале / отменено</span></div>
        <div class="card stat amber"><span class="label">Запланировано</span><span class="value">${fmtNum(s.campaigns.scheduled || 0)}</span><span class="hint">рассылок ожидают отправки</span></div>
      </div>

      <div class="grid grid-2 mt">
        <div class="card">
          <h2>По каналам</h2>
          <table>
            <thead><tr><th>Канал</th><th class="right">Доставлено</th><th class="right">Не доставлено</th><th class="right">Пропущено</th><th>Успешность</th></tr></thead>
            <tbody>
              ${META.channels.map((c) => {
                const st = s.byChannel[c.id] || {};
                const tot = (st.sent || 0) + (st.failed || 0) + (st.pending || 0) + (st.skipped || 0);
                return `<tr>
                  <td>${chChip(c.id)} ${c.configured ? '' : '<div class="small muted">не настроен</div>'}</td>
                  <td class="right">${fmtNum(st.sent)}</td>
                  <td class="right">${fmtNum(st.failed)}</td>
                  <td class="right">${fmtNum(st.skipped)}</td>
                  <td style="min-width:120px">${progressBar({ ...st, total: tot })}<div class="small muted">${pct(st.sent, (st.sent || 0) + (st.failed || 0))}%</div></td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
          ${LEGEND}
        </div>
        <div class="card">
          <h2>Отправки за 14 дней</h2>
          <div class="chart">
            ${days.map((d) => `<div class="col" title="${new Date(d.d).toLocaleDateString('ru-RU')}: доставлено ${d.sent}, не доставлено ${d.failed}">
              <div class="bars">
                <span class="b-sent" style="height:${(d.sent / maxDay) * 100}%"></span>
                <span class="b-failed" style="height:${(d.failed / maxDay) * 100}%"></span>
              </div>
              <span class="day">${d.d.slice(8, 10)}.${d.d.slice(5, 7)}</span>
            </div>`).join('')}
          </div>
          <div class="legend"><span><i style="background:var(--green)"></i>Доставлено</span><span><i style="background:var(--red)"></i>Не доставлено</span></div>
        </div>
      </div>

      <div class="grid grid-2 mt">
        <div class="card">
          <div class="page-head" style="margin-bottom:8px"><h2 style="margin:0">⏰ Ближайшие запланированные</h2><a href="#/scheduled">Все →</a></div>
          ${s.nextScheduled.length ? `<table><tbody>${s.nextScheduled.map((c) => `
            <tr class="clickable" onclick="location.hash='#/campaigns/${c.id}'">
              <td><b>${esc(c.name)}</b><div class="small muted">${c.channels.map(chChip).join('')}</div></td>
              <td class="nowrap right">${fmtDate(c.scheduled_at)}<div class="small muted">${relTime(c.scheduled_at)}</div></td>
              <td class="right nowrap">~${fmtNum(Object.values(c.estimate.byChannel).reduce((a, b) => a + b.reachable, 0))} сообщ.</td>
            </tr>`).join('')}</tbody></table>` : emptyState('🗓️', 'Нет запланированных рассылок')}
        </div>
        <div class="card">
          <div class="page-head" style="margin-bottom:8px"><h2 style="margin:0">📋 Последние рассылки</h2><a href="#/campaigns">Все →</a></div>
          ${s.recent.length ? `<table><tbody>${s.recent.map((c) => `
            <tr class="clickable" onclick="location.hash='#/campaigns/${c.id}'">
              <td><b>${esc(c.name)}</b><div class="small muted">${fmtDate(c.started_at || c.scheduled_at)}</div></td>
              <td>${pill(c.status)}</td>
              <td style="min-width:140px">${progressBar(c.stats.total)}<div class="small muted">✅ ${c.stats.total.sent} &nbsp; ❌ ${c.stats.total.failed}</div></td>
            </tr>`).join('')}</tbody></table>` : emptyState('📭', 'Рассылок пока не было')}
        </div>
      </div>

      ${s.topErrors.length ? `<div class="card mt"><h2>Частые причины недоставки</h2>
        <table><thead><tr><th>Канал</th><th>Ошибка</th><th class="right">Кол-во</th></tr></thead><tbody>
        ${s.topErrors.map((e) => `<tr><td>${chChip(e.channel)}</td><td class="err-text">${esc(e.error)}</td><td class="right">${fmtNum(e.n)}</td></tr>`).join('')}
        </tbody></table></div>` : ''}

      ${s.contacts === 0 ? `<div class="card mt">${emptyState('👋', 'Начните с добавления контактов и настройки каналов', '<a class="btn primary" href="#/contacts">Добавить контакты</a> <a class="btn" href="#/settings">Настройки каналов</a>')}</div>` : ''}
    `;
  };
  await draw();
  autoRefresh(draw, 5000);
}

// ---------- Запланированные ----------
async function viewScheduled() {
  const draw = async () => {
    const list = await api('/campaigns?status=scheduled');
    const sending = await api('/campaigns?status=sending');
    const totalMsgs = list.reduce((sum, c) => sum + Object.values(c.estimate.byChannel).reduce((a, b) => a + b.reachable, 0), 0);
    app.innerHTML = `
      <div class="page-head">
        <div><h1>Запланированные рассылки</h1><div class="sub">${list.length ? `${list.length} рассылок · около ${fmtNum(totalMsgs)} сообщений в очереди` : 'Очередь пуста'}</div></div>
        <div class="actions"><a class="btn primary" href="#/campaigns/new?schedule=1">⏰ Запланировать рассылку</a></div>
      </div>
      ${sending.length ? `<div class="card" style="margin-bottom:16px"><h2>🚀 Отправляются сейчас</h2>
        ${sending.map((c) => `<div class="reach-row"><a href="#/campaigns/${c.id}"><b>${esc(c.name)}</b></a>
          <span style="flex:1;margin:0 16px;align-self:center">${progressBar(c.stats.total)}</span>
          <span class="small muted nowrap">${c.stats.total.sent + c.stats.total.failed + c.stats.total.skipped} / ${c.stats.total.total}</span></div>`).join('')}
      </div>` : ''}
      ${list.length ? list.map(schedCard).join('') : `<div class="card">${emptyState('🗓️', 'Нет запланированных рассылок', '<a class="btn primary" href="#/campaigns/new?schedule=1">Запланировать</a>')}</div>`}
    `;
    bindSchedActions(draw);
  };
  await draw();
  autoRefresh(draw, 10000);
}

function schedCard(c) {
  const d = new Date(c.scheduled_at);
  const due = d <= new Date();
  const reach = c.estimate.byChannel;
  const totalReach = Object.values(reach).reduce((a, b) => a + b.reachable, 0);
  const notConfigured = c.channels.filter((id) => !(META.channels.find((x) => x.id === id) || {}).configured);
  return `<div class="card sched-card">
    <div class="sched-time ${due ? 'due' : ''}">
      <div class="d">${d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}</div>
      <div class="t">${d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</div>
      <div class="c">${due ? 'отправляется…' : relTime(c.scheduled_at)}</div>
    </div>
    <div>
      <h3 style="margin-bottom:2px"><a href="#/campaigns/${c.id}">${esc(c.name)}</a></h3>
      ${c.subject ? `<div><b>Тема:</b> ${esc(c.subject)}</div>` : ''}
      <div class="msg-preview">${esc(c.body)}</div>
      <div class="meta-line">
        <span>Получатели: <b>${c.target_all ? 'все контакты' : c.groups.map((g) => esc(g.name)).join(', ') || '—'}</b> (${fmtNum(c.estimate.contacts)})</span>
        <span>Сообщений: <b>~${fmtNum(totalReach)}</b></span>
      </div>
      <div class="meta-line">
        ${c.channels.map((id) => `<span>${chChip(id)} <b>${fmtNum(reach[id]?.reachable)}</b>${reach[id]?.missing ? ` <span class="small">(без адреса: ${reach[id].missing})</span>` : ''}</span>`).join('')}
      </div>
      ${notConfigured.length && !META.dry_run ? `<div class="warn">⚠️ Не настроены каналы: ${notConfigured.map(chLabel).join(', ')} — сообщения по ним не будут доставлены. <a href="#/settings">Настроить</a></div>` : ''}
    </div>
    <div class="actions" style="flex-direction:column;align-items:stretch">
      <a class="btn sm" href="#/campaigns/${c.id}/edit">✏️ Изменить</a>
      <button class="btn sm" data-send-now="${c.id}">🚀 Отправить сейчас</button>
      <button class="btn sm danger" data-cancel="${c.id}">✖ Отменить</button>
    </div>
  </div>`;
}

function bindSchedActions(after) {
  $$('[data-send-now]').forEach((b) => (b.onclick = async () => {
    if (!(await confirmDialog('Отправить рассылку прямо сейчас?', 'Отправить'))) return;
    try {
      await api(`/campaigns/${b.dataset.sendNow}/send-now`, { method: 'POST' });
      toast('Рассылка запущена', 'success');
      await refreshMeta();
      location.hash = `#/campaigns/${b.dataset.sendNow}`;
    } catch (e) { toast(e.message, 'error'); }
  }));
  $$('[data-cancel]').forEach((b) => (b.onclick = async () => {
    if (!(await confirmDialog('Отменить рассылку? Неотправленные сообщения не будут отправлены.', 'Отменить рассылку', true))) return;
    try {
      await api(`/campaigns/${b.dataset.cancel}/cancel`, { method: 'POST' });
      toast('Рассылка отменена');
      await refreshMeta();
      await after();
    } catch (e) { toast(e.message, 'error'); }
  }));
}

// ---------- Список рассылок ----------
async function viewCampaigns(m, query) {
  const filter = query.get('status') || '';
  const all = await api('/campaigns');
  const counts = all.reduce((acc, c) => ((acc[c.status] = (acc[c.status] || 0) + 1), acc), {});
  const list = filter ? all.filter((c) => c.status === filter) : all;
  const tabs = [['', 'Все', all.length], ['scheduled', 'Запланированные'], ['sending', 'Отправляются'], ['completed', 'Завершённые'], ['cancelled', 'Отменённые']];

  app.innerHTML = `
    <div class="page-head">
      <div><h1>Все рассылки</h1><div class="sub">История отправок и статистика доставки</div></div>
      <div class="actions"><a class="btn primary" href="#/campaigns/new">✉️ Новая рассылка</a></div>
    </div>
    <div class="tabs">${tabs.map(([k, l, n]) => `<button class="${filter === k ? 'active' : ''}" data-tab="${k}">${l}<span class="cnt">${n ?? counts[k] ?? 0}</span></button>`).join('')}</div>
    <div class="card">
      ${list.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Рассылка</th><th>Каналы</th><th>Статус</th><th>Дата</th><th>Доставка</th></tr></thead>
        <tbody>${list.map((c) => `
          <tr class="clickable" onclick="location.hash='#/campaigns/${c.id}'">
            <td><b>${esc(c.name)}</b><div class="small muted">${c.target_all ? 'Все контакты' : c.groups.map((g) => esc(g.name)).join(', ')}</div></td>
            <td>${c.channels.map(chChip).join('')}</td>
            <td>${pill(c.status)}</td>
            <td class="nowrap">${fmtDate(c.started_at || c.scheduled_at)}${c.status === 'scheduled' ? `<div class="small muted">${relTime(c.scheduled_at)}</div>` : ''}</td>
            <td style="min-width:170px">${c.status === 'scheduled'
              ? `<span class="small muted">~${fmtNum(Object.values(c.estimate.byChannel).reduce((a, b) => a + b.reachable, 0))} сообщений</span>`
              : `${progressBar(c.stats.total)}<div class="small muted">✅ ${c.stats.total.sent} · ❌ ${c.stats.total.failed} · ⏭ ${c.stats.total.skipped}</div>`}</td>
          </tr>`).join('')}</tbody></table></div>` : emptyState('📭', 'Рассылок нет')}
    </div>`;
  $$('[data-tab]').forEach((b) => (b.onclick = () => (location.hash = b.dataset.tab ? `#/campaigns?status=${b.dataset.tab}` : '#/campaigns')));
  if (all.some((c) => c.status === 'sending')) autoRefresh(() => viewCampaigns(m, query), 4000);
}

// ---------- Карточка рассылки ----------
async function viewCampaign(id) {
  let delFilter = { status: '', channel: '' };

  const drawDeliveries = async () => {
    const qs = new URLSearchParams(Object.entries(delFilter).filter(([, v]) => v)).toString();
    const rows = await api(`/campaigns/${id}/deliveries?${qs}`);
    const box = $('#deliveries');
    if (!box) return;
    box.innerHTML = rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Контакт</th><th>Канал</th><th>Адрес</th><th>Статус</th><th>Время / ошибка</th></tr></thead>
      <tbody>${rows.map((d) => `<tr>
        <td>${esc(d.contact_name || '—')}</td>
        <td>${chChip(d.channel)}</td>
        <td class="small">${esc(d.address || '—')}</td>
        <td>${pill(d.status)}</td>
        <td class="small">${d.status === 'sent' ? fmtDate(d.sent_at) : d.error ? `<span class="err-text">${esc(d.error)}</span>` : ''}</td>
      </tr>`).join('')}</tbody></table></div>
      ${rows.length >= 500 ? '<div class="hint">Показаны первые 500 записей — используйте фильтры</div>' : ''}`
      : emptyState('🔍', 'Нет записей');
  };

  const draw = async () => {
    const c = await api(`/campaigns/${id}`);
    const t = c.stats.total;
    const attempted = t.sent + t.failed;
    app.innerHTML = `
      <div class="page-head">
        <div>
          <div class="small"><a href="#/campaigns">← Все рассылки</a></div>
          <h1>${esc(c.name)} ${pill(c.status)}</h1>
          <div class="sub">${c.status === 'scheduled' ? `Запланирована на ${fmtDate(c.scheduled_at)} (${relTime(c.scheduled_at)})` : `Начата ${fmtDate(c.started_at)}${c.finished_at ? ` · завершена ${fmtDate(c.finished_at)}` : ''}`}</div>
        </div>
        <div class="actions">
          ${c.status === 'scheduled' ? `<a class="btn" href="#/campaigns/${c.id}/edit">✏️ Изменить</a><button class="btn" data-send-now="${c.id}">🚀 Отправить сейчас</button><button class="btn danger" data-cancel="${c.id}">✖ Отменить</button>` : ''}
          ${c.status === 'sending' ? `<button class="btn danger" data-cancel="${c.id}">⏹ Остановить</button>` : ''}
          ${c.status === 'completed' && t.failed ? `<button class="btn primary" id="retryBtn">🔁 Повторить недоставленные (${t.failed})</button>` : ''}
          <button class="btn" id="dupBtn">⧉ Дублировать</button>
          ${c.status !== 'sending' ? '<button class="btn danger" id="delBtn">🗑</button>' : ''}
        </div>
      </div>

      ${c.status === 'scheduled' ? schedCard(c) : `
      <div class="grid grid-4">
        <div class="card stat"><span class="label">Всего сообщений</span><span class="value">${fmtNum(t.total)}</span><span class="hint">${c.channels.length} канал(а)</span></div>
        <div class="card stat green"><span class="label">Доставлено</span><span class="value">${fmtNum(t.sent)}</span><span class="hint">${pct(t.sent, attempted)}% от отправленных</span></div>
        <div class="card stat red"><span class="label">Не доставлено</span><span class="value">${fmtNum(t.failed)}</span><span class="hint">${pct(t.failed, attempted)}% от отправленных</span></div>
        <div class="card stat"><span class="label">Пропущено / в очереди</span><span class="value">${fmtNum(t.skipped)} / ${fmtNum(t.pending)}</span><span class="hint">нет адреса / ждут отправки</span></div>
      </div>
      <div class="card mt">
        <h2>Доставка по каналам</h2>
        <table><thead><tr><th>Канал</th><th class="right">Всего</th><th class="right">Доставлено</th><th class="right">Не доставлено</th><th class="right">Пропущено</th><th class="right">В очереди</th><th style="width:30%">Прогресс</th></tr></thead>
        <tbody>${c.channels.map((ch) => {
          const s = c.stats.byChannel[ch] || { total: 0, sent: 0, failed: 0, skipped: 0, pending: 0 };
          return `<tr><td>${chChip(ch)}</td><td class="right">${s.total}</td><td class="right">${s.sent}</td><td class="right">${s.failed}</td><td class="right">${s.skipped}</td><td class="right">${s.pending}</td><td>${progressBar(s)}</td></tr>`;
        }).join('')}</tbody></table>
        ${LEGEND}
      </div>`}

      <div class="grid grid-2 mt">
        <div class="card">
          <h2>Сообщение</h2>
          ${c.subject ? `<div style="margin-bottom:8px"><b>Тема:</b> ${esc(c.subject)}</div>` : ''}
          <div class="preview-box">${esc(c.body)}</div>
        </div>
        <div class="card">
          <h2>Параметры</h2>
          <div class="reach-row"><span class="muted">Каналы</span><span>${c.channels.map(chChip).join('')}</span></div>
          <div class="reach-row"><span class="muted">Получатели</span><span>${c.target_all ? 'Все контакты' : c.groups.map((g) => esc(g.name)).join(', ')}</span></div>
          <div class="reach-row"><span class="muted">Создана</span><span>${fmtDate(c.created_at)}</span></div>
          <div class="reach-row"><span class="muted">Время отправки</span><span>${fmtDate(c.scheduled_at)}</span></div>
        </div>
      </div>

      ${c.status !== 'scheduled' ? `<div class="card mt">
        <div class="page-head" style="margin-bottom:10px"><h2 style="margin:0">Получатели</h2>
          <div class="actions">
            <select id="fStatus"><option value="">Все статусы</option>${['sent', 'failed', 'skipped', 'pending'].map((s) => `<option value="${s}" ${delFilter.status === s ? 'selected' : ''}>${STATUS_LABEL[s]}</option>`).join('')}</select>
            <select id="fChannel"><option value="">Все каналы</option>${c.channels.map((ch) => `<option value="${ch}" ${delFilter.channel === ch ? 'selected' : ''}>${chLabel(ch)}</option>`).join('')}</select>
          </div>
        </div>
        <div id="deliveries"><div class="muted">Загрузка…</div></div>
      </div>` : ''}
    `;

    bindSchedActions(draw);
    const retry = $('#retryBtn');
    if (retry) retry.onclick = async () => {
      try {
        const r = await api(`/campaigns/${id}/retry`, { method: 'POST' });
        toast(`Повторная отправка: ${r.retried} сообщений`, 'success');
        await draw();
      } catch (e) { toast(e.message, 'error'); }
    };
    $('#dupBtn').onclick = async () => {
      const d = await api(`/campaigns/${id}/duplicate`, { method: 'POST' });
      sessionStorage.setItem('campaignDraft', JSON.stringify(d));
      location.hash = '#/campaigns/new?draft=1';
    };
    const del = $('#delBtn');
    if (del) del.onclick = async () => {
      if (!(await confirmDialog('Удалить рассылку вместе со статистикой?', 'Удалить', true))) return;
      try {
        await api(`/campaigns/${id}`, { method: 'DELETE' });
        toast('Рассылка удалена');
        await refreshMeta();
        location.hash = '#/campaigns';
      } catch (e) { toast(e.message, 'error'); }
    };
    const fs = $('#fStatus');
    const fc = $('#fChannel');
    if (fs) fs.onchange = () => { delFilter.status = fs.value; drawDeliveries(); };
    if (fc) fc.onchange = () => { delFilter.channel = fc.value; drawDeliveries(); };
    if (c.status !== 'scheduled') await drawDeliveries();

    const busy = c.status === 'sending' || (c.status === 'scheduled' && new Date(c.scheduled_at) <= new Date());
    const wanted = busy ? 2500 : c.status === 'scheduled' ? 15000 : 0;
    if (wanted !== currentInterval) {
      if (currentInterval && !wanted) refreshMeta();
      currentInterval = wanted;
      if (wanted) autoRefresh(draw, wanted);
      else { clearInterval(refreshTimer); refreshTimer = null; }
    }
  };
  let currentInterval = 0;
  await draw();
}

// ---------- Форма рассылки ----------
async function viewCampaignForm(id, query = new URLSearchParams()) {
  const [groups, templates, contacts] = await Promise.all([api('/groups'), api('/templates'), api('/contacts')]);
  let c = {
    name: '', subject: '', body: '', channels: META.channels.filter((x) => x.configured).map((x) => x.id),
    target_all: true, group_ids: [], template_id: null, scheduled_at: null,
  };
  if (!c.channels.length) c.channels = ['email'];
  let mode = query.get('schedule') ? 'later' : 'now';
  if (id) {
    c = await api(`/campaigns/${id}`);
    if (c.status !== 'scheduled') {
      app.innerHTML = `<div class="error-box">Редактировать можно только запланированные рассылки.</div>`;
      return;
    }
    mode = 'later';
  } else if (query.get('draft')) {
    Object.assign(c, JSON.parse(sessionStorage.getItem('campaignDraft') || '{}'));
    sessionStorage.removeItem('campaignDraft');
  }
  if (query.get('template')) {
    const t = templates.find((x) => x.id === Number(query.get('template')));
    if (t) Object.assign(c, { name: t.name, subject: t.subject || '', body: t.body, template_id: t.id });
  }
  const sample = contacts[0] || { name: 'Иван Петров', email: 'ivan@example.com' };

  app.innerHTML = `
    <div class="page-head">
      <div><div class="small"><a href="${id ? `#/campaigns/${id}` : '#/campaigns'}">← Назад</a></div>
      <h1>${id ? 'Редактирование рассылки' : 'Новая рассылка'}</h1></div>
    </div>
    <form id="cForm" class="form-layout">
      <div>
        <div class="card">
          <label class="field"><span>Название рассылки</span><input type="text" name="name" value="${esc(c.name)}" placeholder="Например: Акция выходного дня" required></label>
          ${templates.length ? `<label class="field"><span>Шаблон</span><select name="template_id"><option value="">— Без шаблона —</option>
            ${templates.map((t) => `<option value="${t.id}" ${c.template_id === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
            <div class="hint">При выборе шаблона тема и текст будут подставлены из него</div></label>` : ''}
          <div class="field-label">Каналы</div>
          <div class="options" style="margin-bottom:14px">
            ${META.channels.map((ch) => `<label class="option-card"><input type="checkbox" name="channels" value="${ch.id}" ${c.channels.includes(ch.id) ? 'checked' : ''}>
              <div><div class="t">${CH_ICON[ch.id]} ${esc(ch.label)}</div><div class="d">${ch.configured ? '✓ настроен' : META.dry_run ? 'не настроен (тест. режим)' : '⚠ не настроен'}</div></div></label>`).join('')}
          </div>
          <label class="field"><span>Тема <span class="muted" style="font-weight:400">(для email; в мессенджерах — первой строкой)</span></span>
            <input type="text" name="subject" value="${esc(c.subject || '')}" placeholder="Тема письма"></label>
          <label class="field"><span>Текст сообщения</span>
            <textarea name="body" rows="9" placeholder="Здравствуйте, {{first_name}}!&#10;&#10;..." required>${esc(c.body)}</textarea>
            <div class="var-chips">Переменные: ${META.variables.map((v) => `<button type="button" data-var="${v.key}" title="${esc(v.description)}">{{${v.key}}}</button>`).join('')}</div>
          </label>
        </div>

        <div class="card">
          <div class="field-label">Получатели</div>
          <div class="options" style="margin-bottom:10px">
            <label class="option-card"><input type="radio" name="target" value="all" ${c.target_all ? 'checked' : ''}><div><div class="t">Все контакты</div><div class="d">${contacts.length} контактов</div></div></label>
            <label class="option-card"><input type="radio" name="target" value="groups" ${!c.target_all ? 'checked' : ''}><div><div class="t">Выбранные группы</div><div class="d">${groups.length} групп</div></div></label>
          </div>
          <div id="groupList" ${c.target_all ? 'hidden' : ''}>
            ${groups.length ? groups.map((g) => `<label class="check"><input type="checkbox" name="group_ids" value="${g.id}" ${c.group_ids.includes(g.id) ? 'checked' : ''}> ${esc(g.name)} <span class="muted small">(${g.contacts_count})</span></label>`).join('')
              : '<div class="muted">Групп пока нет. <a href="#/groups">Создать группу</a></div>'}
          </div>
        </div>

        <div class="card">
          <div class="field-label">Когда отправить</div>
          <div class="options">
            <label class="option-card"><input type="radio" name="mode" value="now" ${mode === 'now' ? 'checked' : ''}><div><div class="t">🚀 Сейчас</div><div class="d">сразу после сохранения</div></div></label>
            <label class="option-card"><input type="radio" name="mode" value="later" ${mode === 'later' ? 'checked' : ''}><div><div class="t">⏰ Запланировать</div><div class="d">в указанное время</div></div></label>
          </div>
          <div id="whenBox" class="mt" ${mode === 'later' ? '' : 'hidden'}>
            <label class="field"><span>Дата и время отправки</span><input type="datetime-local" name="scheduled_at" value="${toLocalInput(c.scheduled_at)}"></label>
            <div class="options">
              ${[['+1h', 'Через час'], ['tomorrow10', 'Завтра в 10:00'], ['monday10', 'В понедельник 10:00']].map(([k, l]) => `<button type="button" class="btn sm" data-quick="${k}">${l}</button>`).join('')}
            </div>
            <div class="hint" id="whenHint"></div>
          </div>
        </div>
      </div>

      <div style="position:sticky;top:16px">
        <div class="card">
          <h2>Охват</h2>
          <div id="reach" class="muted">…</div>
        </div>
        <div class="card">
          <h2>Предпросмотр</h2>
          <div class="small muted" style="margin-bottom:6px">Для контакта: ${esc(sample.name || '—')}</div>
          <div class="preview-box" id="preview"></div>
        </div>
        <div class="card">
          <div id="formError"></div>
          <button class="btn primary" style="width:100%;justify-content:center" id="submitBtn" type="submit"></button>
          ${!id ? '<button class="btn" style="width:100%;justify-content:center;margin-top:8px" type="button" id="saveTplBtn">📝 Сохранить как шаблон</button>' : ''}
        </div>
      </div>
    </form>`;

  const form = $('#cForm');
  const getData = () => {
    const fd = new FormData(form);
    const m = fd.get('mode');
    return {
      name: fd.get('name'),
      subject: fd.get('subject'),
      body: fd.get('body'),
      template_id: fd.get('template_id') || null,
      channels: fd.getAll('channels'),
      target_all: fd.get('target') === 'all',
      group_ids: fd.getAll('group_ids').map(Number),
      mode: m,
      scheduled_at: m === 'later' && fd.get('scheduled_at') ? new Date(fd.get('scheduled_at')).toISOString() : null,
    };
  };

  let reachTimer;
  const update = () => {
    const d = getData();
    $('#groupList').hidden = d.target_all;
    $('#whenBox').hidden = d.mode !== 'later';
    const subj = renderTemplate(d.subject, sample);
    $('#preview').textContent = (subj ? `${subj}\n\n` : '') + (renderTemplate(d.body, sample) || '…');
    $('#submitBtn').textContent = id ? '💾 Сохранить изменения' : d.mode === 'later' ? '⏰ Запланировать' : '🚀 Отправить сейчас';
    if (d.mode === 'later' && d.scheduled_at) {
      const past = new Date(d.scheduled_at) <= new Date();
      $('#whenHint').innerHTML = past ? '<span class="err-text">Время в прошлом — рассылка уйдёт сразу</span>' : `Отправка ${relTime(d.scheduled_at)}`;
    }
    clearTimeout(reachTimer);
    reachTimer = setTimeout(async () => {
      const est = await api('/estimate', { method: 'POST', body: d });
      const total = Object.values(est.byChannel).reduce((a, b) => a + b.reachable, 0);
      $('#reach').innerHTML = d.channels.length ? `
        <div class="reach-row"><span>Контактов</span><b>${est.contacts}</b></div>
        ${d.channels.map((ch) => `<div class="reach-row"><span>${chChip(ch)}</span><span><b>${est.byChannel[ch].reachable}</b>${est.byChannel[ch].missing ? ` <span class="small muted">(${est.byChannel[ch].missing} без адреса)</span>` : ''}</span></div>`).join('')}
        <div class="reach-row"><span>Всего сообщений</span><b>${total}</b></div>
        ${d.channels.filter((ch) => !META.channels.find((x) => x.id === ch).configured).length && !META.dry_run ? '<div class="warn">⚠️ Некоторые каналы не настроены</div>' : ''}`
        : '<div class="warn">Выберите хотя бы один канал</div>';
    }, 200);
  };
  form.addEventListener('input', update);
  form.addEventListener('change', update);

  const tplSel = form.elements.template_id;
  if (tplSel) tplSel.addEventListener('change', () => {
    const t = templates.find((x) => x.id === Number(tplSel.value));
    if (!t) return;
    form.elements.subject.value = t.subject || '';
    form.elements.body.value = t.body;
    if (!form.elements.name.value) form.elements.name.value = t.name;
    update();
  });

  $$('[data-var]').forEach((b) => (b.onclick = () => {
    const ta = form.elements.body;
    const ins = `{{${b.dataset.var}}}`;
    const s = ta.selectionStart ?? ta.value.length;
    ta.value = ta.value.slice(0, s) + ins + ta.value.slice(ta.selectionEnd ?? s);
    ta.focus();
    ta.selectionStart = ta.selectionEnd = s + ins.length;
    update();
  }));

  $$('[data-quick]').forEach((b) => (b.onclick = () => {
    const d = new Date();
    if (b.dataset.quick === '+1h') d.setTime(Date.now() + 3600000);
    else {
      if (b.dataset.quick === 'tomorrow10') d.setDate(d.getDate() + 1);
      else d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7));
      d.setHours(10, 0, 0, 0);
    }
    form.elements.scheduled_at.value = toLocalInput(d.toISOString());
    update();
  }));

  const saveTpl = $('#saveTplBtn');
  if (saveTpl) saveTpl.onclick = async () => {
    const d = getData();
    try {
      await api('/templates', { method: 'POST', body: { name: d.name || 'Без названия', subject: d.subject, body: d.body } });
      toast('Шаблон сохранён', 'success');
    } catch (e) { toast(e.message, 'error'); }
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    const d = getData();
    $('#formError').innerHTML = '';
    if (d.mode === 'now' && !id) {
      const est = await api('/estimate', { method: 'POST', body: d });
      const total = Object.values(est.byChannel).reduce((a, b) => a + b.reachable, 0);
      if (!(await confirmDialog(`Отправить <b>${total}</b> сообщений прямо сейчас?${META.dry_run ? '<br><span class="muted">Тестовый режим: реальной отправки не будет.</span>' : ''}`, 'Отправить'))) return;
    }
    const btn = $('#submitBtn');
    btn.disabled = true;
    try {
      const body = { ...d, scheduled_at: d.mode === 'later' ? d.scheduled_at : null };
      const saved = await api(id ? `/campaigns/${id}` : '/campaigns', { method: id ? 'PUT' : 'POST', body });
      toast(id ? 'Изменения сохранены' : d.mode === 'later' ? 'Рассылка запланирована' : 'Рассылка запущена', 'success');
      await refreshMeta();
      location.hash = d.mode === 'later' && !id ? '#/scheduled' : `#/campaigns/${saved.id}`;
    } catch (err) {
      $('#formError').innerHTML = `<div class="error-box" style="margin-bottom:10px">${esc(err.message)}</div>`;
      btn.disabled = false;
    }
  };
  update();
}

// ---------- Контакты ----------
async function viewContacts(m, query) {
  const groups = await api('/groups');
  const state = { q: query.get('q') || '', group_id: query.get('group') || '' };

  app.innerHTML = `
    <div class="page-head">
      <div><h1>Контакты</h1><div class="sub" id="cCount"></div></div>
      <div class="actions">
        <button class="btn" id="tgImportBtn">✈️ Из Telegram-бота</button>
        <button class="btn" id="importBtn">⬆️ Импорт списком</button>
        <button class="btn primary" id="addBtn">＋ Добавить контакт</button>
      </div>
    </div>
    <div class="toolbar">
      <input type="search" id="q" placeholder="Поиск по имени, email, ID…" value="${esc(state.q)}">
      <select id="g"><option value="">Все группы</option>${groups.map((g) => `<option value="${g.id}" ${String(g.id) === state.group_id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select>
    </div>
    <div class="card" id="cTable"></div>`;

  const draw = async () => {
    const qs = new URLSearchParams(Object.entries(state).filter(([, v]) => v)).toString();
    const list = await api(`/contacts?${qs}`);
    $('#cCount').textContent = `${list.length} контактов`;
    const gName = (gid) => (groups.find((g) => g.id === gid) || {}).name;
    $('#cTable').innerHTML = list.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Имя</th><th>✉️ Email</th><th>✈️ Telegram</th><th>💬 VK</th><th>Группы</th><th></th></tr></thead>
      <tbody>${list.map((c) => `<tr>
        <td><b>${esc(c.name || '—')}</b>${c.note ? `<div class="small muted">${esc(c.note)}</div>` : ''}</td>
        <td class="small">${esc(c.email || '—')}</td>
        <td class="small">${esc(c.telegram_chat_id || '—')}</td>
        <td class="small">${esc(c.vk_user_id || '—')}</td>
        <td>${c.group_ids.map((g) => `<span class="chip">${esc(gName(g))}</span>`).join('')}</td>
        <td class="right nowrap"><button class="btn sm" data-edit="${c.id}">✏️</button> <button class="btn sm danger" data-del="${c.id}">🗑</button></td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyState('👥', state.q || state.group_id ? 'Ничего не найдено' : 'Контактов пока нет', '<button class="btn primary" onclick="document.getElementById(\'addBtn\').click()">Добавить первый контакт</button>');
    $$('[data-edit]').forEach((b) => (b.onclick = () => contactModal(list.find((c) => c.id === Number(b.dataset.edit)), groups, draw)));
    $$('[data-del]').forEach((b) => (b.onclick = async () => {
      if (!(await confirmDialog('Удалить контакт?', 'Удалить', true))) return;
      await api(`/contacts/${b.dataset.del}`, { method: 'DELETE' });
      toast('Контакт удалён');
      draw();
    }));
  };

  let t;
  $('#q').oninput = (e) => { clearTimeout(t); t = setTimeout(() => { state.q = e.target.value; draw(); }, 250); };
  $('#g').onchange = (e) => { state.group_id = e.target.value; draw(); };
  $('#addBtn').onclick = () => contactModal(null, groups, draw);
  $('#importBtn').onclick = () => importModal(groups, draw);
  $('#tgImportBtn').onclick = () => telegramImportModal(groups, draw);
  await draw();
}

function contactModal(c, groups, after) {
  c = c || { name: '', email: '', telegram_chat_id: '', vk_user_id: '', note: '', group_ids: [] };
  const m = openModal(`
    <div class="modal-head"><h2>${c.id ? 'Редактировать контакт' : 'Новый контакт'}</h2><button class="x" data-close>×</button></div>
    <form id="ctForm">
      <label class="field"><span>Имя</span><input type="text" name="name" value="${esc(c.name)}" placeholder="Иван Петров"></label>
      <label class="field"><span>✉️ Email</span><input type="email" name="email" value="${esc(c.email || '')}" placeholder="ivan@example.com"></label>
      <div class="grid grid-2">
        <label class="field"><span>✈️ Telegram chat_id</span><input type="text" name="telegram_chat_id" value="${esc(c.telegram_chat_id || '')}" placeholder="123456789">
          <div class="hint">Пользователь должен сначала написать боту</div></label>
        <label class="field"><span>💬 VK ID пользователя</span><input type="text" name="vk_user_id" value="${esc(c.vk_user_id || '')}" placeholder="1234567">
          <div class="hint">Пользователь должен разрешить сообщения сообществу</div></label>
      </div>
      <label class="field"><span>Заметка</span><input type="text" name="note" value="${esc(c.note || '')}"></label>
      ${groups.length ? `<div class="field-label">Группы</div><div class="options">${groups.map((g) => `<label class="check" style="margin-right:12px"><input type="checkbox" name="group_ids" value="${g.id}" ${c.group_ids.includes(g.id) ? 'checked' : ''}> ${esc(g.name)}</label>`).join('')}</div>` : ''}
      <div id="ctErr" class="mt"></div>
      <div class="modal-foot"><button type="button" class="btn" data-close>Отмена</button><button class="btn primary">Сохранить</button></div>
    </form>`);
  $$('[data-close]', m).forEach((b) => b.addEventListener('click', closeModal));
  $('#ctForm', m).onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(['name', 'email', 'telegram_chat_id', 'vk_user_id', 'note'].map((k) => [k, fd.get(k)]));
    body.group_ids = fd.getAll('group_ids').map(Number);
    try {
      await api(c.id ? `/contacts/${c.id}` : '/contacts', { method: c.id ? 'PUT' : 'POST', body });
      closeModal();
      toast('Контакт сохранён', 'success');
      after();
    } catch (err) {
      $('#ctErr', m).innerHTML = `<div class="error-box">${esc(err.message)}</div>`;
    }
  };
}

function importModal(groups, after) {
  const m = openModal(`
    <div class="modal-head"><h2>Импорт контактов</h2><button class="x" data-close>×</button></div>
    <p class="muted">Каждая строка — один контакт: <code>Имя; email; telegram_chat_id; vk_id</code>.<br>Разделитель — точка с запятой, запятая или табуляция (можно вставить из Excel). Пустые поля допустимы.</p>
    <label class="field"><textarea id="impText" rows="10" placeholder="Иван Петров; ivan@example.com; 123456789; 1234567&#10;Мария; maria@example.com;;&#10;Олег;; 987654321;"></textarea></label>
    ${groups.length ? `<label class="field"><span>Добавить в группу</span><select id="impGroup"><option value="">— не добавлять —</option>${groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}</select></label>` : ''}
    <div id="impRes"></div>
    <div class="modal-foot"><button class="btn" data-close>Закрыть</button><button class="btn primary" id="impBtn">Импортировать</button></div>`, { wide: true });
  $('#impBtn', m).onclick = async () => {
    try {
      const r = await api('/contacts/import', { method: 'POST', body: { text: $('#impText', m).value, group_id: $('#impGroup', m)?.value || null } });
      $('#impRes', m).innerHTML = `<div class="${r.errors.length ? 'warn' : ''}">Добавлено: <b>${r.added}</b>${r.errors.length ? `<br>Ошибки:<br>${r.errors.map(esc).join('<br>')}` : ''}</div>`;
      if (r.added) { toast(`Импортировано контактов: ${r.added}`, 'success'); after(); }
    } catch (e) { toast(e.message, 'error'); }
  };
}

async function telegramImportModal(groups, after) {
  const m = openModal(`<div class="modal-head"><h2>Контакты из Telegram-бота</h2><button class="x" data-close>×</button></div><div id="tgBody" class="muted">Загрузка…</div>`, { wide: true });
  try {
    const chats = await api('/telegram/chats');
    $('#tgBody', m).innerHTML = chats.length ? `
      <p class="muted">Пользователи и чаты, которые недавно писали боту (Telegram хранит обновления ~24 часа).</p>
      <table><thead><tr><th></th><th>Имя</th><th>chat_id</th><th>Тип</th></tr></thead><tbody>
      ${chats.map((c) => `<tr><td><input type="checkbox" value="${esc(c.chat_id)}" ${c.exists ? 'disabled' : 'checked'}></td><td>${esc(c.name)} ${c.username ? `<span class="muted">@${esc(c.username)}</span>` : ''}${c.exists ? ' <span class="chip">уже в контактах</span>' : ''}</td><td>${esc(c.chat_id)}</td><td>${esc(c.type)}</td></tr>`).join('')}
      </tbody></table>
      ${groups.length ? `<label class="field mt"><span>Добавить в группу</span><select id="tgGroup"><option value="">— не добавлять —</option>${groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}</select></label>` : ''}
      <div class="modal-foot"><button class="btn" data-close>Отмена</button><button class="btn primary" id="tgAdd">Добавить выбранных</button></div>`
      : `<div class="empty"><div class="big">🤖</div>Боту пока никто не писал.<ol class="steps" style="text-align:left;display:inline-block"><li>Попросите подписчиков открыть вашего бота и нажать «Start»</li><li>Вернитесь сюда в течение суток и обновите список</li></ol></div>`;
    $$('[data-close]', m).forEach((b) => b.addEventListener('click', closeModal));
    const add = $('#tgAdd', m);
    if (add) add.onclick = async () => {
      const selected = $$('tbody input:checked', m).map((i) => chats.find((c) => c.chat_id === i.value));
      const gid = $('#tgGroup', m)?.value;
      let ok = 0;
      for (const c of selected) {
        try {
          await api('/contacts', { method: 'POST', body: { name: c.name, telegram_chat_id: c.chat_id, group_ids: gid ? [Number(gid)] : [] } });
          ok++;
        } catch (e) { toast(`${c.name}: ${e.message}`, 'error'); }
      }
      closeModal();
      toast(`Добавлено контактов: ${ok}`, 'success');
      after();
    };
  } catch (e) {
    $('#tgBody', m).innerHTML = `<div class="error-box">${esc(e.message)}</div><div class="mt"><a class="btn" href="#/settings">Открыть настройки</a></div>`;
  }
}

// ---------- Группы ----------
async function viewGroups() {
  const groups = await api('/groups');
  app.innerHTML = `
    <div class="page-head">
      <div><h1>Группы</h1><div class="sub">Сегменты получателей для рассылок</div></div>
      <div class="actions"><button class="btn primary" id="addG">＋ Новая группа</button></div>
    </div>
    <div class="card">${groups.length ? `<table>
      <thead><tr><th>Название</th><th>Описание</th><th class="right">Контактов</th><th></th></tr></thead>
      <tbody>${groups.map((g) => `<tr>
        <td><b>${esc(g.name)}</b></td><td class="muted">${esc(g.description || '')}</td>
        <td class="right"><a href="#/contacts?group=${g.id}">${g.contacts_count}</a></td>
        <td class="right nowrap"><a class="btn sm" href="#/campaigns/new" data-mail="${g.id}">✉️ Рассылка</a> <button class="btn sm" data-edit="${g.id}">✏️</button> <button class="btn sm danger" data-del="${g.id}">🗑</button></td>
      </tr>`).join('')}</tbody></table>` : emptyState('🗂️', 'Групп пока нет — создайте, чтобы делать рассылки по сегментам')}</div>`;

  const modal = (g = { name: '', description: '' }) => {
    const m = openModal(`<div class="modal-head"><h2>${g.id ? 'Редактировать группу' : 'Новая группа'}</h2><button class="x" data-close>×</button></div>
      <form id="gForm">
        <label class="field"><span>Название</span><input type="text" name="name" value="${esc(g.name)}" required></label>
        <label class="field"><span>Описание</span><input type="text" name="description" value="${esc(g.description || '')}"></label>
        <div class="modal-foot"><button type="button" class="btn" data-close>Отмена</button><button class="btn primary">Сохранить</button></div>
      </form>`);
    $$('[data-close]', m).forEach((b) => b.addEventListener('click', closeModal));
    $('#gForm', m).onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api(g.id ? `/groups/${g.id}` : '/groups', { method: g.id ? 'PUT' : 'POST', body: { name: fd.get('name'), description: fd.get('description') } });
        closeModal();
        toast('Группа сохранена', 'success');
        viewGroups();
      } catch (err) { toast(err.message, 'error'); }
    };
  };
  $('#addG').onclick = () => modal();
  $$('[data-edit]').forEach((b) => (b.onclick = () => modal(groups.find((g) => g.id === Number(b.dataset.edit)))));
  $$('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!(await confirmDialog('Удалить группу? Контакты останутся.', 'Удалить', true))) return;
    await api(`/groups/${b.dataset.del}`, { method: 'DELETE' });
    viewGroups();
  }));
  $$('[data-mail]').forEach((b) => (b.onclick = (e) => {
    e.preventDefault();
    sessionStorage.setItem('campaignDraft', JSON.stringify({ target_all: false, group_ids: [Number(b.dataset.mail)] }));
    location.hash = '#/campaigns/new?draft=1';
  }));
}

// ---------- Шаблоны ----------
async function viewTemplates() {
  const list = await api('/templates');
  app.innerHTML = `
    <div class="page-head">
      <div><h1>Шаблоны</h1><div class="sub">Заготовки сообщений с переменными</div></div>
      <div class="actions"><button class="btn primary" id="addT">＋ Новый шаблон</button></div>
    </div>
    ${list.length ? `<div class="grid grid-3">${list.map((t) => `<div class="card" style="margin:0">
      <h3>${esc(t.name)}</h3>
      ${t.subject ? `<div class="small"><b>Тема:</b> ${esc(t.subject)}</div>` : ''}
      <div class="msg-preview" style="max-height:90px">${esc(t.body)}</div>
      <div class="actions mt">
        <a class="btn sm primary" href="#/campaigns/new?template=${t.id}">✉️ Использовать</a>
        <button class="btn sm" data-edit="${t.id}">✏️</button>
        <button class="btn sm danger" data-del="${t.id}">🗑</button>
      </div></div>`).join('')}</div>`
      : `<div class="card">${emptyState('📝', 'Шаблонов пока нет')}</div>`}`;

  const modal = (t = { name: '', subject: '', body: '' }) => {
    const m = openModal(`<div class="modal-head"><h2>${t.id ? 'Редактировать шаблон' : 'Новый шаблон'}</h2><button class="x" data-close>×</button></div>
      <form id="tForm">
        <label class="field"><span>Название</span><input type="text" name="name" value="${esc(t.name)}" required></label>
        <label class="field"><span>Тема</span><input type="text" name="subject" value="${esc(t.subject || '')}"></label>
        <label class="field"><span>Текст</span><textarea name="body" rows="10" required>${esc(t.body)}</textarea>
          <div class="hint">Переменные: ${META.variables.map((v) => `<code title="${esc(v.description)}">{{${v.key}}}</code>`).join(' ')}</div></label>
        <div class="modal-foot"><button type="button" class="btn" data-close>Отмена</button><button class="btn primary">Сохранить</button></div>
      </form>`, { wide: true });
    $$('[data-close]', m).forEach((b) => b.addEventListener('click', closeModal));
    $('#tForm', m).onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api(t.id ? `/templates/${t.id}` : '/templates', { method: t.id ? 'PUT' : 'POST', body: Object.fromEntries(fd) });
        closeModal();
        toast('Шаблон сохранён', 'success');
        viewTemplates();
      } catch (err) { toast(err.message, 'error'); }
    };
  };
  $('#addT').onclick = () => modal();
  $$('[data-edit]').forEach((b) => (b.onclick = () => modal(list.find((t) => t.id === Number(b.dataset.edit)))));
  $$('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!(await confirmDialog('Удалить шаблон?', 'Удалить', true))) return;
    await api(`/templates/${b.dataset.del}`, { method: 'DELETE' });
    viewTemplates();
  }));
}

// ---------- Настройки ----------
async function viewSettings() {
  const s = await api('/settings');
  const conf = Object.fromEntries(META.channels.map((c) => [c.id, c.configured]));
  let prov = s.email_provider || 'smtp';
  if (META.demo && prov === 'smtp') prov = 'gas';
  const secret = (k, label, ph) => `<label class="field"><span>${label}</span><input type="password" name="${k}" placeholder="${s[k + '_set'] ? '•••••••• (сохранено, оставьте пустым чтобы не менять)' : esc(ph)}" autocomplete="new-password"></label>`;
  const testRow = (ch, ph) => `<div class="inline mt"><label class="field" style="margin:0"><span>Тестовое сообщение</span><input type="text" id="test_${ch}" placeholder="${ph}"></label><button type="button" class="btn" data-test="${ch}">Отправить тест</button></div>`;

  app.innerHTML = `
    <div class="page-head"><div><h1>Настройки</h1><div class="sub">Подключение каналов доставки</div></div></div>
    ${META.demo ? `<div class="warn" style="margin:0 0 16px">🌐 Это браузерная демо-версия. По-настоящему отправлять можно в <b>Email</b> (через Google Apps Script или EmailJS) и в <b>Telegram</b>. Ключи хранятся только у вас в браузере.
      ВКонтакте работает только в тестовом режиме, для реальной отправки через него нужна <a href="https://github.com/AlexandrMikhailov1990/assis/blob/main/docs/DEPLOY.md" target="_blank">серверная версия</a>.</div>` : ''}
    <form id="sForm">
      <div class="card">
        <label class="check"><input type="checkbox" name="dry_run" ${s.dry_run === '1' ? 'checked' : ''}> <b>Тестовый режим</b></label>
        <div class="hint">Рассылки выполняются «понарошку»: сообщения не уходят получателям, но статистика записывается. Удобно, чтобы проверить сценарий.</div>
      </div>

      <div class="card settings-section">
        <h2><span class="status-dot ${conf.email ? 'on' : ''}"></span>✉️ Email</h2>
        <div class="field-label">Способ отправки</div>
        <div class="options" style="margin-bottom:14px">
          <label class="option-card"><input type="radio" name="email_provider" value="gas" ${prov === 'gas' ? 'checked' : ''}>
            <div><div class="t">Google Apps Script</div><div class="d">Бесплатно, с вашего Gmail<br>~100 писем в сутки</div></div></label>
          <label class="option-card"><input type="radio" name="email_provider" value="emailjs" ${prov === 'emailjs' ? 'checked' : ''}>
            <div><div class="t">EmailJS</div><div class="d">Яндекс, Mail.ru, Gmail, SMTP<br>200 писем в месяц бесплатно</div></div></label>
          <label class="option-card" ${META.demo ? 'style="opacity:.55" title="Браузер не умеет SMTP — нужна серверная версия"' : ''}><input type="radio" name="email_provider" value="smtp" ${prov === 'smtp' ? 'checked' : ''} ${META.demo ? 'disabled' : ''}>
            <div><div class="t">SMTP</div><div class="d">Любая почта или сервис рассылок<br>${META.demo ? 'только в серверной версии' : 'без ограничений приложения'}</div></div></label>
        </div>

        <div data-prov="gas" ${prov === 'gas' ? '' : 'hidden'}>
          <div class="grid grid-2">
            <label class="field"><span>Адрес веб-приложения</span><input type="text" name="gas_url" value="${esc(s.gas_url)}" placeholder="https://script.google.com/macros/s/…/exec"></label>
            ${secret('gas_secret', 'Секрет (как в скрипте)', 'замените-на-свой-секрет')}
          </div>
          <details class="howto">
            <summary>📖 Как подключить (5 минут)</summary>
            <ol class="steps">
              <li>Откройте <a href="https://script.google.com/home/projects/create" target="_blank">script.google.com</a> под Gmail-аккаунтом, с которого будут уходить письма. Откроется новый проект.</li>
              <li>Удалите всё в редакторе и вставьте скрипт ниже (кнопка «Скопировать»). В строке <code>const SECRET</code> замените текст в кавычках на свой секрет и сохраните (💾 или Ctrl+S).</li>
              <li>Нажмите <b>Начать развертывание</b> (Deploy) → <b>Новое развертывание</b> → ⚙️ тип <b>Веб-приложение</b>.</li>
              <li>Запуск от имени: <b>Я</b>. У кого есть доступ: <b>Все</b> (Anyone). Нажмите <b>Начать развертывание</b>.</li>
              <li>Google попросит доступ. Нажмите «Предоставить доступ» и выберите аккаунт. Если появится «Приложение не проверено», нажмите «Дополнительные настройки» → «Перейти на страницу…» → «Разрешить».</li>
              <li>Скопируйте <b>URL веб-приложения</b> (заканчивается на <code>/exec</code>) в поле выше, а секрет — в поле «Секрет». Сохраните и отправьте тест.</li>
            </ol>
            <div class="code-box"><button type="button" class="btn sm" id="copyGas">📋 Скопировать скрипт</button><pre id="gasScript">${esc(META.gas_script || '')}</pre></div>
            <div class="hint">Лимит Google: около 100 получателей в сутки для обычного Gmail и 1500 для Google Workspace. Если поменяли скрипт, сделайте «Управление развертываниями» → ✏️ → Версия: «Новая».</div>
          </details>
        </div>

        <div data-prov="emailjs" ${prov === 'emailjs' ? '' : 'hidden'}>
          <div class="grid grid-3">
            <label class="field"><span>Service ID</span><input type="text" name="emailjs_service_id" value="${esc(s.emailjs_service_id)}" placeholder="service_xxxxxxx"></label>
            <label class="field"><span>Template ID</span><input type="text" name="emailjs_template_id" value="${esc(s.emailjs_template_id)}" placeholder="template_xxxxxxx"></label>
            <label class="field"><span>Public Key</span><input type="text" name="emailjs_public_key" value="${esc(s.emailjs_public_key)}" placeholder="AbCdEf123…"></label>
          </div>
          ${secret('emailjs_private_key', 'Private Key (необязательно, нужен для серверной версии)', 'необязательно')}
          <details class="howto">
            <summary>📖 Как подключить (5 минут)</summary>
            <ol class="steps">
              <li>Зарегистрируйтесь на <a href="https://dashboard.emailjs.com/sign-up" target="_blank">emailjs.com</a> (бесплатно).</li>
              <li><b>Email Services</b> → <b>Add New Service</b> → выберите свою почту (Yandex, Mail.ru, Gmail, Outlook…) или «SMTP server» и подключите её. Скопируйте <b>Service ID</b>.
                Для <b>Яндекса</b> нужен пароль приложения: <a href="https://github.com/AlexandrMikhailov1990/assis/blob/main/docs/YANDEX.md" target="_blank">инструкция для Яндекса</a>.</li>
              <li><b>Email Templates</b> → <b>Create New Template</b>. На вкладке <b>Content</b>:
                <ul>
                  <li>Subject: <code>{{subject}}</code></li>
                  <li>Content: <code>{{{message_html}}}</code> (три фигурные скобки) или просто <code>{{message}}</code></li>
                </ul>
                Справа: <b>To Email</b> — <code>{{to_email}}</code>, <b>From Name</b> — <code>{{from_name}}</code>. Сохраните и скопируйте <b>Template ID</b>.</li>
              <li><b>Account</b> → <b>General</b>: скопируйте <b>Public Key</b>.</li>
              <li>Для серверной версии: <b>Account → Security</b> включите «Allow EmailJS API for non-browser applications» и укажите <b>Private Key</b>.</li>
            </ol>
            <div class="hint">Бесплатный тариф — 200 писем в месяц, не больше 1 письма в секунду (рассылка идёт с паузами автоматически).</div>
          </details>
        </div>

        <div data-prov="smtp" ${prov === 'smtp' ? '' : 'hidden'}>
          <div class="options" style="margin-bottom:10px">
            <span class="muted small" style="align-self:center">Заполнить для:</span>
            <button type="button" class="btn sm" data-smtp-preset="yandex">Яндекс</button>
            <button type="button" class="btn sm" data-smtp-preset="mailru">Mail.ru</button>
            <button type="button" class="btn sm" data-smtp-preset="gmail">Gmail</button>
          </div>
          <div class="grid grid-3">
            <label class="field"><span>SMTP-сервер</span><input type="text" name="smtp_host" value="${esc(s.smtp_host)}" placeholder="smtp.yandex.ru"></label>
            <label class="field"><span>Порт</span><input type="number" name="smtp_port" value="${esc(s.smtp_port)}" placeholder="587"></label>
            <label class="field"><span>Шифрование</span><select name="smtp_secure"><option value="0" ${s.smtp_secure !== '1' ? 'selected' : ''}>STARTTLS (порт 587)</option><option value="1" ${s.smtp_secure === '1' ? 'selected' : ''}>SSL/TLS (порт 465)</option></select></label>
          </div>
          <div class="grid grid-3">
            <label class="field"><span>Логин</span><input type="text" name="smtp_user" value="${esc(s.smtp_user)}" placeholder="user@yandex.ru" autocomplete="off"></label>
            ${secret('smtp_pass', 'Пароль (пароль приложения)', 'пароль')}
            <label class="field"><span>Отправитель (From)</span><input type="text" name="smtp_from" value="${esc(s.smtp_from)}" placeholder="Компания &lt;user@yandex.ru&gt;"></label>
          </div>
          <div class="hint">Для Яндекс/Mail.ru/Gmail создайте «пароль приложения» в настройках безопасности почты. <a href="https://github.com/AlexandrMikhailov1990/assis/blob/main/docs/YANDEX.md" target="_blank">Инструкция для Яндекса</a></div>
        </div>

        <div data-prov="gas emailjs" ${prov !== 'smtp' ? '' : 'hidden'}>
          <label class="field mt"><span>Имя отправителя</span><input type="text" name="email_from_name" value="${esc(s.email_from_name)}" placeholder="Магазин Ромашка"></label>
        </div>
        ${testRow('email', 'you@example.com')}
      </div>

      <div class="card settings-section">
        <h2><span class="status-dot ${conf.telegram ? 'on' : ''}"></span>✈️ Telegram</h2>
        ${secret('telegram_token', 'Токен бота', '123456:ABC-DEF…')}
        <ol class="steps">
          <li>Создайте бота у <a href="https://t.me/BotFather" target="_blank">@BotFather</a> командой <code>/newbot</code> и вставьте токен.</li>
          <li>Получатели должны открыть бота и нажать «Start» — бот не может писать первым.</li>
          <li>Импортируйте их на странице «Контакты» → «Из Telegram-бота». Для канала укажите <code>@username</code> и добавьте бота админом.</li>
        </ol>
        ${testRow('telegram', 'chat_id, например 123456789')}
      </div>

      <div class="card settings-section">
        <h2><span class="status-dot ${conf.vk ? 'on' : ''}"></span>💬 ВКонтакте</h2>
        <div class="grid grid-2">
          ${secret('vk_token', 'Ключ доступа сообщества', 'vk1.a.…')}
          <label class="field"><span>Версия API</span><input type="text" name="vk_api_version" value="${esc(s.vk_api_version)}"></label>
        </div>
        <ol class="steps">
          <li>Управление сообществом → «Работа с API» → создайте ключ с правом «Сообщения сообщества».</li>
          <li>Включите «Сообщения сообщества» в настройках группы.</li>
          <li>Пользователь должен написать сообществу или разрешить сообщения — иначе VK вернёт ошибку 901.</li>
        </ol>
        ${testRow('vk', 'ID пользователя, например 1234567')}
      </div>

      <div class="card" style="position:sticky;bottom:12px;display:flex;justify-content:flex-end">
        <button class="btn primary">💾 Сохранить настройки</button>
      </div>
    </form>`;

  const form = $('#sForm');
  const showProv = () => {
    const p = form.elements.email_provider.value;
    $$('[data-prov]', form).forEach((el) => (el.hidden = !el.dataset.prov.split(' ').includes(p)));
  };
  $$('input[name=email_provider]', form).forEach((r) => r.addEventListener('change', showProv));
  const PRESETS = { yandex: 'smtp.yandex.ru', mailru: 'smtp.mail.ru', gmail: 'smtp.gmail.com' };
  $$('[data-smtp-preset]', form).forEach((b) => (b.onclick = () => {
    form.elements.smtp_host.value = PRESETS[b.dataset.smtpPreset];
    form.elements.smtp_port.value = '465';
    form.elements.smtp_secure.value = '1';
    const user = form.elements.smtp_user.value.trim();
    if (user && !form.elements.smtp_from.value.trim()) form.elements.smtp_from.value = user;
    toast('Сервер заполнен. Укажите логин (полный адрес почты) и пароль приложения');
  }));
  $('#copyGas').onclick = async () => {
    try {
      await navigator.clipboard.writeText(META.gas_script);
      toast('Скрипт скопирован', 'success');
    } catch (e) {
      const range = document.createRange();
      range.selectNodeContents($('#gasScript'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      toast('Нажмите Ctrl+C, чтобы скопировать');
    }
  };
  const collect = () => {
    const fd = new FormData(form);
    const body = Object.fromEntries(fd);
    body.dry_run = fd.get('dry_run') ? '1' : '0';
    return body;
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/settings', { method: 'PUT', body: collect() });
      await refreshMeta();
      toast('Настройки сохранены', 'success');
      viewSettings();
    } catch (err) { toast(err.message, 'error'); }
  };
  $$('[data-test]').forEach((b) => (b.onclick = async () => {
    const ch = b.dataset.test;
    b.disabled = true;
    try {
      await api('/settings', { method: 'PUT', body: collect() });
      const r = await api(`/settings/test/${ch}`, { method: 'POST', body: { address: $(`#test_${ch}`).value } });
      toast(`Тестовое сообщение отправлено ✓${r.info ? ' ' + r.info : ''}`, 'success');
      await refreshMeta();
    } catch (err) {
      toast(`Ошибка: ${err.message}`, 'error');
    } finally { b.disabled = false; }
  }));
}

// ---------- Старт ----------
$('#demoReset').onclick = async () => {
  if (!(await confirmDialog('Удалить все ваши данные в демо-версии и вернуть демо-данные?', 'Сбросить', true))) return;
  window.DEMO_RESET();
  toast('Демо-данные восстановлены', 'success');
  await refreshMeta();
  location.hash = '#/';
  router();
};
window.addEventListener('hashchange', router);
refreshMeta().then(router).catch((e) => { app.innerHTML = `<div class="error-box">Не удалось подключиться к серверу: ${esc(e.message)}</div>`; });
setInterval(() => refreshMeta().catch(() => {}), 30000);
