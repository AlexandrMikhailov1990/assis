const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const nav=require('../public/navigation');
test('every navigation item maps to real distinct workspaces with a meaningful panel',()=>{
 const html=fs.readFileSync(require.resolve('../public/index.html'),'utf8'), ids=new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1])),buttons=[...html.matchAll(/data-go="([^"]+)"/g)].map(m=>m[1]);
 assert.deepEqual(buttons,Object.keys(nav.views));assert.equal(new Set(buttons).size,buttons.length);
 const all=nav.views.studio.panels;assert.equal(new Set(all).size,all.length);
 for(const name of buttons){const view=nav.select(name);assert(view.title&&view.label&&view.description&&view.panels.length);for(const id of view.panels){assert(ids.has(id),`${name} references missing panel ${id}`);assert(all.includes(id));}}
 assert.equal(nav.select('toString'),null);assert.equal(nav.select('missing'),null);
 assert(nav.select('scenes').panels.includes('scenesSection'));assert(nav.select('sources').panels.includes('audioSection'));assert(nav.select('design').panels.includes('backgroundsSection'));assert(nav.select('platforms').panels.includes('twitchSettingsSection'));assert(nav.select('chat').panels.includes('chatSection'));assert(nav.select('settings').panels.includes('videoSettingsSection'));
});
