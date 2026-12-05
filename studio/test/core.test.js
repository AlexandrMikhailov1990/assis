const test = require('node:test');
const assert = require('node:assert/strict');
const { defaultScenes, parseIrc, newGame, play, clampRect } = require('../public/core');
test('default scenes are independent and include screen and camera', () => {
  const a=defaultScenes(), b=defaultScenes(); assert.equal(a.length,3); assert.deepEqual(a[1].objects.map(x=>x.type),['screen','camera','text']); a[0].name='changed'; assert.notEqual(a[0].name,b[0].name);
});
test('parses Twitch IRC chat, notices, membership and ping', () => {
  assert.deepEqual(parseIrc('@display-name=Alice;color=#123 :alice!alice@alice.tmi.twitch.tv PRIVMSG #streamer :!число 5'), {type:'message',user:'Alice',login:'alice',text:'!число 5'});
  assert.deepEqual(parseIrc('PING :tmi.twitch.tv'),{type:'ping',payload:':tmi.twitch.tv'});
  assert.equal(parseIrc(':tmi.twitch.tv NOTICE * :Login authentication failed').type,'notice');
  assert.equal(parseIrc(':tmi.twitch.tv 366 bot #streamer :End of /NAMES list').type,'joined');
  assert.equal(parseIrc(':server 001 user :Welcome'),null);
});
test('guessing accepts correct command once and records the winner', () => {
  const g=newGame('guess',()=>.4); assert.equal(g.answer,'5');assert.equal(play(g,{user:'A',text:'!число 3'}),false);assert.equal(play(g,{user:'A',text:'!число 5'}),true);assert.equal(g.winner,'A');assert.equal(play(g,{user:'B',text:'!число 5'}),false);
});
test('quiz supports case insensitive answers and alternatives', () => {
  const g=newGame('quiz',()=>.21); assert.equal(play(g,{user:'viewer',text:'!ответ СЕМЬ!'}),true);assert.equal(g.winner,'viewer');
});
test('object geometry remains within the canvas', () => {
  assert.deepEqual(clampRect({x:-20,y:800,w:90,h:100}),{x:0,y:620,w:90,h:100});assert.deepEqual(clampRect({x:1100,y:700,w:2000,h:1}),{x:0,y:680,w:1280,h:40});
});
test('crop selection normalizes reverse drags and clips to the image', () => {
  const {selectionRect}=require('../public/core');
  assert.deepEqual(selectionRect(.8,.7,.2,.1),{x:.2,y:.1,w:.8-.2,h:.7-.1});
  assert.deepEqual(selectionRect(-1,-1,2,2),{x:0,y:0,w:1,h:1});
});
test('crop keeps the entire selected region visible without distortion', () => {
  const {containDestinationRect,coverSourceRect}=require('../public/core');
  assert.deepEqual(containDestinationRect(1000,500,200,200,{x:.1,y:.2,w:.4,h:.4}),{x:0,y:50,w:200,h:100});
  assert.deepEqual(coverSourceRect(1000,500,200,200,{x:0,y:0,w:1,h:1}),{x:250,y:0,w:500,h:500});
});
test('race registration accepts unique Twitch logins for exactly two minutes, up to eight', () => {
  const {newRace,joinRace,tickRace,raceSecondsLeft}=require('../public/core');const game=newRace(1000);
  assert.equal(raceSecondsLeft(game,1000),120);assert.equal(joinRace(game,{login:'alice',user:'Alice',text:'!скачки'},1001),'joined');
  assert.equal(joinRace(game,{login:'ALICE',user:'Alice',text:'!RACE'},1002),'duplicate');
  for(let i=0;i<7;i++)assert.equal(joinRace(game,{login:`user${i}`,user:`User${i}`,text:'!race'},1100),'joined');
  assert.equal(joinRace(game,{login:'extra',user:'Extra',text:'!скачки'},1200),'full');
  tickRace(game,120999,()=>.5);assert.equal(game.phase,'registration');tickRace(game,121000,()=>.5);assert.equal(game.phase,'racing');assert.equal(raceSecondsLeft(game,121000),180);
  assert.equal(joinRace(game,{login:'later',user:'Later',text:'!скачки'},121000),'closed');
});
test('race moves throughout three minutes and only reveals winner at the finish', () => {
  const {newRace,joinRace,tickRace,raceProgress,raceSecondsLeft}=require('../public/core');const g=newRace(0);
  joinRace(g,{login:'alice',user:'Alice',text:'!скачки'},1);joinRace(g,{login:'bob',user:'Bob',text:'!скачки'},2);
  tickRace(g,120000,()=>.25);assert.equal(g.phase,'racing');assert.equal(g.winner,null);assert.equal(raceProgress(g,g.players[0],120000),0);
  const a=raceProgress(g,g.players[0],210000),b=raceProgress(g,g.players[0],299999);assert(a>0 && b>a && b<1);assert.equal(raceSecondsLeft(g,299999),1);
  tickRace(g,300000,()=>.25);assert.equal(g.phase,'finished');assert.equal(g.winner,'Alice');assert.equal(g.active,false);assert.equal(raceProgress(g,g.players[0],300000),1);assert(raceProgress(g,g.players[1],300000)<1);
});
test('empty race cancels at end of registration even after delayed tick', () => {
  const {newRace,tickRace,joinRace}=require('../public/core');const g=newRace(0);tickRace(g,300000);assert.equal(g.phase,'cancelled');assert.equal(g.winner,null);assert.equal(joinRace(g,{login:'alice',user:'Alice',text:'!скачки'},300001),'closed');
});
test('old chat games do not accept race commands and vice versa', () => {
  const {newRace,joinRace,play}=require('../public/core');const g=newRace(0);assert.equal(joinRace(g,{login:'x',user:'x',text:'!число 1'},1),'ignored');assert.equal(play(g,{user:'x',text:'!число 1'}),false);
});
test('a delayed tick still finishes a populated race on its original deadline', () => {
  const {newRace,joinRace,tickRace}=require('../public/core');const g=newRace(0);
  joinRace(g,{login:'runner',user:'Runner',text:'!race'},100);
  tickRace(g,310000,()=>.5);assert.equal(g.phase,'finished');assert.equal(g.winner,'Runner');assert.equal(g.raceEndsAt,300000);
});
