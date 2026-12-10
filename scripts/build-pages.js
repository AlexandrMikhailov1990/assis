// Сборка браузерной демо-версии для GitHub Pages: public/ -> _site/
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'public');
const out = path.join(root, '_site');

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });
fs.cpSync(path.join(root, 'game'), path.join(out, 'game'), { recursive: true });
fs.cpSync(path.join(root, 'tail'), path.join(out, 'tail'), { recursive: true });

const indexPath = path.join(out, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
if (!html.includes('<script src="app.js"></script>')) throw new Error('В index.html не найден <script src="app.js">');
html = html.replace('<script src="app.js"></script>', '<script src="email-providers.js"></script>\n  <script src="demo-backend.js"></script>\n  <script src="app.js"></script>');
fs.writeFileSync(indexPath, html);
fs.writeFileSync(path.join(out, '.nojekyll'), '');

console.log('Демо-версия собрана в', out);
