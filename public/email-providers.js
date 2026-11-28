/*
 * Способы отправки email, которые работают и в браузере (GitHub Pages), и на сервере (Node.js 18+).
 *  - gas     — свой скрипт Google Apps Script (бесплатно, отправка с вашего Gmail, ~100 писем/сутки)
 *  - emailjs — сервис EmailJS (бесплатно 200 писем/мес; Gmail, Яндекс, Mail.ru, Outlook, любой SMTP)
 * SMTP реализован только на сервере (src/channels/email.js) — браузеры не умеют SMTP.
 */
(function (root) {
  'use strict';

  const GAS_SCRIPT = `// Скрипт для отправки писем из «Рассыльщика» через ваш Gmail.
// 1) Замените секрет ниже на свой (любая строка) и укажите его же в настройках приложения.
const SECRET = 'замените-на-свой-секрет';

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    if (data.secret !== SECRET) return reply({ ok: false, error: 'Неверный секрет' });
    if (data.action === 'send') {
      const options = { htmlBody: data.html || undefined };
      if (data.fromName) options.name = data.fromName;
      if (data.replyTo) options.replyTo = data.replyTo;
      MailApp.sendEmail(data.to, data.subject || '(без темы)', data.text || '', options);
    }
    return reply({ ok: true, remaining: MailApp.getRemainingDailyQuota() });
  } catch (err) {
    return reply({ ok: false, error: String(err && err.message || err) });
  }
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
`;

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function textToHtml(text) {
    return `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${escapeHtml(text).replace(/\n/g, '<br>')}</div>`;
  }

  async function safeFetch(url, opts, host) {
    try {
      return await fetch(url, opts);
    } catch (e) {
      const reason = (e && e.name === 'TimeoutError') ? 'таймаут' : (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || 'ошибка сети';
      throw new Error(`Нет связи с ${host}: ${reason}`);
    }
  }

  const timeout = (ms) => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);

  // ---------- Google Apps Script ----------
  async function gasCall(s, payload) {
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec/.test(s.gas_url || '')) {
      throw new Error('Неверный адрес веб-приложения Google Apps Script (должен начинаться с https://script.google.com/macros/s/ и заканчиваться на /exec)');
    }
    // text/plain — «простой» запрос без preflight, поэтому работает из браузера
    const res = await safeFetch(s.gas_url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ secret: s.gas_secret || '', ...payload }),
      redirect: 'follow',
      signal: timeout(30000),
    }, 'script.google.com');
    const raw = await res.text();
    let data;
    try { data = JSON.parse(raw); } catch (e) {
      if (/<html/i.test(raw)) throw new Error('Google вернул страницу вместо ответа: проверьте, что доступ к веб-приложению — «Все» (Anyone) и развёрнута последняя версия');
      throw new Error(`Google Apps Script: неожиданный ответ (HTTP ${res.status})`);
    }
    if (!data.ok) throw new Error(`Google Apps Script: ${data.error || 'ошибка'}`);
    return data;
  }

  // ---------- EmailJS ----------
  async function emailjsSend(s, params) {
    const body = {
      service_id: s.emailjs_service_id,
      template_id: s.emailjs_template_id,
      user_id: s.emailjs_public_key,
      template_params: params,
    };
    if (s.emailjs_private_key) body.accessToken = s.emailjs_private_key;
    const res = await safeFetch('https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: timeout(30000),
    }, 'api.emailjs.com');
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).replace(/^"|"$/g, '');
      throw new Error(`EmailJS ${res.status}: ${text || 'ошибка'}`);
    }
  }

  const PROVIDERS = {
    gas: {
      id: 'gas',
      label: 'Google Apps Script (Gmail)',
      browser: true,
      delayMs: 200,
      isConfigured: (s) => Boolean(s.gas_url),
      async send(s, to, msg) {
        const r = await gasCall(s, { action: 'send', to, subject: msg.subject || '(без темы)', text: msg.text, html: textToHtml(msg.text), fromName: s.email_from_name || '' });
        return { info: `Осталось писем на сегодня: ${r.remaining}` };
      },
    },
    emailjs: {
      id: 'emailjs',
      label: 'EmailJS',
      browser: true,
      delayMs: 1100, // лимит EmailJS — 1 запрос в секунду
      isConfigured: (s) => Boolean(s.emailjs_service_id && s.emailjs_template_id && s.emailjs_public_key),
      async send(s, to, msg) {
        await emailjsSend(s, {
          to_email: to,
          to_name: msg.toName || '',
          subject: msg.subject || '(без темы)',
          message: msg.text,
          message_html: textToHtml(msg.text),
          from_name: s.email_from_name || '',
        });
        return {};
      },
    },
  };

  // Ошибки, которые повторятся для всех писем (неверные ключи, лимиты, нет связи)
  const FATAL_RE = /Нет связи|Неверный секрет|Неверный адрес веб-приложения|вернул страницу|Public Key|service ID|template ID|limit|too many times|quota|EmailJS 4(01|03|12|26|29)/i;

  const api = { PROVIDERS, GAS_SCRIPT, FATAL_RE, textToHtml, escapeHtml };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.EmailProviders = api;
})(typeof window !== 'undefined' ? window : globalThis);
