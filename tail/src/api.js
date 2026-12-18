/*
 * REST API «Хвост Рядом»: /api/tail/*
 *
 * Что умеет:
 *   POST /auth/register  — учётка (ник + пароль), сразу создаёт первого питомца;
 *                          возвращает код восстановления (показывается один раз)
 *   POST /auth/login     — вход по нику, HttpOnly-cookie сессии
 *   POST /auth/recover   — восстановление по коду: новый пароль и новый код
 *   POST /auth/logout    — выход
 *   GET  /me             — аккаунт + питомцы
 *   POST /pets           — добавить питомца
 *   PATCH /pets/:id      — правка профиля питомца (в т.ч. возраст, вес, особенности, здоровье)
 *   DELETE /pets/:id     — удалить питомца
 *   POST /presence       — «открыт к компании» на N минут (в зоне ~200 м)
 *   DELETE /presence     — скрыть статус
 *   GET  /nearby         — кто гуляет в соседних зонах (аватар, порода, минуты)
 *   GET  /threads        — список переписок с последним сообщением
 *   POST /threads        — начать переписку с питомцем соседа
 *   GET  /threads/:id    — сообщения (с ?after=id — только новые)
 *   POST /threads/:id/read — отметка прочтения (для значка и пуша)
 *   GET  /inbox          — счётчики непрочитанных для значка и уведомлений
 *   POST /threads/:id/messages — отправить текст или стикер
 *   POST /report         — жалоба на переписку/питомца
 *   POST /block          — заблокировать питомца
 *
 * Приватность: точные координаты на сервер не приходят; хранится только
 * ячейка сетки ~240 м и срок действия статуса. Почту и телефон не запрашиваем:
 * логин — придуманный ник, восстановление — по одноразовому коду, который
 * хранится только как хеш. Ответ на вход не различает «нет такого ника» и
 * «неверный пароль».
 */
const express = require('express');
const crypto = require('crypto');
const { db } = require('./db');
const A = require('./auth');
const { createPush, pushText } = require('./push');
const { createGeocode } = require('./geo');
const { createOsm } = require('./osm');
const mail = require('./mail');

const MAX_MESSAGE = 200;
/* Сколько часов живёт метка опасности: интерфейс обещает 72 («скрывается
   через 72 ч»), и purge() должен убирать её ровно тогда же. */
const HAZARD_TTL_H = 72;
const CONSENT_VERSION = process.env.TAIL_CONSENT_VERSION || '2026-12-13';

/* Рассылка владельца: пауза между отправками и предел длины текста.
   Пауза нужна не «для порядка»: у push-сервисов есть лимиты на частоту, и
   серия рассылок подряд приводит к отказам в доставке у всех сразу. */
const BROADCAST_MIN_INTERVAL_SEC = Number(process.env.TAIL_BROADCAST_INTERVAL_SEC) || 600;
const BROADCAST_MAX_CHARS = 160;
const NEARBY_ZONES = 1; // показываем соседей в пределах ±1 ячейки (~400 м)

/* ---------- подготовленные запросы ---------- */
const q = {
  ownerByNick: db.prepare('SELECT * FROM owners WHERE nick = ? COLLATE NOCASE'),
  ownerById: db.prepare('SELECT * FROM owners WHERE id = ?'),
  ownerByEmail: db.prepare('SELECT * FROM owners WHERE email = lower(?)'),
  setProfile: db.prepare('UPDATE owners SET name = ?, email = ? WHERE id = ?'),
  setChatAlias: db.prepare('UPDATE pets SET chat_alias = ? WHERE id = ?'),
  // сброс по почте: токен в базе — хеш, ссылка живёт часом и срабатывает раз
  createReset: db.prepare('INSERT INTO password_resets (token_hash, owner_id, expires_at) VALUES (?, ?, ?)'),
  resetByHash: db.prepare('SELECT * FROM password_resets WHERE token_hash = ?'),
  useReset: db.prepare("UPDATE password_resets SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE token_hash = ? AND used_at IS NULL"),
  dropResetsOf: db.prepare('DELETE FROM password_resets WHERE owner_id = ?'),
  purgeResets: db.prepare("DELETE FROM password_resets WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
  // личное название группы: своё у каждого участника, чужое не переименовывает
  setGroupAlias: db.prepare(`INSERT INTO chat_group_alias (owner_id, group_id, title) VALUES (?, ?, ?)
    ON CONFLICT(owner_id, group_id) DO UPDATE SET title = excluded.title,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`),
  dropGroupAlias: db.prepare('DELETE FROM chat_group_alias WHERE owner_id = ? AND group_id = ?'),
  groupAliasOf: db.prepare('SELECT title FROM chat_group_alias WHERE owner_id = ? AND group_id = ?'),
  groupAliases: db.prepare('SELECT group_id, title FROM chat_group_alias WHERE owner_id = ?'),
  // создатель переименовал группу для всех: личные названия участников устарели
  dropGroupAliasesOf: db.prepare('DELETE FROM chat_group_alias WHERE group_id = ?'),
  // опасности: место хранится центром зоны, автор — только для правил
  hazardsInZones: db.prepare(`SELECT * FROM hazards
    WHERE zone_lat BETWEEN ? AND ? AND zone_lng BETWEEN ? AND ?
      AND created_at > ? ORDER BY confirms DESC, id DESC LIMIT 200`),
  hazardById: db.prepare('SELECT * FROM hazards WHERE id = ?'),
  // «такая же опасность рядом»: раньше сравнивали точное совпадение центра
  // зоны, теперь место ставит человек — поэтому сравниваем в пределах ~60 м
  hazardSame: db.prepare(`SELECT * FROM hazards
    WHERE type = ? AND zone_lat BETWEEN ? AND ? AND zone_lng BETWEEN ? AND ?
      AND created_at > ? ORDER BY id DESC LIMIT 1`),
  addHazard: db.prepare('INSERT INTO hazards (type, zone_lat, zone_lng, exact_pos, comment, owner_id) VALUES (?, ?, ?, ?, ?, ?)'),
  confirmHazard: db.prepare('UPDATE hazards SET confirms = confirms + 1 WHERE id = ?'),
  hazardConfirmOf: db.prepare('SELECT 1 FROM hazard_confirms WHERE hazard_id = ? AND owner_id = ?'),
  addHazardConfirm: db.prepare('INSERT OR IGNORE INTO hazard_confirms (hazard_id, owner_id) VALUES (?, ?)'),
  addHazardReport: db.prepare('INSERT INTO hazard_reports (hazard_id, owner_id, reason) VALUES (?, ?, ?)'),
  purgeHazards: db.prepare('DELETE FROM hazards WHERE created_at < ?'),
  myHazards: db.prepare('SELECT * FROM hazards WHERE owner_id = ? ORDER BY id DESC'),
  // модерация: снять метку вместе с её жалобами и подтверждениями
  dropHazard: db.prepare('DELETE FROM hazards WHERE id = ?'),
  dropHazardReportsOf: db.prepare('DELETE FROM hazard_reports WHERE hazard_id = ?'),
  adminHazardReports: db.prepare(`SELECT hr.id, hr.reason, hr.created_at, hr.hazard_id,
      o.nick AS reporter_nick,
      h.type, h.zone_lat, h.zone_lng, h.comment, h.created_at AS hazard_at, h.confirms,
      (SELECT COUNT(*) FROM hazard_reports x WHERE x.hazard_id = hr.hazard_id) AS same_hazard
    FROM hazard_reports hr
    JOIN owners o ON o.id = hr.owner_id
    JOIN hazards h ON h.id = hr.hazard_id
    ORDER BY hr.id DESC LIMIT :limit`),
  hazardReportsOf: db.prepare('SELECT id, reason, owner_id FROM hazard_reports WHERE hazard_id = ?'),
  hazardReportOf: db.prepare('SELECT 1 FROM hazard_reports WHERE hazard_id = ? AND owner_id = ?'),
  purgeHazardReports: db.prepare('DELETE FROM hazard_reports WHERE created_at < ?'),
  createOwner: db.prepare('INSERT INTO owners (nick, password_hash, recovery_hash, consent_at) VALUES (?, ?, ?, CASE WHEN ? = 1 THEN strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') END)'),
  touchOwner: db.prepare("UPDATE owners SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?"),

  createSession: db.prepare('INSERT INTO sessions (token, owner_id, last_seen_at, expires_at) VALUES (?, ?, ?, ?)'),
  session: db.prepare('SELECT * FROM sessions WHERE token = ?'),
  dropSession: db.prepare('DELETE FROM sessions WHERE token = ?'),
  dropAllSessions: db.prepare('DELETE FROM sessions WHERE owner_id = ?'),
  // «Мои устройства»: список без самого токена — по нему нельзя войти
  sessionsOf: db.prepare(`SELECT id, created_at, last_seen_at, expires_at
    FROM sessions WHERE owner_id = ? ORDER BY COALESCE(last_seen_at, created_at) DESC`),
  dropSessionOf: db.prepare('DELETE FROM sessions WHERE id = ? AND owner_id = ?'),
  dropOtherSessions: db.prepare('DELETE FROM sessions WHERE owner_id = ? AND token <> ?'),
  touchSession: db.prepare("UPDATE sessions SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE token = ?"),
  setPassword: db.prepare('UPDATE owners SET password_hash = ?, recovery_hash = ? WHERE id = ?'),
  // настройка владельца из окружения: пароль без смены кода восстановления и роль
  setPasswordOnly: db.prepare('UPDATE owners SET password_hash = ? WHERE id = ?'),
  setRole: db.prepare('UPDATE owners SET role = ? WHERE id = ?'),
  cleanSessions: db.prepare("DELETE FROM sessions WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now')"),

  petsOf: db.prepare('SELECT * FROM pets WHERE owner_id = ? ORDER BY id'),
  petById: db.prepare('SELECT * FROM pets WHERE id = ?'),
  createPet: db.prepare(`INSERT INTO pets
    (owner_id, name, breed, gender, avatar, color, note_public, age, weight, note_private, health_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  updatePet: db.prepare(`UPDATE pets SET
    name = ?, breed = ?, gender = ?, avatar = ?, note_public = ?,
    age = ?, weight = ?, note_private = ?, health_json = ?, chat_alias = ?
    WHERE id = ?`),

  upsertPresence: db.prepare(`
    INSERT INTO presence (pet_id, owner_id, zone_lat, zone_lng, until, duration)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(pet_id) DO UPDATE SET
      zone_lat = excluded.zone_lat, zone_lng = excluded.zone_lng,
      until = excluded.until, duration = excluded.duration,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`),
  dropPresence: db.prepare('DELETE FROM presence WHERE pet_id = ?'),
  presenceOf: db.prepare('SELECT * FROM presence WHERE pet_id = ?'),
  openPresenceOfOwner: db.prepare(`SELECT * FROM presence p JOIN pets ON pets.id = p.pet_id
    WHERE pets.owner_id = ? AND p.until > strftime('%Y-%m-%dT%H:%M:%fZ','now')
    ORDER BY p.until DESC LIMIT 1`),
  presenceInZones: db.prepare(`
    SELECT p.*, pets.name, pets.breed, pets.avatar, pets.color, pets.note_public, pets.owner_id AS pet_owner
    FROM presence p JOIN pets ON pets.id = p.pet_id
    WHERE p.until > strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND p.zone_lat BETWEEN ? AND ? AND p.zone_lng BETWEEN ? AND ?
      AND p.owner_id != ?`),

  threadById: db.prepare('SELECT * FROM threads WHERE id = ?'),
  threadByPets: db.prepare('SELECT * FROM threads WHERE pet_a = ? AND pet_b = ?'),
  createThread: db.prepare('INSERT INTO threads (pet_a, pet_b) VALUES (?, ?)'),
  threadsOfPet: db.prepare(`
    SELECT t.* FROM threads t WHERE t.pet_a IN (SELECT id FROM pets WHERE owner_id = ?)
       OR t.pet_b IN (SELECT id FROM pets WHERE owner_id = ?)`),

  messages: db.prepare('SELECT * FROM messages WHERE thread_id = ? AND id > ? ORDER BY id LIMIT 200'),
  // история вверх: сообщения старше курсора, отдаём по возрастанию id
  messagesBefore: db.prepare(`SELECT * FROM messages WHERE thread_id = ? AND id < ?
    ORDER BY id DESC LIMIT ?`),
  firstMessage: db.prepare('SELECT id FROM messages WHERE thread_id = ? ORDER BY id LIMIT 1'),
  lastMessage: db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1'),
  addMessage: db.prepare('INSERT INTO messages (thread_id, from_pet, text, sticker, sender_as, sender_name) VALUES (?, ?, ?, ?, ?, ?)'),

  /* групповые чаты */
  groupById: db.prepare('SELECT * FROM chat_groups WHERE id = ?'),
  createGroup: db.prepare('INSERT INTO chat_groups (title, owner_id) VALUES (?, ?)'),
  renameGroup: db.prepare('UPDATE chat_groups SET title = ? WHERE id = ?'),
  deleteGroup: db.prepare('DELETE FROM chat_groups WHERE id = ?'),
  groupsOf: db.prepare(`SELECT g.* FROM chat_groups g
    JOIN chat_group_members m ON m.group_id = g.id
    WHERE m.owner_id = ?`),
  addGroupMember: db.prepare('INSERT OR IGNORE INTO chat_group_members (group_id, owner_id) VALUES (?, ?)'),
  dropGroupMember: db.prepare('DELETE FROM chat_group_members WHERE group_id = ? AND owner_id = ?'),
  groupMembers: db.prepare('SELECT owner_id, joined_at FROM chat_group_members WHERE group_id = ? ORDER BY joined_at, owner_id'),
  isGroupMember: db.prepare('SELECT 1 FROM chat_group_members WHERE group_id = ? AND owner_id = ?'),
  groupMessages: db.prepare('SELECT * FROM chat_group_messages WHERE group_id = ? AND id > ? ORDER BY id LIMIT 200'),
  groupMessagesBefore: db.prepare(`SELECT * FROM chat_group_messages WHERE group_id = ? AND id < ?
    ORDER BY id DESC LIMIT ?`),
  firstGroupMessage: db.prepare('SELECT id FROM chat_group_messages WHERE group_id = ? ORDER BY id LIMIT 1'),
  lastGroupMessage: db.prepare('SELECT * FROM chat_group_messages WHERE group_id = ? ORDER BY id DESC LIMIT 1'),
  addGroupMessage: db.prepare('INSERT INTO chat_group_messages (group_id, from_owner, from_pet, text, sticker, sender_as, sender_name) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  dropGroupMessages: db.prepare('DELETE FROM chat_group_messages WHERE group_id = ?'),

  addReport: db.prepare('INSERT INTO reports (owner_id, thread_id, pet_id, reason) VALUES (?, ?, ?, ?)'),
  block: db.prepare('INSERT OR IGNORE INTO blocks (owner_id, blocked_pet) VALUES (?, ?)'),
  blockOwner: db.prepare('INSERT OR IGNORE INTO blocks (owner_id, blocked_owner) VALUES (?, ?)'),
  unblockOwner: db.prepare('DELETE FROM blocks WHERE owner_id = ? AND blocked_owner = ?'),
  blockedOwners: db.prepare('SELECT blocked_owner FROM blocks WHERE owner_id = ? AND blocked_owner IS NOT NULL'),
  blocksMe: db.prepare('SELECT 1 FROM blocks WHERE owner_id = ? AND blocked_owner = ?'),
  blockedByOther: db.prepare('SELECT 1 FROM blocks WHERE owner_id = ? AND blocked_pet = ?'),

  /* друзья: одна строка на пару, owner_a < owner_b */
  friendById: db.prepare('SELECT * FROM friendships WHERE owner_a = @lo AND owner_b = @hi'),
  addFriend: db.prepare(`INSERT INTO friendships (owner_a, owner_b, status, requested_by)
    VALUES (@lo, @hi, 'pending', @me)`),
  acceptFriend: db.prepare("UPDATE friendships SET status = 'accepted', accepted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE owner_a = @lo AND owner_b = @hi"),
  dropFriend: db.prepare('DELETE FROM friendships WHERE owner_a = @lo AND owner_b = @hi'),
  friendsOf: db.prepare(`SELECT * FROM friendships
    WHERE (owner_a = @me OR owner_b = @me) AND status = 'accepted'`),
  pendingFor: db.prepare("SELECT * FROM friendships WHERE status = 'pending' AND requested_by != @me AND (owner_a = @me OR owner_b = @me)"),
  pendingAbout: db.prepare("SELECT * FROM friendships WHERE status = 'pending' AND requested_by = ?"),
  ownerByNickExact: db.prepare('SELECT * FROM owners WHERE nick = ? COLLATE NOCASE'),
  // поиск не фильтрует приватность: скрытые профили всё равно должны
  // находиться своими друзьями (проверка — в visibleTo)
  searchOwners: db.prepare(`SELECT id, nick, privacy FROM owners
    WHERE nick LIKE ? ESCAPE '\\' AND id != ? ORDER BY nick LIMIT 40`),
  setPrivacy: db.prepare('UPDATE owners SET privacy = ? WHERE id = ?'),

  /* пуш-подписки */
  addSub: db.prepare(`INSERT INTO push_subs (owner_id, endpoint, p256dh, auth, ua) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET owner_id = excluded.owner_id, p256dh = excluded.p256dh, auth = excluded.auth, ua = excluded.ua`),
  subsOf: db.prepare('SELECT * FROM push_subs WHERE owner_id = ?'),
  dropSub: db.prepare('DELETE FROM push_subs WHERE endpoint = ?'),
  dropSubsOf: db.prepare('DELETE FROM push_subs WHERE owner_id = ?'),

  setConsent: db.prepare("UPDATE owners SET consent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), consent_ver = ? WHERE id = ?"),
  requestDelete: db.prepare("UPDATE owners SET delete_requested_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?"),
  cancelDelete: db.prepare('UPDATE owners SET delete_requested_at = NULL WHERE id = ?'),
  deleteOwner: db.prepare('DELETE FROM owners WHERE id = ?'),
  expireDeletions: db.prepare("DELETE FROM owners WHERE delete_requested_at IS NOT NULL AND delete_requested_at < ?"),
  myThreads: db.prepare(`
    SELECT t.id FROM threads t
    WHERE t.pet_a IN (SELECT id FROM pets WHERE owner_id = ?)
       OR t.pet_b IN (SELECT id FROM pets WHERE owner_id = ?)`),
  threadMessages: db.prepare('SELECT id, from_pet, text, sticker, created_at FROM messages WHERE thread_id = ? ORDER BY id'),
  myReports: db.prepare('SELECT reason, thread_id, pet_id, created_at FROM reports WHERE owner_id = ? ORDER BY id'),

  // непрочитанные в группах: сообщения не от меня новее моей отметки прочтения
  unreadGroups: db.prepare(`SELECT g.id AS group_id, COUNT(*) AS n, MAX(m.id) AS last_id
    FROM chat_group_messages m
    JOIN chat_groups g ON g.id = m.group_id
    JOIN chat_group_members mem ON mem.group_id = g.id AND mem.owner_id = @owner
    LEFT JOIN chat_group_reads r ON r.group_id = g.id AND r.owner_id = @owner
    WHERE m.from_owner != @owner
      AND m.id > COALESCE(r.last_id, 0)
    GROUP BY g.id`),
  markGroupRead: db.prepare(`INSERT INTO chat_group_reads (owner_id, group_id, last_id) VALUES (?, ?, ?)
    ON CONFLICT(owner_id, group_id) DO UPDATE SET last_id = excluded.last_id,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`),
  purgeGroupMessages: db.prepare('DELETE FROM chat_group_messages WHERE created_at < ?'),
  // «не беспокоить»: NULL в until — бессрочно, иначе до указанного времени
  muteGroup: db.prepare('INSERT OR REPLACE INTO chat_group_mutes (owner_id, group_id, until) VALUES (?, ?, ?)'),
  unmuteGroup: db.prepare('DELETE FROM chat_group_mutes WHERE owner_id = ? AND group_id = ?'),
  muteOfGroup: db.prepare('SELECT * FROM chat_group_mutes WHERE owner_id = ? AND group_id = ?'),
  mutesOfOwner: db.prepare('SELECT * FROM chat_group_mutes WHERE owner_id = ?'),
  // приглашения: в базе только хэш токена и срок жизни
  createInvite: db.prepare(`INSERT INTO chat_invites (token_hash, group_id, created_by, expires_at, max_uses)
    VALUES (?, ?, ?, ?, ?)`),
  inviteByHash: db.prepare('SELECT * FROM chat_invites WHERE token_hash = ?'),
  invitesOfGroup: db.prepare('SELECT * FROM chat_invites WHERE group_id = ? ORDER BY created_at'),
  bumpInviteUse: db.prepare('UPDATE chat_invites SET uses = uses + 1 WHERE token_hash = ?'),
  dropInvitesOfGroup: db.prepare('DELETE FROM chat_invites WHERE group_id = ?'),
  purgeInvites: db.prepare('DELETE FROM chat_invites WHERE expires_at < ?'),
  // скрытое из списка: kind = 'group' | 'thread'
  hideChat: db.prepare('INSERT OR REPLACE INTO chat_hidden (owner_id, kind, ref_id) VALUES (?, ?, ?)'),
  unhideChat: db.prepare('DELETE FROM chat_hidden WHERE owner_id = ? AND kind = ? AND ref_id = ?'),
  hiddenOfOwner: db.prepare('SELECT * FROM chat_hidden WHERE owner_id = ?'),
  // непрочитанные: сообщения не от меня новее моей отметки прочтения в этом диалоге
  unreadByThread: db.prepare(`SELECT m.thread_id AS thread_id, COUNT(*) AS n, MAX(m.id) AS last_id
    FROM messages m
    JOIN threads t ON t.id = m.thread_id
    LEFT JOIN reads r ON r.thread_id = m.thread_id AND r.owner_id = ?
    WHERE (t.pet_a IN (SELECT id FROM pets WHERE owner_id = @owner)
        OR t.pet_b IN (SELECT id FROM pets WHERE owner_id = @owner))
      AND m.from_pet IN (SELECT id FROM pets WHERE owner_id != @owner)
      AND m.id > COALESCE(r.last_id, 0)
    GROUP BY m.thread_id`),
  markRead: db.prepare(`INSERT INTO reads (owner_id, thread_id, last_id) VALUES (?, ?, ?)
    ON CONFLICT(owner_id, thread_id) DO UPDATE SET
      last_id = MAX(last_id, excluded.last_id),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`),

  /* --- панель владельца (/admin): только чтение, без текстов переписки --- */
  adminTotals: db.prepare(`SELECT
      (SELECT COUNT(*) FROM owners) AS owners,
      (SELECT COUNT(*) FROM owners WHERE delete_requested_at IS NOT NULL) AS owners_deleting,
      (SELECT COUNT(*) FROM pets) AS pets,
      (SELECT COUNT(*) FROM threads) AS threads,
      (SELECT COUNT(*) FROM messages) AS messages,
      (SELECT COUNT(*) FROM reports) AS reports,
      (SELECT COUNT(*) FROM reports WHERE resolved_at IS NULL) AS reports_open,
      (SELECT COUNT(*) FROM blocks) AS blocks,
      (SELECT COUNT(*) FROM presence WHERE until > strftime('%Y-%m-%dT%H:%M:%fZ','now')) AS online`),
  adminRegistrations: db.prepare(`SELECT id, nick, created_at, last_seen_at, delete_requested_at, (role = 'admin') AS admin,
      (SELECT COUNT(*) FROM pets p WHERE p.owner_id = owners.id) AS pets
    FROM owners ORDER BY id DESC LIMIT ?`),
  adminRegistrationsByDay: db.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n
    FROM owners WHERE created_at >= ? GROUP BY day ORDER BY day`),
  adminThreads: db.prepare(`SELECT t.id, t.created_at,
      (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS messages,
      (SELECT MAX(m.id) FROM messages m WHERE m.thread_id = t.id) AS last_id,
      (SELECT m.created_at FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_at,
      pa.name AS pet_a_name, pb.name AS pet_b_name,
      oa.nick AS owner_a_nick, ob.nick AS owner_b_nick
    FROM threads t
    JOIN pets pa ON pa.id = t.pet_a JOIN pets pb ON pb.id = t.pet_b
    JOIN owners oa ON oa.id = pa.owner_id JOIN owners ob ON ob.id = pb.owner_id
    WHERE (:kind = 'all' OR (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) > 0)
    ORDER BY COALESCE(last_at, t.created_at) DESC LIMIT :limit`),
  adminReports: db.prepare(`SELECT r.id, r.reason, r.thread_id, r.created_at, r.resolved_at,
      o.nick AS reporter_nick,
      (SELECT COUNT(*) FROM messages m WHERE m.thread_id = r.thread_id) AS thread_messages,
      (SELECT MAX(m.id) FROM messages m WHERE m.thread_id = r.thread_id) AS thread_last_id,
      (SELECT p.name FROM pets p WHERE p.id = r.pet_id) AS pet_name,
      (SELECT COUNT(*) FROM reports r2 WHERE r2.thread_id = r.thread_id) AS same_thread
    FROM reports r JOIN owners o ON o.id = r.owner_id
    WHERE (:onlyOpen = 0 OR r.resolved_at IS NULL)
    ORDER BY r.id DESC LIMIT :limit`),
  adminBlocks: db.prepare(`SELECT b.created_at, o.nick AS owner_nick,
      p.name AS pet_name, ob.nick AS blocked_owner_nick
    FROM blocks b
    JOIN owners o ON o.id = b.owner_id
    LEFT JOIN pets p ON p.id = b.blocked_pet
    LEFT JOIN owners ob ON ob.id = COALESCE(b.blocked_owner, (SELECT owner_id FROM pets WHERE id = b.blocked_pet))
    ORDER BY b.created_at DESC LIMIT ?`),

  /* ---- панель владельца: активность и состояние базы ---- */

  // Активность по дням: регистрации, сообщения, входы. Считаем по датам в ISO,
  // потому что все времена в базе хранятся в UTC-строках.
  adminMessagesByDay: db.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n
    FROM messages WHERE created_at >= ? GROUP BY day ORDER BY day`),
  adminLoginsByDay: db.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n
    FROM sessions WHERE created_at >= ? GROUP BY day ORDER BY day`),

  // «Живые» и «спящие» аккаунты: сколько людей заходило за последние N дней.
  adminActiveOwners: db.prepare(`SELECT
      (SELECT COUNT(*) FROM owners WHERE last_seen_at >= ?) AS active,
      (SELECT COUNT(*) FROM owners WHERE last_seen_at IS NULL) AS never`),

  // Разбивка по «свежести» последнего визита — 1 / 7 / 30 дней и «спят»
  adminSeenBuckets: db.prepare(`SELECT
      (SELECT COUNT(*) FROM owners WHERE last_seen_at >= :d1) AS d1,
      (SELECT COUNT(*) FROM owners WHERE last_seen_at >= :d7) AS d7,
      (SELECT COUNT(*) FROM owners WHERE last_seen_at >= :d30) AS d30,
      (SELECT COUNT(*) FROM owners WHERE last_seen_at IS NULL OR last_seen_at < :d30) AS older,
      (SELECT COUNT(*) FROM owners) AS total`),

  // Согласие на обработку ПДн: сколько аккаунтов без него (152-ФЗ)
  adminConsent: db.prepare(`SELECT
      (SELECT COUNT(*) FROM owners WHERE consent_at IS NULL) AS missing,
      (SELECT COUNT(*) FROM owners) AS total`),

  // Устройства с пушами: сколько аккаунтов реально можно разбудить
  adminPushStats: db.prepare(`SELECT
      (SELECT COUNT(*) FROM push_subs) AS devices,
      (SELECT COUNT(DISTINCT owner_id) FROM push_subs) AS owners,
      (SELECT COUNT(*) FROM push_subs WHERE fails > 0) AS failing,
      (SELECT COUNT(*) FROM push_subs WHERE last_ok_at >= ?) AS ok_recent`),

  // Надёжность доставки пушей за окно — по журналу рассылок
  adminBroadcastStats: db.prepare(`SELECT
      COUNT(*) AS total,
      COALESCE(SUM(sent_ok), 0) AS ok,
      COALESCE(SUM(sent_fail), 0) AS fail,
      MAX(created_at) AS last_at
    FROM admin_broadcasts WHERE created_at >= ?`),

  adminSubsAll: db.prepare('SELECT id, owner_id, endpoint, p256dh, auth FROM push_subs'),
  adminSubsOfAudience: db.prepare(`SELECT s.id, s.owner_id, s.endpoint, s.p256dh, s.auth
    FROM push_subs s JOIN owners o ON o.id = s.owner_id
    WHERE (:audience = 'all' OR (:audience = 'active7' AND o.last_seen_at >= :since))
    ORDER BY s.owner_id`),
  // Получатели рассылки «как их видит владелец»: по одному нику с числом
  // устройств и признаками (активность, согласие). Именно этот список
  // отмечают чекбоксами в панели — «на какие ники уйдёт».
  adminBroadcastRecipients: db.prepare(`SELECT o.id, o.nick, o.privacy,
      o.last_seen_at, o.created_at,
      (o.consent_at IS NULL) AS no_consent,
      (o.delete_requested_at IS NOT NULL) AS deleting,
      COUNT(s.id) AS devices,
      MAX(s.last_ok_at) AS last_ok_at
    FROM owners o JOIN push_subs s ON s.owner_id = o.id
    WHERE (:filter = 'all'
        OR (:filter = 'active7' AND o.last_seen_at >= :since)
        OR (:filter = 'silent' AND o.last_seen_at IS NULL)
        OR (:filter = 'friends' AND o.privacy = 'friends'))
      AND (:q = '' OR o.nick LIKE :like)
    GROUP BY o.id
    ORDER BY o.nick COLLATE NOCASE`),
  // Подписки конкретных аккаунтов: отправляем ровно тем, кого отметили.
  adminSubsForOwners: (ids) => {
    if (!ids.length) return [];
    const marks = ids.map(() => '?').join(',');
    return db.prepare(`SELECT id, owner_id, endpoint, p256dh, auth FROM push_subs
      WHERE owner_id IN (${marks})`).all(...ids);
  },

  // Кто ни разу не заходил после регистрации — типичная «мёртвая» регистрация
  adminSilentOwners: db.prepare(`SELECT COUNT(*) AS n FROM owners WHERE last_seen_at IS NULL`),

  adminOwnersList: db.prepare(`SELECT id, nick, role, privacy,
      created_at, last_seen_at, delete_requested_at,
      (consent_at IS NULL) AS no_consent,
      (SELECT COUNT(*) FROM pets p WHERE p.owner_id = owners.id) AS pets,
      (SELECT COUNT(*) FROM push_subs s WHERE s.owner_id = owners.id) AS push_devices
    FROM owners
    WHERE (:q = '' OR nick LIKE :like)
      AND (:filter = 'all'
        OR (:filter = 'active7' AND last_seen_at >= :since)
        OR (:filter = 'silent' AND last_seen_at IS NULL)
        OR (:filter = 'push' AND EXISTS (SELECT 1 FROM push_subs s WHERE s.owner_id = owners.id))
        OR (:filter = 'nopush' AND NOT EXISTS (SELECT 1 FROM push_subs s WHERE s.owner_id = owners.id))
        OR (:filter = 'noconsent' AND consent_at IS NULL)
        OR (:filter = 'deleting' AND delete_requested_at IS NOT NULL))
    ORDER BY id DESC LIMIT :limit OFFSET :offset`),
  adminOwnersCount: db.prepare(`SELECT COUNT(*) AS n FROM owners
    WHERE (:q = '' OR nick LIKE :like)
      AND (:filter = 'all'
        OR (:filter = 'active7' AND last_seen_at >= :since)
        OR (:filter = 'silent' AND last_seen_at IS NULL)
        OR (:filter = 'push' AND EXISTS (SELECT 1 FROM push_subs s WHERE s.owner_id = owners.id))
        OR (:filter = 'nopush' AND NOT EXISTS (SELECT 1 FROM push_subs s WHERE s.owner_id = owners.id))
        OR (:filter = 'noconsent' AND consent_at IS NULL)
        OR (:filter = 'deleting' AND delete_requested_at IS NOT NULL))`),

  adminOwnerById: db.prepare(`SELECT o.id, o.nick, o.role, o.privacy,
      o.created_at, o.last_seen_at, o.consent_at, o.consent_ver, o.delete_requested_at,
      (o.consent_at IS NULL) AS no_consent,
      (SELECT COUNT(*) FROM pets p WHERE p.owner_id = o.id) AS pets,
      (SELECT COUNT(*) FROM push_subs s WHERE s.owner_id = o.id) AS push_devices,
      (SELECT COUNT(*) FROM sessions s WHERE s.owner_id = o.id) AS sessions,
      (SELECT COUNT(*) FROM messages m JOIN threads t ON t.id = m.thread_id
         JOIN pets p ON p.id IN (t.pet_a, t.pet_b)
        WHERE p.owner_id = o.id) AS messages,
      (SELECT MAX(m.created_at) FROM messages m JOIN threads t ON t.id = m.thread_id
         JOIN pets p ON p.id IN (t.pet_a, t.pet_b)
        WHERE p.owner_id = o.id) AS last_message_at,
      (SELECT COUNT(*) FROM reports r WHERE r.owner_id = o.id) AS reports_made,
      (SELECT COUNT(*) FROM reports r JOIN pets p ON p.id = r.pet_id
        WHERE p.owner_id = o.id) AS reports_against
    FROM owners o WHERE o.id = ?`),
  adminPetsOf: db.prepare('SELECT id, name, breed, avatar, gender, age, weight, note_public FROM pets WHERE owner_id = ? ORDER BY id'),
  adminThreadsOf: db.prepare(`SELECT t.id, t.created_at,
      (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS messages,
      (SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = t.id) AS last_at,
      CASE WHEN pa.owner_id = :owner THEN pb.name ELSE pa.name END AS peer_pet,
      CASE WHEN pa.owner_id = :owner THEN ob.nick ELSE oa.nick END AS peer_nick
    FROM threads t
    JOIN pets pa ON pa.id = t.pet_a JOIN pets pb ON pb.id = t.pet_b
    JOIN owners oa ON oa.id = pa.owner_id JOIN owners ob ON ob.id = pb.owner_id
    WHERE pa.owner_id = :owner OR pb.owner_id = :owner
    ORDER BY COALESCE(last_at, t.created_at) DESC LIMIT 20`),

  adminResolveReport: db.prepare(`UPDATE reports
    SET resolved_at = COALESCE(resolved_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')), resolved_note = ?
    WHERE id = ?`),
  adminUnresolveReport: db.prepare('UPDATE reports SET resolved_at = NULL, resolved_note = NULL WHERE id = ?'),
  adminReportById: db.prepare('SELECT * FROM reports WHERE id = ?'),

  // Операции владельца с аккаунтом: только то, что не рвёт данные
  adminSetRole: db.prepare("UPDATE owners SET role = ? WHERE id = ?"),
  adminSetConsent: db.prepare("UPDATE owners SET consent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), consent_ver = ? WHERE id = ? AND consent_at IS NULL"),
  adminDropSessions: db.prepare('DELETE FROM sessions WHERE owner_id = ?'),

  auditAdd: db.prepare('INSERT INTO admin_audit (actor_id, actor_nick, action, target, note) VALUES (?, ?, ?, ?, ?)'),
  auditList: db.prepare('SELECT * FROM admin_audit ORDER BY id DESC LIMIT ?'),

  broadcastAdd: db.prepare(`INSERT INTO admin_broadcasts
    (actor_id, actor_nick, title, body, url, audience, sent_ok, sent_fail, devices, recipients)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  broadcastList: db.prepare(`SELECT id, actor_nick, title, body, url, audience,
      sent_ok, sent_fail, devices, recipients, created_at
    FROM admin_broadcasts ORDER BY id DESC LIMIT ?`),

  /* Уведомления в личном кабинете (рассылки). Удалённые не отдаём никогда. */
  alertAdd: db.prepare(`INSERT OR IGNORE INTO owner_alerts
    (owner_id, kind, ref_id, title, body, url) VALUES (?, ?, ?, ?, ?, ?)`),
  alertsForOwner: db.prepare(`SELECT id, kind, ref_id, title, body, url, created_at, read_at
      FROM owner_alerts WHERE owner_id = ? AND dismissed_at IS NULL
    ORDER BY id DESC LIMIT ?`),
  alertsCount: db.prepare(`SELECT
      SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS unread,
      COUNT(*) AS total
    FROM owner_alerts WHERE owner_id = ? AND dismissed_at IS NULL`),
  alertById: db.prepare('SELECT * FROM owner_alerts WHERE id = ?'),
  alertMarkRead: db.prepare(`UPDATE owner_alerts SET read_at = COALESCE(read_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    WHERE owner_id = ? AND id = ? AND dismissed_at IS NULL`),
  alertsMarkAllRead: db.prepare(`UPDATE owner_alerts SET read_at = COALESCE(read_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    WHERE owner_id = ? AND read_at IS NULL AND dismissed_at IS NULL`),
  alertDismiss: db.prepare(`UPDATE owner_alerts SET dismissed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE owner_id = ? AND id = ?`),
  alertsDismissAll: db.prepare(`UPDATE owner_alerts SET dismissed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE owner_id = ? AND dismissed_at IS NULL`),
  purgeAlerts: db.prepare('DELETE FROM owner_alerts WHERE created_at < ?'),
  purgeReports: db.prepare('DELETE FROM reports WHERE created_at < ?'),
  // текст чужого уведомления не храним долго: имя собаки — данные другого человека
  scrubAlertText: db.prepare("UPDATE owner_alerts SET body = '' WHERE created_at < ? AND body <> ''"),

  purgeMessages: db.prepare('DELETE FROM messages WHERE created_at < ?'),
  purgeSessions: db.prepare("DELETE FROM sessions WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
  purgePresence: db.prepare("DELETE FROM presence WHERE until < strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
};

/* ---------- утилиты ---------- */
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
/*
 * Обёртка обработчиков.
 *
 * Наружу отдаём текст только для ошибок, которые мы сами создали через bad():
 * там сообщение написано для человека. Всё остальное (500) — обезличенное
 * «Ошибка сервера»: раньше клиент получал e.message, то есть сообщения SQLite
 * и Node с именами таблиц и внутренних полей (аудит релиза, W3).
 *
 * Отдельно: тело запроса не в JSON. express.json() тогда не заполняет req.body,
 * и обработчик падал на req.body.nick с 500 и текстом «Cannot read properties
 * of undefined» (W2). Теперь это честный 400 без подробностей — и в том числе
 * ответ на CSRF-форму с Content-Type: text/plain.
 */
const h = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => {
  const status = e.status || 500;
  if (status === 500) {
    console.error('[tail]', e);
    res.status(500).json({ error: 'Ошибка сервера' });
    return;
  }
  res.status(status).json({ error: e.message || 'Ошибка запроса' });
});

function publicPet(pet) {
  return {
    id: pet.id,
    name: pet.name,
    breed: pet.breed || '',
    gender: pet.gender || '',
    avatar: pet.avatar || '🐕',
    // особенности (агрессия, страхи) — только владельцу, см. mePets()
    note_public: pet.note_public || null,
  };
}

/**
 * Здоровье питомца (напоминания и прививки) хранится одним JSON-полем:
 * набор полей простой и меняется вместе с интерфейсом, отдельные таблицы
 * под MVP избыточны. Значения причёсываем: числа — числа, строки — обрезаны,
 * массивов не больше 50, чтобы запрос нельзя было раздуть.
 */
const HEALTH_MAX = 50;
function cleanHealth(raw) {
  let src = raw;
  if (typeof src === 'string') {
    try { src = JSON.parse(src); } catch { src = null; }
  }
  if (!src || typeof src !== 'object') return { reminders: [], vaccines: [] };
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const text = (v, n) => A.cleanText(v, n);
  const reminders = (Array.isArray(src.reminders) ? src.reminders : []).slice(0, HEALTH_MAX).map((r) => ({
    id: text(r && r.id, 40),
    type: ['ticks', 'vaccine', 'meds'].includes(r && r.type) ? r.type : 'meds',
    title: text(r && r.title, 60) || 'Напоминание',
    interval: Math.max(0, Math.min(3650, num(r && r.interval))),
    last: num(r && r.last),
    next: num(r && r.next),
  }));
  const vaccines = (Array.isArray(src.vaccines) ? src.vaccines : []).slice(0, HEALTH_MAX).map((v) => ({
    name: text(v && v.name, 60),
    date: num(v && v.date),
    valid: !!(v && v.valid),
  })).filter((v) => v.name);
  return { reminders, vaccines };
}

function healthOf(pet) {
  if (!pet || !pet.health_json) return { reminders: [], vaccines: [] };
  return cleanHealth(pet.health_json);
}

/** Питомец для владельца: витрина + приватный профиль и здоровье. */
function myPet(pet) {
  const pres = q.presenceOf.get(pet.id);
  return Object.assign(publicPet(pet), {
    chat_alias: normalizeChatAlias(pet.chat_alias),
    age: pet.age || '',
    weight: pet.weight || '',
    note: pet.note_private || '',      // «особенности»: только владельцу
    health: healthOf(pet),
    presence: pres ? { until: pres.until, duration: pres.duration, zone: { lat: pres.zone_lat, lng: pres.zone_lng } } : null,
  });
}

function mePets(ownerId) {
  return q.petsOf.all(ownerId).map(myPet);
}

/**
 * Профиль владельца для него самого. Почта и имя есть только здесь: в
 * memberCard, /people и /nearby они не попадают.
 */
function profileOf(owner) {
  return {
    id: owner.id,
    nick: owner.nick,
    name: owner.name || '',
    email: owner.email || '',
    privacy: owner.privacy || 'public',
    role: owner.role || 'user',
  };
}

/*
 * «От чьего имени писать в чате» (шаг 5).
 *
 * Владелец выбирает подпись: кличка питомца (как было), ник-логин или имя.
 * Значение хранится на питомце и проверяется по списку — произвольную строку
 * в подпись не пускаем, иначе «имя» станет вторым ником в обход модерации.
 */
const CHAT_ALIASES = ['pet', 'nick', 'name'];
function normalizeChatAlias(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return CHAT_ALIASES.includes(s) ? s : 'pet';
}

/**
 * Подпись автора для сообщения: снимок на момент отправки.
 *
 * Возвращает { as, name }. В сообщении сохраняем и вид, и текст: человек может
 * потом переименовать собаку или себя, но уже отправленное не должно менять
 * автора задним числом (иначе в переписке появляются «новые» авторы, которых
 * не было, и это ломает и доверие, и разбор жалоб модератором).
 *
 * Если выбрать «имя», а имя не задано — подписываемся ником: пустой подписи
 * быть не должно.
 */
function senderOf(owner, pet) {
  const alias = normalizeChatAlias(pet && pet.chat_alias);
  const nick = (owner && owner.nick) || 'Участник';
  const petName = (pet && pet.name) || '';
  const human = String((owner && owner.name) || '').trim();
  if (alias === 'nick' && nick) return { as: 'nick', name: nick.slice(0, 24) };
  if (alias === 'name' && human) return { as: 'name', name: human.slice(0, 24) };
  if (petName) return { as: 'pet', name: petName.slice(0, 24) };
  return { as: 'nick', name: nick.slice(0, 24) };
}

/** Токен сессии из cookie (или ''). */
function sessionToken(req) {
  return A.parseCookies(req.headers.cookie)[A.SESSION_COOKIE] || '';
}

/*
 * Отметка активности устройства. Писать в базу на каждый запрос дорого:
 * приложение опрашивает сервер каждые несколько секунд. Поэтому обновляем
 * last_seen_at не чаще раза в минуту — этого хватает, чтобы в «Мои
 * устройства» было видно, какое из них живое.
 */
const sessionTouch = new Map(); // token -> когда обновили
function touchSession(token) {
  if (!token) return;
  const now = Date.now();
  const last = sessionTouch.get(token) || 0;
  if (now - last < 60e3) return;
  sessionTouch.set(token, now);
  if (sessionTouch.size > 2000) {
    for (const [k, v] of sessionTouch) if (now - v > 600e3) sessionTouch.delete(k);
  }
  q.touchSession.run(token);
}

/** Текущий владелец по cookie (или null). */
function currentOwner(req) {
  const token = sessionToken(req);
  if (!token) return null;
  const s = q.session.get(token);
  if (!s) return null;
  const now = Date.now();
  if (new Date(s.expires_at).getTime() < now) { q.dropSession.run(token); return null; }
  touchSession(token);
  return q.ownerById.get(s.owner_id) || null;
}

function requireOwner(req) {
  const owner = currentOwner(req);
  if (!owner) throw bad('Нужно войти в аккаунт', 401);
  return owner;
}

function myPetOr403(owner, petId) {
  const pet = q.petById.get(Number(petId));
  if (!pet) throw bad('Питомец не найден', 404);
  if (pet.owner_id !== owner.id) throw bad('Это не ваш питомец', 403);
  return pet;
}

/* ---------- друзья и приватность ---------- */

/** Пара владельцев в нормализованном виде: owner_a < owner_b. */
function pair(a, b) {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return { lo, hi, me: a };
}

/** Статус отношений: none | pending_out | pending_in | friends. */
function friendState(meId, otherId) {
  const f = q.friendById.get(pair(meId, otherId));
  if (!f) return 'none';
  if (f.status === 'accepted') return 'friends';
  return f.requested_by === meId ? 'pending_out' : 'pending_in';
}

/**
 * Виден ли владелец для поиска и «рядом»: публичный виден всем,
 * скрытный — только друзьям и тем, кому уже написали.
 */
function visibleTo(viewerId, ownerRow) {
  if (!ownerRow) return false;
  if (ownerRow.privacy !== 'friends') return true;
  return friendState(viewerId, ownerRow.id) === 'friends';
}

/** Кого я заблокировал (по владельцам) — им писать нельзя и они меня не видят. */
function blockedSet(ownerId) {
  return new Set(q.blockedOwners.all(ownerId).map((r) => r.blocked_owner));
}

/** Текст пуша: короткий и без лишнего (стикер — это эмодзи, не «текст»). */
function pushBody(text, sticker) {
  return sticker ? 'Стикер ' + text : pushText(text, 90);
}

/** Публичная витрина владельца для поиска/друзей: ник и питомцы. */
function ownerCard(owner) {
  const pets = q.petsOf.all(owner.id).map((p) => ({
    id: p.id, name: p.name, breed: p.breed || '', avatar: p.avatar || '🐕',
  }));
  return { id: owner.id, nick: owner.nick, privacy: owner.privacy || 'public', pets };
}

/** Непрочитанные по диалогам: { [thread_id]: { n, last_id } } */
function unreadMap(ownerId) {
  const out = {};
  for (const row of q.unreadByThread.all(ownerId, { owner: ownerId })) out[row.thread_id] = { n: row.n, last_id: row.last_id };
  return out;
}
function unreadTotal(ownerId) {
  const rows = q.unreadByThread.all(ownerId, { owner: ownerId });
  const groups = q.unreadGroups.all({ owner: ownerId });
  return rows.reduce((sum, r) => sum + r.n, 0) + groups.reduce((sum, r) => sum + r.n, 0);
}

/** Детали чужого питомца для переписки: только витрина. */
function peerPet(petId) {
  const pet = q.petById.get(petId);
  if (!pet) return null;
  return publicPet(pet);
}

/* ---------- маршруты ---------- */
function tailRouter(opts) {
  const r = express.Router();
  r.use(express.json({ limit: '32kb' }));

  /*
   * Проверка Origin на изменяющих запросах (аудит релиза, раздел 4 чек-листа).
   *
   * Зачем, если cookie уже SameSite=Lax. Lax защищает от кросс-сайтовой формы,
   * но не от случая, когда браузер считает сайт «тем же» (поддомен с дырой,
   * старый браузер, кривой прокси), и не даёт нам заметить такой запрос в
   * логах. Origin присылает сам браузер, и подделать его из чужой страницы
   * нельзя — скрипт не может выставить этот заголовок.
   *
   * Правила:
   *   - GET/HEAD/OPTIONS не проверяем: они ничего не меняют;
   *   - запрос без Origin (curl, мобильное приложение, старый клиент) пропускаем:
   *     это не браузерная атака, а SameSite и HttpOnly уже не дадут чужому
   *     сайту воспользоваться cookie;
   *   - если Origin есть и хост не наш — 403 и запись в лог без персональных
   *     данных (только метод и путь).
   *
   * Сравниваем по host, а не по полному origin: схема (http/https) за прокси
   * бывает разной, а хост — тот, что человек видит в адресной строке.
   */
  const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  r.use((req, res, next) => {
    if (!MUTATING.has(req.method)) return next();
    const origin = req.get('origin');
    if (!origin) return next();
    let host = '';
    try { host = new URL(origin).host.toLowerCase(); } catch { host = ''; }
    const self = String(req.get('host') || '').toLowerCase();
    if (!host || !self || host !== self) {
      console.warn(`[tail] запрос с чужого сайта отклонён: ${req.method} ${req.path} origin=${host || '?'}`);
      return res.status(403).json({ error: 'Запрос пришёл с другого сайта' });
    }
    next();
  });

  /*
   * IP клиента для лимитов частоты. req.ip берётся из X-Forwarded-For, и при
   * доверии одному хопу Express верит левому концу цепочки — то есть тому,
   * что прислал клиент. Проверено: подменой заголовка 40 попыток пароля
   * прошли подряд, лимит не сработал ни разу (аудит релиза, блокер B3).
   * Поэтому по умолчанию смотрим только на адрес сокета, а X-Forwarded-For
   * учитываем лишь при явном TAIL_TRUST_FORWARDED=1, когда прокси доказанно
   * перезаписывает заголовок своим значением.
   */
  const trustForwarded = process.env.TAIL_TRUST_FORWARDED === '1';
  /*
   * Потолки лимитов (см. README, «IP для лимитов»): по умолчанию 20 регистраций
   * в час и 20 попыток входа за 15 минут на один ключ. Если ключ общий (лимиты
   * считают по адресу прокси — TAIL_TRUST_FORWARDED не включён), этих 20 на весь
   * сайт хватает на пару десятков минут активности, и остальные получают
   * «Слишком много попыток». Задайте переменные выше, чтобы поднять потолки,
   * не пересобирая приложение.
   */
  const REG_PER_HOUR = Math.max(1, Number(process.env.TAIL_RATE_REG_PER_HOUR) || 20);
  const LOGIN_PER_15MIN = Math.max(1, Number(process.env.TAIL_RATE_LOGIN_PER_15MIN) || 20);
  /*
   * Верхний предел длины пароля. scrypt — намеренно дорогая функция, и строка
   * в 1 МБ (тело запроса это позволяет) занимает процессор на секунды: один
   * запрос превращается в отказ в обслуживании. 128 символов с запасом
   * покрывают любые менеджеры паролей.
   */
  const PASSWORD_MAX = 128;
  function checkPassword(value) {
    const password = String(value == null ? '' : value);
    if (password.length < 8) throw bad('Пароль короче 8 символов');
    if (password.length > PASSWORD_MAX) throw bad(`Пароль длиннее ${PASSWORD_MAX} символов`);
    return password;
  }
  const ip = (req) => {
    if (trustForwarded && req.ip) return req.ip;
    return (req.socket && req.socket.remoteAddress) || 'unknown';
  };

  /* Район по координатам (обратный геокодер с кэшем в базе). */
  const geo = (opts && opts.geo === false) ? null : createGeocode(db);

  /* Места из OpenStreetMap по всей стране (кэш ~5 км в базе). В тестах
     подменяется внешним загрузчиком через opts.osmLoader. */
  const osm = (opts && opts.osm === false) ? null : createOsm(db);
  const osmLoader = (opts && opts.osmLoader) || null;

  /* Web Push: ключи VAPID хранятся в базе, поэтому подписки не ломаются
     после перезапуска контейнера. В тестах модуль можно отключить. */
  const push = (opts && opts.push === false) ? null : createPush(db);
  /** Уведомить владельца о новом сообщении (не блокируя ответ). */
  function notifyOwner(ownerId, payload) {
    if (!push) return;
    Promise.resolve()
      .then(() => push.sendToOwner(ownerId, payload))
      .catch((e) => console.warn('[push] не отправлено:', e && e.message));
  }

  /* Сроки хранения (обещаны в интерфейсе): сообщения — 90 дней, истёкшие
     сессии и статусы «рядом» убираем сразу. Чистим при старте и раз в 6 часов. */
  const RETENTION_MS = 90 * 24 * 3600e3;
  const DELETE_GRACE_MS = 30 * 24 * 3600e3;
  const REPORT_TTL_MS = 365 * 24 * 3600e3;
  /*
   * Сколько живёт текст уведомления в кабинете (owner_alerts.body).
   *
   * Пуш — единственный путь, которым имя собаки одного человека попадает в
   * уведомление другому: «Аня присоединился по вашей ссылке», «🐕 Бублик:
   * привет». Кличка — это данные владельца, и держать её в чужом кабинете
   * 90 дней, как было, слишком долго: сообщение, ради которого пришло
   * уведомление, живёт 90 дней, а само уведомление нужно сутки-двое.
   * Текст обрезаем, сама строка остаётся до 90 дней со счётчиком.
   */
  const ALERT_TEXT_MS = 7 * 24 * 3600e3;
  const purge = () => {
    const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
    try {
      q.purgeMessages.run(cutoff);
      // в группах то же правило: сообщения живут 90 дней
      q.purgeGroupMessages.run(cutoff);
      // приглашения с истёкшим сроком не нужны: ими всё равно не войти
      q.purgeInvites.run(new Date().toISOString());
      // уведомления в кабинете живут как сообщения: 90 дней, даже если их не читали
      q.purgeAlerts.run(cutoff);
      q.scrubAlertText.run(new Date(Date.now() - ALERT_TEXT_MS).toISOString());
      q.purgeSessions.run();
      q.purgePresence.run();
      // удаление аккаунта: 30 дней на отмену, дальше стираем каскадом
      q.expireDeletions.run(new Date(Date.now() - DELETE_GRACE_MS).toISOString());
      // жалобы живут год: политика обещает именно это. В базе от жалобы нет
      // текста переписки — только причина и ссылка на диалог, но и они не вечны
      q.purgeReports.run(new Date(Date.now() - REPORT_TTL_MS).toISOString());
      // ссылки сброса пароля живут час; просроченные в базе не нужны
      q.purgeResets.run();
      // метки опасностей: 72 часа, как обещает интерфейс. Жалобы на метки —
      // год, как жалобы на переписку
      q.purgeHazards.run(new Date(Date.now() - HAZARD_TTL_H * 3600e3).toISOString());
      q.purgeHazardReports.run(new Date(Date.now() - REPORT_TTL_MS).toISOString());
    } catch (e) { console.error('[tail] purge', e.message); }
  };
  purge();
  const purgeTimer = setInterval(purge, 6 * 3600e3);
  if (purgeTimer.unref) purgeTimer.unref();

  /* Регистрация: ник + пароль + первый питомец. Возвращает код восстановления. */
  /*
   * Настройка владельца из окружения (TAIL_ADMIN_SETUP).
   *
   * Зачем: на хостинге с постоянным хранилищем (Amvera) база лежит в /data,
   * терминала там нет, и «зайдите в sqlite и выполните UPDATE» невыполнимо.
   * Владелец задаёт в панели хостинга одну переменную вида
   *   ник:пароль
   * Сервер при старте приводит аккаунт в нужное состояние и пишет в лог
   * одну строку без секретов. Аккаунта нет — создаётся сразу (согласие на
   * обработку ПДн фиксируется по текущей версии текста), иначе владельцу
   * пришлось бы регистрироваться в приложении, возвращаться в «Переменные»
   * и ждать второго перезапуска. Переменную после применения можно удалить:
   * повторный запуск с тем же значением ничего не меняет.
   *
   * Та же переменная умеет и крайний случай «забыл пароль»: с ней пароль
   * перестаёт быть тайной, известной только человеку.
   */
  function applyAdminSetup() {
    const raw = String(process.env.TAIL_ADMIN_SETUP || '').trim();
    if (!raw) {
      // Молчать нельзя: на хостинге это единственный способ понять, дошла ли
      // переменная до контейнера. Строка одна и без секретов.
      if (process.env.NODE_ENV === 'production') {
        console.log('[admin] TAIL_ADMIN_SETUP не задана — панель владельца закрыта');
      }
      return;
    }
    const sep = raw.indexOf(':');
    const nick = (sep < 0 ? raw : raw.slice(0, sep)).trim().toLowerCase();
    const password = sep < 0 ? '' : raw.slice(sep + 1).trim();
    if (!A.isValidNick(nick)) {
      console.warn('[admin] TAIL_ADMIN_SETUP: ник не подходит по формату, пропускаю');
      return;
    }
    if (password && password.length < 8) {
      console.warn('[admin] TAIL_ADMIN_SETUP: пароль короче 8 символов, пропускаю');
      return;
    }
    if (!password) {
      console.warn('[admin] TAIL_ADMIN_SETUP: нужен вид «ник:пароль» — без пароля аккаунт не создать');
      return;
    }
    // Аккаунта может ещё не быть — тогда создаём его здесь же. Иначе владельцу
    // пришлось бы сначала регистрироваться, потом идти в «Переменные» и ждать
    // второго перезапуска; на практике регистрация остаётся недоделанной, и в
    // панель не попасть. Одна переменная — один перезапуск.
    let owner = q.ownerByNick.get(nick);
    const created = !owner;
    if (!owner) {
      const ownerId = Number(q.createOwner.run(
        nick, A.hashPassword(password), null, 1,
      ).lastInsertRowid);
      q.setConsent.run(CONSENT_VERSION, ownerId);
      q.createPet.run(ownerId, 'Питомец', null, null, A.AVATARS[0], null, null, null, null, null, '[]');
      owner = q.ownerById.get(ownerId);
    } else {
      q.setPasswordOnly.run(A.hashPassword(password), owner.id);
      q.dropAllSessions.run(owner.id);
    }
    if (owner.role !== 'admin') q.setRole.run('admin', owner.id);
    const now = q.ownerById.get(owner.id);
    const tail = created ? ', аккаунт создан' : ', пароль заменён, сессии закрыты';
    console.log(`[admin] «${now.nick}»: роль ${now.role}${tail}`);
  }
  applyAdminSetup();

  r.post('/auth/register', h((req, res) => {
    /*
     * Два лимита вместо одного — и это чинит жалобу «не могу зарегистрироваться».
     *
     * Раньше любая попыта (включая опечатку в нике, короткий пароль или занятый
     * ник) сгорала в квоте 20/час. За общим адресом прокси (TAIL_TRUST_FORWARDED
     * не включён — см. README) эта квота была общей на весь сайт: пара десятков
     * попыток в час от всех посетителей — и остальные получают 429.
     *
     * Теперь:
     *   1. reg-any — защита от потока и перебора: все попытки подряд, щедро
     *      (100/час), дорогие операции (scrypt, запись) она не пропускает;
     *   2. проверки формы: неверный ник/пароль/занятый ник — это ответ человеку,
     *      а не создание аккаунта, квоту регистрации они не едят;
     *   3. reg — квота собственно создания: столько аккаунтов в час и позволяет
     *      ключ (по умолчанию 20, TAIL_RATE_REG_PER_HOUR).
     */
    if (!A.rateLimit('reg-any:' + ip(req), 100, 3600e3)) throw bad('Слишком много попыток, попробуйте позже', 429);
    const nick = String(req.body.nick || '').trim().toLowerCase();
    const password = checkPassword(req.body.password);
    const pet = req.body.pet || {};
    if (!A.isValidNick(nick)) {
      throw bad('Ник: 3–20 символов, латиница, цифры, точка, дефис или подчёркивание');
    }
    const name = A.cleanText(pet.name, 24) || 'Собака';
    if (q.ownerByNick.get(nick)) throw bad('Этот ник уже занят, придумайте другой', 409);
    // Квота создания — только здесь: дошли до создания, значит попытка настоящая.
    if (!A.rateLimit('reg:' + ip(req), REG_PER_HOUR, 3600e3)) throw bad('Слишком много попыток, попробуйте позже', 429);

    const recoveryCode = A.newRecoveryCode();
    const ownerId = Number(q.createOwner.run(
      nick, A.hashPassword(password), A.hashRecoveryCode(recoveryCode), req.body.consent ? 1 : 0,
    ).lastInsertRowid);
    const avatar = A.AVATARS.includes(pet.avatar) ? pet.avatar : A.AVATARS[0];
    const petId = Number(q.createPet.run(
      ownerId, name, A.cleanText(pet.breed, 30), A.cleanText(pet.gender, 12), avatar, null,
      A.cleanText(pet.note_public, 120) || null,
      A.cleanText(pet.age, 10) || null, A.cleanText(pet.weight, 10) || null,
      A.cleanText(pet.note, 220) || null, JSON.stringify(cleanHealth(pet.health)),
    ).lastInsertRowid);

    const token = A.newToken();
    q.createSession.run(token, ownerId, new Date().toISOString(), new Date(Date.now() + A.SESSION_TTL_MS).toISOString());
    res.setHeader('Set-Cookie', A.sessionCookie(token, req));
    const created = q.ownerById.get(ownerId);
    res.status(201).json({
      owner: { id: ownerId, nick, role: 'user' },
      pets: mePets(ownerId),
      pet_id: petId,
      // Показывается один раз: второго шанса получить код у сервера нет,
      // в базе лежит только хеш.
      recovery_code: recoveryCode,
      consent_at: created.consent_at || null,
      delete_requested_at: null,
    });
  }));

  /* Вход по нику. */
  r.post('/auth/login', h((req, res) => {
    const nick = String(req.body.nick || '').trim().toLowerCase();
    if (!A.rateLimit('login:' + ip(req), LOGIN_PER_15MIN, 15 * 60e3)) throw bad('Слишком много попыток, попробуйте позже', 429);
    const owner = q.ownerByNick.get(nick);
    // намеренно одинаковый ответ: не подсказываем, существует ли такой ник
    if (!owner || !A.verifyPassword(req.body.password, owner.password_hash)) {
      throw bad('Неверный ник или пароль', 401);
    }
    const token = A.newToken();
    q.createSession.run(token, owner.id, new Date().toISOString(), new Date(Date.now() + A.SESSION_TTL_MS).toISOString());
    q.touchOwner.run(owner.id);
    q.cleanSessions.run();
    res.setHeader('Set-Cookie', A.sessionCookie(token, req));
    res.json({
      owner: { id: owner.id, nick: owner.nick, role: owner.role || 'user' },
      pets: mePets(owner.id),
      consent_at: owner.consent_at || null,
      delete_requested_at: owner.delete_requested_at || null,
    });
  }));

  /* Восстановление по коду: выдаём новый пароль и новый код. */
  r.post('/auth/recover', h((req, res) => {
    if (!A.rateLimit('recover:' + ip(req), 10, 3600e3)) throw bad('Слишком много попыток, попробуйте позже', 429);
    const nick = String(req.body.nick || '').trim().toLowerCase();
    const code = String(req.body.recovery_code || '');
    const password = checkPassword(req.body.password);
    const owner = q.ownerByNick.get(nick);
    // тот же ответ, что и при неудаче входа: не подсказываем, есть ли ник
    if (!owner || !owner.recovery_hash
        || !A.safeEqual(A.hashRecoveryCode(code), owner.recovery_hash)) {
      throw bad('Ник или код восстановления не подошли', 401);
    }
    const nextCode = A.newRecoveryCode();
    q.setPassword.run(A.hashPassword(password), A.hashRecoveryCode(nextCode), owner.id);
    q.dropAllSessions.run(owner.id); // старые сессии больше не действуют
    res.json({ owner: { id: owner.id, nick: owner.nick }, recovery_code: nextCode });
  }));

  /*
   * Забыл пароль → письмо со ссылкой (шаг 5).
   *
   * Ключевые решения, без которых это было бы дырой:
   *
   *   - Ответ всегда один и тот же: «если адрес есть у нас, письмо ушло».
   *     Иначе форма превращается в проверялку «зарегистрирован ли этот
   *     человек в сервисе для собачников» — по району это уже утечка.
   *   - Лимиты два: по IP (чтобы не заваливать чужие ящики) и по адресу
   *     (чтобы не превратить наш сервер в спам-машину для одного человека).
   *   - В базе только хеш токена, ссылка живёт час и срабатывает один раз.
   *   - Новый пароль задаётся по токену, а не по почте: знание адреса само
   *     по себе ничего не даёт, нужен доступ к ящику.
   */
  const RESET_TTL_MS = 60 * 60e3;

  r.post('/auth/forgot', h(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!A.rateLimit('forgot-ip:' + ip(req), 10, 3600e3)) throw bad('Слишком много запросов, попробуйте позже', 429);
    const answer = { ok: true, sent: true, message: 'Если такой адрес есть в аккаунте, письмо со ссылкой уже отправлено. Ссылка действует час.' };
    if (!mail.enabled()) throw bad('Восстановление по почте на этом сервере недоступно — используйте код восстановления', 503);
    if (!A.isValidEmail(email)) throw bad('Проверьте адрес почты');
    if (!A.rateLimit('forgot-mail:' + email, 3, 3600e3)) return res.json(answer);
    const owner = q.ownerByEmail.get(email);
    // Проверяем адрес без раскрытия результата: и «нет такого», и «письмо
    // ушло» выглядят одинаково. Разница только в логе сервера.
    if (!owner) {
      console.log('[auth] запрос сброса на неизвестный адрес');
      return res.json(answer);
    }
    const token = mail.newResetToken();
    q.purgeResets.run();
    q.createReset.run(mail.hashResetToken(token), owner.id, new Date(Date.now() + RESET_TTL_MS).toISOString());
    try {
      await mail.sendReset({ to: owner.email, token, nick: owner.nick, minutes: RESET_TTL_MS / 60e3 });
    } catch (e) {
      // Транспорт упал: токен уже в базе, но письма нет. Гасим его, чтобы не
      // осталась «живая» ссылка, которую никто не получил.
      q.dropResetsOf.run(owner.id);
      throw bad(e.code === 'mail_disabled'
        ? 'Восстановление по почте на этом сервере недоступно — используйте код восстановления'
        : 'Не удалось отправить письмо. Попробуйте позже или восстановите доступ по коду', 503);
    }
    console.log(`[auth] «${owner.nick}»: отправлена ссылка сброса пароля`);
    res.json(answer);
  }));

  /* Проверка ссылки из письма: жива ли, не использована ли. */
  r.get('/auth/reset/:token', h((req, res) => {
    const row = q.resetByHash.get(mail.hashResetToken(req.params.token || ''));
    const alive = row && !row.used_at && String(row.expires_at) > new Date().toISOString();
    if (!alive) return res.json({ valid: false });
    const owner = q.ownerById.get(row.owner_id);
    // ник показываем: человек должен видеть, в какой аккаунт он входит,
    // а токен и так есть только у того, кто открыл письмо
    res.json({ valid: true, nick: owner ? owner.nick : '', expires_at: row.expires_at });
  }));

  /* Новый пароль по ссылке из письма. */
  r.post('/auth/reset', h((req, res) => {
    if (!A.rateLimit('reset-ip:' + ip(req), 20, 3600e3)) throw bad('Слишком много попыток, попробуйте позже', 429);
    const token = String(req.body.token || '');
    const password = checkPassword(req.body.password);
    const hash = mail.hashResetToken(token);
    const row = q.resetByHash.get(hash);
    if (!row || row.used_at || String(row.expires_at) <= new Date().toISOString()) {
      throw bad('Ссылка недействительна или истекла — запросите новую', 401);
    }
    const owner = q.ownerById.get(row.owner_id);
    if (!owner) throw bad('Ссылка недействительна — запросите новую', 401);
    // Сначала помечаем использованной: два одновременных запроса с одной
    // ссылкой не должны оба сменить пароль (последний выиграл бы молча).
    const used = q.useReset.run(hash);
    if (!used.changes) throw bad('Ссылка уже использована — запросите новую', 401);
    q.setPasswordOnly.run(A.hashPassword(password), owner.id);
    q.dropResetsOf.run(owner.id);        // остальные ссылки гасим
    q.dropAllSessions.run(owner.id);     // и все старые сессии: вход заново
    console.log(`[auth] «${owner.nick}»: пароль сменён по ссылке из письма, сессии закрыты`);
    res.json({ ok: true, owner: { nick: owner.nick } });
  }));

  /* Выход. */  /* Выход. */
  r.post('/auth/logout', h((req, res) => {
    const token = A.parseCookies(req.headers.cookie)[A.SESSION_COOKIE];
    if (token) q.dropSession.run(token);
    res.setHeader('Set-Cookie', A.clearCookie(req));
    res.json({ ok: true });
  }));

  /* Кто я. */
  r.get('/me', h((req, res) => {
    const owner = currentOwner(req);
    if (!owner) return res.json({ owner: null, pets: [], stickers: A.STICKERS, consent_at: null, friends_incoming: 0, push_enabled: !!push, mail: mail.state() });
    res.json({
      owner: {
        id: owner.id,
        nick: owner.nick,
        name: owner.name || '',
        // почту отдаём только владельцу и только для показа в профиле:
        // она не публикуется, в поиске и «рядом» её нет
        email: owner.email || '',
        privacy: owner.privacy || 'public',
        role: owner.role || 'user',
      },
      // настроена ли отправка писем: без этого кнопка «забыл пароль» врёт
      mail: mail.state(),
      pets: mePets(owner.id),
      stickers: A.STICKERS,
      consent_at: owner.consent_at || null,
      delete_requested_at: owner.delete_requested_at || null,
      // значок «новых заявок в друзья» и состояние пушей — для меню аккаунта
      friends_incoming: q.pendingFor.all({ me: owner.id }).length,
      push_enabled: !!push,
    });
  }));

  /*
   * Профиль владельца: имя и почта (шаг 5).
   *
   * Зачем. Регистрация остаётся без почты — это осознанно (минимум данных,
   * никаких писем «подтвердите адрес»). Но у человека должна быть возможность
   * самому указать почту, чтобы восстановить пароль, если код восстановления
   * потерян: код — бумажка, почта — то, что всегда с собой.
   *
   * Правила:
   *   - почта не публикуется и не отдаётся другим: в /people, /nearby и
   *     карточке друга её нет, в выгрузку «Мои данные» — только своя;
   *   - адрес уникален (один адрес — один аккаунт), иначе письмо со сбросом
   *     уходило бы за двух человек;
   *   - в ответ на «занято» не говорим, чей это адрес и есть ли аккаунт:
   *     только «этот адрес уже используется» — иначе по ответам можно
   *     перебирать, кто где зарегистрирован;
   *   - почту меняем только с текущим паролем: чужой открытый ноутбук не
   *     должен давать возможность увести аккаунт на свой ящик.
   */
  r.patch('/profile', h((req, res) => {
    const owner = requireOwner(req);
    const body = req.body || {};
    const patch = {};
    if (body.name !== undefined) {
      const name = A.cleanText(body.name, 24);
      // имя — как к человеку обращаться; пустая строка допустима (имя не задано)
      if (name && name.length < 2) throw bad('Имя: от 2 символов');
      patch.name = name || null;
    }
    if (body.email !== undefined) {
      const raw = String(body.email == null ? '' : body.email).trim().toLowerCase();
      if (raw === '') {
        patch.email = null;
      } else {
        if (!A.isValidEmail(raw) || raw.length > 160) throw bad('Проверьте адрес почты');
        const other = q.ownerByEmail.get(raw);
        if (other && other.id !== owner.id) throw bad('Этот адрес уже используется', 409);
        patch.email = raw;
      }
    }
    if (!Object.keys(patch).length) return res.json({ owner: profileOf(owner) });
    if (patch.email !== undefined && patch.email !== (owner.email || null)) {
      // смена почты — только с паролем: иначе угнанная сессия превращается в
      // угнанный аккаунт (сброс пароля уходит на новый адрес)
      if (!A.verifyPassword(body.password, owner.password_hash)) {
        throw bad('Чтобы изменить почту, введите текущий пароль', 403);
      }
      q.dropResetsOf.run(owner.id); // старые ссылки сброса к прежней почте гасим
    }
    q.setProfile.run(
      patch.name === undefined ? (owner.name || null) : patch.name,
      patch.email === undefined ? (owner.email || null) : patch.email,
      owner.id,
    );
    const fresh = q.ownerById.get(owner.id);
    // В журнал владельца не пишем: это его собственные действия, а адрес в
    // журнале — лишняя копия персональных данных. В лог сервера — только факт,
    // без адреса: по нему видно, что смена почты была, и когда.
    if (patch.email !== undefined && patch.email !== (owner.email || null)) {
      console.log(`[profile] «${owner.nick}»: почта для восстановления изменена`);
    }
    res.json({ owner: profileOf(fresh) });
  }));

  /* Добавить питомца (до 5 на аккаунт). */
  r.post('/pets', h((req, res) => {
    const owner = requireOwner(req);
    const count = q.petsOf.all(owner.id).length;
    if (count >= 5) throw bad('В демо-аккаунте до 5 питомцев');
    const body = req.body || {};
    const name = A.cleanText(body.name, 24);
    if (!name) throw bad('Введите кличку');
    const avatar = A.AVATARS.includes(body.avatar) ? body.avatar : A.AVATARS[count % A.AVATARS.length];
    const id = Number(q.createPet.run(
      owner.id, name, A.cleanText(body.breed, 30), A.cleanText(body.gender, 12), avatar, null,
      A.cleanText(body.note_public, 120) || null,
      A.cleanText(body.age, 10) || null, A.cleanText(body.weight, 10) || null,
      A.cleanText(body.note, 220) || null, JSON.stringify(cleanHealth(body.health)),
    ).lastInsertRowid);
    res.status(201).json({ pets: mePets(owner.id), pet_id: id });
  }));

  /* Правка профиля питомца. */
  r.patch('/pets/:id', h((req, res) => {
    const owner = requireOwner(req);
    const pet = myPetOr403(owner, req.params.id);
    const body = req.body || {};
    const name = A.cleanText(body.name, 24) || pet.name;
    const avatar = A.AVATARS.includes(body.avatar) ? body.avatar : pet.avatar;
    // не переданное поле оставляем как было: интерфейс может править только часть профиля
    q.updatePet.run(
      name,
      body.breed === undefined ? pet.breed : A.cleanText(body.breed, 30),
      body.gender === undefined ? pet.gender : A.cleanText(body.gender, 12),
      avatar,
      body.note_public === undefined ? pet.note_public : (A.cleanText(body.note_public, 120) || null),
      body.age === undefined ? pet.age : (A.cleanText(body.age, 10) || null),
      body.weight === undefined ? pet.weight : (A.cleanText(body.weight, 10) || null),
      body.note === undefined ? pet.note_private : (A.cleanText(body.note, 220) || null),
      body.health === undefined ? pet.health_json : JSON.stringify(cleanHealth(body.health)),
      // «от чьего имени писать»: pet (по умолчанию), nick или name
      body.chat_alias === undefined ? (pet.chat_alias || 'pet') : normalizeChatAlias(body.chat_alias),
      pet.id,
    );
    res.json({ pets: mePets(owner.id) });
  }));

  /* Удалить питомца: прогулки и переписка уходят каскадом (FK ON DELETE CASCADE). */
  r.delete('/pets/:id', h((req, res) => {
    const owner = requireOwner(req);
    const pet = myPetOr403(owner, req.params.id);
    if (q.petsOf.all(owner.id).length < 2) throw bad('Нельзя удалить единственного питомца');
    db.prepare('DELETE FROM pets WHERE id = ?').run(pet.id);
    res.json({ ok: true, pets: mePets(owner.id) });
  }));

  /* Открыт к компании: принимаем точные координаты, храним только зону. */
  r.post('/presence', h((req, res) => {
    const owner = requireOwner(req);
    const body = req.body || {};
    const pet = myPetOr403(owner, body.pet_id);
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw bad('Нужны координаты');
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw bad('Координаты вне диапазона');
    const minutes = [30, 60].includes(Number(body.minutes)) ? Number(body.minutes) : 30;
    const zone = A.toZone(lat, lng);
    const until = new Date(Date.now() + minutes * 60e3).toISOString();
    q.upsertPresence.run(pet.id, owner.id, zone.lat, zone.lng, until, minutes);
    res.json({ presence: { pet_id: pet.id, until, duration: minutes, zone } });
  }));

  r.delete('/presence', h((req, res) => {
    const owner = requireOwner(req);
    const pet = myPetOr403(owner, req.query.pet_id);
    q.dropPresence.run(pet.id);
    res.json({ ok: true });
  }));

  /* ================= опасности на карте (метки сообщества) =================
   *
   * Зачем серверная часть. Метка опасности была «личной»: она лежала в
   * localStorage автора, соседи её не видели, и весь смысл («помогите другим
   * собачникам») не работал. Теперь метка общая.
   *
   * Приватность и злоупотребления — по каждому пункту:
   *   - место метки сохраняется точным: его ставит сам человек булавкой на
   *     карте (владелец попросил именно «отметить точное место опасности»).
   *     Это место опасности, а не координаты автора: собственные координаты
   *     по-прежнему уходят только зоной ~200 м в статусе «рядом»;
   *   - автор никогда не отдаётся другим (в ответе нет owner_id и ника);
   *   - комментарий видят другие люди, поэтому: управляющие символы и переводы
   *     строк вычищаются (A.cleanText), длина до 90, ссылки (http/www) и
   *     «собаки» заменяются на «(ссылка убрана)» — иначе карта превращается в
   *     канал спама и фишинга;
   *   - лимиты: 5 новых меток в час и 30 подтверждений в час с одного
   *     аккаунта; одна метка на тип в одной зоне (иначе одна лужа = 20 точек);
   *   - свою метку подтвердить нельзя, одну метку — один раз (таблица
   *     hazard_confirms), иначе счётчик «подтверждений» ничего не значит;
   *   - метка живёт 72 часа, как обещает интерфейс; purge() её убирает;
   *   - чужую метку нельзя «продлить» бесконечно: подтверждение добавляет
   *     счётчик, но срок считается от создания.
   *
   * Без входа метки не отдаются: иначе координаты меток были бы открыты
   * любому, кто просто открыл сайт, а вместе с ними — район, где гуляют
   * владельцы.
   */

  /** Комментарий к метке: чистый текст, без ссылок, не длиннее 90 символов. */
  function cleanHazardComment(value) {
    const text = A.cleanText(value, 90);
    return text
      .replace(/\b(?:https?:\/\/|www\.)\S+/gi, ' ')
      .replace(/\b\S+@\S+\.\S+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
  }

  const HAZARD_TYPES = ['bait', 'glass', 'dog', 'manhole', 'construction'];

  /** Метка в том виде, в каком её видят другие: без автора. */
  function hazardCard(h, owner) {
    const ageH = Math.max(0, (Date.now() - new Date(h.created_at).getTime()) / 3600e3);
    return {
      id: h.id,
      type: h.type,
      /*
       * Место, которое человек поставил на карте. Точность до метров — это и
       * есть смысл метки: «стекло вот здесь», а не «где-то в радиусе 240 м».
       * approx = true только у старых меток, которые сохранились центром зоны:
       * интерфейс подписывает такое место зоной, а не точкой.
       */
      lat: h.zone_lat,
      lng: h.zone_lng,
      approx: !h.exact_pos,
      comment: h.comment || '',
      created_at: h.created_at,
      confirms: h.confirms || 0,
      // свои метки клиент подписывает «моя», чужие — «анонимная метка»;
      // ник автора не отдаём даже ему: он и так знает
      mine: !!owner && h.owner_id === owner.id,
      confirmed_by_me: !!owner && !!q.hazardConfirmOf.get(h.id, owner.id),
      expires_in_h: Math.max(0, Math.round((HAZARD_TTL_H - ageH) * 10) / 10),
    };
  }

  /*
   * Список меток вокруг точки. Требуем только вход, а не «открыт к компании»
   * (как для соседей): метка опасности — про место, а не про человека, и
   * скрывать её от тех, кто не открыл статус, значит прятать опасность.
   * Радиус фиксированный (~1.5 км), произвольный «дай всю карту» не принимаем:
   * иначе одним запросом снимается весь город.
   */
  r.get('/hazards', h((req, res) => {
    const owner = requireOwner(req);
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw bad('Нужны координаты');
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw bad('Координаты вне диапазона');
    if (!A.rateLimit('hazards:' + owner.id, 120, 60e3)) throw bad('Слишком часто, подождите минуту', 429);
    const z = A.toZone(lat, lng);
    const span = A.ZONE_DEG * 6;                 // ~1.5 км
    const fresh = new Date(Date.now() - HAZARD_TTL_H * 3600e3).toISOString();
    const rows = q.hazardsInZones.all(z.lat - span, z.lat + span, z.lng - span, z.lng + span, fresh);
    res.json({ hazards: rows.map((h) => hazardCard(h, owner)) });
  }));

  /*
   * Новая метка. Место человек ставит на карте булавкой — сохраняем его как
   * есть (до 5 знаков после запятой, ~1 м), автор не разглашается.
   *
   * Кто угодно другой по-прежнему не может узнать, кто поставил метку: в
   * ответе нет owner_id, а место — это то место, куда человек ткнул, а не его
   * собственные координаты (те приходят отдельно и округляются до зоны).
   */
  r.post('/hazards', h((req, res) => {
    const owner = requireOwner(req);
    /*
     * Сначала проверяем сам запрос, и только потом тратим лимит частоты.
     * Иначе кривой запрос (неизвестный тип, координаты вне диапазона) съедал
     * одну из пяти меток в час и отвечал 429 вместо понятной ошибки.
     */
    const type = String(req.body.type || '');
    if (!HAZARD_TYPES.includes(type)) throw bad('Неизвестный тип опасности');
    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw bad('Нужны координаты');
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw bad('Координаты вне диапазона');
    if (!A.rateLimit('hazard-add:' + owner.id, 5, 3600e3)) throw bad('Слишком много меток за час, подождите', 429);
    // ~1 м: больше знаков в координате не имеет смысла и только шумит в базе
    const place = { lat: Math.round(lat * 1e5) / 1e5, lng: Math.round(lng * 1e5) / 1e5 };
    // та же опасность рядом (~60 м) уже отмечена: не плодим точки, а говорим
    // «уже есть» — человек сможет подтвердить её, а не ставить двадцатую
    const dLat = 60 / 111320;
    const dLng = 60 / (111320 * Math.cos(place.lat * Math.PI / 180));
    const dup = q.hazardSame.get(type,
      place.lat - dLat, place.lat + dLat, place.lng - dLng, place.lng + dLng,
      new Date(Date.now() - 24 * 3600e3).toISOString());
    if (dup) {
      const err = bad('Такую опасность здесь уже отметили — подтвердите её на карте', 409);
      err.code = 'duplicate';
      err.hazard = hazardCard(dup, owner);
      throw err;
    }
    const id = Number(q.addHazard.run(type, place.lat, place.lng, 1,
      cleanHazardComment(req.body.comment) || null, owner.id).lastInsertRowid);
    const hz = q.hazardById.get(id);
    res.status(201).json({ hazard: hazardCard(hz, owner) });
  }));

  /*
   * «Всё ещё актуально»: подтверждение чужой метки. Свою подтверждать нельзя,
   * повторно — тоже; счётчик нужен именно для того, чтобы отличить свежую
   * метку от той, которую видели десять человек.
   */
  r.post('/hazards/:id/confirm', h((req, res) => {
    const owner = requireOwner(req);
    if (!A.rateLimit('hazard-confirm:' + owner.id, 30, 3600e3)) throw bad('Слишком много подтверждений за час', 429);
    const hz = q.hazardById.get(Number(req.params.id));
    if (!hz) throw bad('Метка не найдена или уже исчезла', 404);
    if (hz.owner_id === owner.id) throw bad('Свою метку подтверждать не нужно — она и так ваша', 409);
    if (q.hazardConfirmOf.get(hz.id, owner.id)) throw bad('Вы уже подтвердили эту метку', 409);
    q.addHazardConfirm.run(hz.id, owner.id);
    q.confirmHazard.run(hz.id);
    res.json({ hazard: hazardCard(q.hazardById.get(hz.id), owner) });
  }));

  /* Жалоба на метку: причина та же, что у переписок, модерация — в панели. */
  r.post('/hazards/:id/report', h((req, res) => {
    const owner = requireOwner(req);
    if (!A.rateLimit('hazard-report:' + owner.id, 20, 3600e3)) throw bad('Слишком много жалоб за час', 429);
    const hz = q.hazardById.get(Number(req.params.id));
    if (!hz) throw bad('Метка не найдена или уже исчезла', 404);
    const reason = ['spam', 'rude', 'wrong', 'other'].includes(req.body.reason) ? req.body.reason : 'wrong';
    /*
     * В таблице жалоб UNIQUE(hazard_id, owner_id): один человек жалуется на
     * метку один раз. Раньше повторная жалоба просто роняла вставку — сервер
     * отвечал 500, и человек видел «ошибка сервера» вместо понятного ответа.
     */
    if (q.hazardReportOf.get(hz.id, owner.id)) {
      throw bad('Вы уже жаловались на эту метку — её посмотрит модератор', 409);
    }
    q.addHazardReport.run(hz.id, owner.id, reason);
    res.status(201).json({ ok: true, text: 'Жалоба отправлена модератору' });
  }));

  /* Кто рядом: соседи по ячейкам ~200 м, без точных адресов и без своих.
     Смотреть соседей можно только тому, кто сам открыт к компании: иначе
     список превращается в «кто где гуляет» для любого, кто зарегистрировался.
     Заодно это отсекает сканирование карты перебором координат. */
  r.get('/nearby', h((req, res) => {
    const owner = requireOwner(req);
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw bad('Нужны координаты');
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw bad('Координаты вне диапазона');
    if (!A.rateLimit('nearby:' + owner.id, 120, 60e3)) throw bad('Слишком часто, подождите минуту', 429);
    const open = q.openPresenceOfOwner.get(owner.id);
    if (!open) {
      const err = bad('Сначала включите «Открыт к компании» — тогда увидите, кто рядом', 403);
      err.code = 'not_open';
      throw err;
    }
    const z = A.toZone(lat, lng);
    const span = A.ZONE_DEG * NEARBY_ZONES;
    const rows = q.presenceInZones.all(
      z.lat - span, z.lat + span, z.lng - span, z.lng + span, owner.id,
    );
    const blocked = db.prepare('SELECT blocked_pet FROM blocks WHERE owner_id = ?').all(owner.id).map((x) => x.blocked_pet);
    const blockedOwners = blockedSet(owner.id);
    const list = rows
      .filter((row) => !blocked.includes(row.pet_id))
      // скрытные аккаунты видны только друзьям; заблокированные — никому
      .filter((row) => !blockedOwners.has(row.pet_owner) && !q.blocksMe.get(row.pet_owner, owner.id))
      .filter((row) => {
        const o = q.ownerById.get(row.pet_owner);
        return visibleTo(owner.id, o);
      })
      .map((row) => ({
        pet_id: row.pet_id,
        name: row.name,
        breed: row.breed || '',
        avatar: row.avatar || '🐕',
        note: row.note_public || '',
        zone: { lat: row.zone_lat, lng: row.zone_lng }, // центр ячейки, ~±120 м
        distance: A.zoneDistanceM(z.lat, z.lng, row.zone_lat, row.zone_lng),
        until: row.until,
        // друг ли это: интерфейс помечает друзей и разрешает писать сразу
        is_friend: friendState(owner.id, row.pet_owner) === 'friends',
        owner_id: row.pet_owner,
      }))
      .sort((a, b) => a.distance - b.distance);
    res.json({ nearby: list, zone: z, ttl_sec: 60 });
  }));

  /* ================= групповые чаты =================
   *
   * Группа — набор друзей, которые видят общий диалог. Правила намеренно
   * строгие и простые:
   *   - создать группу может любой вошедший, но участниками — только друзья;
   *   - добавлять и удалять участников и менять название может ТОЛЬКО создатель;
   *   - создатель всегда остаётся в группе (выйти из своей нельзя — её можно
   *     удалить целиком);
   *   - писать и читать может любой участник, вышедший теряет доступ сразу.
   */

  /** Публичная карточка участника: ник, аватар и питомец для лица в чате. */
  function memberCard(ownerId) {
    const o = q.ownerById.get(ownerId);
    if (!o) return null;
    const pet = q.petsOf.all(ownerId)[0] || null;
    return {
      id: o.id,
      nick: o.nick,
      avatar: (pet && pet.avatar) || '🐕',
      pet: pet ? { id: pet.id, name: pet.name, avatar: pet.avatar || '🐕' } : null,
    };
  }

  /** Группа, в которой я состою (иначе 404 — чужие группы не раскрываем). */
  function groupAccess(owner, groupId) {
    const g = q.groupById.get(Number(groupId));
    if (!g) throw bad('Группа не найдена', 404);
    if (!q.isGroupMember.get(g.id, owner.id)) throw bad('Нет доступа к группе', 403);
    return g;
  }

  /*
   * Приглашения. Токен показываем один раз (при создании), в базе — sha256.
   * Ссылка НЕ обходит правило «состав меняет создатель»: она лишь позволяет
   * человеку вступить самому, пока создатель её не отозвал и не истёк срок.
   * Поэтому вступать может любой, кто получил ссылку, — включая тех, кто
   * создателю не друг: это и есть смысл ссылки (соседи, площадка).
   */
  function inviteHash(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
  }

  function inviteLink(token) {
    return './?join=' + token;
  }

  function invitesForGroup(g, owner) {
    if (g.owner_id !== owner.id) return [];
    return q.invitesOfGroup.all(g.id).map((i) => ({
      created_at: i.created_at,
      expires_at: i.expires_at,
      uses: i.uses,
      max_uses: i.max_uses,
      alive: new Date(i.expires_at).getTime() > Date.now() && i.uses < i.max_uses,
      // сам токен не хранится: показать ссылку можно только в момент создания
    }));
  }

  /** Участники с флагом «создатель» — по ним интерфейс рисует состав. */
  function groupMemberList(g) {
    return q.groupMembers.all(g.id)
      .map((m) => {
        const card = memberCard(m.owner_id);
        return card ? Object.assign(card, { owner: m.owner_id === g.owner_id, since: m.joined_at }) : null;
      })
      .filter(Boolean);
  }

  /** Список групп: название, участники, последнее сообщение, непрочитанные. */
  /**
   * Группа «молчит» прямо сейчас? until = NULL — навсегда, иначе до времени.
   * Просроченную тишину не храним: иначе «не беспокоить 1 час» превратится
   * в вечное молчание после перезапуска.
   */
  function groupMuted(ownerId, groupId) {
    const m = q.muteOfGroup.get(ownerId, groupId);
    if (!m) return false;
    if (!m.until) return true;
    if (new Date(m.until).getTime() > Date.now()) return true;
    q.unmuteGroup.run(ownerId, groupId);
    return false;
  }

  /*
   * Скрытые из списка переписки. Скрытие живёт только до нового сообщения:
   * если кто-то написал после, строка возвращается сама — иначе ответ
   * пропустят. Границу «до какого сообщения скрывали» помним в hidden_at.
   * Часы сравниваем в SQL, чтобы не зависеть от формата дат в JS.
   */
  function hiddenSince(owner, kind, refId) {
    const row = q.hiddenOfOwner.all(owner.id).find((h) => h.kind === kind && h.ref_id === refId);
    return row || null;
  }

  function hiddenSet(owner) {
    const set = { group: new Set(), thread: new Set() };
    const hasNew = (kind, id) => {
      const h = hiddenSince(owner, kind, id);
      if (!h) return false;
      const last = kind === 'group' ? q.lastGroupMessage.get(id) : q.lastMessage.get(id);
      if (!last) return false;
      return String(last.created_at) > String(h.hidden_at);
    };
    for (const h of q.hiddenOfOwner.all(owner.id)) {
      if (!set[h.kind]) continue;
      if (hasNew(h.kind, h.ref_id)) { q.unhideChat.run(owner.id, h.kind, h.ref_id); continue; }
      set[h.kind].add(h.ref_id);
    }
    return set;
  }

  function groupsForOwner(owner) {
    const unread = {};
    for (const row of q.unreadGroups.all({ owner: owner.id })) unread[row.group_id] = row.n;
    const hidden = hiddenSet(owner).group;
    // личные названия: своё у каждого участника, чужое не применяем
    const aliases = new Map(q.groupAliases.all(owner.id).map((a) => [a.group_id, a.title]));
    return q.groupsOf.all(owner.id).map((g) => {
      const last = q.lastGroupMessage.get(g.id);
      // автор в списке чатов подписан так же, как в ленте: снимком из сообщения
      const author = last ? (last.sender_name || (last.from_pet ? (q.petById.get(last.from_pet) || {}).name : '')) : '';
      return {
        id: g.id,
        kind: 'group',
        title: aliases.get(g.id) || g.title,
        // официальное название нужно интерфейсу, чтобы показать «у вас своё
        // название для этой группы» и не путать с переименованием для всех
        title_shared: g.title,
        my_title: aliases.get(g.id) || null,
        owner: g.owner_id === owner.id,
        members: groupMemberList(g),
        created_at: g.created_at,
        last: last ? {
          id: last.id,
          text: last.text,
          sticker: !!last.sticker,
          from_owner: last.from_owner,
          from_me: last.from_owner === owner.id,
          from_name: author || '',
          created_at: last.created_at,
        } : null,
        unread: unread[g.id] || 0,
        muted: groupMuted(owner.id, g.id),
        hidden: hidden.has(g.id),
      };
    });
  }

  r.get('/groups', h((req, res) => {
    const owner = requireOwner(req);
    res.json({ groups: groupsForOwner(owner) });
  }));

  /*
   * Создание группы: название и галочки друзей.
   * Друзей проверяем на сервере, а не «на слово» клиенту: добавить в чат
   * постороннего нельзя даже подделав запрос.
   */
  r.post('/groups', h((req, res) => {
    const owner = requireOwner(req);
    if (!A.rateLimit('group:' + owner.id, 10, 3600e3)) throw bad('Слишком много групп за час, подождите', 429);
    const title = A.cleanText(req.body.title, 40) || 'Группа';
    const ids = Array.isArray(req.body.members) ? req.body.members.map(Number).filter(Boolean) : [];
    const unique = [...new Set(ids)].filter((id) => id !== owner.id);
    if (!unique.length) throw bad('Отметьте хотя бы одного друга');
    if (unique.length > 20) throw bad('В группе может быть не больше 20 человек');
    for (const id of unique) {
      if (friendState(owner.id, id) !== 'friends') {
        const o = q.ownerById.get(id);
        throw bad(`Добавить в группу можно только друзей${o ? ' — ' + o.nick + ' не в друзьях' : ''}`, 403);
      }
    }
    const gid = Number(q.createGroup.run(title, owner.id).lastInsertRowid);
    q.addGroupMember.run(gid, owner.id);
    for (const id of unique) q.addGroupMember.run(gid, id);
    const g = q.groupById.get(gid);
    // участникам прилетает пуш: их позвали в общий чат
    for (const id of unique) {
      notifyOwner(id, {
        type: 'tail-message',
        title: `Группа «${title}»`,
        body: `${owner.nick} добавил вас в общий чат`,
        tag: 'group-' + gid,
        url: './?open=group&id=' + gid,
        thread_id: null,
        group_id: gid,
      });
    }
    res.status(201).json({ group: groupsForOwner(owner).find((x) => x.id === gid) || { id: g.id, title: g.title } });
  }));

  /** Состав группы: кто друг, кого ещё можно позвать (только для создателя). */
  r.get('/groups/:id', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    const members = groupMemberList(g);
    const isOwner = g.owner_id === owner.id;
    // «кого можно добавить» знает только создатель: остальным список друзей не нужен
    let friends = [];
    if (isOwner) {
      const inGroup = new Set(members.map((m) => m.owner));
      friends = q.friendsOf.all({ me: owner.id })
        .map((f) => memberCard(f.owner_a === owner.id ? f.owner_b : f.owner_a))
        .filter((c) => c && !inGroup.has(c.id));
    }
    res.json({
      group: {
        id: g.id,
        kind: 'group',
        invites: invitesForGroup(g, owner),
        // своё название видит только тот, кто его задал
        title: (q.groupAliasOf.get(owner.id, g.id) || {}).title || g.title,
        title_shared: g.title,
        my_title: (q.groupAliasOf.get(owner.id, g.id) || {}).title || null,
        owner: isOwner,
        owner_nick: (q.ownerById.get(g.owner_id) || {}).nick || '',
        members,
        friends,
        created_at: g.created_at,
      },
    });
  }));

  /*
   * Переименование группы (шаг 5).
   *
   * Два разных права, и путать их нельзя:
   *
   *   - создатель меняет название для всех (кнопка «Переименовать» в составе
   *     группы) — это название видят все участники, оно же уходит в пуш;
   *   - любой участник может назвать чат по-своему (personal: true) —
   *     «Дачный чат» вместо «Группа 2». Это хранится только у него в
   *     chat_group_alias и никому больше не видно: иначе любой участник
   *     переименовывал бы чат всем, а в пуш-заголовке оказывалось бы чужое
   *     название.
   */
  r.patch('/groups/:id', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    const title = A.cleanText(req.body.title, 40);
    const personal = req.body.personal === true || req.body.personal === '1';
    if (!title) throw bad('Введите название группы');
    if (personal) {
      // пустое личное название = «как у всех»: удаляем псевдоним, не ломая чат
      if (g.title === title) q.dropGroupAlias.run(owner.id, g.id);
      else q.setGroupAlias.run(owner.id, g.id, title);
      return res.json({ ok: true, title, personal: true });
    }
    if (g.owner_id !== owner.id) throw bad('Название для всех меняет только создатель. Можно задать своё название — оно видно только вам', 403);
    /*
     * Личные названия участников устарели — убираем их.
     *
     * «Своё название» вводилось как ярлык поверх общего («Дачный чат» вместо
     * «Группа 2»). Но если создатель потом переименовал группу, у участника
     * с ярлыком оставалось СТАРОЕ название, и выглядело это ровно как баг:
     * «у меня группа называется по-новому, а у соседа — по-старому».
     * Пользователь ждёт, что переименование для всех видно всем, поэтому
     * ярлык, привязанный к прежнему названию, снимаем. Кто захочет — задаст
     * своё название снова, уже от нового.
     */
    q.dropGroupAliasesOf.run(g.id);
    q.renameGroup.run(title, g.id);
    // локальный g пришёл из groupAccess до правки: иначе в ответе и в дальше
    // идущем коде (пуш, тело ответа) осталось бы старое название
    g.title = title;
    // пуш участникам: название изменилось у всех, и в списке чатов оно должно
    // обновиться, а не остаться старым до перезагрузки
    for (const m of q.groupMembers.all(g.id)) {
      if (m.owner_id === owner.id) continue;
      notifyOwner(m.owner_id, {
        type: 'tail-message',
        title: `Группа переименована: «${title}»`,
        body: `${owner.nick} изменил название общего чата`,
        tag: 'group-rename-' + g.id,
        url: './?open=group&id=' + g.id,
        thread_id: null,
        group_id: g.id,
      });
    }
    res.json({ ok: true, title });
  }));

  /*
   * Добавить участников. Только создатель и только друзья создателя:
   * «друг моего друга» — ещё не друг, иначе группа превращается в способ
   * писать незнакомым людям.
   */
  r.post('/groups/:id/members', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    if (g.owner_id !== owner.id) throw bad('Добавлять участников может только создатель группы', 403);
    const ids = Array.isArray(req.body.members) ? req.body.members.map(Number).filter(Boolean) : [];
    const unique = [...new Set(ids)];
    if (!unique.length) throw bad('Отметьте хотя бы одного друга');
    const already = q.groupMembers.all(g.id).length;
    if (already + unique.length > 21) throw bad('В группе может быть не больше 20 человек');
    const added = [];
    for (const id of unique) {
      if (id === g.owner_id) continue;
      if (friendState(owner.id, id) !== 'friends') {
        const o = q.ownerById.get(id);
        throw bad(`Добавить можно только друзей${o ? ' — ' + o.nick + ' не в друзьях' : ''}`, 403);
      }
      if (!q.isGroupMember.get(g.id, id)) { q.addGroupMember.run(g.id, id); added.push(id); }
    }
    for (const id of added) {
      notifyOwner(id, {
        type: 'tail-message',
        title: `Группа «${g.title}»`,
        body: `${owner.nick} добавил вас в общий чат`,
        tag: 'group-' + g.id,
        url: './?open=group&id=' + g.id,
        thread_id: null,
        group_id: g.id,
      });
    }
    res.json({ ok: true, added: added.length, group: { id: g.id, title: g.title, member_list: groupMemberList(g) } });
  }));

  /**
   * Удалить участника: только создатель. Себя создатель убрать не может —
   * иначе в группе не останется того, кто ей управляет.
   */
  r.delete('/groups/:id/members/:ownerId', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    const target = Number(req.params.ownerId);
    if (target === owner.id) {
      if (g.owner_id === owner.id) throw bad('Создатель не может выйти из своей группы — удалите группу целиком', 409);
      // обычный участник уходит сам — это не «удаление», а выход
      q.dropGroupMember.run(g.id, owner.id);
      return res.json({ ok: true, left: true });
    }
    if (g.owner_id !== owner.id) throw bad('Удалять участников может только создатель группы', 403);
    if (target === g.owner_id) throw bad('Создателя из группы удалить нельзя', 403);
    q.dropGroupMember.run(g.id, target);
    res.json({ ok: true, removed: target });
  }));

  /*
   * «Не беспокоить» для группы: пуш и тост не приходят, значок остаётся.
   * minutes = 0 — до утра (по умолчанию 8 часов), -1 — пока не включим,
   * иначе ровно на столько минут. Настройка своя у каждого участника.
   */
  r.post('/groups/:id/mute', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    const minutes = Number(req.body.minutes);
    let until = null;
    if (minutes > 0) until = new Date(Date.now() + Math.min(minutes, 30 * 24 * 60) * 60e3).toISOString();
    else if (minutes === 0) until = new Date(Date.now() + 8 * 3600e3).toISOString();
    // minutes < 0 — «пока не включу»: until = NULL
    q.muteGroup.run(owner.id, g.id, until);
    res.json({ ok: true, muted: true, until });
  }));

  r.delete('/groups/:id/mute', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    q.unmuteGroup.run(owner.id, g.id);
    res.json({ ok: true, muted: false });
  }));

  /*
   * Скрыть переписку из списка (не удалить!). Общий чат остаётся на месте:
   * у остальных участников он как был, сообщения не пропадают. Новое
   * сообщение само вернёт строку в список — иначе человек пропустит ответ.
   */
  r.post('/chats/:kind/:id/hide', h((req, res) => {
    const owner = requireOwner(req);
    const kind = String(req.params.kind);
    if (kind !== 'group' && kind !== 'thread') throw bad('Неизвестный тип переписки');
    const id = Number(req.params.id);
    if (kind === 'group') groupAccess(owner, id);
    else threadAccess(owner, id);
    q.hideChat.run(owner.id, kind, id);
    res.json({ ok: true, kind, id, hidden: true });
  }));

  r.delete('/chats/:kind/:id/hide', h((req, res) => {
    const owner = requireOwner(req);
    const kind = String(req.params.kind);
    if (kind !== 'group' && kind !== 'thread') throw bad('Неизвестный тип переписки');
    const id = Number(req.params.id);
    if (kind === 'group') groupAccess(owner, id);
    else threadAccess(owner, id);
    q.unhideChat.run(owner.id, kind, id);
    res.json({ ok: true, kind, id, hidden: false });
  }));

  /*
   * Ссылка-приглашение. Создатель получает её один раз (токен в базе не
   * хранится), срок — сутки по умолчанию, входов — до 20.
   */
  r.post('/groups/:id/invite', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    if (g.owner_id !== owner.id) throw bad('Приглашение создаёт только создатель группы', 403);
    if (!A.rateLimit('invite:' + owner.id, 20, 3600e3)) throw bad('Слишком много приглашений за час', 429);
    const hours = Math.min(Math.max(Number(req.body.hours) || 24, 1), 24 * 14);
    const expires = new Date(Date.now() + hours * 3600e3).toISOString();
    const token = crypto.randomBytes(16).toString('hex');
    q.createInvite.run(inviteHash(token), g.id, owner.id, expires, 20);
    res.status(201).json({
      invite: { token, link: inviteLink(token), expires_at: expires, max_uses: 20 },
    });
  }));

  /** Отозвать все приглашения группы — старые ссылки перестают работать. */
  r.delete('/groups/:id/invite', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    if (g.owner_id !== owner.id) throw bad('Отозвать приглашения может только создатель', 403);
    q.dropInvitesOfGroup.run(g.id);
    res.json({ ok: true });
  }));

  /**
   * Что даёт ссылка — до вступления. Отвечаем без сессии: человек мог открыть
   * ссылку до входа, и ему нужно увидеть, куда его зовут.
   */
  r.get('/invites/:token', h((req, res) => {
    const inv = q.inviteByHash.get(inviteHash(req.params.token));
    if (!inv) throw bad('Ссылка недействительна или отозвана', 404);
    const g = q.groupById.get(inv.group_id);
    if (!g) throw bad('Группы больше нет', 404);
    const expired = new Date(inv.expires_at).getTime() < Date.now();
    const used = inv.uses >= inv.max_uses;
    const members = groupMemberList(g);
    res.json({
      group: { id: g.id, title: g.title, members: members.length, member_list: members.slice(0, 6).map((m) => ({ nick: m.nick, avatar: m.avatar })) },
      owner_nick: (q.ownerById.get(g.owner_id) || {}).nick || '',
      expired,
      used_up: used,
      usable: !expired && !used,
      expires_at: inv.expires_at,
    });
  }));

  /** Вступить по ссылке: сам, без добавления в друзья. */
  r.post('/invites/:token/join', h((req, res) => {
    const owner = requireOwner(req);
    const hash = inviteHash(req.params.token);
    const inv = q.inviteByHash.get(hash);
    if (!inv) throw bad('Ссылка недействительна или отозвана', 404);
    if (new Date(inv.expires_at).getTime() < Date.now()) throw bad('Срок действия ссылки истёк', 410);
    const g = q.groupById.get(inv.group_id);
    if (!g) throw bad('Группы больше нет', 404);
    if (q.isGroupMember.get(g.id, owner.id)) return res.json({ ok: true, group: { id: g.id, title: g.title }, already: true });
    if (inv.uses >= inv.max_uses) throw bad('По этой ссылке уже вступили — попросите новую', 410);
    if (q.groupMembers.all(g.id).length >= 21) throw bad('В группе уже 21 участник — больше нельзя', 409);
    q.addGroupMember.run(g.id, owner.id);
    q.bumpInviteUse.run(hash);
    // создателю приятно знать, кто пришёл по его ссылке
    notifyOwner(g.owner_id, {
      type: 'tail-message',
      title: `Группа «${g.title}»`,
      body: `${owner.nick} присоединился по вашей ссылке`,
      tag: 'group-' + g.id,
      url: './?open=group&id=' + g.id,
      thread_id: null,
      group_id: g.id,
    });
    res.status(201).json({ ok: true, group: { id: g.id, title: g.title } });
  }));

  /** Удалить группу целиком — только создатель. Сообщения уходят вместе с ней. */
  r.delete('/groups/:id', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    if (g.owner_id !== owner.id) throw bad('Удалить группу может только создатель', 403);
    const members = q.groupMembers.all(g.id).map((m) => m.owner_id).filter((id) => id !== owner.id);
    q.dropGroupMessages.run(g.id);
    q.dropInvitesOfGroup.run(g.id);
    q.deleteGroup.run(g.id);
    for (const id of members) {
      notifyOwner(id, {
        type: 'tail-message',
        title: `Группа «${g.title}»`,
        body: 'Группа удалена создателем',
        tag: 'group-' + g.id,
        url: './#nearby',
        thread_id: null,
      });
    }
    res.json({ ok: true });
  }));

  r.post('/groups/:id/read', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    /*
     * Здесь намеренно НЕ снимаем скрытие: чат может быть открыт в фоне,
     * пока человек скрывает его в другом окне, и «скрыть» тут же отменялось
     * бы опросом. Скрытие снимают только осознанные действия: новое
     * сообщение после скрытия или ответ самого человека.
     */
    const last = q.lastGroupMessage.get(g.id);
    const id = Math.max(0, Math.min(Number(req.body.last_id) || 0, last ? last.id : 0));
    q.markGroupRead.run(owner.id, g.id, id);
    res.json({ ok: true, last_id: id, unread: unreadTotal(owner.id) });
  }));

  r.get('/groups/:id/messages', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    const after = Number(req.query.after) || 0;
    // before= — история вверх куском; after= — что нового (опрос чата)
    const before = Number(req.query.before) || 0;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    let rowsRaw;
    let hasMore = false;
    if (before) {
      const chunk = q.groupMessagesBefore.all(g.id, before, limit);
      hasMore = chunk.length === limit;
      const first = q.firstGroupMessage.get(g.id);
      if (first && chunk.length && chunk[chunk.length - 1].id <= first.id) hasMore = false;
      rowsRaw = chunk.reverse();
    } else if (!after) {
      // первая загрузка — последние limit сообщений, история выше — по before=
      const chunk = q.groupMessagesBefore.all(g.id, Number.MAX_SAFE_INTEGER, limit);
      rowsRaw = chunk.reverse();
      hasMore = chunk.length === limit;
      const first = q.firstGroupMessage.get(g.id);
      if (first && rowsRaw.length && rowsRaw[0].id <= first.id) hasMore = false;
    } else {
      rowsRaw = q.groupMessages.all(g.id, after);
    }
    const rows = rowsRaw.map((m) => {
      const pet = m.from_pet ? q.petById.get(m.from_pet) : null;
      const author = q.ownerById.get(m.from_owner);
      return {
        id: m.id,
        from_me: m.from_owner === owner.id,
        from_owner: m.from_owner,
        // Имя автора нужно в ленте: в группе несколько собеседников.
        // Подпись берём снимком из сообщения (sender_name): человек мог потом
        // переименовать собаку или сменить «от чьего имени писать», и старые
        // сообщения не должны задним числом менять автора. Старые сообщения
        // без снимка подписываем кличкой, как было.
        author: m.sender_name || (pet && pet.name) || (author && author.nick) || 'Участник',
        author_as: m.sender_as || 'pet',
        avatar: (pet && pet.avatar) || '🐕',
        text: m.text,
        sticker: !!m.sticker,
        created_at: m.created_at,
      };
    });
    res.json({
      group: {
        id: g.id,
        title: (q.groupAliasOf.get(owner.id, g.id) || {}).title || g.title,
        title_shared: g.title,
        my_title: (q.groupAliasOf.get(owner.id, g.id) || {}).title || null,
        owner: g.owner_id === owner.id,
        members: groupMemberList(g),
      },
      messages: rows,
      has_more: hasMore,
    });
  }));

  r.post('/groups/:id/messages', h((req, res) => {
    const owner = requireOwner(req);
    const g = groupAccess(owner, req.params.id);
    q.unhideChat.run(owner.id, 'group', g.id);
    if (!A.rateLimit('msg:' + owner.id, 60, 60e3)) throw bad('Слишком много сообщений, подождите минуту', 429);
    const sticker = !!req.body.sticker;
    const text = A.cleanText(req.body.text, MAX_MESSAGE);
    if (!text) throw bad('Пустое сообщение');
    if (sticker && !A.STICKERS.includes(text)) throw bad('Неизвестный стикер');
    const myPet = q.petsOf.all(owner.id)[0] || null;
    // «от чьего имени»: выбирается в профиле, здесь — снимок подписи
    const sender = senderOf(owner, myPet);
    const id = Number(q.addGroupMessage.run(
      g.id, owner.id, myPet ? myPet.id : null, text, sticker ? 1 : 0, sender.as, sender.name,
    ).lastInsertRowid);
    // пуш всем, кроме себя: в группе это несколько человек.
    // Заголовок — «кто · где»: на заблокированном экране сразу видно, кто
    // пишет и в какой группе. Кому включено «не беспокоить» — не шлём.
    for (const m of q.groupMembers.all(g.id)) {
      if (m.owner_id === owner.id) continue;
      if (groupMuted(m.owner_id, g.id)) continue;
      notifyOwner(m.owner_id, {
        type: 'tail-message',
        // в пуше — так, как человек сам себя подписал (кличка, ник или имя),
        // и с названием группы, которое видит получатель (мог задать своё)
        title: `${sender.name} · ${(q.groupAliasOf.get(m.owner_id, g.id) || {}).title || g.title}`,
        body: pushBody(text, sticker),
        tag: 'group-' + g.id,
        url: './?open=group&id=' + g.id,
        thread_id: null,
        group_id: g.id,
      });
    }
    res.status(201).json({
      message: {
        id,
        from_me: true,
        from_owner: owner.id,
        author: sender.name,
        author_as: sender.as,
        avatar: (myPet && myPet.avatar) || '🐕',
        text,
        sticker,
        created_at: new Date().toISOString(),
      },
    });
  }));

  /* Переписки. */
  r.get('/threads', h((req, res) => {
    const owner = requireOwner(req);
    const myPets = q.petsOf.all(owner.id);
    const byId = new Map(myPets.map((p) => [p.id, p]));
    const unread = unreadMap(owner.id);
    const hiddenThreads = hiddenSet(owner).thread;
    const out = [];
    for (const t of q.threadsOfPet.all(owner.id, owner.id)) {
      const mine = byId.get(t.pet_a) || byId.get(t.pet_b);
      const peerId = t.pet_a === mine.id ? t.pet_b : t.pet_a;
      const peer = peerPet(peerId);
      if (!peer) continue;
      const last = q.lastMessage.get(t.id);
      out.push({
        id: t.id,
        my_pet: { id: mine.id, name: mine.name, avatar: mine.avatar },
        peer,
        last: last ? { id: last.id, text: last.text, from_pet: last.from_pet, created_at: last.created_at } : null,
        // сколько в диалоге не прочитано (по отметкам на сервере, а не в браузере)
        unread: (unread[String(t.id)] || unread[t.id] || {}).n || 0,
        hidden: hiddenThreads.has(t.id),
      });
    }
    out.sort((a, b) => String(b.last && b.last.created_at).localeCompare(String(a.last && a.last.created_at)));
    res.json({ threads: out });
  }));

  r.post('/threads', h((req, res) => {
    const owner = requireOwner(req);
    const mine = myPetOr403(owner, req.body.pet_id);
    const peerId = Number(req.body.peer_pet_id);
    const peer = q.petById.get(peerId);
    if (!peer) throw bad('Питомец не найден', 404);
    if (peer.owner_id === owner.id) throw bad('Это ваш питомец');
    if (q.blockedByOther.get(peer.owner_id, mine.id) || q.blockedByOther.get(owner.id, peer.id)) {
      throw bad('Переписка недоступна', 403);
    }
    // блокировка человека целиком: ни начать, ни продолжить переписку нельзя
    if (q.blocksMe.get(owner.id, peer.owner_id)) throw bad('Вы заблокировали этого человека', 403);
    if (q.blocksMe.get(peer.owner_id, owner.id)) throw bad('Этот человек недоступен для переписки', 403);
    // скрытный профиль: писать может только друг
    const peerOwner = q.ownerById.get(peer.owner_id);
    if (peerOwner && peerOwner.privacy === 'friends' && friendState(owner.id, peerOwner.id) !== 'friends') {
      throw bad('Этот человек принимает сообщения только от друзей', 403);
    }
    const a = Math.min(mine.id, peer.id);
    const b = Math.max(mine.id, peer.id);
    let t = q.threadByPets.get(a, b);
    if (!t) t = q.threadById.get(Number(q.createThread.run(a, b).lastInsertRowid));
    res.status(201).json({ thread: { id: t.id, my_pet: publicPet(mine), peer: publicPet(peer) } });
  }));

  /** Проверка: переписка принадлежит владельцу, возвращает мою сторону и собеседника. */
  function threadAccess(owner, threadId, opts) {
    const myPets = q.petsOf.all(owner.id);
    const t = q.threadById.get(Number(threadId));
    if (!t) throw bad('Переписка не найдена', 404);
    const mine = myPets.find((p) => p.id === t.pet_a || p.id === t.pet_b);
    if (!mine) throw bad('Нет доступа к переписке', 403);
    const peerId = t.pet_a === mine.id ? t.pet_b : t.pet_a;
    const peer = peerPet(peerId);
    // собеседник мог удалить питомца: это не повод отдавать 404 в диалоге
    if (!peer) throw bad('Собеседник удалил питомца — переписка больше недоступна', 410);
    if (!(opts && opts.ignoreBlock)) {
      if (q.blockedByOther.get(owner.id, peer.id)) throw bad('Вы заблокировали этого питомца', 403);
      const peerOwner = q.petById.get(peer.id).owner_id;
      if (q.blockedByOther.get(peerOwner, mine.id)) throw bad('Переписка недоступна', 403);
      if (q.blocksMe.get(owner.id, peerOwner)) throw bad('Вы заблокировали этого человека', 403);
      if (q.blocksMe.get(peerOwner, owner.id)) throw bad('Переписка недоступна', 403);
    }
    return { t, mine, peer };
  }

  /* Отметка прочтения: клиент сам решает, когда чат действительно прочитан. */
  r.post('/threads/:id/read', h((req, res) => {
    const owner = requireOwner(req);
    const { t } = threadAccess(owner, req.params.id);
    // скрытие снимает ответ (ниже) или новое сообщение — не фоновое чтение
    const last = q.lastMessage.get(t.id);
    const id = Math.max(0, Math.min(Number(req.body.last_id) || 0, last ? last.id : 0));
    q.markRead.run(owner.id, t.id, id);
    res.json({ ok: true, last_id: id, unread: unreadTotal(owner.id) });
  }));

  r.get('/threads/:id', h((req, res) => {
    const owner = requireOwner(req);
    const { t, mine, peer } = threadAccess(owner, req.params.id);
    // старые сообщения без снимка подписи показываем кличкой собеседника
    const peerName = (peer && peer.name) || '';
    const after = Number(req.query.after) || 0;
    const before = Number(req.query.before) || 0;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    /*
     * Два способа читать переписку:
     *   after=  — «что нового» (опрос открытого чата), вверх по возрастанию;
     *   before= — «что было раньше» (прокрутка к началу), приходит куском
     *             limit сообщений и поднимается по возрастанию id.
     * has_more говорит, есть ли ещё история выше — по нему клиент решает,
     * показывать ли «Показать более раннее».
     */
    let rows;
    let hasMore = false;
    if (before) {
      const chunk = q.messagesBefore.all(t.id, before, limit);
      hasMore = chunk.length === limit;
      const first = q.firstMessage.get(t.id);
      if (first && chunk.length && chunk[chunk.length - 1].id <= first.id) hasMore = false;
      rows = chunk.reverse();
    } else {
      /*
       * Первая загрузка — по умолчанию «последние limit сообщений», а не
       * «первые 200»: в живом чате нужны свежие, а не самые старые. Курсор
       * after= (опрос чата) листает вперёд порциями по 200 без изменений.
       */
      if (!after) {
        const chunk = q.messagesBefore.all(t.id, Number.MAX_SAFE_INTEGER, limit);
        rows = chunk.reverse();
        hasMore = chunk.length === limit;
        const first = q.firstMessage.get(t.id);
        if (first && rows.length && rows[0].id <= first.id) hasMore = false;
      } else {
        rows = q.messages.all(t.id, after);
      }
    }
    const mapped = rows.map((m) => ({
      id: m.id,
      from_me: m.from_pet === mine.id,
      // подпись автора снимком: в личной переписке видно, от чьего имени
      // написал собеседник («Бублик» или «@anya» или «Аня»)
      author: m.from_pet === mine.id ? undefined : (m.sender_name || peerName),
      text: m.text,
      sticker: !!m.sticker,
      created_at: m.created_at,
    }));
    res.json({ thread: { id: t.id, my_pet: publicPet(mine), peer }, messages: mapped, has_more: hasMore });
  }));

  r.post('/threads/:id/messages', h((req, res) => {
    const owner = requireOwner(req);
    const { t, mine, peer } = threadAccess(owner, req.params.id);
    if (!A.rateLimit('msg:' + owner.id, 60, 60e3)) throw bad('Слишком много сообщений, подождите минуту', 429);
    const sticker = !!req.body.sticker;
    const text = A.cleanText(req.body.text, MAX_MESSAGE);
    if (!text) throw bad('Пустое сообщение');
    if (sticker && !A.STICKERS.includes(text)) throw bad('Неизвестный стикер');
    // «от чьего имени»: кличка, ник или имя — снимок на момент отправки
    const sender = senderOf(owner, mine);
    const id = Number(q.addMessage.run(t.id, mine.id, text, sticker ? 1 : 0, sender.as, sender.name).lastInsertRowid);
    q.unhideChat.run(owner.id, 'thread', t.id);
    // пуш собеседнику: придёт, даже если приложение закрыто
    const peerOwnerId = q.petById.get(peer.id).owner_id;
    notifyOwner(peerOwnerId, {
      type: 'tail-message',
      title: `${mine.avatar || '🐕'} ${sender.name}`,
      body: pushBody(text, sticker),
      tag: 'msg-' + t.id,
      url: '/#nearby',
      thread_id: t.id,
    });
    res.status(201).json({
      message: { id, from_me: true, author: sender.name, author_as: sender.as, text, sticker, created_at: new Date().toISOString() },
      peer,
    });
  }));

  /* ================= география ================= */

  /*
   * Район, в котором находится человек: «Хамовники», «Пресненский» и т.п.
   * Вход — координаты, выход — только название (точный адрес не возвращаем и
   * не храним). Кэш на ~1 км ячейку: соседи получают ответ мгновенно.
   */
  r.get('/geo/district', h(async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw bad('Нужны координаты');
    }
    if (!A.rateLimit('geo:' + ip(req), 120, 3600e3)) throw bad('Слишком много запросов, подождите', 429);
    if (!geo) return res.json({ district: null, available: false });
    const out = await geo.district(lat, lng);
    res.json({ district: out.label || null, available: true, cached: !!out.cached });
  }));

  /* Места вокруг точки: клиники, зоомагазины, груминг, парки и площадки из
     OpenStreetMap. Нужны, когда человек вне Москвы: держать в приложении
     адреса всех городов страны бессмысленно, они устаревают за месяц. */
  r.get('/geo/places', h(async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const radius = Number(req.query.radius) || 15;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw bad('Нужны координаты');
    }
    if (radius < 1 || radius > 50) throw bad('Радиус — от 1 до 50 км');
    if (!A.rateLimit('osm:' + ip(req), 60, 3600e3)) throw bad('Слишком много запросов, подождите', 429);
    const cityId = A.cleanText(req.query.city || '', 40).toLowerCase();
    const cityName = A.cleanText(req.query.city_name || '', 60);
    const loader = osmLoader || (o => osm.places(lat, lng, radius, o));
    const out = await loader({ lat, lng, radius, cityId, cityName });
    res.json({
      places: out.places || [],
      available: out.available !== false,
      cached: !!out.cached,
      // partial: какой-то тип мест не успел — клиент повторит запрос позже
      partial: !!out.partial,
      source: 'OpenStreetMap',
    });
  }));

  /* ================= друзья ================= */

  /* Кто у меня в друзьях, кто ждёт ответа и кому я отправил заявку. */
  r.get('/friends', h((req, res) => {
    const owner = requireOwner(req);
    const byId = (id) => q.ownerById.get(id);
    const friends = q.friendsOf.all({ me: owner.id }).map((f) => {
      const other = byId(f.owner_a === owner.id ? f.owner_b : f.owner_a);
      if (!other) return null;
      const pres = q.openPresenceOfOwner.get(other.id) || null;
      return Object.assign(ownerCard(other), {
        state: 'friends',
        since: f.accepted_at,
        // «гуляет рядом»: у друга включён статус — показываем, до какого времени
        presence: pres ? { until: pres.until, pet: { id: pres.pet_id, name: pres.name, avatar: pres.avatar } } : null,
      });
    }).filter(Boolean);
    const incoming = q.pendingFor.all({ me: owner.id }).map((f) => {
      const other = byId(f.owner_a === owner.id ? f.owner_b : f.owner_a);
      return other ? Object.assign(ownerCard(other), { state: 'pending_in', asked_at: f.created_at }) : null;
    }).filter(Boolean);
    const outgoing = q.pendingAbout.all(owner.id).map((f) => {
      const other = byId(f.owner_a === owner.id ? f.owner_b : f.owner_a);
      return other ? Object.assign(ownerCard(other), { state: 'pending_out', asked_at: f.created_at }) : null;
    }).filter(Boolean);
    res.json({ friends, incoming, outgoing, privacy: owner.privacy || 'public' });
  }));

  /* Заявка в друзья по нику. */
  r.post('/friends', h((req, res) => {
    const owner = requireOwner(req);
    if (!A.rateLimit('friend:' + owner.id, 30, 3600e3)) throw bad('Слишком много заявок, попробуйте позже', 429);
    const nick = String(req.body.nick || '').trim().toLowerCase();
    const other = q.ownerByNickExact.get(nick);
    if (!other) throw bad('Такого ника нет. Проверьте написание', 404);
    if (other.id === owner.id) throw bad('Нельзя добавить себя в друзья');
    // уведомлений от того, кого заблокировал, быть не должно — в обе стороны
    if (q.blocksMe.get(owner.id, other.id)) throw bad('Этот человек недоступен', 403);
    if (q.blocksMe.get(other.id, owner.id)) throw bad('Этот человек недоступен', 403);
    const state = friendState(owner.id, other.id);
    if (state === 'friends') throw bad('Вы уже друзья', 409);
    if (state === 'pending_out') throw bad('Заявка уже отправлена — ждём ответа', 409);
    const p = pair(owner.id, other.id);
    if (state === 'pending_in') {
      // он уже звал меня — сразу принимаем
      q.acceptFriend.run(p);
      return res.json({ ok: true, state: 'friends', friend: ownerCard(other) });
    }
    q.addFriend.run(Object.assign({ me: owner.id }, p));
    res.status(201).json({ ok: true, state: 'pending_out', friend: ownerCard(other) });
  }));

  /* Ответ на заявку: accept = true принимает, иначе отклоняет. */
  r.post('/friends/:id/accept', h((req, res) => {
    const owner = requireOwner(req);
    const other = q.ownerById.get(Number(req.params.id));
    if (!other) throw bad('Пользователь не найден', 404);
    const state = friendState(owner.id, other.id);
    if (state !== 'pending_in') throw bad('Нет заявки от этого человека', 409);
    q.acceptFriend.run(pair(owner.id, other.id));
    res.json({ ok: true, state: 'friends', friend: ownerCard(other) });
  }));

  r.post('/friends/:id/decline', h((req, res) => {
    const owner = requireOwner(req);
    const other = q.ownerById.get(Number(req.params.id));
    if (!other) throw bad('Пользователь не найден', 404);
    if (friendState(owner.id, other.id) === 'none') throw bad('Заявки нет', 409);
    q.dropFriend.run(pair(owner.id, other.id));
    res.json({ ok: true, state: 'none' });
  }));

  /* Удалить из друзей (или отменить свою заявку). */
  r.delete('/friends/:id', h((req, res) => {
    const owner = requireOwner(req);
    const other = q.ownerById.get(Number(req.params.id));
    if (!other) throw bad('Пользователь не найден', 404);
    q.dropFriend.run(pair(owner.id, other.id));
    res.json({ ok: true, state: 'none' });
  }));

  /* ================= поиск людей ================= */

  /*
   * Поиск по нику. Скрытные аккаунты (privacy = 'friends') не находятся:
   * их видно только друзьям — через список друзей.
   */
  r.get('/search', h((req, res) => {
    const owner = requireOwner(req);
    const term = String(req.query.q || '').trim().toLowerCase();
    if (term.length < 2) throw bad('Введите хотя бы 2 символа ника');
    if (!A.rateLimit('search:' + owner.id, 60, 60e3)) throw bad('Слишком часто, подождите минуту', 429);
    const like = '%' + term.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
    const blocked = blockedSet(owner.id);
    const found = q.searchOwners.all(like, owner.id)
      .filter((o) => !blocked.has(o.id) && !q.blocksMe.get(o.id, owner.id))
      // приватный аккаунт находится только друзьями
      .filter((o) => visibleTo(owner.id, o))
      .slice(0, 12)
      .map((o) => Object.assign(ownerCard(o), { state: friendState(owner.id, o.id) }));
    res.json({ results: found, query: term });
  }));

  /* Карточка человека по нику: для «написать, даже если не рядом». */
  r.get('/people/:nick', h((req, res) => {
    const owner = requireOwner(req);
    const other = q.ownerByNickExact.get(String(req.params.nick || '').trim().toLowerCase());
    if (!other || other.id === owner.id) throw bad('Пользователь не найден', 404);
    if (q.blocksMe.get(owner.id, other.id) || q.blocksMe.get(other.id, owner.id)) throw bad('Этот человек недоступен', 403);
    const state = friendState(owner.id, other.id);
    const canSee = other.privacy !== 'friends' || state === 'friends';
    if (!canSee) throw bad('Профиль скрыт настройками приватности', 403);
    res.json({ person: Object.assign(ownerCard(other), { state }) });
  }));

  /* ================= приватность и блокировки ================= */

  /* Статус приватности: public — видно всем, friends — только друзьям. */
  r.post('/settings/privacy', h((req, res) => {
    const owner = requireOwner(req);
    const value = String(req.body.privacy || '');
    if (!['public', 'friends'].includes(value)) throw bad('Неизвестный режим приватности');
    q.setPrivacy.run(value, owner.id);
    res.json({ ok: true, privacy: value, text: value === 'friends'
      ? 'Ник скрыт: находить и видеть вас в «рядом» могут только друзья'
      : 'Ник открыт: вас можно найти по нику и увидеть в «рядом»' });
  }));

  /* Кого я заблокировал. */
  r.get('/blocks', h((req, res) => {
    const owner = requireOwner(req);
    const rows = q.blockedOwners.all(owner.id).map((r) => {
      const o = q.ownerById.get(r.blocked_owner);
      return o ? { id: o.id, nick: o.nick } : null;
    }).filter(Boolean);
    res.json({ blocked: rows });
  }));

  /* Заблокировать человека целиком: он не пишет и не видит меня. */
  r.post('/blocks', h((req, res) => {
    const owner = requireOwner(req);
    const target = req.body.owner_id ? q.ownerById.get(Number(req.body.owner_id)) : q.ownerByNickExact.get(String(req.body.nick || '').trim().toLowerCase());
    if (!target) throw bad('Пользователь не найден', 404);
    if (target.id === owner.id) throw bad('Нельзя заблокировать себя');
    q.blockOwner.run(owner.id, target.id);
    // заодно снимаем дружбу: у заблокированного не должно быть доступа
    q.dropFriend.run(pair(owner.id, target.id));
    res.status(201).json({ ok: true, blocked: { id: target.id, nick: target.nick } });
  }));

  r.delete('/blocks/:id', h((req, res) => {
    const owner = requireOwner(req);
    q.unblockOwner.run(owner.id, Number(req.params.id));
    res.json({ ok: true });
  }));

  /* ================= пуш-подписки ================= */

  /* Публичный ключ VAPID: клиенту нужен для PushManager.subscribe. */
  r.get('/push/key', h((req, res) => {
    const owner = requireOwner(req);
    if (!push) return res.json({ enabled: false, reason: 'push-модуль недоступен' });
    res.json({ enabled: true, key: push.publicKey, subscriptions: q.subsOf.all(owner.id).length });
  }));

  /*
   * Регистрация подписки браузера. Храним только endpoint и ключи шифрования —
   * это адрес доставки, персональных данных в нём нет. Одна подписка = одно
   * устройство; повторная регистрация обновляет владельца (например, после
   * смены аккаунта на том же телефоне).
   */
  r.post('/push/subscribe', h((req, res) => {
    const owner = requireOwner(req);
    const sub = req.body && req.body.subscription;
    if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) throw bad('Нужна подписка браузера');
    if (String(sub.endpoint).length > 900) throw bad('Слишком длинный endpoint');
    q.addSub.run(owner.id, String(sub.endpoint), String(sub.keys.p256dh), String(sub.keys.auth), A.cleanText(req.body.ua, 120) || null);
    res.status(201).json({ ok: true, subscriptions: q.subsOf.all(owner.id).length });
  }));

  r.delete('/push/subscribe', h((req, res) => {
    const owner = requireOwner(req);
    const endpoint = String((req.body && req.body.endpoint) || req.query.endpoint || '');
    if (endpoint) q.dropSub.run(endpoint);
    else q.dropSubsOf.run(owner.id);
    res.json({ ok: true, subscriptions: q.subsOf.all(owner.id).length });
  }));

  /*
   * Лёгкий опрос «есть ли новое»: отдаёт только счётчики и последнее сообщение
   * (текст + от кого), чтобы приложение могло показать значок и пуш, не
   * выгружая всю переписку каждые 12 секунд.
   */
  r.get('/inbox', h((req, res) => {
    const owner = requireOwner(req);
    if (!A.rateLimit('inbox:' + owner.id, 240, 60e3)) throw bad('Слишком часто, подождите минуту', 429);
    const unread = unreadMap(owner.id);
    const threads = q.threadsOfPet.all(owner.id, owner.id);
    const items = [];
    for (const t of threads) {
      const u = unread[String(t.id)] || unread[t.id];
      if (!u || !u.n) continue;
      const mine = q.petsOf.all(owner.id).find((p) => p.id === t.pet_a || p.id === t.pet_b);
      if (!mine) continue;
      const peerId = t.pet_a === mine.id ? t.pet_b : t.pet_a;
      const peer = peerPet(peerId);
      if (!peer) continue;
      const last = q.lastMessage.get(t.id);
      items.push({
        thread_id: t.id,
        peer: { id: peer.id, name: peer.name, avatar: peer.avatar },
        unread: u.n,
        last: last ? { id: last.id, text: last.text, from_pet: last.from_pet, created_at: last.created_at } : null,
      });
    }
    // группы — в тот же опрос: значок должен учитывать и общий чат.
    // muted едет вместе с элементом: тихая группа даёт значок, но без тоста.
    for (const g of groupsForOwner(owner)) {
      if (!g.unread || !g.last) continue;
      items.push({
        thread_id: null,
        group_id: g.id,
        kind: 'group',
        title: g.title,
        peer: { id: null, name: g.title, avatar: '👥' },
        unread: g.unread,
        muted: g.muted,
        last: {
          id: g.last.id,
          text: g.last.text,
          from_pet: null,
          from_name: g.last.from_name,
          created_at: g.last.created_at,
        },
      });
    }
    items.sort((a, b) => String(b.last && b.last.created_at).localeCompare(String(a.last && a.last.created_at)));
    res.json({ unread: items.reduce((n, i) => n + i.unread, 0), items });
  }));

  /* Жалоба (3 тапа: меню → причина → отправка). */
  r.post('/report', h((req, res) => {
    const owner = requireOwner(req);
    const reason = A.cleanText(req.body.reason, 40);
    if (!['spam', 'rude', 'adult', 'other'].includes(reason)) throw bad('Неизвестная причина');
    const threadId = req.body.thread_id ? Number(req.body.thread_id) : null;
    const petId = req.body.pet_id ? Number(req.body.pet_id) : null;
    if (threadId) threadAccess(owner, threadId); // проверяем, что переписка своя
    q.addReport.run(owner.id, threadId, petId, reason);
    res.status(201).json({ ok: true, text: 'Жалоба отправлена модератору' });
  }));

  /* Блокировка. */
  r.post('/block', h((req, res) => {
    const owner = requireOwner(req);
    const petId = Number(req.body.pet_id);
    const pet = q.petById.get(petId);
    if (!pet) throw bad('Питомец не найден', 404);
    if (pet.owner_id === owner.id) throw bad('Нельзя заблокировать себя');
    q.block.run(owner.id, petId);
    // блокируем и человека: у него может быть несколько собак
    q.blockOwner.run(owner.id, pet.owner_id);
    res.status(201).json({ ok: true });
  }));

  /* Согласие на обработку ПДн (152-ФЗ): фиксируем дату и версию текста. */
  r.post('/auth/consent', h((req, res) => {
    const owner = requireOwner(req);
    const ver = A.cleanText(req.body.version, 40) || CONSENT_VERSION;
    q.setConsent.run(ver, owner.id);
    res.json({ ok: true, consent_at: new Date().toISOString(), version: ver });
  }));

  /* Мои данные: право на доступ и переносимость (ст. 14, 20 152-ФЗ). */
  r.get('/my-data', h((req, res) => {
    const owner = requireOwner(req);
    // Выгрузка читает всю переписку и все сообщения — самая дорогая операция
    // приложения. 10 раз в час хватает человеку и отсекает злоупотребление.
    if (!A.rateLimit('mydata:' + owner.id, 10, 3600e3)) throw bad('Выгрузку можно запросить не чаще 10 раз в час', 429);
    const nick = owner.nick;
    const pets = mePets(owner.id);
    // переписка выгружается целиком: блокировка ограничивает общение, но не право на доступ к своим данным
    const threads = q.myThreads.all(owner.id, owner.id).map((t) => {
      const thread = threadAccess(owner, t.id, { ignoreBlock: true });
      return {
        id: t.id,
        peer: thread.peer,
        my_pet: publicPet(thread.mine),
        messages: q.threadMessages.all(t.id).map((m) => ({
          id: m.id,
          from_me: m.from_pet === thread.mine.id,
          text: m.text,
          sticker: !!m.sticker,
          created_at: m.created_at,
        })),
      };
    });
    res.json({
      exported_at: new Date().toISOString(),
      // устройства, с которых выполнен вход: тоже данные субъекта (ст. 14 152-ФЗ)
      devices: q.sessionsOf.all(owner.id).map((x) => ({
        created_at: x.created_at,
        last_seen_at: x.last_seen_at || x.created_at,
        expires_at: x.expires_at,
      })),
      account: {
        nick,
        // своя почта в выгрузке — право на доступ к своим данным (ст. 14):
        // человек должен видеть всё, что о нём хранится, включая адрес
        name: owner.name || '',
        email: owner.email || '',
        chat_alias: normalizeChatAlias((q.petsOf.all(owner.id)[0] || {}).chat_alias),
        privacy: owner.privacy || 'public',
        friends: q.friendsOf.all({ me: owner.id }).length,
        created_at: owner.created_at,
        consent_at: owner.consent_at || null,
        consent_version: owner.consent_ver || null,
        delete_requested_at: owner.delete_requested_at || null,
      },
      pets,
      threads,
      reports: q.myReports.all(owner.id),
      // свои метки опасностей: право на доступ к своим данным — выгружаем всё,
      // что о человеке хранится, включая поставленные им метки
      hazards: q.myHazards.all(owner.id).map((h) => ({
        id: h.id,
        type: h.type,
        // своего автора человек и так знает, а место у него сохранено зоной
        lat: h.zone_lat,
        lng: h.zone_lng,
        comment: h.comment || '',
        confirms: h.confirms || 0,
        created_at: h.created_at,
      })),
      note: 'Точные координаты не хранятся: только приблизительная зона ~200 м (у меток опасностей — ~240 м). Пароль хранится как хеш и не выгружается.',
    });
  }));

  /* Удаление аккаунта: 30 дней на отмену, потом стираем всё каскадом. */
  r.post('/account/delete', h((req, res) => {
    const owner = requireOwner(req);
    if (!A.verifyPassword(req.body.password, owner.password_hash)) {
      throw bad('Пароль не совпал — удаление не начато', 403);
    }
    q.requestDelete.run(owner.id);
    q.dropSubsOf.run(owner.id); // на телефон больше не придёт ни одного пуша
    const token = A.parseCookies(req.headers.cookie)[A.SESSION_COOKIE];
    if (token) q.dropSession.run(token);
    q.dropAllSessions.run(owner.id);
    res.setHeader('Set-Cookie', A.clearCookie(req));
    res.json({
      ok: true,
      text: 'Аккаунт удаляется. Данные стираются через 30 дней — до этого можно передумать и войти снова.',
      delete_after_days: 30,
    });
  }));

  /* ================= мои устройства =================
   *
   * Сессия живёт 90 дней, и до сих пор владелец не мог увидеть, где он вошёл:
   * украденная или забытая на чужом телефоне cookie работала бы до истечения
   * срока. Теперь есть список устройств (без токенов — по нему не войти) и
   * две кнопки: отозвать одно устройство и «выйти на всех остальных».
   */
  r.get('/sessions', h((req, res) => {
    const owner = requireOwner(req);
    const current = sessionToken(req);
    // id текущей сессии: клиенту нужно пометить строку «это устройство»
    const cur = current ? q.session.get(current) : null;
    const list = q.sessionsOf.all(owner.id).map((row) => ({
      id: row.id,
      created_at: row.created_at,
      last_seen_at: row.last_seen_at || row.created_at,
      expires_at: row.expires_at,
      current: !!(cur && cur.id === row.id),
    }));
    res.json({ sessions: list, max: 0 });
  }));

  r.delete('/sessions/:id', h((req, res) => {
    const owner = requireOwner(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw bad('Не указано устройство', 400);
    const row = q.sessionsOf.all(owner.id).find((x) => x.id === id);
    if (!row) throw bad('Устройство не найдено', 404);
    q.dropSessionOf.run(id, owner.id);
    // себя отозвали — значит вышли; cookie чистим, чтобы браузер не носил мусор
    const cur = q.session.get(sessionToken(req));
    const self = !!(cur && cur.id === id);
    if (self) res.setHeader('Set-Cookie', A.clearCookie(req));
    res.json({ ok: true, self });
  }));

  r.post('/sessions/revoke-others', h((req, res) => {
    const owner = requireOwner(req);
    const token = sessionToken(req);
    const before = q.sessionsOf.all(owner.id).length;
    q.dropOtherSessions.run(owner.id, token);
    const after = q.sessionsOf.all(owner.id).length;
    res.json({ ok: true, revoked: Math.max(0, before - after), left: after });
  }));

  r.post('/account/cancel-delete', h((req, res) => {
    const owner = requireOwner(req);
    q.cancelDelete.run(owner.id);
    res.json({ ok: true, text: 'Удаление отменено, данные на месте' });
  }));

  /* Служебные счётчики. Раньше роут был открыт всем — теперь только
     администратору: числа не персональные, но и незачем публиковать. */
  r.get('/stats', h((req, res) => {
    const owner = currentOwner(req);
    if (!owner || owner.role !== 'admin') throw bad('Недостаточно прав', 403);
    res.json({
      owners: db.prepare('SELECT COUNT(*) n FROM owners').get().n,
      pets: db.prepare('SELECT COUNT(*) n FROM pets').get().n,
      online: db.prepare("SELECT COUNT(*) n FROM presence WHERE until > strftime('%Y-%m-%dT%H:%M:%fZ','now')").get().n,
      threads: db.prepare('SELECT COUNT(*) n FROM threads').get().n,
      messages: db.prepare('SELECT COUNT(*) n FROM messages').get().n,
    });
  }));

  /*
   * Панель владельца. Отдельный роут, а не «ещё один пункт в клиентском
   * приложении»: сюда попадают только аккаунты с role = 'admin' (роль
   * ставится вручную в базе), и отсюда видно то, что владельцу нужно для
   * контроля: регистрации, активность, жалобы и блокировки.
   *
   * Приватность: тексты сообщений не отдаём — только счётчики, ники и
   * причины жалоб. Этого хватает, чтобы решить, открывать ли диалог в базе.
   */
  function requireAdmin(req) {
    const owner = currentOwner(req);
    if (!owner) throw bad('Нужно войти в аккаунт', 401);
    if (owner.role !== 'admin') throw bad('Недостаточно прав', 403);
    return owner;
  }
  r.get('/admin/overview', h((req, res) => {
    const owner = requireAdmin(req);
    const days = Math.max(1, Math.min(30, Number(req.query.days) || 14));
    const since = new Date(Date.now() - (days - 1) * 86400e3);
    since.setUTCHours(0, 0, 0, 0);

    const totals = q.adminTotals.get();
    // дневные ряды добиваем нулями: «сегодня 0» важнее, чем пропуск даты
    const byDay = new Map(q.adminRegistrationsByDay.all(since.toISOString()).map(r => [r.day, r.n]));
    const registrations = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(since.getTime() + i * 86400e3).toISOString().slice(0, 10);
      registrations.push({ day: d, n: byDay.get(d) || 0 });
    }

    res.json({
      role: owner.role,
      now: new Date().toISOString(),
      totals,
      registrations,
      recentOwners: q.adminRegistrations.all(20),
      threads: q.adminThreads.all({ kind: req.query.threads === 'all' ? 'all' : 'active', limit: 25 }),
      reports: q.adminReports.all({ onlyOpen: req.query.reports === 'all' ? 0 : 1, limit: 50 }),
      blocks: q.adminBlocks.all(15),
      note: 'Тексты сообщений в панель не попадают. Жалобы — причина, диалог и время; '
        + 'содержимое смотрите в базе, если нужно решение по конкретному случаю.',
    });
  }));

  /*
   * ---- Панель владельца: расширенные данные для работы с людьми ----
   *
   * Что здесь и зачем:
   *  - «/admin/metrics» — состояние приложения одним экраном: сколько людей
   *    реально живы (заходили за 1/7/30 дней), сколько устройств получают
   *    пуши, как доставляются рассылки, есть ли аккаунты без согласия на ПДн;
   *  - «/admin/owners» — список с поиском и фильтрами (активные, «спят»,
   *    с пушами и без, без согласия, на удалении): из него видно, кому и
   *    зачем писать;
   *  - «/admin/owner/:id» — карточка: питомцы, активность, переписки
   *    (без текстов) и безопасные действия (согласие, закрыть сессии,
   *    роль) с записью в журнал;
   *  - «/admin/broadcast» — рассылка в пуши выбранной аудитории с итогом
   *    (сколько устройств приняло, сколько отвалилось).
   *
   * Правила, которые не меняются: текстов сообщений не отдаём, роль
   * выдаётся осознанно и с записью в журнал, рассылка требует явного
   * подтверждения и лимита частоты.
   */

  /** Запись в журнал: кто, что, над кем. Без паролей и текстов переписки. */
  function audit(actor, action, target, note) {
    try {
      q.auditAdd.run(actor ? actor.id : null, actor ? actor.nick : null, action,
        target == null ? null : String(target), note == null ? null : String(note).slice(0, 300));
    } catch (e) {
      console.warn('[admin] журнал недоступен:', e && e.message);
    }
  }

  const ADMIN_FILTERS = ['all', 'active7', 'silent', 'push', 'nopush', 'noconsent', 'deleting'];

  r.get('/admin/metrics', h((req, res) => {
    requireAdmin(req);
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const since7 = iso(now - 7 * 86400e3);
    const since30 = iso(now - 30 * 86400e3);
    const day = 86400e3;

    const seen = q.adminSeenBuckets.get({ d1: iso(now - day), d7: since7, d30: since30 });
    const consent = q.adminConsent.get();
    const pushStats = q.adminPushStats.get(since7);
    const bc = q.adminBroadcastStats.get(since30);
    const delivered = Number(bc.ok) + Number(bc.fail);
    const messagesToday = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE created_at >= ?")
      .get(iso(new Date(new Date().setUTCHours(0, 0, 0, 0)).getTime())).n;

    res.json({
      now: new Date().toISOString(),
      audience: {
        total: seen.total,
        active_1d: seen.d1,
        active_7d: seen.d7,
        active_30d: seen.d30,
        sleeping: seen.older,
        silent: q.adminSilentOwners.get().n,      // ни разу не заходили после регистрации
        deleting: q.adminTotals.get().owners_deleting,
      },
      consent: { missing: consent.missing, total: consent.total },
      push: {
        devices: pushStats.devices,
        owners: pushStats.owners,
        failing: pushStats.failing,
        ok_recent: pushStats.ok_recent,
        // «Охват» — доля аккаунтов, до которых теоретически можно достучаться пушем
        reach: consent.total ? Math.round((pushStats.owners / consent.total) * 100) : 0,
      },
      broadcasts: {
        total_30d: bc.total,
        ok_30d: bc.ok,
        fail_30d: bc.fail,
        // процент доставки считаем только по реальным попыткам
        delivery_30d: delivered ? Math.round((Number(bc.ok) / delivered) * 100) : null,
        last_at: bc.last_at || null,
      },
      today: { messages: messagesToday, registrations: q.adminRegistrationsByDay.all(
        new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString()).reduce((acc, r) => acc + r.n, 0) },
      limits: {
        broadcast_min_interval_sec: BROADCAST_MIN_INTERVAL_SEC,
        broadcast_max_chars: BROADCAST_MAX_CHARS,
      },
      health: {
        // «Живо ли приложение» без внешних проверок: процесс отвечает, база пишется
        uptime_sec: Math.round(process.uptime()),
        db_size_bytes: (() => { try { return require('fs').statSync(db.name).size; } catch { return null; } })(),
        messages_retention_days: 90,
      },
    });
  }));

  /* Список владельцев с поиском и фильтром. Текстов и паролей здесь нет. */
  r.get('/admin/owners', h((req, res) => {
    requireAdmin(req);
    const filter = ADMIN_FILTERS.includes(String(req.query.filter)) ? String(req.query.filter) : 'all';
    const qtext = String(req.query.q || '').trim().toLowerCase().slice(0, 40);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 30));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const params = {
      q: qtext, like: '%' + qtext + '%', filter,
      since: new Date(Date.now() - 7 * 86400e3).toISOString(),
      limit, offset,
    };
    const rows = q.adminOwnersList.all(params);
    const { n } = q.adminOwnersCount.get(params);
    res.json({ total: n, filter, q: qtext, limit, offset, owners: rows });
  }));

  /* Карточка человека: что у него есть и как он живёт в приложении. */
  r.get('/admin/owner/:id', h((req, res) => {
    requireAdmin(req);
    const id = Number(req.params.id);
    const o = q.adminOwnerById.get(id);
    if (!o) throw bad('Аккаунт не найден', 404);
    res.json({
      owner: o,
      pets: q.adminPetsOf.all(id),
      threads: q.adminThreadsOf.all({ owner: id }),
      note: 'Тексты сообщений в панель не попадают — только счётчики и участники.',
    });
  }));

  /*
   * Закрыть/вернуть жалобу. Раньше в схеме было поле resolved_at, но
   * заполнять его было некому: панель показывала очередь и не давала её
   * разобрать. Теперь решение фиксируется с пометкой.
   */
  r.post('/admin/reports/:id', h((req, res) => {
    const admin = requireAdmin(req);
    const id = Number(req.params.id);
    const report = q.adminReportById.get(id);
    if (!report) throw bad('Жалоба не найдена', 404);
    const open = req.body && req.body.open === true;
    const note = A.cleanText(req.body && req.body.note, 200) || null;
    if (open) q.adminUnresolveReport.run(id);
    else q.adminResolveReport.run(note, id);
    audit(admin, open ? 'report.reopen' : 'report.resolve', 'report#' + id, note);
    res.json({ ok: true, resolved_at: open ? null : (q.adminReportById.get(id).resolved_at || null) });
  }));

  /*
   * Жалобы на метки опасностей.
   *
   * Хранятся в hazard_reports (не в reports: у метки нет диалога и питомца, и
   * смешивать их в одной очереди — значит показывать модератору пустые поля).
   * В панели это отдельная строка «Жалоб на метки»: причина, кто пожаловался,
   * сама метка (тип, зона, комментарий) и время.
   *
   * Отдельного «разобрать» здесь нет намеренно: метку за 10 секунд снимает
   * владелец строкой в базе, а кнопка «удалить метку по жалобе» — это уже
   * инструмент модерации, который должен быть с журналом. Пока метка живёт
   * 72 часа и исчезает сама.
   */
  r.get('/admin/hazard-reports', h((req, res) => {
    requireAdmin(req);
    res.json({
      reports: q.adminHazardReports.all({ limit: 50 }),
      note: 'Снять метку можно кнопкой в этом списке: она исчезнет у всех сразу, '
        + 'вместе с жалобами и подтверждениями. Через 72 часа метка исчезает сама.',
    });
  }));

  /*
   * Снять метку с карты по жалобе.
   *
   * Раньше панель показывала жалобы и подсказывала SQL — то есть владелец видел
   * проблему, но ничего не мог с ней сделать из интерфейса. Теперь это одна
   * кнопка: нажали — метка исчезла у всех, жалобы на неё закрыты, а действие
   * записано в журнал (кто, когда, что и почему).
   *
   * Почему удаляем, а не «скрываем»: у метки нет ничего, что стоит сохранять —
   * она живёт 72 часа и состоит из типа, места и комментария. Скриншот в
   * журнале не нужен: причина и id метки остаются в audit.
   */
  r.post('/admin/hazards/:id/remove', h((req, res) => {
    const admin = requireAdmin(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) throw bad('Неверный номер метки');
    const hz = q.hazardById.get(id);
    if (!hz) throw bad('Метка уже исчезла или её не было', 404);
    const reason = A.cleanText(req.body && req.body.reason, 200) || null;
    const reports = q.hazardReportsOf.all(id);
    q.dropHazardReportsOf.run(id);
    q.dropHazard.run(id);
    audit(admin, 'hazard.remove', 'hazard#' + id,
      [hz.type, reports.length ? `жалоб: ${reports.length}` : 'без жалоб', reason].filter(Boolean).join(' · '));
    res.json({
      ok: true,
      removed: id,
      reports: reports.length,
      text: 'Метка снята с карты у всех. Жалобы на неё закрыты.',
    });
  }));


  /*
   * Безопасные операции с аккаунтом. Намеренно узкий список:
   *  - согласие на ПДн по просьбе человека (он не может подтвердить сам,
   *    если регистрировался до появления текста согласия);
   *  - закрыть все сессии (например, «зашёл на чужом устройстве»);
   *  - выдать/снять роль владельца.
   * Никаких «удалить аккаунт», «сменить ник», «прочитать переписку» здесь
   * нет: для этого есть 30-дневное удаление самим человеком и база.
   */
  r.post('/admin/owner/:id/action', h((req, res) => {
    const admin = requireAdmin(req);
    const id = Number(req.params.id);
    const target = q.ownerById.get(id);
    if (!target) throw bad('Аккаунт не найден', 404);
    const action = String((req.body && req.body.action) || '');

    if (action === 'consent') {
      q.adminSetConsent.run(CONSENT_VERSION, id);
      audit(admin, 'owner.consent', target.nick, 'согласие на обработку ПДн зафиксировано владельцем');
      return res.json({ ok: true, consent_at: q.ownerById.get(id).consent_at || null });
    }
    if (action === 'logout') {
      const n = q.adminDropSessions.run(id).changes;
      audit(admin, 'owner.logout', target.nick, 'закрыто сессий: ' + n);
      return res.json({ ok: true, closed: n });
    }
    if (action === 'grant' || action === 'revoke') {
      // себе роль не снимаем: иначе можно случайно остаться без панели
      if (id === admin.id && action === 'revoke') throw bad('Нельзя снять роль владельца с самого себя', 400);
      q.adminSetRole.run(action === 'grant' ? 'admin' : 'user', id);
      audit(admin, action === 'grant' ? 'owner.grant' : 'owner.revoke', target.nick);
      return res.json({ ok: true, role: action === 'grant' ? 'admin' : 'user' });
    }
    throw bad('Неизвестное действие', 400);
  }));

  /*
   * ---- Рассылка в пуши ----
   *
   * Ограничения выбраны осознанно:
   *  - подтверждение: сервер требует { confirm: 'SEND' }, чтобы случайный
   *    запрос (или подделанный из чужой вкладки) ничего не отправил;
   *  - пауза между рассылками (BROADCAST_MIN_INTERVAL_SEC) — у сервисов
   *    уведомлений есть лимиты, и «письмо счастья» всем сразу их выжигает;
   *  - аудитория: все, либо те, кто заходил за 7 дней (активные);
   *  - итог каждой рассылки пишется в журнал: видно, что отправляли.
   * Тексты рассылки — не персональные данные: их содержимое видит владелец
   * в журнале, чтобы не отправлять одно и то же дважды.
   */
  r.get('/admin/broadcast', h((req, res) => {
    requireAdmin(req);
    const last = q.broadcastList.all(10);
    const subs = q.adminPushStats.get(new Date(Date.now() - 7 * 86400e3).toISOString());
    const since = new Date(Date.now() - 7 * 86400e3).toISOString();
    // filters: по какому признаку показывать получателей; q: поиск по нику
    const filter = ['all', 'active7', 'silent', 'friends'].includes(String(req.query.filter))
      ? String(req.query.filter) : 'all';
    const qtext = String(req.query.q || '').trim().toLowerCase().slice(0, 40);
    const recipients = q.adminBroadcastRecipients.all({
      filter, since, q: qtext, like: '%' + qtext + '%',
    });
    res.json({
      enabled: !!push,
      reason: push ? null : 'push-модуль недоступен (web-push не установлен)',
      audience: {
        all: { owners: subs.owners, devices: subs.devices },
        active7: { owners: q.adminSeenBuckets.get({
          d1: new Date(Date.now() - 86400e3).toISOString(),
          d7: since,
          d30: new Date(Date.now() - 30 * 86400e3).toISOString(),
        }).d7, devices: subs.owners },
      },
      // Кому реально можно отправить пуш — по нику, с числом устройств.
      // Панель показывает это списком с чекбоксами: владелец видит, кому уйдёт.
      recipients,
      recipients_total: recipients.length,
      recipients_devices: recipients.reduce((n, r) => n + Number(r.devices || 0), 0),
      filter,
      q: qtext,
      history: last,
      min_interval_sec: BROADCAST_MIN_INTERVAL_SEC,
      max_chars: BROADCAST_MAX_CHARS,
    });
  }));

  r.post('/admin/broadcast', h(async (req, res) => {
    const admin = requireAdmin(req);
    if (!push) throw bad('Пуши на сервере недоступны (web-push не установлен)', 503);
    const body = req.body || {};
    if (String(body.confirm || '') !== 'SEND') throw bad('Подтвердите отправку: { "confirm": "SEND" }', 400);

    const title = pushText(A.cleanText(body.title, 60), 60) || 'Хвост Рядом';
    const text = pushText(A.cleanText(body.body, BROADCAST_MAX_CHARS), BROADCAST_MAX_CHARS);
    const url = A.cleanText(body.url, 120) || './';
    const audience = body.audience === 'active7' ? 'active7' : 'all';
    if (!text) throw bad('Текст рассылки пустой', 400);

    // пауза между рассылками: смотрим последнюю в журнале
    const last = q.broadcastList.all(1)[0];
    if (last) {
      const passed = (Date.now() - new Date(last.created_at).getTime()) / 1000;
      if (passed < BROADCAST_MIN_INTERVAL_SEC) {
        const wait = Math.ceil(BROADCAST_MIN_INTERVAL_SEC - passed);
        throw bad(`Предыдущая рассылка была ${Math.round(passed / 60)} мин назад. Подождите ещё ${Math.ceil(wait / 60)} мин.`, 429);
      }
    }

    /*
     * Кому отправлять — решает явный список ников (owners) или аудитория.
     * Владелец в панели видит список с чекбоксами, поэтому «отправилось не
     * туда» быть не должно: если список передан, берём ровно его.
     */
    let subs;
    let audienceLabel = audience;
    // Кому именно уйдёт уведомление — нужно и для пуша, и для записи в кабинеты
    let targetIds = null;
    if (Array.isArray(body.owners) && body.owners.length) {
      const ids = [...new Set(body.owners.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];
      if (!ids.length) throw bad('Список получателей пустой или некорректный', 400);
      targetIds = ids;
      subs = q.adminSubsForOwners(ids);
      const nicks = db.prepare(`SELECT nick FROM owners WHERE id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids).map((r) => r.nick);
      audienceLabel = 'owners:' + ids.length + (nicks.length ? ' (' + nicks.slice(0, 8).join(', ') + (nicks.length > 8 ? '…' : '') + ')' : '');
    } else {
      subs = q.adminSubsOfAudience.all({
        audience,
        since: new Date(Date.now() - 7 * 86400e3).toISOString(),
      });
    }
    if (!subs.length) throw bad('Некуда отправлять: у выбранных аккаунтов нет подписки на пуши', 400);

    const result = await push.sendBroadcast(subs, {
      type: 'tail-broadcast',
      title,
      body: text,
      tag: 'tail-broadcast',
      // Пуш ведёт не на карту, а в уведомления кабинета: там тот же текст
      // лежит, пока его не прочитают. Админ может задать свою ссылку.
      url: body.url ? url : './?open=alerts',
      alerts: true,
    });
    const info = q.broadcastAdd.run(admin.id, admin.nick, title, text, url, audienceLabel,
      result.ok, result.fail, result.devices, result.recipients);
    /*
     * Копия уведомления в личный кабинет каждого получателя. Пуш можно смахнуть
     * или не заметить — в приложении остаётся то же самое, пока человек сам не
     * нажмёт «прочитано»/«удалить». Пишем всем, кому выбрали отправку: даже если
     * до конкретного устройства доставка не дошла, событие было адресовано ему.
     */
    let notified = 0;
    try {
      const ids = targetIds || [...new Set(subs.map((s) => Number(s.owner_id)).filter(Boolean))];
      const alerts = db.transaction((list) => {
        for (const id of list) q.alertAdd.run(id, 'broadcast', info.lastInsertRowid, title, text, url);
      });
      alerts(ids);
      notified = ids.length;
    } catch (e) { console.error('[tail] уведомления в кабинеты не записаны:', e && e.message, e && e.stack); }
    audit(admin, 'broadcast.send', audienceLabel, `${title}: ${result.ok}/${result.devices}`);
    res.json({ ok: true, ...result, notified });
  }));

  /*
   * Уведомления в личном кабинете.
   *
   * Зачем: пуш на телефоне — это событие «прямо сейчас». Человек может
   * смахнуть его, отложить телефон или открыть приложение позже — тогда текст
   * рассылки должен быть внутри, пока он сам не нажмёт «прочитано»/«удалить».
   * Храним копию текста на каждого получателя, поэтому отметки у всех свои.
   */
  const alertOut = (row) => ({
    id: row.id,
    kind: row.kind || 'broadcast',
    ref_id: row.ref_id == null ? null : Number(row.ref_id),
    title: row.title,
    body: row.body,
    url: row.url || './',
    created_at: row.created_at,
    read: !!row.read_at,
    read_at: row.read_at || null,
  });

  /** Список уведомлений + счётчик непрочитанных (его показывает значок в приложении). */
  r.get('/notifications', h((req, res) => {
    const owner = requireOwner(req);
    if (!A.rateLimit('notifications:' + owner.id, 240, 60e3)) throw bad('Слишком часто, подождите минуту', 429);
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
    const counts = q.alertsCount.get(owner.id) || {};
    res.json({
      unread: Number(counts.unread || 0),
      total: Number(counts.total || 0),
      items: q.alertsForOwner.all(owner.id, limit).map(alertOut),
    });
  }));

  /** Отметить прочитанным одно уведомление (клик по нему) или все сразу. */
  r.post('/notifications/read', h((req, res) => {
    const owner = requireOwner(req);
    const body = req.body || {};
    if (body.all === true) q.alertsMarkAllRead.run(owner.id);
    else {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) throw bad('Не указано уведомление', 400);
      const row = q.alertById.get(id);
      if (!row || row.owner_id !== owner.id) throw bad('Уведомление не найдено', 404);
      q.alertMarkRead.run(owner.id, id);
    }
    const counts = q.alertsCount.get(owner.id) || {};
    res.json({ ok: true, unread: Number(counts.unread || 0), total: Number(counts.total || 0) });
  }));

  /** Удалить уведомление (или все): человек сам решает, когда оно исчезнет. */
  r.post('/notifications/dismiss', h((req, res) => {
    const owner = requireOwner(req);
    const body = req.body || {};
    if (body.all === true) q.alertsDismissAll.run(owner.id);
    else {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) throw bad('Не указано уведомление', 400);
      const row = q.alertById.get(id);
      if (!row || row.owner_id !== owner.id) throw bad('Уведомление не найдено', 404);
      q.alertDismiss.run(owner.id, id);
    }
    const counts = q.alertsCount.get(owner.id) || {};
    res.json({ ok: true, unread: Number(counts.unread || 0), total: Number(counts.total || 0) });
  }));

  /* Журнал действий владельца: «кто что делал» без персональных данных. */
  r.get('/admin/audit', h((req, res) => {
    requireAdmin(req);
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    res.json({ actions: q.auditList.all(limit) });
  }));

  /*
   * 404 только для /api/*. Роутер монтируется и на /api/tail, и на /api, но
   * Express снимает префикс до вызова — поэтому смотрим исходный URL.
   * Без этой проверки заглушка съедала статику (app.js, styles.css отдавали
   * index.html) — из-за неё интерфейс не запускался вовсе.
   */
  r.use((req, res, next) => {
    if (!/^\/api(\/|$)/.test(req.originalUrl)) return next();
    res.status(404).json({ error: 'Не найдено' });
  });
  return r;
}

module.exports = { tailRouter };
