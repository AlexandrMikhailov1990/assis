const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');
const { settings: videoSettings, encoderArgs } = require('./public/video-settings');

const root = path.join(__dirname, 'public');
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  if (req.url === '/api/status') {
    const check = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ffmpeg: check.status === 0 }));
  }
  let name;
  try { name = req.url === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, ''); }
  catch { res.writeHead(400); return res.end('Bad request'); }
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (error, data) => {
    if (error) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' }); res.end(data);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 * 1024 });
wss.on('connection', (socket, req) => {
  // Only pages served by this studio can start an encoder.
  try { if (new URL(req.headers.origin).host !== req.headers.host) return socket.close(1008, 'Invalid origin'); }
  catch { return socket.close(1008, 'Origin required'); }
  let encoders = []; let started = false, stopping = false;
  const send = (obj) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(obj)); };
  const stop = () => { stopping = true; for (const p of encoders) { if (!p.stdin.destroyed) p.stdin.end(); } encoders = []; };
  socket.on('message', (data, binary) => {
    if (!binary) {
      if (started) return;
      let config;
      try { config = JSON.parse(data.toString()); } catch { return socket.close(1003, 'Invalid configuration'); }
      if (!Array.isArray(config.destinations) || !config.destinations.length || config.destinations.length > 3) return socket.close(1008, 'Invalid destinations');
      let video;
      try { video = config.video === undefined ? videoSettings('720',30) : videoSettings(config.video?.resolution,config.video?.fps); }
      catch { return socket.close(1008, 'Invalid video settings'); }
      const urls = [];
      for (const d of config.destinations) {
        try {
          const url = new URL(d.url);
          if (!['rtmp:', 'rtmps:'].includes(url.protocol) || url.username || url.password || !d.key || /[\s?#]/.test(d.key)) throw Error();
          urls.push(url.toString().replace(/\/$/, '') + '/' + encodeURIComponent(d.key));
        } catch { return socket.close(1008, 'Invalid RTMP destination'); }
      }
      started = true;
      for (const url of urls) {
        const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', ...encoderArgs(video), '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-f', 'flv', url], { stdio: ['pipe', 'ignore', 'pipe'] });
        encoders.push(p);
        p.stderr.on('data', () => {}); // Encoder errors can include stream keys; never log them.
        p.stdin.on('error', () => {});
        p.on('error', () => { send({ type: 'error', message: 'Не удалось запустить FFmpeg. Установите FFmpeg и перезапустите студию.' }); stop(); });
        p.on('exit', () => { if (!stopping && socket.readyState === WebSocket.OPEN) { send({ type: 'error', message: 'Кодировщик остановился. Проверьте адрес, ключ трансляции и доступность платформы.' }); stop(); } });
      }
      send({ type: 'ready' });
    } else if (started) {
      for (const p of encoders) {
        if (p.stdin.destroyed) continue;
        if (p.stdin.writableLength > 10 * 1024 * 1024) { send({ type: 'error', message: 'Кодировщик не успевает обрабатывать видео. Остановите эфир и проверьте нагрузку.' }); stop(); break; }
        p.stdin.write(data);
      }
    }
  });
  socket.on('close', stop);
  socket.on('error', stop);
});
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4173);
server.listen(port, host, () => console.log(`Studio: http://${host}:${port}`));
module.exports = server;
