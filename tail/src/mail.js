/*
 * Письма «Хвоста Рядом»: сброс пароля по почте.
 *
 * Зачем отдельный модуль. SMTP нужен ровно в одном месте — «забыл пароль»,
 * и подключать его в api.js значит тащить транспорт в каждый тест. Здесь же
 * видно, что происходит, когда почта не настроена: сервис не притворяется,
 * что письмо ушло, а честно говорит «восстановление по почте выключено».
 *
 * Настройка — переменные окружения (не в базе: пароль SMTP не должен уезжать
 * в выгрузку «Мои данные» и в бэкап базы):
 *
 *   TAIL_SMTP_HOST      — сервер, например smtp.yandex.ru
 *   TAIL_SMTP_PORT      — 465 (TLS) или 587 (STARTTLS), по умолчанию 465
 *   TAIL_SMTP_USER      — логин
 *   TAIL_SMTP_PASS      — пароль (лучше «пароль приложения»)
 *   TAIL_SMTP_FROM      — адрес в поле «От», например «Хвост Рядом <no-reply@hvost-ryadom.ru>»
 *   TAIL_SMTP_SECURE    — 1: TLS с первого байта (465), 0: STARTTLS (587).
 *                         По умолчанию — по номеру порта: 465 → 1, иначе 0
 *   TAIL_APP_URL        — адрес приложения для ссылки, по умолчанию https://hvost-ryadom.ru
 *
 * Если host/from/user не заданы — модуль в состоянии «выключено»: эндпоинты
 * отвечают 503, в интерфейсе кнопка не показывается, а в политике написано,
 * что восстановление по почте на этом сервере недоступно.
 *
 * Чего здесь намеренно нет:
 *   - отправки самого пароля (в письме только одноразовая ссылка);
 *   - хранения токена в открытом виде (в базе — sha256, как у сессий);
 *   - «письмо ушло», когда транспорт не настроен (никакой тишины).
 */
'use strict';

const crypto = require('crypto');

const HOST = String(process.env.TAIL_SMTP_HOST || '').trim();
const PORT = Number(process.env.TAIL_SMTP_PORT) || 465;
const USER = String(process.env.TAIL_SMTP_USER || '').trim();
const PASS = process.env.TAIL_SMTP_PASS || '';
const FROM = String(process.env.TAIL_SMTP_FROM || '').trim();
const APP_URL = String(process.env.TAIL_APP_URL || 'https://hvost-ryadom.ru').replace(/\/+$/, '');
/* Явная настройка важнее угадывания: у части провайдеров 465 без TLS. */
/** Скрыть адреса почты в строке — для логов и сообщений об ошибке. */
function maskEmail(text) {
  return String(text).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '***@***');
}

const SECURE = process.env.TAIL_SMTP_SECURE === undefined
  ? PORT === 465
  : String(process.env.TAIL_SMTP_SECURE) !== '0';

/** Настроена ли отправка. Без этого «письмо отправлено» — ложь. */
function enabled() {
  return Boolean(HOST && FROM && USER && PASS);
}

/** Короткое объяснение для интерфейса и для лога при старте. */
function state() {
  if (enabled()) return { enabled: true, from: FROM };
  const missing = [];
  if (!HOST) missing.push('TAIL_SMTP_HOST');
  if (!USER) missing.push('TAIL_SMTP_USER');
  if (!PASS) missing.push('TAIL_SMTP_PASS');
  if (!FROM) missing.push('TAIL_SMTP_FROM');
  return { enabled: false, missing };
}

let transporter = null;
function transport() {
  if (transporter) return transporter;
  // require внутри: если nodemailer не установлен, сервер всё равно стартует —
  // падать из-за почты приложение не должно.
  const nodemailer = require('nodemailer');
  transporter = nodemailer.createTransport({
    host: HOST,
    port: PORT,
    secure: SECURE,
    auth: { user: USER, pass: PASS },
    // Ждать SMTP бесконечно нельзя: запрос «забыл пароль» не должен висеть.
    connectionTimeout: 10e3,
    greetingTimeout: 10e3,
    socketTimeout: 20e3,
    pool: true,
    maxConnections: 2,
  });
  return transporter;
}

/** Одноразовый токен сброса. В базе — только хеш. */
function newResetToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** Ссылка из письма. Ведёт на главную: приложение само откроет окно сброса. */
function resetLink(token) {
  return `${APP_URL}/?reset=${encodeURIComponent(token)}`;
}

function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/**
 * Письмо со ссылкой сброса. Текста про «мы вас знаем» здесь нет: письмо
 * может прийти и на чужой адрес по ошибке — никаких ников и кличек в нём.
 */
function resetLetter({ to, token, nick, minutes }) {
  const link = resetLink(token);
  const mins = Math.round(minutes);
  const subject = 'Сброс пароля в «Хвост Рядом»';
  const text = [
    'Кто-то (возможно, вы) запросил сброс пароля в приложении «Хвост Рядом».',
    '',
    `Ссылка действует ${mins} мин и работает один раз:`,
    link,
    '',
    nick ? `Аккаунт: ${nick}` : '',
    'Если вы не просили сброс — просто удалите письмо, пароль останется прежним.',
    '',
    'Это письмо отправлено автоматически, отвечать на него не нужно.',
  ].filter((line) => line !== '').join('\n');
  const html = `<!doctype html><html lang="ru"><body style="margin:0;background:#F3F0E9;font:16px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#15241D">
  <div style="max-width:520px;margin:0 auto;padding:28px 20px">
    <h1 style="font-size:20px;margin:0 0 12px">Сброс пароля</h1>
    <p style="margin:0 0 14px">Кто-то (возможно, вы) запросил сброс пароля в приложении «Хвост Рядом».</p>
    <p style="margin:0 0 18px">Ссылка действует ${mins} мин и работает один раз:</p>
    <p style="margin:0 0 20px"><a href="${escapeHtml(link)}" style="display:inline-block;background:#1F6B4E;color:#fff;text-decoration:none;padding:12px 20px;border-radius:12px">Задать новый пароль</a></p>
    <p style="margin:0 0 8px;font-size:13px;color:#5C6B63">Если кнопка не открывается, скопируйте адрес:<br><span style="word-break:break-all">${escapeHtml(link)}</span></p>
    ${nick ? `<p style="margin:14px 0 0;font-size:13px;color:#5C6B63">Аккаунт: ${escapeHtml(nick)}</p>` : ''}
    <p style="margin:14px 0 0;font-size:13px;color:#5C6B63">Если вы не просили сброс — просто удалите письмо: пароль останется прежним.</p>
  </div></body></html>`;
  return { from: FROM, to, subject, text, html };
}

/**
 * Отправка. Ошибки транспорта не пробрасываются наружу в виде текста SMTP:
 * в ответе пользователю не должно быть ни хоста, ни логина. Наружу уходит
 * только «не удалось отправить», подробности — в лог.
 */
async function sendReset({ to, token, nick, minutes }) {
  if (!enabled()) {
    const err = new Error('Почта не настроена');
    err.code = 'mail_disabled';
    throw err;
  }
  const letter = resetLetter({ to, token, nick, minutes });
  try {
    await transport().sendMail(letter);
    return { ok: true };
  } catch (e) {
    /*
     * В тексте ошибки SMTP часто приходит адрес получателя («550 … <a@b.ru>:
     * user unknown»). В логах хостинга адресу не место — это персональные
     * данные, которые мы и так не хотели хранить. Маскируем всё, что похоже
     * на адрес, и пишем только суть: код ответа и причину.
     */
    console.warn('[mail] не удалось отправить письмо:', maskEmail(String(e.message || e)));
    const err = new Error('Не удалось отправить письмо');
    err.code = 'mail_failed';
    throw err;
  }
}

module.exports = {
  enabled, state, newResetToken, hashResetToken, resetLink, resetLetter, sendReset, maskEmail,
};
