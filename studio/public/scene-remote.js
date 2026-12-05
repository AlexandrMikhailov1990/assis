(()=>{
  const list=document.querySelector('#sceneButtons'),status=document.querySelector('#status'),currentScene=document.querySelector('#currentScene');
  const token=location.hash.slice(1);let channel,lastSeen=0,current=[],active='';
  function render(){
    const focusedId=list.contains(document.activeElement)?document.activeElement.dataset.sceneId:null,scrollTop=list.scrollTop;let focusedButton=null;
    list.replaceChildren();for(const scene of current){
      const button=document.createElement('button');button.type='button';button.className='scene-button';button.dataset.sceneId=scene.id;if(scene.id===focusedId)focusedButton=button;button.disabled=!lastSeen;button.title=scene.name;button.setAttribute('aria-label',`Переключить сцену: ${scene.name}`);button.setAttribute('aria-pressed',String(scene.id===active));
      const icon=document.createElement('span');icon.className='scene-icon';icon.setAttribute('aria-hidden','true');icon.textContent=Array.from(scene.name.trim())[0]?.toUpperCase()||'▦';
      button.append(icon);button.onclick=()=>channel?.postMessage({type:'select',id:scene.id});list.append(button);
    }
    list.scrollTop=scrollTop;if(focusedButton && !focusedButton.disabled)focusedButton.focus({preventScroll:true});
  }
  if(!/^[a-f0-9]{32}$/.test(token)||typeof BroadcastChannel!=='function'){status.textContent='Нет связи';status.title='Откройте панель из студии';return;}
  channel=new BroadcastChannel(`luma-scenes-${token}`);
  channel.onmessage=e=>{const data=e.data;if(!data || data.type!=='snapshot' || !Array.isArray(data.scenes))return;
    const next=data.scenes.filter(s=>s && typeof s.id==='string' && typeof s.name==='string').slice(0,100).map(s=>({id:s.id,name:s.name.slice(0,40)})),nextActive=typeof data.active==='string'?data.active:'';
    const changed=!lastSeen || nextActive!==active || JSON.stringify(next)!==JSON.stringify(current);current=next;active=nextActive;lastSeen=Date.now();status.textContent='●';status.title='Связь со студией установлена';currentScene.textContent=current.find(s=>s.id===active)?.name||'';currentScene.title=currentScene.textContent;if(changed)render();};
  channel.postMessage({type:'request'});
  setInterval(()=>{if(lastSeen && Date.now()-lastSeen>10000){lastSeen=0;status.textContent='Нет связи';status.title='Откройте панель заново из студии';currentScene.textContent='';render();}if(!lastSeen)channel.postMessage({type:'request'});},3000);
  addEventListener('pagehide',()=>channel.close());
})();
