#!/usr/bin/env node
/*
 * Почему свой домен не открывается — проверка DNS и ответа сервера.
 *
 *   node scripts/check-domain.js hvost-ryadom.ru
 *
 * Скрипт ничего не меняет: только читает DNS и стучится на 80/443.
 * Задуман для случая «прописал A и TXT у регистратора, а сайт не открывается»:
 * он показывает, что реально видят DNS-серверы и отвечает ли входной контроллер.
 *
 * Подсказки по каждой находке — в docs/AMVERA.md, раздел «Свой домен не
 * открывается». Проверка выполняется с публичных резолверов и из этой машины,
 * поэтому «у меня открывается, у вас нет» тоже видно: строки A/AAAA должны
 * совпасть с теми, что выдаёт Amvera во вкладке «Домены».
 */
'use strict';

const dns = require('dns');
const https = require('https');
const http = require('http');

const domain = String(process.argv[2] || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const apkName = String(process.argv[3] || '').trim(); // например trafer1990-tail-nearby

if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
  console.error('Укажите домен: node scripts/check-domain.js hvost-ryadom.ru [значение TXT _amvera]');
  process.exit(2);
}

let problems = 0;
const line = (ok, label, extra) => {
  if (!ok) problems += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${label}${extra === undefined ? '' : ' — ' + extra}`);
};

const names = [domain, 'www.' + domain];

async function resolveAll(name) {
  const out = {};
  for (const type of ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'CAA']) {
    try { out[type] = await dns.promises.resolve(name, type); }
    catch { out[type] = []; }
  }
  return out;
}

/** Запрос к публичному резолверу: важно, что видят не только наши кэши. */
function googleDns(name, type) {
  return new Promise((resolve) => {
    const req = https.get(
      `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`,
      { headers: { accept: 'application/dns-json' }, timeout: 8000 },
      (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            resolve((data.Answer || []).map((a) => a.data));
          } catch { resolve(null); }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/** Сколько «живёт» TLS-соединение и что отдаёт HTTP. Без сторонних библиотек. */
function probe(url) {
  return new Promise((resolve) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { timeout: 10000, headers: { 'user-agent': 'TailNearby-domain-check/1.0' } }, (res) => {
      let body = '';
      res.on('data', (d) => {
        if (body.length < 4096) body += d;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: body.slice(0, 200) }));
    });
    req.on('error', (err) => resolve({ error: err.code || err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'TIMEOUT' }); });
  });
}

(async () => {
  console.log(`Домен: ${domain}\n`);

  for (const name of names) {
    const r = await resolveAll(name);
    const label = name === domain ? 'основной домен' : 'поддомен www';
    line(r.A.length > 0, `${label}: A-запись`, r.A.join(', ') || 'нет');
    if (r.AAAA.length) {
      // Amvera обслуживает IPv4. AAAA — почти всегда «осталась от старого
      // хостинга» или автогенерация панели, и браузер уходит по IPv6 мимо.
      line(false, `${label}: AAAA-запись`, r.AAAA.join(', ') + ' — обычно её нужно удалить, Amvera работает по IPv4');
    } else {
      line(true, `${label}: AAAA-записи нет`, 'это правильно');
    }
    if (r.CNAME.length) line(true, `${label}: CNAME`, r.CNAME.join(', '));
  }

  // У бесплатного домена Amvera TXT-записи нет и быть не должно.
  const custom = !/\.amvera\.(tech|io)$/.test(domain);
  const txt = custom ? (await resolveAll('_amvera.' + domain)).TXT.map((t) => t.join('')) : [];
  if (custom) {
    line(txt.length > 0, 'TXT _amvera.' + domain, txt.join(' | ') || 'нет — Amvera не подтвердит владение доменом');
  }
  if (apkName && txt.length && !txt.some((t) => t.includes(apkName))) {
    line(false, 'TXT _amvera — значение из панели', `в панели «${apkName}», в DNS «${txt.join(', ')}»`);
  }

  const apex = (await resolveAll(domain)).A;
  const shown = await googleDns(domain, 'A');
  if (shown) line(JSON.stringify(shown) === JSON.stringify(apex), 'публичный резолвер видит то же', shown.join(', '));

  const viaIp = await probe(`http://${domain}/api/health`);
  if (viaIp.error) {
    line(false, 'HTTP :80', viaIp.error);
  } else {
    line(viaIp.status === 200 && /"ok"\s*:\s*true/.test(viaIp.body || ''), 'HTTP :80 /api/health', `${viaIp.status} ${viaIp.body || ''}`);
  }

  const tls = await probe(`https://${domain}/api/health`);
  if (tls.error) {
    line(false, 'HTTPS :443', `${tls.error} — сертификат ещё не выпущен либо домен не привязан в панели`);
  } else {
    line(tls.status === 200, 'HTTPS :443 /api/health', tls.status);
  }

  if ((viaIp.error || tls.error) && (viaIp.error === tls.error)) {
    console.log(`\n  ⓘ Ошибка сети «${viaIp.error}» может быть и на стороне вашей сети: проверьте тот же`);
    console.log('    скрипт на адресе *.amvera.tech — если там та же ошибка, домен тут не виноват.');
  }

  console.log(problems ? `\nНайдено проблем: ${problems}. Что делать — docs/AMVERA.md, «Свой домен не открывается».` : '\nВсё в порядке: домен смотрит на Amvera и отвечает.');
  process.exit(problems ? 1 : 0);
})();
