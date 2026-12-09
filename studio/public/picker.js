const container = document.querySelector('#sources');
document.querySelector('#cancel').onclick = () => window.sourcePicker.cancel();
window.sourcePicker.onSources(({sources,audioRequested,windows}) => {
  if(audioRequested){document.querySelector('#pickerHint').textContent=windows?'Выберите экран. Будет захвачен общий звук компьютера, включая другие приложения и уведомления. Звук не ограничивается выбранным окном.':'Выберите источник. Доступность системного звука зависит от вашей системы.';}
  container.replaceChildren();
  sources.forEach((source, index) => {
    const button = document.createElement('button'); button.className = 'picker-source';
    const img = document.createElement('img'); img.src = source.image; img.alt = '';
    const name = document.createElement('strong'); name.textContent = source.name;
    const type = document.createElement('small'); type.textContent = source.type;
    button.append(img, name, type); button.onclick = () => window.sourcePicker.select(index); container.append(button);
  });
});
