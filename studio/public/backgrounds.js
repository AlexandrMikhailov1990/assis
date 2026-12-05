(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.LumaBackgrounds=factory();
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  const presets=[
    {id:'studio',name:'Студия',url:'/studio-bg.png'},
    {id:'spring',name:'Весна',url:'/backgrounds/spring.jpg'},
    {id:'summer',name:'Лето',url:'/backgrounds/summer.jpg'},
    {id:'autumn',name:'Осень',url:'/backgrounds/autumn.jpg'},
    {id:'winter',name:'Зима',url:'/backgrounds/winter.jpg'},
    {id:'neon',name:'Неоновый город',url:'/backgrounds/neon.jpg'},
    {id:'mountains',name:'Горное озеро',url:'/backgrounds/mountains.jpg'},
    {id:'space',name:'Космос',url:'/backgrounds/space.jpg'},
    {id:'rain',name:'Дождливый вечер',url:'/backgrounds/rain.jpg'},
    {id:'minimal',name:'Абстракция',url:'/backgrounds/minimal.jpg'}
  ];
  const MAX_FILE_SIZE=10*1024*1024, MAX_PIXELS=32000000;
  function validateFile(file) {
    if(!file || !['image/jpeg','image/png','image/webp'].includes(file.type))throw new Error('Выберите изображение JPG, PNG или WebP.');
    if(!file.size || file.size>MAX_FILE_SIZE)throw new Error('Размер файла должен быть не больше 10 МБ.');
  }
  function validateDimensions(width,height){if(!width||!height||width*height>MAX_PIXELS)throw new Error('Изображение повреждено или слишком большое (максимум 32 мегапикселя).');}
  function createStore(indexedDB){
    let database;
    function open(){
      if(!indexedDB)return Promise.reject(new Error('Локальное хранилище фонов недоступно.'));
      if(database)return Promise.resolve(database);
      return new Promise((resolve,reject)=>{
        const request=indexedDB.open('luma-backgrounds',1);
        request.onupgradeneeded=()=>{if(!request.result.objectStoreNames.contains('images'))request.result.createObjectStore('images',{keyPath:'id'});};
        request.onerror=()=>reject(new Error('Не удалось открыть хранилище фонов.'));
        request.onsuccess=()=>{database=request.result;database.onversionchange=()=>{database.close();database=null;};resolve(database);};
      });
    }
    async function transaction(mode,action){
      const db=await open();return new Promise((resolve,reject)=>{
        const tx=db.transaction('images',mode),request=action(tx.objectStore('images'));let result;
        request.onsuccess=()=>{result=request.result;};request.onerror=()=>reject(new Error('Не удалось обработать фон.'));
        tx.oncomplete=()=>resolve(result);tx.onabort=()=>reject(new Error('Не удалось сохранить изменение фона.'));tx.onerror=()=>reject(new Error('Не удалось сохранить изменение фона.'));
      });
    }
    async function replaceAll(items){const db=await open();return new Promise((resolve,reject)=>{const tx=db.transaction('images','readwrite'),store=tx.objectStore('images');store.clear();for(const item of items)store.put(item);tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new Error('Не удалось восстановить фоны.'));});}
    return {list:()=>transaction('readonly',s=>s.getAll()),put:item=>transaction('readwrite',s=>s.put(item)),remove:id=>transaction('readwrite',s=>s.delete(id)),replaceAll};
  }
  return {presets,MAX_FILE_SIZE,MAX_PIXELS,validateFile,validateDimensions,createStore};
});
