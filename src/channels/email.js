const nodemailer = require('nodemailer');
const { PROVIDERS, textToHtml } = require('../../public/email-providers');

const provider = (s) => s.email_provider || 'smtp';

const smtp = {
  isConfigured: (s) => Boolean(s.smtp_host && s.smtp_from),
  delayMs: 100,
  createSender(s) {
    const transporter = nodemailer.createTransport({
      host: s.smtp_host,
      port: Number(s.smtp_port) || 587,
      secure: s.smtp_secure === '1',
      auth: s.smtp_user ? { user: s.smtp_user, pass: s.smtp_pass } : undefined,
      pool: true,
      maxConnections: 3,
      connectionTimeout: 15000,
      greetingTimeout: 10000,
      socketTimeout: 30000,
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
        return {};
      },
      close() {
        transporter.close();
      },
    };
  },
};

module.exports = {
  id: 'email',
  label: 'Email',
  contactField: 'email',
  delayFor(s) {
    return provider(s) === 'smtp' ? smtp.delayMs : PROVIDERS[provider(s)].delayMs;
  },

  isConfigured(s) {
    const p = provider(s);
    if (p === 'smtp') return smtp.isConfigured(s);
    return Boolean(PROVIDERS[p] && PROVIDERS[p].isConfigured(s));
  },

  validateAddress(addr) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr);
  },

  createSender(s) {
    const p = provider(s);
    if (p === 'smtp') return smtp.createSender(s);
    const prov = PROVIDERS[p];
    if (!prov) throw new Error(`Неизвестный способ отправки email: ${p}`);
    return {
      send: (address, msg) => prov.send(s, address, msg),
      close() {},
    };
  },
};
