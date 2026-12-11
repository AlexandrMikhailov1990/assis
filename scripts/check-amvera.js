/*
 * Проверка задеплоенного «Хвоста Рядом» (Amvera, VPS, любой HTTPS-хост).
 * Запуск: node scripts/check-amvera.js https://tail-nearby.amvera.io
 *
 * Скрипт ничего не меняет в базе, кроме одного тестового аккаунта
 * (он помечается как test+метка времени и его можно удалить вручную).
 * Основная задача — убедиться, что API живой, cookie защищённые,
 * статика отдаётся, а база действительно пишется на постоянный диск.
 */
const base = (process.argv[2] || '').replace(/\/+$/, '');

if (!base) {
  console.error('Укажите адрес: node scripts/check-amvera.js https://<проект>.amvera.io');
  process.exit(2);
}

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra));
}

/** Мини-клиент с cookie-jar: как браузер, но в терминале. */
function client() {
  let cookie = '';
  return async function api(method, url, body) {
    const res = await fetch(base + url, {
      method,
      redirect: 'manual',
      headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    set.forEach((c) => { if (c.startsWith('tail_sid=') && !c.includes('Max-Age=0')) cookie = c.split(';')[0]; });
    const raw = await res.text();
    let data = {};
    try { data = JSON.parse(raw); } catch { /* html или пусто */ }
    return { status: res.status, data, text: raw, headers: res.headers };
  };
}

(async () => {
  console.log(`Проверяем ${base}\n`);
  const https = base.startsWith('https://');
  const anon = client();

  console.log('Инфраструктура');
  let r = await anon('GET', '/api/health');
  ok(r.status === 200 && r.data.ok === true, '/api/health отвечает', r.status);

  r = await anon('GET', '/tail/');
  ok(r.status === 200 && /Хвост Рядом|Рядом гуляют/.test(r.text), '/tail/ отдаётся', r.status);

  r = await anon('GET', '/tail/api.js');
  ok(r.status === 200, 'клиентский api.js на месте', r.status);

  // /stats закрыт для гостя — «API живо» проверяем по /me (гость = owner: null)
  r = await anon('GET', '/api/tail/me');
  ok(r.status === 200 && 'owner' in r.data, 'API «Рядом» подключён', r.status);
  r = await anon('GET', '/api/tail/stats');
  ok(r.status === 403, 'служебные счётчики закрыты для гостя', r.status);
  // Проверяем именно содержимое: однажды admin.html не попал в образ, и
  // SPA-обработчик вместо 404 отдавал index.html — «панель» открывала карту.
  r = await anon('GET', '/admin.html');
  ok(r.status === 200 && /Панель владельца/.test(r.text), 'страница панели владельца отдаётся', r.status);
  r = await anon('GET', '/admin.js');
  ok(r.status === 200 && !/<html/i.test(r.text), 'admin.js отдаётся скриптом, а не index.html', r.status);

  console.log('\nАккаунт и безопасность');
  const tag = Date.now().toString(36);
  // логин — ник (почту приложение не принимает), в нике только латиница/цифры
  const nick = ('check' + tag).slice(0, 20).toLowerCase().replace(/[^a-z0-9]/g, '');
  const password = 'check-' + tag + '-pass';

  r = await anon('POST', '/api/tail/auth/register', { nick, password, pet: { name: 'Проверка' }, consent: true });
  ok(r.status === 201 && r.data.owner && r.data.owner.nick === nick, 'регистрация работает', r.data);

  const setCookie = r.headers.getSetCookie ? r.headers.getSetCookie().join(';') : '';
  ok(/HttpOnly/i.test(setCookie), 'cookie сессии HttpOnly');
  ok(/SameSite=Lax/i.test(setCookie), 'cookie сессии SameSite=Lax');
  if (https) ok(/Secure/i.test(setCookie), 'cookie сессии Secure (HTTPS)');
  else console.log('  i  HTTP без TLS: cookie без Secure — только для локальной проверки');

  ok(!!r.data.consent_at, 'согласие зафиксировано при регистрации', r.data.consent_at);

  r = await anon('POST', '/api/tail/auth/register', { nick, password, pet: { name: 'X' }, consent: true });
  ok(r.status === 409, 'повторная регистрация того же ника отклонена', r.status);

  const guest = client();
  r = await guest('POST', '/api/tail/auth/login', { nick, password: 'wrong-password' });
  ok(r.status === 401, 'неверный пароль отклонён', r.status);
  ok(!/не существует|нет такого/i.test(r.data.error || ''), 'ответ не раскрывает, есть ли такой ник', r.data.error);

  console.log('\nДанные и права');
  const me = client();
  r = await me('POST', '/api/tail/auth/login', { nick, password });
  ok(r.status === 200 && r.data.owner, 'вход работает');

  r = await me('GET', '/api/tail/my-data');
  ok(r.status === 200 && r.data.account && r.data.account.nick === nick, 'выгрузка своих данных работает', r.status);
  ok(!JSON.stringify(r.data).includes('password'), 'в выгрузке нет пароля и хеша');

  console.log('\nПостоянное хранилище');
  r = await me('GET', '/api/tail/me');
  ok(r.status === 200 && r.data.pets && r.data.pets.length === 1, 'питомец сохранился в базе');
  console.log('  i  теперь перезапустите проект в Amvera и запустите скрипт с --cookie:');
  console.log(`     node scripts/check-amvera.js ${base} --login ${nick} ${password}`);
  console.log('     (аккаунт проверочный, после теста его можно удалить через «Мои данные → Удалить аккаунт»)');

  console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nВСЕ ПРОВЕРКИ ПРОЙДЕНЫ');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('\nОшибка сети:', e.message);
  console.error('Проверьте адрес, HTTPS и что проект в Amvera запущен.');
  process.exit(2);
});
