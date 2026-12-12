// Сборка браузерной демо-версии для GitHub Pages: public/ -> _site/
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'public');
const out = path.join(root, '_site');

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });
fs.cpSync(path.join(root, 'game'), path.join(out, 'game'), { recursive: true });

/*
 * Каталог tail/ копируем через фильтр, а не целиком.
 *
 * Причина: рядом с исходниками может лежать node_modules — у разработчика это
 * папка, а при локальной сборке её часто подменяют симлинком на общий кэш.
 * fs.cpSync проносит симлинк как есть, и GitHub Pages отклоняет артефакт
 * («artifact contains a symlink») — деплой демо падал не из-за кода, а из-за
 * мусора в рабочем каталоге. Копируем только то, что нужно браузеру.
 */
const TAIL_SKIP = new Set(['node_modules', 'data', 'scripts', 'src', 'Dockerfile', 'docker-entrypoint.sh', '.env']);
fs.cpSync(path.join(root, 'tail'), path.join(out, 'tail'), {
  recursive: true,
  filter: (p) => {
    const rel = path.relative(path.join(root, 'tail'), p).split(path.sep).join('/');
    if (!rel) return true;
    const top = rel.split('/')[0];
    if (TAIL_SKIP.has(top)) return false;
    if (rel.endsWith('-wal') || rel.endsWith('-shm')) return false;
    // симлинки в артефакт не берём: за ними может быть что угодно и где угодно
    try { if (fs.lstatSync(p).isSymbolicLink()) return false; } catch { return false; }
    return true;
  },
});

const indexPath = path.join(out, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
if (!html.includes('<script src="app.js"></script>')) throw new Error('В index.html не найден <script src="app.js">');
html = html.replace('<script src="app.js"></script>', '<script src="email-providers.js"></script>\n  <script src="demo-backend.js"></script>\n  <script src="app.js"></script>');
fs.writeFileSync(indexPath, html);
fs.writeFileSync(path.join(out, '.nojekyll'), '');

console.log('Демо-версия собрана в', out);
