const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const core=require('../public/core');
const video=require('../public/video-settings');
const frames=require('../public/frames');

test('all video presets have the requested size, fps, bitrate and two second keyframes',()=>{
  for(const [resolution,width,height] of [['480',854,480],['720',1280,720],['1080',1920,1080]])for(const fps of [30,60]){
    const config=video.settings(resolution,fps),args=video.encoderArgs(config);
    assert.equal(config.width,width);assert.equal(config.height,height);assert.equal(config.fps,fps);assert.equal(args[args.indexOf('-r')+1],String(fps));assert.equal(args[args.indexOf('-g')+1],String(fps*2));assert.equal(args[args.indexOf('-b:v')+1],`${config.bitrateKbps}k`);
  }
  for(const [r,f] of [['4320',30],['720',120],['720','bad'],[undefined,30]])assert.throws(()=>video.settings(r,f));
});
test('green key makes green transparent, retains neutral and skin colors, and softens edges',()=>{
  const data=new Uint8ClampedArray([0,255,0,255, 160,120,100,255, 100,100,100,255, 60,105,60,255, 0,90,0,128]);
  video.applyGreenKey(data,50);assert.equal(data[3],0);assert.equal(data[7],255);assert.equal(data[11],255);assert(data[15]>0&&data[15]<255);assert.equal(data[19],0);assert(data[13]<105);
  const low=new Uint8ClampedArray([20,80,20,255]),high=new Uint8ClampedArray(low);video.applyGreenKey(low,0);video.applyGreenKey(high,100);assert(high[3]<low[3]);
});
function renderCamera(enabled,crop){
 const app=fs.readFileSync(require.resolve('../public/app.js'),'utf8');const body=app.slice(app.indexOf('function drawObject('),app.indexOf('function draw('));const calls=[];
 const target={drawImage:(...args)=>calls.push(['drawImage',...args]),fillRect:(...args)=>calls.push(['fillRect',...args]),strokeRect:()=>calls.push(['strokeRect'])};const ctx=new Proxy(target,{get:(obj,key)=>obj[key]||(()=>{})});
 const input={readyState:4,videoWidth:1000,videoHeight:500},keyed={width:1000,height:500};const sandbox={ctx,LumaCore:core,state:{camera:{video:input,crop},game:null},videoPreferences:{chromaEnabled:enabled},LumaFrames:frames,scene:()=>({cameraFrame:'auto'}),voiceLevels:[],keyedVideo:()=>keyed,cover:(img)=>calls.push(['cover',img])};
 vm.runInNewContext(body,sandbox);sandbox.drawObject({type:'camera',x:0,y:0,w:200,h:200},'#fff');return {calls,input,keyed};
}
test('webcam key uses transparent processed canvas and suppresses frame border',()=>{
 const r=renderCamera(true,null);assert(r.calls.some(x=>x[0]==='cover'&&x[1]===r.keyed));assert(!r.calls.some(x=>x[0]==='strokeRect'));
 const normal=renderCamera(false,null);assert(normal.calls.some(x=>x[0]==='cover'&&x[1]===normal.input));assert(normal.calls.some(x=>x[0]==='strokeRect'));
});
test('cropped window keys only camera source and leaves letterboxing transparent',()=>{
 const crop={x:.1,y:.2,w:.4,h:.4};const keyed=renderCamera(true,crop);assert(!keyed.calls.some(x=>x[0]==='fillRect'));const draw=keyed.calls.find(x=>x[0]==='drawImage');assert.equal(draw[1],keyed.keyed);assert.deepEqual(draw.slice(2),[100,100,400,200,0,50,200,100]);
 const normal=renderCamera(false,crop);assert(normal.calls.some(x=>x[0]==='fillRect'));assert.equal(normal.calls.find(x=>x[0]==='drawImage')[1],normal.input);
});

test('render loop scales scene coordinates and requests frames at chosen output fps',()=>{
 const app=fs.readFileSync(require.resolve('../public/app.js'),'utf8'),body=app.slice(app.indexOf('function draw('),app.indexOf('function getBackgroundImage('));
 let frameCount=0;const transforms=[];const ctx=new Proxy({setTransform:(...args)=>transforms.push(args)},{get:(o,k)=>o[k]||(()=>{})});
 const sandbox={ctx,canvas:{width:1920,height:1080},lastDrawTime:null,frameNumber:0,renderedFrames:0,videoPreferences:{fps:30},themeColors:{amber:'#fff'},state:{theme:'amber'},manualOutputTracks:new Set([{requestFrame(){frameCount++}}]),requestAnimationFrame:()=>{},mixer:null,voiceLevels:[],LumaFrames:frames,scene:()=>({objects:[]}),getBackgroundImage:()=>null,performance:{now:()=>0},cover:()=>{}};
 vm.runInNewContext(body,sandbox);for(let i=0;i<=60;i++)sandbox.draw(i*1000/60);
 assert(frameCount>=30&&frameCount<=32,`frames: ${frameCount}`);assert.deepEqual(transforms[0],[1.5,0,0,1.5,0,0]);
});
test('output manually captures rendered frames, with automatic capture fallback',()=>{
 const app=fs.readFileSync(require.resolve('../public/app.js'),'utf8'),body=app.slice(app.indexOf('function outputStream()'),app.indexOf('function makeRecorder('));
 const calls=[],track={requestFrame(){},stop(){this.stopped=true}},sandbox={canvas:{captureStream(fps){calls.push(fps);return {getVideoTracks:()=>[track],addTrack(){}}}},videoPreferences:{fps:60},state:{mic:null},ensureMixer:()=>({destination:{stream:{getAudioTracks:()=>[]}}}),manualOutputTracks:new Set()};
 vm.runInNewContext(body,sandbox);const stream=sandbox.outputStream();assert.deepEqual(calls,[0]);assert(sandbox.manualOutputTracks.has(track));sandbox.stopOutputStream(stream);assert(track.stopped);assert.equal(sandbox.manualOutputTracks.size,0);
 const automaticCalls=[],first={stop(){this.stopped=true}},fallback={stop(){}};sandbox.canvas.captureStream=fps=>{automaticCalls.push(fps);return {getVideoTracks:()=>[fps===0?first:fallback],addTrack(){}}};sandbox.outputStream();assert.deepEqual(automaticCalls,[0,60]);assert(first.stopped);
});

test('mirror transforms camera image only, with and without crop and chroma',()=>{
 const app=fs.readFileSync(require.resolve('../public/app.js'),'utf8');const body=app.slice(app.indexOf('function drawObject('),app.indexOf('function draw('));
 for(const crop of [null,{x:.1,y:.2,w:.4,h:.4}])for(const chroma of [false,true]){
  const calls=[];let depth=0;const ctx=new Proxy({save(){depth++},restore(){depth--},translate(...args){calls.push(['translate',depth,...args])},scale(...args){calls.push(['scale',depth,...args])},drawImage(){calls.push(['image',depth])},fillRect(){}},{get:(o,k)=>o[k]||(()=>{})});
  const input={readyState:4,videoWidth:1000,videoHeight:500},keyed={width:1000,height:500};const sandbox={ctx,LumaCore:core,state:{camera:{video:input,crop},screen:{video:input},game:null},videoPreferences:{chromaEnabled:chroma,mirrorCamera:true},LumaFrames:{cameraStyle:()=> 'voice',drawCamera(){calls.push(['frame',depth])}},scene:()=>({}),voiceLevels:[],keyedVideo:()=>keyed,cover(){calls.push(['cover',depth])}};
  vm.runInNewContext(body,sandbox);sandbox.drawObject({type:'camera',x:25,y:50,w:200,h:200},'#fff');assert.deepEqual(calls.find(x=>x[0]==='translate'),['translate',2,250,0]);assert.deepEqual(calls.find(x=>x[0]==='scale'),['scale',2,-1,1]);assert.equal(calls.find(x=>x[0]==='frame')[1],0);assert.equal(depth,0);
  calls.length=0;sandbox.drawObject({type:'screen',x:25,y:50,w:200,h:200},'#fff');assert(!calls.some(x=>x[0]==='scale'||x[0]==='translate'));assert.equal(depth,0);
 }
});

test('camera frame and voice visualizer are drawn outside the object clip',()=>{
 const app=fs.readFileSync(require.resolve('../public/app.js'),'utf8'),body=app.slice(app.indexOf('function drawObject('),app.indexOf('function draw('));let depth=0,clipped=false,clipAtFrame=null;const stack=[];
 const ctx=new Proxy({save(){stack.push(clipped);depth++},restore(){clipped=stack.pop();depth--},clip(){clipped=true},fillRect(){},fillText(){}},{get:(o,k)=>o[k]||(()=>{})});
 const sandbox={ctx,LumaCore:core,state:{camera:null,game:null},videoPreferences:{chromaEnabled:false},LumaFrames:{cameraStyle:()=> 'voice',drawCamera(){clipAtFrame=clipped}},scene:()=>({}),voiceLevels:[]};
 vm.runInNewContext(body,sandbox);sandbox.drawObject({type:'camera',x:20,y:50,w:300,h:200},'#fff');assert.equal(clipAtFrame,false);assert.equal(depth,0);
});

test('display capture requests cursor suppression but never assumes unsupported settings succeeded',()=>{
 assert.deepEqual(video.displayOptions(),{video:{cursor:'never'},audio:false});assert.deepEqual(video.displayOptions(true),{video:{cursor:'never'},audio:true});
 const stream=value=>({getVideoTracks:()=>[{getSettings:()=>value}]});assert.match(video.cursorStatus(stream({cursor:'never'})),/сообщает/);assert.match(video.cursorStatus(stream({cursor:'always'})),/не подтверждено/);assert.match(video.cursorStatus(stream({})),/не подтверждено/);assert.match(video.cursorStatus(null),/не подтверждено/);
});
