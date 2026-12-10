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

/** Мини-клиент с «cookie-jar» на один аккаунт. */
function client(base) {
  let cookie = '';
  return async function api(method, url, body) {
    const res = await fetch(base + url, {
      method,
      headers: Object.assign(
        { 'Content-Type': 'application/json' },
        cookie ? { Cookie: cookie } : {},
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

(async () => {
  console.log('Сервер:', path.relative(process.cwd(), path.join(TAIL, 'src', 'server.js')));

  const server = spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
    cwd: TAIL,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      TAIL_DB_PATH: DB,
      // http без TLS: cookie без Secure, иначе fetch не сохранит её в тестах
      TAIL_SECURE_COOKIE: '0',
      TRUST_PROXY_HOPS: '0',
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
    const a = client(baseMain); // Аня + Бублик
    const b = client(baseMain); // Борис + Тофу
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
    r = await rootMount('GET', '/stats');
    ok(r.status === 200 && typeof r.data.owners === 'number', 'API доступно и по /api (отдельное приложение)', r.data);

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
    r = await a('GET', '/my-data');
    ok(r.status === 200 && r.data.account.nick === 'anya', 'выгрузка своих данных: аккаунт', r.status);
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

    console.log('\nВыход');
    r = await a('POST', '/auth/logout');
    ok(r.status === 200, 'выход');
    r = await a('GET', '/me');
    ok(r.status === 200 && r.data.owner === null, 'после выхода — гость');

    r = await anon('GET', '/stats');
    ok(r.status === 200 && r.data.owners === 5 && r.data.pets === 6 && r.data.messages === 5, 'счётчики базы', r.data);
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
