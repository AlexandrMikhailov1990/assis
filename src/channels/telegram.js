const API = 'https://api.telegram.org';

// Понятная ошибка при проблемах с сетью
async function safeFetch(url, opts) {
  try {
    return await fetch(url, opts);
  } catch (e) {
    const reason = e.name === 'TimeoutError' ? 'таймаут' : (e.cause && (e.cause.code || e.cause.message)) || e.message;
    throw new Error(`Нет связи с api.telegram.org: ${reason}`);
  }
}

async function call(token, method, payload) {
  const res = await safeFetch(`${API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    const err = new Error(data.description || `Telegram HTTP ${res.status}`);
    err.retryAfter = data.parameters && data.parameters.retry_after;
    throw err;
  }
  return data.result;
}

module.exports = {
  id: 'telegram',
  label: 'Telegram',
  contactField: 'telegram_chat_id',
  delayMs: 50, // ~20 сообщений/сек, лимит Telegram — 30/сек

  isConfigured(s) {
    return Boolean(s.telegram_token);
  },

  validateAddress(addr) {
    return /^-?\d+$/.test(addr) || /^@[A-Za-z0-9_]{4,}$/.test(addr);
  },

  createSender(s) {
    return {
      async send(address, { subject, text }) {
        const full = subject ? `${subject}\n\n${text}` : text;
        // Лимит Telegram — 4096 символов на сообщение
        for (let i = 0; i < full.length; i += 4096) {
          const chunk = full.slice(i, i + 4096);
          try {
            await call(s.telegram_token, 'sendMessage', { chat_id: address, text: chunk });
          } catch (e) {
            if (e.retryAfter) {
              await new Promise((r) => setTimeout(r, (e.retryAfter + 1) * 1000));
              await call(s.telegram_token, 'sendMessage', { chat_id: address, text: chunk });
            } else throw e;
          }
        }
      },
      close() {},
    };
  },

  // Список чатов, которые писали боту (для получения chat_id)
  async getRecentChats(s) {
    const updates = await call(s.telegram_token, 'getUpdates', { limit: 100 });
    const chats = new Map();
    for (const u of updates) {
      const msg = u.message || u.edited_message || u.channel_post || u.my_chat_member;
      const chat = msg && msg.chat;
      if (!chat) continue;
      const name = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || String(chat.id);
      chats.set(String(chat.id), { chat_id: String(chat.id), name, username: chat.username || '', type: chat.type });
    }
    return [...chats.values()];
  },

  async getMe(s) {
    return call(s.telegram_token, 'getMe');
  },
};
