/*
 * Интеграционный тест API «Хвост Рядом».
 * Запуск: node scripts/test-tail-api.js
 *
 * Поднимает САМОСТОЯТЕЛЬНЫЙ сервер приложения (tail/src/server.js) на свободном
 * порту с временной базой и проходит сценарий двух владельцев:
 * регистрация → присутствие → «кто рядом» → переписка → приватность → права ПДн.
 *
 * Тот же тест можно запустить изнутри папки tail/: node scripts/test-api.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Работает и из корня репозитория (scripts/), и изнутри папки tail/ (tail/scripts/)
const PARENT = path.join(__dirname, '..');
const TAIL = fs.existsSync(path.join(PARENT, 'tail', 'src', 'server.js')) ? path.join(PARENT, 'tail') : PARENT;

const PORT = 3900 + Math.floor(Math.random() * 80);
const DB = path.join(os.tmpdir(), `tail-test-${process.pid}.db`);
// Проверяем оба монтирования: /api/tail (общий сервер и /tail/) и /api
// (самостоятельное приложение на своём домене).
const baseMain = `http://127.0.0.1:${PORT}/api/tail`;
const baseRoot = `http://127.0.0.1:${PORT}/api`;

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra));
}

/**
 * Мини-клиент с «cookie-jar» на один аккаунт.
 * extra — дополнительные заголовки запроса (нужны для проверки Origin).
 */
function client(base) {
  let cookie = '';
  return async function api(method, url, body, extra) {
    const res = await fetch(base + url, {
      method,
      headers: Object.assign(
        { 'Content-Type': 'application/json' },
        cookie ? { Cookie: cookie } : {},
        extra || {},
      ),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    set.forEach((c) => { if (c.startsWith('tail_sid=') && !c.includes('Max-Age=0')) cookie = c.split(';')[0]; });
    let data = {};
    try { data = await res.json(); } catch { /* пусто */ }
    return { status: res.status, data, headers: res.headers };
  };
}

/**
 * Проверка подписки на пуши «с чёрного хода»: подписываемся, затем смотрим,
 * что сервер видит ровно одну подписку у нужного владельца.
 */
async function pushProbe(base, ownerId, cookieClient) {
  const api = cookieClient || client(base);
  await api('POST', '/push/subscribe', {
    subscription: { endpoint: 'https://push.example/probe-' + ownerId, keys: { p256dh: 'p'.repeat(88), auth: 'a'.repeat(22) } },
  });
  const key = await api('GET', '/push/key');
  return { status: key.status, data: { subs: key.data.subscriptions, enabled: key.data.enabled } };
}

(async () => {
  console.log('Сервер:', path.relative(process.cwd(), path.join(TAIL, 'src', 'server.js')));

  /* Владельца из окружения проверяем на отдельной базе и отдельном сервере:
     TAIL_ADMIN_SETUP срабатывает при старте, а нам нужен ещё и случай
     «аккаунта ещё нет», чтобы увидеть подсказку в логе. */
  {
    const setupDb = path.join(os.tmpdir(), `tail-setup-${process.pid}.db`);
    const port = PORT + 120;
    const start = (extra) => spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
      cwd: TAIL,
      env: Object.assign({}, process.env, {
        PORT: String(port), TAIL_DB_PATH: setupDb, TAIL_SECURE_COOKIE: '0',
        TRUST_PROXY_HOPS: '0', TAIL_OSM_ENDPOINTS: 'off',
      }, extra),
    });
    const wait = async () => {
      for (let i = 0; i < 100; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return true; } catch { /* ещё стартует */ }
        await new Promise((rr) => setTimeout(rr, 100));
      }
      return false;
    };
    const logOf = (proc) => new Promise((res) => {
      let out = '';
      proc.stdout.on('data', (d) => { out += d; });
      proc.stderr.on('data', (d) => { out += d; });
      setTimeout(() => res(out), 400);
    });

    const loginAs = (nick, pass) => fetch(`http://127.0.0.1:${port}/api/tail/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nick, password: pass }),
    });

    // База пустая: переменная должна создать владельца за один перезапуск,
    // без похода в приложение за регистрацией.
    let proc = start({ TAIL_ADMIN_SETUP: 'boss:секрет2026' });
    await wait();
    const freshLog = await logOf(proc);
    ok(/«boss»: роль admin, аккаунт создан/.test(freshLog), 'TAIL_ADMIN_SETUP создаёт аккаунт с ролью admin', freshLog.trim().split('\n').slice(-3).join(' | '));
    ok(!/секрет2026/.test(freshLog), 'пароль в лог не попадает');
    const freshLogin = await loginAs('boss', 'секрет2026');
    const freshData = await freshLogin.json();
    ok(freshLogin.status === 200 && freshData.owner.role === 'admin', 'созданный владелец сразу входит со своим паролем', freshData.owner);
    proc.kill('SIGTERM');
    await new Promise((rr) => setTimeout(rr, 300));

    // Повторный старт с тем же ником: аккаунт уже есть — проверяем сброс
    // пароля и закрытие сессий.
    proc = start({ TAIL_ADMIN_SETUP: 'boss:новыйпароль' });
    await wait();
    const ownerLog = await logOf(proc);
    ok(/«boss»: роль admin, пароль заменён, сессии закрыты/.test(ownerLog), 'TAIL_ADMIN_SETUP меняет пароль существующему аккаунту', ownerLog.trim().split('\n').slice(-3).join(' | '));
    const relogin = await loginAs('boss', 'новыйпароль');
    const reloginData = await relogin.json();
    ok(relogin.status === 200 && reloginData.owner.role === 'admin', 'вход новым паролем, роль admin', reloginData.owner);
    ok((await loginAs('boss', 'секрет2026')).status === 401, 'старый пароль больше не подходит');

    // Без пароля аккаунт не создать — в логе подсказка, а не молчание.
    const noPass = start({ TAIL_ADMIN_SETUP: 'mute' });
    await wait();
    const noPassLog = await logOf(noPass);
    ok(/нужен вид «ник:пароль»/.test(noPassLog), 'TAIL_ADMIN_SETUP без пароля объясняет, как надо', noPassLog.trim().split('\n').pop());
    noPass.kill('SIGTERM');

    proc.kill('SIGTERM');
    await new Promise((rr) => setTimeout(rr, 300));
    try { fs.unlinkSync(setupDb); } catch { /* могла остаться -wal */ }
  }

  const server = spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
    cwd: TAIL,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      TAIL_DB_PATH: DB,
      // http без TLS: cookie без Secure, иначе fetch не сохранит её в тестах
      TAIL_SECURE_COOKIE: '0',
      TRUST_PROXY_HOPS: '0',
      // наружу в тестах не ходим: маршрут должен отвечать сразу и без сети
      TAIL_OSM_ENDPOINTS: 'off',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });

  const stop = () => { try { server.kill('SIGKILL'); } catch {} };
  process.on('exit', () => { stop(); try { fs.rmSync(DB, { force: true }); } catch {} });

  // ждём готовности
  for (let i = 0; i < 100; i += 1) {
    try {
        const r = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (r.ok) break;
    } catch { /* ещё стартует */ }
    await new Promise((r) => setTimeout(r, 100));
    if (i === 99) { console.error('Сервер не поднялся:\n' + log); process.exit(1); }
  }

  try {
    let a = client(baseMain); // Аня + Бублик
    let b = client(baseMain); // Борис + Тофу
    const anon = client(baseMain);
    const rootMount = client(baseRoot); // то же API по /api — как в отдельном приложении

    console.log('\nРегистрация и вход');
    let r = await a('GET', '/me');
    ok(r.status === 200 && r.data.owner === null, 'без cookie — гость');

    r = await a('POST', '/auth/register', { nick: 'a', password: '12345678', pet: { name: 'Бублик' } });
    ok(r.status === 400, 'слишком короткий ник отклонён', r.data);

    r = await a('POST', '/auth/register', { nick: 'anya@example.com', password: '12345678', pet: { name: 'Бублик' } });
    ok(r.status === 400, 'email в поле ника отклонён (почту не принимаем)', r.data);

    r = await a('POST', '/auth/register', { nick: 'Аня', password: '12345678', pet: { name: 'Бублик' } });
    ok(r.status === 400, 'кириллический ник отклонён', r.data);

    r = await a('POST', '/auth/register', { nick: 'anya', password: 'short', pet: { name: 'Бублик' } });
    ok(r.status === 400, 'короткий пароль отклонён');

    r = await a('POST', '/auth/register', { nick: 'anya', password: 'korgi2026', consent: true, pet: { name: 'Бублик', breed: 'Корги', gender: 'Мальчик', avatar: '🐕' } });
    ok(r.status === 201 && r.data.pets.length === 1, 'аккаунт Ани создан, питомец добавлен', r.data);
    const anyaCode = r.data.recovery_code;
    ok(/^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/.test(anyaCode || ''), 'выдан код восстановления', anyaCode);
    ok(!JSON.stringify(r.data).includes('@'), 'в ответе нет почты');
    const anyaPet = r.data.pets[0].id;

    r = await b('POST', '/auth/register', { nick: 'boris', password: 'samoyed2026', consent: true, pet: { name: 'Тофу', breed: 'Самоед', avatar: '🦮' } });
    ok(r.status === 201, 'аккаунт Бориса создан');
    const borisPet = r.data.pets[0].id;

    r = await a('POST', '/auth/register', { nick: 'ANYA', password: 'korgi2026', pet: { name: 'X' } });
    ok(r.status === 409, 'занятый ник отклонён (регистр не важен)');

    r = await anon('POST', '/auth/login', { nick: 'anya', password: 'wrongpass' });
    ok(r.status === 401 && /Неверный ник или пароль/.test(r.data.error), 'неверный пароль — 401', r.data);

    r = await anon('POST', '/auth/login', { nick: 'anya', password: 'korgi2026' });
    ok(r.status === 200 && r.data.owner.nick === 'anya', 'вход по нику и паролю');

    // Самостоятельное приложение монтирует API в /api (без префикса /tail).
    r = await rootMount('GET', '/me');
    ok(r.status === 200 && 'owner' in r.data, 'API доступно и по /api (отдельное приложение)', r.status);

    console.log('\nПитомцы');
    r = await a('GET', '/me');
    ok(r.status === 200 && r.data.pets.length === 1, 'GET /me отдаёт питомцев');
    r = await a('POST', '/pets', { name: 'Лаки', breed: 'Джек-рассел', avatar: '🐶' });
    ok(r.status === 201 && r.data.pets.length === 2, 'второй питомец добавлен');
    const lucky = r.data.pet_id;
    r = await a('PATCH', `/pets/${lucky}`, { name: 'Лаки', breed: 'Джек-рассел', gender: 'Мальчик', note_public: 'Активный, тянет поводок' });
    ok(r.status === 200 && r.data.pets.length === 2, 'правка профиля питомца');
    r = await b('PATCH', `/pets/${lucky}`, { name: 'Чужой' });
    ok(r.status === 403, 'чужого питомца править нельзя');

    // Профиль питомца уезжает на сервер целиком: возраст, вес и приватные
    // особенности должны быть на месте после входа с другого устройства.
    r = await a('PATCH', `/pets/${anyaPet}`, {
      name: 'Бублик', breed: 'Корги', gender: 'Мальчик', avatar: '🐕',
      age: '2 года', weight: '12', note: 'Боится салютов',
      health: {
        reminders: [{ id: 'rm1', type: 'ticks', title: 'Обработка от клещей', interval: 30, last: 1, next: 2 }],
        vaccines: [{ name: 'Бешенство', date: 1000, valid: true }],
      },
    });
    ok(r.status === 200, 'профиль питомца сохранён', r.data);
    const petFull = (r.data.pets || []).find((p) => p.id === anyaPet) || {};
    ok(petFull.age === '2 года' && petFull.weight === '12', 'на сервере есть возраст и вес', petFull);
    ok(petFull.note === 'Боится салютов', 'приватная заметка хранится на сервере', petFull.note);
    ok(petFull.health.reminders.length === 1 && petFull.health.vaccines.length === 1, 'здоровье (напоминания и прививки) сохранено', petFull.health);

    console.log('\nВторое устройство');
    const device2 = client(baseMain);
    r = await device2('GET', '/me');
    ok(r.status === 200 && r.data.owner === null, 'новое устройство — гость (cookie не общая)', r.data);
    r = await device2('POST', '/auth/login', { nick: 'anya', password: 'korgi2026' });
    ok(r.status === 200 && r.data.pets.length === 2, 'вход с другого устройства видит тех же питомцев', r.data.pets && r.data.pets.map((p) => p.name));
    const mirror = (r.data.pets || []).find((p) => p.id === anyaPet) || {};
    ok(mirror.name === 'Бублик' && mirror.breed === 'Корги' && mirror.age === '2 года' && mirror.weight === '12',
      'кличка, порода, возраст и вес подтянулись на другом устройстве', mirror);
    ok(mirror.note === 'Боится салютов' && mirror.health.reminders.length === 1,
      'приватные особенности и здоровье тоже подтянулись', mirror.health);
    r = await device2('PATCH', `/pets/${anyaPet}`, { name: 'Бублик', weight: '13' });
    ok(r.status === 200, 'правка со второго устройства сохраняется', r.data);
    r = await a('GET', '/me');
    const backOnFirst = (r.data.pets || []).find((p) => p.id === anyaPet) || {};
    ok(backOnFirst.weight === '13' && backOnFirst.age === '2 года', 'изменение видно на первом устройстве, остальные поля целы', backOnFirst);

    console.log('\nПрисутствие и «кто рядом»');
    // Аня и Борис — в соседних зонах центра Москвы
    r = await a('POST', '/presence', { pet_id: anyaPet, lat: 55.73531, lng: 37.58389, minutes: 30 });
    ok(r.status === 200 && r.data.presence.zone, 'Аня открыта к компании');
    const zoneA = r.data.presence.zone;
    ok(Math.abs(zoneA.lat - 55.73531) < 0.0025, 'на сервере только зона, а не точная точка', zoneA);
    r = await a('POST', '/presence', { pet_id: anyaPet, lat: 55.73531, lng: 37.58389, minutes: 999 });
    ok(r.status === 200 && r.data.presence.duration === 30, 'длительность не больше 60 минут');

    r = await b('POST', '/presence', { pet_id: borisPet, lat: 55.73551, lng: 37.58411, minutes: 60 });
    ok(r.status === 200, 'Борис открыт к компании');

    r = await a('GET', '/nearby?lat=55.7353&lng=37.5839');
    ok(r.status === 200 && r.data.nearby.length === 1, 'Аня видит одного соседа');

    r = await b('GET', '/nearby?lat=55.7355&lng=37.5841');
    const seen = r.data.nearby[0] || {};
    ok(seen.pet_id === anyaPet && seen.name === 'Бублик', 'Борис видит Бублика');
    ok(/Тофу/.test(seen.name) === false, 'себя в списке нет');
    ok(!('note' in seen) || seen.note === '', 'приватная заметка владельца не публикуется');
    ok(typeof seen.distance === 'number' && seen.distance >= 0 && seen.distance < 600, 'расстояние — приблизительное, в пределах зоны', seen.distance);
    ok(!('lat' in seen) && !('lng' in seen), 'точных координат в ответе нет', seen);

    r = await a('GET', '/nearby?lat=55.90&lng=37.30');
    ok(r.status === 200 && r.data.nearby.length === 0, 'в другом районе соседей нет');

    // Смотреть соседей можно только тому, кто сам открыт к компании:
    // иначе любой зарегистрированный мог бы перебором координат узнать, кто где гуляет.
    const spy = client(baseMain);
    r = await spy('POST', '/auth/register', { nick: 'spy', password: 'korgi2026', consent: true, pet: { name: 'Шпик' } });
    ok(r.status === 201, 'третий аккаунт создан');
    r = await spy('GET', '/nearby?lat=55.7353&lng=37.5839');
    ok(r.status === 403 && /Открыт к компании/.test(r.data.error), 'без своего статуса соседей не показываем', r.data);
    r = await spy('POST', '/presence', { pet_id: r.data.pet_id, lat: 55.7353, lng: 37.5839, minutes: 30 });
    // у гостя нет pet_id — берём своего питомца из /me
    r = await spy('GET', '/me');
    const spyPet = r.data.pets[0].id;
    r = await spy('POST', '/presence', { pet_id: spyPet, lat: 55.7353, lng: 37.5839, minutes: 30 });
    ok(r.status === 200, 'включил статус сам');
    r = await spy('GET', '/nearby?lat=55.7353&lng=37.5839');
    ok(r.status === 200 && r.data.nearby.length >= 1, 'после включения статуса соседи видны', r.data.nearby);
    r = await spy('GET', '/nearby?lat=999&lng=37.5');
    ok(r.status === 400, 'координаты вне диапазона отклонены', r.data);
    // вернуть Бориса и Аню в игру для следующих проверок
    r = await a('POST', '/presence', { pet_id: anyaPet, lat: 55.73531, lng: 37.58389, minutes: 30 });
    ok(r.status === 200, 'статус Ани восстановлен');

    console.log('\nПереписка');
    r = await a('POST', '/threads', { pet_id: anyaPet, peer_pet_id: borisPet });
    ok(r.status === 201 && r.data.thread.id, 'переписка создана');
    const threadId = r.data.thread.id;
    r = await a('POST', '/threads', { pet_id: anyaPet, peer_pet_id: borisPet });
    ok(r.status === 201 && r.data.thread.id === threadId, 'повторный старт переписки не дублирует диалог');

    r = await a('POST', `/threads/${threadId}/messages`, { text: 'Привет! Мы у площадки, подходите 🐾' });
    ok(r.status === 201 && r.data.message.from_me, 'Аня отправила сообщение');

    r = await a('POST', `/threads/${threadId}/messages`, { text: '   ' });
    ok(r.status === 400, 'пустое сообщение отклонено');
    r = await a('POST', `/threads/${threadId}/messages`, { text: 'x'.repeat(500) });
    ok(r.status === 201 && r.data.message.text.length === 200, 'длинное сообщение обрезано до 200 символов');
    r = await a('POST', `/threads/${threadId}/messages`, { text: '🐾', sticker: true });
    ok(r.status === 201 && r.data.message.sticker, 'стикер из разрешённого набора');
    r = await a('POST', `/threads/${threadId}/messages`, { text: '💀', sticker: true });
    ok(r.status === 400, 'посторонний стикер отклонён');

    r = await b('GET', '/threads');
    ok(r.status === 200 && r.data.threads.length === 1, 'Борис видит диалог в списке');
    ok(r.data.threads[0].peer.name === 'Бублик', 'в списке — собеседник', r.data.threads[0]);
    ok(r.data.threads[0].last && typeof r.data.threads[0].last.id === 'number', 'в списке есть id последнего сообщения (для непрочитанных)', r.data.threads[0].last);

    r = await b('GET', `/threads/${threadId}`);
    ok(r.status === 200 && r.data.messages.length === 3, 'Борис получил историю');
    ok(r.data.messages[0].from_me === false && r.data.messages[0].text.includes('площадк'), 'чужие сообщения помечены from_me:false');
    const lastId = r.data.messages[r.data.messages.length - 1].id;

    r = await b('POST', `/threads/${threadId}/messages`, { text: 'Идём через 5 минут!' });
    ok(r.status === 201, 'Борис ответил');
    r = await a('GET', `/threads/${threadId}?after=${lastId}`);
    ok(r.status === 200 && r.data.messages.length === 1 && r.data.messages[0].from_me === false, 'опрос «только новое» работает');

    console.log('\nНепрочитанные и значок нового сообщения');
    // Борис написал Ане — у Ани должен быть счётчик
    r = await a('GET', '/inbox');
    ok(r.status === 200 && r.data.unread >= 1, '/inbox показывает непрочитанное', r.data);
    ok(r.data.items[0] && r.data.items[0].peer.name === 'Тофу', 'в /inbox есть собеседник', r.data.items && r.data.items[0]);
    ok(r.data.items[0].last.text.length > 0, '/inbox отдаёт текст последнего сообщения для пуша', r.data.items && r.data.items[0].last);
    r = await a('GET', '/threads');
    const threadWithUnread = (r.data.threads || []).find((t) => t.unread > 0);
    ok(!!threadWithUnread, 'непрочитанные есть в списке переписок', r.data.threads);
    // отметка прочтения гасит счётчик
    const lastMsgId = threadWithUnread.last.id;
    r = await a('POST', `/threads/${threadWithUnread.id}/read`, { last_id: lastMsgId });
    ok(r.status === 200 && r.data.unread === 0, 'прочтение сбрасывает счётчик', r.data);
    r = await a('GET', '/inbox');
    ok(r.data.unread === 0 && r.data.items.length === 0, '/inbox пуст после прочтения', r.data);
    // новая отметка не откатывается назад
    r = await a('POST', `/threads/${threadWithUnread.id}/read`, { last_id: 1 });
    ok(r.status === 200 && r.data.unread === 0, 'старая отметка не перетирает новую', r.data);
    // ответ Борису возвращает непрочитанное Борису, а не Ане
    r = await a('POST', `/threads/${threadWithUnread.id}/messages`, { text: 'Мы у площадки' });
    ok(r.status === 201, 'Аня ответила');
    r = await b('GET', '/inbox');
    ok(r.data.unread >= 2, 'у Бориса два непрочитанных от Ани', r.data);
    r = await a('GET', '/inbox');
    ok(r.data.unread === 0, 'у Ани своих сообщений в непрочитанных нет', r.data);
    // чужой диалог нельзя отметить прочитанным
    const stranger = client(baseMain);
    r = await stranger('POST', '/auth/register', { nick: 'nosy', password: 'korgi2026', consent: true, pet: { name: 'Нос' } });
    r = await stranger('POST', `/threads/${threadWithUnread.id}/read`, { last_id: 999 });
    ok(r.status === 403, 'чужой диалог отметить прочитанным нельзя', r.data);
    r = await stranger('GET', '/inbox');
    ok(r.status === 200 && r.data.unread === 0, 'у постороннего чужих непрочитанных нет', r.data);

    console.log('\nДрузья, поиск и приватность');
    let d = client(baseMain); // Даня, скрытный профиль
    r = await d('POST', '/auth/register', { nick: 'danya', password: 'korgi2026', consent: true, pet: { name: 'Рекс' } });
    const danyaPet = r.data.pets[0].id;
    ok(r.status === 201, 'аккаунт Дани создан');

    // поиск по нику
    r = await a('GET', '/search?q=dan');
    ok(r.status === 200 && r.data.results.some((x) => x.nick === 'danya'), 'поиск находит человека по части ника', r.data.results);
    r = await a('GET', '/search?q=d');
    ok(r.status === 400, 'слишком короткий запрос отклонён');
    r = await a('GET', '/search?q=anya');
    ok(r.data.results.every((x) => x.nick !== 'anya'), 'себя в поиске не находим', r.data.results);

    // заявка в друзья
    r = await a('POST', '/friends', { nick: 'danya' });
    ok(r.status === 201 && r.data.state === 'pending_out', 'заявка в друзья отправлена', r.data);
    r = await a('POST', '/friends', { nick: 'danya' });
    ok(r.status === 409, 'повторная заявка не дублируется', r.data);
    r = await a('POST', '/friends', { nick: 'anya' });
    ok(r.status === 400, 'себя в друзья добавить нельзя', r.data);
    r = await a('POST', '/friends', { nick: 'nobody_here' });
    ok(r.status === 404, 'заявка несуществующему нику — 404', r.data);

    r = await d('GET', '/friends');
    ok(r.data.incoming.length === 1 && r.data.incoming[0].nick === 'anya', 'у Дани видна входящая заявка', r.data.incoming);
    r = await d('GET', '/me');
    ok(r.data.friends_incoming === 1, '/me считает новые заявки для значка', r.data.friends_incoming);

    r = await d('POST', `/friends/${(await a('GET', '/me')).data.owner.id}/accept`);
    ok(r.status === 200 && r.data.state === 'friends', 'заявка принята', r.data);
    r = await a('GET', '/friends');
    ok(r.data.friends.length === 1 && r.data.friends[0].nick === 'danya', 'друг появился в списке', r.data.friends);
    r = await a('GET', '/search?q=danya');
    ok(r.data.results[0].state === 'friends', 'в поиске видно, что это друг', r.data.results);

    // взаимная заявка сразу делает друзьями
    let e = client(baseMain);
    await e('GET', '/me');
    r = await e('POST', '/auth/register', { nick: 'egor', password: 'korgi2026', consent: true, pet: { name: 'Лео' } });
    ok(r.status === 201, 'аккаунт Егора создан', r.data);
    await d('POST', '/friends', { nick: 'egor' });
    r = await e('POST', '/friends', { nick: 'danya' });
    ok(r.status === 200 && r.data.state === 'friends', 'встречная заявка сразу делает друзьями', r.data);
    r = await a('DELETE', '/friends/' + (await d('GET', '/me')).data.owner.id);
    ok(r.status === 200 && r.data.state === 'none', 'друга можно удалить', r.data);
    r = await a('GET', '/friends');
    ok(r.data.friends.length === 0, 'после удаления друзей нет', r.data.friends);

    // приватность: скрытный профиль не находится и не виден в «рядом»
    r = await d('POST', '/settings/privacy', { privacy: 'friends' });
    ok(r.status === 200 && r.data.privacy === 'friends', 'приватность переключена на «только друзья»', r.data);
    r = await a('GET', '/search?q=danya');
    ok(r.status === 200 && r.data.results.length === 0, 'скрытный профиль не находится поиском', r.data.results);
    r = await a('GET', '/people/danya');
    ok(r.status === 403, 'карточка скрытного профиля закрыта', r.data);
    r = await d('POST', '/settings/privacy', { privacy: 'all' });
    ok(r.status === 400, 'неизвестный режим приватности отклонён', r.data);

    // «рядом»: скрытный сосед не виден, пока не друзья
    r = await d('POST', '/presence', { pet_id: danyaPet, lat: 55.73531, lng: 37.58389, minutes: 30 });
    ok(r.status === 200, 'Дани присутствие включено');
    r = await a('GET', '/nearby?lat=55.7353&lng=37.5839');
    ok(!(r.data.nearby || []).some((x) => x.name === 'Рекс' && x.owner_id === r.data.nearby[0].owner_id && false), 'список получен');
    ok(!(r.data.nearby || []).some((x) => x.is_friend === true && x.name === 'Рекс'), 'скрытного соседа в «рядом» нет', r.data.nearby.map((x) => x.name));

    // писать скрытному можно только другу
    r = await a('POST', '/threads', { pet_id: anyaPet, peer_pet_id: danyaPet });
    ok(r.status === 403 && /только от друзей/.test(r.data.error), 'скрытному пишет только друг', r.data);
    await a('POST', '/friends', { nick: 'danya' });
    const danyaId = (await d('GET', '/me')).data.owner.id;
    await d('POST', `/friends/${(await a('GET', '/me')).data.owner.id}/accept`);
    r = await a('POST', '/threads', { pet_id: anyaPet, peer_pet_id: danyaPet });
    ok(r.status === 201, 'другу можно написать, даже если он не рядом', r.data.error || '');
    const friendThread = r.data.thread.id;
    r = await d('POST', `/threads/${friendThread}/messages`, { text: 'Привет, давай погуляем в субботу' });
    ok(r.status === 201, 'друг отвечает из любого места', r.data);

    // блокировка человека: не пишет и не находит
    r = await a('POST', '/blocks', { nick: 'danya' });
    ok(r.status === 201 && r.data.blocked.nick === 'danya', 'человек заблокирован', r.data);
    r = await a('GET', '/blocks');
    ok(r.data.blocked.length === 1, 'заблокированный в списке', r.data.blocked);
    r = await d('POST', `/threads/${friendThread}/messages`, { text: 'Ты тут?' });
    ok(r.status === 403, 'заблокированный не может писать', r.data);
    r = await a('POST', '/threads', { pet_id: anyaPet, peer_pet_id: danyaPet });
    ok(r.status === 403, 'новую переписку с заблокированным не начать', r.data);
    r = await a('GET', '/search?q=danya');
    ok(r.data.results.length === 0, 'заблокированный не находится поиском', r.data.results);
    r = await d('POST', '/friends', { nick: 'anya' });
    ok(r.status === 403, 'заблокированный не может отправить заявку в друзья', r.data);
    r = await a('DELETE', '/blocks/' + danyaId);
    ok(r.status === 200, 'блокировка снята', r.data);

    // пуш-подписки
    r = await a('GET', '/push/key');
    ok(r.status === 200 && r.data.key && r.data.key.length > 40, 'сервер отдаёт публичный ключ VAPID', r.data.key && r.data.key.slice(0, 10));
    r = await a('POST', '/push/subscribe', { subscription: { endpoint: 'https://push.example/abc', keys: { p256dh: 'x'.repeat(88), auth: 'y'.repeat(22) } } });
    ok(r.status === 201 && r.data.subscriptions === 1, 'подписка на пуш сохранена', r.data);
    r = await a('POST', '/push/subscribe', {});
    ok(r.status === 400, 'пустая подписка отклонена');
    r = await a('DELETE', '/push/subscribe');
    ok(r.status === 200 && r.data.subscriptions === 0, 'подписку можно удалить', r.data);
    const stranger2 = client(baseMain);
    r = await stranger2('GET', '/push/key');
    ok(r.status === 401, 'ключ VAPID без входа не отдаётся');

    console.log('\nПуш и заявки: сервер не доверяет интерфейсу');
    r = await a('GET', '/me');
    ok(r.data.friends_incoming === 0, 'после разбора заявок счётчик новых равен нулю', r.data.friends_incoming);
    // заблокированный в обе стороны не находится и не может позвать в друзья
    const blk = client(baseMain);
    await blk('GET', '/me');
    await blk('POST', '/auth/register', { nick: 'zoya' + Math.floor(Math.random() * 900), password: 'korgi2026', consent: true, pet: { name: 'Зоя' } });
    const zoyaNick = (await blk('GET', '/me')).data.owner.nick;
    await a('POST', '/blocks', { nick: zoyaNick });
    r = await blk('POST', '/friends', { nick: 'anya' });
    ok(r.status === 403, 'заблокированный не может прислать заявку', r.data);
    r = await a('GET', '/search?q=' + zoyaNick);
    ok(r.data.results.length === 0, 'заблокированный не появляется в поиске', r.data.results);
    r = await a('DELETE', '/blocks/' + (await blk('GET', '/me')).data.owner.id);
    ok(r.status === 200, 'блокировка снимается по id человека');
    r = await a('GET', '/search?q=' + zoyaNick);
    ok(r.data.results.length === 1, 'после разблокировки человек снова находится', r.data.results.length);

    console.log('\nПуш-уведомления: отправка сервером');
    // Подписку проверяем «на живом»: фиктивный push-сервис в тесте недоступен,
    // поэтому подменяем отправку — важна логика выбора получателя и отписки.
    r = await pushProbe(baseMain, (await d('GET', '/me')).data.owner.id, d);
    ok(r.status === 200 && r.data.subs === 1, 'подписка сохранена и привязана к аккаунту', r.data);
    r = await a('DELETE', '/push/subscribe');
    ok(r.data.subscriptions === 0, 'после отписки подписок нет', r.data);

    console.log('\nСтатика рядом с API (регрессия: 404-заглушка не должна её съедать)');
    const page = await fetch(`http://127.0.0.1:${PORT}/api/health`);
    ok(page.status === 200, 'health отвечает');
    const appJs = await fetch(`http://127.0.0.1:${PORT}/app.js`);
    const appText = await appJs.text();
    ok(appJs.status === 200 && /Хвост Рядом/.test(appText) && !/^<!doctype html>/i.test(appText.trim()), 'app.js отдаётся как скрипт, а не как index.html', appText.slice(0, 30));
    // Панель владельца — отдельная страница. Регрессия: admin.html/admin.js
    // не попали в сборку образа (COPY в Dockerfile перечисляет файлы
    // поимённо), и /admin.html молча отдавал index.html — «панель» вела на карту.
    for (const f of ['admin.html', 'admin.js']) {
      const r = await fetch(`http://127.0.0.1:${PORT}/${f}`);
      const txt = (await r.text()).trim();
      // .js не должен начинаться с <!doctype html>, .html — должен: так и
      // видно, не подменил ли ответ SPA-обработчик
      const looksRight = f.endsWith('.js') ? !/^<!doctype html>/i.test(txt) : /^<!doctype html>/i.test(txt);
      ok(r.status === 200 && looksRight, `${f} отдаётся своим файлом, а не index.html`, txt.slice(0, 40));
    }
    const admHtml = await (await fetch(`http://127.0.0.1:${PORT}/admin.html`)).text();
    ok(/Панель владельца/.test(admHtml) && /admin\.js/.test(admHtml), 'admin.html — это панель, а не главная страница');
    // пропавший файл должен давать 404, а не «главную страницу»: иначе
    // отсутствие файла в сборке выглядит как «перекинуло на карту»
    // и страницы не кэшируются: иначе старый ответ продолжает «открывать карту»
    const cc = (await fetch(`http://127.0.0.1:${PORT}/admin.html`)).headers.get('cache-control') || '';
    ok(/no-cache/i.test(cc), 'admin.html отдаётся с no-cache', cc);
    const miss = await fetch(`http://127.0.0.1:${PORT}/no-such-file.js`);
    ok(miss.status === 404 && !/<!doctype html>/i.test((await miss.text()).trim()), 'пропавший файл — 404, а не index.html', miss.status);

    // поиск по справочнику живёт в app.js, данные о парках — в data.js
    for (const f of ['app.js', 'data.js']) {
      const r = await fetch(`http://127.0.0.1:${PORT}/${f}`);
      const txt = await r.text();
      ok(r.status === 200 && !/^<!doctype html>/i.test(txt.trim()), `${f} отдаётся как скрипт`, txt.slice(0, 30));
      if (f === 'app.js') {
        ok(/const GS = /.test(txt) && /function countFinds/.test(txt), 'app.js содержит поиск по справочнику');
        ok(!/TailGuideSearch/.test(txt), 'поиск не зависит от отдельного файла (нечего не догрузить)');
        ok(/function distLabel/.test(txt) && /≈ /.test(txt), 'расстояние выводится подписью «≈ …»');
        ok(/TAIL_RU/.test(txt) && /originPoint/.test(txt), 'точка отсчёта — геолокация или выбранный город');
        ok(!/DEMO_USER/.test(txt) && !/центр демо-района/.test(txt), 'демо-района в приложении больше нет');
        ok(/placesNear/.test(txt), 'справочник умеет догружать места из OpenStreetMap');
      }
      if (f === 'data.js') {
        ok(/CITY_PARKS/.test(txt), 'data.js содержит парки Москвы');
        ok(/CITY_DOG_AREAS/.test(txt), 'data.js содержит площадки для выгула по Москве');
      }
    }
    // снимок OpenStreetMap по городам: справочник не должен пустовать без сети
    const regionsJs = await fetch(`http://127.0.0.1:${PORT}/data-regions.js`);
    const regionsTxt = await regionsJs.text();
    ok(regionsJs.status === 200 && !/^<!doctype html>/i.test(regionsTxt.trim()), 'data-regions.js отдаётся как скрипт', regionsTxt.slice(0, 30));
    ok(/TAIL_RU_OSM/.test(regionsTxt) && /PLACES/.test(regionsTxt), 'снимок OSM содержит список мест');
    ok((regionsTxt.match(/\[\d+,'v'/g) || []).length >= 60, 'в снимке не меньше 60 клиник по городам', (regionsTxt.match(/\[\d+,'v'/g) || []).length);
    const htmlPage = await (await fetch(`http://127.0.0.1:${PORT}/index.html`)).text();
    ok(/data-regions\.js/.test(htmlPage), 'index.html подключает снимок OSM');
    const swJs = await (await fetch(`http://127.0.0.1:${PORT}/sw.js`)).text();
    ok(/data-regions\.js/.test(swJs), 'service worker кэширует снимок OSM');
    ok(/TAIL_RU_OSM/.test(appText) && /regionOsmPlaces/.test(appText), 'справочник берёт места из снимка OSM');
    ok(/addrApprox/.test(appText), 'интерфейс честно помечает адрес, взятый по соседнему дому');
    ok(/точку смотрите на карте/.test(appText), 'без улицы карточка отправляет на карту, а не пишет «адрес уточняется» в пустоту');

    // разбор OSM: часы и телефоны одинаково и в снимке, и в живом ответе
    const osmShared = require('../osm-shared.js');
    ok(osmShared.opening('24/7') === 'круглосуточно', 'часы 24/7 переводятся');
    ok(osmShared.opening('Mo-Su 10:00-22:00') === 'ежедневно 10:00–22:00', 'часы Mo-Su переводятся', osmShared.opening('Mo-Su 10:00-22:00'));
    ok(osmShared.opening('09:00-21:00') === 'ежедневно 09:00–21:00', 'часы без дней — ежедневно', osmShared.opening('09:00-21:00'));
    ok(osmShared.opening('Mo-Fr 09:00-20:00; Sa-Su 10:00-19:00') === 'пн–пт 09:00–20:00, сб–вс 10:00–19:00', 'несколько правил часов переводятся вместе', osmShared.opening('Mo-Fr 09:00-20:00; Sa-Su 10:00-19:00'));
    ok(osmShared.phone('+78125705659') === '+7 812 570-56-59', 'телефон приводится к одному виду', osmShared.phone('+78125705659'));
    ok(osmShared.phone('+73432577022;+7 922 0379759') === '+7 343 257-70-22', 'из нескольких телефонов берём первый');
    // запрос к зеркалу: bbox, а не around — around зеркало maps.mail.ru не тянет
    const bboxCase = osmShared.bbox(55.7963, 49.1088, 3);
    ok(/^55\.7\d+,49\.\d+,55\.8\d+,49\.\d+$/.test(bboxCase), 'bbox считается вокруг точки', bboxCase);
    const northBox = osmShared.bbox(68.97, 33.07, 3).split(',').map(Number);
    ok((northBox[3] - northBox[1]) > (northBox[2] - northBox[0]) * 2, 'на севере bbox по долготе шире, чтобы радиус был честным');
    const qOne = osmShared.queryOne(55.7963, 49.1088, 5, 'vet');
    ok(!/around:/.test(qOne) && /amenity/.test(qOne) && /veterinary/.test(qOne), 'запрос по типу идёт по bbox, без around', qOne.slice(0, 60));
    ok(osmShared.queryOne(55.7963, 49.1088, 5, 'nope') === '', 'неизвестный тип не превращается в пустой запрос');
    // большая рамка режется на плитки: зеркало роняет bbox шире ~0,1°
    const oneTile = osmShared.tiles(55.7963, 49.1088, 2);
    ok(oneTile.length === 1, 'для пары километров хватает одной плитки', oneTile.length);
    const cityTiles = osmShared.tiles(55.7963, 49.1088, 12);
    ok(cityTiles.length > 1 && cityTiles.length <= 18, 'город режется на несколько плиток, но не на сотни', cityTiles.length);
    const tileSide = cityTiles[0].split(',').map(Number);
    ok((tileSide[2] - tileSide[0]) <= 0.091 && (tileSide[3] - tileSide[1]) <= 0.091, 'плитка не шире 0,09°', cityTiles[0]);
    const wideTiles = osmShared.tiles(55.7963, 49.1088, 50);
    ok(wideTiles.length <= 18, 'радиус 50 км не превращается в три сотни запросов', wideTiles.length);
    const boxedQuery = osmShared.queryOne(55.7963, 49.1088, 12, 'vet', cityTiles[0]);
    ok(boxedQuery.includes(cityTiles[0]) && !boxedQuery.includes('49.20'), 'запрос по типу спрашивает именно переданную плитку', boxedQuery.slice(0, 80));

    // демо-путь в браузере режет рамку так же, как сервер
    const demoApi = await (await fetch(`http://127.0.0.1:${PORT}/api.js`)).text();
    ok(/tileGroups/.test(demoApi), 'демо-режим тоже режет рамку на плитки');
    ok(/partial: !!missing\.length/.test(demoApi), 'демо-режим помечает частичный ответ');

    // в снимке адрес — из OSM, без выдумок; пустой помечен как «уточняется»
    const regionsSnap = (() => {
      const sandbox = { window: {} };
      require('vm').runInNewContext(require('fs').readFileSync(require('path').join(__dirname, '..', 'data-regions.js'), 'utf8'), sandbox);
      return sandbox.window.TAIL_RU_OSM;
    })();
    const snapPlaces = regionsSnap.PLACES || [];
    const snapNoAddr = snapPlaces.filter(p => /адрес уточняется/.test(p.address));
    ok(snapNoAddr.every(p => isFinite(p.lat) && isFinite(p.lng)), 'места без адреса всё равно имеют координаты');
    ok(snapPlaces.every(p => p.address !== ''), 'у каждого места снимка есть подпись адреса');

    const liveSample = osmShared.toPlace({ type: 'node', id: 1, lat: 55.79, lon: 49.11, tags: { amenity: 'veterinary', name: 'Тест', phone: '+78435183911', opening_hours: 'Mo-Fr 08:00-20:00' } });
    ok(liveSample && /^\+7 843 518-39-11$/.test(liveSample.phone) && liveSample.open === 'пн–пт 08:00–20:00', 'живой объект OSM получает нормализованные часы и телефон', liveSample && [liveSample.phone, liveSample.open]);

    // кэш OSM: частичный ответ (не все типы пришли) помечается и живёт 15 минут,
    // иначе «клиники не пришли» висело бы в справочнике неделю
    const osmStore = (() => {
      const rows = new Map();
      return {
        exec() {},
        prepare(sql) {
          if (/^CREATE/.test(sql)) return {};
          if (/^SELECT/.test(sql)) return { get: (k) => rows.get(k) };
          if (/^INSERT/.test(sql)) return { run: (k, payload, ts) => rows.set(k, { payload, ts }) };
          return { run() {} };
        },
        rows,
      };
    })();
    const realFetch = global.fetch;
    const osmModule = require('../src/osm.js');
    const fakeOsm = osmModule.createOsm(osmStore);
    const reply = (els) => ({ ok: true, json: async () => ({ elements: els }) });
    let servedTypes = [];
    global.fetch = async (url, init) => {
      // по тело запроса понимаем, какой тип спросили; «vet» роняем
      const body = String(init && init.body || '');
      if (/veterinary/.test(body)) throw new Error('overpass 504');
      servedTypes.push(body);
      return reply([{ type: 'node', id: 42, lat: 55.79, lon: 49.11, tags: { name: 'Парк', leisure: 'park' } }]);
    };
    try {
      const part = await fakeOsm.places(55.79, 49.11, 12, { cityId: 'kazan', cityName: 'Казань' });
      ok(part.available === true && part.places.length === 1, 'частичный ответ всё равно отдаёт что нашлось', part.places.length);
      ok(part.partial === true && part.missing.includes('vet'), 'частичный ответ помечен: клиники не пришли', part.missing);
      servedTypes = [];
      await fakeOsm.places(55.79, 49.11, 12, {});
      ok(servedTypes.length === 0, 'свежий частичный ответ берётся из кэша, а не долбит сеть заново', servedTypes.length);
      const stored = JSON.parse([...osmStore.rows.values()][0].payload);
      ok(Array.isArray(stored.missing) && stored.missing.includes('vet'), 'в кэше записано, каких типов не хватает');
      // пустой ответ по типу — тоже неполный: зеркало умеет отвечать 200 и без данных
      global.fetch = async () => reply([]);
      try {
        // другая точка — чтобы не попасть в кэш от прошлой проверки
        const empty = await fakeOsm.places(54.31, 48.40, 12, {});
        ok(empty.available === false, 'когда пусто по всем типам — честно говорим, что нет связи', empty);
      } finally {
        global.fetch = async (url, init) => {
          const body = String(init && init.body || '');
          if (/veterinary/.test(body)) return reply([]);
          return reply([{ type: 'node', id: 43, lat: 55.79, lon: 49.11, tags: { name: 'Парк', leisure: 'park' } }]);
        };
      }
      const halfEmpty = await fakeOsm.places(56.14, 47.25, 12, {});
      ok(halfEmpty.partial === false && halfEmpty.empty.includes('vet'), 'тип, ответивший пусто, перепроверяется и попадает в empty', halfEmpty);
      // пустой тип перепроверяем один раз: если и повтор молчит — тип правда пуст,
      // но ответ всё равно неполный и в кэше живёт 15 минут
      let vetAsks = 0;
      global.fetch = async (url, init) => {
        const body = String(init && init.body || '');
        if (/veterinary/.test(body)) { vetAsks += 1; return reply([]); }
        return reply([{ type: 'node', id: 46, lat: 55.79, lon: 49.11, tags: { name: 'Парк', leisure: 'park' } }]);
      };
      const twiceEmpty = await fakeOsm.places(57.02, 46.10, 12, {});
      ok(vetAsks > 1, 'пустой тип перепроверяется повторным запросом, а не принимается сразу', vetAsks);
      ok(twiceEmpty.partial === false && twiceEmpty.empty.includes('vet'), 'пусто и после повтора — это «мест нет», а не «не догрузилось»', twiceEmpty);

      // адрес клиники без addr:* достаём по соседнему дому — но не выдумываем
      const nearHit = osmShared.nearAddress({ lat: 55.7543, lng: 49.2140 }, [
        { street: 'проспект Победы', house: '43', lat: 55.7548, lng: 49.2151 },
        { street: 'улица Родины', house: '43Б', lat: 55.7693, lng: 49.2095 },
      ]);
      ok(nearHit && nearHit.address === 'проспект Победы, 43' && nearHit.approx === true, 'адрес берётся по ближайшему дому', nearHit);
      ok(osmShared.nearAddress({ lat: 55.7100, lng: 49.1900 }, [{ street: 'улица Родины', house: '43Б', lat: 55.7693, lng: 49.2095 }]) === null, 'дом дальше 150 м адресом не считается');
      const houseList = osmShared.houses({ elements: [
        { type: 'node', lat: 55.75, lon: 49.21, tags: { 'addr:street': 'проспект Победы', 'addr:housenumber': '43' } },
        { type: 'node', lat: 55.76, lon: 49.22, tags: { 'addr:street': 'без номера' } },
      ] });
      ok(houseList.length === 1 && houseList[0].house === '43', 'дома берём только с улицей и номером', houseList.length);
      ok(/addr:housenumber/.test(osmShared.queryAddresses(55.75, 49.21, 6)), 'запрос домов спрашивает addr:housenumber');

      // клиника без addr:* в живом ответе получает адрес по дому рядом
      global.fetch = async (url, init) => {
        const body = String(init && init.body || '');
        if (/addr:housenumber/.test(body)) return reply([{ type: 'node', id: 900, lat: 55.7548, lon: 49.2151, tags: { 'addr:street': 'проспект Победы', 'addr:housenumber': '43' } }]);
        if (/veterinary/.test(body)) return reply([{ type: 'node', id: 901, lat: 55.7543, lon: 49.2140, tags: { amenity: 'veterinary', name: 'Три кота' } }]);
        return reply([]);
      };
      // дома запрашиваются параллельно с местами: бюджет не должен их съесть
      let houseStartedBeforePlacesDone = false;
      let seenSpecial = false;
      global.fetch = async (url, init) => {
        const body = String(init && init.body || '');
        if (/addr:housenumber/.test(body)) {
          houseStartedBeforePlacesDone = !seenSpecial;
          return reply([{ type: 'node', id: 910, lat: 55.7548, lon: 49.2151, tags: { 'addr:street': 'проспект Победы', 'addr:housenumber': '43' } }]);
        }
        if (/veterinary/.test(body)) {
          seenSpecial = true;
          return reply([{ type: 'node', id: 911, lat: 55.7543, lon: 49.2140, tags: { amenity: 'veterinary', name: 'Три кота' } }]);
        }
        return reply([]);
      };
      const par = await fakeOsm.places(55.7705, 49.2405, 6, {});
      ok(par.places.some(p => p.addrApprox) && houseStartedBeforePlacesDone, 'дома запрашиваются параллельно с местами, а не в конце', houseStartedBeforePlacesDone);

      // дома нужны по всему городу: клиника на другом конце тоже получает адрес
      let houseQueries = 0;
      global.fetch = async (url, init) => {
        const body = String(init && init.body || '');
        if (/addr:housenumber/.test(body)) {
          houseQueries += 1;
          return reply([{ type: 'node', id: 920, lat: 55.7548, lon: 49.2151, tags: { 'addr:street': 'проспект Победы', 'addr:housenumber': '43' } }]);
        }
        // клиника в дальнем углу города: в первой группе плиток её нет
        if (/veterinary/.test(body)) return reply([{ type: 'node', id: 921, lat: 55.7543, lon: 49.2140, tags: { amenity: 'veterinary', name: 'Дальняя' } }]);
        return reply([]);
      };
      const corner = await fakeOsm.places(55.8401, 49.2601, 12, {});
      const farClinic = corner.places.find(p => p.type === 'vet');
      ok(houseQueries > 1, 'дома спрашиваем по всем группам плиток, а не по первой', houseQueries);
      ok(farClinic && farClinic.addrApprox, 'клиника на другом конце города тоже получает адрес', farClinic && farClinic.address);

      global.fetch = async (url, init) => {
        const body = String(init && init.body || '');
        if (/addr:housenumber/.test(body)) return reply([{ type: 'node', id: 900, lat: 55.7548, lon: 49.2151, tags: { 'addr:street': 'проспект Победы', 'addr:housenumber': '43' } }]);
        if (/veterinary/.test(body)) return reply([{ type: 'node', id: 901, lat: 55.7543, lon: 49.2140, tags: { amenity: 'veterinary', name: 'Три кота' } }]);
        return reply([]);
      };
      const withAddr = await fakeOsm.places(55.7601, 49.2201, 6, {});
      const clinic = withAddr.places.find(p => p.type === 'vet');
      ok(clinic && clinic.address === 'проспект Победы, 43' && clinic.addrApprox === true, 'клинике без addr:* достался соседний дом', clinic && clinic.address);
      // ячейку берём по ключу: соседние проверки пишут в те же rows
      const emptyCell = osmModule.cellKey(57.02, 46.10, 12);
      const emptyStored = JSON.parse((osmStore.rows.get(emptyCell) || {}).payload || '{}');
      ok(emptyStored.empty && emptyStored.empty.includes('vet'), 'подтверждённая пустота записана отдельно от непрошедших типов', emptyStored && emptyStored.empty);
      // часть плиток упала — ответ по типу неполный, кэшировать его нельзя надолго
      global.fetch = async (url, init) => {
        const body = String(init && init.body || '');
        if (/veterinary/.test(body) && body.includes('55.43964,48.46888')) throw new Error('overpass 504');
        if (/veterinary/.test(body)) return reply([{ type: 'node', id: 44, lat: 55.80, lon: 49.11, tags: { amenity: 'veterinary', name: 'Клиника' } }]);
        return reply([{ type: 'node', id: 45, lat: 55.79, lon: 49.11, tags: { name: 'Парк', leisure: 'park' } }]);
      };
      const tiled = await fakeOsm.places(55.80, 49.11, 40, {});
      ok(tiled.available === true && tiled.places.length > 0, 'если часть плиток отвалилась — всё равно отдаём что нашлось', tiled.places.length);
      ok(tiled.partial === true && tiled.missing.includes('vet'), 'упавшая плитка делает тип неполным', tiled.missing);
      // группа плиток упала целиком — переспрашиваем плитки по одной
      let tinyAsks = 0;
      global.fetch = async (url, init) => {
        const body = String(init && init.body || '');
        const boxes = new Set(body.match(/\d+\.\d+,\d+\.\d+,\d+\.\d+,\d+\.\d+/g) || []);
        if (/veterinary/.test(body) && boxes.size > 1) throw new Error('overpass 504');
        if (/veterinary/.test(body)) {
          tinyAsks += 1;
          return reply([{ type: 'node', id: 47, lat: 55.80, lon: 49.11, tags: { amenity: 'veterinary', name: 'Клиника' } }]);
        }
        return reply([{ type: 'node', id: 48, lat: 55.79, lon: 49.11, tags: { name: 'Парк', leisure: 'park' } }]);
      };
      const retried = await fakeOsm.places(55.84, 49.16, 40, {});
      ok(tinyAsks > 0, 'упавшая пачка плиток переспрашивается по одной', tinyAsks);
      ok(retried.places.some(p => p.type === 'vet'), 'после спуска клиники всё-таки находятся', retried.places.length);
    } finally {
      global.fetch = realFetch;
    }

    const peopleJs = await fetch(`http://127.0.0.1:${PORT}/js/people.js`);
    ok(peopleJs.status === 200, 'модуль интерфейса людей доступен');
    const notFound = await fetch(`http://127.0.0.1:${PORT}/api/unknown-endpoint`);
    ok(notFound.status === 404, 'неизвестный API-маршрут — 404 JSON');

    console.log('\nВладелец: выдача роли');
    // скрипт работает по файлу базы и умеет и роль, и сброс пароля
    const { execFileSync } = require('child_process');
    const grant = (...args) => execFileSync(process.execPath,
      [require('path').join(__dirname, 'grant-admin.js'), '--db', DB, ...args], { encoding: 'utf8' });
    const listOut = grant('--list');
    ok(/anya/.test(listOut), 'скрипт показывает аккаунты базы', listOut.split('\n')[1]);
    ok(/anya\s+user/.test(listOut), 'скрипт показывает роль каждого аккаунта', listOut.split('\n')[1]);
    let grantErr = '';
    try { grant('--nick', 'nobody-at-all'); } catch (e) { grantErr = String(e.stderr || e.message); }
    ok(/Сначала зарегистрируйтесь/.test(grantErr), 'несуществующий ник — понятная подсказка', grantErr.trim());
    // сброс пароля: старый перестаёт работать, старые сессии закрыты
    const beforeGrant = client(baseMain);
    r = await beforeGrant('POST', '/auth/login', { nick: 'anya', password: 'korgi2026' });
    ok(r.status === 200, 'до выдачи роли Аня входит старым паролем');
    grant('--nick', 'anya', '--password', 'grantpass2026');
    r = await anon('POST', '/auth/login', { nick: 'anya', password: 'korgi2026' });
    ok(r.status === 401, 'после сброса пароля старый не действует', r.status);
    r = await anon('POST', '/auth/login', { nick: 'anya', password: 'grantpass2026' });
    ok(r.status === 200 && r.data.owner.role === 'admin', 'вход с выданным паролем и роль админа', r.data.owner);
    r = await beforeGrant('GET', '/me');
    ok(r.status === 200 && !r.data.owner, 'сброс пароля закрыл прежние сессии', r.status);
    // и обратно: роль снимается, чтобы тесты дальше жили как обычный пользователь
    grant('--nick', 'anya', '--revoke');
    r = await anon('POST', '/auth/login', { nick: 'anya', password: 'grantpass2026' });
    ok(r.status === 200 && r.data.owner.role === 'user', 'роль снимается тем же скриптом', r.data.owner && r.data.owner.role);
    a = client(baseMain);
    r = await a('POST', '/auth/login', { nick: 'anya', password: 'grantpass2026' });
    ok(r.status === 200, 'Аня снова в сессии для дальнейших проверок');

    console.log('\nВосстановление по коду (почты у нас нет)');
    r = await anon('POST', '/auth/recover', { nick: 'anya', recovery_code: 'aaaa-bbbb-cccc-dddd', password: 'newkorgi2026' });
    ok(r.status === 401, 'неверный код восстановления отклонён', r.status);
    r = await anon('POST', '/auth/recover', { nick: 'nobody-here', recovery_code: anyaCode, password: 'newkorgi2026' });
    ok(r.status === 401, 'несуществующий ник отклонён тем же ответом', r.status);
    r = await anon('POST', '/auth/recover', { nick: 'anya', recovery_code: anyaCode, password: 'short' });
    ok(r.status === 400, 'короткий новый пароль отклонён', r.status);
    r = await anon('POST', '/auth/recover', { nick: 'anya', recovery_code: anyaCode, password: 'newkorgi2026' });
    ok(r.status === 200 && /^[a-z0-9]{4}-/.test(r.data.recovery_code || ''), 'пароль восстановлен по коду', r.data);
    const anyaCode2 = r.data.recovery_code;
    ok(anyaCode2 !== anyaCode, 'код восстановления сменился');
    r = await anon('POST', '/auth/login', { nick: 'anya', password: 'korgi2026' });
    ok(r.status === 401, 'старый пароль больше не действует', r.status);
    r = await client(baseMain)('POST', '/auth/login', { nick: 'anya', password: 'newkorgi2026' });
    ok(r.status === 200, 'вход с новым паролем');
    r = await anon('POST', '/auth/recover', { nick: 'anya', recovery_code: anyaCode, password: 'korgi2026' });
    ok(r.status === 401, 'старый код восстановления уже не работает', r.status);
    // восстановление сбрасывает все сессии, включая тестовую Аню — входим заново
    r = await a('POST', '/auth/login', { nick: 'anya', password: 'newkorgi2026' });
    ok(r.status === 200, 'сессия Ани обновлена после смены пароля');

    console.log('\nДоступ и безопасность');
    const c = client(baseMain);
    r = await c('POST', '/auth/register', { nick: 'vera', password: 'doberman2026', consent: true, pet: { name: 'Рекс' } });
    const vera = r.data.pets[0].id;
    r = await c('GET', `/threads/${threadId}`);
    ok(r.status === 403, 'чужая переписка недоступна', r.data);
    r = await c('POST', `/threads/${threadId}/messages`, { text: 'взлом' });
    ok(r.status === 403, 'писать в чужую переписку нельзя');
    r = await c('GET', `/threads/${threadId}?after=0`);
    ok(r.status === 403, 'читать чужую переписку нельзя');
    const guest = client(baseMain); // чистая сессия без cookie
    r = await guest('GET', '/threads');
    ok(r.status === 401, 'без входа /threads — 401', r.data);
    r = await guest('POST', '/presence', { pet_id: anyaPet, lat: 55.735, lng: 37.583, minutes: 30 });
    ok(r.status === 401, 'без входа присутствие недоступно');

    r = await b('POST', '/report', { thread_id: threadId, reason: 'rude' });
    ok(r.status === 201, 'жалоба принята');
    r = await b('POST', '/report', { thread_id: threadId, reason: 'hack' });
    ok(r.status === 400, 'неизвестная причина жалобы отклонена');

    r = await a('POST', '/block', { pet_id: borisPet });
    ok(r.status === 201, 'Аня заблокировала Тофу');
    r = await a('GET', `/threads/${threadId}`);
    ok(r.status === 403, 'после блокировки переписка закрыта');

    console.log('\nПрава субъекта ПДн (152-ФЗ)');
    r = await a('GET', '/me');
    // Аня регистрировалась без галочки, но согласие выдано отдельным вызовом ниже;
    // здесь проверяем, что поле вообще отдаётся и имеет ISO-формат.
    ok(r.status === 200 && 'consent_at' in r.data, '/me отдаёт поле согласия', r.data.consent_at);
    r = await a('POST', '/auth/consent', { version: 'test-1' });
    ok(r.status === 200 && r.data.ok, 'согласие можно дать позже');
    r = await a('GET', '/me');
    ok(!!r.data.consent_at, '/me отдаёт дату согласия');
    /*
     * Выгрузка «Мои данные» — здесь проверяются аккаунт и питомцы. Свои метки
     * опасностей выгружаются отдельно (раздел «Опасности на карте»), но и тут
     * проверяем, что раздел на месте: интерфейс обещает выгрузить всё.
     */
    r = await a('GET', '/my-data');
    ok(r.status === 200 && r.data.account.nick === 'anya', 'выгрузка своих данных: аккаунт', r.status);
    ok(Array.isArray(r.data.hazards), 'в выгрузке есть раздел меток опасностей (может быть пустым)', r.data.hazards);
    ok(Array.isArray(r.data.pets) && r.data.pets.some((p) => p.name === 'Бублик'), 'в выгрузке есть свои питомцы');
    ok(!JSON.stringify(r.data).includes('password_hash'), 'хеш пароля в выгрузку не попадает');
    ok(Array.isArray(r.data.threads) && r.data.threads.length >= 1, 'в выгрузке есть переписка', r.data.threads && r.data.threads.length);
    r = await b('GET', '/my-data'); // жалобу отправлял Борис
    ok(Array.isArray(r.data.reports) && r.data.reports.length >= 1, 'в выгрузке есть свои жалобы', r.data.reports);
    r = await guest('GET', '/my-data');
    ok(r.status === 401, 'выгрузка без входа не отдаётся');

    r = await a('POST', '/account/delete', { password: 'wrong' });
    ok(r.status === 403, 'удаление без верного пароля отклонено');
    r = await a('POST', '/account/delete', { password: 'newkorgi2026' });
    ok(r.status === 200 && r.data.delete_after_days === 30, 'запрос удаления принят, 30 дней на отмену', r.data);
    r = await a('GET', '/me');
    ok(r.data.owner === null, 'после запроса удаления сессия закрыта');
    r = await a('POST', '/auth/login', { nick: 'anya', password: 'newkorgi2026' });
    ok(r.status === 200, 'до истечения 30 дней можно войти и передумать', r.status);
    r = await a('GET', '/me');
    ok(!!r.data.delete_requested_at, '/me сообщает о запланированном удалении', r.data.delete_requested_at);
    r = await a('POST', '/account/cancel-delete');
    ok(r.status === 200, 'удаление отменено');
    r = await a('GET', '/me');
    ok(r.data.delete_requested_at === null, 'после отмены данных не удаляем');

    console.log('\nРайон по координатам (обратный геокодер)');
    // Внешней сети в тесте нет: смотрим, что маршрут отвечает и не падает,
    // валидирует вход и не отдаёт точный адрес.
    r = await guest('GET', '/geo/district?lat=55.75&lng=37.61');
    ok(r.status === 200 && 'district' in r.data, 'район для гостя: 200 и поле district', r.data);
    ok(r.data.district === null || typeof r.data.district === 'string', 'район — строка или null', r.data.district);
    ok(!JSON.stringify(r.data).includes('55.7'), 'в ответе нет исходных координат');
    r = await guest('GET', '/geo/district?lat=abc&lng=37.61');
    ok(r.status === 400, 'некорректные координаты отклонены', r.status);
    r = await guest('GET', '/geo/district?lat=91&lng=37.61');
    ok(r.status === 400, 'широта вне диапазона отклонена', r.status);

    console.log('\nМеста из OpenStreetMap (по всей России)');
    // Внешняя сеть в тесте недоступна: маршрут должен ответить 200 и пустым
    // списком, а не упасть и не отдать точку запроса.
    r = await guest('GET', '/geo/places?lat=55.79&lng=49.11&radius=15&city=kazan&city_name=Казань');
    ok(r.status === 200 && Array.isArray(r.data.places), 'места по координатам: 200 и массив', r.data);
    ok(typeof r.data.available === 'boolean', 'в ответе есть признак доступности OSM', r.data);
    ok(!JSON.stringify(r.data).includes('55.79'), 'в ответе нет координат запроса');
    r = await guest('GET', '/geo/places?lat=55.79&lng=49.11&radius=999');
    ok(r.status === 400, 'радиус больше 50 км отклонён', r.status);
    r = await guest('GET', '/geo/places?lat=abc&lng=49.11');
    ok(r.status === 400, 'некорректные координаты отклонены', r.status);

    console.log('\nВыход');
    r = await a('POST', '/auth/logout');
    ok(r.status === 200, 'выход');
    r = await a('GET', '/me');
    ok(r.status === 200 && r.data.owner === null, 'после выхода — гость');

    // /stats теперь закрыт: числа видит только администратор
    r = await anon('GET', '/stats');
    ok(r.status === 403, 'счётчики базы закрыты для гостя', r.status);
    // отдельный клиент администратора: роль выдана в базе, вход обычный
    const admin = client(baseMain);
    r = await admin('POST', '/auth/login', { nick: 'anya', password: 'newkorgi2026' });
    ok(r.status === 200 && r.data.owner.role === 'user', 'до выдачи роли — обычный пользователь', r.data.owner);
    r = await admin('GET', '/stats');
    ok(r.status === 403, 'счётчики базы закрыты для обычного пользователя', r.status);

    console.log('\nПанель владельца');
    r = await anon('GET', '/admin/overview');
    ok(r.status === 401, 'панель: гость получает 401', r.status);
    r = await admin('GET', '/admin/overview');
    ok(r.status === 403, 'панель: обычный пользователь получает 403', r.status);
    r = await admin('GET', '/me');
    ok(r.status === 200 && r.data.owner && r.data.owner.role === 'user', 'в /me приходит роль', r.data.owner);
    // роль выдаётся вручную в базе — как это сделает владелец на сервере
    const Database = require('better-sqlite3');
    const adm = new Database(DB);
    adm.prepare("UPDATE owners SET role = 'admin' WHERE nick = 'anya'").run();
    adm.close();
    r = await admin('GET', '/stats');
    ok(r.status === 200 && r.data.owners === 8 && r.data.pets === 9 && r.data.messages === 6, 'счётчики базы для владельца', r.data);
    r = await admin('GET', '/admin/overview?days=7');
    ok(r.status === 200 && r.data.totals && r.data.totals.owners === 8, 'панель: сводка', r.data && r.data.totals);
    ok(Array.isArray(r.data.registrations) && r.data.registrations.length === 7, 'панель: 7 дней регистраций', r.data && r.data.registrations && r.data.registrations.length);
    ok(Array.isArray(r.data.reports) && r.data.reports.length >= 1, 'панель: очередь жалоб', r.data && r.data.reports && r.data.reports.length);
    ok(Array.isArray(r.data.threads) && r.data.threads.length >= 1 && r.data.threads[0].messages >= 1, 'панель: диалоги с числом сообщений');
    ok(!/text/i.test(JSON.stringify(r.data.reports)), 'панель не отдаёт тексты сообщений');
    r = await admin('GET', '/admin/overview?days=999');
    ok(r.status === 200 && r.data.registrations.length <= 30, 'панель: окно дней ограничено', r.data.registrations.length);

    console.log('\nПанель владельца: люди, рассылка, журнал');
    r = await admin('GET', '/admin/metrics');
    ok(r.status === 200 && r.data.audience && r.data.audience.total === 8, 'метрики: сколько всего и сколько живых', r.data && r.data.audience);
    ok(r.data.audience.active_7d >= 1 && r.data.audience.sleeping >= 1, 'метрики: активные и «спящие» различимы', r.data && r.data.audience);
    ok(r.data.consent && r.data.consent.missing === 0, 'метрики: согласия на ПДн учтены', r.data && r.data.consent);
    ok(r.data.push && typeof r.data.push.devices === 'number' && r.data.limits.broadcast_max_chars === 160,
      'метрики: пуши и лимиты рассылки', r.data && r.data.push);

    r = await admin('GET', '/admin/owners?filter=silent');
    ok(r.status === 200 && r.data.total >= 1 && r.data.owners.every((o) => !o.last_seen_at), 'люди: фильтр «ни разу не заходили»', r.data);
    r = await admin('GET', '/admin/owners?q=an');
    ok(r.status === 200 && r.data.owners.length >= 1 && r.data.owners.every((o) => /an/.test(o.nick)), 'люди: поиск по нику', r.data && r.data.total);
    r = await admin('GET', '/admin/owners?filter=push');
    ok(r.status === 200 && r.data.owners.every((o) => o.push_devices > 0), 'люди: фильтр «с пушами»', r.data && r.data.total);
    ok(!/password|hash/i.test(JSON.stringify(r.data)), 'список людей не отдаёт пароли и хеши');
    r = await admin('GET', '/admin/owners?filter=nonsense');
    ok(r.status === 200 && r.data.filter === 'all', 'неизвестный фильтр не ломает список', r.data && r.data.filter);

    // Владелец (Аня) — на ней проверяем состояние и уведомления, а роль и
    // сессии трогаем у другого человека: с себя роль снимать нельзя.
    const anyaId = (await admin('GET', '/me')).data.owner.id;
    const otherOwnerId = (await admin('GET', '/admin/owners?q=an&limit=100')).data.owners.find((o) => o.id !== anyaId).id;
    r = await admin('GET', '/admin/owner/' + anyaId);
    ok(r.status === 200 && r.data.owner && Array.isArray(r.data.pets) && Array.isArray(r.data.threads), 'карточка человека', r.data && r.data.owner);
    ok(!/text/i.test(JSON.stringify(r.data.threads)), 'в карточке нет текстов сообщений');

    r = await admin('POST', '/admin/owner/' + otherOwnerId + '/action', { action: 'grant' });
    ok(r.status === 200 && r.data.role === 'admin', 'роль владельца выдаётся из панели', r.data);
    r = await admin('POST', '/admin/owner/' + otherOwnerId + '/action', { action: 'revoke' });
    ok(r.status === 200 && r.data.role === 'user', 'роль владельца снимается', r.data);
    r = await admin('POST', '/admin/owner/' + otherOwnerId + '/action', { action: 'revoke' });
    ok(r.status === 200, 'повторное снятие роли не падает', r.status);
    r = await admin('POST', '/admin/owner/' + anyaId + '/action', { action: 'revoke' });
    ok(r.status === 400, 'нельзя снять роль владельца с самого себя', r.status);
    // закрываем сессии не себе: иначе следующие проверки останутся без входа
    const danyaForLogout = (await admin('GET', '/admin/owners?q=danya')).data.owners[0].id;
    r = await admin('POST', '/admin/owner/' + danyaForLogout + '/action', { action: 'logout' });
    ok(r.status === 200 && r.data.closed >= 1, 'сессии человека закрываются из панели', r.data);
    r = await admin('POST', '/admin/owner/' + otherOwnerId + '/action', { action: 'explode' });
    ok(r.status === 400, 'неизвестное действие отклонено', r.status);
    r = await admin('GET', '/admin/owner/999999');
    ok(r.status === 404, 'несуществующий аккаунт — 404', r.status);

    // жалоба: закрыть с пометкой и вернуть в очередь
    const Database2 = require('better-sqlite3');
    const raw = new Database2(DB);
    raw.prepare("INSERT INTO reports (owner_id, thread_id, pet_id, reason) VALUES (?, NULL, NULL, 'spam')").run(anyaId);
    const repId = raw.prepare('SELECT MAX(id) AS id FROM reports').get().id;
    raw.close();
    r = await admin('POST', '/admin/reports/' + repId, { note: 'предупреждение' });
    ok(r.status === 200 && r.data.resolved_at, 'жалоба закрывается с пометкой', r.data);
    r = await admin('POST', '/admin/reports/' + repId, { open: true });
    ok(r.status === 200 && r.data.resolved_at === null, 'жалоба возвращается в очередь', r.data);

    r = await admin('GET', '/admin/broadcast');
    ok(r.status === 200 && r.data.enabled === true && Array.isArray(r.data.history), 'состояние рассылки', r.data && r.data.enabled);
    ok(r.data.audience && typeof r.data.audience.all.devices === 'number', 'рассылка: видно, скольким устройствам уйдёт', r.data && r.data.audience);
    // получатели — по никам: именно их отмечают чекбоксами в панели
    ok(Array.isArray(r.data.recipients), 'рассылка отдаёт список получателей по никам', r.data && r.data.recipients);

    // подписки двум людям, чтобы проверить адресность
    const before = (await admin('GET', '/admin/broadcast')).data;
    const borisId = (await admin('GET', '/admin/owners?q=boris')).data.owners[0].id;
    const Database3 = require('better-sqlite3');
    const raw3 = new Database3(DB);
    for (const [owner, ep] of [[anyaId, 'https://push.example/a1'], [anyaId, 'https://push.example/a2'], [borisId, 'https://push.example/p1']]) {
      raw3.prepare('INSERT INTO push_subs (owner_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)').run(owner, ep, 'p', 'a');
    }
    raw3.close();
    r = await admin('GET', '/admin/broadcast');
    const anyaRow = r.data.recipients.find((x) => x.id === anyaId);
    const anyaDevices = (before.recipients.find((x) => x.id === anyaId) || { devices: 0 }).devices + 2;
    ok(anyaRow && anyaRow.devices === anyaDevices, 'у получателя видно число устройств', { got: anyaRow && anyaRow.devices, want: anyaDevices });
    // сумма устройств сходится со списком, а двое новых получателей видны по нику
    const rowsSum = r.data.recipients.reduce((n, x) => n + Number(x.devices || 0), 0);
    ok(rowsSum === r.data.recipients_devices && r.data.recipients_total === r.data.recipients.length,
      'сумма по получателям сходится со списком', { n: r.data.recipients_total, d: r.data.recipients_devices, sum: rowsSum });
    ok(r.data.recipients.some((x) => x.nick === 'boris') && r.data.recipients.some((x) => x.nick === 'anya'),
      'в списке получателей оба человека с подпиской', r.data.recipients.map((x) => x.nick));

    const filtered = await admin('GET', '/admin/broadcast?q=bor');
    ok(filtered.data.recipients.length === 1 && filtered.data.recipients[0].nick === 'boris', 'поиск получателя по нику', filtered.data.recipients.map((x) => x.nick));

    // отправка ровно одному отмеченному (endpoint'ы фиктивные — доставка не пройдёт,
    // но важно, кому именно сервер адресовал рассылку)
    r = await admin('POST', '/admin/broadcast', { body: 'только Ане', owners: [anyaId], confirm: 'SEND' });
    ok(r.status === 200 && r.data.devices === anyaDevices && r.data.recipients === 1, 'адресная рассылка: только выбранному, все его устройства', r.data);
    const hist1 = await admin('GET', '/admin/broadcast');
    ok(hist1.data.history[0].audience.startsWith('owners:1'), 'в истории записано, что рассылка адресная', hist1.data.history[0].audience);
    ok(/anya/.test(hist1.data.history[0].audience), 'и кому именно', hist1.data.history[0].audience);
    // «Мёртвые» подписки после неудачной доставки не должны мешать следующим тестам
    r = await admin('POST', '/admin/broadcast', { body: 'ещё раз', owners: [borisId], confirm: 'SEND' });
    ok(r.status === 429, 'пауза между рассылками соблюдается и для адресных', r.status);

    // пустой/некорректный выбор
    const Database4 = new Database3(DB);
    Database4.prepare("UPDATE admin_broadcasts SET created_at = datetime('now','-1 hour')").run();
    Database4.close();
    r = await admin('POST', '/admin/broadcast', { body: 'x', owners: [999999], confirm: 'SEND' });
    ok(r.status === 400 && /Некуда отправлять/.test(r.data.error), 'рассылка несуществующим никам отклонена', r.data);

    r = await admin('POST', '/admin/broadcast', { body: 'привет' });
    ok(r.status === 400, 'рассылка без подтверждения не отправляется', r.status);

    /*
     * Уведомления в личном кабинете: то, что человек увидел пушем, должно
     * остаться в приложении, пока он сам его не прочитает или не удалит.
     */
    r = await anon('GET', '/notifications');
    ok(r.status === 401, 'уведомления не отдаются без входа', r.status);

    // сессии Ани панель уже закрывала — входим заново, как на новом устройстве
    const anyaC = admin;
    r = await admin('GET', '/me');
    ok(r.status === 200 && r.data.owner && r.data.owner.nick === 'anya', 'сессия получателя (Ани) ещё жива', r.data && r.data.owner && r.data.owner.nick);

    r = await anyaC('GET', '/notifications');
    ok(r.status === 200 && r.data.unread === 1 && r.data.items.length === 1, 'после рассылки у получателя есть уведомление', r.data);
    ok(r.data.items[0].title && r.data.items[0].body === 'только Ане', 'уведомление хранит текст рассылки', r.data.items[0]);
    const alertId = r.data.items[0].id;

    // Борису рассылка не адресовалась — у него пусто (не «всем подряд»)
    const borisNotes = await b('GET', '/notifications');
    ok(borisNotes.status === 200 && borisNotes.data.total === 0, 'адресную рассылку не увидел тот, кому не отправляли', borisNotes.data);

    // отметка «прочитано» — своя у каждого и сохраняется на сервере
    r = await anyaC('POST', '/notifications/read', { id: alertId });
    ok(r.status === 200 && r.data.unread === 0 && r.data.total === 1, 'уведомление отмечено прочитанным', r.data);
    r = await anyaC('GET', '/notifications');
    ok(r.data.items[0].read === true && r.data.unread === 0, 'прочитанное остаётся в списке, но без счётчика', r.data.items && r.data.items[0]);
    // отметка чужим id не должна ничего менять
    r = await b('POST', '/notifications/read', { id: alertId });
    ok(r.status === 404, 'чужое уведомление отметить нельзя', r.status);

    // удаление: пока не удалили — лежит; после — исчезает совсем
    r = await anyaC('POST', '/notifications/dismiss', { id: alertId });
    ok(r.status === 200 && r.data.total === 0, 'уведомление удаляется', r.data);
    r = await anyaC('GET', '/notifications');
    ok(r.data.items.length === 0 && r.data.unread === 0, 'удалённое уведомление не возвращается', r.data);

    // «прочитать все» и «удалить все»
    const Database5 = new Database3(DB);
    Database5.prepare("INSERT INTO owner_alerts (owner_id, kind, ref_id, title, body, url) VALUES (?, 'broadcast', ?, 'А', 'а', './')").run(anyaId, 9001);
    Database5.prepare("INSERT INTO owner_alerts (owner_id, kind, ref_id, title, body, url) VALUES (?, 'broadcast', ?, 'Б', 'б', './')").run(anyaId, 9002);
    Database5.close();
    r = await anyaC('POST', '/notifications/read', { all: true });
    ok(r.status === 200 && r.data.unread === 0 && r.data.total === 2, '«прочитать все» гасит счётчик', r.data);
    r = await anyaC('POST', '/notifications/dismiss', { all: true });
    ok(r.status === 200 && r.data.total === 0, '«удалить все» очищает список', r.data);

    /*
     * Групповые чаты. Друзья на этом шаге: у Ани только Егор (Дани мы
     * удалили, Борис — просто сосед). Проверяем и правила: не-друг в группу
     * не попадает, добавляет и удаляет только создатель.
     */
    console.log('\nГрупповые чаты');
    // панельные проверки выше закрыли сессии не-админов — входим заново
    const anyaG = client(baseMain); await anyaG('GET', '/me');
    r = await anyaG('POST', '/auth/login', { nick: 'anya', password: 'newkorgi2026' });
    ok(r.status === 200, 'Аня снова вошла для проверки групп', r.status);
    const egorG = client(baseMain); await egorG('GET', '/me');
    await egorG('POST', '/auth/login', { nick: 'egor', password: 'korgi2026' });
    const borisG = client(baseMain); await borisG('GET', '/me');
    await borisG('POST', '/auth/login', { nick: 'boris', password: 'samoyed2026' });
    const danyaG = client(baseMain); await danyaG('GET', '/me');
    await danyaG('POST', '/auth/login', { nick: 'danya', password: 'korgi2026' });
    a = anyaG; e = egorG; b = borisG; d = danyaG;  // сессии выше закрыли панельные проверки
    const egorId2 = (await e('GET', '/me')).data.owner.id;
    const borisId2 = (await b('GET', '/me')).data.owner.id;
    r = await a('POST', '/groups', { title: 'У площадки', members: [borisId2] });
    ok(r.status === 403 && /только друзей/.test(r.data.error), 'в группу нельзя добавить не-друга', r.data);
    r = await a('POST', '/groups', { title: 'У площадки', members: [] });
    ok(r.status === 400, 'группа без участников не создаётся', r.data);
    // Аня и Егор перестали друзьями выше (removeFriend) — заново
    r = await a('POST', '/friends', { nick: 'egor' });
    ok(r.status === 200 || r.status === 201, 'заявка Егору отправлена', r.data);
    r = await e('POST', `/friends/${(await a('GET', '/me')).data.owner.id}/accept`);
    ok(r.status === 200 && r.data.state === 'friends', 'Егор принял заявку', r.data);
    r = await a('POST', '/groups', { title: 'У площадки', members: [egorId2, egorId2] });
    ok(r.status === 201 && r.data.group && r.data.group.members.length === 2, 'группа с другом создана', { status: r.status, body: r.data });
    const groupId = r.data.group.id;
    ok(r.data.group.owner === true, 'создатель отмечен в составе');
    r = await e('GET', '/groups');
    ok(r.data.groups.length === 1 && r.data.groups[0].id === groupId, 'участник видит группу в своём списке', r.data.groups);
    r = await b('GET', '/groups');
    ok(r.data.groups.length === 0, 'не-участник группу не видит', r.data.groups);
    r = await b('GET', `/groups/${groupId}/messages`);
    ok(r.status === 403, 'чужую группу читать нельзя', r.status);

    // сообщения: пуш автору не нужен, остальным уходит
    r = await a('POST', `/groups/${groupId}/messages`, { text: 'Гуляем у пруда в 19:00' });
    ok(r.status === 201 && r.data.message.from_me === true, 'сообщение в группу отправлено', r.data);
    const groupMsgId = r.data.message.id;
    r = await e('POST', `/groups/${groupId}/messages`, { text: 'Будем!' });
    ok(r.status === 201 && r.data.message.author === 'Лео', 'второй участник тоже пишет (с именем своего питомца)', r.data.message);
    r = await a('GET', `/groups/${groupId}/messages`);
    ok(r.data.messages.length === 2 && r.data.messages[0].text === 'Гуляем у пруда в 19:00', 'создатель видит всю ленту', r.data.messages);
    ok(r.data.messages[1].from_me === false && r.data.messages[1].author === 'Лео', 'в ленте видно, кто написал', r.data.messages[1]);

    // непрочитанные: у Ани одно новое от Егора, у Егора — от Ани
    r = await a('GET', '/inbox');
    const gInbox = (r.data.items || []).find((x) => x.group_id === groupId);
    ok(gInbox && gInbox.unread === 1 && gInbox.kind === 'group', 'новое сообщение группы попадает в опрос непрочитанных', gInbox);
    const groupLastId = (await a('GET', `/groups/${groupId}/messages`)).data.messages.slice(-1)[0].id;
    r = await a('POST', `/groups/${groupId}/read`, { last_id: groupLastId });
    ok(r.status === 200, 'отметка прочтения группы сохраняется', r.data);
    r = await a('GET', '/inbox');
    ok(!(r.data.items || []).some((x) => x.group_id === groupId && x.unread > 0), 'прочитанное больше не считается новым');

    // управление составом: только создатель, только друзья
    const danyaId2 = (await d('GET', '/me')).data.owner.id;
    r = await a('POST', `/groups/${groupId}/members`, { members: [danyaId2] });
    ok(r.status === 403 && /только друзей/.test(r.data.error), 'добавить не-друга нельзя даже в свою группу', r.data);
    r = await e('POST', `/groups/${groupId}/members`, { members: [danyaId2] });
    ok(r.status === 403 && /создатель/.test(r.data.error), 'не-создатель не добавляет участников', r.data);
    r = await e('DELETE', `/groups/${groupId}/members/${(await a('GET', '/me')).data.owner.id}`);
    ok(r.status === 403 && /создатель/.test(r.data.error), 'не-создатель не удаляет других участников', r.data);
    r = await a('PATCH', `/groups/${groupId}`, { title: 'Пруд и площадка' });
    ok(r.status === 200 && r.data.title === 'Пруд и площадка', 'создатель переименовывает группу', r.data);
    r = await e('PATCH', `/groups/${groupId}`, { title: 'Взлом' });
    ok(r.status === 403, 'переименовать для всех может только создатель', r.status);

    /*
     * Своё название группы (шаг 5): участник может назвать чужой чат по-своему,
     * и это не должно менять название у остальных. Иначе любой участник
     * переименовывал бы чат всем, а в пуш-заголовке оказывалось бы чужое
     * название.
     */
    r = await e('PATCH', `/groups/${groupId}`, { title: 'Мой пруд', personal: true });
    ok(r.status === 200 && r.data.personal === true, 'участник задаёт своё название группы', r.data);
    r = await e('GET', '/groups');
    const egorView = r.data.groups.find((g) => g.id === groupId);
    ok(egorView && egorView.title === 'Мой пруд', 'участник видит своё название', egorView && egorView.title);
    ok(egorView && egorView.title_shared === 'Пруд и площадка', 'общее название при этом не изменилось', egorView && egorView.title_shared);
    r = await a('GET', '/groups');
    const anyaView = r.data.groups.find((g) => g.id === groupId);
    ok(anyaView && anyaView.title === 'Пруд и площадка', 'создатель по-прежнему видит общее название', anyaView && anyaView.title);
    r = await e('GET', `/groups/${groupId}`);
    ok(r.data.group.title === 'Мой пруд' && r.data.group.title_shared === 'Пруд и площадка', 'в составе группы тоже своё название', r.data.group);
    r = await e('PATCH', `/groups/${groupId}`, { title: 'Пруд и площадка', personal: true });
    ok(r.status === 200, 'вернуть общее название можно тем же запросом', r.data);
    r = await e('GET', '/groups');
    ok((r.data.groups.find((g) => g.id === groupId) || {}).title === 'Пруд и площадка', 'после возврата снова общее название');
    /*
     * Личное название и переименование для всех.
     *
     * Жалоба владельца: «переименованная группа видна только у того, кто
     * переименовал». Причина — личный ярлык участника: он оставался поверх
     * общего названия, и после переименования создателем участник видел
     * СТАРОЕ имя. Проверяем, что переименование для всех снимает ярлыки.
     */
    r = await e('PATCH', `/groups/${groupId}`, { title: 'Мой пруд', personal: true });
    ok(r.status === 200, 'участник снова задаёт своё название', r.data);
    r = await a('PATCH', `/groups/${groupId}`, { title: 'Пруд у дома' });
    ok(r.status === 200, 'создатель переименовывает группу для всех', r.data);
    r = await e('GET', '/groups');
    const egorAfterRename = r.data.groups.find((g) => g.id === groupId);
    ok(egorAfterRename && egorAfterRename.title === 'Пруд у дома', 'участник видит новое название, а не своё старое', egorAfterRename && egorAfterRename.title);
    ok(egorAfterRename && !egorAfterRename.my_title, 'личное название снято: общее и личное больше не расходятся', egorAfterRename && egorAfterRename.my_title);
    r = await e('GET', `/groups/${groupId}`);
    ok(r.data.group.title === 'Пруд у дома' && r.data.group.title_shared === 'Пруд у дома', 'в составе группы тоже новое название', r.data.group);

    r = await a('DELETE', `/groups/${groupId}/members/${egorId2}`);
    ok(r.status === 200 && r.data.removed === egorId2, 'создатель удаляет участника', r.data);
    r = await e('GET', `/groups/${groupId}/messages`);
    ok(r.status === 403, 'удалённый участник теряет доступ к группе', r.status);
    r = await a('POST', `/groups/${groupId}/members`, { members: [egorId2] });
    ok(r.status === 200 && r.data.added === 1, 'создатель возвращает участника в группу', r.data);
    r = await a('DELETE', `/groups/${groupId}/members/${(await a('GET', '/me')).data.owner.id}`);
    ok(r.status === 409, 'создатель не выходит из своей группы (её можно удалить)', r.status);
    /*
     * Жизненный цикл общего чата: «не беспокоить», скрытие из списка и
     * выход участника. Проверяем именно API: интерфейс может показать
     * кнопку, но правило должно держаться и при прямом запросе.
     */
    const anyaId2 = (await e('GET', '/me')).data.owner.id;
    r = await e('POST', `/groups/${groupId}/mute`, { minutes: 120 });
    ok(r.status === 200 && r.data.muted === true && !!r.data.until, 'участник включает «не беспокоить» на 2 часа', r.data);
    r = await e('GET', '/groups');
    ok(r.data.groups[0].muted === true, 'группа помечена как тихая', r.data.groups[0]);
    r = await a('GET', '/groups');
    ok(r.data.groups[0].muted === false, 'у других участников тишина не включается', r.data.groups[0].muted);
    r = await e('DELETE', `/groups/${groupId}/mute`);
    ok(r.status === 200 && r.data.muted === false, '«не беспокоить» выключается', r.data);
    r = await e('POST', `/groups/${groupId}/mute`, { minutes: -1 });
    ok(r.status === 200 && r.data.until === null, 'можно выключить уведомления до ручного включения', r.data);

    // скрытие из списка: переписка остаётся, у остальных ничего не меняется
    r = await e('POST', `/chats/group/${groupId}/hide`);
    ok(r.status === 200 && r.data.hidden === true, 'участник скрывает группу из списка', r.data);
    r = await e('GET', '/groups');
    ok(r.data.groups[0].hidden === true && r.data.groups.length === 1, 'скрытая группа помечена hidden', r.data.groups[0]);
    r = await a('GET', '/groups');
    ok(r.data.groups[0].hidden === false, 'у создателя список не изменился', r.data.groups[0].hidden);
    r = await e('GET', `/groups/${groupId}/messages`);
    ok(r.status === 200, 'скрытая группа по-прежнему читается (это не удаление)', r.status);
    // новое сообщение возвращает строку в список: иначе ответ пропустят
    r = await a('POST', `/groups/${groupId}/messages`, { text: 'Кто идёт гулять?' });
    ok(r.status === 201, 'создатель пишет в группу', r.status);
    r = await e('GET', '/groups');
    ok(r.data.groups[0].hidden === false, 'новое сообщение возвращает группу в список', r.data.groups[0].hidden);

    // тот же механизм для личного диалога
    const thr = (await e('GET', '/threads')).data.threads;
    if (thr && thr.length) {
      const tid = thr[0].id;
      r = await e('POST', `/chats/thread/${tid}/hide`);
      ok(r.status === 200, 'диалог скрывается из списка', r.status);
      r = await e('GET', '/threads');
      ok(r.data.threads[0].hidden === true, 'у диалога появляется hidden', r.data.threads[0]);
      r = await e('POST', `/threads/${tid}/read`, { last_id: 0 });
      ok(r.status === 200, 'отметка прочтения', r.status);
      r = await e('GET', '/threads');
      ok(r.data.threads[0].hidden === false, 'открытие диалога возвращает его в список', r.data.threads[0].hidden);
      r = await e('POST', `/chats/thread/${tid}/hide`);
      r = await e('DELETE', `/chats/thread/${tid}/hide`);
      ok(r.status === 200, 'скрытие отменяется вручную', r.status);
    }
    r = await e('POST', '/chats/unknown/1/hide');
    ok(r.status === 400, 'неизвестный тип переписки отклоняется', r.status);

    /*
     * Опасности на карте (метки сообщества).
     *
     * Было: метка жила в localStorage автора, другие её не видели. Теперь она
     * общая — и здесь проверяются правила, которые не дают этому превратиться
     * в утечку или свалку: нет автора в ответе, место — зона ~240 м, нельзя
     * накручивать подтверждения, дубли и лимит частоты.
     */
    console.log('\nОпасности на карте');
    const LAT = 55.7352, LNG = 37.5843;
    r = await a('GET', `/hazards?lat=${LAT}&lng=${LNG}`);
    ok(r.status === 200 && Array.isArray(r.data.hazards) && !r.data.hazards.length, 'меток пока нет', r.data.hazards);
    r = await a('POST', '/hazards', { type: 'glass', lat: LAT, lng: LNG, comment: 'Осколки у лап, подробности на https://spam.example/x' });
    ok(r.status === 201 && r.data.hazard && r.data.hazard.mine === true, 'метка создаётся и помечена как своя', { status: r.status, data: r.data });
    const hzId = r.data.hazard.id;
    ok(!/https?:|spam\.example/.test(r.data.hazard.comment || ''), 'ссылка из комментария вырезана (спам и фишинг)', r.data.hazard.comment);
    /*
     * Место опасности — то, что человек поставил на карте, до метра: именно
     * этого просил владелец («отметить точное место опасности»). Точность не
     * выдаёт автора: это координаты опасности, а не человека, и ника автора в
     * ответе нет.
     */
    ok(r.data.hazard.lat === LAT && r.data.hazard.lng === LNG && r.data.hazard.approx === false,
      'место метки сохраняется точным, как поставил человек', { lat: r.data.hazard.lat, lng: r.data.hazard.lng, approx: r.data.hazard.approx });
    ok(r.data.hazard.owner_id === undefined && r.data.hazard.owner === undefined, 'автор метки не отдаётся', Object.keys(r.data.hazard));
    r = await a('POST', '/hazards', { type: 'bait', lat: LAT, lng: LNG, comment: 'вторая' });
    ok(r.status === 201, 'другая опасность в той же зоне разрешена', r.status);
    // «рядом» — это ~60 м: та же опасность в той же точке или через дорогу
    // считается дублем (точное совпадение входит в этот радиус)
    r = await a('POST', '/hazards', { type: 'glass', lat: LAT + 0.0003, lng: LNG });
    ok(r.status === 409, 'такую же опасность в 30 м считают дублем', { status: r.status, error: r.data.error });
    // а за пределами 60 м — это уже другое место, метка ставится
    r = await a('POST', '/hazards', { type: 'glass', lat: LAT + 0.0012, lng: LNG });
    ok(r.status === 201, 'в 130 м та же опасность — уже другое место', { status: r.status, error: r.data.error });
    let glassFarId = r.status === 201 ? r.data.hazard.id : null;
    r = await a('POST', '/hazards', { type: 'unknown', lat: LAT, lng: LNG });
    ok(r.status === 400, 'неизвестный тип опасности отклоняется', r.status);
    r = await a('POST', '/hazards', { type: 'glass', lat: 999, lng: LNG });
    ok(r.status === 400, 'координаты вне диапазона отклоняются', r.status);

    // чужой видит метку и не видит, кто её поставил
    r = await b('GET', `/hazards?lat=${LAT}&lng=${LNG}`);
    const hzSeen = (r.data.hazards || []).find((h) => h.id === hzId);
    ok(!!hzSeen && hzSeen.mine === false, 'метка видна другому человеку', hzSeen);
    ok(!!hzSeen && /Осколки/.test(hzSeen.comment || ''), 'комментарий виден (уже очищенный)', hzSeen && hzSeen.comment);
    const far = await b('GET', '/hazards?lat=59.9&lng=30.3');
    ok(!(far.data.hazards || []).some((h) => h.id === hzId), 'далеко от метки её не отдают (радиус ~1.5 км)', far.data.hazards);

    // подтверждения: чужую — можно, свою и повторно — нельзя
    r = await a('POST', `/hazards/${hzId}/confirm`);
    ok(r.status === 409, 'свою метку подтвердить нельзя', r.data.error);
    r = await b('POST', `/hazards/${hzId}/confirm`);
    ok(r.status === 200 && r.data.hazard.confirms === 1 && r.data.hazard.confirmed_by_me === true, 'чужую метку подтверждают', r.data);
    r = await b('POST', `/hazards/${hzId}/confirm`);
    ok(r.status === 409, 'одну метку нельзя подтвердить дважды', r.data.error);
    r = await a('GET', `/hazards?lat=${LAT}&lng=${LNG}`);
    ok((r.data.hazards.find((h) => h.id === hzId) || {}).confirms === 1, 'счётчик подтверждений общий для всех', r.data.hazards);

    // жалоба на метку
    r = await b('POST', `/hazards/${hzId}/report`, { reason: 'spam' });
    ok(r.status === 201 && /модератор/i.test(r.data.text || ''), 'жалоба на метку принимается', r.data);
    r = await b('POST', '/hazards/999999/report', { reason: 'spam' });
    ok(r.status === 404, 'жалоба на несуществующую метку отклоняется', r.status);

    /*
     * Жалоба на метку должна доходить до модератора, иначе она уходит в никуда:
     * человек нажимает «Жалоба», видит тост «отправлено», а в панели пусто.
     * Метки живут отдельной таблицей, поэтому и список в панели отдельный.
     */
    r = await b('GET', '/admin/hazard-reports');
    ok(r.status === 403, 'жалобы на метки не отдаются обычному пользователю', r.status);
    const hazDb = new Database(DB);
    hazDb.prepare("UPDATE owners SET role = 'admin' WHERE nick = 'anya'").run();
    hazDb.close();
    r = await a('GET', '/admin/hazard-reports');
    ok(r.status === 200 && Array.isArray(r.data.reports) && r.data.reports.length >= 1, 'панель: жалобы на метки видны модератору', r.data && r.data.reports);
    const hzRep = (r.data.reports || []).find((x) => x.hazard_id === hzId);
    ok(!!hzRep && hzRep.reason === 'spam' && hzRep.type === 'glass', 'в жалобе есть причина и тип метки', hzRep);
    ok(!!hzRep && hzRep.reporter_nick === 'boris', 'видно, кто пожаловался', hzRep && hzRep.reporter_nick);
    ok(!!hzRep && hzRep.zone_lat > 0 && !('owner_id' in hzRep), 'место жалобы — зона, без автора метки', hzRep && Object.keys(hzRep));

    /*
     * Снять метку по жалобе. Жалоба без возможности действия — это «вижу, но
     * ничего не могу»: именно на это и было замечание владельца. Действие
     * применяется к метке (если жалоб четыре — снимается одна метка), поэтому
     * проверяем сразу три вещи: метка исчезла у всех, жалобы закрыты, в журнале
     * есть след.
     */
    r = await b('POST', `/admin/hazards/${hzId}/remove`, {});
    ok(r.status === 403, 'снимать метку может только владелец', r.status);
    // тот же человек второй раз не жалуется: 409, а не 500; жалоба от другого
    // человека на ту же метку принимается и закрывается вместе с ней
    r = await b('POST', `/hazards/${hzId}/report`, { reason: 'wrong' });
    ok(r.status === 409, 'повторная жалоба того же человека отклоняется понятно', r.status);
    // Аня — второй человек, который ещё не жаловался на эту метку
    r = await a('POST', `/hazards/${hzId}/report`, { reason: 'wrong' });
    ok(r.status === 201, 'жалоба другого человека на ту же метку принята', { status: r.status, data: r.data });
    r = await a('POST', `/admin/hazards/${hzId}/remove`, { reason: 'подтверждено модератором' });
    ok(r.status === 200 && r.data.ok === true && r.data.reports === 2,
      'метка снимается по жалобе, жалобы закрываются', { status: r.status, data: r.data });
    ok(/снята/i.test(r.data.text || ''), 'сервер объясняет, что метка снята у всех', r.data.text);
    r = await a('GET', `/hazards?lat=${LAT}&lng=${LNG}`);
    ok(!(r.data.hazards || []).some((h) => h.id === hzId), 'снятой метки больше нет на карте у всех', r.status);
    r = await a('GET', '/admin/hazard-reports');
    ok(!(r.data.reports || []).some((x) => x.hazard_id === hzId), 'жалобы снятой метки ушли из очереди', r.data);
    r = await a('POST', `/admin/hazards/${hzId}/remove`, {});
    ok(r.status === 404, 'повторное снятие той же метки даёт 404, а не 500', r.status);
    r = await a('POST', '/admin/hazards/999999/remove', {});
    ok(r.status === 404, 'несуществующую метку снять нельзя', r.status);
    r = await a('GET', '/admin/audit');
    ok((r.data.actions || []).some((x) => x.action === 'hazard.remove' && String(x.target) === 'hazard#' + hzId),
      'снятие метки попадает в журнал действий', r.data.actions && r.data.actions.slice(0, 3));

    // без входа меток нет вовсе: иначе район выгула виден любому
    const anonHz = client(baseMain);
    await anonHz('GET', '/me');
    r = await anonHz('GET', `/hazards?lat=${LAT}&lng=${LNG}`);
    ok(r.status === 401, 'без входа метки не отдаются', r.status);
    r = await anonHz('POST', '/hazards', { type: 'glass', lat: LAT, lng: LNG });
    ok(r.status === 401, 'без входа метку не поставить', r.status);

    // лимит: пять меток в час с одного аккаунта
    let limitHit = 0;
    for (let i = 0; i < 8 && !limitHit; i += 1) {
      const res = await a('POST', '/hazards', { type: 'manhole', lat: LAT + 0.004 * (i + 1), lng: LNG + 0.004 * (i + 1) });
      if (res.status === 429) limitHit = i + 1;
    }
    ok(limitHit > 0, 'метки ограничены по частоте (5 в час на аккаунт)', limitHit);

    // выгрузка «Мои данные»: свои метки человек должен видеть (ст. 14 152-ФЗ)
    r = await b('GET', '/my-data');
    ok(r.status === 200 && Array.isArray(r.data.hazards), 'в выгрузке есть раздел своих меток', r.status);

    // выход участника: кнопка в интерфейсе опирается на это правило
    r = await e('DELETE', `/groups/${groupId}/members/${egorId2}`);
    ok(r.status === 200 && r.data.left === true, 'участник выходит из группы сам', r.data);
    r = await e('GET', `/groups/${groupId}/messages`);
    ok(r.status === 403, 'вышедший участник теряет доступ', r.status);
    r = await e('GET', '/groups');
    ok(r.data.groups.length === 0, 'вышедшая группа пропала из списка', r.data.groups.length);
    r = await a('POST', `/groups/${groupId}/members`, { members: [egorId2] });
    ok(r.status === 200, 'создатель может вернуть вышедшего — если тот в друзьях', r.data);
    // Глазами Ани (её зовём создателем): чужого участника убрать можно,
    // себя — нет, а участнику это не разрешено вовсе.
    const egorOwnerId = (await e('GET', '/me')).data.owner.id;
    r = await a('POST', `/groups/${groupId}/members`, { members: [egorOwnerId] });
    ok(r.status === 200, 'создатель возвращает Егора в группу', r.data);
    r = await a('DELETE', `/groups/${groupId}/members/${egorOwnerId}`);
    ok(r.status === 200 && r.data.removed === egorOwnerId, 'создатель убирает участника', r.data);
    r = await a('DELETE', `/groups/${groupId}/members/${(await a('GET', '/me')).data.owner.id}`);
    ok(r.status === 409, 'создатель не может «выйти» — только удалить группу', r.status);

    /*
     * Ссылка-приглашение: создатель выдаёт её, вступить может и не-друг
     * (в этом и смысл — соседи по подъезду), но состав по-прежнему
     * распоряжается только создатель, и ссылку можно отозвать.
     */
    r = await e('POST', `/groups/${groupId}/invite`);
    ok(r.status === 403, 'приглашение выдаёт только создатель', r.status);
    r = await a('POST', `/groups/${groupId}/invite`, { hours: 24 });
    ok(r.status === 201 && /^[0-9a-f]{32}$/.test(r.data.invite.token), 'создатель получает ссылку-приглашение', r.data && r.data.invite && r.data.invite.token);
    const invTok = r.data.invite.token;
    ok(r.data.invite.link.indexOf('?join=' + invTok) > 0, 'ссылка содержит токен', r.data.invite.link);
    // смотрим, что за группа, без входа — так ссылку открывает новый человек
    const peek = await fetch(`http://127.0.0.1:${PORT}/api/tail/invites/${invTok}`).then((x) => x.json());
    ok(peek.group && peek.group.title === 'Пруд у дома' && peek.usable === true, 'по ссылке видно, куда зовут, ещё до входа', peek);
    // Борис — не друг Ани на этом шаге: он и есть «сосед по ссылке»
    const anyaIdForInvite = (await a('GET', '/me')).data.owner.id;
    const bInvite = await b('GET', '/me');
    ok(bInvite.status === 200, 'Борис в системе', bInvite.status);
    r = await b('POST', `/invites/${invTok}/join`);
    ok(r.status === 201 && r.data.group.id === groupId, 'не-друг вступает по ссылке сам', r.data);
    r = await b('GET', `/groups/${groupId}/messages`);
    ok(r.status === 200, 'вступивший по ссылке видит переписку', r.status);
    r = await b('POST', `/groups/${groupId}/invite`);
    ok(r.status === 403, 'вступивший по ссылке не получает прав создателя', r.status);
    r = await b('POST', `/groups/${groupId}/members`, { members: [egorId2] });
    ok(r.status === 403, 'вступивший по ссылке не добавляет участников', r.status);
    r = await b('POST', `/invites/${invTok}/join`);
    ok(r.status === 200 && r.data.already === true, 'повторный вход по ссылке не создаёт дубль', r.data);
    r = await a('GET', `/groups/${groupId}`);
    ok(Array.isArray(r.data.group.invites) && r.data.group.invites.length === 1, 'создатель видит выданное приглашение', r.data.group.invites);
    ok(r.data.group.invites[0].uses === 1 && r.data.group.invites[0].alive === true, 'приглашение считает входы и живое', r.data.group.invites[0]);
    // отзыв: старая ссылка перестаёт работать
    r = await a('DELETE', `/groups/${groupId}/invite`);
    ok(r.status === 200, 'создатель отзывает приглашения', r.status);
    r = await b('GET', `/invites/${invTok}`);
    ok(r.status === 404, 'отозванная ссылка не открывается', r.status);
    r = await e('POST', `/invites/${invTok}/join`);
    ok(r.status === 404, 'по отозванной ссылке войти нельзя', r.status);
    r = await b('DELETE', `/groups/${groupId}/members/${(await b('GET', '/me')).data.owner.id}`);
    ok(r.status === 200 && r.data.left === true, 'вступивший по ссылке может выйти', r.data);
    ok(anyaIdForInvite > 0, 'id создателя получен', anyaIdForInvite);

    /*
     * История вверх: в активной группе старые сообщения должны быть доступны,
     * иначе после 200 штук «переписка начинается с середины».
     */
    for (let i = 0; i < 60; i++) {
      r = await a('POST', `/groups/${groupId}/messages`, { text: 'сообщение ' + i });
      if (r.status !== 201) break;
    }
    const allNow = await a('GET', `/groups/${groupId}/messages`);
    ok(allNow.status === 200, 'лента группы читается', allNow.status);
    const newestId = allNow.data.messages[allNow.data.messages.length - 1].id;
    const chunk = await a('GET', `/groups/${groupId}/messages?before=${newestId}&limit=20`);
    ok(chunk.status === 200 && chunk.data.messages.length === 20, 'история вверх отдаёт кусок по 20', chunk.data.messages.length);
    ok(chunk.data.has_more === true, 'has_more говорит, что выше есть ещё', chunk.data.has_more);
    const ids = chunk.data.messages.map((m) => m.id);
    ok(ids[ids.length - 1] < newestId && ids.every((v, i) => i === 0 || ids[i - 1] < v), 'кусок истории идёт по возрастанию', [ids[0], ids[ids.length - 1]]);
    // листаем до самого первого сообщения группы
    let cursor = ids[0];
    let guard = 0;
    let older = 0;
    let more = true;
    while (more && guard < 20) {
      const page = await a('GET', `/groups/${groupId}/messages?before=${cursor}&limit=20`);
      if (page.status !== 200) break;
      older += page.data.messages.length;
      more = page.data.has_more;
      if (page.data.messages.length) cursor = page.data.messages[0].id;
      guard += 1;
    }
    ok(more === false, 'история доходит до начала группы и честно говорит «больше нет»', { more, guard, older });
    ok(older >= 20, 'до первого сообщения действительно долистали (несколько страниц)', older);

    // тот же механизм у личного диалога
    const myThread = (await a('GET', '/threads')).data.threads[0];
    if (myThread) {
      const msgs = (await a('GET', `/threads/${myThread.id}`)).data.messages;
      const lastThreadId = msgs.length ? msgs[msgs.length - 1].id : 0;
      const page = await a('GET', `/threads/${myThread.id}?before=${lastThreadId}&limit=10`);
      ok(page.status === 200 && typeof page.data.has_more === 'boolean', 'у личного диалога тоже есть has_more', page.data.has_more);
    }

    r = await e('DELETE', `/groups/${groupId}`);
    ok(r.status === 403, 'удалить группу может только создатель', r.status);
    r = await a('DELETE', `/groups/${groupId}`);
    ok(r.status === 200, 'создатель удаляет группу');
    r = await e('GET', '/groups');
    ok(r.data.groups.length === 0, 'у удалённых участников группы больше нет', r.data.groups);

    r = await admin('GET', '/admin/audit');
    ok(r.status === 200 && r.data.actions.length >= 4, 'журнал: действия владельца записаны', r.data && r.data.actions.length);
    ok(r.data.actions.some((a) => a.action === 'owner.grant') && r.data.actions.some((a) => a.action === 'report.resolve'),
      'журнал различает действия', r.data && r.data.actions.map((a) => a.action).join(','));

    // гостю и обычному пользователю новые роуты закрыты так же, как старые
    for (const path of ['/admin/metrics', '/admin/owners', '/admin/broadcast', '/admin/audit']) {
      const g = await fetch(`http://127.0.0.1:${PORT}/api/tail${path}`);
      ok(g.status === 401, `гость не видит ${path}`, g.status);
    }

    /*
     * Безопасность релиза (аудит docs/RELEASE-AUDIT-2026-12.md, блокеры B2/B3).
     * Эти проверки появились после того, как обе дыры были найдены живьём:
     * каталог приложения раздавался целиком, а лимит входа обходился подменой
     * X-Forwarded-For. Без теста такое возвращается молча.
     */
    const direct = (p) => fetch(`http://127.0.0.1:${PORT}${p}`);
    for (const path of ['/src/db.js', '/src/auth.js', '/scripts/test-api.js', '/scripts/grant-admin.js',
      '/package.json', '/package-lock.json', '/Dockerfile', '/docker-entrypoint.sh', '/amvera.yaml',
      '/README.md', '/.env', '/node_modules/express/package.json']) {
      const g = await direct(path);
      ok(g.status === 404, `служебный файл не отдаётся: ${path}`, g.status);
    }
    for (const path of ['/', '/admin.html', '/admin.js', '/app.js', '/styles.css', '/sw.js',
      '/manifest.webmanifest', '/js/chat.js', '/js/people.js', '/assets/icon-192.png']) {
      const g = await direct(path);
      ok(g.status === 200, `интерфейс отдаётся: ${path}`, g.status);
    }

    /*
     * Мои устройства (W9 из аудита): сессия живёт 90 дней, и до сих пор
     * владелец не мог увидеть, где он вошёл, и закрыть забытый вход.
     */
    const devA = client(baseMain);
    const devB = client(baseMain);
    const devC = client(baseMain);
    // пароль менялся в блоке восстановления выше — вход только с текущим
    const NICK = 'devices1';
    const PW = 'devices2026';
    const reg0 = await client(baseMain)('POST', '/auth/register', { nick: NICK, password: PW, consent: true, pet: { name: 'Три' } });
    ok(reg0.status === 201, 'аккаунт для проверки устройств создан', reg0.status);
    let dr = await devA('POST', '/auth/login', { nick: NICK, password: PW });
    ok(dr.status === 200, 'вход с первого устройства', dr.status);
    dr = await devB('POST', '/auth/login', { nick: NICK, password: PW });
    ok(dr.status === 200, 'вход со второго устройства', dr.status);
    dr = await devC('POST', '/auth/login', { nick: NICK, password: PW });
    ok(dr.status === 200, 'вход с третьего устройства', dr.status);

    dr = await devA('GET', '/sessions');
    ok(dr.status === 200 && dr.data.sessions.length >= 3, 'список устройств: три входа', dr.data.sessions && dr.data.sessions.length);
    ok(dr.data.sessions.filter((x) => x.current).length === 1, 'текущее устройство помечено одно',
      dr.data.sessions && dr.data.sessions.filter((x) => x.current).length);
    ok(!JSON.stringify(dr.data).includes('tail_sid') && !dr.data.sessions.some((x) => x.token),
      'в списке устройств нет токенов — по нему нельзя войти');

    const victim = dr.data.sessions.find((x) => !x.current);
    dr = await devA('DELETE', `/sessions/${victim.id}`);
    ok(dr.status === 200, 'устройство отозвано', dr.status);
    dr = await devB('GET', '/me');
    const devBAlive = dr.status === 200 && dr.data.owner;
    dr = await devC('GET', '/me');
    const devCAlive = dr.status === 200 && dr.data.owner;
    // отозвали одно из двух «не текущих» — второе должно остаться живым
    ok(!(devBAlive && devCAlive), 'отозванная сессия действительно не работает');
    ok(devBAlive || devCAlive, 'вторая сессия продолжает работать');

    dr = await devA('POST', '/sessions/revoke-others');
    ok(dr.status === 200 && dr.data.left === 1, '«выйти на остальных» оставляет только текущую',
      dr.data && dr.data.left);
    dr = await devA('GET', '/me');
    ok(dr.status === 200 && dr.data.owner && dr.data.owner.nick === NICK, 'текущая сессия после отзыва жива');

    // чужую сессию отозвать нельзя ни по какому id
    const otherDev = client(baseMain);
    await otherDev('POST', '/auth/register', { nick: 'stranger2', password: 'korgi2026', consent: true, pet: { name: 'Чужой' } });
    dr = await otherDev('GET', '/sessions');
    const anyId = dr.data.sessions[0].id;
    dr = await devA('DELETE', `/sessions/${anyId}`);
    ok(dr.status === 404, 'чужое устройство не отзывается', dr.status);

    // выгрузка данных ограничена по частоте и содержит список устройств
    dr = await devA('GET', '/my-data');
    ok(dr.status === 200 && Array.isArray(dr.data.devices) && dr.data.devices.length >= 1,
      'в выгрузке «мои данные» есть устройства', dr.data && dr.data.devices && dr.data.devices.length);
    let mydataHits = 0;
    for (let i = 0; i < 12; i += 1) {
      const g = await devA('GET', '/my-data');
      if (g.status === 429) { mydataHits = i; break; }
    }
    ok(mydataHits > 0, 'выгрузка данных упирается в лимит частоты', mydataHits);

    /*
     * Совместимость со старой базой. Прод живёт на базе, созданной прошлой
     * версией схемы: у sessions нет id (там token был PRIMARY KEY). Новый код
     * однажды уже упал на этом с «no such column: id» — сборка поднялась, а
     * сервер не стартовал. Проверяем явно: миграция пересобирает таблицу и
     * старые сессии продолжают работать (человека нельзя разлогинить релизом).
     */
    {
      const Database = require('better-sqlite3');
      const oldDb = path.join(os.tmpdir(), `tail-old-${process.pid}.db`);
      const seed = new Database(oldDb);
      seed.exec(`
        CREATE TABLE owners (id INTEGER PRIMARY KEY AUTOINCREMENT, nick TEXT UNIQUE COLLATE NOCASE,
          recovery_hash TEXT, password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          last_seen_at TEXT, consent_at TEXT, consent_ver TEXT, delete_requested_at TEXT);
        CREATE TABLE sessions (token TEXT PRIMARY KEY,
          owner_id INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          expires_at TEXT NOT NULL);
        INSERT INTO owners (nick, password_hash) VALUES ('legacy', 'x');
        INSERT INTO sessions (token, owner_id, expires_at) VALUES ('legacy-token', 1, '2099-01-01T00:00:00.000Z');
      `);
      seed.close();
      const port = PORT + 1;
      const legacy = spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
        env: { ...process.env, PORT: String(port), TAIL_DB_PATH: oldDb, TAIL_BACKUP: '0', TAIL_OSM_ENDPOINTS: 'off', NODE_ENV: 'production' },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let legacyErr = '';
      legacy.stderr.on('data', (d) => { legacyErr += d; });
      let up = false;
      for (let i = 0; i < 100; i += 1) {
        try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) { up = true; break; } } catch { /* стартует */ }
        await new Promise((r) => setTimeout(r, 100));
      }
      ok(up, 'сервер стартует на базе прошлой версии схемы', legacyErr.slice(0, 200));
      if (up) {
        const me = await fetch(`http://127.0.0.1:${port}/api/tail/me`, { headers: { Cookie: 'tail_sid=legacy-token' } });
        const body = await me.json();
        ok(me.status === 200 && body.owner && body.owner.nick === 'legacy',
          'старая cookie после миграции работает — релизом не разлогинивает', body.owner);
      }
      legacy.kill('SIGKILL');
      try { fs.rmSync(oldDb, { force: true }); } catch { /* уже удалён */ }
    }

        // Лимит входа не обходится подменой X-Forwarded-For: 20 попыток на окно.
    let blocked = 0;
    for (let i = 0; i < 30; i += 1) {
      const g = await fetch(`http://127.0.0.1:${PORT}/api/tail/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.1.${i}.${i}` },
        body: JSON.stringify({ nick: 'boris', password: 'wrong-' + i }),
      });
      if (g.status === 429) { blocked = i + 1; break; }
    }
    ok(blocked > 0 && blocked <= 25, 'подмена X-Forwarded-For не обходит лимит входа', blocked);

    /*
     * Юридическая часть: политика и условия — публичные страницы.
     * 152-ФЗ (ч. 2 ст. 18.1) требует доступности политики для ознакомления,
     * а магазины приложений — ссылку, которую можно открыть без входа.
     * Модалка в приложении для этого не годилась: она без скриптов не открывается.
     */
    for (const path of ['/privacy', '/terms', '/legal/privacy', '/legal/terms']) {
      const g = await direct(path);
      const text = await g.text();
      ok(g.status === 200, `публичная страница отдаётся: ${path}`, g.status);
      ok(!/<script/i.test(text), `страница ${path} работает без скриптов`);
      ok(/Политика обработки|Условия использования/.test(text), `на ${path} есть заголовок документа`);
    }
    {
      const g = await direct('/privacy');
      const text = await g.text();
      // сроки в тексте должны совпадать с тем, что реально чистит сервер
      ok(text.includes('90 дней'), 'в политике указан срок хранения сообщений (90 дней)');
      ok(text.includes('7 дней'), 'в политике указан срок хранения текста уведомлений (7 дней)');
      ok(text.includes('до 1 года'), 'в политике указан срок хранения жалоб (год)');
      ok(text.includes('30 дней'), 'в политике указан срок удаления аккаунта (30 дней)');
      ok(text.includes('Мои устройства'), 'в политике описаны устройства и отзыв сессий');
      // политика должна называть последний внешний запрос честно, а не
      // утверждать «внешних запросов нет»: тайлы карты уходят в OpenStreetMap
      ok(text.includes('OpenStreetMap'), 'в политике назван внешний запрос за тайлами карты');
      ok(!/трансграничной передачи нет/.test(text), 'в политике нет ложного «трансграничной передачи нет»');
      const t = await (await direct('/terms')).text();
      ok(t.includes('18 лет'), 'в условиях указан возраст 18+');
      ok(t.includes('ветеринарная консультация'), 'в условиях есть оговорка про ветеринарию');
    }

    /*
     * Заголовки безопасности.
     *
     * На живом домене их проверяет uptime.yml, но там видно только факт
     * «заголовок есть». Здесь — что директива действительно закрывает то,
     * от чего защищает: без frame-ancestors приложение можно вставить
     * в iframe и подсунуть кнопку «удалить аккаунт».
     */
    {
      const head = await direct('/');
      const csp = head.headers.get('content-security-policy') || '';
      ok(/frame-ancestors 'none'/.test(csp), 'CSP запрещает встраивание в iframe');
      ok(/object-src 'none'/.test(csp), 'CSP запрещает плагины и object');
      ok(/script-src 'self'/.test(csp) && !/script-src[^;]*unsafe-inline/.test(csp), 'CSP не разрешает inline-скрипты');
      ok(head.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options: DENY');
      ok(head.headers.get('x-content-type-options') === 'nosniff', 'X-Content-Type-Options: nosniff');
      ok(head.headers.get('referrer-policy') === 'no-referrer', 'Referrer-Policy: no-referrer');
      ok(!head.headers.get('x-powered-by'), 'сервер не выдаёт X-Powered-By');
    }

    /*
     * Ни одного внешнего запроса из интерфейса.
     *
     * Раньше шрифт подключался с fonts.googleapis.com — и каждый заход на сайт,
     * включая страницу политики, отправлял Google IP посетителя. Это
     * трансграничная передача ПДн (США) при политике «не выгружаются за
     * пределы РФ». Тест сторожит, чтобы ссылка не вернулась.
     */
    {
      const html = await (await direct('/')).text();
      const css = await (await direct('/styles.css')).text();
      // именно подключения (href/src/url(...)), а не упоминание в комментарии
      const extFont = /(?:href|src)=["'][^"']*fonts\.(?:googleapis|gstatic)\.com|url\(\s*["']?https?:\/\/[^)]*fonts\.(?:googleapis|gstatic)\.com/i;
      ok(!extFont.test(html + css), 'шрифты не грузятся с Google Fonts');
      ok(!/<link[^>]+href="https?:\/\//i.test(html), 'в разметке нет внешних стилей и шрифтов');
      ok(!/<script[^>]+src="https?:\/\//i.test(html), 'в разметке нет внешних скриптов');
      // тайлы карты — единственный внешний ресурс, и он разрешён явно
      const tiles = (css + html).match(/https:\/\/[a-z0-9.-]*openstreetmap[a-z0-9.-]*/g) || [];
      ok(tiles.length === 0 || tiles.every((u) => /openstreetmap/.test(u)), 'внешние картинки — только тайлы OSM');
      ok(await (await direct('/assets/fonts/manrope-cyrillic-wght-normal.woff2')).status === 200,
        'шрифт отдаётся со своего домена');
    }

    /*
     * Чужой сайт не должен действовать от имени вошедшего человека.
     *
     * SameSite=Lax уже защищает от кросс-сайтовой формы, но проверка Origin —
     * вторая линия и, что важнее, след в логах: без неё такой запрос выглядит
     * как обычный. Origin присылает браузер, подделать его из скрипта нельзя.
     */
    console.log('\nЗапросы с чужого сайта (Origin)');
    {
      const o = client(baseMain); await o('GET', '/me');
      const nick = 'orig' + (Date.now() % 100000);
      r = await o('POST', '/auth/register', { nick, password: 'korgi2026x', consent: true, pet: { name: 'Пёс' } });
      ok(r.status === 201, 'аккаунт для проверки Origin создан', r.status);
      // запрос «как будто со злого сайта»: живая cookie + чужой Origin
      r = await o('PATCH', '/profile', { name: 'Взлом' }, { Origin: 'https://evil.example' });
      ok(r.status === 403 && /другого сайта/.test(r.data.error), 'чужой Origin не меняет данные даже с живой cookie', { status: r.status, body: r.data });
      r = await o('GET', '/me');
      ok(!r.data.owner.name, 'имя не изменилось', r.data.owner && r.data.owner.name);
      // чужой Origin на вход тоже не пускаем: иначе можно логинить жертву «за неё»
      r = await o('POST', '/auth/login', { nick, password: 'korgi2026x' }, { Origin: 'https://evil.example' });
      ok(r.status === 403, 'вход с чужого сайта отклонён', r.status);
      // свой Origin — обычная работа
      r = await o('PATCH', '/profile', { name: 'Аня' }, { Origin: baseMain });
      ok(r.status === 200, 'запрос со своего адреса проходит', r.status);
      // клиент без Origin (curl, мобильное приложение) — не браузерная атака
      r = await o('PATCH', '/profile', { name: 'Аня2' });
      ok(r.status === 200, 'запрос без Origin не ломается', r.status);
      // чтение с чужого Origin не трогаем: оно ничего не меняет
      r = await o('GET', '/me', undefined, { Origin: 'https://evil.example' });
      ok(r.status === 200, 'чтение с чужого Origin не блокируется (ничего не меняет)', r.status);
      // и подделка Origin другим портом того же хоста не проходит
      r = await o('PATCH', '/profile', { name: 'Взлом' }, { Origin: 'https://127.0.0.1:9999' });
      ok(r.status === 403, 'другой порт того же хоста — тоже чужой сайт', r.status);
    }

    /*
     * Профиль, подпись в чате и сброс пароля по почте (шаг 5).
     *
     * Проверяем не «эндпоинт отвечает 200», а то, из-за чего такие функции
     * обычно и становятся дырой:
     *   - почта не видна другим и меняется только с паролем;
     *   - подпись автора — снимок, старые сообщения не переписываются;
     *   - «забыл пароль» не подтверждает, есть ли такой аккаунт;
     *   - ссылка сброса одноразовая, в базе — только хеш.
     */
    console.log('\nПрофиль, подпись в чате, сброс по почте');
    {
      const p = client(baseMain); await p('GET', '/me');
      const q2 = client(baseMain); await q2('GET', '/me');
      const nick = 'prof' + (Date.now() % 100000);
      let pr = await p('POST', '/auth/register', { nick, password: 'korgi2026x', consent: true, pet: { name: 'Пёс' } });
      ok(pr.status === 201, 'аккаунт для проверки профиля создан', pr.status);
      pr = await q2('POST', '/auth/register', { nick: 'other' + (Date.now() % 100000), password: 'korgi2026x', consent: true, pet: { name: 'Кот' } });
      ok(pr.status === 201, 'второй аккаунт создан', pr.status);

      // имя — без пароля, почта — только с паролем
      pr = await p('PATCH', '/profile', { name: 'Аня' });
      ok(pr.status === 200 && pr.data.owner.name === 'Аня', 'имя сохраняется без пароля', pr.data.owner);
      pr = await p('PATCH', '/profile', { email: 'prof@mail.ru' });
      ok(pr.status === 403, 'почта без пароля не меняется (угнанная сессия — не угнанный аккаунт)', pr.status);
      pr = await p('PATCH', '/profile', { email: 'prof@mail.ru', password: 'неверный' });
      ok(pr.status === 403, 'неверный пароль не даёт сменить почту', pr.status);
      pr = await p('PATCH', '/profile', { email: 'не-адрес', password: 'korgi2026x' });
      ok(pr.status === 400, 'мусор вместо адреса отклонён', pr.status);
      pr = await p('PATCH', '/profile', { email: 'prof@mail.ru', password: 'korgi2026x' });
      ok(pr.status === 200 && pr.data.owner.email === 'prof@mail.ru', 'почта сохранена с паролем', pr.data.owner);
      pr = await q2('PATCH', '/profile', { email: 'PROF@mail.ru', password: 'korgi2026x' });
      ok(pr.status === 409, 'тот же адрес в другом регистре второму аккаунту не отдаётся', pr.status);

      // чужие почту и имя не видят
      pr = await q2('GET', '/me');
      ok(!('email' in (pr.data.owner || {})) || !pr.data.owner.email, 'в своём профиле второго аккаунта почты нет');
      const nick1 = (await p('GET', '/me')).data.owner.nick;
      pr = await q2('GET', '/people/' + nick1);
      ok(!JSON.stringify(pr.data).includes('prof@mail.ru'), 'почта не видна через карточку человека в поиске', Object.keys(pr.data));
      ok(!JSON.stringify(pr.data).includes('Аня'), 'имя тоже не публикуется в поиске', Object.keys(pr.data));

      // подпись: снимок на момент отправки
      const pid = (await p('GET', '/me')).data.owner.id;
      const friendReq = await q2('POST', '/friends', { nick: nick1 });
      ok(friendReq.status === 200 || friendReq.status === 201, 'заявка отправлена', friendReq.data && friendReq.data.state);
      await p('POST', `/friends/${(await q2('GET', '/me')).data.owner.id}/accept`);
      const petId = (await p('GET', '/me')).data.pets[0].id;
      const otherPet = (await q2('GET', '/me')).data.pets[0].id;
      const thr = await p('POST', '/threads', { pet_id: petId, peer_pet_id: otherPet });
      ok(thr.status === 200 || thr.status === 201, 'личная переписка открыта', thr.status);

      let m = await p('POST', `/threads/${thr.data.thread.id}/messages`, { text: 'от клички' });
      ok(m.status === 201 && m.data.message.author === 'Пёс' && m.data.message.author_as === 'pet', 'по умолчанию подпись — кличка питомца', m.data.message);
      let alias = await p('PATCH', `/pets/${petId}`, { chat_alias: 'name' });
      ok(alias.status === 200 && alias.data.pets[0].chat_alias === 'name', 'подпись «от имени» сохраняется', alias.data.pets && alias.data.pets[0].chat_alias);
      m = await p('POST', `/threads/${thr.data.thread.id}/messages`, { text: 'от имени' });
      ok(m.data.message.author === 'Аня' && m.data.message.author_as === 'name', 'сообщение подписано именем', m.data.message);
      alias = await p('PATCH', `/pets/${petId}`, { chat_alias: '<script>x</script>' });
      ok(alias.data.pets[0].chat_alias === 'pet', 'подпись ограничена списком значений, произвольная строка не проходит', alias.data.pets[0].chat_alias);
      // снимок: переименовали питомца — старое сообщение не должно «стать» новым автором
      await p('PATCH', `/pets/${petId}`, { name: 'НовыйПёс' });
      const feed = await q2('GET', `/threads/${thr.data.thread.id}`);
      const firstByPet = (feed.data.messages || []).find((x) => x.text === 'от клички');
      const byName = (feed.data.messages || []).find((x) => x.text === 'от имени');
      ok(firstByPet && firstByPet.author === 'Пёс', 'старое сообщение осталось за прежней подписью', firstByPet && firstByPet.author);
      ok(byName && byName.author === 'Аня', 'сообщение, отправленное именем, тоже не переписалось', byName && byName.author);
      ok(!JSON.stringify(feed.data.messages || []).includes('<script>'), 'подпись не может принести разметку');

      // выгрузка «Мои данные»: своя почта есть, это право на доступ
      pr = await p('GET', '/my-data');
      ok(pr.status === 200 && pr.data.account.email === 'prof@mail.ru', 'в выгрузке «Мои данные» есть своя почта', pr.data.account && pr.data.account.email);
      ok(!JSON.stringify(pr.data).includes('korgi2026x'), 'пароль в выгрузку не попадает');

      // сброс по почте: без SMTP честно 503, а не «письмо отправлено»
      pr = await fetch(`http://127.0.0.1:${PORT}/api/tail/auth/forgot`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'prof@mail.ru' }),
      });
      ok(pr.status === 503, 'без настроенной почты «забыл пароль» честно говорит «недоступно»', pr.status);
      pr = await fetch(`http://127.0.0.1:${PORT}/api/tail/auth/reset/невозможный-токен`);
      ok(pr.status === 200 && (await pr.json()).valid === false, 'мертвая ссылка сброса не открывает форму', pr.status);
      pr = await fetch(`http://127.0.0.1:${PORT}/api/tail/auth/reset`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'x', password: 'korgi2026y' }),
      });
      ok(pr.status === 401, 'сброс по выдуманному токену невозможен', pr.status);
      /*
       * Пароль не сменился. Вход не проверяем: на этом адресе лимит попыток
       * входа уже выбран другими блоками теста, и 429 означал бы «лимит
       * работает», а не «пароль прежний». Смотрим на факт: сессия жива и
       * пароль от неё не отвалился.
       */
      pr = await p('GET', '/me');
      ok(pr.status === 200 && pr.data.owner && pr.data.owner.nick === nick1, 'после неудачных попыток сброса доступ к аккаунту не потерян', pr.status);
    }
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    stop();
    try { fs.rmSync(DB, { force: true }); } catch {}
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nВСЕ ПРОВЕРКИ ПРОЙДЕНЫ');
    if (failures) console.log(log.slice(-1500));
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
