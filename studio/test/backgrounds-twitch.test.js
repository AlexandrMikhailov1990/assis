const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const backgrounds=require('../public/backgrounds');
const twitch=require('../public/twitch-api');

test('ten unique background presets including all seasons are packaged',()=>{
  assert.equal(backgrounds.presets.length,10);
  assert.equal(new Set(backgrounds.presets.map(x=>x.id)).size,10);
  for(const season of ['spring','summer','autumn','winter'])assert(backgrounds.presets.some(x=>x.id===season));
  for(const item of backgrounds.presets)assert(fs.existsSync(path.join(__dirname,'../public',item.url)));
});
test('custom images validate type, size and dimensions; missing storage fails gracefully',async()=>{
  backgrounds.validateFile({type:'image/jpeg',size:42});backgrounds.validateDimensions(1920,1080);
  assert.throws(()=>backgrounds.validateFile({type:'image/svg+xml',size:1}));
  assert.throws(()=>backgrounds.validateFile({type:'image/png',size:backgrounds.MAX_FILE_SIZE+1}));
  assert.throws(()=>backgrounds.validateDimensions(10000,10000));
  await assert.rejects(backgrounds.createStore(null).list(),/недоступно/);
});
test('only changed channel settings are sent and validation preserves unchanged existing tags',()=>{
 const initial={title:'Live',game_id:'42',broadcaster_language:'ru',tags:['old-tag'],is_branded_content:false};
 const values={title:'New',game_id:'42',broadcaster_language:'ru',tagsText:'old-tag',is_branded_content:false};
 assert.deepEqual(twitch.makePatch(initial,values),{title:'New'});
 assert.deepEqual(twitch.makePatch(initial,{...values,title:'Live',game_id:'',tagsText:'Игры, Test',is_branded_content:true}),{game_id:'',tags:['Игры','Test'],is_branded_content:true});
 assert.throws(()=>twitch.makePatch(initial,{...values,title:'  '}),/Название/);
 assert.throws(()=>twitch.makePatch(initial,{...values,tagsText:'плохой тег'}),/тегов/);
 assert.throws(()=>twitch.makePatch(initial,{...values,broadcaster_language:'русский'}),/языка/);
});
test('Twitch loads token owner, searches categories, and patches owner with correct credentials',async()=>{
 const calls=[];const fetch=async(url,options)=>{calls.push({url,options});if(url.endsWith('/users'))return {ok:true,status:200,json:async()=>({data:[{id:'123',login:'owner'}]})};if(url.includes('/channels?') && options.method==='PATCH')return {ok:true,status:204};if(url.includes('/channels?'))return {ok:true,status:200,json:async()=>({data:[{broadcaster_id:'123',title:'Old',game_id:'42',game_name:'Game',broadcaster_language:'ru',tags:['Fun'],is_branded_content:false}]})};return {ok:true,status:200,json:async()=>({data:[{id:'55',name:'A game'}]})};};
 const api=twitch.create('client123','oauth:token123',fetch);const data=await api.load();assert.equal(data.user.id,'123');assert.equal(data.channel.title,'Old');
 assert.deepEqual(await api.searchCategories('A game'),[{id:'55',name:'A game'}]);await api.update(data.user.id,{title:'New'});
 assert.equal(calls[0].options.headers.Authorization,'Bearer token123');assert.equal(calls[0].options.headers['Client-Id'],'client123');assert.match(calls[2].url,/query=A%20game/);assert.equal(calls[3].options.body,'{"title":"New"}');assert.match(calls[3].url,/broadcaster_id=123/);
});
test('Twitch failures do not expose tokens or response content',async()=>{
 const api=twitch.create('client','secret',async()=>({ok:false,status:403,json:async()=>({message:'secret'})}));await assert.rejects(api.load(),err=>/channel:manage:broadcast/.test(err.message)&&!err.message.includes('secret'));
 const offline=twitch.create('client','secret',async()=>{throw Error('secret')});await assert.rejects(offline.load(),err=>!err.message.includes('secret'));
 assert.throws(()=>twitch.create('client','token with spaces',async()=>{}));
});
test('Twitch status checks the owner stream and reports offline correctly',async()=>{
 const urls=[];let online=true;const api=twitch.create('client','token',async url=>{urls.push(url);return {ok:true,status:200,json:async()=>({data:online?[{user_id:'123',type:'live'}]:[]})}});
 assert.equal(await api.liveStatus('123'),true);online=false;assert.equal(await api.liveStatus('123'),false);assert.match(urls[0],/streams\?user_id=123/);await assert.rejects(api.liveStatus('bad'));
});
