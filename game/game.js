/* Ночной дозор — автономная офлайн-игра. Без библиотек и сетевых запросов. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const canvas = $('gameCanvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  const TAU = Math.PI * 2;
  const WORLD = 2600;
  const RUN_DURATION = 300;
  const BOSS_TIME = 180;
  const SAVE_KEY = 'duskbound.save.v1';

  const heroes = {
    ranger: {
      name: 'Странник', trait: 'Сбалансированный', maxHp: 100, speed: 182, damage: 17,
      cooldown: 0.68, projectiles: 1, magnet: 88, color: '#e8d7ad', projectile: 'knife'
    },
    witch: {
      name: 'Пепельная ведьма', trait: 'Урон и взрывы', maxHp: 84, speed: 178, damage: 21,
      cooldown: 0.76, projectiles: 1, magnet: 96, color: '#f3a45d', projectile: 'fire', splash: 30
    },
    guardian: {
      name: 'Костяной страж', trait: 'Здоровье и охрана', maxHp: 138, speed: 158, damage: 15,
      cooldown: 0.73, projectiles: 1, magnet: 82, color: '#d3ddce', projectile: 'bone', orbit: 1
    }
  };

  const defaults = {
    bestTime: 0, bestKills: 0, wins: 0, runs: 0, totalKills: 0,
    selectedHero: 'ranger', sound: true, haptics: true
  };
  let save = { ...defaults };
  try {
    const stored = JSON.parse(localStorage.getItem(SAVE_KEY) || '{}');
    save = { ...defaults, ...stored };
    if (!heroes[save.selectedHero]) save.selectedHero = 'ranger';
  } catch (_) { /* localStorage может быть недоступен в приватном режиме */ }

  const persist = () => {
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(save)); } catch (_) { /* игра продолжает работать */ }
  };

  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const rand = (min, max) => min + Math.random() * (max - min);
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const formatTime = (seconds) => {
    const s = Math.max(0, Math.ceil(seconds));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  const hash = (x, y) => {
    let n = (x * 374761393 + y * 668265263) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  let seed = 73129;
  const seeded = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return (seed >>> 0) / 4294967296;
  };

  let W = 0;
  let H = 0;
  let DPR = 1;
  let mode = 'menu';
  let game = null;
  let selectedHero = save.selectedHero;
  let lastFrame = 0;
  let uiClock = 0;
  let toastTimer = 0;
  let waveTimer = 0;
  let installPrompt = null;
  const keys = new Set();
  const pointer = { active: false, id: null, originX: 0, originY: 0, x: 0, y: 0, dx: 0, dy: 0 };

  // ---------- Интерфейс ----------
  function updateMenu() {
    $('bestTime').textContent = formatTime(save.bestTime);
    $('bestKills').textContent = save.bestKills.toLocaleString('ru-RU');
    $('wins').textContent = save.wins.toLocaleString('ru-RU');
    $('soundToggle').checked = save.sound;
    $('hapticsToggle').checked = save.haptics;
    document.querySelectorAll('.hero-card').forEach((card) => {
      const active = card.dataset.hero === selectedHero;
      card.classList.toggle('selected', active);
      card.setAttribute('aria-checked', String(active));
    });
    $('heroTrait').textContent = heroes[selectedHero].trait;
    $('settingsButton').querySelector('use').setAttribute('href', save.sound ? '#i-sound' : '#i-mute');
  }

  function selectHero(id) {
    if (!heroes[id]) return;
    selectedHero = id;
    save.selectedHero = id;
    persist();
    updateMenu();
    tone(420, 0.05, 'sine', 0.018, 520);
  }

  function hideModals() {
    ['levelUp', 'pauseModal', 'resultModal', 'helpModal', 'settingsModal', 'installModal'].forEach((id) => { $(id).hidden = true; });
  }

  function showMenu() {
    mode = 'menu';
    game = null;
    pointer.active = false;
    keys.clear();
    hideModals();
    $('menuScreen').hidden = false;
    $('gameScreen').hidden = true;
    $('joystick').hidden = true;
    $('bossBar').hidden = true;
    updateMenu();
  }

  function toast(message, duration = 2200) {
    const el = $('toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), duration);
  }

  function openModal(id) {
    hideModals();
    $(id).hidden = false;
  }

  // ---------- Звук и отклик ----------
  let audio = null;
  let master = null;
  let lastShotSound = 0;
  let lastHitSound = 0;

  function ensureAudio() {
    if (!save.sound) return;
    try {
      if (!audio) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        audio = new AudioCtx();
        master = audio.createGain();
        master.gain.value = 0.7;
        master.connect(audio.destination);
      }
      if (audio.state === 'suspended') audio.resume().catch(() => {});
    } catch (_) { /* звук необязателен */ }
  }

  function tone(freq, duration, type = 'sine', volume = 0.025, endFreq = null, delay = 0) {
    if (!save.sound || !audio || !master) return;
    try {
      const now = audio.currentTime + delay;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      if (endFreq) osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + duration);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(volume, now + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(master);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    } catch (_) { /* игнорируем ошибки аудиоконтекста */ }
  }

  function sfx(name) {
    if (!save.sound) return;
    const now = performance.now();
    if (name === 'shoot' && now - lastShotSound < 75) return;
    if (name === 'hit' && now - lastHitSound < 55) return;
    if (name === 'shoot') lastShotSound = now;
    if (name === 'hit') lastHitSound = now;
    if (name === 'shoot') tone(260, 0.055, 'triangle', 0.012, 110);
    if (name === 'hit') tone(110, 0.035, 'square', 0.008, 65);
    if (name === 'pickup') tone(720, 0.055, 'sine', 0.014, 980);
    if (name === 'hurt') tone(92, 0.2, 'sawtooth', 0.045, 42);
    if (name === 'level') {
      tone(392, 0.14, 'sine', 0.03, 392);
      tone(494, 0.14, 'sine', 0.03, 494, 0.09);
      tone(659, 0.22, 'sine', 0.035, 659, 0.18);
    }
    if (name === 'heal') {
      tone(440, 0.12, 'sine', 0.025, 660);
      tone(660, 0.16, 'sine', 0.02, 880, 0.08);
    }
    if (name === 'boss') {
      tone(55, 0.7, 'sawtooth', 0.05, 35);
      tone(82, 0.6, 'triangle', 0.025, 45, 0.12);
    }
    if (name === 'win') {
      [392, 494, 587, 784].forEach((f, i) => tone(f, 0.35, 'triangle', 0.03, f, i * 0.13));
    }
    if (name === 'lose') {
      tone(220, 0.4, 'triangle', 0.035, 110);
      tone(147, 0.6, 'sine', 0.03, 73, 0.22);
    }
  }

  function haptic(pattern) {
    if (save.haptics && navigator.vibrate) {
      try { navigator.vibrate(pattern); } catch (_) { /* не поддерживается */ }
    }
  }

  // ---------- Подготовка мира ----------
  function resize() {
    const rect = $('app').getBoundingClientRect();
    W = Math.max(1, rect.width);
    H = Math.max(1, rect.height);
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }
  window.addEventListener('resize', resize, { passive: true });
  window.addEventListener('orientationchange', () => setTimeout(resize, 120), { passive: true });

  const decorations = [];
  const groundPatches = [];
  function buildWorld() {
    decorations.length = 0;
    groundPatches.length = 0;
    seed = 73129;
    for (let i = 0; i < 470; i++) {
      const x = 30 + seeded() * (WORLD - 60);
      const y = 30 + seeded() * (WORLD - 60);
      const r = seeded();
      const type = r < 0.21 ? 'tree' : r < 0.28 ? 'grave' : r < 0.38 ? 'rock' : r < 0.47 ? 'stump' : 'grass';
      decorations.push({ x, y, type, scale: 0.7 + seeded() * 0.8, variant: Math.floor(seeded() * 4), rotation: seeded() * TAU });
    }
    for (let i = 0; i < 210; i++) {
      groundPatches.push({ x: seeded() * WORLD, y: seeded() * WORLD, rx: 30 + seeded() * 120, ry: 15 + seeded() * 55, shade: seeded() });
    }
    // Дополнительное кольцо деревьев ограничивает арену.
    for (let i = 0; i < 120; i++) {
      const a = (i / 120) * TAU;
      const radius = WORLD / 2 + rand(-45, 45);
      decorations.push({ x: WORLD / 2 + Math.cos(a) * radius, y: WORLD / 2 + Math.sin(a) * radius, type: 'tree', scale: 1.25 + seeded() * 0.6, variant: i % 4, rotation: 0 });
    }
  }

  // ---------- Игровой цикл ----------
  function startGame() {
    ensureAudio();
    hideModals();
    const hero = heroes[selectedHero];
    game = {
      hero: selectedHero,
      elapsed: 0,
      kills: 0,
      souls: 0,
      wave: 1,
      spawnTimer: 0.35,
      attackTimer: 0.25,
      novaTimer: 4,
      orbitAngle: 0,
      shake: 0,
      bossSpawned: false,
      bossDefeated: false,
      nextWaveAt: 30,
      player: {
        x: WORLD / 2, y: WORLD / 2, hp: hero.maxHp, maxHp: hero.maxHp,
        speed: hero.speed, damage: hero.damage, cooldown: hero.cooldown,
        projectiles: hero.projectiles, magnet: hero.magnet, pierce: 0,
        regen: 0, armor: 0, orbit: hero.orbit || 0, nova: 0, splash: hero.splash || 0,
        level: 1, xp: 0, xpNext: 7, invuln: 0, facing: -Math.PI / 2,
        moving: false, walkTime: 0, upgrades: {}
      },
      camera: { x: WORLD / 2, y: WORLD / 2 },
      enemies: [], projectiles: [], gems: [], hearts: [], particles: [], texts: [], rings: []
    };
    const p = game.player;
    mode = 'playing';
    $('menuScreen').hidden = true;
    $('gameScreen').hidden = false;
    $('bossBar').hidden = true;
    $('moveHint').style.opacity = '1';
    $('joystick').hidden = true;
    $('damageFlash').classList.remove('hit');
    pointer.active = false;
    pointer.dx = pointer.dy = 0;
    keys.clear();
    // Небольшая стартовая группа сразу показывает игроку, как устроена охота.
    for (let i = 0; i < 6; i++) {
      spawnEnemy(i === 4 ? 'bat' : 'ghoul');
      const enemy = game.enemies[game.enemies.length - 1];
      const angle = (i / 6) * TAU + rand(-0.25, 0.25);
      const radius = rand(240, 390);
      enemy.x = clamp(p.x + Math.cos(angle) * radius, 45, WORLD - 45);
      enemy.y = clamp(p.y + Math.sin(angle) * radius, 45, WORLD - 45);
      enemy.spawn = 0;
    }
    updateHUD(true);
    showWave('ВОЛНА I', 'ОХОТА НАЧИНАЕТСЯ');
    tone(196, 0.25, 'triangle', 0.025, 294);
    setTimeout(() => { if (mode === 'playing') $('moveHint').style.opacity = '0'; }, 6500);
  }

  function showWave(title, subtitle = 'ТЬМА СГУЩАЕТСЯ') {
    const el = $('waveBanner');
    el.querySelector('small').textContent = subtitle;
    el.querySelector('strong').textContent = title;
    el.classList.add('show');
    clearTimeout(waveTimer);
    waveTimer = setTimeout(() => el.classList.remove('show'), 2100);
  }

  function spawnEnemy(forceType = null) {
    if (!game || game.enemies.length >= 145) return;
    const p = game.player;
    const margin = 70;
    const spawnRadius = Math.max(W, H) * 0.62 + 80;
    let x;
    let y;
    for (let attempt = 0; attempt < 8; attempt++) {
      const angle = Math.random() * TAU;
      x = clamp(p.x + Math.cos(angle) * spawnRadius, margin, WORLD - margin);
      y = clamp(p.y + Math.sin(angle) * spawnRadius, margin, WORLD - margin);
      const sx = x - game.camera.x + W / 2;
      const sy = y - game.camera.y + H / 2;
      if (sx < -60 || sx > W + 60 || sy < -60 || sy > H + 60) break;
    }
    const t = game.elapsed;
    let type = forceType;
    if (!type) {
      const r = Math.random();
      if (t > 85 && r < 0.13) type = 'wraith';
      else if (t > 45 && r < 0.3) type = 'brute';
      else if (t > 18 && r < 0.57) type = 'bat';
      else type = 'ghoul';
    }
    const scale = 1 + t / 210;
    const stats = {
      ghoul: { hp: 20 * scale, speed: rand(34, 46) + t * 0.055, radius: 12, damage: 9, xp: 1, color: '#77917a' },
      bat: { hp: 13 * scale, speed: rand(62, 78) + t * 0.07, radius: 9, damage: 7, xp: 1, color: '#9b82ad' },
      brute: { hp: 78 * scale, speed: rand(24, 31) + t * 0.035, radius: 19, damage: 17, xp: 4, color: '#a66554' },
      wraith: { hp: 38 * scale, speed: rand(43, 55) + t * 0.05, radius: 13, damage: 12, xp: 2, color: '#73aaa8' },
      boss: { hp: 2450, speed: 25, radius: 35, damage: 25, xp: 45, color: '#b65b4d' }
    }[type];
    game.enemies.push({
      type, x, y, ...stats, maxHp: stats.hp, flash: 0, orbitHit: 0,
      phase: Math.random() * TAU, dead: false, hitBy: new Set(), spawn: 0.45
    });
    if (type === 'boss') {
      game.bossSpawned = true;
      $('bossBar').hidden = false;
      $('bossFill').style.width = '100%';
      showWave('ХРАНИТЕЛЬ ПУСТОШИ', 'ОСОБЫЙ ПРОТИВНИК');
      sfx('boss');
      haptic([40, 50, 80]);
    }
  }

  function addParticles(x, y, color, count = 8, speed = 90, size = 2.4) {
    if (!game) return;
    for (let i = 0; i < count; i++) {
      const a = Math.random() * TAU;
      const s = rand(speed * 0.25, speed);
      const life = rand(0.25, 0.7);
      game.particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life, max: life, size: rand(size * 0.5, size), color });
    }
    if (game.particles.length > 320) game.particles.splice(0, game.particles.length - 320);
  }

  function addText(x, y, text, color = '#f2ead7', size = 13) {
    if (!game) return;
    game.texts.push({ x, y, text, color, size, life: 0.85, max: 0.85 });
  }

  function addRing(x, y, radius, color, life = 0.4) {
    game.rings.push({ x, y, radius, color, life, max: life });
  }

  function nearestEnemy(maxRange = 650) {
    let best = null;
    let bestDist = maxRange * maxRange;
    for (const e of game.enemies) {
      if (e.dead) continue;
      const dx = e.x - game.player.x;
      const dy = e.y - game.player.y;
      const d = dx * dx + dy * dy;
      if (d < bestDist) { bestDist = d; best = e; }
    }
    return best;
  }

  function shoot() {
    const p = game.player;
    const target = nearestEnemy();
    if (!target) return false;
    const baseAngle = Math.atan2(target.y - p.y, target.x - p.x);
    p.facing = baseAngle;
    const count = p.projectiles;
    for (let i = 0; i < count; i++) {
      const spread = count === 1 ? 0 : (i - (count - 1) / 2) * 0.13;
      const angle = baseAngle + spread + rand(-0.018, 0.018);
      const speed = game.hero === 'witch' ? 470 : 620;
      game.projectiles.push({
        x: p.x + Math.cos(angle) * 18, y: p.y + Math.sin(angle) * 18,
        vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
        damage: p.damage, radius: game.hero === 'witch' ? 6 : 4,
        pierce: p.pierce, life: 1.45, type: heroes[game.hero].projectile,
        splash: p.splash, hit: new Set(), angle
      });
    }
    addParticles(p.x + Math.cos(baseAngle) * 20, p.y + Math.sin(baseAngle) * 20, heroes[game.hero].color, 3, 45, 1.7);
    sfx('shoot');
    return true;
  }

  function damageEnemy(enemy, amount, knockback = 0) {
    if (enemy.dead) return;
    enemy.hp -= amount;
    enemy.flash = 0.11;
    if (knockback > 0) {
      const a = Math.atan2(enemy.y - game.player.y, enemy.x - game.player.x);
      enemy.x += Math.cos(a) * knockback;
      enemy.y += Math.sin(a) * knockback;
    }
    if (enemy.hp <= 0) killEnemy(enemy);
    else sfx('hit');
  }

  function killEnemy(enemy) {
    if (enemy.dead) return;
    enemy.dead = true;
    game.kills++;
    addParticles(enemy.x, enemy.y, enemy.color, enemy.type === 'boss' ? 45 : enemy.type === 'brute' ? 16 : 8, enemy.type === 'boss' ? 210 : 105, enemy.type === 'boss' ? 4 : 2.5);
    addRing(enemy.x, enemy.y, enemy.type === 'boss' ? 120 : 22, enemy.type === 'boss' ? '#e7855d' : enemy.color, 0.45);
    game.gems.push({ x: enemy.x, y: enemy.y, value: enemy.xp, phase: Math.random() * TAU, life: 0 });
    if (Math.random() < (enemy.type === 'boss' ? 1 : 0.045) && game.player.hp < game.player.maxHp) {
      game.hearts.push({ x: enemy.x + rand(-12, 12), y: enemy.y + rand(-12, 12), phase: Math.random() * TAU, life: 0 });
    }
    if (enemy.type === 'boss') {
      game.bossDefeated = true;
      $('bossBar').hidden = true;
      game.shake = 13;
      showWave('ХРАНИТЕЛЬ ПОВЕРЖЕН', 'НОЧЬ СТИХАЕТ');
      addText(enemy.x, enemy.y - 45, 'ХРАНИТЕЛЬ ПОВЕРЖЕН', '#ffc071', 17);
      haptic([60, 40, 120]);
    }
  }

  function hurtPlayer(amount) {
    const p = game.player;
    if (p.invuln > 0 || mode !== 'playing') return;
    const dealt = Math.max(1, Math.round(amount * (1 - p.armor)));
    p.hp -= dealt;
    p.invuln = 0.78;
    game.shake = 9;
    $('damageFlash').classList.remove('hit');
    void $('damageFlash').offsetWidth;
    $('damageFlash').classList.add('hit');
    addText(p.x, p.y - 30, `−${dealt}`, '#f18a76', 15);
    addParticles(p.x, p.y, '#d95d4f', 11, 120, 2.6);
    sfx('hurt');
    haptic(45);
    if (p.hp <= 0) {
      p.hp = 0;
      endGame(false);
    }
  }

  const upgradePool = [
    { id: 'damage', name: 'Заточка', desc: '+25% урона всех атак', icon: 'sword', max: 8, apply: (p) => { p.damage *= 1.25; } },
    { id: 'haste', name: 'Быстрые руки', desc: '+18% скорости атаки', icon: 'bolt', max: 7, apply: (p) => { p.cooldown *= 0.84; } },
    { id: 'multishot', name: 'Двойной клинок', desc: '+1 снаряд за атаку', icon: 'sword', max: 4, apply: (p) => { p.projectiles++; } },
    { id: 'speed', name: 'Лёгкий шаг', desc: '+12% скорости движения', icon: 'boot', max: 6, apply: (p) => { p.speed *= 1.12; } },
    { id: 'vitality', name: 'Крепкое сердце', desc: '+25 макс. HP и лечение', icon: 'heart', max: 7, apply: (p) => { p.maxHp += 25; p.hp = Math.min(p.maxHp, p.hp + 35); } },
    { id: 'magnet', name: 'Магнит душ', desc: '+45% радиуса сбора душ', icon: 'magnet', max: 5, apply: (p) => { p.magnet *= 1.45; } },
    { id: 'pierce', name: 'Призральное лезвие', desc: 'Снаряды пробивают +1 врага', icon: 'sword', max: 4, apply: (p) => { p.pierce++; } },
    { id: 'orbit', name: 'Хранитель', desc: '+1 вращающийся клинок', icon: 'orbit', max: 5, apply: (p) => { p.orbit++; } },
    { id: 'regen', name: 'Исцеление', desc: '+0,7 HP каждую секунду', icon: 'heart', max: 5, apply: (p) => { p.regen += 0.7; } },
    { id: 'nova', name: 'Круг пепла', desc: 'Периодический удар по Nearby', icon: 'flame', max: 5, apply: (p) => { p.nova++; } },
    { id: 'armor', name: 'Каменная кожа', desc: '−12% входящего урона', icon: 'shield', max: 5, apply: (p) => { p.armor = Math.min(0.6, p.armor + 0.12); } }
  ];

  function levelUp() {
    const p = game.player;
    p.xp -= p.xpNext;
    p.level++;
    p.xpNext = Math.floor(6 + p.level * 4 + Math.pow(p.level, 1.28) * 1.4);
    mode = 'levelup';
    const available = upgradePool.filter((u) => (p.upgrades[u.id] || 0) < u.max);
    const choices = [];
    while (choices.length < 3 && available.length) {
      const index = Math.floor(Math.random() * available.length);
      choices.push(available.splice(index, 1)[0]);
    }
    $('newLevel').textContent = p.level;
    $('upgradeChoices').innerHTML = choices.map((u) => `
      <button class="upgrade-card" data-upgrade="${u.id}">
        <span class="upgrade-icon"><svg><use href="#i-${u.icon}"/></svg></span>
        <span class="upgrade-copy"><strong>${u.name}</strong><small>${u.desc}</small></span>
        <span class="upgrade-level">${(p.upgrades[u.id] || 0) + 1}/${u.max}</span>
      </button>`).join('');
    $('upgradeChoices').querySelectorAll('[data-upgrade]').forEach((button) => {
      button.addEventListener('click', () => chooseUpgrade(button.dataset.upgrade), { once: true });
    });
    openModal('levelUp');
    sfx('level');
    haptic([25, 35, 25]);
  }

  function chooseUpgrade(id) {
    if (mode !== 'levelup' || !game) return;
    const upgrade = upgradePool.find((u) => u.id === id);
    if (!upgrade) return;
    const p = game.player;
    upgrade.apply(p);
    p.upgrades[id] = (p.upgrades[id] || 0) + 1;
    addRing(p.x, p.y, 90, '#72d8d0', 0.65);
    addParticles(p.x, p.y, '#9be8dc', 22, 130, 2.6);
    addText(p.x, p.y - 42, upgrade.name.toUpperCase(), '#9be8dc', 13);
    tone(520, 0.12, 'sine', 0.025, 780);
    $('levelUp').hidden = true;
    if (p.xp >= p.xpNext) {
      levelUp();
    } else {
      mode = 'playing';
      lastFrame = performance.now();
    }
    updateHUD(true);
  }

  function togglePause() {
    if (mode === 'playing') {
      mode = 'paused';
      pointer.active = false;
      pointer.dx = pointer.dy = 0;
      $('joystick').hidden = true;
      $('pauseSummary').textContent = `${formatTime(game.elapsed)} · ${game.kills} повержено`;
      openModal('pauseModal');
    } else if (mode === 'paused') {
      resumeGame();
    }
  }

  function resumeGame() {
    if (!game) return;
    hideModals();
    mode = 'playing';
    lastFrame = performance.now();
    ensureAudio();
  }

  function endGame(victory) {
    if (!game || mode === 'over') return;
    mode = 'over';
    pointer.active = false;
    pointer.dx = pointer.dy = 0;
    $('joystick').hidden = true;
    $('bossBar').hidden = true;
    const previousBestTime = save.bestTime;
    const previousBestKills = save.bestKills;
    save.runs++;
    save.totalKills += game.kills;
    save.bestTime = Math.max(save.bestTime, game.elapsed);
    save.bestKills = Math.max(save.bestKills, game.kills);
    if (victory) save.wins++;
    persist();
    $('resultEmblem').classList.toggle('defeat', !victory);
    $('resultEmblem').querySelector('use').setAttribute('href', victory ? '#i-crown' : '#i-skull');
    $('resultEyebrow').textContent = victory ? 'РАССВЕТ НАСТУПИЛ' : 'НОЧЬ ОКАЗАЛАСЬ СИЛЬНЕЕ';
    $('resultTitle').textContent = victory ? 'ТЫ ВЫЖИЛ' : 'ОХОТА ОКОНЧЕНА';
    $('resultSubtitle').textContent = victory ? 'Пустоши запомнят твоё имя.' : 'Собери души — и вернись сильнее.';
    $('resultTime').textContent = formatTime(game.elapsed);
    $('resultKills').textContent = game.kills.toLocaleString('ru-RU');
    $('resultLevel').textContent = game.player.level;
    $('resultSouls').textContent = game.souls.toLocaleString('ru-RU');
    $('newRecord').hidden = !(game.elapsed > previousBestTime + 0.5 || game.kills > previousBestKills);
    openModal('resultModal');
    sfx(victory ? 'win' : 'lose');
    haptic(victory ? [40, 40, 40, 40, 100] : [80, 50, 120]);
    updateMenu();
  }

  // ---------- Обновление ----------
  function update(dt) {
    if (!game || mode !== 'playing') return;
    const p = game.player;
    game.elapsed += dt;
    game.shake = Math.max(0, game.shake - dt * 28);
    p.invuln = Math.max(0, p.invuln - dt);
    if (p.regen > 0 && p.hp < p.maxHp) p.hp = Math.min(p.maxHp, p.hp + p.regen * dt);

    let dx = 0;
    let dy = 0;
    if (keys.has('KeyW') || keys.has('ArrowUp')) dy -= 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) dy += 1;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) dx -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) dx += 1;
    if (dx === 0 && dy === 0 && pointer.active) {
      dx = pointer.dx;
      dy = pointer.dy;
    }
    const length = Math.hypot(dx, dy);
    p.moving = length > 0.08;
    if (p.moving) {
      if (length > 1) { dx /= length; dy /= length; }
      p.x = clamp(p.x + dx * p.speed * dt, 35, WORLD - 35);
      p.y = clamp(p.y + dy * p.speed * dt, 35, WORLD - 35);
      p.facing = Math.atan2(dy, dx);
      p.walkTime += dt * 9;
      $('moveHint').style.opacity = '0';
    }
    game.camera.x = p.x;
    game.camera.y = p.y;

    if (game.elapsed >= game.nextWaveAt) {
      game.wave++;
      game.nextWaveAt += 30;
      showWave(`ВОЛНА ${roman(game.wave)}`);
    }
    if (!game.bossSpawned && game.elapsed >= BOSS_TIME) spawnEnemy('boss');

    game.spawnTimer -= dt;
    if (game.spawnTimer <= 0) {
      const pressure = Math.min(4, 1 + Math.floor(game.elapsed / 50));
      for (let i = 0; i < pressure; i++) spawnEnemy();
      game.spawnTimer = Math.max(0.18, 0.92 - game.elapsed * 0.0024) * rand(0.82, 1.15);
    }

    game.attackTimer -= dt;
    if (game.attackTimer <= 0) {
      if (shoot()) game.attackTimer = p.cooldown;
      else game.attackTimer = 0.08;
    }

    game.orbitAngle += dt * 2.65;
    for (let i = 0; i < p.orbit; i++) {
      const a = game.orbitAngle + (i / p.orbit) * TAU;
      const ox = p.x + Math.cos(a) * 57;
      const oy = p.y + Math.sin(a) * 57;
      for (const e of game.enemies) {
        if (e.dead || e.orbitHit > 0) continue;
        if (Math.hypot(e.x - ox, e.y - oy) < e.radius + 13) {
          damageEnemy(e, p.damage * 0.72, 5);
          e.orbitHit = 0.42;
        }
      }
    }

    if (p.nova > 0) {
      game.novaTimer -= dt;
      if (game.novaTimer <= 0) {
        game.novaTimer = Math.max(1.8, 4.8 - p.nova * 0.38);
        const radius = 95 + p.nova * 22;
        addRing(p.x, p.y, radius, '#f2a34b', 0.55);
        addParticles(p.x, p.y, '#f2a34b', 26, radius * 1.7, 2.8);
        game.shake = Math.max(game.shake, 4);
        for (const e of game.enemies) {
          if (!e.dead && Math.hypot(e.x - p.x, e.y - p.y) < radius + e.radius) damageEnemy(e, 20 + p.nova * 13, 15);
        }
        sfx('boss');
      }
    }

    for (const e of game.enemies) {
      if (e.dead) continue;
      e.flash = Math.max(0, e.flash - dt);
      e.orbitHit = Math.max(0, e.orbitHit - dt);
      e.spawn = Math.max(0, e.spawn - dt);
      e.phase += dt * (e.type === 'bat' ? 8 : 3);
      const dxp = p.x - e.x;
      const dyp = p.y - e.y;
      const d = Math.hypot(dxp, dyp) || 1;
      let sway = 0;
      if (e.type === 'bat') sway = Math.sin(e.phase * 0.7) * 0.5;
      if (e.type === 'wraith') sway = Math.sin(e.phase * 0.5) * 0.34;
      const nx = dxp / d;
      const ny = dyp / d;
      e.x += (nx - ny * sway) * e.speed * dt;
      e.y += (ny + nx * sway) * e.speed * dt;
      if (d < e.radius + 14) hurtPlayer(e.damage);
      if (mode !== 'playing') return;
    }
    game.enemies = game.enemies.filter((e) => !e.dead && Math.abs(e.x - p.x) < Math.max(W, H) && Math.abs(e.y - p.y) < Math.max(W, H));

    for (const projectile of game.projectiles) {
      projectile.x += projectile.vx * dt;
      projectile.y += projectile.vy * dt;
      projectile.life -= dt;
      for (const e of game.enemies) {
        if (e.dead || projectile.hit.has(e)) continue;
        if (Math.hypot(e.x - projectile.x, e.y - projectile.y) < e.radius + projectile.radius) {
          projectile.hit.add(e);
          damageEnemy(e, projectile.damage, 3);
          if (projectile.splash > 0) {
            addRing(projectile.x, projectile.y, projectile.splash, '#f2a34b', 0.28);
            addParticles(projectile.x, projectile.y, '#f2a34b', 9, 90, 2);
            for (const other of game.enemies) {
              if (other !== e && !other.dead && Math.hypot(other.x - projectile.x, other.y - projectile.y) < projectile.splash + other.radius) {
                damageEnemy(other, projectile.damage * 0.45, 0);
              }
            }
          } else {
            addParticles(projectile.x, projectile.y, heroes[game.hero].color, 4, 65, 1.8);
          }
          if (projectile.pierce <= 0) { projectile.life = 0; break; }
          projectile.pierce--;
        }
      }
    }
    game.projectiles = game.projectiles.filter((pr) => pr.life > 0 && pr.x > 0 && pr.y > 0 && pr.x < WORLD && pr.y < WORLD);

    for (const gem of game.gems) {
      gem.life += dt;
      gem.phase += dt * 3;
      const d = Math.hypot(p.x - gem.x, p.y - gem.y);
      if (d < p.magnet) {
        const pull = 190 + (p.magnet - d) * 5;
        gem.x += ((p.x - gem.x) / (d || 1)) * pull * dt;
        gem.y += ((p.y - gem.y) / (d || 1)) * pull * dt;
      }
      if (d < 19) {
        gem.life = -999;
        p.xp += gem.value;
        game.souls += gem.value;
        addParticles(gem.x, gem.y, '#72d8d0', 4, 45, 1.6);
        sfx('pickup');
        if (p.xp >= p.xpNext) { levelUp(); return; }
      }
    }
    game.gems = game.gems.filter((gem) => gem.life >= 0 && gem.life < 45);

    for (const heart of game.hearts) {
      heart.life += dt;
      heart.phase += dt * 3;
      const d = Math.hypot(p.x - heart.x, p.y - heart.y);
      if (d < p.magnet * 0.8) {
        heart.x += ((p.x - heart.x) / (d || 1)) * 170 * dt;
        heart.y += ((p.y - heart.y) / (d || 1)) * 170 * dt;
      }
      if (d < 21) {
        heart.life = -999;
        p.hp = Math.min(p.maxHp, p.hp + 22);
        addText(p.x, p.y - 30, '+22 HP', '#8ed6a2', 13);
        addParticles(heart.x, heart.y, '#d95d4f', 10, 75, 2);
        sfx('heal');
      }
    }
    game.hearts = game.hearts.filter((heart) => heart.life >= 0 && heart.life < 35);

    for (const particle of game.particles) {
      particle.x += particle.vx * dt;
      particle.y += particle.vy * dt;
      particle.vx *= Math.pow(0.06, dt);
      particle.vy *= Math.pow(0.06, dt);
      particle.life -= dt;
    }
    game.particles = game.particles.filter((particle) => particle.life > 0);
    for (const text of game.texts) { text.y -= dt * 25; text.life -= dt; }
    game.texts = game.texts.filter((text) => text.life > 0);
    for (const ring of game.rings) ring.life -= dt;
    game.rings = game.rings.filter((ring) => ring.life > 0);

    if (game.elapsed >= RUN_DURATION && mode === 'playing') endGame(true);
    uiClock += dt;
    if (uiClock > 0.08) { updateHUD(); uiClock = 0; }
  }

  function roman(num) {
    const values = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
    let result = '';
    for (const [value, symbol] of values) {
      while (num >= value) { result += symbol; num -= value; }
    }
    return result;
  }

  function updateHUD(force = false) {
    if (!game) return;
    const p = game.player;
    $('healthFill').style.width = `${clamp(p.hp / p.maxHp * 100, 0, 100)}%`;
    $('healthText').textContent = `${Math.ceil(p.hp)} / ${p.maxHp}`;
    $('xpFill').style.width = `${clamp(p.xp / p.xpNext * 100, 0, 100)}%`;
    $('levelText').textContent = `УР. ${p.level}`;
    $('killsText').textContent = `${game.kills} ПОВЕРЖЕНО`;
    $('timerText').textContent = formatTime(RUN_DURATION - game.elapsed);
    $('waveText').textContent = `ВОЛНА ${roman(game.wave)}`;
    const boss = game.enemies.find((e) => e.type === 'boss' && !e.dead);
    if (boss) $('bossFill').style.width = `${clamp(boss.hp / boss.maxHp * 100, 0, 100)}%`;
  }

  // ---------- Отрисовка ----------
  function screenX(x) { return x - game.camera.x + W / 2; }
  function screenY(y) { return y - game.camera.y + H / 2; }
  function visible(x, y, margin = 100) {
    return x > game.camera.x - W / 2 - margin && x < game.camera.x + W / 2 + margin && y > game.camera.y - H / 2 - margin && y < game.camera.y + H / 2 + margin;
  }

  function drawGround() {
    ctx.fillStyle = '#10231f';
    ctx.fillRect(0, 0, W, H);
    const left = game.camera.x - W / 2;
    const top = game.camera.y - H / 2;
    for (const patch of groundPatches) {
      if (!visible(patch.x, patch.y, 150)) continue;
      ctx.fillStyle = patch.shade > 0.5 ? 'rgba(4, 15, 13, .2)' : 'rgba(56, 79, 59, .08)';
      ctx.beginPath();
      ctx.ellipse(screenX(patch.x), screenY(patch.y), patch.rx, patch.ry, 0, 0, TAU);
      ctx.fill();
    }
    const tile = 110;
    const x0 = Math.floor(left / tile) - 1;
    const x1 = Math.ceil((left + W) / tile) + 1;
    const y0 = Math.floor(top / tile) - 1;
    const y1 = Math.ceil((top + H) / tile) + 1;
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        const r = hash(gx, gy);
        const x = gx * tile + r * 80;
        const y = gy * tile + hash(gx + 9, gy - 4) * 80;
        ctx.strokeStyle = r > 0.5 ? 'rgba(104, 128, 91, .13)' : 'rgba(72, 108, 91, .12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(screenX(x), screenY(y));
        ctx.lineTo(screenX(x - 3), screenY(y - 7 - r * 5));
        ctx.moveTo(screenX(x), screenY(y));
        ctx.lineTo(screenX(x + 4), screenY(y - 6));
        ctx.stroke();
      }
    }
    // Тропа через центр арены.
    ctx.strokeStyle = 'rgba(116, 105, 74, .055)';
    ctx.lineWidth = 120;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(screenX(150), screenY(WORLD - 200));
    ctx.bezierCurveTo(screenX(850), screenY(1900), screenX(1750), screenY(700), screenX(WORLD - 150), screenY(150));
    ctx.stroke();
  }

  function drawDecoration(d) {
    const x = screenX(d.x);
    const y = screenY(d.y);
    const s = d.scale;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(s, s);
    if (d.type === 'tree') {
      ctx.fillStyle = 'rgba(0, 0, 0, .22)';
      ctx.beginPath(); ctx.ellipse(8, 6, 25, 9, 0, 0, TAU); ctx.fill();
      ctx.fillStyle = '#15241f';
      ctx.fillRect(-4, -22, 8, 29);
      const shades = ['#0b1b18', '#0d201b', '#10261f', '#0a1816'];
      ctx.fillStyle = shades[d.variant];
      for (let i = 0; i < 3; i++) {
        const yy = -74 + i * 20;
        const half = 17 + i * 9;
        ctx.beginPath();
        ctx.moveTo(0, yy - 20);
        ctx.lineTo(-half, yy + 25);
        ctx.lineTo(half, yy + 25);
        ctx.closePath();
        ctx.fill();
      }
    } else if (d.type === 'grave') {
      ctx.fillStyle = 'rgba(0, 0, 0, .22)';
      ctx.beginPath(); ctx.ellipse(3, 4, 15, 5, 0, 0, TAU); ctx.fill();
      ctx.rotate(d.rotation * 0.04);
      ctx.fillStyle = '#3b4c43';
      ctx.beginPath();
      ctx.moveTo(-8, 3); ctx.lineTo(-7, -17); ctx.quadraticCurveTo(0, -25, 7, -17); ctx.lineTo(8, 3); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = '#25372f'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(0, -14); ctx.lineTo(0, -4); ctx.moveTo(-4, -10); ctx.lineTo(4, -10); ctx.stroke();
    } else if (d.type === 'rock') {
      ctx.fillStyle = 'rgba(0, 0, 0, .2)';
      ctx.beginPath(); ctx.ellipse(2, 4, 14, 5, 0, 0, TAU); ctx.fill();
      ctx.fillStyle = '#35483e';
      ctx.beginPath(); ctx.moveTo(-12, 2); ctx.lineTo(-8, -8); ctx.lineTo(2, -12); ctx.lineTo(12, -4); ctx.lineTo(9, 4); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = 'rgba(139, 157, 134, .16)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(-7, -7); ctx.lineTo(2, -10); ctx.lineTo(7, -5); ctx.stroke();
    } else if (d.type === 'stump') {
      ctx.fillStyle = '#27362c';
      ctx.beginPath(); ctx.ellipse(0, 0, 10, 6, 0, 0, TAU); ctx.fill();
      ctx.fillStyle = '#4a4b34';
      ctx.beginPath(); ctx.ellipse(0, -4, 9, 5, 0, 0, TAU); ctx.fill();
      ctx.strokeStyle = '#2d3628'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(0, -4, 5, 2.5, 0, 0, TAU); ctx.stroke();
    } else {
      ctx.strokeStyle = 'rgba(91, 119, 83, .25)';
      ctx.lineWidth = 1.2;
      for (let i = 0; i < 4; i++) {
        ctx.beginPath();
        ctx.moveTo(i * 3 - 5, 2);
        ctx.quadraticCurveTo(i * 4 - 7, -4, i * 3 - 8, -8 - hash(d.variant, i) * 5);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawGems() {
    for (const gem of game.gems) {
      if (!visible(gem.x, gem.y, 30)) continue;
      const x = screenX(gem.x);
      const y = screenY(gem.y) + Math.sin(gem.phase) * 2;
      const pulse = 0.75 + Math.sin(gem.phase * 1.4) * 0.2;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(pulse, pulse);
      ctx.fillStyle = 'rgba(91, 211, 201, .12)';
      ctx.beginPath(); ctx.arc(0, 0, 10, 0, TAU); ctx.fill();
      ctx.fillStyle = gem.value >= 4 ? '#a4f2df' : '#68cfc7';
      ctx.strokeStyle = '#c4fff0';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(0, -6); ctx.lineTo(4.5, 0); ctx.lineTo(0, 6); ctx.lineTo(-4.5, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.restore();
    }
    for (const heart of game.hearts) {
      if (!visible(heart.x, heart.y, 30)) continue;
      const x = screenX(heart.x);
      const y = screenY(heart.y) + Math.sin(heart.phase) * 2;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(0.85 + Math.sin(heart.phase) * 0.08, 0.85 + Math.sin(heart.phase) * 0.08);
      ctx.fillStyle = 'rgba(217, 93, 79, .16)';
      ctx.beginPath(); ctx.arc(0, 0, 13, 0, TAU); ctx.fill();
      ctx.fillStyle = '#e37564';
      ctx.beginPath(); ctx.moveTo(0, 6); ctx.bezierCurveTo(-13, -2, -7, -10, 0, -4); ctx.bezierCurveTo(7, -10, 13, -2, 0, 6); ctx.fill();
      ctx.restore();
    }
  }

  function drawEnemy(e) {
    if (!visible(e.x, e.y, 70)) return;
    const x = screenX(e.x);
    const y = screenY(e.y);
    const angle = Math.atan2(game.player.y - e.y, game.player.x - e.x);
    const spawnScale = e.spawn > 0 ? 1 - e.spawn / 0.45 : 1;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(Math.max(0.1, spawnScale), Math.max(0.1, spawnScale));
    ctx.fillStyle = 'rgba(0, 0, 0, .28)';
    ctx.beginPath(); ctx.ellipse(1, e.radius * 0.65, e.radius * 1.05, e.radius * 0.38, 0, 0, TAU); ctx.fill();
    ctx.rotate(angle + Math.PI / 2);
    const flash = e.flash > 0;
    if (e.type === 'ghoul') {
      ctx.fillStyle = flash ? '#e9f2d8' : '#405c49';
      ctx.beginPath(); ctx.ellipse(0, 2, 10, 13, 0, 0, TAU); ctx.fill();
      ctx.fillStyle = flash ? '#ffffff' : '#789276';
      ctx.beginPath(); ctx.arc(0, -9, 7.5, 0, TAU); ctx.fill();
      ctx.strokeStyle = '#2c4235'; ctx.lineWidth = 4; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(-7, -1); ctx.lineTo(-13, 7); ctx.moveTo(7, -1); ctx.lineTo(13, 7); ctx.stroke();
      ctx.fillStyle = '#ef8b6e'; ctx.fillRect(-4, -11, 2, 2); ctx.fillRect(2, -11, 2, 2);
    } else if (e.type === 'bat') {
      const flap = Math.sin(e.phase) * 7;
      ctx.fillStyle = flash ? '#f2e8ff' : '#584764';
      ctx.beginPath(); ctx.moveTo(0, -3); ctx.lineTo(-17, -10 - flap); ctx.lineTo(-11, 2); ctx.lineTo(-16, 8); ctx.lineTo(0, 5); ctx.lineTo(16, 8); ctx.lineTo(11, 2); ctx.lineTo(17, -10 - flap); ctx.closePath(); ctx.fill();
      ctx.fillStyle = flash ? '#ffffff' : '#8d719b';
      ctx.beginPath(); ctx.ellipse(0, 0, 5, 8, 0, 0, TAU); ctx.fill();
      ctx.fillStyle = '#f0a17f'; ctx.fillRect(-3, -4, 1.5, 1.5); ctx.fillRect(1.5, -4, 1.5, 1.5);
    } else if (e.type === 'brute') {
      ctx.fillStyle = flash ? '#ffe7d5' : '#704a3e';
      ctx.beginPath(); ctx.ellipse(0, 2, 16, 18, 0, 0, TAU); ctx.fill();
      ctx.fillStyle = flash ? '#ffffff' : '#a66a55';
      ctx.beginPath(); ctx.arc(0, -12, 10, 0, TAU); ctx.fill();
      ctx.strokeStyle = '#4b332c'; ctx.lineWidth = 6;
      ctx.beginPath(); ctx.moveTo(-12, -3); ctx.lineTo(-20, 9); ctx.moveTo(12, -3); ctx.lineTo(20, 9); ctx.stroke();
      ctx.strokeStyle = '#d2bb92'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(-7, -19); ctx.lineTo(-12, -26); ctx.moveTo(7, -19); ctx.lineTo(12, -26); ctx.stroke();
      ctx.fillStyle = '#ffb06e'; ctx.fillRect(-5, -14, 3, 2); ctx.fillRect(2, -14, 3, 2);
    } else if (e.type === 'wraith') {
      ctx.globalAlpha = 0.78 + Math.sin(e.phase) * 0.12;
      ctx.fillStyle = flash ? '#ffffff' : '#426e6c';
      ctx.beginPath(); ctx.moveTo(0, -18); ctx.quadraticCurveTo(14, -5, 10, 13); ctx.lineTo(4, 7); ctx.lineTo(0, 17); ctx.lineTo(-4, 7); ctx.lineTo(-10, 13); ctx.quadraticCurveTo(-14, -5, 0, -18); ctx.fill();
      ctx.fillStyle = '#b4eee0'; ctx.fillRect(-4, -7, 2.5, 2); ctx.fillRect(1.5, -7, 2.5, 2);
      ctx.globalAlpha = 1;
    } else if (e.type === 'boss') {
      const pulse = 1 + Math.sin(e.phase * 2) * 0.025;
      ctx.scale(pulse, pulse);
      ctx.fillStyle = flash ? '#fff0df' : '#4b3530';
      ctx.beginPath(); ctx.ellipse(0, 3, 27, 30, 0, 0, TAU); ctx.fill();
      ctx.strokeStyle = '#8d6a52'; ctx.lineWidth = 7;
      ctx.beginPath(); ctx.moveTo(-17, -6); ctx.lineTo(-31, 13); ctx.moveTo(17, -6); ctx.lineTo(31, 13); ctx.stroke();
      ctx.fillStyle = flash ? '#ffffff' : '#9b7b61';
      ctx.beginPath(); ctx.arc(0, -20, 16, 0, TAU); ctx.fill();
      ctx.strokeStyle = '#d0b78e'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(-11, -30); ctx.quadraticCurveTo(-22, -46, -27, -34); ctx.moveTo(11, -30); ctx.quadraticCurveTo(22, -46, 27, -34); ctx.stroke();
      ctx.fillStyle = '#ff7458'; ctx.shadowColor = '#ff5b42'; ctx.shadowBlur = 10;
      ctx.fillRect(-8, -23, 5, 3); ctx.fillRect(3, -23, 5, 3);
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#d95d4f';
      ctx.beginPath(); ctx.moveTo(0, -8); ctx.lineTo(6, 2); ctx.lineTo(0, 10); ctx.lineTo(-6, 2); ctx.closePath(); ctx.fill();
    }
    ctx.restore();
    if (e.hp < e.maxHp && e.type !== 'boss') {
      const width = e.type === 'brute' ? 30 : 22;
      ctx.fillStyle = 'rgba(0, 0, 0, .55)';
      ctx.fillRect(x - width / 2, y - e.radius - 15, width, 3);
      ctx.fillStyle = '#c76a55';
      ctx.fillRect(x - width / 2, y - e.radius - 15, width * clamp(e.hp / e.maxHp, 0, 1), 3);
    }
  }

  function drawPlayer() {
    const p = game.player;
    const x = screenX(p.x);
    const y = screenY(p.y);
    const bob = p.moving ? Math.sin(p.walkTime) * 1.6 : Math.sin(performance.now() * 0.0025) * 0.7;
    ctx.save();
    // Свет фонаря.
    const glow = ctx.createRadialGradient(x, y, 8, x, y, 145);
    glow.addColorStop(0, 'rgba(242, 163, 75, .13)');
    glow.addColorStop(0.45, 'rgba(242, 163, 75, .045)');
    glow.addColorStop(1, 'rgba(242, 163, 75, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(x, y, 145, 0, TAU); ctx.fill();
    ctx.fillStyle = 'rgba(0, 0, 0, .36)';
    ctx.beginPath(); ctx.ellipse(x, y + 12, 15, 6, 0, 0, TAU); ctx.fill();
    ctx.translate(x, y + bob);
    if (p.invuln > 0 && Math.floor(p.invuln * 14) % 2 === 0) ctx.globalAlpha = 0.45;
    ctx.rotate(p.facing + Math.PI / 2);
    const hero = heroes[game.hero];
    if (game.hero === 'ranger') {
      ctx.fillStyle = '#263e32';
      ctx.beginPath(); ctx.moveTo(0, -15); ctx.quadraticCurveTo(14, -4, 12, 15); ctx.lineTo(-12, 15); ctx.quadraticCurveTo(-14, -4, 0, -15); ctx.fill();
      ctx.fillStyle = '#3e5943';
      ctx.beginPath(); ctx.arc(0, -10, 9, 0, TAU); ctx.fill();
      ctx.fillStyle = '#101b17'; ctx.beginPath(); ctx.ellipse(0, -8, 5.5, 6, 0, 0, TAU); ctx.fill();
      ctx.fillStyle = '#f2a34b'; ctx.fillRect(-3.3, -10, 1.7, 1.5); ctx.fillRect(1.6, -10, 1.7, 1.5);
      ctx.strokeStyle = '#b88b52'; ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.moveTo(-9, 1); ctx.lineTo(9, 1); ctx.stroke();
      ctx.strokeStyle = '#d9d4bd'; ctx.lineWidth = 2.4;
      ctx.beginPath(); ctx.moveTo(11, 4); ctx.lineTo(16, -20); ctx.stroke();
      ctx.strokeStyle = '#c49a5d'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(8, -2); ctx.lineTo(15, 1); ctx.stroke();
    } else if (game.hero === 'witch') {
      ctx.fillStyle = '#653d32';
      ctx.beginPath(); ctx.moveTo(0, -13); ctx.quadraticCurveTo(16, -2, 13, 16); ctx.lineTo(-13, 16); ctx.quadraticCurveTo(-16, -2, 0, -13); ctx.fill();
      ctx.fillStyle = '#d6b48b'; ctx.beginPath(); ctx.arc(0, -9, 7, 0, TAU); ctx.fill();
      ctx.fillStyle = '#35231f'; ctx.beginPath(); ctx.moveTo(-13, -12); ctx.lineTo(-3, -28); ctx.lineTo(7, -13); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = '#c89257'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(-10, -13); ctx.lineTo(10, -13); ctx.stroke();
      ctx.fillStyle = '#ffc071'; ctx.shadowColor = '#ff9e45'; ctx.shadowBlur = 8; ctx.beginPath(); ctx.arc(12, 0, 3.5, 0, TAU); ctx.fill(); ctx.shadowBlur = 0;
    } else {
      ctx.fillStyle = '#58645a';
      ctx.beginPath(); ctx.moveTo(0, -15); ctx.lineTo(14, -5); ctx.lineTo(12, 15); ctx.lineTo(-12, 15); ctx.lineTo(-14, -5); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#c0c8b4'; ctx.beginPath(); ctx.arc(0, -10, 8.5, 0, TAU); ctx.fill();
      ctx.fillStyle = '#39453d'; ctx.fillRect(-5, -12, 3, 3); ctx.fillRect(2, -12, 3, 3);
      ctx.strokeStyle = '#d6d9c4'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(-10, -2); ctx.lineTo(10, -2); ctx.moveTo(0, -2); ctx.lineTo(0, 10); ctx.stroke();
      ctx.fillStyle = '#768373'; ctx.beginPath(); ctx.arc(-13, 2, 6, 0, TAU); ctx.fill();
      ctx.strokeStyle = '#c6cdb9'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(-13, 2, 6, 0, TAU); ctx.stroke();
    }
    ctx.restore();

    for (let i = 0; i < p.orbit; i++) {
      const a = game.orbitAngle + (i / p.orbit) * TAU;
      const ox = x + Math.cos(a) * 57;
      const oy = y + Math.sin(a) * 57;
      ctx.save();
      ctx.translate(ox, oy);
      ctx.rotate(a + Math.PI / 2);
      ctx.fillStyle = 'rgba(226, 218, 184, .1)'; ctx.beginPath(); ctx.arc(0, 0, 14, 0, TAU); ctx.fill();
      ctx.strokeStyle = '#ded7b8'; ctx.lineWidth = 2.6;
      ctx.beginPath(); ctx.moveTo(0, -11); ctx.lineTo(4, -2); ctx.lineTo(0, 9); ctx.lineTo(-4, -2); ctx.closePath(); ctx.stroke();
      ctx.restore();
    }
  }

  function drawProjectiles() {
    for (const pr of game.projectiles) {
      if (!visible(pr.x, pr.y, 30)) continue;
      const x = screenX(pr.x);
      const y = screenY(pr.y);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(pr.angle);
      if (pr.type === 'fire') {
        ctx.fillStyle = 'rgba(242, 163, 75, .17)'; ctx.beginPath(); ctx.arc(0, 0, 12, 0, TAU); ctx.fill();
        ctx.fillStyle = '#ffc071'; ctx.shadowColor = '#ff8d3d'; ctx.shadowBlur = 10; ctx.beginPath(); ctx.arc(0, 0, 5, 0, TAU); ctx.fill(); ctx.shadowBlur = 0;
        ctx.fillStyle = '#fff0bd'; ctx.beginPath(); ctx.arc(1, 0, 2, 0, TAU); ctx.fill();
      } else if (pr.type === 'bone') {
        ctx.strokeStyle = '#d8ddc7'; ctx.lineWidth = 3.4; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(-10, 0); ctx.lineTo(8, 0); ctx.stroke();
        ctx.fillStyle = '#d8ddc7'; ctx.beginPath(); ctx.arc(-9, -2, 2.5, 0, TAU); ctx.arc(-9, 2, 2.5, 0, TAU); ctx.fill();
      } else {
        ctx.strokeStyle = 'rgba(242, 163, 75, .28)'; ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(-17, 0); ctx.lineTo(-2, 0); ctx.stroke();
        ctx.strokeStyle = '#e7e0c7'; ctx.lineWidth = 2.2; ctx.beginPath(); ctx.moveTo(-8, 0); ctx.lineTo(9, 0); ctx.stroke();
        ctx.strokeStyle = '#c49a5d'; ctx.lineWidth = 1.8; ctx.beginPath(); ctx.moveTo(-4, -4); ctx.lineTo(-4, 4); ctx.stroke();
      }
      ctx.restore();
    }
  }

  function drawEffects() {
    for (const ring of game.rings) {
      const progress = 1 - ring.life / ring.max;
      ctx.strokeStyle = ring.color;
      ctx.globalAlpha = (1 - progress) * 0.65;
      ctx.lineWidth = 2.5 * (1 - progress) + 0.5;
      ctx.beginPath(); ctx.arc(screenX(ring.x), screenY(ring.y), ring.radius * progress, 0, TAU); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    for (const particle of game.particles) {
      ctx.globalAlpha = clamp(particle.life / particle.max, 0, 1);
      ctx.fillStyle = particle.color;
      ctx.fillRect(screenX(particle.x) - particle.size / 2, screenY(particle.y) - particle.size / 2, particle.size, particle.size);
    }
    ctx.globalAlpha = 1;
    ctx.textAlign = 'center';
    for (const text of game.texts) {
      ctx.globalAlpha = clamp(text.life / text.max, 0, 1);
      ctx.fillStyle = text.color;
      ctx.font = `700 ${text.size}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      ctx.fillText(text.text, screenX(text.x), screenY(text.y));
    }
    ctx.globalAlpha = 1;
  }

  function drawBossPointer() {
    const boss = game.enemies.find((e) => e.type === 'boss' && !e.dead);
    if (!boss || visible(boss.x, boss.y, 0)) return;
    const bx = screenX(boss.x);
    const by = screenY(boss.y);
    const cx = W / 2;
    const cy = H / 2;
    const angle = Math.atan2(by - cy, bx - cx);
    const radiusX = W / 2 - 35;
    const radiusY = H / 2 - 110;
    const scale = Math.min(radiusX / Math.max(1, Math.abs(bx - cx)), radiusY / Math.max(1, Math.abs(by - cy)));
    const x = cx + (bx - cx) * scale;
    const y = cy + (by - cy) * scale;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.fillStyle = '#d97968';
    ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(-6, -6); ctx.lineTo(-6, 6); ctx.closePath(); ctx.fill();
    ctx.restore();
  }

  function render() {
    if (!game || $('gameScreen').hidden) return;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    drawGround();
    const shakeX = game.shake > 0 ? rand(-game.shake, game.shake) : 0;
    const shakeY = game.shake > 0 ? rand(-game.shake, game.shake) : 0;
    ctx.save();
    ctx.translate(shakeX, shakeY);
    for (const d of decorations) {
      if (visible(d.x, d.y, 120) && d.type !== 'tree') drawDecoration(d);
    }
    drawGems();
    const drawables = game.enemies.filter((e) => !e.dead && visible(e.x, e.y, 80)).map((e) => ({ y: e.y, draw: () => drawEnemy(e) }));
    drawables.push({ y: game.player.y, draw: drawPlayer });
    drawables.sort((a, b) => a.y - b.y);
    for (const item of drawables) item.draw();
    for (const d of decorations) {
      if (visible(d.x, d.y, 120) && d.type === 'tree' && d.y > game.player.y + 20) drawDecoration(d);
    }
    drawProjectiles();
    drawEffects();
    drawBossPointer();
    ctx.restore();
  }

  function frame(now) {
    const dt = Math.min(0.04, Math.max(0, (now - lastFrame) / 1000 || 0));
    lastFrame = now;
    if (mode === 'playing') update(dt);
    render();
    requestAnimationFrame(frame);
  }

  // ---------- Управление ----------
  function updatePointer(event) {
    const rect = $('gameScreen').getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    let dx = x - pointer.originX;
    let dy = y - pointer.originY;
    const length = Math.hypot(dx, dy);
    const max = 43;
    if (length > max) { dx = dx / length * max; dy = dy / length * max; }
    pointer.dx = dx / max;
    pointer.dy = dy / max;
    const joystick = $('joystick');
    joystick.style.left = `${pointer.originX}px`;
    joystick.style.top = `${pointer.originY}px`;
    joystick.querySelector('.joystick-knob').style.transform = `translate(${dx}px, ${dy}px)`;
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (mode !== 'playing' || pointer.active) return;
    event.preventDefault();
    ensureAudio();
    const rect = canvas.getBoundingClientRect();
    pointer.active = true;
    pointer.id = event.pointerId;
    pointer.originX = event.clientX - rect.left;
    pointer.originY = event.clientY - rect.top;
    pointer.dx = pointer.dy = 0;
    $('joystick').hidden = false;
    $('joystick').querySelector('.joystick-knob').style.transform = 'translate(0, 0)';
    updatePointer(event);
    canvas.setPointerCapture?.(event.pointerId);
  }, { passive: false });
  canvas.addEventListener('pointermove', (event) => {
    if (!pointer.active || event.pointerId !== pointer.id) return;
    event.preventDefault();
    updatePointer(event);
  }, { passive: false });
  const releasePointer = (event) => {
    if (event.pointerId !== pointer.id) return;
    pointer.active = false;
    pointer.id = null;
    pointer.dx = pointer.dy = 0;
    $('joystick').hidden = true;
  };
  canvas.addEventListener('pointerup', releasePointer);
  canvas.addEventListener('pointercancel', releasePointer);
  canvas.addEventListener('lostpointercapture', releasePointer);

  window.addEventListener('keydown', (event) => {
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(event.code)) event.preventDefault();
    keys.add(event.code);
    if (event.code === 'Escape') {
      if (mode === 'playing' || mode === 'paused') togglePause();
      else {
        const open = ['helpModal', 'settingsModal', 'installModal'].find((id) => !$(id).hidden);
        if (open) $(open).hidden = true;
      }
    }
    if (event.code === 'Enter' && mode === 'menu' && !document.querySelector('.modal-layer:not([hidden])')) startGame();
  });
  window.addEventListener('keyup', (event) => keys.delete(event.code));
  window.addEventListener('blur', () => { keys.clear(); if (mode === 'playing') togglePause(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && mode === 'playing') togglePause(); });

  // ---------- Кнопки ----------
  document.querySelectorAll('.hero-card').forEach((card) => card.addEventListener('click', () => selectHero(card.dataset.hero)));
  $('startButton').addEventListener('click', startGame);
  $('againButton').addEventListener('click', startGame);
  $('pauseButton').addEventListener('click', togglePause);
  $('resumeButton').addEventListener('click', resumeGame);
  $('restartButton').addEventListener('click', startGame);
  $('quitButton').addEventListener('click', showMenu);
  $('menuButton').addEventListener('click', showMenu);
  $('helpButton').addEventListener('click', () => openModal('helpModal'));
  $('settingsButton').addEventListener('click', () => openModal('settingsModal'));
  $('installButton').addEventListener('click', () => {
    if (installPrompt) {
      installPrompt.prompt().catch(() => {});
      installPrompt = null;
    } else {
      openModal('installModal');
    }
  });
  document.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => {
    const layer = button.closest('.modal-layer');
    if (layer) layer.hidden = true;
  }));
  document.querySelectorAll('.modal-layer').forEach((layer) => {
    layer.addEventListener('click', (event) => {
      if (event.target !== layer) return;
      if (['helpModal', 'settingsModal', 'installModal'].includes(layer.id)) layer.hidden = true;
    });
  });
  $('soundToggle').addEventListener('change', (event) => {
    save.sound = event.target.checked;
    persist();
    if (save.sound) { ensureAudio(); tone(520, 0.08, 'sine', 0.025, 680); }
    updateMenu();
  });
  $('hapticsToggle').addEventListener('change', (event) => {
    save.haptics = event.target.checked;
    persist();
    if (save.haptics) haptic(25);
  });
  $('resetProgressButton').addEventListener('click', () => {
    if (!window.confirm('Сбросить все рекорды и статистику?')) return;
    const hero = selectedHero;
    const sound = save.sound;
    const hapticsOn = save.haptics;
    save = { ...defaults, selectedHero: hero, sound, haptics: hapticsOn };
    persist();
    updateMenu();
    toast('Рекорды сброшены');
  });
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
  });

  // ---------- Офлайн ----------
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // На localhost и HTTPS сервис-воркер обычно доступен; при ошибке игра всё равно работает онлайн.
      });
    });
  }

  buildWorld();
  resize();
  updateMenu();
  requestAnimationFrame((now) => { lastFrame = now; requestAnimationFrame(frame); });
})();
