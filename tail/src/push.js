/*
 * «Хвост Рядом» — Web Push (стандарт браузеров, без внешних сервисов).
 *
 * Зачем: новое сообщение должно приходить, даже когда приложение свёрнуто
 * или закрыто, — как у мессенджеров. Работает и в установленном PWA на
 * главном экране телефона.
 *
 * Как устроено:
 *  1. Ключи VAPID генерируются один раз и хранятся в базе (`settings`),
 *     чтобы после перезапуска контейнера подписки не сломались.
 *     Можно задать свои через env: TAIL_VAPID_PUBLIC / TAIL_VAPID_PRIVATE
 *     и TAIL_VAPID_SUBJECT (mailto: или https:).
 *  2. Браузер подписывается (PushManager) и присылает endpoint + ключи —
 *     это обычная строка и ключи шифрования, персональных данных здесь нет.
 *  3. При новом сообщении сервер отправляет пуш всем подпискам получателя.
 *     Текст сообщения передаётся по протоколу Web Push в зашифрованном виде
 *     (шифрование end-to-end делает библиотека web-push), push-сервис
 *     (Chrome/Apple) видит только адрес доставки.
 *  4. Текст в пуш ставим короткий и без «особенностей» собаки: только кличка
 *     отправителя и первые 80 символов сообщения.
 *
 * Приватность: подписка привязана к аккаунту; при выходе из аккаунта клиент
 * отписывается, при удалении аккаунта подписки удаляются каскадом.
 */
let webpush = null;
try {
  // библиотека нужна только для отправки; без неё приложение продолжает работать
  webpush = require('web-push');
} catch (e) {
  console.warn('[push] web-push не установлен — пуши отключены, останутся значки в приложении');
}

const VAPID_SUBJECT = process.env.TAIL_VAPID_SUBJECT || 'mailto:privacy@tail-nearby.ru';

/** Ключи храним в базе: контейнер может перезапуститься в любой момент. */
function vapidKeys(db) {
  db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))");
  const get = db.prepare('SELECT value FROM settings WHERE key = ?');
  const put = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')");

  let pub = process.env.TAIL_VAPID_PUBLIC || (get.get('vapid_public') || {}).value;
  let priv = process.env.TAIL_VAPID_PRIVATE || (get.get('vapid_private') || {}).value;
  if (!pub || !priv) {
    if (!webpush) return null;
    const keys = webpush.generateVAPIDKeys();
    pub = keys.publicKey;
    priv = keys.privateKey;
    put.run('vapid_public', pub);
    put.run('vapid_private', priv);
    console.log('[push] сгенерированы ключи VAPID (сохранены в базе)');
  }
  return { publicKey: pub, privateKey: priv };
}

/** Инициализация: возвращает объект с методами или null, если пуши недоступны. */
function createPush(db) {
  if (!webpush) return null;
  const keys = vapidKeys(db);
  if (!keys) return null;
  webpush.setVapidDetails(VAPID_SUBJECT, keys.publicKey, keys.privateKey);

  const subsOf = db.prepare('SELECT * FROM push_subs WHERE owner_id = ?');
  const dropSub = db.prepare('DELETE FROM push_subs WHERE id = ?');
  const okSub = db.prepare("UPDATE push_subs SET last_ok_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), fails = 0 WHERE id = ?");
  const failSub = db.prepare('UPDATE push_subs SET fails = fails + 1 WHERE id = ?');

  /**
   * Отправить уведомление всем устройствам владельца.
   * Возвращает число успешно доставленных пушей.
   */
  async function sendToOwner(ownerId, payload) {
    const subs = subsOf.all(ownerId);
    if (!subs.length) return 0;
    const body = JSON.stringify(payload);
    let sent = 0;
    // последовательно: у одного человека обычно 1–2 устройства
    for (const s of subs) {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, { TTL: 3600, urgency: payload.urgency || 'high' });
        okSub.run(s.id);
        sent += 1;
      } catch (err) {
        const status = err && err.statusCode;
        // 404/410 — подписка отозвана браузером, 403 — ключи не те, 400 —
        // повреждённая подписка: такие записи хранить незачем
        if (status === 404 || status === 410 || status === 403 || status === 400) dropSub.run(s.id);
        else failSub.run(s.id);
        if (status && status >= 500) console.warn('[push] сервис уведомлений ответил', status);
      }
    }
    return sent;
  }

  /**
   * Отправить уведомление всем подписанным устройствам (рассылка владельца).
   *
   * В отличие от sendToOwner, здесь важен итог по всей базе: сколько устройств
   * приняло пуш, сколько подписок оказалось мёртвыми. Идём последовательно и
   * порциями — у сервисов уведомлений есть лимиты на частоту, а рассылка
   * запускается редко и не должна заваливать их параллельными запросами.
   *
   * Возвращает { devices, ok, fail, recipients }.
   */
  async function sendBroadcast(subs, payload) {
    const body = JSON.stringify(payload);
    let ok = 0;
    let fail = 0;
    const touched = new Set();
    for (const s of subs) {
      touched.add(s.owner_id);
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          body,
          { TTL: 6 * 3600, urgency: payload.urgency || 'normal' },
        );
        okSub.run(s.id);
        ok += 1;
      } catch (err) {
        const status = err && err.statusCode;
        if (status === 404 || status === 410 || status === 403 || status === 400) dropSub.run(s.id);
        else failSub.run(s.id);
        fail += 1;
      }
    }
    return { devices: subs.length, ok, fail, recipients: touched.size };
  }

  return { publicKey: keys.publicKey, sendToOwner, sendBroadcast, subject: VAPID_SUBJECT };
}

/** Короткий, безопасный для уведомления текст: без переносов и «простыней». */
function pushText(text, max) {
  const clean = String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, Math.max(0, max - 1)) + '…' : clean;
}

module.exports = { createPush, pushText };
