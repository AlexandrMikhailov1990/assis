const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
class Element{
 constructor(tag='div'){this.tag=tag;this.children=[];this.parent=null;this.attrs={};this.hidden=false;this.textContent='';this.events={};}
 append(...items){for(const item of items){if(item.parent)item.parent.children=item.parent.children.filter(c=>c!==item);item.parent=this;this.children.push(item)}}
 setAttribute(name,value){this.attrs[name]=String(value)}getAttribute(name){return this.attrs[name]}
 addEventListener(name,fn){this.events[name]=fn}click(){this.events.click?.()}
 querySelector(selector){if(selector===':scope > .panel-head')return this.children.find(c=>c.className==='panel-head');if(selector==='b')return this.children.find(c=>c.tag==='b');return null}
}
test('collapsed panels retain their contents, aria state and preference',()=>{
 const source=fs.readFileSync(require.resolve('../public/panel-collapse.js'),'utf8'),section=new Element('section');section.id='audioSection';const head=new Element();head.className='panel-head';const title=new Element('b');title.textContent='Аудио';head.append(title);const content=new Element();content.id='playing';section.append(head,content);
 let stored='{}';const sandbox={document:{querySelectorAll:()=>[section],createElement:t=>new Element(t)},localStorage:{getItem:()=>stored,setItem:(_k,v)=>stored=v}};vm.runInNewContext(source,sandbox);sandbox.LumaPanels.init();const body=section.children[1],button=head.children.at(-1);assert.equal(body.children[0],content);assert.equal(button.getAttribute('aria-expanded'),'true');button.click();assert(body.hidden);assert.equal(button.getAttribute('aria-expanded'),'false');assert(JSON.parse(stored).audioSection);sandbox.LumaPanels.expand('audioSection');assert(!body.hidden);assert.equal(button.getAttribute('aria-expanded'),'true');assert.equal(body.children[0],content);assert.equal(JSON.parse(stored).audioSection,undefined);
});
test('scene remote sends selection and retains focused buttons across heartbeats',()=>{
 const source=fs.readFileSync(require.resolve('../public/scene-remote.js'),'utf8');const list=new Element(),status=new Element();list.replaceChildren=function(){this.children=[]};let channel,tick;
 class BC{constructor(name){this.name=name;this.sent=[];channel=this}postMessage(x){this.sent.push(x)}close(){this.closed=true}}
 const sandbox={document:{querySelector:s=>s==='#sceneButtons'?list:status,createElement:t=>new Element(t)},location:{hash:'#'+('a'.repeat(32))},BroadcastChannel:BC,setInterval:fn=>tick=fn,addEventListener(){},Date};vm.runInNewContext(source,sandbox);assert.equal(channel.name,'luma-scenes-'+('a'.repeat(32)));assert.equal(channel.sent[0].type,'request');
 const snapshot={type:'snapshot',active:'a',scenes:[{id:'a',name:'Одна'},{id:'b',name:'Другая'}]};channel.onmessage({data:snapshot});assert.equal(list.children.length,2);assert.equal(list.children[0].attrs['aria-pressed'],'true');const sameButton=list.children[0];channel.onmessage({data:snapshot});assert.equal(list.children[0],sameButton);list.children[1].onclick();assert.equal(channel.sent.at(-1).type,'select');assert.equal(channel.sent.at(-1).id,'b');tick();
});
test('native scene panel is restricted to studio and reuses the window',async()=>{
 const source=fs.readFileSync(require.resolve('../electron.js'),'utf8'),code=source.slice(source.indexOf("ipcMain.handle('luma:open-scene-panel'"),source.indexOf('// A picker can return'));
 let handler,created,allowed=true;class Window{constructor(options){created=this;this.options=options;this.webContents={setWindowOpenHandler:fn=>this.openHandler=fn,on:(name,fn)=>{if(name==='will-navigate')this.guard=fn}}}on(){}isDestroyed(){return false}async loadURL(url){this.url=url}focus(){this.focused=true}close(){}}
 const sandbox={ipcMain:{handle:(_name,fn)=>handler=fn},requireStudio(){if(!allowed)throw Error('forbidden')},BrowserWindow:Window,mainWindow:{},server:{address:()=>({port:4173})},scenePanel:null};vm.runInNewContext(code,sandbox);
 const token='b'.repeat(32);await assert.rejects(handler({},'bad'));allowed=false;await assert.rejects(handler({},token));allowed=true;assert.equal(await handler({},token),true);assert.equal(created.url,`http://127.0.0.1:4173/scene-remote.html#${token}`);assert.equal(created.options.webPreferences.nodeIntegration,false);assert.equal(created.openHandler().action,'deny');let blocked=false;created.guard({preventDefault(){blocked=true}},'https://example.com');assert(blocked);await handler({},token);assert(created.focused);
});
