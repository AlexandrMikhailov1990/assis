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
