#!/usr/bin/env node
/* Выдача роли владельца (admin) и сброс пароля — прямо в базе.
 *
 * Зачем отдельный скрипт: роль ставится только в базе, через API её не
 * поднять (это намеренно — иначе первый же вошедший мог бы выдать себе
 * админку). На хостинге с постоянным хранилищем (Amvera, /data/tail.db)
 * терминала обычно нет, поэтому кроме файла базы поддерживается режим
 * «по секрету из окружения»: те же действия выполняет сам сервер при
 * старте, если задана переменная TAIL_ADMIN_SETUP.
 *
 * Запуск (локально или там, где есть shell):
 *   node tail/scripts/grant-admin.js --nick anya
 *   node tail/scripts/grant-admin.js --nick anya --password 'новыйпароль' --revoke
 *   node tail/scripts/grant-admin.js --list
 *   node tail/scripts/grant-admin.js --nick anya --db /data/tail.db
 *
 * Путь к базе берётся из --db, иначе из TAIL_DB_PATH, иначе tail/data/tail.db.
 * Пароль печатается один раз: в базе лежит только хеш.
 */
'use strict';

const path = require('path');
const { execFileSync } = require('child_process');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const dbPath = path.resolve(
  String(arg('db', '') || '') ||
  process.env.TAIL_DB_PATH ||
  path.join(__dirname, '..', 'data', 'tail.db'),
);

if (arg('db-only-path', false)) {
  // служебный режим для проверок: просто сказать, какой файл выбран
  console.log(dbPath);
  process.exit(0);
}

let Database;
try {
  Database = require('better-sqlite3');
} catch (e) {
  console.error('Нет модуля better-sqlite3. Запустите из папки tail, где стоит npm install.');
  process.exit(3);
}

if (!require('fs').existsSync(dbPath)) {
  console.error('Файл базы не найден: ' + dbPath);
  console.error('Укажите путь: node tail/scripts/grant-admin.js --nick anya --db /data/tail.db');
  process.exit(2);
}

const db = new Database(dbPath);

/* Модули приложения подключаем после выбора базы: auth не зависит от базы,
   но читать её раньше проверки существования файла незачем. */
const A = require('../src/auth');

if (arg('list', false)) {
  const rows = db.prepare('SELECT nick, role, created_at, last_seen_at FROM owners ORDER BY id').all();
  if (!rows.length) {
    console.log('В базе пока нет аккаунтов.');
    process.exit(0);
  }
  rows.forEach((r) => {
    const mark = r.role === 'admin' ? ' ← владелец' : '';
    console.log(`${r.nick.padEnd(20)} ${String(r.role).padEnd(6)} ${String(r.created_at || '').slice(0, 10)}${mark}`);
  });
  process.exit(0);
}

const nick = String(arg('nick', '') || '').trim().toLowerCase();
if (!nick) {
  console.error('Укажите ник: node tail/scripts/grant-admin.js --nick anya');
  process.exit(1);
}

const owner = db.prepare('SELECT id, nick, role FROM owners WHERE nick = ? COLLATE NOCASE').get(nick);
if (!owner) {
  console.error(`Аккаунта «${nick}» в базе нет. Сначала зарегистрируйтесь в приложении, потом запустите этот скрипт.`);
  process.exit(4);
}

const role = arg('revoke', false) ? 'user' : null;
if (role) {
  db.prepare('UPDATE owners SET role = ? WHERE id = ?').run(role, owner.id);
  console.log(`Ник «${owner.nick}» больше не владелец: role = 'user'.`);
}

const password = arg('password', '');
if (typeof password === 'string' && password) {
  if (password.length < 8) {
    console.error('Пароль короче 8 символов — такой не примет и приложение.');
    process.exit(1);
  }
  db.prepare('UPDATE owners SET password_hash = ? WHERE id = ?').run(A.hashPassword(password), owner.id);
  // смена пароля закрывает все прежние сессии — как и в самом приложении
  db.prepare('DELETE FROM sessions WHERE owner_id = ?').run(owner.id);
  console.log(`Пароль для «${owner.nick}» заменён. Все старые сессии закрыты.`);
}

if (!role) {
  db.prepare("UPDATE owners SET role = 'admin' WHERE id = ?").run(owner.id);
  console.log(`Ник «${owner.nick}» теперь владелец (role = 'admin').`);
  console.log('Откройте /admin.html в приложении — ссылка «Панель владельца» появится в аккаунте.');
}

process.exit(0);
