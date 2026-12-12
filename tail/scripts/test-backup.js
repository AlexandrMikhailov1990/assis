/*
 * Резервная копия: снимается, целостна, восстанавливается, ротация не съедает
 * самую первую копию.
 *
 *   node scripts/test-backup.js
 *
 * Зачем отдельный тест. Копия, которую никто не восстанавливал, — это не
 * копия, а файл. Проверка поднимает сервер, создаёт данные, снимает копию,
 * подсовывает её как базу новому экземпляру и убеждается, что аккаунт и
 * переписка на месте.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TAIL = path.join(__dirname, '..');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-bk-'));
const DB = path.join(DIR, 'tail.db');

let failures = 0;
function ok(cond, label, extra) {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const j = (port, method, url, body, cookie) => fetch(`http://127.0.0.1:${port}${url}`, {
  method,
  headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
  body: body === undefined ? undefined : JSON.stringify(body),
});

function start(port, dbPath) {
  const srv = spawn(process.execPath, ['src/server.js'], {
    cwd: TAIL,
    env: {
      ...process.env,
      PORT: String(port),
      TAIL_DB_PATH: dbPath,
      TAIL_BACKUP_DIR: path.join(DIR, 'backups'),
      TAIL_BACKUP: '0',            // таймер не нужен: копию снимаем сами
      TAIL_OSM_ENDPOINTS: 'off',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  srv.stderr.on('data', () => {});
  return srv;
}

async function ready(port) {
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return true; } catch { /* ещё грузится */ }
    await wait(100);
  }
  return false;
}

function runBackupCli() {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['src/backup.js'], {
      cwd: TAIL,
      env: {
        ...process.env,
        TAIL_DB_PATH: DB,
        TAIL_BACKUP_DIR: path.join(DIR, 'backups'),
        TAIL_BACKUP_KEEP: '3',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('exit', (code) => resolve({ code, out }));
  });
}

(async () => {
  const A = 4871;
  const B = 4872;
  const C = 4873;
  let serverA = null;
  let serverB = null;
  try {
    console.log('\nРезервная копия базы\n');
    serverA = start(A, DB);
    ok(await ready(A), 'сервер поднялся на временной базе');

    // --- данные, которые нельзя потерять --------------------------------
    const reg = await j(A, 'POST', '/api/tail/auth/register', {
      nick: 'backupova', password: 'password123', consent: true, pet: { name: 'Копия' },
    });
    ok(reg.status === 201, 'аккаунт создан', reg.status);
    const cookie = (reg.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');

    // --- копия -----------------------------------------------------------
    const first = await runBackupCli();
    ok(first.code === 0, 'backup.js завершился успешно', first.out.trim());
    const backupsDir = path.join(DIR, 'backups');
    const files = fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).filter((f) => f.endsWith('.db')) : [];
    ok(files.length >= 1, 'файл копии появился', files);
    const backupFile = path.join(backupsDir, files[0]);
    ok(fs.existsSync(backupFile) && fs.statSync(backupFile).size > 1024, 'копия не пустая', fs.existsSync(backupFile) && fs.statSync(backupFile).size);

    // нет постороннего: в каталоге только копии, а не сырые -wal/-shm
    ok(!files.some((f) => f.endsWith('-wal') || f.endsWith('-shm')), 'в каталоге копий нет WAL-файлов');

    // --- восстановление: копия как база нового экземпляра ----------------
    serverA.kill('SIGKILL');
    await wait(300);
    const restored = path.join(DIR, 'restored.db');
    fs.copyFileSync(backupFile, restored);

    serverB = start(B, restored);
    ok(await ready(B), 'сервер поднялся на восстановленной копии');
    const login = await j(B, 'POST', '/api/tail/auth/login', { nick: 'backupova', password: 'password123' });
    ok(login.status === 200, 'вход в восстановленный аккаунт работает', login.status);
    const data = await login.json();
    ok(data.owner && data.owner.nick === 'backupova', 'ник на месте', data.owner);
    ok(Array.isArray(data.pets) && data.pets[0] && data.pets[0].name === 'Копия', 'питомец на месте', data.pets);
    serverB.kill('SIGKILL');

    // --- ротация: много копий, но первая и последние живы ------------------
    fs.rmSync(backupsDir, { recursive: true, force: true });
    for (let i = 0; i < 5; i += 1) {
      // переименовываем вручную, чтобы не ждать секунду между вызовами:
      // имя содержит время до секунды, и подряд снятые копии перезаписали бы друг друга
      const r = await runBackupCli();
      if (r.code !== 0) break;
      const made = fs.readdirSync(backupsDir).filter((f) => f.endsWith('.db'));
      const last = made.sort().pop();
      // имя копии — РОВНО 8 цифр даты и 6 цифр времени (регулярка в backup.js),
      // иначе ротация такие файлы просто не видит
      const date = '202612' + String(i + 1).padStart(2, '0');
      const time = '00000' + i;
      if (last) fs.renameSync(path.join(backupsDir, last), path.join(backupsDir, `tail-${date}-${time}.db`));
    }
    const after = fs.readdirSync(backupsDir).filter((f) => f.endsWith('.db')).sort();
    const keep = Number(process.env.TAIL_BACKUP_KEEP || 3);
    ok(after.length <= keep + 1, `ротация оставляет не больше ${keep} + первая`, after.length);
    ok(after.length >= 2 && after[0] === 'tail-20261201-000000.db', 'самая первая копия не удалена', after[0]);

    // --- 0600: в копии переписка и хеши, чужим читать нельзя --------------
    const mode = fs.statSync(path.join(backupsDir, after[after.length - 1])).mode & 0o777;
    ok(mode === 0o600, 'права на копии 0600', mode.toString(8));

    // --- health показывает диск и ошибки ---------------------------------
    const srvC = start(C, path.join(DIR, 'health.db'));
    await ready(C);
    const h = await (await fetch(`http://127.0.0.1:${C}/api/health`)).json();
    ok(h.db === 'ok' && typeof h.disk_free_mb === 'number', 'health отдаёт базу и свободное место', h);
    ok(typeof h.errors_5xx_5m === 'number', 'health считает ошибки 5xx', h.errors_5xx_5m);
    srvC.kill('SIGKILL');
    void cookie;
  } catch (e) {
    console.error('\nОшибка выполнения:', e.message);
    failures += 1;
  } finally {
    if (serverA) serverA.kill('SIGKILL');
    if (serverB) serverB.kill('SIGKILL');
    try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* уже удалено */ }
    console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : '\nКОПИЯ СНИМАЕТСЯ И ВОССТАНАВЛИВАЕТСЯ');
    process.exit(failures ? 1 : 0);
  }
})();
