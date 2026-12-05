const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),core=require('../public/core');
function renderer(){
 const app=fs.readFileSync(require.resolve('../public/app.js'),'utf8');const code=app.slice(app.indexOf('function fitChatLine('),app.indexOf('function drawObject('));
 const fills=[],rects=[],ctx={measureText:t=>({width:Array.from(t).length*10}),fillText(text,x,y){fills.push({text,x,y,color:this.fillStyle});},fillRect(...args){rects.push(args)},fill(){rects.push('background')}};
 const sandbox={ctx,LumaCore:core,rounded(){}};vm.runInNewContext(code,sandbox);return {...sandbox,fills,rects};
}
test('chat line stays absent until a real message arrives',()=>{const r=renderer();r.drawChatLine({x:40,y:640,w:1200,h:56},undefined,'#fff');assert.equal(r.fills.length,0);assert.equal(r.rects.length,0);});
test('chat line paints name and message on the same baseline with viewer color',()=>{const r=renderer();r.drawChatLine({x:40,y:640,w:1200,h:56},{user:'Alice',login:'alice',text:'Привет!',color:'#FF00AA'},'#eee');assert.equal(r.fills.length,2);assert.equal(r.fills[0].text,'Alice:');assert.equal(r.fills[1].text,'Привет!');assert.equal(r.fills[0].y,r.fills[1].y);assert.equal(r.fills[0].color,'#FF00AA');assert.equal(r.fills[1].color,'#FF00AA');});
test('long names and messages are ellipsized instead of wrapped or squashed',()=>{const r=renderer();r.drawChatLine({x:0,y:0,w:250,h:56},{user:'ОченьДлинныйНикнеймЗрителя',text:'Это длинное сообщение '.repeat(20),color:'#000000'},'#fff');assert(r.fills[0].text.endsWith('…'));assert(r.fills[1].text.endsWith('…'));assert.equal(r.fills[0].y,r.fills[1].y);assert(r.fills[1].x+r.ctx.measureText(r.fills[1].text).width<=250);assert.equal(r.ctx.shadowColor,'rgba(255,255,255,.8)');});
test('line fitting normalizes whitespace, supports unicode and tiny widths',()=>{const r=renderer();assert.equal(r.fitChatLine('Привет\n мир',200),'Привет мир');assert.equal(r.fitChatLine('😀😀😀',20),'😀…');assert.equal(r.fitChatLine('test',5),'');});

test('chat layout switch preserves object identity, layer data and per-layout bounds',()=>{
 const o={id:'chat1',type:'chat',x:650,y:180,w:450,h:300,other:'keep'};assert(core.setChatLayout(o,'horizontal'));assert.equal(o.type,'chat-line');assert.equal(o.id,'chat1');assert.equal(o.other,'keep');assert.deepEqual([o.x,o.y,o.w,o.h],[40,640,1200,56]);
 Object.assign(o,{x:50,y:600,w:1000,h:80});assert(core.setChatLayout(o,'vertical'));assert.deepEqual([o.x,o.y,o.w,o.h],[650,180,450,300]);assert(core.setChatLayout(o,'horizontal'));assert.deepEqual([o.x,o.y,o.w,o.h],[50,600,1000,80]);assert(!core.setChatLayout(o,'horizontal'));assert(!core.setChatLayout(o,'unknown'));assert(!core.setChatLayout({type:'camera'},'vertical'));
});
test('legacy chat-line switches to a vertical default and malformed stored bounds are ignored',()=>{
 const o={id:'x',type:'chat-line',x:30,y:640,w:1100,h:60,chatLayouts:{vertical:{x:'bad',y:0,w:100,h:100}}};assert(core.setChatLayout(o,'vertical'));assert.deepEqual([o.x,o.y,o.w,o.h],[800,100,400,360]);assert(core.setChatLayout(o,'horizontal'));assert.deepEqual([o.x,o.y,o.w,o.h],[30,640,1100,60]);
});
