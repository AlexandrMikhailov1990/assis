const { db, getSettings } = require('./db');
const { getChannel } = require('./channels');
const { render } = require('./template');
const { FATAL_RE: EMAIL_FATAL_RE } = require('../public/email-providers');

const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const running = new Set();
// Ошибки, которые повторятся для всех получателей канала (сеть, авторизация)
const FATAL_RE_BASE = /Нет связи|Почта отклонила логин|должен совпадать с логином|Unauthorized|Invalid login|authentication|auth failed|VK 5:|ECONN|ETIMEDOUT|ENOTFOUND|EAUTH|EDNS|Greeting never received|Connection timeout/i;
const isFatal = (msg) => FATAL_RE_BASE.test(msg) || EMAIL_FATAL_RE.test(msg);

function parseCampaign(c) {
  if (!c) return c;
  return {
    ...c,
    channels: JSON.parse(c.channels || '[]'),
    group_ids: JSON.parse(c.group_ids || '[]'),
    target_all: Boolean(c.target_all),
  };
}

function getCampaign(id) {
  return parseCampaign(db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id));
}

// Получатели рассылки: все контакты или контакты выбранных групп
function resolveRecipients(campaign) {
  if (campaign.target_all || !campaign.group_ids.length) {
    return db.prepare('SELECT * FROM contacts ORDER BY id').all();
  }
  const ph = campaign.group_ids.map(() => '?').join(',');
  return db
    .prepare(`SELECT DISTINCT c.* FROM contacts c JOIN contact_groups cg ON cg.contact_id = c.id WHERE cg.group_id IN (${ph}) ORDER BY c.id`)
    .all(...campaign.group_ids);
}

// Оценка охвата для запланированной рассылки
function estimate(campaign) {
  const contacts = resolveRecipients(campaign);
  const byChannel = {};
  for (const ch of campaign.channels) {
    const field = getChannel(ch).contactField;
    const withAddr = contacts.filter((c) => c[field] && String(c[field]).trim()).length;
    byChannel[ch] = { reachable: withAddr, missing: contacts.length - withAddr };
  }
  return { contacts: contacts.length, byChannel };
}

function prepareDeliveries(campaign) {
  const contacts = resolveRecipients(campaign);
  const ins = db.prepare(
    'INSERT INTO deliveries (campaign_id, contact_id, contact_name, channel, address, status, error) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  db.transaction(() => {
    for (const ch of campaign.channels) {
      const channel = getChannel(ch);
      for (const c of contacts) {
        const addr = (c[channel.contactField] || '').trim();
        if (!addr) ins.run(campaign.id, c.id, c.name, ch, null, 'skipped', `Нет адреса для канала «${channel.label}»`);
        else ins.run(campaign.id, c.id, c.name, ch, addr, 'pending', null);
      }
    }
  })();
}

async function processCampaign(id) {
  if (running.has(id)) return;
  running.add(id);
  try {
    let campaign = getCampaign(id);
    if (!campaign || !['scheduled', 'sending'].includes(campaign.status)) return;

    db.prepare("UPDATE campaigns SET status = 'sending', started_at = COALESCE(started_at, ?) WHERE id = ?").run(now(), id);
    const hasDeliveries = db.prepare('SELECT COUNT(*) n FROM deliveries WHERE campaign_id = ?').get(id).n > 0;
    if (!hasDeliveries) prepareDeliveries(campaign);

    const settings = getSettings();
    const dryRun = settings.dry_run === '1';
    const getContact = db.prepare('SELECT * FROM contacts WHERE id = ?');
    const update = db.prepare('UPDATE deliveries SET status = ?, error = ?, attempts = attempts + 1, sent_at = ? WHERE id = ?');
    const isCancelled = () => db.prepare('SELECT status FROM campaigns WHERE id = ?').get(id)?.status === 'cancelled';

    for (const ch of campaign.channels) {
      const channel = getChannel(ch);
      const pending = db.prepare("SELECT * FROM deliveries WHERE campaign_id = ? AND channel = ? AND status = 'pending' ORDER BY id").all(id, ch);
      if (!pending.length) continue;

      if (!dryRun && !channel.isConfigured(settings)) {
        db.prepare("UPDATE deliveries SET status = 'failed', error = ?, attempts = attempts + 1 WHERE campaign_id = ? AND channel = ? AND status = 'pending'")
          .run(`Канал «${channel.label}» не настроен (см. Настройки)`, id, ch);
        continue;
      }

      const sender = dryRun ? null : channel.createSender(settings);
      // Если подряд много одинаковых ошибок (неверный токен, нет связи) — не мучаем остальных
      let streak = { error: null, count: 0 };
      try {
        for (let i = 0; i < pending.length; i++) {
          if (i % 20 === 0 && isCancelled()) return;
          const d = pending[i];
          if (!channel.validateAddress(d.address)) {
            update.run('failed', `Некорректный адрес: ${d.address}`, null, d.id);
            continue;
          }
          const contact = getContact.get(d.contact_id) || { name: d.contact_name };
          const message = { subject: render(campaign.subject, contact), text: render(campaign.body, contact), toName: contact.name || '' };
          try {
            if (dryRun) await sleep(20);
            else await sender.send(d.address, message);
            update.run('sent', null, now(), d.id);
            streak = { error: null, count: 0 };
          } catch (e) {
            const msg = String(e.message || e).slice(0, 500);
            update.run('failed', msg, null, d.id);
            streak = !isFatal(msg) ? { error: null, count: 0 } : streak.error === msg ? { error: msg, count: streak.count + 1 } : { error: msg, count: 1 };
            if (streak.count >= 5 && i < pending.length - 1) {
              db.prepare("UPDATE deliveries SET status = 'failed', error = ?, attempts = attempts + 1 WHERE campaign_id = ? AND channel = ? AND status = 'pending'")
                .run(`${msg} (отправка по каналу прервана после 5 одинаковых ошибок подряд)`, id, ch);
              break;
            }
          }
          if (!dryRun) await sleep(channel.delayFor ? channel.delayFor(settings) : channel.delayMs);
        }
      } finally {
        if (sender) sender.close();
      }
    }

    if (!isCancelled()) {
      db.prepare("UPDATE campaigns SET status = 'completed', finished_at = ? WHERE id = ?").run(now(), id);
    }
  } catch (e) {
    console.error(`[campaign ${id}] ошибка:`, e);
  } finally {
    running.delete(id);
  }
}

// Повторная отправка неудавшихся сообщений
function retryFailed(id) {
  const r = db.prepare("UPDATE deliveries SET status = 'pending', error = NULL WHERE campaign_id = ? AND status = 'failed'").run(id);
  if (r.changes > 0) {
    db.prepare("UPDATE campaigns SET status = 'sending', finished_at = NULL WHERE id = ?").run(id);
    processCampaign(id);
  }
  return r.changes;
}

function isRunning(id) {
  return running.has(id);
}

module.exports = { processCampaign, retryFailed, estimate, resolveRecipients, getCampaign, parseCampaign, isRunning };
