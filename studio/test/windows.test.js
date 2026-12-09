const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const app=fs.readFileSync(require.resolve('../public/app.js'),'utf8');
test('Windows help shows loopback instructions and launches the audio picker',()=>{
  const code=app.slice(app.indexOf('const isWindows='),app.indexOf("$('#gameAudioHelpBtn').onclick"));
  for(const [platform,windows] of [['win32',true],['darwin',false]]){
    const els=new Map();function $(id){if(!els.has(id))els.set(id,{hidden:id==='#gameAudioWindows'||id==='#connectWindowsAudio',textContent:'',click(){this.clicked=true},close(){this.closed=true}});return els.get(id)}
    vm.runInNewContext(code,{$,lumaPlatform:platform,navigator:{userAgent:''}});
    if(windows){assert.equal($('#gameAudioMac').hidden,true);assert.equal($('#gameAudioWindows').hidden,false);assert.equal($('#connectBlackHole').hidden,true);assert.equal($('#connectWindowsAudio').hidden,false);$('#connectWindowsAudio').onclick();assert.equal($('#gameAudioDialog').closed,true);assert.equal($('#audioCapture').clicked,true);}
    else{assert.equal($('#gameAudioWindows').hidden,true);assert.notEqual($('#gameAudioMac').hidden,true);}
  }
});
test('system audio capture is single-instance, requests loopback and stops unusable tracks',async()=>{
 const code=app.slice(app.indexOf("$('#audioCapture').onclick"),app.indexOf("$('#musicFile').onchange"));let ended=false,options,added=0,notice='';const button={disabled:false};const stream={getAudioTracks:()=>[],getTracks:()=>[{stop(){ended=true}}]};const mixer={sources:new Map(),addStream(){added++;}};
 const sandbox={$:()=>button,mixer,ensureMixer:()=>mixer,navigator:{mediaDevices:{getDisplayMedia:async opt=>{options=opt;return stream}}},LumaVideo:{displayOptions:a=>({audio:a})},toast:s=>notice=s,addedAudio:()=>{}};vm.runInNewContext(code,sandbox);await button.onclick();assert.equal(options.audio,true);assert(ended);assert.match(notice,/недоступен/);assert.equal(button.disabled,false);
 mixer.sources.set('existing',{kind:'system'});await button.onclick();assert.match(notice,/уже подключён/);assert.equal(added,0);
});
test('native picker asks permission via selected source and warns that audio is system-wide',()=>{
 const electron=fs.readFileSync(require.resolve('../electron.js'),'utf8'),picker=fs.readFileSync(require.resolve('../public/picker.js'),'utf8');
 assert.match(electron,/pending\.audioRequested \? \{audio:'loopback'\}/);assert.match(electron,/sources\[index\]/);assert.match(picker,/общий звук компьютера/);assert.match(picker,/не ограничивается выбранным окном/);
});
test('Windows build targets unsigned x64 NSIS with installer icon',()=>{
 const pkg=require('../package.json');assert.equal(pkg.scripts['dist:win'],'electron-builder --win nsis');assert(pkg.build.win.target.some(t=>t.target==='nsis'&&t.arch.includes('x64')));assert.equal(pkg.build.nsis.perMachine,false);assert(fs.existsSync(require('node:path').join(__dirname,'..',pkg.build.win.icon)));
});
