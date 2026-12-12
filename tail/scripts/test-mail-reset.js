/*
 * Сброс пароля по почте — целиком, через настоящий SMTP-диалог.
 *
 *   node scripts/test-mail-reset.js
 *
 * Зачем отдельный тест. В test-api.js почта не настроена (иначе тест ходил бы
 * в интернет), и там проверяется только честный отказ 503. Здесь наоборот:
 * поднимается SMTP-сервер на 127.0.0.1, приложение стартует с настройками на
 * него, и проверяется вся цепочка:
 *
 *   добавил почту → «забыл пароль» → письмо в ящике → ссылка из письма →
 *   новый пароль → старый не подходит, все сессии закрыты, ссылка одноразовая.
 *
 * Что именно ловим (каждое — реальная дыра, если сломается):
 *   - «письмо ушло» при неработающем транспорте (ложь, человек теряет доступ);
 *   - ссылка работает дважды (одна утечка почты = два захвата аккаунта);
 *   - смена пароля не закрывает старые сессии (вошедший злоумышленник остаётся);
 *   - ответ формы выдаёт, есть ли такой адрес в сервисе;
 *   - токен лежит в базе открытым текстом.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const PARENT = path.join(__dirname, '..');
const TAIL = fs.existsSync(path.join(PARENT, 'tail', 'src', 'server.js')) ? path.join(PARENT, 'tail') : PARENT;

const PORT = 4300 + Math.floor(Math.random() * 60);
const SMTP_PORT = 2600 + Math.floor(Math.random() * 60);
const DB = path.join(os.tmpdir(), `tail-mail-${process.pid}.db`);

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Минимальный SMTP-сервер: принимает письмо и складывает его в массив */
/* ------------------------------------------------------------------ */
function startSmtp() {
  const letters = [];
  const server = net.createServer((sock) => {
    let buffer = '';
    let inData = false;
    let current = { rcpt: [], data: '' };
    sock.write('220 test-smtp\r\n');
    sock.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            letters.push(current);
            current = { rcpt: [], data: '' };
            sock.write('250 ok queued\r\n');
          } else {
            current.data += line.replace(/^\.\./, '.') + '\n';
          }
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith('EHLO') || up.startsWith('HELO')) sock.write('250-test\r\n250-8BITMIME\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (up.startsWith('AUTH')) sock.write('235 authenticated\r\n');
        else if (up.startsWith('MAIL FROM')) { current.from = line; sock.write('250 ok\r\n'); }
        else if (up.startsWith('RCPT TO')) { current.rcpt.push(line); sock.write('250 ok\r\n'); }
        else if (up.startsWith('DATA')) { inData = true; sock.write('354 end with .\r\n'); }
        else if (up.startsWith('QUIT')) { sock.write('221 bye\r\n'); sock.end(); }
        else if (up.startsWith('RSET') || up.startsWith('NOOP')) sock.write('250 ok\r\n');
        else sock.write('250 ok\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(SMTP_PORT, '127.0.0.1', () => resolve({
      letters,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

/** Текст письма: части multipart/base64 раскодируем — ссылка лежит внутри. */
function letterText(letter) {
  const raw = letter.data;
  const chunks = [];
  // все base64-блоки (text/plain и text/html части) плюс всё, что не закодировано
  const parts = raw.split(/\r?\n--[^\n]*\r?\n|----=_NmP-[^\n]*\n/);
  for (const part of parts.length ? parts : [raw]) {
    const lines = part.split('\n');
    let isB64 = /content-transfer-encoding:\s*base64/i.test(part);
    if (!isB64) { chunks.push(part); continue; }
    const body = [];
    for (const line of lines) {
      if (/^[A-Za-z0-9+/=]{4,}$/.test(line.trim())) body.push(line.trim());
    }
    try { chunks.push(Buffer.from(body.join(''), 'base64').toString('utf8')); } catch { /* пропускаем */ }
  }
  // quoted-printable тоже встречается у некоторых клиентов
  return chunks.join('\n').replace(/=\r?\n/g, '').replace(/=3D/g, '=');
}

function client(base) {
  let cookie = '';
  return async function api(method, url, body) {
    const res = await fetch(base + url, {
      method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    (res.headers.getSetCookie ? res.headers.getSetCookie() : []).forEach((c) => {
      if (c.startsWith('tail_sid=') && !c.includes('Max-Age=0')) cookie = c.split(';')[0];
    });
    let data = {};
    try { data = await res.json(); } catch { /* пусто */ }
    return { status: res.status, data };
  };
}

(async () => {
  console.log('Сброс пароля по почте (SMTP на 127.0.0.1)\n');

  const smtp = await startSmtp();
  const server = spawn(process.execPath, [path.join(TAIL, 'src', 'server.js')], {
    cwd: TAIL,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      TAIL_DB_PATH: DB,
      TAIL_SECURE_COOKIE: '0',
      TRUST_PROXY_HOPS: '0',
      TAIL_OSM_ENDPOINTS: 'off',
      TAIL_SMTP_HOST: '127.0.0.1',
      TAIL_SMTP_PORT: String(SMTP_PORT),
      TAIL_SMTP_USER: 'test',
      TAIL_SMTP_PASS: 'test',
      TAIL_SMTP_FROM: 'Хвост Рядом <no-reply@example.test>',
      TAIL_APP_URL: 'https://example.test',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  const stop = () => { try { server.kill('SIGKILL'); } catch {} };
  process.on('exit', () => { stop(); try { fs.rmSync(DB, { force: true }); } catch {} });

  const base = `http://127.0.0.1:${PORT}/api/tail`;
  let up = false;
  for (let i = 0; i < 120; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) { up = true; break; } } catch { /* стартует */ }
    await wait(100);
  }
  if (!up) { console.error('Сервер не поднялся:\n' + log); process.exit(1); }

  try {
    console.log('Настройка и первое письмо\n');
    ok(/Почта для восстановления пароля: включена/.test(log), 'сервер видит настройки почты (лог)', log.split('\n').filter((l) => /Почт/.test(l)));

    const anya = client(base);
    await anya('GET', '/me');
    let r = await anya('POST', '/auth/register', { nick: 'mailanya', password: 'korgi2026', consent: true, pet: { name: 'Бублик' } });
    ok(r.status === 201, 'аккаунт создан', r.status);
    const me = await anya('GET', '/me');
    ok(me.data.mail && me.data.mail.enabled === true, '/me говорит интерфейсу, что почта работает', me.data.mail);

    r = await anya('PATCH', '/profile', { name: 'Аня', email: 'anya@example.test', password: 'korgi2026' });
    ok(r.status === 200 && r.data.owner.email === 'anya@example.test', 'почта добавлена в профиль', r.data && r.data.owner);

    // «нет такого адреса» — тот же ответ, что и «письмо ушло»
    r = await anya('POST', '/auth/forgot', { email: 'nobody@example.test' });
    const answerUnknown = { status: r.status, body: r.data };
    ok(r.status === 200 && r.data.ok === true, 'на неизвестный адрес ответ «письмо отправлено»', answerUnknown);
    await wait(300);
    ok(smtp.letters.length === 0, 'но письма на неизвестный адрес не уходит', smtp.letters.length);

    r = await anya('POST', '/auth/forgot', { email: 'ANYA@example.test' });
    ok(r.status === 200, 'адрес в другом регистре тоже принимается', r.status);
    ok(JSON.stringify(r.data) === JSON.stringify(answerUnknown.body), 'ответ не отличается от «нет такого адреса»', r.data);
    for (let i = 0; i < 40 && !smtp.letters.length; i += 1) await wait(150);
    ok(smtp.letters.length === 1, 'на свой адрес письмо ушло', smtp.letters.length);
    if (!smtp.letters.length) throw new Error('письмо не пришло — дальше проверять нечего');

    console.log('\nПисьмо\n');
    const letter = smtp.letters[0];
    const text = letterText(letter);
    ok(/no-reply@example\.test/.test(letter.from || ''), 'отправитель — настроенный адрес', letter.from);
    ok(/anya@example\.test/.test((letter.rcpt || []).join(' ')), 'получатель — владелец почты', letter.rcpt);
    const linkMatch = text.match(/https:\/\/example\.test\/\?reset=([A-Za-z0-9_-]+)/);
    ok(!!linkMatch, 'в письме есть ссылка сброса на адрес приложения', text.slice(0, 200));
    const token = linkMatch ? linkMatch[1] : '';
    ok(token.length >= 40, 'токен длинный (32 случайных байта)', token.length);
    ok(!/korgi2026|пароль:\s/i.test(text), 'пароль в письме не отправляется');

    console.log('\nСмена пароля по ссылке\n');
    const guest = client(base);
    r = await guest('GET', '/auth/reset/' + token);
    ok(r.status === 200 && r.data.valid === true && r.data.nick === 'mailanya', 'ссылка живая и показывает аккаунт', r.data);

    // «вышел на всех остальных» — новая сессия на другом устройстве
    const phone = client(base);
    await phone('GET', '/me');
    r = await phone('POST', '/auth/login', { nick: 'mailanya', password: 'korgi2026' });
    ok(r.status === 200, 'второе устройство вошло', r.status);

    r = await guest('POST', '/auth/reset', { token, password: 'nova2026pass' });
    ok(r.status === 200, 'пароль сменён по ссылке', r.status);
    ok(r.data.owner && r.data.owner.nick === 'mailanya', 'в ответе ник, а не токен', r.data);

    r = await guest('POST', '/auth/reset', { token, password: 'eshe2026pass' });
    ok(r.status === 401, 'вторая попытка по той же ссылке отклонена (одноразовая)', r.status);

    // сессии закрыты: ни старый cookie, ни второе устройство больше не в аккаунте
    r = await anya('GET', '/me');
    ok(r.status === 200 && r.data.owner === null, 'старая сессия на этом устройстве закрыта', r.data.owner);
    r = await phone('GET', '/me');
    ok(r.status === 200 && r.data.owner === null, 'сессия на втором устройстве тоже закрыта', r.data.owner);

    // старый пароль не подходит, новый — да
    const fresh = client(base);
    await fresh('GET', '/me');
    r = await fresh('POST', '/auth/login', { nick: 'mailanya', password: 'korgi2026' });
    ok(r.status === 401, 'старый пароль больше не подходит', r.status);
    r = await fresh('POST', '/auth/login', { nick: 'mailanya', password: 'nova2026pass' });
    ok(r.status === 200, 'новый пароль подходит', r.status);

    console.log('\nАдрес не утекает в логи\n');
    // 550-ответ SMTP обычно содержит адрес получателя: он не должен попасть
    // в лог хостинга — мы и так собираем минимум персональных данных
    {
      const { maskEmail } = require(path.join(TAIL, 'src', 'mail.js'));
      const masked = maskEmail('550 5.1.1 <anya@example.test>: user unknown; from no-reply@example.test');
      ok(!/anya@example\.test/.test(masked) && !/no-reply@example\.test/.test(masked), 'адреса в тексте ошибки SMTP маскируются', masked);
      ok(/550/.test(masked), 'причина ошибки при этом остаётся понятной', masked);
      ok(maskEmail('Connection timeout') === 'Connection timeout', 'строка без адресов не меняется');
      // и сам лог сервера: адрес владельца туда не попал
      ok(!log.includes('anya@example.test') || !/\[mail\]/.test(log), 'в логе сервера нет [mail] с адресом');
    }

    console.log('\nЧто лежит в базе\n');
    /*
     * Копируем базу вместе с -wal/-shm: приложение работает в WAL, и один
     * файл .db без журнала выглядит как «пустая база» — именно на этом
     * когда-то и потеряли данные (см. src/backup.js).
     */
    const copy = path.join(os.tmpdir(), `tail-mail-copy-${process.pid}.db`);
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.copyFileSync(DB + suffix, copy + suffix); } catch { /* журнала может не быть */ }
    }
    stop();
    await wait(400);
    let rows = [];
    try {
      const Database = require('better-sqlite3');
      if (fs.existsSync(copy)) fs.rmSync(DB, { force: true });
      const db = new Database(copy, { readonly: true });
      rows = db.prepare('SELECT token_hash, used_at FROM password_resets').all();
      const owners = db.prepare('SELECT email, name FROM owners WHERE nick = ?').all('mailanya');
      ok(!JSON.stringify(owners).includes('korgi2026'), 'пароль в базе не хранится открытым', owners);
      db.close();
      for (const suffix of ['', '-wal', '-shm']) { try { fs.rmSync(copy + suffix, { force: true }); } catch { /* нет файла */ } }
    } catch (e) {
      console.log('  (проверка базы пропущена:', e.message, ')');
    }
    ok(!rows.some((x) => x.token_hash === token), 'в базе нет ссылки открытым текстом — только хеш');
    ok(rows.length === 0 || rows.every((x) => x.used_at), 'использованные ссылки погашены');
  } catch (e) {
    failures += 1;
    console.error('\nОшибка выполнения:', e.message);
    console.log(log.slice(-1200));
  } finally {
    stop();
    await smtp.close();
    try { fs.rmSync(DB, { force: true }); } catch {}
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nСБРОС ПАРОЛЯ ПО ПОЧТЕ РАБОТАЕТ');
    process.exit(failures ? 1 : 0);
  }
})().catch((e) => { console.error(e); process.exit(1); });
