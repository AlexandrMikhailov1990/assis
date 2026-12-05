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

test('race horses and labels use each Twitch viewer color', () => {
  const code=fs.readFileSync(path.join(__dirname, '../public/app.js'),'utf8');
  const body=code.slice(code.indexOf('function drawRace('),code.indexOf('function drawObject('));
  const fills=[],horses=[];
  const target={fillText(value){fills.push({value:String(value),color:this.fillStyle});}};
  const ctx=new Proxy(target,{get:(target,key)=>target[key] || (()=>{})});
  const sandbox={ctx,LumaCore:core,raceBackground:{complete:false},formatRaceTime:()=> '01:00',drawHorse:(_x,_y,color)=>horses.push(color),cover:()=>{}};
  vm.runInNewContext(body,sandbox);
  const game=core.newRace(0);core.joinRace(game,{login:'alice',user:'Alice',text:'!скачки',color:'#BB2200'},1);
  sandbox.drawRace({x:0,y:0,w:1120,h:630},game,1000);
  assert.equal(fills.find(entry=>entry.value==='1. Alice').color,'#BB2200');assert.deepEqual(horses,['#BB2200']);
  core.tickRace(game,60000,()=>.5);core.updateRacePlayerColor(game,{login:'alice',color:'#00CC77'});horses.length=0;
  sandbox.drawRace({x:0,y:0,w:1120,h:630},game,60000);assert.deepEqual(horses,['#00CC77']);
});

test('scene chat uses the same user color for nickname and message', () => {
  const code=fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8');
  const body=code.slice(code.indexOf('function drawObject('),code.indexOf('function draw('));
  const fills=[];const target={fillText(value){fills.push({value:String(value),color:this.fillStyle});}};
  const ctx=new Proxy(target,{get:(target,key)=>target[key] || (()=>{})});
  const sandbox={ctx,LumaCore:core,state:{game:null,messages:[{user:'Alice',login:'alice',text:'Hello',color:'#FF00AA'}]},rounded:()=>{}};
  vm.runInNewContext(body,sandbox);sandbox.drawObject({type:'chat',x:0,y:0,w:400,h:180},'#efa15f');
  assert.equal(fills.find(entry=>entry.value==='Alice:').color,'#FF00AA');assert.equal(fills.find(entry=>entry.value==='Hello').color,'#FF00AA');
});

test('branding in the race overlay can be hidden',()=>{
 const code=fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8');const body=code.slice(code.indexOf('function drawRace('),code.indexOf('function drawObject('));const text=[];
 const ctx=new Proxy({fillText:v=>text.push(String(v))},{get:(target,key)=>target[key]||(()=>{})});
 const sandbox={ctx,LumaCore:core,raceBackground:{complete:false},formatRaceTime:()=> '01:00',drawHorse:()=>{},cover:()=>{}};vm.runInNewContext(body,sandbox);
 sandbox.drawRace({x:0,y:0,w:1120,h:630},core.newRace(0),0,false);assert(text.includes('ИГРА ДЛЯ ЧАТА'));assert(!text.some(t=>t.includes('LUMA')));
});
