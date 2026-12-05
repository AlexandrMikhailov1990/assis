(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.LumaFrames=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
  const sceneStyles=['none','gold','neon','minimal'],cameraStyles=['auto','none','classic','neon','voice'];
  function sceneStyle(value){return sceneStyles.includes(value)?value:'none';}
  function cameraStyle(value){return cameraStyles.includes(value)?value:'auto';}
  function drawScene(ctx,style){
    if(!sceneStyles.includes(style)||style==='none')return;ctx.save();
    if(style==='gold'){ctx.strokeStyle='#e5b66a';ctx.lineWidth=5;ctx.strokeRect(10,10,1260,700);ctx.strokeStyle='rgba(255,226,169,.6)';ctx.lineWidth=1;ctx.strokeRect(19,19,1242,682);}
    else if(style==='neon'){ctx.strokeStyle='#a780ff';ctx.shadowColor='#a35cff';ctx.shadowBlur=16;ctx.lineWidth=6;ctx.strokeRect(10,10,1260,700);}
    else{ctx.strokeStyle='rgba(255,255,255,.8)';ctx.lineWidth=2;ctx.strokeRect(14,14,1252,692);}
    ctx.restore();
  }
  function drawCamera(ctx,o,style,color,levels,chroma){
    if(style==='none'||style==='auto'&&chroma)return;
    ctx.save();ctx.lineWidth=Math.max(2,Math.min(5,o.w/75));ctx.strokeStyle=style==='neon'?'#c29bff':color;
    if(style==='neon'){ctx.shadowBlur=10;ctx.shadowColor='#af7cff';}
    ctx.strokeRect(o.x+ctx.lineWidth/2,o.y+ctx.lineWidth/2,o.w-ctx.lineWidth,o.h-ctx.lineWidth);
    if(style==='voice'){
      const values=levels||Array(16).fill(0),gap=Math.max(1,o.w*.006),barW=(o.w-16-gap*(values.length-1))/values.length,maxH=Math.min(o.h*.25,42),base=o.y+o.h-7;
      ctx.fillStyle='rgba(10,10,10,.65)';ctx.fillRect(o.x+3,base-maxH-3,o.w-6,maxH+6);ctx.fillStyle=color;
      values.forEach((value,i)=>{const h=2+Math.max(0,Math.min(1,value))*(maxH-2);ctx.fillRect(o.x+8+i*(barW+gap),base-h,barW,h);});
    }
    ctx.restore();
  }
  return {sceneStyles,cameraStyles,sceneStyle,cameraStyle,drawScene,drawCamera};
});
