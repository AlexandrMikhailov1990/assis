(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.LumaTwitch=factory();
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  const API='https://api.twitch.tv/helix';
  function validateCredentials(clientId,token){
    if(!/^[a-z0-9]{1,100}$/i.test(clientId))throw new Error('Укажите корректный Client ID приложения Twitch.');
    if(!/^[a-z0-9]{1,500}$/i.test(token))throw new Error('Укажите пользовательский OAuth-токен Twitch.');
  }
  function create(clientId,token,fetchFn){
    clientId=clientId.trim();token=token.trim().replace(/^oauth:/i,'');validateCredentials(clientId,token);
    async function request(path,options={}){
      let response;
      try{response=await fetchFn(API+path,{...options,headers:{'Client-Id':clientId,'Authorization':`Bearer ${token}`,...(options.body?{'Content-Type':'application/json'}:{})},cache:'no-store'});}
      catch{throw new Error('Не удалось связаться с Twitch. Проверьте интернет или настройки браузера.');}
      if(!response.ok){
        if(response.status===401 || response.status===403)throw new Error('Twitch отклонил доступ. Проверьте Client ID, токен и разрешение channel:manage:broadcast у владельца канала.');
        if(response.status===409)throw new Error('Twitch сейчас не позволяет изменить отметку рекламного контента. Попробуйте позже.');
        if(response.status===429)throw new Error('Twitch ограничил количество запросов. Попробуйте позже.');
        if(response.status===400)throw new Error('Twitch отклонил настройки. Проверьте название, категорию, язык и теги.');
        throw new Error(`Ошибка Twitch (${response.status}). Попробуйте позже.`);
      }
      if(response.status===204)return null;
      try{return await response.json();}catch{throw new Error('Twitch вернул некорректный ответ.');}
    }
    async function load(){
      const users=await request('/users');const user=users?.data?.[0];
      if(!user || !/^\d+$/.test(user.id||''))throw new Error('Не удалось определить владельца токена Twitch.');
      const channels=await request('/channels?broadcaster_id='+encodeURIComponent(user.id));const channel=channels?.data?.[0];
      if(!channel || channel.broadcaster_id!==user.id)throw new Error('Не удалось получить настройки канала владельца токена.');
      return {user:{id:user.id,login:user.login,display_name:user.display_name},channel:{title:channel.title||'',game_id:channel.game_id||'',game_name:channel.game_name||'',broadcaster_language:channel.broadcaster_language||'other',tags:Array.isArray(channel.tags)?channel.tags:[],is_branded_content:!!channel.is_branded_content}};
    }
    async function searchCategories(query){
      query=query.trim();if(!query)return [];
      const result=await request('/search/categories?query='+encodeURIComponent(query)+'&first=20');
      return (Array.isArray(result?.data)?result.data:[]).filter(item=>/^\d+$/.test(item.id||'') && typeof item.name==='string').map(item=>({id:item.id,name:item.name.slice(0,150)}));
    }
    async function liveStatus(userId){
      if(!/^\d+$/.test(userId||''))throw new Error('Не удалось определить канал Twitch.');
      const result=await request('/streams?user_id='+encodeURIComponent(userId));
      if(!Array.isArray(result?.data))throw new Error('Twitch вернул некорректный статус эфира.');
      return result.data.some(stream=>stream.user_id===userId && stream.type==='live');
    }
    async function update(userId,patch){
      if(!/^\d+$/.test(userId||''))throw new Error('Не удалось определить канал Twitch.');
      return request('/channels?broadcaster_id='+encodeURIComponent(userId),{method:'PATCH',body:JSON.stringify(patch)});
    }
    return {load,searchCategories,update,liveStatus};
  }
  function tagsFromInput(value){
    const tags=value.split(',').map(tag=>tag.trim()).filter(Boolean);
    if(tags.length>10 || tags.some(tag=>Array.from(tag).length>25 || !/^[\p{L}\p{N}]+$/u.test(tag)))throw new Error('До 10 тегов через запятую; каждый — до 25 букв или цифр без пробелов и спецсимволов.');
    return tags;
  }
  function makePatch(initial,values){
    const patch={},title=values.title.trim();
    if(title!==initial.title){if(!title || Array.from(title).length>140)throw new Error('Название эфира должно содержать от 1 до 140 символов.');patch.title=title;}
    if(values.game_id!==initial.game_id){if(values.game_id && !/^\d+$/.test(values.game_id))throw new Error('Выберите категорию из результатов поиска.');patch.game_id=values.game_id;}
    const language=values.broadcaster_language.trim().toLowerCase();
    if(language!==initial.broadcaster_language){if(!/^(?:[a-z]{2}|other)$/.test(language))throw new Error('Укажите двухбуквенный код языка или other.');patch.broadcaster_language=language;}
    if(values.tagsText!==initial.tags.join(', ')){const tags=tagsFromInput(values.tagsText);if(JSON.stringify(tags)!==JSON.stringify(initial.tags))patch.tags=tags;}
    if(values.is_branded_content!==initial.is_branded_content)patch.is_branded_content=values.is_branded_content;
    return patch;
  }
  return {create,validateCredentials,tagsFromInput,makePatch};
});
