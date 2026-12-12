require('dotenv').config({ quiet: true });
const path = require('path');
const express = require('express');
const { db, getSettings, saveSettings, publicSettings } = require('./db');
const { channels, CHANNEL_IDS, getChannel } = require('./channels');
const { VARIABLES, render } = require('./template');
const { GAS_SCRIPT } = require('../public/email-providers');
const sender = require('./sender');
const { tailRouter } = require('../tail/src/api');
const scheduler = require('./scheduler');

const app = express();
// За обратным прокси (Amvera, Render, nginx) один хоп: доверяем только ему,
// иначе клиент подделает X-Forwarded-For и обойдёт лимит попыток входа.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));
app.use(express.json({ limit: '5mb' }));

// Проверка работоспособности для хостинга (без авторизации)
app.get('/api/health', (req, res) => res.json({ ok: true }));

// ---------- «Хвост Рядом»: аккаунты, присутствие, чат ----------
// Своя сессионная авторизация (cookie) и своя база, поэтому роутер
// подключается ДО базовой авторизации админки.
app.use('/api/tail', tailRouter());

// ---------- Базовая авторизация ----------
/*
 * Пароль админки обязателен в production. Раньше без ADMIN_PASSWORD интерфейс
 * рассыльщика открывался всем, и в логе была только строчка-предупреждение —
 * на публичном сервере это «админка без пароля» (аудит релиза, W6).
 * TAIL_ALLOW_OPEN_ADMIN=1 оставлен для локальной отладки, по умолчанию — нет.
 */
if (!process.env.ADMIN_PASSWORD) {
  if (process.env.NODE_ENV === 'production' && process.env.TAIL_ALLOW_OPEN_ADMIN !== '1') {
    console.error('✗ ADMIN_PASSWORD не задан. На публичном сервере интерфейс рассыльщика');
    console.error('  без пароля — это открытая админка. Задайте ADMIN_PASSWORD в переменных');
    console.error('  проекта и перезапустите. Для локального просмотра: TAIL_ALLOW_OPEN_ADMIN=1');
    process.exit(1);
  }
  console.warn('⚠️  ADMIN_PASSWORD не задан — интерфейс разработки открыт без пароля.');
}
if (process.env.ADMIN_PASSWORD) {
  const user = process.env.ADMIN_USER || 'admin';
  const expected = 'Basic ' + Buffer.from(`${user}:${process.env.ADMIN_PASSWORD}`).toString('base64');
  app.use((req, res, next) => {
    if (req.headers.authorization === expected) return next();
    res.set('WWW-Authenticate', 'Basic realm="Mailer"').status(401).send('Требуется авторизация');
  });
}

// Автономная игра доступна отдельно от сервиса рассылок: /game/
app.use('/game', express.static(path.join(__dirname, '..', 'game')));
app.use('/tail', express.static(path.join(__dirname, '..', 'tail'), { setHeaders: (res) => res.setHeader('Service-Worker-Allowed', '/tail') }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// Обёртка для async-обработчиков
const h = (fn) => (req, res) => {
  Promise.resolve().then(() => fn(req, res)).catch((e) => {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    res.status(status).json({ error: e.message || String(e) });
  });
};
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const trimOrNull = (v) => {
  const s = v == null ? '' : String(v).trim();
  return s || null;
};

// ---------- Мета-информация ----------
app.get('/api/meta', h((req, res) => {
  const s = getSettings();
  res.json({
    dry_run: s.dry_run === '1',
    email_provider: s.email_provider,
    gas_script: GAS_SCRIPT,
    variables: VARIABLES,
    channels: Object.values(channels).map((c) => ({
      id: c.id, label: c.label, contactField: c.contactField, configured: c.isConfigured(s),
    })),
  });
}));

// ---------- Настройки ----------
app.get('/api/settings', h((req, res) => res.json(publicSettings())));

app.put('/api/settings', h((req, res) => {
  saveSettings(req.body || {});
  res.json(publicSettings());
}));

app.post('/api/settings/test/:channel', h(async (req, res) => {
  const channel = getChannel(req.params.channel);
  if (!channel) throw bad('Неизвестный канал');
  const s = getSettings();
  if (!channel.isConfigured(s)) throw bad(`Канал «${channel.label}» не настроен`);
  const address = trimOrNull(req.body.address);
  if (!address) throw bad('Укажите адрес для тестового сообщения');
  if (!channel.validateAddress(address)) throw bad('Некорректный адрес');
  const sndr = channel.createSender(s);
  let result;
  try {
    result = await sndr.send(address, {
      subject: 'Тестовое сообщение',
      text: `Это тестовое сообщение от сервиса рассылок.\nКанал: ${channel.label}\nВремя: ${new Date().toLocaleString('ru-RU')}`,
    });
  } catch (e) {
    throw bad(e.message, 502);
  } finally {
    sndr.close();
  }
  res.json({ ok: true, info: (result && result.info) || null });
}));

app.get('/api/telegram/chats', h(async (req, res) => {
  const s = getSettings();
  if (!channels.telegram.isConfigured(s)) throw bad('Укажите токен Telegram-бота в настройках');
  const chats = await channels.telegram.getRecentChats(s).catch((e) => { throw bad(e.message, 502); });
  const existing = new Set(db.prepare('SELECT telegram_chat_id FROM contacts WHERE telegram_chat_id IS NOT NULL').all().map((r) => r.telegram_chat_id));
  res.json(chats.map((c) => ({ ...c, exists: existing.has(c.chat_id) })));
}));

// ---------- Группы ----------
app.get('/api/groups', h((req, res) => {
  res.json(db.prepare(`
    SELECT g.*, (SELECT COUNT(*) FROM contact_groups cg WHERE cg.group_id = g.id) AS contacts_count
    FROM groups g ORDER BY g.name COLLATE NOCASE`).all());
}));

app.post('/api/groups', h((req, res) => {
  const name = trimOrNull(req.body.name);
  if (!name) throw bad('Название группы обязательно');
  const r = db.prepare('INSERT INTO groups (name, description) VALUES (?, ?)').run(name, trimOrNull(req.body.description));
  res.status(201).json(db.prepare('SELECT * FROM groups WHERE id = ?').get(r.lastInsertRowid));
}));

app.put('/api/groups/:id', h((req, res) => {
  const name = trimOrNull(req.body.name);
  if (!name) throw bad('Название группы обязательно');
  const r = db.prepare('UPDATE groups SET name = ?, description = ? WHERE id = ?').run(name, trimOrNull(req.body.description), req.params.id);
  if (!r.changes) throw bad('Группа не найдена', 404);
  res.json(db.prepare('SELECT * FROM groups WHERE id = ?').get(req.params.id));
}));

app.delete('/api/groups/:id', h((req, res) => {
  db.prepare('DELETE FROM groups WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
}));

// ---------- Контакты ----------
function contactWithGroups(c) {
  if (!c) return c;
  c.group_ids = db.prepare('SELECT group_id FROM contact_groups WHERE contact_id = ?').all(c.id).map((r) => r.group_id);
  return c;
}

function contactInput(body) {
  const data = {
    name: trimOrNull(body.name) || '',
    email: trimOrNull(body.email),
    telegram_chat_id: trimOrNull(body.telegram_chat_id),
    vk_user_id: trimOrNull(body.vk_user_id),
    note: trimOrNull(body.note),
  };
  if (!data.email && !data.telegram_chat_id && !data.vk_user_id) throw bad('Укажите хотя бы один адрес: email, Telegram или VK');
  if (data.email && !channels.email.validateAddress(data.email)) throw bad('Некорректный email');
  if (data.telegram_chat_id && !channels.telegram.validateAddress(data.telegram_chat_id)) throw bad('Telegram chat_id должен быть числом или @username канала');
  if (data.vk_user_id && !channels.vk.validateAddress(data.vk_user_id)) throw bad('VK ID должен быть числом');
  return data;
}

const setContactGroups = (id, groupIds) => {
  db.prepare('DELETE FROM contact_groups WHERE contact_id = ?').run(id);
  const ins = db.prepare('INSERT OR IGNORE INTO contact_groups (contact_id, group_id) VALUES (?, ?)');
  for (const g of groupIds || []) ins.run(id, Number(g));
};

app.get('/api/contacts', h((req, res) => {
  const where = [];
  const params = [];
  if (req.query.q) {
    where.push('(c.name LIKE ? OR c.email LIKE ? OR c.telegram_chat_id LIKE ? OR c.vk_user_id LIKE ?)');
    const q = `%${req.query.q}%`;
    params.push(q, q, q, q);
  }
  if (req.query.group_id) {
    where.push('c.id IN (SELECT contact_id FROM contact_groups WHERE group_id = ?)');
    params.push(req.query.group_id);
  }
  const rows = db.prepare(`SELECT c.* FROM contacts c ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.id DESC`).all(...params);
  res.json(rows.map(contactWithGroups));
}));

app.post('/api/contacts', h((req, res) => {
  const d = contactInput(req.body);
  const id = db.transaction(() => {
    const r = db.prepare('INSERT INTO contacts (name, email, telegram_chat_id, vk_user_id, note) VALUES (@name, @email, @telegram_chat_id, @vk_user_id, @note)').run(d);
    setContactGroups(r.lastInsertRowid, req.body.group_ids);
    return r.lastInsertRowid;
  })();
  res.status(201).json(contactWithGroups(db.prepare('SELECT * FROM contacts WHERE id = ?').get(id)));
}));

app.put('/api/contacts/:id', h((req, res) => {
  const d = contactInput(req.body);
  db.transaction(() => {
    const r = db.prepare('UPDATE contacts SET name=@name, email=@email, telegram_chat_id=@telegram_chat_id, vk_user_id=@vk_user_id, note=@note WHERE id=@id').run({ ...d, id: req.params.id });
    if (!r.changes) throw bad('Контакт не найден', 404);
    setContactGroups(req.params.id, req.body.group_ids);
  })();
  res.json(contactWithGroups(db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id)));
}));

app.delete('/api/contacts/:id', h((req, res) => {
  db.prepare('DELETE FROM contacts WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
}));

// Импорт: каждая строка «Имя; email; telegram_chat_id; vk_id» (разделитель ; , или таб)
app.post('/api/contacts/import', h((req, res) => {
  const lines = String(req.body.text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const groupId = req.body.group_id ? Number(req.body.group_id) : null;
  const result = { added: 0, errors: [] };
  const ins = db.prepare('INSERT INTO contacts (name, email, telegram_chat_id, vk_user_id) VALUES (@name, @email, @telegram_chat_id, @vk_user_id)');
  const link = db.prepare('INSERT OR IGNORE INTO contact_groups (contact_id, group_id) VALUES (?, ?)');
  db.transaction(() => {
    lines.forEach((line, i) => {
      const [name, email, telegram_chat_id, vk_user_id] = line.split(/[;\t,]/).map((p) => p.trim());
      if (i === 0 && /^(имя|name)$/i.test(name)) return; // строка заголовка
      try {
        const d = contactInput({ name, email, telegram_chat_id, vk_user_id });
        const r = ins.run(d);
        if (groupId) link.run(r.lastInsertRowid, groupId);
        result.added++;
      } catch (e) {
        result.errors.push(`Строка ${i + 1}: ${e.message}`);
      }
    });
  })();
  res.json(result);
}));

// ---------- Шаблоны ----------
app.get('/api/templates', h((req, res) => res.json(db.prepare('SELECT * FROM templates ORDER BY updated_at DESC').all())));

app.post('/api/templates', h((req, res) => {
  const name = trimOrNull(req.body.name);
  const body = trimOrNull(req.body.body);
  if (!name || !body) throw bad('Название и текст шаблона обязательны');
  const r = db.prepare('INSERT INTO templates (name, subject, body) VALUES (?, ?, ?)').run(name, trimOrNull(req.body.subject), body);
  res.status(201).json(db.prepare('SELECT * FROM templates WHERE id = ?').get(r.lastInsertRowid));
}));

app.put('/api/templates/:id', h((req, res) => {
  const name = trimOrNull(req.body.name);
  const body = trimOrNull(req.body.body);
  if (!name || !body) throw bad('Название и текст шаблона обязательны');
  const r = db.prepare("UPDATE templates SET name = ?, subject = ?, body = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
    .run(name, trimOrNull(req.body.subject), body, req.params.id);
  if (!r.changes) throw bad('Шаблон не найден', 404);
  res.json(db.prepare('SELECT * FROM templates WHERE id = ?').get(req.params.id));
}));

app.delete('/api/templates/:id', h((req, res) => {
  db.prepare('DELETE FROM templates WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
}));

app.post('/api/preview', h((req, res) => {
  const contact = req.body.contact_id ? db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.body.contact_id) : null;
  const sample = contact || { name: 'Иван Петров', email: 'ivan@example.com' };
  res.json({ subject: render(req.body.subject, sample), body: render(req.body.body, sample), contact: sample });
}));

// ---------- Рассылки ----------
function campaignInput(body) {
  const name = trimOrNull(body.name);
  const text = trimOrNull(body.body);
  const chs = Array.isArray(body.channels) ? body.channels.filter((c) => CHANNEL_IDS.includes(c)) : [];
  if (!name) throw bad('Укажите название рассылки');
  if (!text) throw bad('Текст сообщения не может быть пустым');
  if (!chs.length) throw bad('Выберите хотя бы один канал');
  const targetAll = body.target_all !== false;
  const groupIds = (body.group_ids || []).map(Number).filter(Boolean);
  if (!targetAll && !groupIds.length) throw bad('Выберите группы получателей');

  let scheduledAt = new Date();
  if (body.scheduled_at) {
    scheduledAt = new Date(body.scheduled_at);
    if (isNaN(scheduledAt)) throw bad('Некорректная дата отправки');
  }
  return {
    name,
    subject: trimOrNull(body.subject),
    body: text,
    channels: JSON.stringify(chs),
    target_all: targetAll ? 1 : 0,
    group_ids: JSON.stringify(targetAll ? [] : groupIds),
    template_id: body.template_id ? Number(body.template_id) : null,
    scheduled_at: scheduledAt.toISOString(),
  };
}

function campaignStats(id) {
  const rows = db.prepare('SELECT channel, status, COUNT(*) AS n FROM deliveries WHERE campaign_id = ? GROUP BY channel, status').all(id);
  const total = { pending: 0, sent: 0, failed: 0, skipped: 0, total: 0 };
  const byChannel = {};
  for (const r of rows) {
    byChannel[r.channel] ||= { pending: 0, sent: 0, failed: 0, skipped: 0, total: 0 };
    byChannel[r.channel][r.status] += r.n;
    byChannel[r.channel].total += r.n;
    total[r.status] += r.n;
    total.total += r.n;
  }
  return { total, byChannel };
}

function groupNames(ids) {
  if (!ids.length) return [];
  return db.prepare(`SELECT id, name FROM groups WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
}

function fullCampaign(c) {
  const out = { ...c, groups: groupNames(c.group_ids), stats: campaignStats(c.id), running: sender.isRunning(c.id) };
  if (c.status === 'scheduled') out.estimate = sender.estimate(c);
  return out;
}

app.get('/api/campaigns', h((req, res) => {
  const params = [];
  let where = '';
  if (req.query.status) {
    const statuses = String(req.query.status).split(',');
    where = `WHERE status IN (${statuses.map(() => '?').join(',')})`;
    params.push(...statuses);
  }
  const order = req.query.status === 'scheduled' ? 'scheduled_at ASC' : 'COALESCE(started_at, scheduled_at) DESC';
  const rows = db.prepare(`SELECT * FROM campaigns ${where} ORDER BY ${order}`).all(...params);
  res.json(rows.map(sender.parseCampaign).map(fullCampaign));
}));

// Оценка охвата до создания рассылки
app.post('/api/estimate', h((req, res) => {
  const chs = (req.body.channels || []).filter((c) => CHANNEL_IDS.includes(c));
  const targetAll = req.body.target_all !== false;
  const groupIds = (req.body.group_ids || []).map(Number).filter(Boolean);
  if (!targetAll && !groupIds.length) return res.json({ contacts: 0, byChannel: Object.fromEntries(chs.map((c) => [c, { reachable: 0, missing: 0 }])) });
  res.json(sender.estimate({ channels: chs, target_all: targetAll, group_ids: groupIds }));
}));

app.get('/api/campaigns/:id', h((req, res) => {
  const c = sender.getCampaign(req.params.id);
  if (!c) throw bad('Рассылка не найдена', 404);
  res.json(fullCampaign(c));
}));

app.post('/api/campaigns', h((req, res) => {
  const d = campaignInput(req.body);
  const r = db.prepare(`INSERT INTO campaigns (name, subject, body, channels, target_all, group_ids, template_id, scheduled_at, status)
    VALUES (@name, @subject, @body, @channels, @target_all, @group_ids, @template_id, @scheduled_at, 'scheduled')`).run(d);
  const id = Number(r.lastInsertRowid);
  if (d.scheduled_at <= new Date().toISOString()) sender.processCampaign(id);
  res.status(201).json(fullCampaign(sender.getCampaign(id)));
}));

app.put('/api/campaigns/:id', h((req, res) => {
  const c = sender.getCampaign(req.params.id);
  if (!c) throw bad('Рассылка не найдена', 404);
  if (c.status !== 'scheduled') throw bad('Редактировать можно только запланированные рассылки');
  const d = campaignInput(req.body);
  db.prepare(`UPDATE campaigns SET name=@name, subject=@subject, body=@body, channels=@channels, target_all=@target_all,
    group_ids=@group_ids, template_id=@template_id, scheduled_at=@scheduled_at WHERE id=@id AND status='scheduled'`).run({ ...d, id: c.id });
  if (d.scheduled_at <= new Date().toISOString()) sender.processCampaign(c.id);
  res.json(fullCampaign(sender.getCampaign(c.id)));
}));

app.post('/api/campaigns/:id/send-now', h((req, res) => {
  const c = sender.getCampaign(req.params.id);
  if (!c) throw bad('Рассылка не найдена', 404);
  if (c.status !== 'scheduled') throw bad('Рассылка уже отправлена или отменена');
  db.prepare('UPDATE campaigns SET scheduled_at = ? WHERE id = ?').run(new Date().toISOString(), c.id);
  sender.processCampaign(c.id);
  res.json(fullCampaign(sender.getCampaign(c.id)));
}));

app.post('/api/campaigns/:id/cancel', h((req, res) => {
  const r = db.prepare("UPDATE campaigns SET status = 'cancelled', finished_at = ? WHERE id = ? AND status IN ('scheduled','sending')")
    .run(new Date().toISOString(), req.params.id);
  if (!r.changes) throw bad('Отменить можно только запланированную или отправляемую рассылку');
  db.prepare("UPDATE deliveries SET status = 'skipped', error = 'Рассылка отменена' WHERE campaign_id = ? AND status = 'pending'").run(req.params.id);
  res.json(fullCampaign(sender.getCampaign(req.params.id)));
}));

app.post('/api/campaigns/:id/retry', h((req, res) => {
  const c = sender.getCampaign(req.params.id);
  if (!c) throw bad('Рассылка не найдена', 404);
  if (c.status !== 'completed') throw bad('Повторить можно только завершённую рассылку');
  const n = sender.retryFailed(c.id);
  res.json({ retried: n });
}));

app.post('/api/campaigns/:id/duplicate', h((req, res) => {
  const c = sender.getCampaign(req.params.id);
  if (!c) throw bad('Рассылка не найдена', 404);
  res.json({ name: `${c.name} (копия)`, subject: c.subject, body: c.body, channels: c.channels, target_all: c.target_all, group_ids: c.group_ids, template_id: c.template_id });
}));

app.delete('/api/campaigns/:id', h((req, res) => {
  const c = sender.getCampaign(req.params.id);
  if (!c) throw bad('Рассылка не найдена', 404);
  if (c.status === 'sending') throw bad('Сначала отмените отправку');
  db.prepare('DELETE FROM campaigns WHERE id = ?').run(c.id);
  res.json({ ok: true });
}));

app.get('/api/campaigns/:id/deliveries', h((req, res) => {
  const where = ['campaign_id = ?'];
  const params = [req.params.id];
  if (req.query.status) { where.push('status = ?'); params.push(req.query.status); }
  if (req.query.channel) { where.push('channel = ?'); params.push(req.query.channel); }
  const limit = Math.min(Number(req.query.limit) || 500, 5000);
  res.json(db.prepare(`SELECT * FROM deliveries WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...params, limit));
}));

// ---------- Статистика ----------
app.get('/api/stats', h((req, res) => {
  const byChannel = {};
  for (const id of CHANNEL_IDS) byChannel[id] = { sent: 0, failed: 0, skipped: 0, pending: 0 };
  for (const r of db.prepare('SELECT channel, status, COUNT(*) n FROM deliveries GROUP BY channel, status').all()) {
    if (byChannel[r.channel]) byChannel[r.channel][r.status] = r.n;
  }
  const totals = { sent: 0, failed: 0, skipped: 0, pending: 0 };
  for (const ch of Object.values(byChannel)) for (const k in totals) totals[k] += ch[k];

  const campaigns = {};
  for (const r of db.prepare('SELECT status, COUNT(*) n FROM campaigns GROUP BY status').all()) campaigns[r.status] = r.n;

  const since = new Date(Date.now() - 13 * 86400000);
  since.setUTCHours(0, 0, 0, 0);
  const daily = db.prepare(`
    SELECT substr(COALESCE(sent_at, created_at), 1, 10) AS day,
           SUM(status = 'sent') AS sent, SUM(status = 'failed') AS failed
    FROM deliveries WHERE COALESCE(sent_at, created_at) >= ? AND status IN ('sent','failed')
    GROUP BY day ORDER BY day`).all(since.toISOString());

  const topErrors = db.prepare(`
    SELECT channel, error, COUNT(*) n FROM deliveries WHERE status = 'failed' AND error IS NOT NULL
    GROUP BY channel, error ORDER BY n DESC LIMIT 8`).all();

  const nextScheduled = db.prepare("SELECT * FROM campaigns WHERE status = 'scheduled' ORDER BY scheduled_at LIMIT 5").all()
    .map(sender.parseCampaign).map(fullCampaign);
  const recent = db.prepare("SELECT * FROM campaigns WHERE status IN ('sending','completed','cancelled') ORDER BY COALESCE(started_at, scheduled_at) DESC LIMIT 8").all()
    .map(sender.parseCampaign).map(fullCampaign);

  res.json({
    totals,
    byChannel,
    campaigns,
    contacts: db.prepare('SELECT COUNT(*) n FROM contacts').get().n,
    daily,
    topErrors,
    nextScheduled,
    recent,
  });
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Не найдено' }));
app.get('/{*splat}', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';
if (process.env.SEED_DEMO === '1' && require('./seed').seedIfEmpty()) {
  console.log('База пустая — добавлены демо-данные (SEED_DEMO=1)');
}
app.listen(port, host, () => {
  console.log(`Сервис рассылок запущен: http://localhost:${port}`);
  scheduler.start(Number(process.env.SCHEDULER_INTERVAL_SEC) || 15);
  // Тот же роутер смонтирован на /api/tail (см. выше), но собственная строка
  // «запущен» приложения живёт только в tail/src/server.js. Владелец ищет в
  // логах именно её — печатаем здесь же, чтобы «База данных: …» и
  // «[admin] …» были видны и в этой сборке.
  let tailDbFile = '';
  try { tailDbFile = require('../tail/src/db').db.prepare('PRAGMA database_list').get().file || ''; } catch { /* не критично */ }
  console.log(`«Хвост Рядом» запущен на /api/tail и /tail: http://${host}:${port}`);
  if (tailDbFile) console.log(`База данных «Хвоста»: ${tailDbFile}`);
  if (tailDbFile && !tailDbFile.startsWith('/data')) {
    console.warn('⚠️  База «Хвоста» не на постоянном хранилище — при перезапуске аккаунты исчезнут. Задайте TAIL_DB_PATH=/data/tail.db');
  }
});
