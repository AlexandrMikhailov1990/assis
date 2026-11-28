const API = 'https://api.vk.com/method';

// Понятная ошибка при проблемах с сетью
async function safeFetch(url, opts) {
  try {
    return await fetch(url, opts);
  } catch (e) {
    const reason = e.name === 'TimeoutError' ? 'таймаут' : (e.cause && (e.cause.code || e.cause.message)) || e.message;
    throw new Error(`Нет связи с api.vk.com: ${reason}`);
  }
}

async function call(s, method, params) {
  const body = new URLSearchParams({ ...params, access_token: s.vk_token, v: s.vk_api_version || '5.199' });
  const res = await safeFetch(`${API}/${method}`, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (data.error) {
    const err = new Error(`VK ${data.error.error_code}: ${data.error.error_msg}`);
    err.code = data.error.error_code;
    throw err;
  }
  if (!('response' in data)) throw new Error(`VK HTTP ${res.status}`);
  return data.response;
}

module.exports = {
  id: 'vk',
  label: 'ВКонтакте',
  contactField: 'vk_user_id',
  delayMs: 60, // лимит сообщений сообщества — ~20 запросов/сек

  isConfigured(s) {
    return Boolean(s.vk_token);
  },

  validateAddress(addr) {
    return /^-?\d+$/.test(addr);
  },

  createSender(s) {
    return {
      async send(address, { subject, text }) {
        const full = subject ? `${subject}\n\n${text}` : text;
        for (let i = 0; i < full.length; i += 4000) {
          const chunk = full.slice(i, i + 4000);
          const params = {
            peer_id: address,
            message: chunk,
            random_id: String(Math.floor(Math.random() * 2 ** 31)),
          };
          try {
            await call(s, 'messages.send', params);
          } catch (e) {
            if (e.code === 6) { // слишком много запросов в секунду
              await new Promise((r) => setTimeout(r, 1000));
              await call(s, 'messages.send', params);
            } else throw e;
          }
        }
      },
      close() {},
    };
  },

  async getGroup(s) {
    const r = await call(s, 'groups.getById', {});
    const g = Array.isArray(r) ? r[0] : (r.groups && r.groups[0]);
    return g;
  },
};
