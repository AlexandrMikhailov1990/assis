const { app, BrowserWindow, session, desktopCapturer } = require('electron');
const path = require('path');
let server;
app.whenReady().then(() => {
  server = require('./server');
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(['media', 'display-capture'].includes(permission)));
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      callback(sources.length ? { video: sources[0] } : {});
    } catch { callback({}); }
  }, { useSystemPicker: true });
  const window = new BrowserWindow({ width: 1510, height: 980, minWidth: 1000, minHeight: 700, backgroundColor: '#101010', title: 'Luma Studio', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  if (server.listening) window.loadURL('http://127.0.0.1:4173');
  else server.once('listening', () => window.loadURL('http://127.0.0.1:4173'));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (!url.startsWith('http://127.0.0.1:4173/')) event.preventDefault(); });
});
app.on('window-all-closed', () => { if (server) server.close(); app.quit(); });
