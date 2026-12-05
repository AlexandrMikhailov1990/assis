const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const canvas = $('#preview'), ctx = canvas.getContext('2d');
const bg = new Image(); bg.src = '/studio-bg.png';
const state = { scene:'starting', theme:'amber', screen:null, camera:null, mic:null, destinations:{}, socket:null, liveRecorder:null, recordRecorder:null, startedAt:null };
const sceneNames = { starting:'Скоро начнём', live:'Основная сцена', break:'Перерыв' };
const themeColors = { amber:'#efa15f', violet:'#c99bff', minimal:'#e4e2d9' };
let audioContext, gain, audioDestination, toastTimer;
function toast(text) { const el = $('#toast'); el.textContent = text; el.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 5000); }
function videoFor(stream) { const video = document.createElement('video'); video.srcObject = stream; video.muted = true; video.playsInline = true; video.play().catch(()=>{}); return video; }
function cover(img, x, y, w, h) { const iw = img.videoWidth || img.naturalWidth, ih = img.videoHeight || img.naturalHeight; if (!iw || !ih) return; const scale = Math.max(w/iw,h/ih), sw=w/scale, sh=h/scale; ctx.drawImage(img,(iw-sw)/2,(ih-sh)/2,sw,sh,x,y,w,h); }
function draw() {
  const w=canvas.width,h=canvas.height, color=themeColors[state.theme];
  ctx.fillStyle='#1c1714'; ctx.fillRect(0,0,w,h);
  if (state.scene === 'live' && state.screen?.video.readyState >= 2) cover(state.screen.video,0,0,w,h); else if (bg.complete && bg.naturalWidth) cover(bg,0,0,w,h);
  if (state.scene !== 'live' || !state.screen) { ctx.fillStyle=state.theme==='violet'?'rgba(35,15,58,.68)':state.theme==='minimal'?'rgba(18,20,19,.70)':'rgba(24,15,10,.60)'; ctx.fillRect(0,0,w,h); }
  if (state.scene === 'starting' || state.scene === 'break') {
    const title=state.scene==='starting'?'СКОРО НАЧНЁМ':'НЕБОЛЬШОЙ ПЕРЕРЫВ';
    const subtitle=state.scene==='starting'?'Устраивайтесь поудобнее, мы скоро будем в эфире':'Скоро вернёмся, оставайтесь с нами';
    ctx.textAlign='center'; ctx.fillStyle=color; ctx.font='32px Arial'; ctx.fillText('✳',w/2,235);
    ctx.fillStyle='#fff8ef'; ctx.font='800 67px Manrope, Arial'; ctx.fillText(title,w/2,330);
    ctx.fillStyle='rgba(255,248,239,.75)'; ctx.font='24px Manrope, Arial'; ctx.fillText(subtitle,w/2,381);
    ctx.fillStyle=color; ctx.fillRect(w/2-32,410,64,3);
    ctx.font='600 16px Manrope, Arial'; ctx.letterSpacing='4px'; ctx.fillText('СПАСИБО, ЧТО ВЫ С НАМИ',w/2,466); ctx.letterSpacing='0px';
  } else {
    if (state.camera?.video.readyState >= 2) { ctx.save(); ctx.beginPath(); ctx.roundRect(940,452,290,200,10); ctx.clip(); cover(state.camera.video,940,452,290,200); ctx.restore(); ctx.strokeStyle=color;ctx.lineWidth=3;ctx.beginPath();ctx.roundRect(940,452,290,200,10);ctx.stroke(); }
    if (!state.screen && !state.camera) { ctx.textAlign='center';ctx.fillStyle='#fff8ef';ctx.font='700 45px Manrope, Arial';ctx.fillText('ВАША ИСТОРИЯ В ЭФИРЕ',w/2,340);ctx.font='22px Manrope, Arial';ctx.fillStyle='#ddd0c5';ctx.fillText('Подключите экран или камеру',w/2,385); }
    ctx.textAlign='left';ctx.fillStyle=color;ctx.fillRect(50,50,7,36);ctx.fillStyle='#fff';ctx.font='700 19px Manrope, Arial';ctx.fillText('В ЭФИРЕ',70,75);
  }
  requestAnimationFrame(draw);
}
draw();
$$('.scene').forEach(button => button.addEventListener('click',()=>{ state.scene=button.dataset.scene; $$('.scene').forEach(el=>el.classList.toggle('selected',el===button)); $('#previewScene').textContent=$('#footerScene').textContent=sceneNames[state.scene]; }));
$$('.theme').forEach(button => button.addEventListener('click',()=>{state.theme=button.dataset.theme; $$('.theme').forEach(el=>el.classList.toggle('selected',el===button));}));
$$('.nav').forEach(button=>button.addEventListener('click',()=>{ $$('.nav').forEach(el=>el.classList.toggle('active',el===button)); const go=button.dataset.go; if(go==='scenes') $('#scenesSection').scrollIntoView({behavior:'smooth',block:'center'}); if(go==='platforms') $('#platformsSection').scrollIntoView({behavior:'smooth',block:'center'}); if(go==='studio') window.scrollTo({top:0,behavior:'smooth'}); if(go==='settings') $('#helpDialog').showModal(); }));
$('#helpButton').onclick=$('#helpTop').onclick=()=>$('#helpDialog').showModal(); $('#closeHelp').onclick=()=>$('#helpDialog').close();
$('#fullscreenBtn').onclick=()=>canvas.requestFullscreen?.();
async function toggleVideo(kind) {
  if (state[kind]) { state[kind].stream.getTracks().forEach(t=>t.stop()); state[kind]=null; updateSources(); return; }
  try {
    const stream = kind==='screen' ? await navigator.mediaDevices.getDisplayMedia({video:true,audio:false}) : await navigator.mediaDevices.getUserMedia({video:true,audio:false});
    state[kind]={stream,video:videoFor(stream)};
    stream.getVideoTracks()[0].onended=()=>{state[kind]=null;updateSources();}; updateSources();
    if(state.scene!=='live') toast('Источник подключён. Выберите «Основная сцена», чтобы показать его в эфире.');
  } catch(e) { toast('Не удалось подключить источник. Проверьте разрешения системы.'); }
}
function updateSources(){ for(const kind of ['screen','camera']) { $(`#${kind}State`).textContent=state[kind]?'Подключён · нажмите, чтобы отключить':kind==='screen'?'Не подключён':'Не подключена'; $(`#${kind}Btn .source-add`).textContent=state[kind]?'✓':'+'; } }
$('#screenBtn').onclick=()=>toggleVideo('screen'); $('#cameraBtn').onclick=()=>toggleVideo('camera');
$('#micBtn').onclick=async()=>{
  if(state.mic){state.mic.getTracks().forEach(t=>t.stop());state.mic=null; if(audioContext) { await audioContext.close(); audioContext=null; } $('#micState').textContent='Не подключён'; $('#meterFill').style.width='0%'; return;}
  try { const stream=await navigator.mediaDevices.getUserMedia({audio:true}); state.mic=stream; audioContext=new AudioContext(); const source=audioContext.createMediaStreamSource(stream); gain=audioContext.createGain(); gain.gain.value=$('#volume').value/100; audioDestination=audioContext.createMediaStreamDestination(); const analyser=audioContext.createAnalyser(); analyser.fftSize=256; source.connect(gain);gain.connect(audioDestination);gain.connect(analyser); $('#micState').textContent='Подключён'; const data=new Uint8Array(analyser.frequencyBinCount); const meter=()=>{if(!state.mic)return; analyser.getByteFrequencyData(data); const level=data.reduce((a,b)=>a+b,0)/data.length; $('#meterFill').style.width=Math.min(100,level*2.5)+'%';requestAnimationFrame(meter);};meter(); } catch(e){toast('Не удалось подключить микрофон. Проверьте разрешения системы.');}
};
$('#volume').oninput=()=>{if(gain)gain.gain.value=$('#volume').value/100;};
function outputStream(){const stream=canvas.captureStream(30); if(state.mic && audioDestination) audioDestination.stream.getAudioTracks().forEach(t=>stream.addTrack(t));return stream;}
function makeRecorder(stream){ const mime=['video/webm;codecs=vp8,opus','video/webm'].find(x=>MediaRecorder.isTypeSupported(x));return new MediaRecorder(stream, mime?{mimeType:mime,videoBitsPerSecond:3000000}:undefined); }
$('#recordBtn').onclick=()=>{
  if(state.recordRecorder){state.recordRecorder.stop(); return;}
  try {const stream=outputStream(), recorder=makeRecorder(stream), chunks=[];state.recordRecorder=recorder;recorder.ondataavailable=e=>{if(e.data.size) chunks.push(e.data);};recorder.onstop=()=>{const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(chunks,{type:'video/webm'}));a.download=`luma-${new Date().toISOString().slice(0,10)}.webm`;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),10000);stream.getVideoTracks().forEach(t=>t.stop());state.recordRecorder=null;$('#recordBtn').innerHTML='<span class="record-dot"></span> Записать';toast('Запись сохранена в формате WebM.');};recorder.start(1000);$('#recordBtn').innerHTML='<span class="record-dot"></span> Остановить запись';toast('Запись началась.');}catch(e){toast('Запись недоступна в этом браузере.');}
};
const defaults={twitch:'rtmps://live.twitch.tv/app',youtube:'rtmps://a.rtmps.youtube.com/live2',vk:''}, labels={twitch:'Twitch',youtube:'YouTube',vk:'VK Видео'}; let currentPlatform;
$$('[data-platform]').forEach(button=>button.onclick=()=>{currentPlatform=button.dataset.platform;$('#dialogTitle').textContent=labels[currentPlatform];$('#serverInput').value=state.destinations[currentPlatform]?.url||defaults[currentPlatform];$('#keyInput').value=state.destinations[currentPlatform]?.key||'';$('#disconnectBtn').style.display=state.destinations[currentPlatform]?'':'none';$('#platformDialog').showModal();});
$('#platformForm').addEventListener('submit',e=>{if(e.submitter.value!=='save') return; e.preventDefault();try{const url=new URL($('#serverInput').value.trim());const key=$('#keyInput').value.trim();if(!['rtmp:','rtmps:'].includes(url.protocol)||url.username||url.password||!key||/[\s?#]/.test(key))throw Error();state.destinations[currentPlatform]={url:url.toString(),key};updatePlatforms();$('#platformDialog').close();toast('Настройки площадки сохранены на время работы студии.');}catch{toast('Укажите корректный RTMP-адрес и ключ без пробелов.');}});
$('#disconnectBtn').onclick=()=>{delete state.destinations[currentPlatform];updatePlatforms();$('#platformDialog').close();};
function updatePlatforms(){for(const id of Object.keys(labels)){const configured=!!state.destinations[id];$(`#${id}State`).textContent=configured?'Настроен':'Не подключён';$(`[data-platform="${id}"]`).textContent=configured?'Изменить':'Подключить';}$('#platformCount').textContent=`${Object.keys(state.destinations).length} / 3`;}
function resetLive(){state.startedAt=null;$('#statusText').textContent='Не в эфире';$('.status i').classList.remove('on');$('.live-indicator').classList.remove('on');$('#footerStatus').textContent='Эфир не запущен';$('#liveBtn').innerHTML='<span class="broadcast">◉</span> Выйти в эфир <span>↗</span>';$('#duration').textContent='00:00:00';}
$('#liveBtn').onclick=async()=>{
  if(state.socket){if(state.liveRecorder && state.liveRecorder.state!=='inactive')state.liveRecorder.stop();else state.socket.close();return;}
  const destinations=Object.values(state.destinations);if(!destinations.length){toast('Сначала настройте хотя бы одну площадку.');return;}
  try {const status=await fetch('/api/status').then(r=>r.json());if(!status.ffmpeg){toast('FFmpeg не найден. Установите его и перезапустите студию.');return;}
    const socket=new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}`);state.socket=socket;$('#statusText').textContent='Подключение…';$('#liveBtn').textContent='Отменить';
    socket.onopen=()=>socket.send(JSON.stringify({destinations}));
    socket.onmessage=e=>{const msg=JSON.parse(e.data);if(msg.type==='error'){toast(msg.message);if(state.liveRecorder?.state==='recording')state.liveRecorder.stop();else socket.close();return;}if(msg.type==='ready'){try{const stream=outputStream(), recorder=makeRecorder(stream);state.liveRecorder=recorder;recorder.ondataavailable=e=>{if(e.data.size && socket.readyState===WebSocket.OPEN) socket.send(e.data);};recorder.onstop=()=>{stream.getVideoTracks().forEach(t=>t.stop());socket.close();};recorder.start(1000);state.startedAt=Date.now();$('#statusText').textContent='Передача запущена';$('.status i').classList.add('on');$('.live-indicator').classList.add('on');$('#footerStatus').textContent='Передача запущена';$('#liveBtn').textContent='Остановить эфир';toast('Передача в кодировщик запущена. Проверьте статус эфира на площадке.');}catch{toast('Не удалось запустить передачу видео.');socket.close();}}};
    socket.onerror=()=>toast('Не удалось подключиться к локальному серверу студии.');socket.onclose=()=>{if(state.liveRecorder?.state==='recording')state.liveRecorder.stop();state.socket=null;state.liveRecorder=null;resetLive();};
  }catch(e){toast('Не удалось проверить FFmpeg или запустить эфир.');}
};
setInterval(()=>{if(state.startedAt){const seconds=Math.floor((Date.now()-state.startedAt)/1000);$('#duration').textContent=[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,'0')).join(':');}},1000);
