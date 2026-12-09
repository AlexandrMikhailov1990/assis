const { app, BrowserWindow, session, desktopCapturer, ipcMain, dialog } = require('electron');
const path = require('path');
const { createRecordingStore } = require('./recording');
const recordings = createRecordingStore();
let server, mainWindow, scenePanel;
const pickers = new Map();

// Only the studio window can open a user-selected recording destination.
function requireStudio(event){if(!mainWindow || event.sender!==mainWindow.webContents || event.senderFrame!==mainWindow.webContents.mainFrame)throw Error('Недопустимый запрос записи.');}
ipcMain.handle('luma:record-start',async event=>{
  requireStudio(event);const result=await dialog.showSaveDialog(mainWindow,{title:'Сохранить запись',defaultPath:`luma-${new Date().toISOString().slice(0,10)}.webm`,filters:[{name:'WebM',extensions:['webm']}]});
  if(result.canceled || !result.filePath)return false;
  await recordings.start(event.sender.id,result.filePath);return true;
});
ipcMain.handle('luma:record-append',async(event,buffer)=>{requireStudio(event);if(!(buffer instanceof ArrayBuffer))throw Error('Неверный фрагмент записи.');await recordings.append(event.sender.id,buffer);});
ipcMain.handle('luma:record-finish',async event=>{requireStudio(event);return recordings.finish(event.sender.id);});
ipcMain.handle('luma:open-scene-panel',async(event,token)=>{
  requireStudio(event);
  if(typeof token!=='string' || !/^[a-f0-9]{32}$/.test(token))throw Error('Неверный идентификатор панели.');
  if(scenePanel && !scenePanel.isDestroyed()){scenePanel.focus();return true;}
  const panel=new BrowserWindow({parent:mainWindow,width:220,height:90,minWidth:120,minHeight:72,useContentSize:true,title:'Панель сцен · Luma Studio',backgroundColor:'#151514',webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
  scenePanel=panel;panel.on('closed',()=>{if(scenePanel===panel)scenePanel=null;});
  panel.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  const panelUrl=`http://127.0.0.1:${server.address().port}/scene-remote.html#${token}`;
  panel.webContents.on('will-navigate',(e,url)=>{if(url!==panelUrl)e.preventDefault();});
  try{await panel.loadURL(panelUrl);return true;}catch(error){if(!panel.isDestroyed())panel.close();throw error;}
});
// A picker can return only an index belonging to its own WebContents.
ipcMain.on('luma:choose-source', (event, index) => {
  const pending = pickers.get(event.sender.id);
  if (!pending || !Number.isInteger(index) || index < 0 || index >= pending.sources.length) return;
  pending.finish({ video: pending.sources[index], ...(pending.audioRequested ? {audio:'loopback'} : {}) });
});
ipcMain.on('luma:cancel-source', event => pickers.get(event.sender.id)?.finish({}));

async function chooseDisplaySource(request, callback) {
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 240, height: 135 } });
    if (!sources.length || !mainWindow || mainWindow.isDestroyed()) return callback({});
    const picker = new BrowserWindow({
      parent: mainWindow, modal: true, width: 800, height: 620, minWidth: 520, minHeight: 400,
      title: 'Выберите окно или экран', backgroundColor: '#171716',
      webPreferences: { preload: path.join(__dirname, 'picker-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    const id = picker.webContents.id;
    let completed = false;
    const finish = choice => {
      if (completed) return;
      completed = true;
      pickers.delete(id);
      callback(choice);
      if (!picker.isDestroyed()) picker.close();
    };
    pickers.set(id, { sources, finish, audioRequested: request.audioRequested });
    picker.on('closed', () => finish({}));
    picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const pickerUrl = `http://127.0.0.1:${server.address().port}/picker.html`;
    picker.webContents.on('will-navigate', (event, url) => { if (url !== pickerUrl) event.preventDefault(); });
    picker.webContents.once('did-finish-load', () => picker.webContents.send('luma:source-list', {sources:sources.map(source => ({ name: source.name, image: source.thumbnail.toDataURL(), type: source.id.startsWith('screen:') ? 'Экран' : 'Окно' })), audioRequested:!!request.audioRequested, windows:process.platform==='win32'}));
    picker.webContents.once('did-fail-load', () => finish({}));
    picker.loadURL(pickerUrl).catch(() => finish({}));
  } catch {
    callback({});
  }
}

app.whenReady().then(() => {
  if (process.platform === 'darwin') process.env.PATH = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || '/usr/bin:/bin'].join(':');
  process.env.HOST = '127.0.0.1';
  process.env.PORT = '4173';
  server = require('./server');
  server.on('error', () => { dialog.showErrorBox('Luma Studio', 'Не удалось открыть студию. Возможно, порт 4173 уже занят. Закройте другую копию Luma Studio и попробуйте снова.'); app.quit(); });
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(['media', 'display-capture'].includes(permission)));
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => chooseDisplaySource(request, callback), { useSystemPicker: true });
  mainWindow = new BrowserWindow({ width: 1510, height: 980, minWidth: 1000, minHeight: 700, backgroundColor: '#101010', title: 'Luma Studio', webPreferences: { preload: path.join(__dirname,'main-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  mainWindow.webContents.on('did-start-navigation',(_event,_url,_inPlace,isMainFrame)=>{if(isMainFrame && scenePanel && !scenePanel.isDestroyed())scenePanel.close();});
  const recordingOwner=mainWindow.webContents.id;mainWindow.webContents.on('destroyed',()=>{recordings.abort(recordingOwner).catch(()=>{});});
  const loadStudio = () => {
    const base = `http://127.0.0.1:${server.address().port}/`;
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (event, url) => { if (!url.startsWith(base)) event.preventDefault(); });
    mainWindow.loadURL(base);
  };
  if (server.listening) loadStudio(); else server.once('listening', loadStudio);
});
app.on('window-all-closed', () => { if (server) server.close(); app.quit(); });
