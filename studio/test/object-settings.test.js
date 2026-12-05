const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),core=require('../public/core');
const source=fs.readFileSync(require.resolve('../public/app.js'),'utf8');
test('double click picks the topmost visible object only in edit mode',()=>{
 const code=source.slice(source.indexOf('function objectAt('),source.indexOf('renderScenes();renderEditor();draw();'));
 const handlers={},objects=[{id:'screen',type:'screen',x:0,y:0,w:1280,h:720},{id:'camera',type:'camera',x:900,y:400,w:300,h:200},{id:'hidden',type:'game',visible:false,x:900,y:400,w:300,h:200}];
 const state={editing:true,selected:null,game:null};let opened=null;
 const s={state,scene:()=>({objects}),LumaCore:core,previewWrap:{addEventListener(name,fn){handlers[name]=fn}},point:e=>e.point,selectedObject:()=>objects.find(o=>o.id===state.selected),renderEditor(){},openObjectSettings(o){opened=o},saveScenes(){}};
 vm.runInNewContext(code,s);handlers.dblclick({target:{id:''},point:{x:1000,y:500}});assert.equal(opened.id,'camera');assert.equal(state.selected,'camera');opened=null;state.editing=false;handlers.dblclick({target:{id:''},point:{x:1000,y:500}});assert.equal(opened,null);state.editing=true;handlers.dblclick({target:{id:'resizeHandle'},point:{x:1000,y:500}});assert.equal(opened,null);handlers.dblclick({target:{id:''},point:{x:2000,y:500}});assert.equal(opened,null);
});
test('object settings exposes the appropriate controls without toggling sources on open',()=>{
 const code=source.slice(source.indexOf('const objectSettingsDialog='),source.indexOf('function disconnectSource('));
 const els=new Map();function $(key){if(!els.has(key))els.set(key,{hidden:false,value:'',textContent:'',showModal(){this.open=true},close(){this.open=false},focus(){},click(){}});return els.get(key)}
 const objects=[{id:'c',type:'camera'},{id:'s',type:'screen'},{id:'t',type:'text',text:'Привет'},{id:'ch',type:'chat-line'},{id:'g',type:'game'}];const state={editing:true,camera:{mode:'camera'},screen:{mode:'screen'},selected:'c'};let connected=0,disconnected=0;
 const s={$,state,LumaCore:core,videoPreferences:{mirrorCamera:false},saveVideoPreferences(){},objectLabels:{camera:'Камера',screen:'Экран',text:'Текст','chat-line':'Чат в строку',game:'Игра'},selectedObject:()=>objects.find(o=>o.id===state.selected),connectVideo:()=>connected++,disconnectSource:()=>disconnected++,saveScenes(){},renderEditor(){},showSection(){},document:{getElementById(){return {scrollIntoView(){},focus(){}}}}};vm.runInNewContext(code,s);
 for(const o of objects){state.selected=o.id;s.openObjectSettings(o);assert.equal($('#objectSettingsDialog').open,true);const target={camera:'Camera',screen:'Screen',text:'Text','chat-line':'Chat',game:'Game'}[o.type];assert.equal($('#objectSettings'+target).hidden,false);$('#objectSettingsDialog').close();}assert.equal(connected,0);assert.equal(disconnected,0);
 state.selected='ch';s.openObjectSettings(objects[3]);assert.equal($('#chatLayoutSelect').value,'horizontal');$('#objectSettingsDialog').close();
 state.selected='t';s.openObjectSettings(objects[2]);$('#objectSettingsTextInput').oninput({target:{value:'Изменено'}});assert.equal(objects[2].text,'Изменено');
});
