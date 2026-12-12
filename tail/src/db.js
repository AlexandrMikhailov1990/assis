/*
 * «Хвост Рядом» — база для аккаунтов, присутствия и переписки между владельцами.
 *
 * Отдельный файл SQLite (TAIL_DB_PATH). «Хвост Рядом» — самостоятельное
 * приложение: папка tail/ содержит свой сервер, зависимости и Dockerfile,
 * сервис рассылок (корень репозитория) от него не зависит.
 * В боевой версии таблицы переезжают в Postgres + PostGIS, а «кто рядом»
 * считается через Redis GEO / PostGIS ST_DWithin. Здесь — минимум для MVP.
 */
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

/*
 * Где лежит база.
 *
 * 1. TAIL_DB_PATH — если задан, спорить не о чем.
 * 2. Иначе, если есть примонтированное постоянное хранилище /data (так делает
 *    Amvera и большинство хостингов), берём его: без этого база попадает
 *    внутрь контейнера и аккаунты с перепиской исчезают при каждом деплое —
 *    самая дорогая из «тихих» ошибок настройки.
 * 3. Иначе — tail/data/tail.db (локальная разработка).
 */
function pickDbPath() {
  const explicit = process.env.TAIL_DB_PATH;
  if (explicit) return path.resolve(explicit);
  const shared = '/data';
  try {
    if (fs.statSync(shared).isDirectory()) {
      fs.accessSync(shared, fs.constants.W_OK);
      return path.join(shared, 'tail.db');
    }
  } catch { /* каталога нет или он только для чтения — значит локальный запуск */ }
  return path.join(__dirname, '..', 'data', 'tail.db');
}

const dbPath = pickDbPath();
// база содержит ники, питомцев и переписку: каталог 0700, файл 0600 — читает только владелец процесса
fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

const db = new Database(dbPath);
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.chmodSync(dbPath + suffix, 0o600); } catch { /* файла ещё нет — создастся позже */ }
}
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
-- Аккаунт владельца. Пароль — только хеш (scrypt), token — для cookie-сессии.
--
-- Ник — придуманный логин, без почты и телефона при регистрации. Дополнительно
-- владелец может указать имя (как к нему обращаться и как он подписывается в
-- чате) и почту — только для восстановления пароля. Почта не проверяется на
-- существование при регистрации и нигде не публикуется: она нужна ровно
-- для одного письма «сброс пароля».
--
-- Восстановление остаётся и по коду, который выдаётся один раз при регистрации.
CREATE TABLE IF NOT EXISTS owners (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  nick          TEXT UNIQUE COLLATE NOCASE,
  recovery_hash TEXT,
  name          TEXT,
  email         TEXT,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at  TEXT,
  -- согласие на обработку ПДн (152-ФЗ, ст. 9): когда дано и версия текста
  consent_at    TEXT,
  consent_ver   TEXT,
  -- когда пользователь запросил удаление аккаунта (30 дней на отмену)
  delete_requested_at TEXT
);

-- Сессия = устройство. Номер в списке «Мои устройства» — id: по нему владелец
-- отзывает вход с чужого телефона. last_seen_at обновляется не чаще раза в
-- минуту (см. touchSessions в api.js), чтобы не писать в базу на каждый запрос.
CREATE TABLE IF NOT EXISTS sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  token      TEXT NOT NULL UNIQUE,
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at TEXT,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_owner ON sessions(owner_id);

-- Питомец: витрина для соседей. Особенности (агрессия/страхи) НЕ публикуются.
CREATE TABLE IF NOT EXISTS pets (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id  INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  breed     TEXT,
  gender    TEXT,
  avatar    TEXT,
  color     TEXT,
  note_public TEXT,
  -- профиль, который видит только владелец (в «кто рядом» не уходит):
  age       TEXT,
  weight    TEXT,
  note_private TEXT,
  -- напоминания и прививки одним JSON: они должны ехать за аккаунтом,
  -- иначе на новом устройстве здоровье питомца пустое
  health_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS pets_owner ON pets(owner_id);

-- Присутствие «открыт к компании»: точные координаты не храним — только
-- приблизительная зона (округлённая до ~200 м сетка) и срок действия.
CREATE TABLE IF NOT EXISTS presence (
  pet_id     INTEGER PRIMARY KEY REFERENCES pets(id) ON DELETE CASCADE,
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  zone_lat   REAL NOT NULL,
  zone_lng   REAL NOT NULL,
  until      TEXT NOT NULL,
  duration   INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS presence_zone ON presence(zone_lat, zone_lng);

-- Диалог: ровно один на пару питомцев (pet_a < pet_b, чтобы не дублировать).
CREATE TABLE IF NOT EXISTS threads (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  pet_a      INTEGER NOT NULL REFERENCES pets(id) ON DELETE CASCADE,
  pet_b      INTEGER NOT NULL REFERENCES pets(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (pet_a, pet_b)
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id  INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  from_pet   INTEGER NOT NULL REFERENCES pets(id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  sticker    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, id);

-- Жалобы (модерация): храним только факт и причину, тексты не дублируем.
CREATE TABLE IF NOT EXISTS reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  thread_id   INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  pet_id      INTEGER REFERENCES pets(id) ON DELETE SET NULL,
  reason      TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Отметки прочтения: до какого сообщения владелец прочитал диалог. Нужны,
-- чтобы считать непрочитанные на сервере (значок в приложении и пуш должны
-- появляться на любом устройстве, а не только там, где открывали чат).
CREATE TABLE IF NOT EXISTS reads (
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  thread_id  INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  last_id    INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (owner_id, thread_id)
);

-- Дружба: одна строка на пару (owner_a < owner_b), статус pending/accepted.
-- pending означает, что owner_a позвал owner_b и ждёт ответа.
CREATE TABLE IF NOT EXISTS friendships (
  owner_a    INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  owner_b    INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  status     TEXT NOT NULL DEFAULT 'pending',
  requested_by INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  accepted_at TEXT,
  PRIMARY KEY (owner_a, owner_b)
);
CREATE INDEX IF NOT EXISTS friendships_b ON friendships(owner_b);

-- Подписки на пуш-уведомления (Web Push, стандарт браузеров).
-- endpooint уникален: один браузер = одна подписка, повторная регистрация
-- просто обновляет владельца и ключи.
CREATE TABLE IF NOT EXISTS push_subs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  ua         TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_ok_at TEXT,
  fails      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS push_subs_owner ON push_subs(owner_id);


-- Блокировки: после блокировки переписка недоступна в обе стороны.
CREATE TABLE IF NOT EXISTS blocks (
  owner_id    INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  blocked_pet INTEGER REFERENCES pets(id) ON DELETE CASCADE,
  -- блокировка человека целиком (а не одного питомца): надо запретить
  -- писать и с других его собак
  blocked_owner INTEGER REFERENCES owners(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (owner_id, blocked_pet)
);
`);

/*
 * Групповые чаты: несколько человек в одном диалоге.
 *
 * Почему отдельные таблицы, а не «threads с тремя участниками»: личная
 * переписка — это ровно пара питомцев (UNIQUE(pet_a, pet_b)), и ломать это
 * ограничение ради групп значит переделывать все проверки доступа. Группа —
 * это набор владельцев, у каждого свой питомец-«голос» (from_pet), поэтому
 * сообщение группы читается теми же полями, что и личное.
 *
 * Создатель группы (owner_id) — единственный, кто добавляет и удаляет
 * участников; добавлять можно только своих друзей.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS chat_groups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS chat_groups_owner ON chat_groups(owner_id);

CREATE TABLE IF NOT EXISTS chat_group_members (
  group_id  INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  owner_id  INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (group_id, owner_id)
);
CREATE INDEX IF NOT EXISTS chat_group_members_owner ON chat_group_members(owner_id);

CREATE TABLE IF NOT EXISTS chat_group_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id   INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  from_owner INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  from_pet   INTEGER REFERENCES pets(id) ON DELETE SET NULL,
  text       TEXT NOT NULL,
  sticker    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS chat_group_messages_group ON chat_group_messages(group_id, id);

-- отметки прочтения группы: своя у каждого участника, как в личных диалогах
CREATE TABLE IF NOT EXISTS chat_group_reads (
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  group_id   INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  last_id    INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (owner_id, group_id)
);

-- «не беспокоить»: группа не присылает пуш и тост, значок непрочитанного
-- остаётся. Тишина — личная настройка участника, создатель её не меняет.
CREATE TABLE IF NOT EXISTS chat_group_mutes (
  owner_id  INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  group_id  INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  until     TEXT,
  PRIMARY KEY (owner_id, group_id)
);

/*
 * Ссылка-приглашение в группу. Правило «состав меняет только создатель»
 * остаётся: приглашение выдаёт и отзывает он же. Даёт оно ровно одно —
 * право вступить самому, и только пока не истекло (expires_at).
 * Токен — 32 шестнадцатеричных символа, в базе лежит только хэш: утечка
 * дампа не даёт войти в чужие группы.
 */
CREATE TABLE IF NOT EXISTS chat_invites (
  token_hash TEXT PRIMARY KEY,
  group_id   INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  created_by INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  max_uses   INTEGER NOT NULL DEFAULT 20,
  uses       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS chat_invites_group ON chat_invites(group_id);

-- скрытые из списка группы и диалоги: переписка остаётся, пропадает из
-- «Переписок». Вернуть можно в любой момент (кнопка «Показать скрытые»).
CREATE TABLE IF NOT EXISTS chat_hidden (
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  ref_id     INTEGER NOT NULL,
  hidden_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (owner_id, kind, ref_id)
);
`);

/* Мягкая миграция: колонки, добавленные после первого запуска. */
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
ensureColumn('owners', 'consent_at', 'TEXT');
ensureColumn('owners', 'consent_ver', 'TEXT');
ensureColumn('owners', 'delete_requested_at', 'TEXT');
ensureColumn('owners', 'nick', 'TEXT');
// старые базы: у сессий появился номер (для списка устройств) и отметка
// последней активности. Сессии без last_seen_at считаются созданными только что.
ensureColumn('sessions', 'last_seen_at', 'TEXT');

/*
 * Номер сессии для списка «Мои устройства».
 *
 * На базах, созданных до этого, sessions.token — PRIMARY KEY, id нет, а
 * ALTER TABLE ADD COLUMN ... PRIMARY KEY SQLite не умеет. Просто `ADD COLUMN id
 * INTEGER` без ключа даёт NULL у старых строк, и запросы `WHERE id = ?` тихо
 * ничего не находят — список устройств выглядит пустым.
 *
 * Поэтому таблицу в таком случае пересобираем: переносим строки и только
 * потом ставим AUTOINCREMENT. Сессии — это вход, потерять их нельзя: после
 * пересборки любой токен продолжает работать (проверено тестом на старой базе).
 * Новая схема (id в CREATE TABLE) сюда не попадает — там id уже есть.
 */
function ensureSessionsId() {
  const cols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  if (cols.includes('id')) return;
  db.exec(`
    BEGIN;
    CREATE TABLE sessions_new (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      token        TEXT NOT NULL UNIQUE,
      owner_id     INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
      created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_seen_at TEXT,
      expires_at   TEXT NOT NULL
    );
    INSERT INTO sessions_new (token, owner_id, created_at, last_seen_at, expires_at)
      SELECT token, owner_id, created_at, COALESCE(last_seen_at, created_at), expires_at FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_new RENAME TO sessions;
    CREATE INDEX IF NOT EXISTS sessions_owner ON sessions(owner_id);
    COMMIT;
  `);
  console.log('[db] сессии пересобраны: у устройств появился номер');
}
ensureSessionsId();
ensureColumn('owners', 'recovery_hash', 'TEXT');
// профиль питомца и его здоровье переехали на сервер, чтобы данные были
// одинаковыми на всех устройствах владельца
ensureColumn('pets', 'age', 'TEXT');
ensureColumn('pets', 'weight', 'TEXT');
ensureColumn('pets', 'note_private', 'TEXT');
ensureColumn('pets', 'health_json', 'TEXT');

/*
 * Имя и почта владельца (шаг 5).
 *
 * Почта хранится в нижнем регистре и только для восстановления пароля.
 * Уникальный индекс — чтобы один адрес не привязывался к двум аккаунтам:
 * иначе письмо «сброс пароля» уходило бы за двух человек сразу, а по адресу
 * можно было бы перебирать, кто где зарегистрирован.
 */
ensureColumn('owners', 'name', 'TEXT');
ensureColumn('owners', 'email', 'TEXT');
db.exec(`UPDATE owners SET email = lower(trim(email)) WHERE email IS NOT NULL AND email <> lower(trim(email))`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS owners_email_uniq ON owners(email) WHERE email IS NOT NULL`);

/*
 * Псевдоним, от имени которого владелец пишет в чате (шаг 5).
 *
 * Хранится на питомце: в личной переписке «голос» — это питомец, и человек
 * вправе выбрать, как он подписан — кличкой собаки, ником или своим именем.
 * В сообщении лежит снимок подписи (sender_name) и её вид (sender_as):
 * человек может потом переименоваться, но старое сообщение не должно
 * задним числом менять автора.
 *
 *   pet   — кличка питомца (по умолчанию, как было до шага 5);
 *   nick  — ник-логин;
 *   name  — имя владельца (если указано).
 */
ensureColumn('pets', 'chat_alias', "TEXT NOT NULL DEFAULT 'pet'");
ensureColumn('messages', 'sender_as', 'TEXT');
ensureColumn('messages', 'sender_name', 'TEXT');
ensureColumn('chat_group_messages', 'sender_as', 'TEXT');
ensureColumn('chat_group_messages', 'sender_name', 'TEXT');

/*
 * Личное название группы (шаг 5): человек может назвать чужой чат по-своему,
 * не переименовывая его для всех. Официальное название остаётся в
 * chat_groups.title, личное хранится здесь и видно только этому участнику.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS chat_group_alias (
  owner_id INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  title    TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (owner_id, group_id)
);
`);

/*
 * Сброс пароля по почте (шаг 5).
 *
 * В базе — только sha256 от токена: утечка базы не даёт «сбросить» чужой
 * пароль по ссылке. used_at нужен, чтобы ссылка работала ровно один раз;
 * attempts — чтобы нельзя было перебирать токены пачками с одного запроса
 * (запросы и так лимитированы, но проверка стоит одну строку).
 */
db.exec(`
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS password_resets_owner ON password_resets(owner_id);
`);

// приватность аккаунта: 'public' — находят поиском и видят в «рядом»,
// 'friends' — видят только друзья, в поиске и «рядом» не показываемся
ensureColumn('owners', 'privacy', "TEXT NOT NULL DEFAULT 'public'");
// роль владельца приложения: обычный пользователь или администратор (панель /admin).
// Роль выдаётся только вручную в базе (см. tail/README.md), через API её не поднять.
ensureColumn('owners', 'role', "TEXT NOT NULL DEFAULT 'user'");
// разбор жалобы: когда её закрыли (NULL — ещё в очереди модерации)
ensureColumn('reports', 'resolved_at', 'TEXT');
// кто и когда закрыл жалобу: в панели владельца видно, что разбор был осознанным
ensureColumn('reports', 'resolved_note', 'TEXT');
// когда владелец последний раз смотрел приложение (для «гуляет рядом» у друзей)
ensureColumn('blocks', 'blocked_owner', 'INTEGER');
// уникальность пары «владелец — заблокированный человек»: повторное нажатие
// «Заблокировать» не должно плодить строки. Индекс — здесь, а не в общем
// блоке схемы: на старых базах колонки blocked_owner ещё нет.
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS blocks_owner_uniq ON blocks(owner_id, blocked_owner)
  WHERE blocked_owner IS NOT NULL`);

/*
 * Журнал действий владельца и журнал рассылок.
 *
 * Рассылка — это действие от имени приложения: важно уметь задним числом
 * ответить «что и когда мы отправили пользователям». Тексты сюда попадают
 * (это текст самой рассылки), но персональных данных в журнале нет —
 * только ник того, кто отправил.
 *
 * Итоги рассылки (сколько устройств, сколько ошибок) пишутся в ту же
 * строку: отдельная таблица доставок здесь избыточна.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS admin_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id   INTEGER REFERENCES owners(id) ON DELETE SET NULL,
  actor_nick TEXT,
  action     TEXT NOT NULL,
  target     TEXT,
  note       TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS admin_audit_created ON admin_audit(created_at);

CREATE TABLE IF NOT EXISTS admin_broadcasts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER REFERENCES owners(id) ON DELETE SET NULL,
  actor_nick  TEXT,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  url         TEXT,
  audience    TEXT NOT NULL,
  sent_ok     INTEGER NOT NULL DEFAULT 0,
  sent_fail   INTEGER NOT NULL DEFAULT 0,
  devices     INTEGER NOT NULL DEFAULT 0,
  recipients  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS admin_broadcasts_created ON admin_broadcasts(created_at);

/*
 * Уведомление в личном кабинете: то, что человек увидел пушем, должно
 * остаться в приложении, пока он сам его не прочитал или не удалил.
 *
 * Одна рассылка = одна строка на получателя (так «удалить» и «прочитано»
 * у каждого свои). Текст хранится копией: если запись в журнале рассылок
 * когда-нибудь почистят, у человека уведомление не исчезнет.
 */
CREATE TABLE IF NOT EXISTS owner_alerts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id     INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL DEFAULT 'broadcast',
  ref_id       INTEGER,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL,
  url          TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  read_at      TEXT,
  dismissed_at TEXT,
  UNIQUE (owner_id, kind, ref_id)
);
CREATE INDEX IF NOT EXISTS owner_alerts_owner ON owner_alerts(owner_id, id);
`);

/*
 * Опасности на карте (метки сообщества).
 *
 * Раньше метка жила только в localStorage автора: другие люди её не видели
 * вовсе — при том, что интерфейс обещает «помогайте соседям». Теперь метка
 * общая:
 *
 *   - место ставит сам человек: на карте есть подвижная булавка, и координаты
 *     сохраняются точные (владелец попросил именно это — «отметить точное
 *     место опасности»). Точность до метров нужна, чтобы собаковод видел, где
 *     именно стекло, а не «где-то в радиусе 240 м». Если приложение всё равно
 *     округлило точку (старая метка или клиент без координат), в ответе есть
 *     флаг approx — интерфейс честно подписывает такое место зоной;
 *   - автор хранится, но только для внутренних правил («одна отметка на тип
 *     рядом», «подтвердить свою метку нельзя») и никогда не отдаётся другим:
 *     в ответах API автора нет, есть только «анонимная метка»;
 *   - текст комментария — свободный текст, который увидят другие люди:
 *     чистим, режем до 90 символов, убираем ссылки (спам и фишинг);
 *   - срок жизни — 72 часа (как обещает интерфейс), дальше метка сама
 *     исчезает: purge() чистит просроченные.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS hazards (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  type       TEXT NOT NULL,
  -- zone_lat/zone_lng остались от первой версии (там хранилась зона ~240 м).
  -- Теперь это точное место, поставленное на карте; имена колонок не меняем,
  -- чтобы не пересобирать таблицу на живых базах.
  zone_lat   REAL NOT NULL,
  zone_lng   REAL NOT NULL,
  -- 1 = точное место с карты, 0 = старинная метка, округлённая до зоны
  exact_pos  INTEGER NOT NULL DEFAULT 0,
  comment    TEXT,
  owner_id   INTEGER REFERENCES owners(id) ON DELETE SET NULL,
  confirms   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS hazards_zone ON hazards(zone_lat, zone_lng);
CREATE INDEX IF NOT EXISTS hazards_created ON hazards(created_at);

-- Жалобы на метки: тот же смысл, что reports у переписок (год хранения).
-- Комментарий человека виден другим людям, поэтому у жалобы есть автор и
-- причина, а модератор видит их в панели отдельным блоком.
CREATE TABLE IF NOT EXISTS hazard_reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  hazard_id  INTEGER NOT NULL REFERENCES hazards(id) ON DELETE CASCADE,
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (hazard_id, owner_id)
);

-- Кто подтвердил метку: чтобы один человек не накручивал «подтверждений» и
-- не подтверждал свою же метку (свою сервер отклоняет отдельно, 409).
CREATE TABLE IF NOT EXISTS hazard_confirms (
  hazard_id  INTEGER NOT NULL REFERENCES hazards(id) ON DELETE CASCADE,
  owner_id   INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (hazard_id, owner_id)
);
`);
// Точное место с карты появилось позже первых меток: у строк, созданных до
// этого, в zone_lat/zone_lng лежит центр зоны ~240 м. Они честно остаются
// «примерными» (exact_pos = 0), и интерфейс так их и подписывает.
ensureColumn('hazards', 'exact_pos', 'INTEGER NOT NULL DEFAULT 0');

/*
 * Миграция старых баз: раньше логином была почта (NOT NULL), теперь — ник.
 * SQLite не умеет менять ограничения ALTER'ом, поэтому, если колонка email
 * ещё обязательная, пересобираем таблицу: email -> ник (часть до @),
 * дубликаты получают суффикс, сама почта стирается — её больше не храним.
 */
const ownerCols = db.prepare('PRAGMA table_info(owners)').all();
const emailCol = ownerCols.find((c) => c.name === 'email');
if (emailCol && emailCol.notnull) {
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    db.exec(`CREATE TABLE owners_migrated (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      nick          TEXT UNIQUE COLLATE NOCASE,
      recovery_hash TEXT,
      password_hash TEXT NOT NULL,
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_seen_at  TEXT,
      consent_at    TEXT,
      consent_ver   TEXT,
      delete_requested_at TEXT
    )`);
    const rows = db.prepare('SELECT * FROM owners').all();
    const used = new Set();
    const insert = db.prepare(`INSERT INTO owners_migrated
      (id, nick, password_hash, created_at, last_seen_at, consent_at, consent_ver, delete_requested_at)
      VALUES (@id, @nick, @password_hash, @created_at, @last_seen_at, @consent_at, @consent_ver, @delete_requested_at)`);
    for (const r of rows) {
      let base = String(r.email || 'owner').split('@')[0].replace(/[^.\w-]/g, '').slice(0, 20) || 'owner';
      if (base.length < 3) base = `${base}_user`;
      let nick = base;
      let n = 2;
      while (used.has(nick.toLowerCase())) { nick = `${base}${n}`; n += 1; }
      used.add(nick.toLowerCase());
      insert.run({
        id: r.id,
        nick,
        password_hash: r.password_hash,
        created_at: r.created_at,
        last_seen_at: r.last_seen_at ?? null,
        consent_at: r.consent_at ?? null,
        consent_ver: r.consent_ver ?? null,
        delete_requested_at: r.delete_requested_at ?? null,
      });
    }
    db.exec('DROP TABLE owners');
    db.exec('ALTER TABLE owners_migrated RENAME TO owners');
    db.exec('CREATE INDEX IF NOT EXISTS owners_nick ON owners(nick)');
  })();
  db.pragma('foreign_keys = ON');
  console.log('[tail] owners: email заменён на ник, почты удалены');
}

module.exports = { db, dbPath };
