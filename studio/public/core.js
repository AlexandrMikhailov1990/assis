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
    if (!game || !game.active) return false;
    const match = message.text.trim().match(game.type==='quiz' ? /^!ответ\s+(.+)$/iu : /^!число\s+(\d+)$/iu);
    if(!match)return false;
    const answer=match[1].trim().toLocaleLowerCase('ru-RU').replace(/[.!?]+$/,'');
    if (![game.answer,...game.alternatives].includes(answer)) return false;
    game.active=false; game.winner=message.user; return true;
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
  return { defaultScenes, parseIrc, newGame, play, clampRect, selectionRect, coverSourceRect, containDestinationRect };
});
