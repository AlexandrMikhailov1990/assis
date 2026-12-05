const test = require('node:test');
const assert = require('node:assert/strict');
const { defaultScenes, parseIrc, newGame, play, clampRect } = require('../public/core');
test('default scenes are independent and include screen and camera', () => {
  const a=defaultScenes(), b=defaultScenes(); assert.equal(a.length,3); assert.deepEqual(a[1].objects.map(x=>x.type),['screen','camera','text']); a[0].name='changed'; assert.notEqual(a[0].name,b[0].name);
});
test('parses Twitch IRC chat, notices, membership and ping', () => {
  assert.deepEqual(parseIrc('@display-name=Alice;color=#123aBc :alice!alice@alice.tmi.twitch.tv PRIVMSG #streamer :!число 5'), {type:'message',user:'Alice',login:'alice',text:'!число 5',color:'#123ABC'});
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
test('registration lasts one minute and accepts everyone only once', () => {
  const {newRace,joinRace,tickRace,raceSecondsLeft}=require('../public/core');const game=newRace(1000);
  assert.equal(raceSecondsLeft(game,1000),60);
  for(let i=0;i<25;i++)assert.equal(joinRace(game,{login:`user${i}`,user:`User${i}`,text:'!скачки'},1001+i),'joined');
  assert.equal(joinRace(game,{login:'USER0',user:'User0',text:'!RACE'},2000),'duplicate');
  tickRace(game,60999,()=>.5);assert.equal(game.phase,'registration');
  tickRace(game,61000,()=>.5);assert.equal(game.phase,'racing');assert.equal(game.heats.length,4);assert.equal(raceSecondsLeft(game,61000),60);
  assert.equal(joinRace(game,{login:'later',user:'Later',text:'!скачки'},61000),'closed');
  assert.deepEqual(game.heats.map(h=>h.players.length),[8,8,8,1]);
  assert.deepEqual(game.heats.flatMap(h=>h.players.map(p=>p.login)),game.players.map(p=>p.login));
});
test('each heat lasts exactly one minute, winners are revealed only at the end', () => {
  const {newRace,joinRace,tickRace,raceProgress,raceSecondsLeft}=require('../public/core');const game=newRace(0);
  for(let i=0;i<9;i++)joinRace(game,{login:`p${i}`,user:`Runner${i}`,text:'!скачки'},i);
  tickRace(game,60000,()=>.25);assert.equal(game.heatIndex,0);assert.equal(game.results.length,0);assert.equal(raceSecondsLeft(game,60000),60);
  const first=game.heats[0].players[2],next=game.heats[1].players[0];
  assert.equal(raceProgress(game,first,60000),0);assert(raceProgress(game,first,90000)>0);assert.equal(raceProgress(game,next,90000),0);
  assert.equal(raceSecondsLeft(game,119999),1);tickRace(game,119999,()=>.25);assert.equal(game.results.length,0);
  tickRace(game,120000,()=>.25);assert.equal(game.heatIndex,1);assert.equal(game.results.length,1);assert.equal(game.results[0].name,'Runner2');assert.equal(raceSecondsLeft(game,120000),60);
  assert.equal(raceProgress(game,next,120000),0);assert(raceProgress(game,next,150000)>0);
  tickRace(game,180000,()=>.25);assert.equal(game.phase,'finished');assert.equal(game.results.length,2);assert.equal(game.results[1].name,'Runner8');assert.equal(game.active,false);assert.equal(raceProgress(game,next,180000),1);
});
test('empty registration cancels at the deadline', () => {
  const {newRace,tickRace,joinRace}=require('../public/core');const g=newRace(0);tickRace(g,60000);assert.equal(g.phase,'cancelled');assert.equal(g.results.length,0);assert.equal(joinRace(g,{login:'alice',user:'Alice',text:'!скачки'},60001),'closed');
});
test('old chat games do not accept race commands and vice versa', () => {
  const {newRace,joinRace,play}=require('../public/core');const g=newRace(0);assert.equal(joinRace(g,{login:'x',user:'x',text:'!число 1'},1),'ignored');assert.equal(play(g,{user:'x',text:'!число 1'}),false);
});
test('delayed timer catches up through every heat without skipping results', () => {
  const {newRace,joinRace,tickRace}=require('../public/core');const game=newRace(0);
  for(let i=0;i<17;i++)joinRace(game,{login:`p${i}`,user:`P${i}`,text:'!race'},10);
  tickRace(game,241000,()=>.5);assert.equal(game.phase,'finished');assert.equal(game.results.length,3);assert.equal(game.raceEndsAt,240000);assert.equal(game.results[2].name,'P16');
});
test('heat count and duration cover exact multiples and partial heats', () => {
  const {newRace,joinRace,tickRace}=require('../public/core');
  for(const n of [1,8,9,16,17,80]){
    const g=newRace(0);for(let i=0;i<n;i++)joinRace(g,{login:`p${i}`,user:`P${i}`,text:'!race'},1);
    tickRace(g,60000,()=>.5);assert.equal(g.heats.length,Math.ceil(n/8));assert.equal(g.raceEndsAt,60000+Math.ceil(n/8)*60000);
    assert.equal(new Set(g.heats.flatMap(h=>h.players.map(p=>p.login))).size,n);
  }
});
test('game object is invisible when no game is running, but other scene objects remain visible', () => {
  const {isSceneObjectVisible}=require('../public/core');
  assert.equal(isSceneObjectVisible({type:'game'},null),false);
  assert.equal(isSceneObjectVisible({type:'game'},{type:'race',active:true}),true);
  assert.equal(isSceneObjectVisible({type:'game',hidden:true},{type:'race',active:true}),false);
  assert.equal(isSceneObjectVisible({type:'text'},null),true);
});
test('game visibility is saved per scene without affecting game state or other objects', () => {
  const {setSceneGameVisibility,isSceneObjectVisible}=require('../public/core');
  const game={type:'race',active:true}, first={objects:[{type:'game',x:10},{type:'text'},{type:'game',x:20}]}, second={objects:[{type:'game'}]};
  assert.equal(setSceneGameVisibility(first,false),2);
  assert.equal(isSceneObjectVisible(first.objects[0],game),false);
  assert.equal(isSceneObjectVisible(first.objects[2],game),false);
  assert.equal(isSceneObjectVisible(second.objects[0],game),true);
  assert.equal(isSceneObjectVisible(first.objects[1],game),true);
  assert.equal(game.active,true);
  const saved=JSON.parse(JSON.stringify(first));assert.equal(saved.objects[0].hidden,true);
  assert.equal(setSceneGameVisibility(saved,true),2);assert.equal(isSceneObjectVisible(saved.objects[0],game),true);
});
test('Twitch IRC color is retained and missing or unsafe color uses stable per-login fallback', () => {
  const {parseIrc,viewerColor,isDarkColor}=require('../public/core');
  const prefix=' :alice!alice@alice.tmi.twitch.tv PRIVMSG #streamer :hello';
  assert.equal(parseIrc('@color=#1e90ff'+prefix).color,'#1E90FF');
  const noColor=parseIrc('@color='+prefix).color;
  assert.equal(noColor,viewerColor(undefined,'ALICE'));
  assert.equal(parseIrc('@color=red;display-name=Alice'+prefix).color,noColor);
  assert.equal(parseIrc('@color=#123;display-name=Alice'+prefix).color,noColor);
  assert.equal(viewerColor('url(https://example.com)','alice'),noColor);
  assert.equal(isDarkColor('#050505'),true);assert.equal(isDarkColor('#EFFFFF'),false);
});
test('race horses keep Twitch color and reflect later chat color changes across heats', () => {
  const {newRace,joinRace,updateRacePlayerColor,tickRace,viewerColor}=require('../public/core');
  const game=newRace(0), message={login:'alice',user:'Alice',text:'!скачки',color:'#FF00AA'};
  assert.equal(joinRace(game,message,1),'joined');assert.equal(game.players[0].color,'#FF00AA');
  assert.equal(updateRacePlayerColor(game,{login:'ALICE',color:'#00ff22'}),true);assert.equal(game.players[0].color,'#00FF22');
  tickRace(game,60000,()=>.5);assert.equal(game.heats[0].players[0].color,'#00FF22');
  tickRace(game,120000,()=>.5);assert.equal(game.results[0].player.color,'#00FF22');
  updateRacePlayerColor(game,{login:'alice',color:''});assert.equal(game.results[0].player.color,viewerColor('', 'alice'));
  assert.equal(updateRacePlayerColor(game,{login:'outsider',color:'#ffffff'}),false);
});
test('scene layer ordering moves one step and preserves identities and scene isolation',()=>{
  const {moveSceneObject}=require('../public/core');const a={id:'a',type:'screen'},b={id:'b',type:'camera'},c={id:'c',type:'text'};
  const scene={objects:[a,b,c]},other={objects:[{id:'x'}]};
  assert.equal(moveSceneObject(scene,'a','up'),true);assert.deepEqual(scene.objects,[b,a,c]);assert.strictEqual(scene.objects[1],a);
  assert.equal(moveSceneObject(scene,'a','up'),true);assert.deepEqual(scene.objects,[b,c,a]);assert.equal(moveSceneObject(scene,'a','up'),false);
  assert.equal(moveSceneObject(scene,'a','down'),true);assert.deepEqual(scene.objects,[b,a,c]);assert.equal(moveSceneObject(scene,'b','down'),false);
  assert.equal(moveSceneObject(scene,'missing','up'),false);assert.equal(moveSceneObject(scene,'a','invalid'),false);assert.deepEqual(other.objects,[{id:'x'}]);
  assert.deepEqual(JSON.parse(JSON.stringify(scene)).objects.map(o=>o.id),['b','a','c']);
});
