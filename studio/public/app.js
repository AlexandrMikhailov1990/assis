const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const canvas = $('#preview'), ctx = canvas.getContext('2d');
LumaPanels.init();
const backgroundItems=LumaBackgrounds.presets.map(item=>({...item}));
const backgroundStore=LumaBackgrounds.createStore(globalThis.indexedDB);
const backgroundImages=new Map();
const STORAGE_KEY = 'luma-scenes-v1';
function loadScenes(){
  try {
    const saved=JSON.parse(localStorage.getItem(STORAGE_KEY));
    if(!Array.isArray(saved) || !saved.length || saved.length>100) return LumaCore.defaultScenes();
    return saved.filter(s=>s && typeof s.id==='string' && typeof s.name==='string' && Array.isArray(s.objects)).map(s=>({id:s.id,name:s.name.slice(0,40),frame:LumaFrames.sceneStyle(s.frame),cameraFrame:LumaFrames.cameraStyle(s.cameraFrame),voiceSettings:LumaFrames.voiceSettings(s.voiceSettings),background:typeof s.background==='string' && /^[a-z0-9:-]{1,100}$/.test(s.background)?s.background:'studio',objects:s.objects.filter(o=>o && typeof o.id==='string' && ['text','screen','camera','game','chat','chat-line'].includes(o.type) && [o.x,o.y,o.w,o.h].every(Number.isFinite)).slice(0,50).map(o=>({...o,...LumaCore.clampRect(o),text:String(o.text||'').slice(0,120)}))}));
  } catch {return LumaCore.defaultScenes();}
}
const scenes=loadScenes(); if(!scenes.length) scenes.push(...LumaCore.defaultScenes());
let initialScene=scenes[0].id;try{const saved=localStorage.getItem('luma-active-scene-v1');if(scenes.some(s=>s.id===saved))initialScene=saved;}catch{}
let initialTheme='amber';try{const saved=localStorage.getItem('luma-theme-v1');if(['amber','violet','minimal'].includes(saved))initialTheme=saved;}catch{}
const state = { scene:initialScene, scenes, theme:initialTheme, screen:null, camera:null, destinations:{}, socket:null, liveRecorder:null, recordRecorder:null, startedAt:null, editing:false, selected:null, chatSocket:null, messages:[], game:null };
// Each studio instance has a private, ephemeral channel; only scene names/IDs travel over it.
let scenePanelToken='',scenePanelChannel=null,scenePanelWindow=null;
try{if(globalThis.crypto?.getRandomValues && typeof BroadcastChannel==='function'){const bytes=new Uint8Array(16);crypto.getRandomValues(bytes);scenePanelToken=Array.from(bytes,x=>x.toString(16).padStart(2,'0')).join('');scenePanelChannel=new BroadcastChannel(`luma-scenes-${scenePanelToken}`);}}catch{}
function broadcastScenes(){scenePanelChannel?.postMessage({type:'snapshot',active:state.scene,scenes:state.scenes.map(s=>({id:s.id,name:s.name}))});}
if(scenePanelChannel)scenePanelChannel.onmessage=e=>{const message=e.data;if(message?.type==='request')broadcastScenes();else if(message?.type==='select' && typeof message.id==='string' && state.scenes.some(s=>s.id===message.id))switchScene(message.id);};
setInterval(()=>{if(scenePanelChannel)broadcastScenes();},3000);
addEventListener('pagehide',()=>{scenePanelChannel?.close();if(scenePanelWindow && !scenePanelWindow.closed)scenePanelWindow.close();});

const BRAND_STORAGE='luma-show-brand-v1';
let showBrand=true;try{showBrand=localStorage.getItem(BRAND_STORAGE)!=='false';}catch{}
const VIDEO_STORAGE='luma-video-v1';
function loadVideoPreferences(){try{const saved=JSON.parse(localStorage.getItem(VIDEO_STORAGE)||'{}');const video=LumaVideo.settings(saved.resolution||'720',saved.fps||30);return {...video,chromaEnabled:saved.chromaEnabled===true,mirrorCamera:saved.mirrorCamera===true,chromaSensitivity:Number.isFinite(saved.chromaSensitivity)?Math.max(0,Math.min(100,saved.chromaSensitivity)):50};}catch{return {...LumaVideo.settings('720',30),chromaEnabled:false,mirrorCamera:false,chromaSensitivity:50};}}
let videoPreferences=loadVideoPreferences(), liveStarting=false, recordStarting=false, liveWanted=false, lastDrawTime=null, frameNumber=0, keyedFrameNumber=-1, chromaFailureNotified=false;
const keyCanvas=document.createElement('canvas');let keyContext;const manualOutputTracks=new Set();
function saveVideoPreferences(){try{localStorage.setItem(VIDEO_STORAGE,JSON.stringify({resolution:videoPreferences.resolution,fps:videoPreferences.fps,chromaEnabled:videoPreferences.chromaEnabled,mirrorCamera:videoPreferences.mirrorCamera,chromaSensitivity:videoPreferences.chromaSensitivity}));}catch{toast('Не удалось сохранить настройки видео.');}}
function syncVideoControls(){
  $('#videoResolution').value=videoPreferences.resolution;$('#videoFps').value=String(videoPreferences.fps);$('#chromaEnabled').checked=videoPreferences.chromaEnabled;$('#chromaSensitivity').value=String(videoPreferences.chromaSensitivity);$('#chromaSensitivity').disabled=!videoPreferences.chromaEnabled;$('#chromaValue').textContent=videoPreferences.chromaSensitivity;
  $('#videoQuality').textContent=`${videoPreferences.resolution}p · ${videoPreferences.fps} FPS`;
  const locked=recordStarting || liveStarting || liveWanted || !!state.socket || !!state.liveRecorder || !!state.recordRecorder;
  $('#videoResolution').disabled=locked;$('#videoFps').disabled=locked;
  $('#videoSettingsHint').textContent=locked?'Остановите эфир и запись, чтобы изменить качество.':'Для эфира и записи. Меняется до запуска. Фактическая частота зависит от устройства.';
}
function applyVideoSize(){canvas.width=videoPreferences.width;canvas.height=videoPreferences.height;lastDrawTime=null;}
function changeVideoQuality(){if(recordStarting || liveStarting || liveWanted || state.socket || state.liveRecorder || state.recordRecorder){syncVideoControls();return;}try{videoPreferences={...videoPreferences,...LumaVideo.settings($('#videoResolution').value,$('#videoFps').value)};applyVideoSize();saveVideoPreferences();syncVideoControls();}catch{syncVideoControls();toast('Неподдерживаемые настройки видео.');}}
$('#videoResolution').onchange=$('#videoFps').onchange=changeVideoQuality;
$('#chromaEnabled').onchange=()=>{videoPreferences.chromaEnabled=$('#chromaEnabled').checked;chromaFailureNotified=false;saveVideoPreferences();syncVideoControls();};
$('#chromaSensitivity').oninput=()=>{videoPreferences.chromaSensitivity=Number($('#chromaSensitivity').value);saveVideoPreferences();syncVideoControls();};
applyVideoSize();syncVideoControls();
function keyedVideo(video){
  if(keyedFrameNumber===frameNumber)return keyCanvas;
  const scale=Math.min(1,1280/video.videoWidth,720/video.videoHeight),width=Math.max(1,Math.round(video.videoWidth*scale)),height=Math.max(1,Math.round(video.videoHeight*scale));
  try{
    if(keyCanvas.width!==width || keyCanvas.height!==height){keyCanvas.width=width;keyCanvas.height=height;}
    keyContext ||= keyCanvas.getContext('2d',{willReadFrequently:true});
    keyContext.clearRect(0,0,width,height);keyContext.drawImage(video,0,0,width,height);
    const image=keyContext.getImageData(0,0,width,height);LumaVideo.applyGreenKey(image.data,videoPreferences.chromaSensitivity);keyContext.putImageData(image,0,0);keyedFrameNumber=frameNumber;return keyCanvas;
  }catch{if(!chromaFailureNotified){chromaFailureNotified=true;toast('Не удалось обработать хромакей: показывается исходное изображение.');}return video;}
}
const themeColors = { amber:'#efa15f', violet:'#c99bff', minimal:'#e4e2d9' };
let renderedFrames=0, mixer=null, voiceSourceId='', audioTestSourceId='', voiceLevels=Array(16).fill(0), toastTimer;
function toast(text) { const el = $('#toast'); el.textContent = text; el.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 5000); }
function videoFor(stream) { const video = document.createElement('video'); video.srcObject = stream; video.muted = true; video.playsInline = true; video.play().catch(()=>{}); return video; }
function cover(img, x, y, w, h, crop) { const iw = img.videoWidth || img.naturalWidth || img.width, ih = img.videoHeight || img.naturalHeight || img.height; if (!iw || !ih) return; const r=LumaCore.coverSourceRect(iw,ih,w,h,crop);ctx.drawImage(img,r.x,r.y,r.w,r.h,x,y,w,h); }
function scene(){return state.scenes.find(s=>s.id===state.scene) || state.scenes[0];}
function selectedObject(){return scene().objects.find(o=>o.id===state.selected);}
function saveScenes(){try{localStorage.setItem(STORAGE_KEY,JSON.stringify(state.scenes));localStorage.setItem('luma-active-scene-v1',state.scene);}catch{toast('Не удалось сохранить сцены в локальном хранилище.');}broadcastScenes();}
function uid(){return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2,9)}`;}
const objectLabels={text:'Текст',screen:'Экран',camera:'Камера',chat:'Чат','chat-line':'Чат в строку',game:'Игра'};
function rounded(x,y,w,h,r=12){ctx.beginPath();ctx.roundRect(x,y,w,h,r);}
const raceBackground=new Image();raceBackground.src='/race-bg.png';
function formatRaceTime(seconds){return `${String(Math.floor(seconds/60)).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`;}
function drawHorse(x,y,color,moving,now){
  ctx.save();ctx.translate(x,y+(moving?Math.sin(now/180)*1.5:0));ctx.fillStyle=color;ctx.strokeStyle=color;ctx.shadowColor=LumaCore.isDarkColor(color)?'rgba(255,255,255,.8)':'rgba(0,0,0,.8)';ctx.shadowBlur=5;ctx.lineWidth=3;ctx.lineCap='round';
  ctx.beginPath();ctx.ellipse(0,0,13,7,0,0,Math.PI*2);ctx.fill();
  ctx.beginPath();ctx.moveTo(7,-3);ctx.lineTo(12,-14);ctx.lineTo(20,-15);ctx.lineTo(23,-9);ctx.lineTo(16,-7);ctx.lineTo(14,1);ctx.closePath();ctx.fill();
  ctx.beginPath();ctx.moveTo(-11,-3);ctx.lineTo(-18,-9);ctx.stroke();
  const step=moving?Math.sin(now/170)*4:0;ctx.beginPath();ctx.moveTo(-8,4);ctx.lineTo(-10+step,12);ctx.moveTo(7,4);ctx.lineTo(9-step,12);ctx.stroke();
  ctx.fillStyle='#17241d';ctx.beginPath();ctx.arc(19,-12,1.2,0,Math.PI*2);ctx.fill();ctx.restore();
}
function drawRace(o,game,now,brand=true){
  ctx.save();ctx.translate(o.x,o.y);ctx.scale(o.w/1000,o.h/560);
  ctx.fillStyle='#14291e';ctx.fillRect(0,0,1000,560);if(raceBackground.complete && raceBackground.naturalWidth)cover(raceBackground,0,0,1000,560);
  ctx.fillStyle='rgba(8,21,17,.86)';ctx.fillRect(0,0,1000,560);
  ctx.strokeStyle='#d1a862';ctx.lineWidth=3;ctx.strokeRect(3,3,994,554);
  ctx.textAlign='left';ctx.textBaseline='middle';ctx.fillStyle='#d5af6b';ctx.font='bold 20px Arial';ctx.fillText(brand?'LUMA  /  ИГРА ДЛЯ ЧАТА':'ИГРА ДЛЯ ЧАТА',35,35);
  ctx.fillStyle='#fff5dd';ctx.font='bold 36px Arial';ctx.fillText('СКАЧКИ',35,80);
  const phase=game.phase;ctx.textAlign='right';ctx.fillStyle='#f4d190';ctx.font='bold 32px Arial';ctx.fillText(formatRaceTime(LumaCore.raceSecondsLeft(game,now)),965,57);
  ctx.font='bold 16px Arial';ctx.fillStyle='#cbbd9b';ctx.fillText(phase==='registration'?'ДО СТАРТА':phase==='racing'?'ДО ФИНИША':'СКАЧКИ ОКОНЧЕНЫ',965,88);
  const registrationPages=Math.max(1,Math.ceil(game.players.length/8));
  const registrationPage=Math.floor(Math.max(0,now-(game.registrationEndsAt-LumaCore.RACE_PREPARATION_MS))/5000)%registrationPages;
  const resultsPages=Math.max(1,Math.ceil(game.results.length/8));
  const resultsPage=phase==='finished'?Math.floor(Math.max(0,now-game.raceEndsAt)/8000)%resultsPages:0;
  const visible=phase==='registration'?game.players.slice(registrationPage*8,registrationPage*8+8):phase==='racing'?game.heats[game.heatIndex].players:phase==='finished'?game.results.slice(resultsPage*8,resultsPage*8+8):[];
  ctx.textAlign='left';ctx.font='20px Arial';ctx.fillStyle='#dbd6be';
  const subtitle=phase==='registration'?`Сбор игроков · записалось ${game.players.length} · забегов ${Math.ceil(game.players.length/8)} · стр. ${registrationPage+1}/${registrationPages}`:phase==='racing'?`Забег ${game.heatIndex+1} из ${game.heats.length} · участников ${visible.length}`:phase==='cancelled'?'Никто не записался — начните новый раунд':`Победители забегов · страница ${resultsPage+1} из ${resultsPages}`;
  ctx.fillText(subtitle,35,120,915);
  const firstY=158,rowHeight=41,trackStart=245,trackEnd=920;
  if(phase!=='finished'){ctx.setLineDash([5,5]);ctx.strokeStyle='rgba(244,219,162,.65)';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(trackEnd,139);ctx.lineTo(trackEnd,495);ctx.stroke();ctx.setLineDash([]);}
  for(let i=0;i<8;i++){
    const y=firstY+i*rowHeight,player=visible[i];ctx.fillStyle='rgba(255,255,255,.045)';ctx.fillRect(26,y-16,948,34);
    ctx.textAlign='left';ctx.textBaseline='middle';ctx.font='bold 16px Arial';const playerColor=player?LumaCore.viewerColor(player.player?.color || player.color,player.login):'#70847a';ctx.fillStyle=playerColor;ctx.shadowColor=LumaCore.isDarkColor(playerColor)?'rgba(255,255,255,.8)':'rgba(0,0,0,.8)';ctx.shadowBlur=4;
    if(phase==='finished'){
      if(player)ctx.fillText(`Забег ${player.heat}  ·  ${player.name}`,38,y,880);ctx.shadowBlur=0;
    }else{
      const number=phase==='registration'?registrationPage*8+i+1:i+1;
      ctx.fillText(player?`${number}. ${player.name}`:`${number}. Ожидание`,38,y,190);ctx.shadowBlur=0;
      ctx.strokeStyle='rgba(235,224,192,.20)';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(trackStart,y+12);ctx.lineTo(trackEnd,y+12);ctx.stroke();
      if(player){const progress=LumaCore.raceProgress(game,player,now);drawHorse(trackStart+progress*(trackEnd-trackStart),y-1,playerColor,phase==='racing',now+i*130);}
    }
  }
  const last=game.results[game.results.length-1];ctx.textAlign='center';
  if(phase==='registration'){
    ctx.fillStyle='rgba(32,54,38,.96)';ctx.fillRect(26,479,948,70);ctx.strokeStyle='#d1a862';ctx.lineWidth=2;ctx.strokeRect(26,479,948,70);
    ctx.fillStyle='#e5dbbd';ctx.font='bold 18px Arial';ctx.fillText('ДЛЯ УЧАСТИЯ ОТПРАВЬТЕ В ЧАТ TWITCH',500,499,910);
    ctx.fillStyle='#ffdc8f';ctx.font='bold 32px Arial';ctx.fillText('!скачки',500,528,910);
  }else{
    ctx.font='bold 18px Arial';ctx.fillStyle=phase==='finished'?'#f3ce83':'#afc1aa';
    const footer=phase==='finished'?`✦  ПОБЕДИТЕЛИ ${game.results.length} ЗАБЕГОВ  ✦`:phase==='racing'&&last?`Победитель забега ${last.heat}: ${last.name}`:phase==='racing'?'Удача на стороне смелых!':'Ожидаем нового забега';
    ctx.fillText(footer,500,524,920);
  }
  ctx.restore();
}
// The bottom overlay always shows the newest Twitch message, without wrapping.
function fitChatLine(text,maxWidth){
  const chars=Array.from(String(text||'').replace(/\s+/gu,' ').trim());
  if(maxWidth<=0)return '';
  if(ctx.measureText(chars.join('')).width<=maxWidth)return chars.join('');
  if(ctx.measureText('…').width>maxWidth)return '';
  let low=0,high=chars.length;
  while(low<high){const mid=Math.ceil((low+high)/2);if(ctx.measureText(chars.slice(0,mid).join('')+'…').width<=maxWidth)low=mid;else high=mid-1;}
  return chars.slice(0,low).join('')+'…';
}
function drawChatLine(o,m,color){
  if(!m)return; // No placeholder is broadcast before the first message.
  ctx.fillStyle='rgba(18,17,17,.86)';rounded(o.x,o.y,o.w,o.h,Math.min(12,o.h/2,o.w/2));ctx.fill();
  ctx.fillStyle=color;ctx.fillRect(o.x,o.y,4,o.h);
  const padding=Math.min(18,o.w*.06),space=Math.max(4,Math.min(12,o.w*.02)),available=Math.max(0,o.w-padding*2);
  const size=Math.max(12,Math.min(28,o.h*.48));ctx.textAlign='left';ctx.textBaseline='middle';
  const chatColor=LumaCore.viewerColor(m.color,m.login);ctx.fillStyle=chatColor;ctx.shadowColor=LumaCore.isDarkColor(chatColor)?'rgba(255,255,255,.8)':'rgba(0,0,0,.8)';ctx.shadowBlur=4;
  ctx.font=`bold ${size}px Arial`;const name=fitChatLine(`${m.user}:`,Math.max(0,available*.35));const nameWidth=ctx.measureText(name).width;
  ctx.fillText(name,o.x+padding,o.y+o.h/2);
  ctx.font=`${size}px Arial`;const message=fitChatLine(m.text,Math.max(0,available-nameWidth-space));ctx.fillText(message,o.x+padding+nameWidth+space,o.y+o.h/2);
}
function drawObject(o,color){
  if(!LumaCore.isSceneObjectVisible(o,state.game))return;
  ctx.save();ctx.beginPath();ctx.rect(o.x,o.y,o.w,o.h);ctx.clip();
  if(o.type==='text') {
    const size=Math.max(16,Math.min(72,o.h*.62));ctx.fillStyle='#fff8ef';ctx.shadowColor='rgba(0,0,0,.8)';ctx.shadowBlur=12;ctx.font=`700 ${size}px Manrope, Arial`;ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(o.text||'Текст',o.x+o.w/2,o.y+o.h/2,o.w-12);
  } else if(o.type==='camera' || o.type==='screen') {
    const v=state[o.type]?.video;
    if(v?.readyState>=2) {
      const crop=o.type==='camera' ? state.camera?.crop : null;
      const keyed=o.type==='camera' && videoPreferences.chromaEnabled && v.videoWidth && v.videoHeight;
      const image=keyed?keyedVideo(v):v;const iw=image.videoWidth||image.width,ih=image.videoHeight||image.height;
      ctx.save();if(o.type==='camera' && videoPreferences.mirrorCamera){ctx.translate(o.x*2+o.w,0);ctx.scale(-1,1);}
      if(crop && iw && ih) {const d=LumaCore.containDestinationRect(iw,ih,o.w,o.h,crop);if(!keyed){ctx.fillStyle='#111';ctx.fillRect(o.x,o.y,o.w,o.h);}ctx.drawImage(image,crop.x*iw,crop.y*ih,crop.w*iw,crop.h*ih,o.x+d.x,o.y+d.y,d.w,d.h);}
      else cover(image,o.x,o.y,o.w,o.h);
      ctx.restore();
    }
    else {ctx.fillStyle='#252320';ctx.fillRect(o.x,o.y,o.w,o.h);ctx.fillStyle='#a6a29a';ctx.textAlign='center';ctx.textBaseline='middle';ctx.font='20px Arial';ctx.fillText(o.type==='screen'?'Подключите экран':'Подключите камеру',o.x+o.w/2,o.y+o.h/2,o.w-20);}
  } else if(o.type==='chat-line') {
    drawChatLine(o,state.messages[state.messages.length-1],color);
  } else if(o.type==='chat') {
    ctx.fillStyle='rgba(18,17,17,.82)';rounded(o.x,o.y,o.w,o.h);ctx.fill();ctx.textAlign='left';ctx.textBaseline='top';ctx.fillStyle=color;ctx.font='bold 22px Arial';ctx.fillText('ЧАТ TWITCH',o.x+20,o.y+16,o.w-40);
    ctx.font='18px Arial';let y=o.y+52; for(const m of state.messages.slice(-Math.max(0,Math.floor((o.h-55)/30)))){if(y+25>o.y+o.h)break;const chatColor=LumaCore.viewerColor(m.color,m.login);ctx.fillStyle=chatColor;ctx.shadowColor=LumaCore.isDarkColor(chatColor)?'rgba(255,255,255,.8)':'rgba(0,0,0,.8)';ctx.shadowBlur=4;ctx.fillText(m.user+':',o.x+20,y,Math.min(o.w*.3,120));ctx.fillText(m.text,o.x+Math.min(o.w*.33,145),y,Math.max(10,o.w-Math.min(o.w*.33,145)-15));ctx.shadowBlur=0;y+=30;}
  } else if(o.type==='game' && state.game?.type==='race') {
    drawRace(o,state.game,Date.now(),showBrand);
  } else if(o.type==='game') {
    ctx.fillStyle='rgba(25,20,19,.93)';rounded(o.x,o.y,o.w,o.h);ctx.fill();ctx.strokeStyle=color;ctx.lineWidth=2;rounded(o.x+1,o.y+1,o.w-2,o.h-2);ctx.stroke();ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillStyle=color;ctx.font=`bold ${Math.max(14,Math.min(22,o.h*.10))}px Arial`;ctx.fillText('ИГРА ДЛЯ ЧАТА TWITCH',o.x+o.w/2,o.y+o.h*.18,o.w-20);
    ctx.fillStyle='#fff';ctx.font=`bold ${Math.max(16,Math.min(34,o.h*.15))}px Arial`;ctx.fillText(state.game.question,o.x+o.w/2,o.y+o.h*.43,o.w-30);
    ctx.font=`${Math.max(13,Math.min(22,o.h*.10))}px Arial`;ctx.fillStyle='#e7c8ab';const hint=state.game ? state.game.winner ? `Победитель: ${state.game.winner} · Ответ: ${state.game.answer}` : state.game.type==='guess'?'Напишите в чат: !число 5':'Напишите в чат: !ответ ваш ответ' : 'Ожидаем новый раунд';ctx.fillText(hint,o.x+o.w/2,o.y+o.h*.72,o.w-30);
  }
  ctx.restore();
  // Draw the camera frame after restoring the object clip so its visualizer can extend above it.
  if(o.type==='camera')LumaFrames.drawCamera(ctx,o,LumaFrames.cameraStyle(scene().cameraFrame),color,voiceLevels,videoPreferences.chromaEnabled,scene().voiceSettings);
}
function draw(timestamp=performance.now()) {
  requestAnimationFrame(draw);
  const interval=1000/videoPreferences.fps;
  if(lastDrawTime!==null && timestamp-lastDrawTime<interval-1)return;
  lastDrawTime=lastDrawTime===null || timestamp-lastDrawTime>interval*2 ? timestamp : lastDrawTime+interval;frameNumber++;renderedFrames++;
  // Scene coordinates remain 1280 × 720 regardless of the output canvas size.
  ctx.setTransform(canvas.width/1280,0,0,canvas.height/720,0,0);
  const w=1280,h=720,color=themeColors[state.theme];ctx.fillStyle='#1c1714';ctx.fillRect(0,0,w,h);const background=getBackgroundImage(scene().background||'studio');if(background?.complete && background.naturalWidth)cover(background,0,0,w,h);
  ctx.fillStyle=state.theme==='violet'?'rgba(35,15,58,.42)':state.theme==='minimal'?'rgba(18,20,19,.44)':'rgba(24,15,10,.42)';ctx.fillRect(0,0,w,h);
  voiceLevels=mixer ? mixer.spectrum(voiceSourceId) : Array(16).fill(0);
  scene().objects.forEach(o=>drawObject(o,color));LumaFrames.drawScene(ctx,LumaFrames.sceneStyle(scene().frame));
  for(const track of manualOutputTracks){try{track.requestFrame();}catch{manualOutputTracks.delete(track);}}
}
function getBackgroundImage(id){
  const item=backgroundItems.find(bg=>bg.id===id) || backgroundItems[0];
  if(!backgroundImages.has(item.id)){const img=new Image();img.src=item.url;backgroundImages.set(item.id,img);}
  return backgroundImages.get(item.id);
}
function renderBackgrounds(){
  const grid=$('#backgroundGrid');grid.replaceChildren();
  backgroundItems.forEach(item=>{
    const wrapper=document.createElement('div');wrapper.className='background-item';
    const button=document.createElement('button');button.type='button';button.className='background-choice'+((scene().background||'studio')===item.id?' selected':'');button.setAttribute('aria-pressed',String((scene().background||'studio')===item.id));
    const image=document.createElement('img');image.src=item.url;image.alt='';const name=document.createElement('span');name.textContent=item.name;
    button.append(image,name);button.onclick=()=>{scene().background=item.id;saveScenes();renderBackgrounds();};wrapper.append(button);
    if(item.custom){const remove=document.createElement('button');remove.type='button';remove.className='background-remove';remove.title='Удалить загруженный фон';remove.setAttribute('aria-label',`Удалить фон ${item.name}`);remove.textContent='×';remove.onclick=async()=>{if(!confirm(`Удалить фон «${item.name}»? Сцены с ним вернутся к фону студии.`))return;try{await backgroundStore.remove(item.id);for(const s of state.scenes)if(s.background===item.id)s.background='studio';saveScenes();const idx=backgroundItems.indexOf(item);if(idx>=0)backgroundItems.splice(idx,1);backgroundImages.delete(item.id);URL.revokeObjectURL(item.url);renderBackgrounds();}catch(e){toast(e.message);}};wrapper.append(remove);}
    grid.append(wrapper);
  });
}
function previewImage(blob){return new Promise((resolve,reject)=>{const url=URL.createObjectURL(blob),img=new Image();img.onload=()=>{try{LumaBackgrounds.validateDimensions(img.naturalWidth,img.naturalHeight);resolve({img,url});}catch(e){URL.revokeObjectURL(url);reject(e);}};img.onerror=()=>{URL.revokeObjectURL(url);reject(new Error('Не удалось прочитать изображение.'));};img.src=url;});}
$('#backgroundUpload').onchange=async e=>{
  const file=e.target.files?.[0];e.target.value='';if(!file)return;const targetScene=scene();let preview;
  try{LumaBackgrounds.validateFile(file);preview=await previewImage(file);const item={id:`custom:${uid()}`,name:file.name.slice(0,60)||'Мой фон',blob:file};await backgroundStore.put(item);const entry={id:item.id,name:item.name,url:preview.url,custom:true};backgroundItems.push(entry);backgroundImages.set(entry.id,preview.img);if(state.scenes.includes(targetScene)){targetScene.background=entry.id;saveScenes();}renderBackgrounds();toast('Фон загружен и сохранён на этом устройстве.');}
  catch(error){if(preview)URL.revokeObjectURL(preview.url);toast(error.message || 'Не удалось сохранить фон.');}
};
const backgroundsReady=backgroundStore.list().then(items=>{for(const item of items){if(typeof item.id!=='string' || !item.id.startsWith('custom:') || !item.blob)continue;const url=URL.createObjectURL(item.blob);backgroundItems.push({id:item.id,name:String(item.name||'Мой фон').slice(0,60),url,custom:true});}renderBackgrounds();}).catch(()=>{toast('Загруженные фоны недоступны: проверьте локальное хранилище.');});
function renderFrames(){
  $('#sceneFrame').value=LumaFrames.sceneStyle(scene().frame);$('#cameraFrame').value=LumaFrames.cameraStyle(scene().cameraFrame);
  const options=LumaFrames.voiceSettings(scene().voiceSettings);$('#voiceColorMode').value=options.mode;$('#voiceColorStart').value=options.start;$('#voiceColorEnd').value=options.end;
  $('#voiceColorControls').hidden=scene().cameraFrame!=='voice';$('#voiceEndControl').hidden=options.mode!=='gradient';$('#showBrand').checked=showBrand;$('.canvas-corner').hidden=!showBrand;
}
function updateVoiceSettings(){scene().voiceSettings=LumaFrames.voiceSettings({mode:$('#voiceColorMode').value,start:$('#voiceColorStart').value,end:$('#voiceColorEnd').value});saveScenes();renderFrames();}
$('#voiceColorMode').onchange=updateVoiceSettings;$('#voiceColorStart').oninput=updateVoiceSettings;$('#voiceColorEnd').oninput=updateVoiceSettings;
$('#showBrand').onchange=()=>{showBrand=$('#showBrand').checked;try{localStorage.setItem(BRAND_STORAGE,String(showBrand));}catch{toast('Не удалось сохранить настройку логотипа.');}renderFrames();};
$('#sceneFrame').onchange=()=>{scene().frame=LumaFrames.sceneStyle($('#sceneFrame').value);saveScenes();};
$('#cameraFrame').onchange=()=>{scene().cameraFrame=LumaFrames.cameraStyle($('#cameraFrame').value);saveScenes();renderFrames();};
function renderScenes(){
  const container=$('#scenes');container.replaceChildren();
  state.scenes.forEach((s,i)=>{const b=document.createElement('button');b.className='scene'+(s.id===state.scene?' selected':'');b.dataset.scene=s.id;const thumb=document.createElement('div');thumb.className='scene-thumb '+(['thumb-start','thumb-live','thumb-break'][i%3]);const title=document.createElement('span');title.textContent=s.name.toUpperCase();thumb.append(title);const info=document.createElement('div');info.className='scene-info';const group=document.createElement('div');const name=document.createElement('b');name.textContent=s.name;const sub=document.createElement('small');sub.textContent=`Объектов: ${s.objects.length}`;group.append(name,sub);const check=document.createElement('span');check.className='scene-check';check.textContent='✓';info.append(group,check);b.append(thumb,info);b.onclick=()=>switchScene(s.id);container.append(b);});
  $('#sceneCount').textContent=state.scenes.length;$('#previewScene').textContent=$('#footerScene').textContent=scene().name;updateGameVisibility();renderBackgrounds();renderFrames();broadcastScenes();
}
function switchScene(id){if(!state.scenes.some(s=>s.id===id))return;const dialog=$('#objectSettingsDialog');if(dialog?.open)dialog.close();state.scene=id;state.selected=null;try{localStorage.setItem('luma-active-scene-v1',id);}catch{toast('Не удалось сохранить выбранную сцену.');}renderScenes();renderEditor();}
function objectName(o){return objectLabels[o.type]+(o.type==='text'?`: ${o.text.slice(0,24)}`:'')+(o.type==='game'&&!LumaCore.isSceneObjectVisible(o,state.game)?' (скрыта)':'');}
function renderLayers(){
  const objects=scene().objects,list=$('#layerList');list.replaceChildren();
  if(!objects.length){const empty=document.createElement('div');empty.className='layer-empty';empty.textContent='На сцене пока нет блоков.';list.append(empty);}
  [...objects].reverse().forEach((o,i)=>{const button=document.createElement('button');button.type='button';button.className='layer-item'+(o.id===state.selected?' selected':'');button.setAttribute('aria-pressed',String(o.id===state.selected));const order=document.createElement('span');order.className='layer-number';order.textContent=String(i+1);const label=document.createElement('span');label.className='layer-name';label.textContent=objectName(o);button.append(order,label);button.onclick=()=>{state.selected=o.id;renderEditor();};list.append(button);});
  const index=objects.findIndex(o=>o.id===state.selected);$('#layerUp').disabled=index<0||index===objects.length-1;$('#layerDown').disabled=index<=0;
  $('#layerHint').textContent=index<0?'Выберите блок и измените его порядок.':`Слой ${objects.length-index} из ${objects.length} · 1 — самый верхний`;
}
function changeLayer(direction){if(!LumaCore.moveSceneObject(scene(),state.selected,direction))return;saveScenes();renderEditor();}
$('#layerUp').onclick=()=>changeLayer('up');$('#layerDown').onclick=()=>changeLayer('down');
function renderEditor(){
  $('#editorPanel').hidden=!state.editing;$('#editBtn').classList.toggle('selected',state.editing);$('#editBtn').textContent=state.editing?'✓ Готово':'✎ Редактировать';
  const select=$('#objectSelect');select.replaceChildren();const empty=document.createElement('option');empty.value='';empty.textContent='Выберите объект';select.append(empty);scene().objects.forEach(o=>{const option=document.createElement('option');option.value=o.id;option.textContent=objectName(o);select.append(option);});select.value=state.selected||'';
  renderLayers();const o=selectedObject();$('#objectText').hidden=!o || o.type!=='text';if(o?.type==='text')$('#objectText').value=o.text;$('#deleteObjectBtn').disabled=!o;$('#configureObjectBtn').disabled=!o;
  const box=$('#selectionBox');box.hidden=!state.editing || !o || !LumaCore.isSceneObjectVisible(o,state.game);if(o && state.editing && !box.hidden){box.style.left=`${o.x/1280*100}%`;box.style.top=`${o.y/720*100}%`;box.style.width=`${o.w/1280*100}%`;box.style.height=`${o.h/720*100}%`;$('#selectionName').textContent=objectLabels[o.type];}
}
$('#editBtn').onclick=()=>{state.editing=!state.editing;if(state.editing){LumaPanels.expand('previewSection');LumaPanels.expand('scenesSection');}renderEditor();};
$('#addSceneBtn').onclick=()=>{LumaPanels.expand('scenesSection');$('#sceneName').value='';$('#sceneDialog').showModal();};$('#closeSceneDialog').onclick=()=>$('#sceneDialog').close();
$('#sceneForm').onsubmit=e=>{e.preventDefault();const name=$('#sceneName').value.trim();if(!name)return;const s={id:uid(),name,background:'studio',frame:'none',cameraFrame:'auto',objects:[]};state.scenes.push(s);state.scene=s.id;state.selected=null;state.editing=true;saveScenes();renderScenes();renderEditor();$('#sceneDialog').close();};
$('#deleteSceneBtn').onclick=()=>{if(state.scenes.length===1)return toast('Должна остаться хотя бы одна сцена.');if(!confirm(`Удалить сцену «${scene().name}»?`))return;state.scenes=state.scenes.filter(s=>s.id!==state.scene);state.scene=state.scenes[0].id;state.selected=null;saveScenes();renderScenes();renderEditor();};
function addObject(type){const sizes={text:{x:240,y:260,w:800,h:90,text:'Новый текст'},screen:{x:0,y:0,w:1280,h:720},camera:{x:920,y:430,w:300,h:200},chat:{x:800,y:100,w:400,h:360},'chat-line':{x:40,y:640,w:1200,h:56},game:state.game?.type==='race'?{x:80,y:45,w:1120,h:630}:{x:300,y:170,w:680,h:300}};const o={id:uid(),type,...sizes[type]};scene().objects.push(o);state.selected=o.id;saveScenes();renderScenes();renderEditor();return o;}
$$('[data-add]').forEach(b=>b.onclick=()=>addObject(b.dataset.add));
$('#objectSelect').onchange=e=>{state.selected=e.target.value||null;renderEditor();};
$('#objectText').oninput=e=>{const o=selectedObject();if(o?.type==='text'){o.text=e.target.value;saveScenes();renderLayers();const opt=[...$('#objectSelect').options].find(option=>option.value===o.id);if(opt)opt.textContent=objectName(o);}};
$('#deleteObjectBtn').onclick=()=>{scene().objects=scene().objects.filter(o=>o.id!==state.selected);state.selected=null;saveScenes();renderScenes();renderEditor();};
let drag=null;const previewWrap=$('.preview-wrap');
function point(e){const r=canvas.getBoundingClientRect();return {x:(e.clientX-r.left)*1280/r.width,y:(e.clientY-r.top)*720/r.height};}
function objectAt(p){return [...scene().objects].reverse().find(o=>LumaCore.isSceneObjectVisible(o,state.game) && p.x>=o.x && p.x<=o.x+o.w && p.y>=o.y && p.y<=o.y+o.h);}
previewWrap.addEventListener('pointerdown',e=>{if(!state.editing)return;const p=point(e);const resize=e.target.id==='resizeHandle';let o=resize?selectedObject():objectAt(p);state.selected=o?.id||null;renderEditor();if(!o)return;e.preventDefault();drag={start:p,original:{...o},resize};previewWrap.setPointerCapture(e.pointerId);});
previewWrap.addEventListener('pointermove',e=>{if(!drag)return;const o=selectedObject();if(!o)return;const p=point(e),dx=p.x-drag.start.x,dy=p.y-drag.start.y,r=drag.original;Object.assign(o,LumaCore.clampRect(drag.resize?{x:r.x,y:r.y,w:Math.min(1280-r.x,r.w+dx),h:Math.min(720-r.y,r.h+dy)}:{x:r.x+dx,y:r.y+dy,w:r.w,h:r.h}));renderEditor();});
function stopDrag(){if(drag){drag=null;saveScenes();}}previewWrap.addEventListener('pointerup',stopDrag);previewWrap.addEventListener('pointercancel',stopDrag);
previewWrap.addEventListener('dblclick',e=>{if(!state.editing || e.target.id==='resizeHandle')return;const o=objectAt(point(e));if(!o)return;state.selected=o.id;renderEditor();openObjectSettings(o);});
renderScenes();renderEditor();draw();
function renderTheme(){$$('.theme').forEach(el=>el.classList.toggle('selected',el.dataset.theme===state.theme));}
$$('.theme').forEach(button => button.addEventListener('click',()=>{state.theme=button.dataset.theme;try{localStorage.setItem('luma-theme-v1',state.theme);}catch{toast('Не удалось сохранить тему.');}renderTheme();}));renderTheme();
function showSection(name,scroll=true){
  const view=LumaNavigation.select(name);if(!view)return;
  const panels=LumaNavigation.views.studio.panels;for(const id of panels)document.getElementById(id).hidden=!view.panels.includes(id);
  const bottom=$('.bottom-grid'),main=$('.main-column'),right=$('.right-column'),workspace=$('.workspace');
  bottom.hidden=$('#sourcesSection').hidden && $('#audioSection').hidden;
  main.hidden=$('#previewSection').hidden && $('#scenesSection').hidden && bottom.hidden;
  right.hidden=['framesSection','videoSettingsSection','platformsSection','chatSection','twitchSettingsSection','backgroundsSection','themesSection','backupSection','studioTip'].every(id=>document.getElementById(id).hidden);
  workspace.classList.toggle('single-column',main.hidden||right.hidden);
  $$('.nav').forEach(button=>{const active=button.dataset.go===name;button.classList.toggle('active',active);if(active)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');});
  $('#breadcrumbSection').textContent=view.label;$('#pageTitle').textContent=view.title;$('#pageDescription').textContent=view.description;
  if(scroll)window.scrollTo({top:0,behavior:'auto'});
}
$$('.nav').forEach(button=>button.addEventListener('click',()=>showSection(button.dataset.go)));
showSection('studio',false);
$('#helpButton').onclick=$('#helpTop').onclick=()=>$('#helpDialog').showModal(); $('#closeHelp').onclick=()=>$('#helpDialog').close();
$('#openScenePanel').onclick=async()=>{
  if(!scenePanelChannel || !scenePanelToken){toast('Панель сцен недоступна в этом браузере.');return;}
  try{
    if(globalThis.lumaWindows?.openScenes)await globalThis.lumaWindows.openScenes(scenePanelToken);
    else if(scenePanelWindow && !scenePanelWindow.closed)scenePanelWindow.focus();
    else {scenePanelWindow=window.open(`/scene-remote.html#${scenePanelToken}`,'luma-scenes-'+scenePanelToken,'popup,width=220,height=110');if(!scenePanelWindow)throw Error('popup blocked');}
    broadcastScenes();
  }catch{toast('Не удалось открыть панель сцен. Разрешите всплывающие окна и повторите.');}
};

$('#fullscreenBtn').onclick=()=>canvas.requestFullscreen?.();
// Double-click and the keyboard-accessible button share the same settings dialog.
const objectSettingsDialog=$('#objectSettingsDialog');
function openObjectSettings(o){
  if(!o || !state.editing)return;
  $('#objectSettingsTitle').textContent=`Настройка: ${objectLabels[o.type]}`;
  const descriptions={text:'Измените текст выбранного объекта.',camera:'Подключите веб-камеру или используйте окно вместо неё.',screen:'Выберите источник демонстрации.',chat:'Выберите отображение чата на текущей сцене.','chat-line':'Выберите отображение чата на текущей сцене.',game:'Откройте управление играми и видимостью на сцене.'};
  $('#objectSettingsDescription').textContent=descriptions[o.type]||'';
  $('#objectSettingsText').hidden=o.type!=='text';$('#objectSettingsCamera').hidden=o.type!=='camera';$('#objectSettingsScreen').hidden=o.type!=='screen';$('#objectSettingsChat').hidden=!['chat','chat-line'].includes(o.type);$('#objectSettingsGame').hidden=o.type!=='game';
  if(o.type==='text')$('#objectSettingsTextInput').value=o.text;
  if(LumaCore.chatLayout(o.type))$('#chatLayoutSelect').value=LumaCore.chatLayout(o.type);
  $('#mirrorCamera').checked=videoPreferences.mirrorCamera;
  $('#objectUseCamera').textContent=state.camera?.mode==='camera'?'Переподключить веб-камеру':'Подключить веб-камеру';
  $('#objectEditCrop').hidden=state.camera?.mode!=='window';$('#objectDisconnectCamera').hidden=!state.camera;$('#objectDisconnectScreen').hidden=!state.screen;
  objectSettingsDialog.showModal();if(o.type==='text')$('#objectSettingsTextInput').focus();
}
$('#configureObjectBtn').onclick=()=>openObjectSettings(selectedObject());
$('#closeObjectSettings').onclick=$('#doneObjectSettings').onclick=()=>objectSettingsDialog.close();
$('#chatLayoutSelect').onchange=e=>{const o=selectedObject();if(!LumaCore.setChatLayout(o,e.target.value))return;saveScenes();renderEditor();$('#objectSettingsTitle').textContent=`Настройка: ${objectLabels[o.type]}`;};
$('#objectSettingsTextInput').oninput=e=>{const o=selectedObject();if(o?.type!=='text')return;o.text=e.target.value;saveScenes();renderEditor();};
$('#mirrorCamera').onchange=()=>{videoPreferences.mirrorCamera=$('#mirrorCamera').checked;saveVideoPreferences();};
$('#objectUseCamera').onclick=()=>{objectSettingsDialog.close();connectVideo('camera');};
$('#objectUseWindow').onclick=()=>{objectSettingsDialog.close();$('#fragmentBtn').click();};
$('#objectEditCrop').onclick=()=>{objectSettingsDialog.close();$('#editCropBtn').click();};
$('#objectDisconnectCamera').onclick=()=>{objectSettingsDialog.close();disconnectSource('camera');};
$('#objectChooseScreen').onclick=()=>{objectSettingsDialog.close();connectVideo('screen');};
$('#objectDisconnectScreen').onclick=()=>{objectSettingsDialog.close();disconnectSource('screen');};
function goToChatSettings(target){objectSettingsDialog.close();showSection('chat',false);LumaPanels.expand('chatSection');document.getElementById(target).scrollIntoView({behavior:'smooth',block:'center'});document.getElementById(target).focus({preventScroll:true});}
$('#objectGoChat').onclick=()=>goToChatSettings('chatConnectBtn');$('#objectGoGame').onclick=()=>goToChatSettings('gameType');
$('#chatSceneSettingsBtn').onclick=()=>{
  const selected=selectedObject();let object=LumaCore.chatLayout(selected?.type)?selected:[...scene().objects].reverse().find(o=>LumaCore.chatLayout(o.type));
  showSection('scenes',false);LumaPanels.expand('previewSection');LumaPanels.expand('scenesSection');state.editing=true;
  if(!object){object=addObject('chat');toast('Чат добавлен на текущую сцену. Выберите его вид.');}
  state.selected=object.id;renderEditor();openObjectSettings(object);
};


function disconnectSource(kind) {
  const old=state[kind];state[kind]=null;if(old)old.stream.getTracks().forEach(t=>t.stop());updateSources();
}
function setSource(kind,stream,mode,crop=null) {
  const old=state[kind];const source={stream,video:videoFor(stream),mode,crop};state[kind]=source;
  stream.getVideoTracks()[0].addEventListener('ended',()=>{if(state[kind]===source){state[kind]=null;updateSources();toast(mode==='window'?'Захват окна завершён.':'Источник отключён.');}});
  if(old)old.stream.getTracks().forEach(t=>t.stop());updateSources();
}
async function connectVideo(kind) {
  try {
    const stream = kind==='screen' ? await navigator.mediaDevices.getDisplayMedia(LumaVideo.displayOptions()) : await navigator.mediaDevices.getUserMedia({video:true,audio:false});
    setSource(kind,stream,kind==='screen'?'screen':'camera');
    toast('Источник подключён. Он используется в соответствующих объектах на всех сценах.');
  } catch(e) { toast('Источник не изменён. Проверьте разрешения системы или повторите выбор.'); }
}
async function toggleVideo(kind) {
  if (state[kind] && (kind==='screen' || state[kind].mode==='camera')) { disconnectSource(kind); return; }
  await connectVideo(kind);
}
function updateSources(){
  const screen=!!state.screen, camera=state.camera?.mode==='camera', fragment=state.camera?.mode==='window';
  $('#screenState').textContent=screen?'Подключён · нажмите, чтобы отключить':'Не подключён';$('#screenBtn .source-add').textContent=screen?'✓':'+';
  $('#cameraState').textContent=camera?'Подключена · нажмите, чтобы отключить':fragment?'Заменена фрагментом окна':'Не подключена';$('#cameraBtn .source-add').textContent=camera?'✓':'+';
  const cursorReports=[];if(screen)cursorReports.push('Экран: '+LumaVideo.cursorStatus(state.screen.stream));if(fragment)cursorReports.push('Окно вместо камеры: '+LumaVideo.cursorStatus(state.camera.stream));$('#cursorHint').textContent=cursorReports.join(' ')||'При захвате экрана или окна студия запрашивает скрытие курсора, но система может его проигнорировать.';
  $('#fragmentState').textContent=fragment?'Подключено · нажмите, чтобы выбрать другое окно':'Выберите окно и фрагмент';$('#fragmentBtn .source-add').textContent=fragment?'✓':'+';$('#fragmentActions').hidden=!fragment;
}
$('#screenBtn').onclick=()=>toggleVideo('screen');$('#cameraBtn').onclick=()=>toggleVideo('camera');
let cropSession=null,cropStart=null;
const cropVideo=$('#cropVideo'),cropStage=$('#cropStage'),cropDialog=$('#cropDialog');
function renderCrop(){if(!cropSession)return;const c=cropSession.crop,box=$('#cropSelection');box.style.left=`${c.x*100}%`;box.style.top=`${c.y*100}%`;box.style.width=`${c.w*100}%`;box.style.height=`${c.h*100}%`;}
function showCrop(stream,existing){
  const track=stream.getVideoTracks()[0];if(!track || track.readyState==='ended'){toast('Захват окна уже завершён.');return;}
  cropSession={stream,existing,crop:existing?{...state.camera.crop}:{x:0,y:0,w:1,h:1},committed:false};
  cropSession.ended=()=>{if(cropSession?.stream===stream){toast('Захват окна завершён.');cropDialog.close();}};track.addEventListener('ended',cropSession.ended);
  cropVideo.srcObject=stream;cropVideo.onloadedmetadata=()=>{if(!cropSession || cropSession.stream!==stream)return;const ratio=cropVideo.videoWidth/cropVideo.videoHeight;if(ratio>0){cropStage.style.aspectRatio=`${cropVideo.videoWidth} / ${cropVideo.videoHeight}`;cropStage.style.width=`min(100%, ${Math.round(ratio*55)}vh)`;}};
  cropStage.style.aspectRatio='16 / 9';cropStage.style.width='100%';cropVideo.play().catch(()=>{});renderCrop();cropDialog.showModal();
}
$('#fragmentBtn').onclick=async()=>{
  try {const stream=await navigator.mediaDevices.getDisplayMedia(LumaVideo.displayOptions());showCrop(stream,false);}
  catch {toast('Окно не выбрано. Проверьте доступ к захвату экрана в настройках системы.');}
};
$('#editCropBtn').onclick=()=>{if(state.camera?.mode==='window')showCrop(state.camera.stream,true);};
$('#stopFragmentBtn').onclick=()=>{if(state.camera?.mode==='window')disconnectSource('camera');};
$('#closeCropDialog').onclick=()=>cropDialog.close();
cropDialog.addEventListener('close',()=>{const pending=cropSession;cropSession=null;cropStart=null;cropVideo.pause();cropVideo.srcObject=null;cropVideo.onloadedmetadata=null;if(pending){pending.stream.getVideoTracks()[0]?.removeEventListener('ended',pending.ended);if(!pending.existing && !pending.committed)pending.stream.getTracks().forEach(t=>t.stop());}});
$('#cropReset').onclick=()=>{if(cropSession){cropSession.crop={x:0,y:0,w:1,h:1};renderCrop();}};
$('#cropApply').onclick=()=>{if(!cropSession)return;const pending=cropSession;if(pending.crop.w<.02||pending.crop.h<.02){toast('Выделите область большего размера.');return;}if(pending.stream.getVideoTracks()[0]?.readyState==='ended'){toast('Захват окна завершён.');cropDialog.close();return;}if(pending.existing){if(state.camera?.stream!==pending.stream){cropDialog.close();return;}state.camera.crop={...pending.crop};}else{setSource('camera',pending.stream,'window',{...pending.crop});}pending.committed=true;cropDialog.close();toast('Фрагмент выбран. Он появится в объектах «Камера» на сценах.');};
function cropPoint(e){const r=cropStage.getBoundingClientRect();return {x:(e.clientX-r.left)/r.width,y:(e.clientY-r.top)/r.height};}
cropStage.addEventListener('pointerdown',e=>{if(!cropSession)return;e.preventDefault();cropStart=cropPoint(e);cropStage.setPointerCapture(e.pointerId);});
cropStage.addEventListener('pointermove',e=>{if(!cropStart||!cropSession)return;const p=cropPoint(e);cropSession.crop=LumaCore.selectionRect(cropStart.x,cropStart.y,p.x,p.y);renderCrop();});
function cropEnd(){if(!cropStart||!cropSession)return;cropStart=null;if(cropSession.crop.w<.02||cropSession.crop.h<.02){cropSession.crop={x:0,y:0,w:1,h:1};toast('Область слишком мала. Выберите фрагмент ещё раз.');renderCrop();}}
cropStage.addEventListener('pointerup',cropEnd);cropStage.addEventListener('pointercancel',cropEnd);
updateSources();
function ensureMixer(){
  if(!mixer){const context=new AudioContext();mixer=LumaAudio.create(context,item=>{if(voiceSourceId===item.id)voiceSourceId='';renderAudio();toast(`Источник «${item.name}» отключён.`);});}
  if(mixer.context.state==='suspended')mixer.context.resume().catch(()=>toast('Не удалось включить обработку звука. Проверьте разрешения.'));
  return mixer;
}
async function refreshAudioDevices(){
  try{const devices=await navigator.mediaDevices.enumerateDevices(),select=$('#audioDevice'),previous=select.value;select.replaceChildren();const def=document.createElement('option');def.value='';def.textContent='Аудиовход по умолчанию (не звук компьютера)';select.append(def);let n=0;for(const device of devices){if(device.kind!=='audioinput'||device.deviceId==='default')continue;const option=document.createElement('option');option.value=device.deviceId;option.textContent=device.label||`Аудиовход ${++n}`;select.append(option);}select.value=[...select.options].some(o=>o.value===previous)?previous:'';}
  catch{toast('Не удалось получить список аудиовходов. Проверьте разрешения.');}
}
$('#audioRefresh').onclick=async()=>{
  try{const permission=await navigator.mediaDevices.getUserMedia({audio:true});permission.getTracks().forEach(t=>t.stop());await refreshAudioDevices();toast('Список аудиовходов обновлён.');}
  catch{toast('Не удалось получить доступ к аудиовходам. Проверьте разрешение на микрофон.');}
};
function addedAudio(item){if(!voiceSourceId)voiceSourceId=item.id;audioTestSourceId=item.id;renderAudio();}
async function addAudioInput(id,label){
  if(id && mixer && [...mixer.sources.values()].some(item=>item.deviceId===id)){toast('Этот аудиовход уже добавлен в микшер.');return false;}
  let stream;try{ensureMixer();stream=await navigator.mediaDevices.getUserMedia({audio:{...(id?{deviceId:{exact:id}}:{}),echoCancellation:false,noiseSuppression:false,autoGainControl:false},video:false});const item=ensureMixer().addStream(label,stream);item.deviceId=id;addedAudio(item);await refreshAudioDevices();return true;}
  catch{stream?.getTracks().forEach(t=>t.stop());toast('Не удалось подключить аудиовход. Проверьте устройство и разрешения микрофона.');return false;}
}
$('#audioAdd').onclick=()=>{const select=$('#audioDevice');return addAudioInput(select.value,select.selectedOptions[0]?.textContent||'Аудиовход');};
const isWindows=globalThis.lumaPlatform==='win32'||(!globalThis.lumaPlatform && /Windows/i.test(navigator.userAgent));
if(isWindows){$('#gameAudioTitle').textContent='Звук игры в Windows';$('#gameAudioMac').hidden=true;$('#gameAudioWindows').hidden=false;$('#connectBlackHole').hidden=true;$('#connectWindowsAudio').hidden=false;}
$('#connectWindowsAudio').onclick=()=>{$('#gameAudioDialog').close();$('#audioCapture').click();};
$('#gameAudioHelpBtn').onclick=()=>$('#gameAudioDialog').showModal();$('#closeGameAudio').onclick=()=>$('#gameAudioDialog').close();
$('#connectBlackHole').onclick=async()=>{
  const button=$('#connectBlackHole'),status=$('#gameAudioStatus');button.disabled=true;status.textContent='Ищем BlackHole…';let permission;
  try{
    permission=await navigator.mediaDevices.getUserMedia({audio:true,video:false});permission.getTracks().forEach(t=>t.stop());permission=null;
    const devices=await navigator.mediaDevices.enumerateDevices(),candidates=devices.filter(d=>d.kind==='audioinput' && d.deviceId && /blackhole/i.test(d.label));
    if(!candidates.length){status.textContent='BlackHole не найден. Установите BlackHole 2ch, затем обновите список и повторите.';return;}
    const device=candidates.find(d=>/blackhole\s*2ch/i.test(d.label))||candidates[0];
    if(await addAudioInput(device.deviceId,`Звук компьютера · ${device.label}`)){status.textContent='Источник добавлен. Включите звук игры и проверьте сигнал в микшере.';$('#gameAudioDialog').close();$('#audioTestResult').textContent='Включите звук игры и нажмите «Проверить звук» для выбранного источника.';}
    else status.textContent='Проверьте микшер: источник уже добавлен или доступ к нему не разрешён.';
  }catch{status.textContent='Не удалось получить список аудиовходов. Разрешите доступ к микрофону в macOS и повторите.';}
  finally{permission?.getTracks().forEach(t=>t.stop());button.disabled=false;}
};
$('#audioCapture').onclick=async()=>{
  const button=$('#audioCapture');if(button.disabled)return;if(mixer && [...mixer.sources.values()].some(item=>item.kind==='system')){toast('Системный звук уже подключён.');return;}button.disabled=true;
  let stream;try{ensureMixer();stream=await navigator.mediaDevices.getDisplayMedia(LumaVideo.displayOptions(true));if(!stream.getAudioTracks().some(t=>t.readyState!=='ended')){stream.getTracks().forEach(t=>t.stop());toast('Системный звук недоступен. Проверьте настройки системы или подключите виртуальный аудиовход.');return;}const item=ensureMixer().addStream('Звук экрана / системы',stream,'system');addedAudio(item);toast('Звук подключён. Проверьте индикатор и сделайте пробную запись: источник может передавать тишину.');}
  catch{stream?.getTracks().forEach(t=>t.stop());toast('Не удалось захватить звук. Проверьте разрешения или используйте виртуальный аудиовход.');}finally{button.disabled=false;}
};
$('#musicFile').onchange=async e=>{
  const file=e.target.files?.[0];e.target.value='';if(!file)return;let url,item,audio;
  try{ensureMixer();url=URL.createObjectURL(file);audio=new Audio();audio.src=url;audio.loop=true;item=ensureMixer().addElement(`Музыка: ${file.name}`,audio,()=>{audio.pause();audio.removeAttribute('src');audio.load();URL.revokeObjectURL(url);});item.element=audio;addedAudio(item);await audio.play();renderAudio();}
  catch{if(item)mixer.remove(item.id);else if(url)URL.revokeObjectURL(url);if(voiceSourceId===item?.id)voiceSourceId='';renderAudio();toast('Не удалось воспроизвести этот аудиофайл.');}
};
$('#audioMonitor').onchange=e=>{try{ensureMixer().setMonitor(e.target.checked);}catch{e.target.checked=false;toast('Прослушивание недоступно.');}};
$('#voiceSource').onchange=e=>{voiceSourceId=e.target.value;};
$('#audioTestSource').onchange=e=>{audioTestSourceId=e.target.value;};
let audioTestTimer=null;
$('#audioTest').onclick=()=>{
  clearInterval(audioTestTimer);const item=mixer?.sources.get(audioTestSourceId),output=$('#audioTestResult');
  if(!item){output.textContent='Сначала выберите подключённый источник для проверки.';return;}
  if(item.muted||item.volume===0){output.textContent='Источник заглушён или громкость равна нулю. Включите звук и повторите проверку.';return;}
  let samples=0,peak=0;output.textContent='Проверяем 5 секунд. Включите музыку или говорите в микрофон…';
  audioTestTimer=setInterval(()=>{if(!mixer.sources.has(item.id)){clearInterval(audioTestTimer);output.textContent='Источник отключён во время проверки.';return;}peak=Math.max(peak,...mixer.spectrum(item.id));if(++samples>=25){clearInterval(audioTestTimer);output.textContent=peak>.04?'Сигнал обнаружен. Сделайте пробную запись и проверьте уровень и эхо.':'Сигнал не обнаружен. Проверьте источник, громкость и разрешения системы; для системного звука может понадобиться виртуальный вход.';}},200);
};
function renderAudio(){
  const list=$('#audioSources'),select=$('#voiceSource'),testSelect=$('#audioTestSource');list.replaceChildren();select.replaceChildren();testSelect.replaceChildren();const none=document.createElement('option');none.value='';none.textContent='Нет источника';select.append(none);const testNone=document.createElement('option');testNone.value='';testNone.textContent='Нет источника';testSelect.append(testNone);
  const items=mixer?[...mixer.sources.values()]:[];
  if(!items.length){const empty=document.createElement('div');empty.className='audio-empty';empty.textContent='Источники ещё не добавлены';list.append(empty);}
  if(voiceSourceId&&!items.some(item=>item.id===voiceSourceId))voiceSourceId='';if(audioTestSourceId&&!items.some(item=>item.id===audioTestSourceId))audioTestSourceId='';
  for(const item of items){
    const option=document.createElement('option');option.value=item.id;option.textContent=item.name;select.append(option);const testOption=document.createElement('option');testOption.value=item.id;testOption.textContent=item.name;testSelect.append(testOption);
    const row=document.createElement('div');row.className='mixer-item';const head=document.createElement('div');head.className='mixer-head';const name=document.createElement('span');name.className='mixer-name';name.textContent=item.name;name.title=item.name;head.append(name);
    if(item.element){const play=document.createElement('button');play.type='button';play.className='small-button';play.textContent=item.element.paused?'▶':'Ⅱ';play.title=item.element.paused?'Воспроизвести':'Пауза';play.onclick=async()=>{try{if(item.element.paused)await item.element.play();else item.element.pause();renderAudio();}catch{toast('Не удалось воспроизвести аудиофайл.');}};head.append(play);}
    const mute=document.createElement('button');mute.type='button';mute.className='small-button'+(item.muted?' muted':'');mute.textContent=item.muted?'Включить':'Мьют';mute.setAttribute('aria-label',`${item.muted?'Включить':'Выключить'} звук: ${item.name}`);mute.onclick=()=>{mixer.setMuted(item.id,!item.muted);renderAudio();};head.append(mute);
    const remove=document.createElement('button');remove.type='button';remove.className='small-button';remove.textContent='×';remove.title='Удалить источник';remove.setAttribute('aria-label',`Удалить источник ${item.name}`);remove.onclick=()=>{mixer.remove(item.id);if(voiceSourceId===item.id)voiceSourceId='';renderAudio();};head.append(remove);row.append(head);
    const volume=document.createElement('div');volume.className='mixer-volume';const slider=document.createElement('input');slider.type='range';slider.min='0';slider.max='100';slider.value=String(Math.round(item.volume*100));slider.setAttribute('aria-label',`Громкость ${item.name}`);const value=document.createElement('span');value.textContent=slider.value+'%';slider.oninput=()=>{mixer.setVolume(item.id,Number(slider.value)/100);value.textContent=slider.value+'%';};volume.append(slider,value);row.append(volume);
    const meter=document.createElement('div');meter.className='mixer-meter';const fill=document.createElement('span');fill.dataset.meterId=item.id;meter.append(fill);row.append(meter);list.append(row);
  }
  select.value=voiceSourceId;testSelect.value=audioTestSourceId;
}
function updateAudioMeters(){if(!mixer)return;for(const el of $$('.mixer-meter span')){const levels=mixer.spectrum(el.dataset.meterId,8);el.style.width=Math.min(100,Math.max(...levels)*100)+'%';}}
setInterval(updateAudioMeters,120);refreshAudioDevices();
function outputStream(){const activeMixer=ensureMixer();let stream=canvas.captureStream(0);const track=stream.getVideoTracks()[0];if(track && typeof track.requestFrame==='function')manualOutputTracks.add(track);else{stream.getVideoTracks().forEach(t=>t.stop());stream=canvas.captureStream(videoPreferences.fps);}activeMixer.destination.stream.getAudioTracks().forEach(t=>stream.addTrack(t));return stream;}
function stopOutputStream(stream){stream?.getVideoTracks().forEach(t=>{manualOutputTracks.delete(t);t.stop();});}
function makeRecorder(stream){ const mime=['video/webm;codecs=vp8,opus','video/webm'].find(x=>MediaRecorder.isTypeSupported(x));return new MediaRecorder(stream, mime?{mimeType:mime,videoBitsPerSecond:videoPreferences.bitrateKbps*1300}:undefined); }
$('#recordBtn').onclick=async()=>{
  if(state.recordRecorder){if(state.recordRecorder.state==='recording')state.recordRecorder.stop();return;}
  if(recordStarting)return;recordStarting=true;$('#recordBtn').disabled=true;syncVideoControls();let stream,writer=null,native=false;
  try {
    if(window.lumaRecording){native=true;if(!await window.lumaRecording.start())return;writer={write:buffer=>window.lumaRecording.append(buffer),close:()=>window.lumaRecording.finish()};}
    else if(window.showSaveFilePicker){const handle=await window.showSaveFilePicker({suggestedName:`luma-${new Date().toISOString().slice(0,10)}.webm`,types:[{description:'WebM',accept:{'video/webm':['.webm']}}]});const writable=await handle.createWritable();writer={write:buffer=>writable.write(buffer),close:()=>writable.close()};}
    stream=outputStream();const recorder=makeRecorder(stream),chunks=[];let pending=0,totalBytes=0,queue=Promise.resolve(),failed=null;state.recordRecorder=recorder;
    recorder.ondataavailable=e=>{
      if(!e.data.size)return;totalBytes+=e.data.size;if(!writer){chunks.push(e.data);return;}if(failed)return;
      pending+=e.data.size;
      if(e.data.size>8*1024*1024 || pending>32*1024*1024){failed=Error('Диск не успевает записывать видео или фрагмент слишком большой.');if(recorder.state==='recording')recorder.stop();return;}
      queue=queue.then(async()=>writer.write(await e.data.arrayBuffer())).catch(error=>{failed=error;if(recorder.state==='recording')recorder.stop();}).finally(()=>{pending-=e.data.size;});
    };
    recorder.onerror=()=>{failed=Error('Ошибка записи видео.');};
    recorder.onstop=async()=>{
      $('#recordBtn').disabled=true;await queue;if(!totalBytes&&!failed)failed=Error('Запись не содержит данных.');
      try{if(writer)await writer.close();else if(!failed){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(chunks,{type:'video/webm'}));a.download=`luma-${new Date().toISOString().slice(0,10)}.webm`;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),10000);}}
      catch(error){failed=error;}
      stopOutputStream(stream);state.recordRecorder=null;syncVideoControls();$('#recordBtn').innerHTML='<span class="record-dot"></span> Записать';$('#recordBtn').disabled=false;
      toast(failed?'Ошибка записи. Проверьте место на диске; файл может быть неполным.':'Запись сохранена в формате WebM.');
    };
    recorder.start(1000);syncVideoControls();$('#recordBtn').innerHTML='<span class="record-dot"></span> Остановить запись';toast(writer?'Запись началась: видео сохраняется на диск.':'Запись началась. В этом браузере видео хранится в памяти до остановки.');
  } catch(error){stopOutputStream(stream);if(writer)try{await writer.close();}catch{}state.recordRecorder=null;syncVideoControls();if(error?.name!=='AbortError')toast(native?'Не удалось начать запись на диск. Проверьте доступ и свободное место.':'Не удалось начать запись.');}
  finally{recordStarting=false;$('#recordBtn').disabled=false;syncVideoControls();}
};
const defaults={twitch:'rtmps://live.twitch.tv/app',youtube:'rtmps://a.rtmps.youtube.com/live2',vk:''}, labels={twitch:'Twitch',youtube:'YouTube',vk:'VK Видео'}; let currentPlatform;
$$('[data-platform]').forEach(button=>button.onclick=()=>{currentPlatform=button.dataset.platform;$('#dialogTitle').textContent=labels[currentPlatform];$('#serverInput').value=state.destinations[currentPlatform]?.url||defaults[currentPlatform];$('#keyInput').value=state.destinations[currentPlatform]?.key||'';$('#disconnectBtn').style.display=state.destinations[currentPlatform]?'':'none';$('#platformDialog').showModal();});
$('#platformForm').addEventListener('submit',e=>{if(e.submitter.value!=='save') return; e.preventDefault();try{const url=new URL($('#serverInput').value.trim());const key=$('#keyInput').value.trim();if(!['rtmp:','rtmps:'].includes(url.protocol)||url.username||url.password||!key||/[\s?#]/.test(key))throw Error();state.destinations[currentPlatform]={url:url.toString(),key};updatePlatforms();$('#platformDialog').close();toast('Настройки площадки сохранены на время работы студии.');}catch{toast('Укажите корректный RTMP-адрес и ключ без пробелов.');}});
$('#disconnectBtn').onclick=()=>{delete state.destinations[currentPlatform];updatePlatforms();$('#platformDialog').close();};
function updatePlatforms(){for(const id of Object.keys(labels)){const configured=!!state.destinations[id];$(`#${id}State`).textContent=configured?'Настроен':'Не подключён';$(`[data-platform="${id}"]`).textContent=configured?'Изменить':'Подключить';}$('#platformCount').textContent=`${Object.keys(state.destinations).length} / 3`;}
let liveAttempt=null,liveRetryTimer=null,liveRetries=0,liveDestinations=[],lastHealthFrames=0,lastHealthTime=0;
function resetLive(){state.startedAt=null;$('#statusText').textContent='Не в эфире';$('.status i').classList.remove('on');$('.live-indicator').classList.remove('on');$('#footerStatus').textContent='Эфир не запущен';$('#liveBtn').innerHTML='<span class="broadcast">◉</span> Выйти в эфир <span>↗</span>';$('#duration').textContent='00:00:00';$('#healthText').textContent='';syncVideoControls();}
function retryLive(){
  if(!liveWanted){resetLive();return;}
  if(liveRetries>=5){liveWanted=false;resetLive();toast('Не удалось восстановить передачу после 5 попыток. Проверьте сеть и настройки площадки.');return;}
  const delay=Math.min(30000,2000*2**liveRetries++);$('#statusText').textContent=`Переподключение ${liveRetries}/5`;$('#footerStatus').textContent='Переподключение';$('.status i').classList.remove('on');$('.live-indicator').classList.remove('on');$('#healthText').textContent=`Повтор через ${delay/1000} с`;
  liveRetryTimer=setTimeout(()=>{liveRetryTimer=null;if(liveWanted)openLiveAttempt();},delay);syncVideoControls();
}
function finishLiveAttempt(attempt){
  if(attempt.finished)return;attempt.finished=true;clearTimeout(attempt.timeout);if(attempt.stream)stopOutputStream(attempt.stream);if(liveAttempt===attempt)liveAttempt=null;if(state.socket===attempt.socket)state.socket=null;if(state.liveRecorder===attempt.recorder)state.liveRecorder=null;
  if(attempt.readyAt && Date.now()-attempt.readyAt>=60000)liveRetries=0;
  if(liveWanted)retryLive();else resetLive();
}
function closeLiveAttempt(attempt){
  if(!attempt||attempt.closing)return;attempt.closing=true;
  if(attempt.socket.readyState<2)attempt.socket.close();
  if(attempt.recorder && attempt.recorder.state!=='inactive'){try{attempt.recorder.stop();return;}catch{}}
  finishLiveAttempt(attempt);
}
function openLiveAttempt(){
  if(!liveWanted)return;let socket;try{socket=new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}`);}catch{retryLive();return;}const attempt={socket,recorder:null,stream:null,closing:false,finished:false,readyAt:0,lastDataAt:0};liveAttempt=attempt;state.socket=socket;$('#statusText').textContent='Подключение…';$('#liveBtn').textContent='Остановить эфир';syncVideoControls();
  attempt.timeout=setTimeout(()=>{if(!attempt.readyAt){toast('Нет ответа кодировщика. Пробуем снова.');closeLiveAttempt(attempt);}},15000);
  socket.onopen=()=>{if(liveWanted&&!attempt.closing)socket.send(JSON.stringify({destinations:liveDestinations,video:{resolution:videoPreferences.resolution,fps:videoPreferences.fps}}));};
  socket.onmessage=e=>{
    if(attempt.closing)return;let msg;try{msg=JSON.parse(e.data);}catch{return;}
    if(msg.type==='error'){toast(msg.message);closeLiveAttempt(attempt);return;}
    if(msg.type==='ready' && !attempt.recorder){try{
      attempt.stream=outputStream();const recorder=makeRecorder(attempt.stream);attempt.recorder=recorder;state.liveRecorder=recorder;
      recorder.ondataavailable=e=>{if(!e.data.size||socket.readyState!==WebSocket.OPEN)return;attempt.lastDataAt=Date.now();if(socket.bufferedAmount>10*1024*1024){toast('Передача не успевает за видео. Переподключение.');closeLiveAttempt(attempt);return;}socket.send(e.data);};
      recorder.onerror=()=>{toast('Ошибка видеозаписи для эфира. Переподключение.');closeLiveAttempt(attempt);};
      recorder.onstop=()=>{if(socket.readyState<2)socket.close();finishLiveAttempt(attempt);};
      recorder.start(1000);attempt.readyAt=Date.now();attempt.lastDataAt=attempt.readyAt;clearTimeout(attempt.timeout);if(!state.startedAt)state.startedAt=Date.now();lastHealthFrames=renderedFrames;lastHealthTime=performance.now();$('#statusText').textContent='Передача запущена';$('.status i').classList.add('on');$('.live-indicator').classList.add('on');$('#footerStatus').textContent='Передача запущена';$('#healthText').textContent='Приём площадкой не подтверждён';toast('Данные передаются кодировщику. Проверьте приём на площадке.');if(twitchSettings)checkTwitchLive();
    }catch{toast('Не удалось запустить видео. Пробуем снова.');closeLiveAttempt(attempt);}}
  };
  socket.onerror=()=>{};socket.onclose=()=>closeLiveAttempt(attempt);
}
$('#liveBtn').onclick=async()=>{
  if(liveWanted){liveWanted=false;clearTimeout(liveRetryTimer);liveRetryTimer=null;if(liveAttempt)closeLiveAttempt(liveAttempt);else resetLive();return;}
  const destinations=Object.values(state.destinations);if(!destinations.length){toast('Сначала настройте хотя бы одну площадку.');return;}
  if(liveStarting||state.liveRecorder)return;liveStarting=true;syncVideoControls();
  try{const status=await fetch('/api/status').then(r=>r.json());if(!status.ffmpeg){toast('FFmpeg не найден. Установите его и перезапустите студию.');return;}liveDestinations=destinations.map(d=>({...d}));liveRetries=0;liveWanted=true;openLiveAttempt();}
  catch{toast('Не удалось проверить FFmpeg или запустить эфир.');}finally{liveStarting=false;syncVideoControls();}
};
setInterval(()=>{
  if(state.startedAt){const seconds=Math.floor((Date.now()-state.startedAt)/1000);$('#duration').textContent=[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,'0')).join(':');}
  if(liveWanted && liveAttempt?.readyAt && !liveAttempt.closing){if(Date.now()-liveAttempt.lastDataAt>8000){toast('Нет видеоданных. Пробуем переподключиться.');closeLiveAttempt(liveAttempt);return;}const now=performance.now(),elapsed=now-lastHealthTime;if(elapsed>=5000){const ratio=(renderedFrames-lastHealthFrames)/(elapsed/1000*videoPreferences.fps);$('#healthText').textContent=ratio<.8?'Мало кадров в композиции: снизьте качество.':'Приём площадкой не подтверждён';lastHealthFrames=renderedFrames;lastHealthTime=now;}}
},1000);

// Twitch chat is a separate read-only connection; tokens are never persisted.
let chatJoined=false, chatCredentials=null;
$('#chatConnectBtn').onclick=()=>{if(state.chatSocket){state.chatSocket.close();return;}$('#chatToken').value='';$('#chatDialog').showModal();};
$('#closeChatDialog').onclick=()=>{$('#chatToken').value='';$('#chatDialog').close();};
$('#chatDialog').addEventListener('close',()=>{$('#chatToken').value='';});
function chatUi(status){$('#chatStatus').textContent=status;$('#chatConnectBtn').textContent=state.chatSocket?'Отключить чат':'Подключить чат ↗';}
function appendChat(message){
  state.messages.push(message);if(state.messages.length>50)state.messages.shift();const list=$('#chatMessages');const empty=list.querySelector('.chat-empty');if(empty)empty.remove();const row=document.createElement('div');row.className='chat-message';const name=document.createElement('b');name.textContent=message.user+':';const text=document.createElement('span');text.textContent=message.text;const chatColor=LumaCore.viewerColor(message.color,message.login);name.style.color=chatColor;text.style.color=chatColor;row.style.textShadow=LumaCore.isDarkColor(chatColor)?'0 0 3px rgba(255,255,255,.9)':'0 1px 2px rgba(0,0,0,.9)';row.append(name,text);list.append(row);while(list.children.length>50)list.firstChild.remove();list.scrollTop=list.scrollHeight;
  if(state.game?.type==='race') { LumaCore.updateRacePlayerColor(state.game,message);const result=LumaCore.joinRace(state.game,message,Date.now()); if(result==='joined')updateRaceUi(); }
  if(LumaCore.play(state.game,message)){ $('#gameStatus').textContent=`Победитель: ${state.game.winner} · ответ: ${state.game.answer}`;toast(`Игра завершена: победил ${state.game.winner}!`); }
}
$('#chatForm').onsubmit=e=>{
  e.preventDefault();const channel=$('#chatChannel').value.trim().toLowerCase().replace(/^#/,'');const login=$('#chatLogin').value.trim().toLowerCase();let token=$('#chatToken').value.trim().replace(/^oauth:/i,'');
  if(!/^[a-z0-9_]{1,25}$/.test(channel)||!/^[a-z0-9_]{1,25}$/.test(login)||!/^[a-z0-9]+$/i.test(token)){toast('Проверьте логин канала, логин аккаунта и OAuth-токен.');return;}
  if(state.chatSocket)state.chatSocket.close();
  let socket;try{socket=new WebSocket('wss://irc-ws.chat.twitch.tv:443');}catch{token='';toast('Не удалось открыть соединение с Twitch.');return;}
  state.chatSocket=socket;chatCredentials={channel,login,token};chatJoined=false;chatUi('Подключение…');$('#chatToken').value='';$('#chatDialog').close();
  const joinTimeout=setTimeout(()=>{if(state.chatSocket===socket && !chatJoined){toast('Не удалось войти в чат. Проверьте канал и разрешение chat:read.');socket.close();}},20000);
  socket.onopen=()=>{socket.send('CAP REQ :twitch.tv/tags twitch.tv/commands');socket.send(`PASS oauth:${token}`);token='';socket.send(`NICK ${login}`);socket.send(`JOIN #${channel}`);};
  socket.onmessage=e=>{for(const line of String(e.data).split(/\r?\n/)){const m=LumaCore.parseIrc(line);if(!m)continue;if(m.type==='ping')socket.send(`PONG :${m.payload.replace(/^:/,'')}`);else if(m.type==='joined'){chatJoined=true;clearTimeout(joinTimeout);chatUi('Подключён');}else if(m.type==='message'){if(!chatJoined){chatJoined=true;clearTimeout(joinTimeout);chatUi('Подключён');}appendChat(m);}else if(m.type==='notice'){toast('Twitch: '+m.message);if(/authentication failed|improperly formatted auth/i.test(m.message))socket.close();}}};
  socket.onerror=()=>toast('Ошибка подключения к Twitch. Проверьте сеть и данные авторизации.');
  socket.onclose=()=>{clearTimeout(joinTimeout);token='';if(state.chatSocket===socket){state.chatSocket=null;chatCredentials=null;chatJoined=false;chatUi('Не подключён');}};
};
function updateGameVisibility(){
  const button=$('#gameVisibilityBtn'),hint=$('#gameVisibilityHint');
  const objects=scene().objects.filter(o=>o.type==='game');
  const visible=objects.some(o=>LumaCore.isSceneObjectVisible(o,state.game));
  button.disabled=!state.game;
  button.setAttribute('aria-pressed',String(visible));
  button.textContent=!state.game?'Игра не запущена':visible?'Скрыть игру со сцены':'Показать игру на сцене';
  hint.textContent=!state.game?'Игра появится на сцене после запуска.':visible?'Скрытие не останавливает игру.':state.game.active?'Игра скрыта на текущей сцене; раунд продолжается.':'Игра скрыта на текущей сцене; результат сохранён до остановки.';
}
$('#gameVisibilityBtn').onclick=()=>{
  if(!state.game)return;
  const visible=scene().objects.some(o=>o.type==='game' && LumaCore.isSceneObjectVisible(o,state.game));
  if(!visible && !scene().objects.some(o=>o.type==='game'))addObject('game');
  LumaCore.setSceneGameVisibility(scene(),!visible);saveScenes();renderScenes();renderEditor();
  toast(visible?(state.game.active?'Игра скрыта с текущей сцены; раунд продолжается.':'Игра скрыта с текущей сцены.'):'Игра показана на текущей сцене.');
};
function updateRaceUi(){
  const game=state.game;if(!game||game.type!=='race')return;
  const before=game.phase,beforeHeat=game.heatIndex;LumaCore.tickRace(game,Date.now());
  const time=formatRaceTime(LumaCore.raceSecondsLeft(game,Date.now()));
  const status=game.phase==='registration'?`Запись ${time} · участников ${game.players.length} · забегов ${Math.ceil(game.players.length/8)}`:game.phase==='racing'?`Забег ${game.heatIndex+1}/${game.heats.length} · осталось ${time}`:game.phase==='cancelled'?'Скачки отменены: нет участников':`Скачки завершены · забегов ${game.results.length}`;
  if($('#gameStatus').textContent!==status)$('#gameStatus').textContent=status;
  const list=$('#raceResults');if(Number(list.dataset.count||0)!==game.results.length){list.replaceChildren();game.results.forEach(result=>{const row=document.createElement('div');row.className='race-result';const label=document.createElement('b');label.textContent=`Забег ${result.heat}: `;row.append(label,document.createTextNode(result.name));list.append(row);});list.dataset.count=game.results.length;}list.hidden=!game.results.length;
  if(before!==game.phase){if(game.phase==='racing')toast('Запись закрыта. Первый забег начался!');if(game.phase==='finished')toast('Все забеги завершены. Победители показаны на сцене.');if(game.phase==='cancelled')toast('Скачки отменены: никто не записался.');}
  else if(game.phase==='racing'&&game.heatIndex!==beforeHeat){const last=game.results[game.results.length-1];toast(`Забег ${last.heat}: победил ${last.name}. Начинается следующий забег.`);}
}
$('#gameType').onchange=()=>{$('#gameDetails').hidden=$('#gameType').value!=='race';};
$('#gameBtn').onclick=()=>{
  if(state.game?.active && !confirm('Остановить текущую игру и начать новую?'))return;
  const results=$('#raceResults');results.replaceChildren();results.dataset.count='0';results.hidden=true;
  const type=$('#gameType').value;state.game=type==='race'?LumaCore.newRace(Date.now()):LumaCore.newGame(type);
  if(type==='race')updateRaceUi();else $('#gameStatus').textContent=type==='guess'?'Раунд запущен · команда !число 1–10':'Раунд запущен · команда !ответ ...';
  $('#gameStop').hidden=false;$('#gameBtn').textContent='Новый раунд';
  if(!scene().objects.some(o=>o.type==='game'))addObject('game');
  LumaCore.setSceneGameVisibility(scene(),true);saveScenes();renderScenes();renderEditor();
  toast(chatJoined?'Игра добавлена на сцену. Зрители могут участвовать в чате Twitch.':'Игра добавлена на сцену. Подключите чат Twitch для участия зрителей.');
};
$('#gameStop').onclick=()=>{if(state.game?.active && !confirm('Остановить текущую игру?'))return;state.game=null;$('#raceResults').replaceChildren();$('#raceResults').dataset.count='0';$('#raceResults').hidden=true;$('#gameStatus').textContent='Игра остановлена';$('#gameBtn').textContent='Начать игру';$('#gameStop').hidden=true;updateGameVisibility();renderEditor();};
setInterval(updateRaceUi,250);

// Twitch channel settings are separate from IRC and the RTMP stream key.
let twitchSettings=null, twitchGeneration=0, twitchCategoryId='', twitchCategoryName='';
function twitchMessage(text){$('#twitchSettingsMessage').textContent=text;}
function setTwitchFields(data){
  $('#twitchLiveStatus').textContent='Статус эфира неизвестен';twitchSettings.initial=data.channel;twitchSettings.user=data.user;
  $('#twitchAccount').textContent=`Канал: ${data.user.display_name || data.user.login} (@${data.user.login})`;
  $('#twitchTitle').value=data.channel.title;$('#twitchLanguage').value=data.channel.broadcaster_language;
  $('#twitchTags').value=data.channel.tags.join(', ');$('#twitchBranded').checked=data.channel.is_branded_content;
  twitchCategoryId=data.channel.game_id;twitchCategoryName=data.channel.game_name;$('#twitchCategoryQuery').value='';$('#twitchCategoryResults').hidden=true;showTwitchCategory();
}
function showTwitchCategory(){$('#twitchCategorySelected').textContent=twitchCategoryName?`Выбрано: ${twitchCategoryName}`:'Категория не выбрана';}
$('#twitchSettingsConnect').onclick=()=>{$('#twitchConnectMessage').textContent='';$('#twitchSettingsDialog').showModal();};
function closeTwitchDialog(){$('#twitchManageToken').value='';$('#twitchSettingsDialog').close();}
$('#closeTwitchSettings').onclick=closeTwitchDialog;
$('#twitchSettingsDialog').addEventListener('close',()=>{twitchGeneration++;$('#twitchManageToken').value='';});
$('#twitchMakeAuthLink').onclick=()=>{
  const client=$('#twitchClientId').value.trim();
  if(!/^[a-z0-9]{1,100}$/i.test(client)){$('#twitchConnectMessage').textContent='Сначала укажите Client ID приложения Twitch.';return;}
  const params=new URLSearchParams({response_type:'token',client_id:client,redirect_uri:'http://localhost:3000',scope:'channel:manage:broadcast'});
  $('#twitchAuthLink').value='https://id.twitch.tv/oauth2/authorize?'+params;$('#twitchAuthHelp').hidden=false;$('#twitchConnectMessage').textContent='';
};
$('#twitchConnectForm').onsubmit=async e=>{
  e.preventDefault();const generation=++twitchGeneration;const button=$('#twitchConnectSubmit');button.disabled=true;$('#twitchConnectMessage').textContent='Подключаемся к Twitch…';
  try{
    const credentials={clientId:$('#twitchClientId').value.trim(),token:$('#twitchManageToken').value.trim().replace(/^oauth:/i,'')};const api=LumaTwitch.create(credentials.clientId,credentials.token,fetch);const data=await api.load();if(generation!==twitchGeneration)return;
    twitchSettings={api,credentials};setTwitchFields(data);$('#twitchSettingsForm').hidden=false;$('#twitchSettingsConnect').hidden=true;$('#twitchSettingsStatus').textContent='Подключено';closeTwitchDialog();twitchMessage('Настройки загружены. Изменения применяются кнопкой «Сохранить на Twitch».');
  }catch(error){if(generation===twitchGeneration)$('#twitchConnectMessage').textContent=error.message;}
  finally{button.disabled=false;}
};
async function checkTwitchLive(){if(!twitchSettings || $('#twitchCheckLive').disabled)return;const current=twitchSettings,button=$('#twitchCheckLive');button.disabled=true;$('#twitchLiveStatus').textContent='Проверяем Twitch…';try{const live=await current.api.liveStatus(current.user.id);if(twitchSettings===current)$('#twitchLiveStatus').textContent=live?`Twitch: канал @${current.user.login} в эфире`:`Twitch: канал @${current.user.login} пока не в эфире`; }catch{if(twitchSettings===current)$('#twitchLiveStatus').textContent='Не удалось проверить статус Twitch.';}finally{button.disabled=false;}}
$('#twitchCheckLive').onclick=checkTwitchLive;setInterval(()=>{if(liveWanted&&twitchSettings)checkTwitchLive();},30000);
$('#twitchDisconnect').onclick=()=>{twitchGeneration++;twitchSettings=null;twitchCategoryId='';twitchCategoryName='';$('#twitchSettingsForm').hidden=true;$('#twitchSettingsConnect').hidden=false;$('#twitchSettingsStatus').textContent='Не подключено';$('#twitchManageToken').value='';twitchMessage('');};
$('#twitchCategorySearch').onclick=async()=>{
  if(!twitchSettings)return;const api=twitchSettings.api,query=$('#twitchCategoryQuery').value.trim(),button=$('#twitchCategorySearch');if(!query)return twitchMessage('Введите название категории для поиска.');button.disabled=true;twitchMessage('Ищем категории…');
  try{const results=await api.searchCategories(query);if(twitchSettings?.api!==api)return;const select=$('#twitchCategoryResults');select.replaceChildren();const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent=results.length?'Выберите категорию':'Ничего не найдено';select.append(placeholder);for(const item of results){const option=document.createElement('option');option.value=item.id;option.textContent=item.name;select.append(option);}select.hidden=false;twitchMessage(results.length?'Выберите категорию из списка.':'Попробуйте другой запрос.');}
  catch(error){if(twitchSettings?.api===api)twitchMessage(error.message);}finally{button.disabled=false;}
};
$('#twitchCategoryResults').onchange=e=>{const option=e.target.selectedOptions[0];if(option?.value){twitchCategoryId=option.value;twitchCategoryName=option.textContent;showTwitchCategory();}};
$('#twitchCategoryClear').onclick=()=>{twitchCategoryId='';twitchCategoryName='';$('#twitchCategoryResults').hidden=true;$('#twitchCategoryQuery').value='';showTwitchCategory();};
$('#twitchRefresh').onclick=async()=>{
  if(!twitchSettings || !confirm('Обновить настройки с Twitch? Несохранённые изменения будут потеряны.'))return;
  const api=twitchSettings.api,button=$('#twitchRefresh');button.disabled=true;$('#twitchSave').disabled=true;twitchMessage('Загружаем настройки…');
  try{const data=await api.load();if(twitchSettings?.api!==api)return;setTwitchFields(data);twitchMessage('Настройки обновлены.');}catch(error){if(twitchSettings?.api===api)twitchMessage(error.message);}finally{button.disabled=false;$('#twitchSave').disabled=false;}
};
$('#twitchSettingsForm').onsubmit=async e=>{
  e.preventDefault();if(!twitchSettings)return;const session=twitchSettings,button=$('#twitchSave');
  try{
    const selectedName=twitchCategoryName;const patch=LumaTwitch.makePatch(session.initial,{title:$('#twitchTitle').value,game_id:twitchCategoryId,broadcaster_language:$('#twitchLanguage').value,tagsText:$('#twitchTags').value,is_branded_content:$('#twitchBranded').checked});
    if(!Object.keys(patch).length)return twitchMessage('Нет изменений для сохранения.');
    button.disabled=true;$('#twitchRefresh').disabled=true;twitchMessage('Сохраняем на Twitch…');await session.api.update(session.user.id,patch);if(twitchSettings!==session)return;
    // Apply only submitted values; edits made while the request was in flight stay unsaved.
    Object.assign(session.initial,patch);if('game_id' in patch)session.initial.game_name=selectedName;
    twitchMessage('Изменения отправлены на Twitch.');
  }catch(error){if(twitchSettings===session)twitchMessage(error.message);}finally{button.disabled=false;$('#twitchRefresh').disabled=false;}
};

// Encrypted backup is opt-in and never stores its password or credentials in localStorage.
let backupMode='',backupFile=null;
function backupBusy(){return liveWanted||liveStarting||recordStarting||!!state.socket||!!state.liveRecorder||!!state.recordRecorder;}
function openBackupDialog(mode){
  backupMode=mode;$('#backupPassword').value='';$('#backupPasswordConfirm').value='';$('#backupConfirmLabel').hidden=mode!=='export';$('#backupPasswordConfirm').required=mode==='export';$('#backupStatus').textContent='';
  $('#backupTitle').textContent=mode==='export'?'Экспорт настроек':'Импорт настроек';$('#backupDescription').textContent=mode==='export'?'Создайте пароль для зашифрованной копии. В неё попадут сцены, фоны и доступные ключи и токены текущего сеанса.':'Введите пароль файла. Перед заменой настроек появится подтверждение.';$('#backupSubmit').textContent=mode==='export'?'Создать файл':'Восстановить';$('#backupDialog').showModal();
}
$('#backupExportBtn').onclick=()=>openBackupDialog('export');
$('#backupImportBtn').onclick=()=>{if(backupBusy()){toast('Остановите эфир и запись перед импортом.');return;}$('#backupFile').value='';$('#backupFile').click();};
$('#backupFile').onchange=e=>{backupFile=e.target.files?.[0]||null;e.target.value='';if(!backupFile)return;if(backupFile.size>LumaBackup.MAX_FILE){toast('Файл резервной копии слишком большой.');backupFile=null;return;}openBackupDialog('import');};
$('#closeBackupDialog').onclick=()=>$('#backupDialog').close();
$('#backupDialog').addEventListener('cancel',e=>{if($('#backupSubmit').disabled)e.preventDefault();});
$('#backupDialog').addEventListener('close',()=>{$('#backupPassword').value='';$('#backupPasswordConfirm').value='';backupFile=null;});
async function collectBackup(){
  await backgroundsReady;const saved=await backgroundStore.list(),images=[];if(saved.reduce((sum,item)=>sum+(item.blob?.size||0),0)>Math.floor(LumaBackup.MAX_PLAINTEXT*3/4))throw Error('Фоны слишком большие для одной резервной копии.');for(const item of saved){LumaBackgrounds.validateFile(item.blob);images.push({id:item.id,name:item.name,type:item.blob.type,data:LumaBackup.encode(new Uint8Array(await item.blob.arrayBuffer()))});}
  const audio=mixer?[...mixer.sources.values()].filter(item=>item.kind==='input'&&typeof item.deviceId==='string').map(item=>({deviceId:item.deviceId,name:item.name,volume:item.volume,muted:item.muted,voice:item.id===voiceSourceId})):[];
  return {schema:1,scenes:state.scenes,active:state.scene,theme:state.theme,video:videoPreferences,showBrand,collapsed:LumaPanels.snapshot(),backgrounds:images,destinations:state.destinations,chat:chatCredentials,twitch:twitchSettings?.credentials||null,audio};
}
async function prepareBackup(data){
  await backgroundsReady;const backup=LumaBackup.validate(data,{core:LumaCore,video:LumaVideo,frames:LumaFrames,backgrounds:LumaBackgrounds,panelIds:LumaNavigation.views.studio.panels});const staged=[];
  try{for(const image of backup.images){const bytes=LumaBackup.decode(image.data),blob=new Blob([bytes],{type:image.type});LumaBackgrounds.validateFile(blob);const preview=await previewImage(blob);staged.push({id:image.id,name:image.name,blob,url:preview.url,img:preview.img});}return {backup,staged};}
  catch(error){for(const item of staged)URL.revokeObjectURL(item.url);throw error;}
}
async function applyBackup(backup,staged){
  if(backupBusy())throw Error('Остановите эфир и запись перед импортом.');
  const keys=[STORAGE_KEY,VIDEO_STORAGE,BRAND_STORAGE,'luma-theme-v1','luma-collapsed-panels-v1','luma-active-scene-v1'],oldValues=keys.map(key=>localStorage.getItem(key)),oldBackgrounds=await backgroundStore.list();
  if(backupBusy())throw Error('Остановите эфир и запись перед импортом.');
  try{
    await backgroundStore.replaceAll(staged.map(({id,name,blob})=>({id,name,blob})));
    if(backupBusy())throw Error('Остановите эфир и запись перед импортом.');
    localStorage.setItem(STORAGE_KEY,JSON.stringify(backup.scenes));localStorage.setItem(VIDEO_STORAGE,JSON.stringify(backup.video));localStorage.setItem(BRAND_STORAGE,String(backup.showBrand));localStorage.setItem('luma-theme-v1',backup.theme);localStorage.setItem('luma-collapsed-panels-v1',JSON.stringify(backup.collapsed));localStorage.setItem('luma-active-scene-v1',backup.active);
  }catch(error){try{await backgroundStore.replaceAll(oldBackgrounds);keys.forEach((key,i)=>oldValues[i]===null?localStorage.removeItem(key):localStorage.setItem(key,oldValues[i]));}catch{throw Error('Не удалось восстановить настройки или откатить изменения. Проверьте хранилище и резервную копию.');}throw error;}
  for(const item of backgroundItems.filter(x=>x.custom)){URL.revokeObjectURL(item.url);backgroundImages.delete(item.id);}backgroundItems.splice(0,backgroundItems.length,...LumaBackgrounds.presets.map(item=>({...item})));for(const item of staged){backgroundItems.push({id:item.id,name:item.name,url:item.url,custom:true});backgroundImages.set(item.id,item.img);}
  state.scenes=backup.scenes;state.scene=backup.active;state.selected=null;state.theme=backup.theme;state.destinations=backup.destinations;showBrand=backup.showBrand;videoPreferences={...backup.video};applyVideoSize();syncVideoControls();LumaPanels.restore(backup.collapsed);renderTheme();renderScenes();renderEditor();updatePlatforms();
  if(state.chatSocket)state.chatSocket.close();if(twitchSettings)$('#twitchDisconnect').click();
  if(backup.chat){$('#chatChannel').value=backup.chat.channel;$('#chatLogin').value=backup.chat.login;$('#chatToken').value=backup.chat.token;$('#chatForm').onsubmit({preventDefault(){}});}
  if(backup.twitch){$('#twitchClientId').value=backup.twitch.clientId;$('#twitchManageToken').value=backup.twitch.token;$('#twitchConnectForm').onsubmit({preventDefault(){}});}
  let failures=0;if(mixer){for(const id of [...mixer.sources.keys()])mixer.remove(id);mixer.setMonitor(false);}$('#audioMonitor').checked=false;voiceSourceId='';audioTestSourceId='';renderAudio();
  for(const audio of backup.audio){const before=new Set(mixer?[...mixer.sources.keys()]:[]);if(await addAudioInput(audio.deviceId,audio.name)){const item=[...mixer.sources.values()].find(it=>!before.has(it.id));if(item){mixer.setVolume(item.id,audio.volume);mixer.setMuted(item.id,audio.muted);if(audio.voice)voiceSourceId=item.id;}}else failures++;}renderAudio();
  return failures;
}
$('#backupForm').onsubmit=async e=>{
  e.preventDefault();const button=$('#backupSubmit'),status=$('#backupStatus'),password=$('#backupPassword').value;if(button.disabled)return;button.disabled=true;$('#closeBackupDialog').disabled=true;status.textContent='Обрабатываем файл…';let staged=[];
  try{
    if(backupMode==='export'){
      if(password!==$('#backupPasswordConfirm').value)throw Error('Пароли не совпадают.');const snapshot=await collectBackup();LumaBackup.validate(snapshot,{core:LumaCore,video:LumaVideo,frames:LumaFrames,backgrounds:LumaBackgrounds,panelIds:LumaNavigation.views.studio.panels});const text=await LumaBackup.encrypt(snapshot,password);const url=URL.createObjectURL(new Blob([text],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download=`luma-backup-${new Date().toISOString().slice(0,10)}.lumabackup`;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);$('#backupDialog').close();toast('Зашифрованный файл подготовлен. Сохраните его и пароль в безопасном месте.');
    }else{
      if(!backupFile)throw Error('Выберите файл резервной копии.');if(backupBusy())throw Error('Остановите эфир и запись перед импортом.');const payload=await LumaBackup.decrypt(await backupFile.text(),password);const prepared=await prepareBackup(payload);staged=prepared.staged;
      if(!confirm('Заменить текущие сцены, фоны, настройки и подключения данными из файла? Подключённые аудиоисточники будут заменены; может потребоваться разрешение микрофона. Эфир автоматически не запускается.'))return;
      const failures=await applyBackup(prepared.backup,staged);staged=[];$('#backupDialog').close();toast(failures?'Настройки восстановлены. Некоторые аудиовходы не подключились; проверьте микшер.':'Настройки восстановлены. Проверьте источники, звук и подключения перед эфиром.');
    }
  }catch(error){status.textContent=error.message||'Не удалось обработать резервную копию.';}
  finally{for(const item of staged)URL.revokeObjectURL(item.url);button.disabled=false;$('#closeBackupDialog').disabled=false;}
};
