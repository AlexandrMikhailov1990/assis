(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.LumaNavigation=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
  const views={
    studio:{label:'Студия',title:'Студия эфира',description:'Всё готово для чего-то классного. Выходите в эфир!',panels:['previewSection','scenesSection','sourcesSection','audioSection','framesSection','videoSettingsSection','platformsSection','chatSection','twitchSettingsSection','backgroundsSection','themesSection','backupSection','studioTip']},
    scenes:{label:'Сцены',title:'Сцены',description:'Создавайте сцены, редактируйте объекты и управляйте слоями.',panels:['previewSection','scenesSection']},
    sources:{label:'Источники и звук',title:'Источники и звук',description:'Подключайте экран, камеру и аудио; управляйте звуком каждого источника.',panels:['previewSection','sourcesSection','audioSection']},
    design:{label:'Оформление',title:'Оформление сцены',description:'Выбирайте фон, рамки и тему для вашего эфира.',panels:['previewSection','framesSection','backgroundsSection','themesSection']},
    platforms:{label:'Площадки',title:'Площадки',description:'Подключайте площадки для передачи и управляйте настройками Twitch.',panels:['platformsSection','twitchSettingsSection']},
    chat:{label:'Чат и игры',title:'Чат и игры',description:'Подключайте Twitch-чат и запускайте игры для зрителей.',panels:['previewSection','chatSection']},
    settings:{label:'Настройки',title:'Настройки',description:'Настройте качество видео и параметры канала Twitch.',panels:['videoSettingsSection','twitchSettingsSection','backupSection']}
  };
  function select(name){return Object.hasOwn(views,name)?views[name]:null;}
  return {views,select};
});
