const test=require('node:test');const assert=require('node:assert/strict');const audio=require('../public/audio-mixer'),frames=require('../public/frames');
function fakeContext(){
 function node(){return {links:[],connect(n){this.links.push(n)},disconnect(){this.links=[]}};}
 return {destination:node(),createMediaStreamDestination(){const n=node();n.stream={getAudioTracks:()=>[{id:'mixed'}]};return n;},createGain(){return {...node(),gain:{value:1}};},createConstantSource(){return {...node(),offset:{value:0},start(){}};},createAnalyser(){return {...node(),frequencyBinCount:128,getByteFrequencyData(a){a.fill(128);}};},createMediaStreamSource(){return node()},createMediaElementSource(){return node()}};
}
function stream(){const track={readyState:'live',stopped:false,handlers:[],addEventListener(_e,fn){this.handlers.push(fn)},stop(){this.stopped=true},end(){this.readyState='ended';this.handlers.forEach(fn=>fn())}};return {track,getAudioTracks:()=>[track],getTracks:()=>[track]};}
test('multiple sources share a stable mix but have independent volume and mute',()=>{
 const context=fakeContext(),ended=[];const mixer=audio.create(context,item=>ended.push(item.id)),a=stream(),b=stream();const first=mixer.addStream('Микрофон',a),second=mixer.addStream('Гарнитура',b);const mixed=mixer.destination.stream.getAudioTracks()[0];
 mixer.setVolume(first.id,.3);mixer.setMuted(second.id,true);assert.equal(first.gain.gain.value,.3);assert.equal(second.gain.gain.value,0);assert(mixer.spectrum(first.id).some(v=>v>0));assert(mixer.spectrum(second.id).every(v=>v===0));mixer.setVolume(second.id,.45);assert.equal(second.gain.gain.value,0);mixer.setMuted(second.id,false);assert.equal(second.gain.gain.value,.45);
 assert.equal(mixer.destination.stream.getAudioTracks()[0].id,mixed.id);mixer.remove(first.id);assert(a.track.stopped);assert.equal(mixer.sources.size,1);b.track.end();assert(b.track.stopped);assert.deepEqual(ended,[second.id]);assert.equal(mixer.sources.size,0);
});
test('music element cleanup and monitoring are independently controlled',()=>{
 const ctx=fakeContext(),mix=audio.create(ctx);let cleaned=0;const item=mix.addElement('Музыка',{},()=>cleaned++);assert.equal(item.kind,'music');const monitor=ctx.destination;assert.equal(monitor.links.length,0);mix.setMonitor(true);mix.remove(item.id);assert.equal(cleaned,1);assert.equal(mix.sources.size,0);assert.throws(()=>mix.addStream('bad',{getAudioTracks:()=>[]}));
});
test('frames validate presets and voice visualization follows sound levels',()=>{
 assert.equal(frames.sceneStyle('unknown'),'none');assert.equal(frames.cameraStyle('unknown'),'auto');
 const fills=[],rects=[];const ctx=new Proxy({fillRect:(...a)=>fills.push(a),strokeRect:(...a)=>rects.push(a)},{get:(o,k)=>o[k]||(()=>{})});
 const object={x:0,y:0,w:300,h:200};frames.drawCamera(ctx,object,'auto','#fff',[],true);assert.equal(rects.length,0);
 frames.drawCamera(ctx,object,'voice','#fff',[0,.5,1],true);assert.equal(rects.length,1);assert.equal(fills.length,3);assert(fills[0][3]<fills[1][3]&&fills[1][3]<fills[2][3]);assert(fills.every(bar=>bar[1]===4));frames.drawScene(ctx,'gold');assert.equal(rects.length,3);
});

test('voice bars are transparent, attached to the top edge and support solid and gradient colors',()=>{
 const fills=[],stops=[],gradient={addColorStop:(...args)=>stops.push(args)};
 const ctx={lineWidth:1,save(){},restore(){},strokeRect(){},fillRect(...rect){fills.push({rect,color:this.fillStyle})},createLinearGradient(...args){this.gradientArgs=args;return gradient}};
 const rect={x:20,y:50,w:300,h:200};
 frames.drawCamera(ctx,rect,'voice','#fff',[0,.5,1],false,{mode:'solid',start:'#123456'});
 assert.equal(fills.length,3);assert(fills.every(f=>f.color==='#123456'&&f.rect[1]===54));assert(fills.every(f=>f.rect[1]+f.rect[3]<rect.y+rect.h));
 fills.length=0;frames.drawCamera(ctx,rect,'voice','#fff',[0,.5,1],false,{mode:'gradient',start:'#aabbcc',end:'#dd33ee'});
 assert.deepEqual(ctx.gradientArgs,[20,0,320,0]);assert.deepEqual(stops,[[0,'#aabbcc'],[1,'#dd33ee']]);assert(fills.every(f=>f.color===gradient));
});
test('voice color settings validate stored values',()=>{assert.deepEqual(frames.voiceSettings({mode:'invalid',start:'red',end:'#AABBCC'}),{mode:'solid',start:'#efa15f',end:'#aabbcc'});assert.equal(frames.voiceSettings(null).mode,'solid');});
