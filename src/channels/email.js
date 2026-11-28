const nodemailer = require('nodemailer');

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function textToHtml(text) {
  return `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${escapeHtml(text).replace(/\n/g, '<br>')}</div>`;
}

module.exports = {
  id: 'email',
  label: 'Email',
  contactField: 'email',
  delayMs: 100,

  isConfigured(s) {
    return Boolean(s.smtp_host && s.smtp_from);
  },

  validateAddress(addr) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr);
  },

  createSender(s) {
    const transporter = nodemailer.createTransport({
      host: s.smtp_host,
      port: Number(s.smtp_port) || 587,
      secure: s.smtp_secure === '1',
      auth: s.smtp_user ? { user: s.smtp_user, pass: s.smtp_pass } : undefined,
      pool: true,
      connectionTimeout: 15000,
      greetingTimeout: 10000,
      socketTimeout: 30000,
      maxConnections: 3,
    });
    return {
      async send(address, { subject, text }) {
        await transporter.sendMail({
          from: s.smtp_from,
          to: address,
          subject: subject || '(без темы)',
          text,
          html: textToHtml(text),
        });
      },
      close() {
        transporter.close();
      },
    };
  },
};
