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
  function parseIrc(line) {
    if (line.startsWith('PING ')) return { type:'ping', payload:line.slice(5) };
    let tags={}; if (line.startsWith('@')) { const i=line.indexOf(' '); if(i<0)return null; line.slice(1,i).split(';').forEach(part=>{const n=part.indexOf('='); if(n>=0)tags[part.slice(0,n)]=part.slice(n+1);}); line=line.slice(i+1); }
    if (/\bNOTICE\b/.test(line)) return { type:'notice', message:(line.split(' :')[1] || '').slice(0,200) };
    if (/\b(?:366|ROOMSTATE)\b/.test(line)) return {type:'joined'};
    const m=line.match(/^:([^!\s]+)![^\s]+ PRIVMSG #[a-z0-9_]+ :(.+)$/i);
    if(!m)return null;
    return {type:'message', user:(tags['display-name'] || m[1]).slice(0,40), login:m[1].toLowerCase(), text:m[2].slice(0,300)};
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
    return {type:'race',active:true,phase:'registration',registrationEndsAt:now+RACE_PREPARATION_MS,raceEndsAt:null,players:[],playerLogins:new Set(),heats:[],heatIndex:0,results:[]};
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
        game.results.push({heat:index+1,login:heat.winner.login,name:heat.winner.name});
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
    game.players.push({login,name:String(message.user||login).replace(/[\x00-\x1f\x7f]/g,'').slice(0,25)||login});
    return 'joined';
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
  function clampRect(rect) {
    const w=Math.max(80,Math.min(1280,rect.w)), h=Math.max(40,Math.min(720,rect.h));
    return {x:Math.max(0,Math.min(1280-w,rect.x)),y:Math.max(0,Math.min(720-h,rect.y)),w,h};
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
  return { defaultScenes, parseIrc, newGame, play, clampRect, selectionRect, coverSourceRect, containDestinationRect, newRace, tickRace, joinRace, raceProgress, raceSecondsLeft, RACE_PREPARATION_MS, RACE_DURATION_MS, RACE_MAX_PLAYERS, isSceneObjectVisible, setSceneGameVisibility };
});
