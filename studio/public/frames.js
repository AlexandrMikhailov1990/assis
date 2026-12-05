(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.LumaFrames=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
  const sceneStyles=['none','gold','neon','minimal'],cameraStyles=['auto','none','classic','neon','voice'];
  function sceneStyle(value){return sceneStyles.includes(value)?value:'none';}
  function cameraStyle(value){return cameraStyles.includes(value)?value:'auto';}
  function voiceSettings(value){
    const v=value && typeof value==='object'?value:{};
    const valid=(color,fallback)=>typeof color==='string' && /^#[0-9a-f]{6}$/i.test(color)?color.toLowerCase():fallback;
    return {mode:v.mode==='gradient'?'gradient':'solid',start:valid(v.start,'#efa15f'),end:valid(v.end,'#b68cff')};
  }
  function drawScene(ctx,style){
    if(!sceneStyles.includes(style)||style==='none')return;ctx.save();
    if(style==='gold'){ctx.strokeStyle='#e5b66a';ctx.lineWidth=5;ctx.strokeRect(10,10,1260,700);ctx.strokeStyle='rgba(255,226,169,.6)';ctx.lineWidth=1;ctx.strokeRect(19,19,1242,682);}
    else if(style==='neon'){ctx.strokeStyle='#a780ff';ctx.shadowColor='#a35cff';ctx.shadowBlur=16;ctx.lineWidth=6;ctx.strokeRect(10,10,1260,700);}
    else{ctx.strokeStyle='rgba(255,255,255,.8)';ctx.lineWidth=2;ctx.strokeRect(14,14,1252,692);}
    ctx.restore();
  }
  function drawCamera(ctx,o,style,color,levels,chroma,voiceOptions){
    if(style==='none'||style==='auto'&&chroma)return;
    ctx.save();ctx.lineWidth=Math.max(2,Math.min(5,o.w/75));ctx.strokeStyle=style==='neon'?'#c29bff':color;
    if(style==='neon'){ctx.shadowBlur=10;ctx.shadowColor='#af7cff';}
    ctx.strokeRect(o.x+ctx.lineWidth/2,o.y+ctx.lineWidth/2,o.w-ctx.lineWidth,o.h-ctx.lineWidth);
    if(style==='voice'){
      const values=Array.isArray(levels)&&levels.length?levels.slice(0,64):Array(16).fill(0),padding=Math.min(8,o.w*.04),gap=Math.max(.5,Math.min(o.w*.006,(o.w-padding*2)/(values.length*2))),barW=Math.max(0,(o.w-padding*2-gap*(values.length-1))/values.length),maxH=Math.max(2,Math.min(o.h*.25,42)),base=o.y+ctx.lineWidth;
      const options=voiceSettings(voiceOptions);
      if(options.mode==='gradient'){const gradient=ctx.createLinearGradient(o.x,0,o.x+o.w,0);gradient.addColorStop(0,options.start);gradient.addColorStop(1,options.end);ctx.fillStyle=gradient;}else ctx.fillStyle=options.start;
      // Bars start at the upper frame and grow downward over the camera, without a background.
      values.forEach((value,i)=>{const level=Number.isFinite(value)?Math.max(0,Math.min(1,value)):0,h=2+level*(maxH-2);ctx.fillRect(o.x+padding+i*(barW+gap),base,barW,h);});
    }
    ctx.restore();
  }
  return {sceneStyles,cameraStyles,sceneStyle,cameraStyle,voiceSettings,drawScene,drawCamera};
});
