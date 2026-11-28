// Подстановка переменных вида {{name}} в текст сообщения
function render(text, contact = {}) {
  const name = (contact.name || '').trim();
  const vars = {
    name,
    first_name: name.split(/\s+/)[0] || '',
    email: contact.email || '',
    date: new Date().toLocaleDateString('ru-RU'),
  };
  return String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key) => (key in vars ? vars[key] : m));
}

const VARIABLES = [
  { key: 'name', description: 'Имя контакта целиком' },
  { key: 'first_name', description: 'Первое слово имени' },
  { key: 'email', description: 'Email контакта' },
  { key: 'date', description: 'Текущая дата' },
];

module.exports = { render, VARIABLES };
