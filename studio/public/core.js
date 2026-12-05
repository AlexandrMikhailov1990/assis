(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LumaCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const questions = [
    { question: 'Какая планета ближе всего к Солнцу?', answer: 'меркурий' },
    { question: 'Сколько дней в неделе?', answer: '7', alternatives: ['семь'] },
    { question: 'Как называется спутник Земли?', answer: 'луна' },
    { question: 'Сколько цветов в радуге?', answer: '7', alternatives: ['семь'] },
    { question: 'Какой океан самый большой?', answer: 'тихий', alternatives: ['тихий океан'] }
  ];
  const text = (id, value, x, y, w, h) => ({ id, type:'text', text:value, x, y, w, h });
  function defaultScenes() {
    return [
      { id:'starting', name:'Скоро начнём', objects:[text('start-title','СКОРО НАЧНЁМ',170,250,940,110),text('start-sub','Устраивайтесь поудобнее, мы скоро будем в эфире',170,365,940,55)] },
      { id:'live', name:'Основная сцена', objects:[{id:'screen',type:'screen',x:0,y:0,w:1280,h:720},{id:'camera',type:'camera',x:940,y:452,w:290,h:200},text('live-label','В ЭФИРЕ',50,50,240,52)] },
      { id:'break', name:'Перерыв', objects:[text('break-title','НЕБОЛЬШОЙ ПЕРЕРЫВ',100,250,1080,110),text('break-sub','Скоро вернёмся, оставайтесь с нами',170,365,940,55)] }
    ];
  }
  const FALLBACK_CHAT_COLORS=['#F4C46F','#E8A6A4','#8BC8B4','#9DB6E8','#E7CB86','#D0A3E1','#E1AB77','#A9D59C'];
  function viewerColor(color,login) {
    if(typeof color==='string' && /^#[0-9a-f]{6}$/i.test(color))return color.toUpperCase();
    let hash=0;for(const char of String(login||'').toLowerCase())hash=(Math.imul(hash,31)+char.charCodeAt(0))>>>0;
    return FALLBACK_CHAT_COLORS[hash%FALLBACK_CHAT_COLORS.length];
  }
  function isDarkColor(color) {
    if(!/^#[0-9A-F]{6}$/i.test(color))return false;
    const r=parseInt(color.slice(1,3),16),g=parseInt(color.slice(3,5),16),b=parseInt(color.slice(5,7),16);
    return .2126*r+.7152*g+.0722*b<90;
  }
  function parseIrc(line) {
    if (line.startsWith('PING ')) return { type:'ping', payload:line.slice(5) };
    let tags=Object.create(null); if (line.startsWith('@')) { const i=line.indexOf(' '); if(i<0)return null; line.slice(1,i).split(';').forEach(part=>{const n=part.indexOf('='); if(n>=0)tags[part.slice(0,n)]=part.slice(n+1);}); line=line.slice(i+1); }
    if (/\bNOTICE\b/.test(line)) return { type:'notice', message:(line.split(' :')[1] || '').slice(0,200) };
    if (/\b(?:366|ROOMSTATE)\b/.test(line)) return {type:'joined'};
    const m=line.match(/^:([^!\s]+)![^\s]+ PRIVMSG #[a-z0-9_]+ :(.+)$/i);
    if(!m)return null;
    const login=m[1].toLowerCase();
    return {type:'message', user:(tags['display-name'] || m[1]).slice(0,40), login, text:m[2].slice(0,300), color:viewerColor(tags.color,login)};
  }
  function newGame(type, random=Math.random) {
    if (type==='quiz') { const q=questions[Math.min(questions.length-1, Math.floor(random()*questions.length))]; return {type, active:true, question:q.question, answer:q.answer, alternatives:q.alternatives || [], winner:null}; }
    return {type:'guess',active:true,question:'Угадайте число от 1 до 10',answer:String(Math.floor(random()*10)+1),alternatives:[],winner:null};
  }
  function play(game, message) {
    if (!game || !game.active || !['guess','quiz'].includes(game.type)) return false;
    const match = message.text.trim().match(game.type==='quiz' ? /^!ответ\s+(.+)$/iu : /^!число\s+(\d+)$/iu);
    if(!match)return false;
    const answer=match[1].trim().toLocaleLowerCase('ru-RU').replace(/[.!?]+$/,'');
    if (![game.answer,...game.alternatives].includes(answer)) return false;
    game.active=false; game.winner=message.user; return true;
  }
  const RACE_PREPARATION_MS = 60000, RACE_DURATION_MS = 60000, RACE_MAX_PLAYERS = 8;
  function newRace(now=Date.now()) {
    return {type:'race',active:true,phase:'registration',registrationEndsAt:now+RACE_PREPARATION_MS,raceEndsAt:null,players:[],playerLogins:new Set(),playersByLogin:new Map(),heats:[],heatIndex:0,results:[]};
  }
  function tickRace(game,now=Date.now(),random=Math.random) {
    if (!game || game.type!=='race') return game;
    if (game.phase==='registration' && now>=game.registrationEndsAt) {
      if (!game.players.length) {game.phase='cancelled';game.active=false;return game;}
      for(let offset=0;offset<game.players.length;offset+=RACE_MAX_PLAYERS){
        const players=game.players.slice(offset,offset+RACE_MAX_PLAYERS);
        const winnerIndex=Math.min(players.length-1,Math.floor(random()*players.length));
        const startsAt=game.registrationEndsAt+game.heats.length*RACE_DURATION_MS;
        players.forEach((player,index)=>{
          const weights=Array.from({length:12},()=>.5+random());
          const total=weights.reduce((sum,value)=>sum+value,0);
          player.checkpoints=[0];let sum=0;
          for(const weight of weights){sum+=weight;player.checkpoints.push(sum/total);}
          player.finish=index===winnerIndex?1:.86+random()*.11;
          player.heatStartsAt=startsAt;
        });
        game.heats.push({players,startsAt,endsAt:startsAt+RACE_DURATION_MS,winner:players[winnerIndex]});
      }
      game.raceEndsAt=game.registrationEndsAt+game.heats.length*RACE_DURATION_MS;
      game.phase='racing';
    }
    if (game.phase==='racing') {
      const completed=Math.min(game.heats.length,Math.max(0,Math.floor((now-game.registrationEndsAt)/RACE_DURATION_MS)));
      while(game.results.length<completed){
        const index=game.results.length,heat=game.heats[index];
        game.results.push({heat:index+1,login:heat.winner.login,name:heat.winner.name,player:heat.winner});
      }
      if(completed===game.heats.length){game.phase='finished';game.active=false;}
      else game.heatIndex=completed;
    }
    return game;
  }
  function joinRace(game,message,now=Date.now()) {
    if(!game || game.type!=='race' || !/^!(?:скачки|race)$/iu.test(message.text.trim()))return 'ignored';
    tickRace(game,now);
    if(game.phase!=='registration')return 'closed';
    const login=String(message.login||'').toLowerCase();
    if(!/^[a-z0-9_]{1,25}$/.test(login))return 'ignored';
    if(game.playerLogins.has(login))return 'duplicate';
    game.playerLogins.add(login);
    const player={login,name:String(message.user||login).replace(/[\x00-\x1f\x7f]/g,'').slice(0,25)||login,color:viewerColor(message.color,login)};
    game.players.push(player);game.playersByLogin.set(login,player);
    return 'joined';
  }
  function updateRacePlayerColor(game,message) {
    if(!game || game.type!=='race')return false;
    const login=String(message.login||'').toLowerCase();const player=game.playersByLogin.get(login);
    if(!player)return false;
    player.color=viewerColor(message.color,login);
    return true;
  }
  function raceProgress(game,player,now=Date.now()) {
    if(!player.checkpoints || game.phase==='registration' || game.phase==='cancelled')return 0;
    const t=Math.max(0,Math.min(1,(now-player.heatStartsAt)/RACE_DURATION_MS));
    const index=Math.min(11,Math.floor(t*12)),fraction=t*12-index;
    return player.finish*(player.checkpoints[index]+(player.checkpoints[index+1]-player.checkpoints[index])*fraction);
  }
  function raceSecondsLeft(game,now=Date.now()) {
    const end=game.phase==='registration'?game.registrationEndsAt:game.phase==='racing'?game.heats[game.heatIndex].endsAt:now;
    return Math.max(0,Math.ceil((end-now)/1000));
  }
  function isSceneObjectVisible(object,game) {
    return object.type!=='game' || (!!game && object.hidden!==true);
  }
  function setSceneGameVisibility(scene,visible) {
    const objects=scene.objects.filter(object=>object.type==='game');
    objects.forEach(object=>{object.hidden=!visible;});
    return objects.length;
  }
  // Objects are stored back-to-front: the last object is drawn and hit-tested on top.
  function moveSceneObject(scene,id,direction) {
    if(!scene || !Array.isArray(scene.objects) || !['up','down'].includes(direction))return false;
    const index=scene.objects.findIndex(object=>object.id===id), target=index+(direction==='up'?1:-1);
    if(index<0 || target<0 || target>=scene.objects.length)return false;
    [scene.objects[index],scene.objects[target]]=[scene.objects[target],scene.objects[index]];
    return true;
  }
  function clampRect(rect) {
    const w=Math.max(80,Math.min(1280,rect.w)), h=Math.max(40,Math.min(720,rect.h));
    return {x:Math.max(0,Math.min(1280-w,rect.x)),y:Math.max(0,Math.min(720-h,rect.y)),w,h};
  }
  const chatDefaultRects={vertical:{x:800,y:100,w:400,h:360},horizontal:{x:40,y:640,w:1200,h:56}};
  function chatLayout(type){return type==='chat-line'?'horizontal':type==='chat'?'vertical':null;}
  function setChatLayout(object,layout){
    const previous=chatLayout(object?.type);if(!previous || !Object.hasOwn(chatDefaultRects,layout) || previous===layout)return false;
    const valid=r=>r && [r.x,r.y,r.w,r.h].every(Number.isFinite);
    const saved=object.chatLayouts && typeof object.chatLayouts==='object'?object.chatLayouts:{};
    const rects={};for(const key of Object.keys(chatDefaultRects))if(valid(saved[key]))rects[key]=clampRect(saved[key]);
    if(valid(object))rects[previous]=clampRect(object);
    object.chatLayouts=rects;object.type=layout==='horizontal'?'chat-line':'chat';Object.assign(object,rects[layout]||chatDefaultRects[layout]);return true;
  }
  function selectionRect(x1,y1,x2,y2) {
    const clamp=n=>Math.max(0,Math.min(1,n));
    x1=clamp(x1);y1=clamp(y1);x2=clamp(x2);y2=clamp(y2);
    return {x:Math.min(x1,x2),y:Math.min(y1,y2),w:Math.abs(x2-x1),h:Math.abs(y2-y1)};
  }
  function coverSourceRect(iw,ih,dw,dh,crop) {
    const c=crop || {x:0,y:0,w:1,h:1};
    const x=c.x*iw,y=c.y*ih,w=c.w*iw,h=c.h*ih;
    const scale=Math.max(dw/w,dh/h), sw=dw/scale,sh=dh/scale;
    return {x:x+(w-sw)/2,y:y+(h-sh)/2,w:sw,h:sh};
  }
  function containDestinationRect(iw,ih,dw,dh,crop) {
    const w=iw*crop.w,h=ih*crop.h,scale=Math.min(dw/w,dh/h);
    const outW=w*scale,outH=h*scale;
    return {x:(dw-outW)/2,y:(dh-outH)/2,w:outW,h:outH};
  }
  return { defaultScenes, moveSceneObject, parseIrc, newGame, play, clampRect, chatLayout, setChatLayout, selectionRect, coverSourceRect, containDestinationRect, newRace, tickRace, joinRace, raceProgress, raceSecondsLeft, RACE_PREPARATION_MS, RACE_DURATION_MS, RACE_MAX_PLAYERS, isSceneObjectVisible, setSceneGameVisibility, viewerColor, isDarkColor, updateRacePlayerColor };
});
