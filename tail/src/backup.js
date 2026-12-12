/*
 * Резервная копия базы «Хвоста Рядом».
 *
 *   node src/backup.js              — сделать копию сейчас
 *   node src/backup.js --list       — что уже лежит в каталоге копий
 *
 * Зачем. Аккаунты, переписка и присутствие лежат в одном файле SQLite на
 * постоянном диске (/data/tail.db). Пока копий нет, потеря диска или
 * неудачная миграция означают «данных нет вообще» — а это единственное,
 * что нельзя восстановить из репозитория.
 *
 * Копия снимается через better-sqlite3 backup(), а не копированием файла:
 * база работает в режиме WAL, и `cp tail.db` без -wal/-shm даёт битую копию.
 * backup() делает целостный снимок на лету и не блокирует приложение.
 *
 * Расписание. Внутри процесса сервер вызывает runBackup() раз в сутки
 * (см. server.js), если задан TAIL_BACKUP_DIR. Отдельным запуском этот файл
 * удобен для cron и для проверки руками на сервере.
 *
 * Ротация: храним последние TAIL_BACKUP_KEEP копий (по умолчанию 7) плюс
 * всегда оставляем самую первую — она нужна, если ошибку заметили не сразу.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_KEEP = 7;

/** Каталог копий: TAIL_BACKUP_DIR или <папка базы>/backups. */
function backupDir() {
  if (process.env.TAIL_BACKUP_DIR) return process.env.TAIL_BACKUP_DIR;
  const dbPath = process.env.TAIL_DB_PATH || path.join(__dirname, '..', 'data', 'tail.db');
  return path.join(path.dirname(path.resolve(dbPath)), 'backups');
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Список копий, от старых к новым. */
function listBackups(dir) {
  try {
    return fs.readdirSync(dir)
      .filter((f) => /^tail-\d{8}-\d{6}\.db$/.test(f))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** Удалить старые копии, оставив `keep` последних и самую первую. */
function rotate(dir, keep) {
  const all = listBackups(dir);
  if (all.length <= keep) return [];
  const first = all[0];
  const recent = all.slice(-keep);
  const removed = all.filter((f) => f !== first && !recent.includes(f));
  for (const f of removed) {
    try { fs.unlinkSync(f); } catch { /* не смогли — не повод падать */ }
  }
  return removed;
}

/**
 * Снять копию. Возвращает путь к файлу или null, если копирование не удалось
 * (ошибку логируем сами: и для cron, и для сервера это не критичный путь).
 */
async function runBackup(opts) {
  const o = opts || {};
  const db = o.db || require('./db').db;
  const dir = o.dir || backupDir();
  const keep = Number(o.keep || process.env.TAIL_BACKUP_KEEP || DEFAULT_KEEP);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `tail-${stamp(new Date())}.db`);
    await db.backup(file);
    // 0600: в копии лежат переписка и хеши паролей, читать её должен только владелец
    try { fs.chmodSync(file, 0o600); } catch { /* не на всех ФС работает */ }
    const removed = rotate(dir, Math.max(2, keep));
    const size = fs.existsSync(file) ? Math.round(fs.statSync(file).size / 1024) : 0;
    console.log(`[backup] ${path.basename(file)} · ${size} КБ${removed.length ? ` · удалено старых: ${removed.length}` : ''}`);
    return file;
  } catch (e) {
    console.error('[backup] не удалось снять копию:', e.message);
    return null;
  }
}

module.exports = { runBackup, listBackups, backupDir, rotate, DEFAULT_KEEP };

if (require.main === module) {
  if (process.argv.includes('--list')) {
    const dir = backupDir();
    const all = listBackups(dir);
    console.log(`Каталог копий: ${dir}`);
    if (!all.length) console.log('Копий пока нет');
    for (const f of all) {
      const st = fs.statSync(f);
      console.log(` ${path.basename(f)}  ${Math.round(st.size / 1024)} КБ  ${st.mtime.toISOString()}`);
    }
    process.exit(0);
  }
  runBackup().then((f) => process.exit(f ? 0 : 1));
}
