const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../public/core');

// Exercise the actual canvas renderer without needing a browser or a Twitch connection.
function render(game, now) {
  const code = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const body = code.slice(code.indexOf('function drawRace('), code.indexOf('function drawObject('));
  const text = [];
  const ctx = new Proxy({ fillText: value => text.push(String(value)) }, { get: (target, key) => target[key] || (() => {}) });
  const sandbox = { ctx, LumaCore: core, raceBackground: { complete:false }, raceColors: Array(8).fill('#fff'), formatRaceTime: () => '01:00', drawHorse: () => {}, cover: () => {} };
  vm.runInNewContext(body, sandbox);
  sandbox.drawRace({ x:0, y:0, w:1120, h:630 }, game, now);
  return text;
}

test('registration overlay clearly tells viewers to send !скачки in Twitch chat', () => {
  const game = core.newRace(0);
  const text = render(game, 1);
  assert(text.includes('ДЛЯ УЧАСТИЯ ОТПРАВЬТЕ В ЧАТ TWITCH'));
  assert(text.includes('!скачки'));
  assert.equal(core.joinRace(game, { login:'viewer', user:'Viewer', text:'!скачки' }, 1), 'joined');
  assert(render(game, 1000).includes('!скачки'));
});

test('instruction disappears when registration closes', () => {
  const game=core.newRace(0);
  core.joinRace(game, { login:'viewer', user:'Viewer', text:'!скачки' }, 1);
  core.tickRace(game, 60000, () => .5);
  assert.equal(game.phase, 'racing');
  assert(!render(game, 60000).includes('!скачки'));
});
