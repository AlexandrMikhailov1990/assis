#!/usr/bin/env node
/*
 * Отправка кода в Amvera без CI: одна команда.
 *
 *   node scripts/deploy-amvera.js --user trafer1990 --repo https://git.msk1.amvera.ru/trafer1990/tail-nearby
 *
 * Пароль спросит интерактивно (или возьмёт из AMVERA_PASSWORD).
 * По умолчанию отправляется только приложение «Хвост Рядом» (папка tail/).
 * Флаг --all отправляет весь репозиторий (режим «всё в одном»).
 *
 * Скрипт не хранит пароль: он попадает только в URL удалённого репозитория
 * внутри временного каталога, который удаляется после push.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const readline = require('readline');

const ROOT = path.join(__dirname, '..');
const TAIL = path.join(ROOT, 'tail');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

function fail(message) {
  console.error(`\n✗ ${message}`);
  process.exit(1);
}

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer); });
  });
}

/** Прячем пароль в выводе git, если он вдруг попадёт в сообщение об ошибке. */
function redact(text, password) {
  return password ? String(text).split(password).join('***') : String(text);
}

(async () => {
  const all = flag('all');
  const user = arg('user', process.env.AMVERA_USER);
  const repo = arg('repo', process.env.AMVERA_REPO);
  let password = arg('password', process.env.AMVERA_PASSWORD);

  if (!user) fail('Укажите логин Amvera: --user <логин> (или переменную AMVERA_USER)');
  if (!repo) fail('Укажите адрес репозитория проекта: --repo https://git.<регион>.amvera.ru/<логин>/<проект>');

  const source = all ? ROOT : TAIL;
  if (!fs.existsSync(path.join(source, 'Dockerfile'))) {
    fail(`Не нашёл Dockerfile в ${source} — проверьте, что запускаете из корня репозитория`);
  }
  if (!fs.existsSync(path.join(source, 'amvera.yaml'))) {
    console.warn(`⚠️  В ${source} нет amvera.yaml: Amvera возьмёт настройки по умолчанию (порт 80).`);
  }

  if (!password) {
    password = await ask(`Пароль Amvera для ${user} (ввод не отображается): `);
  }
  if (!password) fail('Пароль не введён');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'amvera-deploy-'));
  const cleanup = () => { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} };
  process.on('exit', cleanup);

  console.log(`\nСобираю файлы: ${all ? 'весь репозиторий' : 'tail/ (только «Хвост Рядом»)'}`);
  const excludes = all
    ? ['--exclude=./node_modules', '--exclude=./.git', '--exclude=./.cache', '--exclude=./_site', '--exclude=./data/*.db*']
    : ['--exclude=node_modules', '--exclude=data'];
  execFileSync('/bin/sh', ['-c',
    `tar -c ${excludes.map((e) => `'${e}'`).join(' ')} -C ${JSON.stringify(source)} . | tar -x -C ${JSON.stringify(work)}`],
  { stdio: 'inherit' });

  const files = run('find', ['.', '-type', 'f', '-not', '-path', './.git/*'], work).split('\n').filter(Boolean).length;
  console.log(`Файлов к отправке: ${files}`);

  const git = (args) => run('git', args, work);
  git(['init', '-q', '-b', 'master']);
  git(['config', 'user.email', 'deploy@local']);
  git(['config', 'user.name', 'Deploy']);
  git(['add', '-A']);
  git(['commit', '-qm', `Deploy ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`]);

  const encUser = encodeURIComponent(user);
  const encPass = encodeURIComponent(password);
  const url = repo.replace(/^(https?:\/\/)/, `$1${encUser}:${encPass}@`);
  git(['remote', 'add', 'origin', url]);

  console.log('Отправляю в Amvera…');
  try {
    const out = execFileSync('git', ['push', '-f', 'origin', 'master'], {
      cwd: work,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }),
    }).toString();
    if (out.trim()) console.log(redact(out, password));
    console.log('\n✓ Отправлено. Amvera начнёт сборку сама — смотрите «Логи → Сборка».');
    console.log('  Признак успеха в «Логе приложения»: «Хвост Рядом» запущен: http://0.0.0.0:3000');
  } catch (e) {
    const text = redact((e.stderr || Buffer.from('')).toString() + (e.stdout || Buffer.from('')).toString(), password);
    console.error('\n✗ Не удалось отправить.');
    if (/Authentication failed|could not read Username|403|401/.test(text)) {
      console.error('Похоже, логин или пароль Amvera не подошли. Вход — учётные данные Amvera, не GitHub.');
    }
    if (/not found|404/.test(text)) {
      console.error('Проверьте адрес проекта: он открывается на вкладке «Репозиторий» в Amvera.');
    }
    console.error(text.trim().split('\n').slice(-6).join('\n'));
    process.exit(1);
  }
})();
