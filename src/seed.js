// Демо-данные для пустой базы (включается переменной SEED_DEMO=1)
const { db } = require('./db');

function seedIfEmpty() {
  const hasData = db.prepare('SELECT (SELECT COUNT(*) FROM contacts) + (SELECT COUNT(*) FROM campaigns) AS n').get().n > 0;
  if (hasData) return false;

  db.transaction(() => {
    const g1 = db.prepare('INSERT INTO groups (name, description) VALUES (?, ?)').run('Постоянные клиенты', 'Покупали 3+ раза').lastInsertRowid;
    const g2 = db.prepare('INSERT INTO groups (name, description) VALUES (?, ?)').run('Подписчики Telegram', null).lastInsertRowid;

    const addContact = db.prepare('INSERT INTO contacts (name, email, telegram_chat_id, vk_user_id) VALUES (?, ?, ?, ?)');
    const link = db.prepare('INSERT INTO contact_groups (contact_id, group_id) VALUES (?, ?)');
    const contacts = [
      ['Иван Петров', 'ivan@example.com', '123456789', '1234567', g1],
      ['Мария Сидорова', 'maria@example.com', null, '2345678', g1],
      ['Алексей Смирнов', 'alex@example.com', '223344556', null, g1],
      ['Ольга Кузнецова', 'olga@example.com', null, null, g1],
      ['Дмитрий Орлов', null, '334455667', null, g2],
      ['Николай Васильев', null, '556677889', '3456789', g2],
    ];
    for (const [name, email, tg, vk, g] of contacts) link.run(addContact.run(name, email, tg, vk).lastInsertRowid, g);

    const addTpl = db.prepare('INSERT INTO templates (name, subject, body) VALUES (?, ?, ?)');
    const t1 = addTpl.run('Акция выходного дня', '{{first_name}}, скидка 20% только в выходные',
      'Здравствуйте, {{name}}!\n\nВ эти выходные — скидка 20% на весь ассортимент.\nПромокод: WEEKEND20\n\nХороших выходных!').lastInsertRowid;
    addTpl.run('Напоминание о встрече', 'Напоминание', '{{first_name}}, напоминаем о встрече завтра в 11:00.');

    const addCampaign = db.prepare(`INSERT INTO campaigns (name, subject, body, channels, target_all, group_ids, template_id, scheduled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const tomorrow = new Date(Date.now() + 86400000);
    tomorrow.setHours(10, 0, 0, 0);
    addCampaign.run('Акция выходного дня', '{{first_name}}, скидка 20% только в выходные',
      'Здравствуйте, {{name}}!\n\nВ эти выходные — скидка 20% на весь ассортимент.\nПромокод: WEEKEND20',
      JSON.stringify(['email', 'telegram']), 0, JSON.stringify([g1]), t1, tomorrow.toISOString());
    addCampaign.run('Анонс вебинара', null, 'Приглашаем на бесплатный вебинар в четверг!',
      JSON.stringify(['telegram', 'vk']), 1, '[]', null, new Date(Date.now() + 3 * 86400000).toISOString());
    // Эта рассылка уйдёт сразу (в тестовом режиме) и наполнит статистику
    addCampaign.run('Новогодняя распродажа', '{{first_name}}, скидки до 50%',
      'Здравствуйте, {{name}}!\nНовогодняя распродажа уже началась.',
      JSON.stringify(['email', 'telegram', 'vk']), 1, '[]', null, new Date().toISOString());
  })();
  return true;
}

module.exports = { seedIfEmpty };
