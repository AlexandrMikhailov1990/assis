const { app, BrowserWindow, session, desktopCapturer } = require('electron');
let server;
app.whenReady().then(() => {
  // Apps opened from Finder do not inherit the shell's Homebrew PATH.
  if (process.platform === 'darwin') {
    process.env.PATH = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || '/usr/bin:/bin'].join(':');
  }
  // Keep a stable local origin so saved scenes survive application restarts.
  process.env.HOST = '127.0.0.1';
  process.env.PORT = '4173';
  server = require('./server');
  server.on('error', () => { require('electron').dialog.showErrorBox('Luma Studio', 'Не удалось открыть студию. Возможно, порт 4173 уже занят. Закройте другую копию Luma Studio и попробуйте снова.'); app.quit(); });
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(['media', 'display-capture'].includes(permission)));
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      callback(sources.length ? { video: sources[0] } : {});
    } catch { callback({}); }
  }, { useSystemPicker: true });
  const window = new BrowserWindow({ width: 1510, height: 980, minWidth: 1000, minHeight: 700, backgroundColor: '#101010', title: 'Luma Studio', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const loadStudio = () => {
    const base = `http://127.0.0.1:${server.address().port}/`;
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event, url) => { if (!url.startsWith(base)) event.preventDefault(); });
    window.loadURL(base);
  };
  if (server.listening) loadStudio(); else server.once('listening', loadStudio);
});
app.on('window-all-closed', () => { if (server) server.close(); app.quit(); });
