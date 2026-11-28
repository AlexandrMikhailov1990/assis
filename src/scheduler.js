const { db } = require('./db');
const { processCampaign } = require('./sender');

let timer = null;
let ticking = false;

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const due = db
      .prepare("SELECT id FROM campaigns WHERE (status = 'scheduled' AND scheduled_at <= ?) OR status = 'sending' ORDER BY scheduled_at")
      .all(new Date().toISOString());
    for (const { id } of due) await processCampaign(id);
  } catch (e) {
    console.error('[scheduler]', e);
  } finally {
    ticking = false;
  }
}

function start(intervalSec = 15) {
  if (timer) return;
  timer = setInterval(tick, intervalSec * 1000);
  setTimeout(tick, 1000);
  console.log(`Планировщик запущен (проверка каждые ${intervalSec} c)`);
}

module.exports = { start, tick };
