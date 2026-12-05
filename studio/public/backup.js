(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.LumaBackup=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
  const MAX_FILE=64*1024*1024, MAX_PLAINTEXT=45*1024*1024, ITERATIONS=310000;
  function encode(bytes){let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s);}
  function decode(s){if(typeof s!=='string'||s.length>MAX_FILE||!/^[A-Za-z0-9+/]*={0,2}$/.test(s))throw Error('Некорректный файл.');try{const b=atob(s);return Uint8Array.from(b,c=>c.charCodeAt(0));}catch{throw Error('Некорректный файл.');}}
  async function key(password,salt,crypto){const base=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveKey']);return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:ITERATIONS},base,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);}
  async function encrypt(data,password,crypto=globalThis.crypto){
    if(!crypto?.subtle || !crypto.getRandomValues)throw Error('Шифрование недоступно: откройте студию в приложении или через HTTPS.');
    if(typeof password!=='string'||password.length<10)throw Error('Пароль должен содержать не менее 10 символов.');
    const bytes=new TextEncoder().encode(JSON.stringify(data));if(bytes.length>MAX_PLAINTEXT)throw Error('Настройки и фоны слишком большие для экспорта (максимум 45 МБ).');
    const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12)),k=await key(password,salt,crypto),cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv},k,bytes);
    const result=JSON.stringify({format:'luma-encrypted-backup',version:1,kdf:'PBKDF2-SHA256',iterations:ITERATIONS,salt:encode(salt),iv:encode(iv),data:encode(new Uint8Array(cipher))});if(result.length>MAX_FILE)throw Error('Резервная копия слишком большая.');return result;
  }
  async function decrypt(text,password,crypto=globalThis.crypto){
    if(!crypto?.subtle || !crypto.getRandomValues)throw Error('Шифрование недоступно: откройте студию в приложении или через HTTPS.');
    if(typeof text!=='string'||text.length>MAX_FILE)throw Error('Файл слишком большой.');let envelope;try{envelope=JSON.parse(text);}catch{throw Error('Неверный формат файла.');}
    if(!envelope || envelope.format!=='luma-encrypted-backup'||envelope.version!==1||envelope.kdf!=='PBKDF2-SHA256'||envelope.iterations!==ITERATIONS)throw Error('Формат резервной копии не поддерживается.');
    const salt=decode(envelope.salt),iv=decode(envelope.iv),cipher=decode(envelope.data);if(salt.length!==16||iv.length!==12||cipher.length<16||cipher.length>MAX_PLAINTEXT+16)throw Error('Неверный формат файла.');
    let plaintext;try{plaintext=await crypto.subtle.decrypt({name:'AES-GCM',iv},await key(password,salt,crypto),cipher);}catch{throw Error('Неверный пароль или файл повреждён.');}
    try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plaintext));}catch{throw Error('Неверное содержимое файла.');}
  }
  function validate(data,{core,video,frames,backgrounds,panelIds}){
    const bad=()=>{throw Error('Резервная копия содержит некорректные настройки.');};
    const str=(s,max)=>typeof s==='string'&&s.length>0&&s.length<=max;
    if(!data || data.schema!==1 || !Array.isArray(data.scenes)||data.scenes.length<1||data.scenes.length>100 || !Array.isArray(data.backgrounds)||data.backgrounds.length>100)bad();
    const imageIds=new Set();const images=data.backgrounds.map(item=>{if(!item || !str(item.id,100)||!/^custom:[a-z0-9-]+$/.test(item.id)||imageIds.has(item.id)||!str(item.name,100)||!['image/png','image/jpeg','image/webp'].includes(item.type)||typeof item.data!=='string'||item.data.length>Math.ceil(backgrounds.MAX_FILE_SIZE*4/3)+4)bad();imageIds.add(item.id);return {id:item.id,name:item.name,type:item.type,data:item.data};});
    const sceneIds=new Set(),types=['text','screen','camera','game','chat','chat-line'];
    const scenes=data.scenes.map(scene=>{
      if(!scene || !str(scene.id,100)||sceneIds.has(scene.id)||!str(scene.name,40)||!Array.isArray(scene.objects)||scene.objects.length>50)bad();sceneIds.add(scene.id);
      const bg=scene.background||'studio';if(typeof bg!=='string'||(!backgrounds.presets.some(p=>p.id===bg)&&!imageIds.has(bg)))bad();const objectIds=new Set();
      const objects=scene.objects.map(o=>{if(!o || !str(o.id,100)||objectIds.has(o.id)||!types.includes(o.type)||![o.x,o.y,o.w,o.h].every(Number.isFinite))bad();objectIds.add(o.id);
        const out={id:o.id,type:o.type,...core.clampRect(o),text:typeof o.text==='string'?o.text.slice(0,120):''};if(o.hidden===true)out.hidden=true;
        if(o.chatLayouts && typeof o.chatLayouts==='object'){const rects={};for(const mode of ['vertical','horizontal']){const rect=o.chatLayouts[mode];if(rect && [rect.x,rect.y,rect.w,rect.h].every(Number.isFinite))rects[mode]=core.clampRect(rect);}out.chatLayouts=rects;}return out;});
      return {id:scene.id,name:scene.name,background:bg,frame:frames.sceneStyle(scene.frame),cameraFrame:frames.cameraStyle(scene.cameraFrame),voiceSettings:frames.voiceSettings(scene.voiceSettings),objects};
    });
    let config;try{config=video.settings(data.video?.resolution,data.video?.fps);}catch{bad();}
    const videoOptions={...config,chromaEnabled:data.video.chromaEnabled===true,mirrorCamera:data.video.mirrorCamera===true,chromaSensitivity:Number.isFinite(data.video.chromaSensitivity)?Math.max(0,Math.min(100,data.video.chromaSensitivity)):50};
    const destinations={};if(!data.destinations||typeof data.destinations!=='object'||Array.isArray(data.destinations))bad();
    for(const id of ['twitch','youtube','vk'])if(data.destinations[id]){const d=data.destinations[id];if(!str(d.url,2048)||!str(d.key,1024)||/[\s?#]/.test(d.key))bad();let url;try{url=new URL(d.url);}catch{bad();}if(!['rtmp:','rtmps:'].includes(url.protocol)||url.username||url.password)bad();destinations[id]={url:url.toString(),key:d.key};}
    let chat=null;if(data.chat){if(!/^[a-z0-9_]{1,25}$/.test(data.chat.channel||'')||!/^[a-z0-9_]{1,25}$/.test(data.chat.login||'')||!/^[a-z0-9]{1,500}$/i.test(data.chat.token||''))bad();chat={channel:data.chat.channel,login:data.chat.login,token:data.chat.token};}
    let twitch=null;if(data.twitch){if(!/^[a-z0-9]{1,100}$/i.test(data.twitch.clientId||'')||!/^[a-z0-9]{1,500}$/i.test(data.twitch.token||''))bad();twitch={clientId:data.twitch.clientId,token:data.twitch.token};}
    if(!Array.isArray(data.audio)||data.audio.length>30)bad();const audio=data.audio.map(a=>{if(!a||typeof a.deviceId!=='string'||a.deviceId.length>512||!str(a.name,100)||!Number.isFinite(a.volume)||a.volume<0||a.volume>1)bad();return {deviceId:a.deviceId,name:a.name,volume:a.volume,muted:a.muted===true,voice:a.voice===true};});
    const collapsed={};for(const id of panelIds)if(data.collapsed?.[id]===true)collapsed[id]=true;
    return {scenes,images,video:videoOptions,active:sceneIds.has(data.active)?data.active:scenes[0].id,theme:['amber','violet','minimal'].includes(data.theme)?data.theme:'amber',showBrand:data.showBrand!==false,collapsed,destinations,chat,twitch,audio};
  }
  return {MAX_FILE,MAX_PLAINTEXT,encode,decode,encrypt,decrypt,validate};
});
