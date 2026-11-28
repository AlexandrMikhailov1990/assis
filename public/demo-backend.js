/*
 * Браузерная версия сервера (для GitHub Pages).
 * Реализует тот же REST API, что и src/server.js, но хранит данные в localStorage
 * и выполняет рассылки прямо во вкладке браузера.
 * Реальная отправка возможна в Telegram и Email (через Google Apps Script или EmailJS) —
 * эти сервисы разрешают запросы из браузера.
 */
(function () {
  'use strict';

  const KEY = 'assis-mailer-demo-v1';
  const nowIso = () => new Date().toISOString();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clone = (o) => JSON.parse(JSON.stringify(o));

  const CHANNELS = {
    email: { id: 'email', label: 'Email', contactField: 'email', validate: (a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a), configured: (s) => Boolean(EP.PROVIDERS[s.email_provider] && EP.PROVIDERS[s.email_provider].isConfigured(s)) },
    telegram: { id: 'telegram', label: 'Telegram', contactField: 'telegram_chat_id', validate: (a) => /^-?\d+$/.test(a) || /^@[A-Za-z0-9_]{4,}$/.test(a), configured: (s) => Boolean(s.telegram_token) },
    vk: { id: 'vk', label: 'ВКонтакте', contactField: 'vk_user_id', validate: (a) => /^-?\d+$/.test(a), configured: (s) => Boolean(s.vk_token) },
  };
  const EP = window.EmailProviders; // public/email-providers.js
  const CHANNEL_IDS = Object.keys(CHANNELS);
  const SECRET_KEYS = ['smtp_pass', 'telegram_token', 'vk_token', 'gas_secret', 'emailjs_private_key'];
  const DEFAULT_SETTINGS = {
    dry_run: '1', email_provider: 'gas', email_from_name: '', gas_url: '', gas_secret: '',
    emailjs_service_id: '', emailjs_template_id: '', emailjs_public_key: '', emailjs_private_key: '',
    smtp_host: '', smtp_port: '587', smtp_secure: '0', smtp_user: '', smtp_pass: '', smtp_from: '',
    telegram_token: '', vk_token: '', vk_api_version: '5.199',
  };
  const VARIABLES = [
    { key: 'name', description: 'Имя контакта целиком' },
    { key: 'first_name', description: 'Первое слово имени' },
    { key: 'email', description: 'Email контакта' },
    { key: 'date', description: 'Текущая дата' },
  ];

  // ---------- Хранилище ----------
  let S;
  function emptyState() {
    return { seq: {}, settings: { ...DEFAULT_SETTINGS }, contacts: [], groups: [], templates: [], campaigns: [], deliveries: [] };
  }
  function load() {
    try { S = JSON.parse(localStorage.getItem(KEY)); } catch (e) { S = null; }
    if (!S) { S = emptyState(); seed(); save(); }
    S.settings = { ...DEFAULT_SETTINGS, ...S.settings };
  }
  let saveTimer;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => localStorage.setItem(KEY, JSON.stringify(S)), 50);
  }
  function saveNow() { clearTimeout(saveTimer); localStorage.setItem(KEY, JSON.stringify(S)); }
  const nextId = (t) => (S.seq[t] = (S.seq[t] || 0) + 1);

  function seed() {
    const g1 = addGroup('Постоянные клиенты', 'Покупали 3+ раза').id;
    const g2 = addGroup('Подписчики Telegram', null).id;
    [
      ['Иван Петров', 'ivan@example.com', '123456789', '1234567', g1],
      ['Мария Сидорова', 'maria@example.com', null, '2345678', g1],
      ['Алексей Смирнов', 'alex@example.com', '223344556', null, g1],
      ['Ольга Кузнецова', 'olga@example.com', null, null, g1],
      ['Дмитрий Орлов', null, '334455667', null, g2],
      ['Николай Васильев', null, '556677889', '3456789', g2],
    ].forEach(([name, email, tg, vk, g]) => S.contacts.push({ id: nextId('contacts'), name, email, telegram_chat_id: tg, vk_user_id: vk, note: null, group_ids: [g], created_at: nowIso() }));
    const t1 = addTemplate('Акция выходного дня', '{{first_name}}, скидка 20% только в выходные', 'Здравствуйте, {{name}}!\n\nВ эти выходные — скидка 20% на весь ассортимент.\nПромокод: WEEKEND20\n\nХороших выходных!');
    addTemplate('Напоминание о встрече', 'Напоминание', '{{first_name}}, напоминаем о встрече завтра в 11:00.');
    const tomorrow = new Date(Date.now() + 86400000);
    tomorrow.setHours(10, 0, 0, 0);
    addCampaign({ name: 'Акция выходного дня', subject: t1.subject, body: 'Здравствуйте, {{name}}!\n\nВ эти выходные — скидка 20% на весь ассортимент.\nПромокод: WEEKEND20', channels: ['email', 'telegram'], target_all: false, group_ids: [g1], template_id: t1.id, scheduled_at: tomorrow.toISOString() });
    addCampaign({ name: 'Анонс вебинара', subject: null, body: 'Приглашаем на бесплатный вебинар в четверг!', channels: ['telegram', 'vk'], target_all: true, group_ids: [], template_id: null, scheduled_at: new Date(Date.now() + 3 * 86400000).toISOString() });
    addCampaign({ name: 'Новогодняя распродажа', subject: '{{first_name}}, скидки до 50%', body: 'Здравствуйте, {{name}}!\nНовогодняя распродажа уже началась.', channels: ['email', 'telegram', 'vk'], target_all: true, group_ids: [], template_id: null, scheduled_at: nowIso() });
  }

  function addGroup(name, description) {
    const g = { id: nextId('groups'), name, description, created_at: nowIso() };
    S.groups.push(g);
    return g;
  }
  function addTemplate(name, subject, body) {
    const t = { id: nextId('templates'), name, subject, body, created_at: nowIso(), updated_at: nowIso() };
    S.templates.push(t);
    return t;
  }
  function addCampaign(d) {
    const c = { id: nextId('campaigns'), ...d, status: 'scheduled', started_at: null, finished_at: null, created_at: nowIso() };
    S.campaigns.push(c);
    return c;
  }

  // ---------- Помощники ----------
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
  const trimOrNull = (v) => { const s = v == null ? '' : String(v).trim(); return s || null; };
  const byId = (arr, id) => arr.find((x) => x.id === Number(id));

  function render(text, contact = {}) {
    const name = (contact.name || '').trim();
    const vars = { name, first_name: name.split(/\s+/)[0] || '', email: contact.email || '', date: new Date().toLocaleDateString('ru-RU') };
    return String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? vars[k] : m));
  }

  function publicSettings() {
    const out = { ...S.settings };
    for (const k of SECRET_KEYS) { out[k] = ''; out[k + '_set'] = Boolean(S.settings[k]); }
    return out;
  }

  function resolveRecipients(c) {
    if (c.target_all || !c.group_ids.length) return S.contacts.slice().sort((a, b) => a.id - b.id);
    return S.contacts.filter((x) => x.group_ids.some((g) => c.group_ids.includes(g))).sort((a, b) => a.id - b.id);
  }

  function estimate(c) {
    const contacts = resolveRecipients(c);
    const byChannel = {};
    for (const ch of c.channels) {
      const f = CHANNELS[ch].contactField;
      const n = contacts.filter((x) => x[f] && String(x[f]).trim()).length;
      byChannel[ch] = { reachable: n, missing: contacts.length - n };
    }
    return { contacts: contacts.length, byChannel };
  }

  function campaignStats(id) {
    const total = { pending: 0, sent: 0, failed: 0, skipped: 0, total: 0 };
    const byChannel = {};
    for (const d of S.deliveries) {
      if (d.campaign_id !== id) continue;
      byChannel[d.channel] ||= { pending: 0, sent: 0, failed: 0, skipped: 0, total: 0 };
      byChannel[d.channel][d.status]++;
      byChannel[d.channel].total++;
      total[d.status]++;
      total.total++;
    }
    return { total, byChannel };
  }

  function fullCampaign(c) {
    const out = clone(c);
    out.groups = c.group_ids.map((id) => byId(S.groups, id)).filter(Boolean).map((g) => ({ id: g.id, name: g.name }));
    out.stats = campaignStats(c.id);
    out.running = running.has(c.id);
    if (c.status === 'scheduled') out.estimate = estimate(c);
    return out;
  }

  function contactInput(b) {
    const d = {
      name: trimOrNull(b.name) || '', email: trimOrNull(b.email), telegram_chat_id: trimOrNull(b.telegram_chat_id),
      vk_user_id: trimOrNull(b.vk_user_id), note: trimOrNull(b.note),
    };
    if (!d.email && !d.telegram_chat_id && !d.vk_user_id) throw bad('Укажите хотя бы один адрес: email, Telegram или VK');
    if (d.email && !CHANNELS.email.validate(d.email)) throw bad('Некорректный email');
    if (d.telegram_chat_id && !CHANNELS.telegram.validate(d.telegram_chat_id)) throw bad('Telegram chat_id должен быть числом или @username канала');
    if (d.vk_user_id && !CHANNELS.vk.validate(d.vk_user_id)) throw bad('VK ID должен быть числом');
    return d;
  }

  function campaignInput(b) {
    const name = trimOrNull(b.name);
    const body = trimOrNull(b.body);
    const channels = Array.isArray(b.channels) ? b.channels.filter((c) => CHANNEL_IDS.includes(c)) : [];
    if (!name) throw bad('Укажите название рассылки');
    if (!body) throw bad('Текст сообщения не может быть пустым');
    if (!channels.length) throw bad('Выберите хотя бы один канал');
    const target_all = b.target_all !== false;
    const group_ids = (b.group_ids || []).map(Number).filter(Boolean);
    if (!target_all && !group_ids.length) throw bad('Выберите группы получателей');
    let when = new Date();
    if (b.scheduled_at) { when = new Date(b.scheduled_at); if (isNaN(when)) throw bad('Некорректная дата отправки'); }
    return { name, subject: trimOrNull(b.subject), body, channels, target_all, group_ids: target_all ? [] : group_ids, template_id: b.template_id ? Number(b.template_id) : null, scheduled_at: when.toISOString() };
  }

  // ---------- Telegram прямо из браузера ----------
  async function tgCall(token, method, params) {
    let res;
    try {
      res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', body: new URLSearchParams(params || {}) });
    } catch (e) {
      throw new Error('Нет связи с api.telegram.org');
    }
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      const err = new Error(data.description || `Telegram HTTP ${res.status}`);
      err.retryAfter = data.parameters && data.parameters.retry_after;
      throw err;
    }
    return data.result;
  }

  async function realSend(ch, address, msg) {
    if (ch === 'telegram') {
      const full = msg.subject ? `${msg.subject}\n\n${msg.text}` : msg.text;
      for (let i = 0; i < full.length; i += 4096) {
        const params = { chat_id: address, text: full.slice(i, i + 4096) };
        try { await tgCall(S.settings.telegram_token, 'sendMessage', params); } catch (e) {
          if (!e.retryAfter) throw e;
          await sleep((e.retryAfter + 1) * 1000);
          await tgCall(S.settings.telegram_token, 'sendMessage', params);
        }
      }
      return;
    }
    if (ch === 'email') {
      const prov = EP.PROVIDERS[S.settings.email_provider];
      if (!prov) throw new Error('SMTP недоступен в браузерной версии — выберите в настройках Google Apps Script или EmailJS');
      return prov.send(S.settings, address, msg);
    }
    throw new Error(`В браузерной версии отправка через «${CHANNELS[ch].label}» недоступна — нужен сервер (см. docs/DEPLOY.md)`);
  }

  // ---------- Отправка рассылок ----------
  const running = new Set();
  const FATAL_RE = /Нет связи|Unauthorized|недоступна|недоступен/i;
  const isFatal = (m) => FATAL_RE.test(m) || EP.FATAL_RE.test(m);

  async function processCampaign(id) {
    if (running.has(id)) return;
    const c = byId(S.campaigns, id);
    if (!c || !['scheduled', 'sending'].includes(c.status)) return;
    running.add(id);
    try {
      c.status = 'sending';
      c.started_at = c.started_at || nowIso();
      if (!S.deliveries.some((d) => d.campaign_id === id)) {
        const contacts = resolveRecipients(c);
        for (const ch of c.channels) {
          const f = CHANNELS[ch].contactField;
          for (const ct of contacts) {
            const addr = (ct[f] || '').trim();
            S.deliveries.push({
              id: nextId('deliveries'), campaign_id: id, contact_id: ct.id, contact_name: ct.name, channel: ch,
              address: addr || null, status: addr ? 'pending' : 'skipped', error: addr ? null : `Нет адреса для канала «${CHANNELS[ch].label}»`,
              attempts: 0, sent_at: null, created_at: nowIso(),
            });
          }
        }
      }
      save();
      const dry = S.settings.dry_run === '1';
      for (const ch of c.channels) {
        const channel = CHANNELS[ch];
        const pending = S.deliveries.filter((d) => d.campaign_id === id && d.channel === ch && d.status === 'pending');
        if (!pending.length) continue;
        if (!dry && !channel.configured(S.settings)) {
          pending.forEach((d) => Object.assign(d, { status: 'failed', error: `Канал «${channel.label}» не настроен (см. Настройки)`, attempts: d.attempts + 1 }));
          continue;
        }
        let streak = { error: null, count: 0 };
        for (let i = 0; i < pending.length; i++) {
          if (c.status === 'cancelled') return;
          const d = pending[i];
          d.attempts++;
          if (!channel.validate(d.address)) { Object.assign(d, { status: 'failed', error: `Некорректный адрес: ${d.address}` }); continue; }
          const ct = byId(S.contacts, d.contact_id) || { name: d.contact_name };
          const msg = { subject: render(c.subject, ct), text: render(c.body, ct), toName: ct.name || '' };
          try {
            if (dry) await sleep(40);
            else {
              await realSend(ch, d.address, msg);
              await sleep(ch === 'email' ? (EP.PROVIDERS[S.settings.email_provider] || {}).delayMs || 200 : 50);
            }
            Object.assign(d, { status: 'sent', error: null, sent_at: nowIso() });
            streak = { error: null, count: 0 };
          } catch (e) {
            const m = String(e.message || e).slice(0, 500);
            Object.assign(d, { status: 'failed', error: m });
            streak = !isFatal(m) ? { error: null, count: 0 } : streak.error === m ? { error: m, count: streak.count + 1 } : { error: m, count: 1 };
            if (streak.count >= 5) {
              pending.slice(i + 1).forEach((p) => Object.assign(p, { status: 'failed', error: `${m} (отправка по каналу прервана после 5 одинаковых ошибок подряд)`, attempts: p.attempts + 1 }));
              break;
            }
          }
          save();
        }
      }
      if (c.status !== 'cancelled') { c.status = 'completed'; c.finished_at = nowIso(); }
    } finally {
      running.delete(id);
      save();
    }
  }

  function tick() {
    const now = nowIso();
    S.campaigns
      .filter((c) => (c.status === 'scheduled' && c.scheduled_at <= now) || c.status === 'sending')
      .forEach((c) => processCampaign(c.id));
  }

  // ---------- Маршруты ----------
  const routes = [];
  const on = (method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });

  on('GET', '/meta', () => ({
    dry_run: S.settings.dry_run === '1',
    email_provider: S.settings.email_provider,
    gas_script: EP.GAS_SCRIPT,
    variables: VARIABLES,
    channels: Object.values(CHANNELS).map((c) => ({ id: c.id, label: c.label, contactField: c.contactField, configured: c.configured(S.settings) })),
    demo: true,
  }));

  on('GET', '/settings', () => publicSettings());
  on('PUT', '/settings', ({ body }) => {
    for (const [k, v] of Object.entries(body || {})) {
      if (!(k in DEFAULT_SETTINGS)) continue;
      if (SECRET_KEYS.includes(k) && (v === '' || v == null)) continue;
      S.settings[k] = String(v ?? '');
    }
    return publicSettings();
  });
  on('POST', '/settings/test/:ch', async ({ params, body }) => {
    const ch = CHANNELS[params.ch];
    if (!ch) throw bad('Неизвестный канал');
    if (!ch.configured(S.settings)) throw bad(`Канал «${ch.label}» не настроен`);
    const addr = trimOrNull(body.address);
    if (!addr) throw bad('Укажите адрес для тестового сообщения');
    if (!ch.validate(addr)) throw bad('Некорректный адрес');
    let r;
    try {
      r = await realSend(ch.id, addr, { subject: 'Тестовое сообщение', text: `Это тестовое сообщение от сервиса рассылок.\nКанал: ${ch.label}\nВремя: ${new Date().toLocaleString('ru-RU')}` });
    } catch (e) { throw bad(e.message, 502); }
    return { ok: true, info: (r && r.info) || null };
  });
  on('GET', '/telegram/chats', async () => {
    if (!CHANNELS.telegram.configured(S.settings)) throw bad('Укажите токен Telegram-бота в настройках');
    let updates;
    try { updates = await tgCall(S.settings.telegram_token, 'getUpdates', { limit: 100 }); } catch (e) { throw bad(e.message, 502); }
    const chats = new Map();
    for (const u of updates) {
      const m = u.message || u.edited_message || u.channel_post || u.my_chat_member;
      const chat = m && m.chat;
      if (!chat) continue;
      const name = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || String(chat.id);
      chats.set(String(chat.id), { chat_id: String(chat.id), name, username: chat.username || '', type: chat.type });
    }
    const existing = new Set(S.contacts.map((c) => c.telegram_chat_id).filter(Boolean));
    return [...chats.values()].map((c) => ({ ...c, exists: existing.has(c.chat_id) }));
  });

  // Группы
  on('GET', '/groups', () => S.groups.map((g) => ({ ...g, contacts_count: S.contacts.filter((c) => c.group_ids.includes(g.id)).length }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ru')));
  on('POST', '/groups', ({ body }) => {
    const name = trimOrNull(body.name);
    if (!name) throw bad('Название группы обязательно');
    return addGroup(name, trimOrNull(body.description));
  });
  on('PUT', '/groups/:id', ({ params, body }) => {
    const g = byId(S.groups, params.id);
    if (!g) throw bad('Группа не найдена', 404);
    const name = trimOrNull(body.name);
    if (!name) throw bad('Название группы обязательно');
    Object.assign(g, { name, description: trimOrNull(body.description) });
    return g;
  });
  on('DELETE', '/groups/:id', ({ params }) => {
    const id = Number(params.id);
    S.groups = S.groups.filter((g) => g.id !== id);
    S.contacts.forEach((c) => (c.group_ids = c.group_ids.filter((g) => g !== id)));
    return { ok: true };
  });

  // Контакты
  on('GET', '/contacts', ({ query }) => {
    let list = S.contacts.slice().sort((a, b) => b.id - a.id);
    const q = (query.get('q') || '').toLowerCase();
    if (q) list = list.filter((c) => [c.name, c.email, c.telegram_chat_id, c.vk_user_id].some((v) => v && String(v).toLowerCase().includes(q)));
    const gid = Number(query.get('group_id'));
    if (gid) list = list.filter((c) => c.group_ids.includes(gid));
    return list;
  });
  on('POST', '/contacts', ({ body }) => {
    const c = { id: nextId('contacts'), ...contactInput(body), group_ids: (body.group_ids || []).map(Number), created_at: nowIso() };
    S.contacts.push(c);
    return c;
  });
  on('PUT', '/contacts/:id', ({ params, body }) => {
    const c = byId(S.contacts, params.id);
    if (!c) throw bad('Контакт не найден', 404);
    Object.assign(c, contactInput(body), { group_ids: (body.group_ids || []).map(Number) });
    return c;
  });
  on('DELETE', '/contacts/:id', ({ params }) => {
    S.contacts = S.contacts.filter((c) => c.id !== Number(params.id));
    return { ok: true };
  });
  on('POST', '/contacts/import', ({ body }) => {
    const lines = String(body.text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const gid = body.group_id ? Number(body.group_id) : null;
    const result = { added: 0, errors: [] };
    lines.forEach((line, i) => {
      const [name, email, telegram_chat_id, vk_user_id] = line.split(/[;\t,]/).map((p) => p.trim());
      if (i === 0 && /^(имя|name)$/i.test(name)) return;
      try {
        S.contacts.push({ id: nextId('contacts'), ...contactInput({ name, email, telegram_chat_id, vk_user_id }), group_ids: gid ? [gid] : [], created_at: nowIso() });
        result.added++;
      } catch (e) { result.errors.push(`Строка ${i + 1}: ${e.message}`); }
    });
    return result;
  });

  // Шаблоны
  on('GET', '/templates', () => S.templates.slice().sort((a, b) => b.updated_at.localeCompare(a.updated_at)));
  on('POST', '/templates', ({ body }) => {
    const name = trimOrNull(body.name); const text = trimOrNull(body.body);
    if (!name || !text) throw bad('Название и текст шаблона обязательны');
    return addTemplate(name, trimOrNull(body.subject), text);
  });
  on('PUT', '/templates/:id', ({ params, body }) => {
    const t = byId(S.templates, params.id);
    if (!t) throw bad('Шаблон не найден', 404);
    const name = trimOrNull(body.name); const text = trimOrNull(body.body);
    if (!name || !text) throw bad('Название и текст шаблона обязательны');
    Object.assign(t, { name, subject: trimOrNull(body.subject), body: text, updated_at: nowIso() });
    return t;
  });
  on('DELETE', '/templates/:id', ({ params }) => {
    S.templates = S.templates.filter((t) => t.id !== Number(params.id));
    return { ok: true };
  });

  // Рассылки
  on('POST', '/estimate', ({ body }) => {
    const channels = (body.channels || []).filter((c) => CHANNEL_IDS.includes(c));
    const target_all = body.target_all !== false;
    const group_ids = (body.group_ids || []).map(Number).filter(Boolean);
    if (!target_all && !group_ids.length) return { contacts: 0, byChannel: Object.fromEntries(channels.map((c) => [c, { reachable: 0, missing: 0 }])) };
    return estimate({ channels, target_all, group_ids });
  });
  on('GET', '/campaigns', ({ query }) => {
    let list = S.campaigns.slice();
    const st = query.get('status');
    if (st) { const set = st.split(','); list = list.filter((c) => set.includes(c.status)); }
    if (st === 'scheduled') list.sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at));
    else list.sort((a, b) => (b.started_at || b.scheduled_at).localeCompare(a.started_at || a.scheduled_at));
    return list.map(fullCampaign);
  });
  on('GET', '/campaigns/:id', ({ params }) => {
    const c = byId(S.campaigns, params.id);
    if (!c) throw bad('Рассылка не найдена', 404);
    return fullCampaign(c);
  });
  on('POST', '/campaigns', ({ body }) => {
    const c = addCampaign(campaignInput(body));
    if (c.scheduled_at <= nowIso()) setTimeout(() => processCampaign(c.id), 0);
    return fullCampaign(c);
  });
  on('PUT', '/campaigns/:id', ({ params, body }) => {
    const c = byId(S.campaigns, params.id);
    if (!c) throw bad('Рассылка не найдена', 404);
    if (c.status !== 'scheduled') throw bad('Редактировать можно только запланированные рассылки');
    Object.assign(c, campaignInput(body));
    if (c.scheduled_at <= nowIso()) setTimeout(() => processCampaign(c.id), 0);
    return fullCampaign(c);
  });
  on('POST', '/campaigns/:id/send-now', ({ params }) => {
    const c = byId(S.campaigns, params.id);
    if (!c) throw bad('Рассылка не найдена', 404);
    if (c.status !== 'scheduled') throw bad('Рассылка уже отправлена или отменена');
    c.scheduled_at = nowIso();
    setTimeout(() => processCampaign(c.id), 0);
    return fullCampaign(c);
  });
  on('POST', '/campaigns/:id/cancel', ({ params }) => {
    const c = byId(S.campaigns, params.id);
    if (!c || !['scheduled', 'sending'].includes(c.status)) throw bad('Отменить можно только запланированную или отправляемую рассылку');
    c.status = 'cancelled';
    c.finished_at = nowIso();
    S.deliveries.forEach((d) => { if (d.campaign_id === c.id && d.status === 'pending') Object.assign(d, { status: 'skipped', error: 'Рассылка отменена' }); });
    return fullCampaign(c);
  });
  on('POST', '/campaigns/:id/retry', ({ params }) => {
    const c = byId(S.campaigns, params.id);
    if (!c) throw bad('Рассылка не найдена', 404);
    if (c.status !== 'completed') throw bad('Повторить можно только завершённую рассылку');
    let n = 0;
    S.deliveries.forEach((d) => { if (d.campaign_id === c.id && d.status === 'failed') { Object.assign(d, { status: 'pending', error: null }); n++; } });
    if (n) { c.status = 'sending'; c.finished_at = null; setTimeout(() => processCampaign(c.id), 0); }
    return { retried: n };
  });
  on('POST', '/campaigns/:id/duplicate', ({ params }) => {
    const c = byId(S.campaigns, params.id);
    if (!c) throw bad('Рассылка не найдена', 404);
    return { name: `${c.name} (копия)`, subject: c.subject, body: c.body, channels: c.channels, target_all: c.target_all, group_ids: c.group_ids, template_id: c.template_id };
  });
  on('DELETE', '/campaigns/:id', ({ params }) => {
    const c = byId(S.campaigns, params.id);
    if (!c) throw bad('Рассылка не найдена', 404);
    if (c.status === 'sending') throw bad('Сначала отмените отправку');
    S.campaigns = S.campaigns.filter((x) => x.id !== c.id);
    S.deliveries = S.deliveries.filter((d) => d.campaign_id !== c.id);
    return { ok: true };
  });
  on('GET', '/campaigns/:id/deliveries', ({ params, query }) => {
    const id = Number(params.id);
    const st = query.get('status'); const ch = query.get('channel');
    return S.deliveries.filter((d) => d.campaign_id === id && (!st || d.status === st) && (!ch || d.channel === ch)).slice(0, 500);
  });

  // Статистика
  on('GET', '/stats', () => {
    const byChannel = {};
    CHANNEL_IDS.forEach((id) => (byChannel[id] = { sent: 0, failed: 0, skipped: 0, pending: 0 }));
    const totals = { sent: 0, failed: 0, skipped: 0, pending: 0 };
    const since = new Date(Date.now() - 13 * 86400000);
    since.setUTCHours(0, 0, 0, 0);
    const sinceIso = since.toISOString();
    const daily = {};
    const errors = {};
    for (const d of S.deliveries) {
      byChannel[d.channel][d.status]++;
      totals[d.status]++;
      const ts = d.sent_at || d.created_at;
      if ((d.status === 'sent' || d.status === 'failed') && ts >= sinceIso) {
        const day = ts.slice(0, 10);
        daily[day] ||= { day, sent: 0, failed: 0 };
        daily[day][d.status]++;
      }
      if (d.status === 'failed' && d.error) {
        const k = d.channel + '|' + d.error;
        errors[k] ||= { channel: d.channel, error: d.error, n: 0 };
        errors[k].n++;
      }
    }
    const campaigns = {};
    S.campaigns.forEach((c) => (campaigns[c.status] = (campaigns[c.status] || 0) + 1));
    const ts = (c) => c.started_at || c.scheduled_at;
    return {
      totals, byChannel, campaigns, contacts: S.contacts.length,
      daily: Object.values(daily).sort((a, b) => a.day.localeCompare(b.day)),
      topErrors: Object.values(errors).sort((a, b) => b.n - a.n).slice(0, 8),
      nextScheduled: S.campaigns.filter((c) => c.status === 'scheduled').sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at)).slice(0, 5).map(fullCampaign),
      recent: S.campaigns.filter((c) => ['sending', 'completed', 'cancelled'].includes(c.status)).sort((a, b) => ts(b).localeCompare(ts(a))).slice(0, 8).map(fullCampaign),
    };
  });

  // ---------- Точка входа для app.js ----------
  window.DEMO_API = async function (path, opts = {}) {
    const method = opts.method || 'GET';
    const [p, qs] = path.split('?');
    const query = new URLSearchParams(qs || '');
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = p.match(r.re);
      if (!m) continue;
      const result = await r.fn({ params: m.groups || {}, query, body: opts.body ? clone(opts.body) : {} });
      if (method !== 'GET') save();
      return clone(result);
    }
    throw bad('Не найдено', 404);
  };

  window.DEMO_RESET = function () {
    localStorage.removeItem(KEY);
    S = emptyState();
    seed();
    saveNow();
  };

  load();
  window.addEventListener('beforeunload', saveNow);
  setInterval(tick, 5000);
  setTimeout(tick, 500);
})();
