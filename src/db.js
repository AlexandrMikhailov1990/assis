const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const dbPath = path.resolve(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'mailer.db'));
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS contacts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL DEFAULT '',
  email            TEXT,
  telegram_chat_id TEXT,
  vk_user_id       TEXT,
  note             TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS groups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  description TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS contact_groups (
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  group_id   INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (contact_id, group_id)
);

CREATE TABLE IF NOT EXISTS templates (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  subject    TEXT,
  body       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- status: scheduled | sending | completed | cancelled
CREATE TABLE IF NOT EXISTS campaigns (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  subject      TEXT,
  body         TEXT NOT NULL,
  channels     TEXT NOT NULL,           -- JSON: ["email","telegram","vk"]
  target_all   INTEGER NOT NULL DEFAULT 1,
  group_ids    TEXT NOT NULL DEFAULT '[]', -- JSON
  template_id  INTEGER REFERENCES templates(id) ON DELETE SET NULL,
  status       TEXT NOT NULL DEFAULT 'scheduled',
  scheduled_at TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(status, scheduled_at);

-- status: pending | sent | failed | skipped
CREATE TABLE IF NOT EXISTS deliveries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id  INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  contact_name TEXT,
  channel     TEXT NOT NULL,
  address     TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',
  error       TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  sent_at     TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_deliveries_campaign ON deliveries(campaign_id, status);
`);

// ---------- Настройки ----------
const DEFAULT_SETTINGS = {
  dry_run: '1', // тестовый режим: сообщения не отправляются по-настоящему
  email_provider: 'smtp', // smtp | gas | emailjs
  email_from_name: '',
  gas_url: '',
  gas_secret: '',
  emailjs_service_id: '',
  emailjs_template_id: '',
  emailjs_public_key: '',
  emailjs_private_key: '',
  smtp_host: '',
  smtp_port: '587',
  smtp_secure: '0',
  smtp_user: '',
  smtp_pass: '',
  smtp_from: '',
  telegram_token: '',
  vk_token: '',
  vk_api_version: '5.199',
};

const SECRET_KEYS = ['smtp_pass', 'telegram_token', 'vk_token', 'gas_secret', 'emailjs_private_key'];

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const s = { ...DEFAULT_SETTINGS };
  for (const r of rows) s[r.key] = r.value;
  return s;
}

function saveSettings(patch) {
  const stmt = db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const tx = db.transaction((p) => {
    for (const [k, v] of Object.entries(p)) {
      if (!(k in DEFAULT_SETTINGS)) continue;
      // Пустое значение секретного поля = «не менять»
      if (SECRET_KEYS.includes(k) && (v === '' || v == null)) continue;
      stmt.run(k, String(v ?? ''));
    }
  });
  tx(patch);
}

function publicSettings() {
  const s = getSettings();
  const out = { ...s };
  for (const k of SECRET_KEYS) {
    out[k] = '';
    out[k + '_set'] = Boolean(s[k]);
  }
  return out;
}

module.exports = { db, getSettings, saveSettings, publicSettings, SECRET_KEYS };
