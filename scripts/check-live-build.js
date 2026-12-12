/*
 * Живой домен отдаёт ту же сборку, что лежит в репозитории?
 *
 *   node scripts/check-live-build.js https://hvost-ryadom.ru
 *
 * Зачем отдельный скрипт: деплой в git Amvera завершается успешно, даже если
 * контейнер не пересобрался, — и тогда сайт неделями показывает старую версию,
 * а все проверки зелёные. Отличить новую сборку от старой можно по версии
 * service worker: CACHE в sw.js меняется с каждой правкой интерфейса. Ещё
 * сверяем пару маркеров в разметке — на случай, если sw.js забыли обновить.
 *
 * Проверка не создаёт аккаунтов и ничего не пишет: только читает файлы.
 * Годится и для CI, и для «после деплоя прошло 10 минут, всё ли хорошо».
 */
const fs = require('fs');
const path = require('path');

const base = (process.argv[2] || '').replace(/\/+$/, '');
if (!base) {
  console.error('Укажите адрес: node scripts/check-live-build.js https://hvost-ryadom.ru');
  process.exit(2);
}

const root = path.join(__dirname, '..', 'tail');
const local = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// (файл в репозитории, регулярка-маркер, что проверяем)
const MARKERS = [
  ['index.html', /id="btn-alerts"/, 'значок уведомлений в шапке (id="btn-alerts")'],
  ['index.html', /id="modal-alerts"/, 'окно уведомлений кабинета (#modal-alerts)'],
  ['app.js', /function openAlerts\(/, 'открытие уведомлений в app.js'],
];

let failures = 0;
const ok = (cond, label, extra) => {
  if (cond) return console.log('  ✓', label);
  failures += 1;
  console.log('  ✗', label, extra === undefined ? '' : JSON.stringify(extra));
};

async function get(url) {
  const res = await fetch(url, { headers: { 'Cache-Control': 'no-cache' } });
  return { status: res.status, text: res.status === 200 ? await res.text() : '' };
}

const version = (text) => (text.match(/CACHE\s*=\s*'([^']+)'/) || [])[1] || '';

(async () => {
  console.log(`Сверяем сборку: ${base}\n`);

  // Статика либо в корне (отдельный проект), либо в /tail/ («оба приложения»).
  let prefix = '';
  let live = await get(base + '/sw.js');
  if (!version(live.text)) {
    const alt = await get(base + '/tail/sw.js');
    if (version(alt.text)) { prefix = '/tail'; live = alt; }
  }

  const want = version(local('sw.js'));
  const got = version(live.text);
  ok(!!got, 'sw.js отдаётся', live.status);
  ok(got === want, 'версия кэша совпадает с репозиторием', { live: got, repo: want });

  for (const [file, re, label] of MARKERS) {
    const r = await get(`${base}${prefix}/${file}`);
    ok(re.test(local(file)), `в репозитории есть ${label}`);
    ok(r.status === 200 && re.test(r.text), `на домене есть ${label}`, r.status);
  }

  if (failures) {
    console.log('\nДомен отдаёт не то, что в репозитории.');
    console.log('Что делать: Amvera → проект → «Собрать» (или «Пересобрать»), затем');
    console.log('проверить «Логи сборки»: в шапке должен быть свежий коммит Deploy …');
    console.log('Если пересборки нет — посмотреть, включена ли автосборка и тот ли git-remote.');
  } else {
    console.log('\nСборка на домене совпадает с репозиторием.');
  }
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('\nОшибка сети:', e.message);
  console.error('Проверьте адрес и что проект в Amvera запущен.');
  process.exit(2);
});
