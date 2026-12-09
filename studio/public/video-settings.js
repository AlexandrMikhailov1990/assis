(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.LumaVideo=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
  const sizes={'480':{width:854,height:480},'720':{width:1280,height:720},'1080':{width:1920,height:1080}};
  function settings(resolution,fps){
    if(!Object.hasOwn(sizes,String(resolution)) || ![30,60].includes(Number(fps)))throw new Error('Неподдерживаемые настройки видео.');
    const size=sizes[String(resolution)],rate=Number(fps);
    const bitrates={'480':{30:2000,60:3000},'720':{30:3000,60:4500},'1080':{30:4500,60:6000}};
    return {resolution:String(resolution),width:size.width,height:size.height,fps:rate,bitrateKbps:bitrates[String(resolution)][rate]};
  }
  function encoderArgs(video){return ['-b:v',`${video.bitrateKbps}k`,'-maxrate',`${video.bitrateKbps}k`,'-bufsize',`${video.bitrateKbps*2}k`,'-r',String(video.fps),'-g',String(video.fps*2)];}
  // This is an optional capture preference: browsers/Electron can ignore it.
  function displayOptions(audio=false){return {video:{cursor:'never'},audio:!!audio};}
  function cursorStatus(stream){
    let cursor;try{cursor=stream?.getVideoTracks?.()[0]?.getSettings?.().cursor;}catch{}
    if(cursor==='never')return 'Источник сообщает, что системный указатель скрыт. Курсор, нарисованный самой игрой, может оставаться видимым.';
    return 'Скрытие указателя не подтверждено: система или браузер могут показывать его в захвате. Проверьте пробную запись; курсор игры тоже может оставаться видимым.';
  }
  // Green dominance works across a range of lighting levels.
  // Sensitivity lowers the dominance required; a soft transition retains natural edges.
  function applyGreenKey(pixels,sensitivity){
    const threshold=60-Math.max(0,Math.min(100,Number(sensitivity)||0))*.5, softness=25;
    for(let i=0;i<pixels.length;i+=4){
      const r=pixels[i],g=pixels[i+1],b=pixels[i+2],dominance=g-Math.max(r,b);
      const keep=Math.max(0,Math.min(1,1-(dominance-threshold)/softness));
      pixels[i+3]=Math.round(pixels[i+3]*keep);
      if(keep>0 && keep<1)pixels[i+1]=Math.round(g-(g-Math.max(r,b))*(1-keep)*.65);
    }
    return pixels;
  }
  return {settings,encoderArgs,displayOptions,cursorStatus,applyGreenKey};
});
