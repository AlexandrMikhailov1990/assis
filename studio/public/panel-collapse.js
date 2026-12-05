(function(root){
  const key='luma-collapsed-panels-v1';let collapsed={};
  try{const saved=JSON.parse(localStorage.getItem(key)||'{}');if(saved && typeof saved==='object' && !Array.isArray(saved))collapsed=saved;}catch{}
  const panels=new Map();
  function save(){try{localStorage.setItem(key,JSON.stringify(collapsed));}catch{}}
  function set(id,value){const item=panels.get(id);if(!item)return;item.body.hidden=!!value;item.button.setAttribute('aria-expanded',String(!value));item.button.title=value?'Развернуть блок':'Свернуть блок';item.button.setAttribute('aria-label',`${value?'Развернуть':'Свернуть'}: ${item.label}`);item.button.textContent=value?'▾':'▴';if(value)collapsed[id]=true;else delete collapsed[id];save();}
  function init(){
    document.querySelectorAll('section.panel[id]').forEach(section=>{
      const head=section.querySelector(':scope > .panel-head');if(!head)return;
      const body=document.createElement('div');body.className='panel-body';body.id=`${section.id}-body`;
      for(const child of [...section.children])if(child!==head)body.append(child);
      section.append(body);
      const button=document.createElement('button');button.type='button';button.className='panel-collapse';button.setAttribute('aria-controls',body.id);head.append(button);
      const label=head.querySelector('b')?.textContent || section.id;panels.set(section.id,{body,button,label});set(section.id,collapsed[section.id]===true);
      button.addEventListener('click',()=>set(section.id,!body.hidden));
    });
  }
  root.LumaPanels={init,expand:id=>set(id,false),snapshot:()=>({...collapsed}),restore:values=>{for(const id of panels.keys())set(id,values?.[id]===true);}};
})(globalThis);
