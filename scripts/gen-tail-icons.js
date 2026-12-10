// Генерация PNG-иконок «Хвост Рядом» без внешних зависимостей.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePNG(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ]);
}

function ellipseInside(px, py, cx, cy, rx, ry, rot) {
  const dx = px - cx, dy = py - cy;
  const c = Math.cos(rot), s = Math.sin(rot);
  const x = dx * c + dy * s, y = -dx * s + dy * c;
  return (x * x) / (rx * rx) + (y * y) / (ry * ry) <= 1;
}
function roundRectInside(px, py, x, y, w, h, r) {
  const inX = px >= x && px <= x + w, inY = py >= y && py <= y + h;
  if (!inX || !inY) return false;
  const cxs = [x + r, x + w - r], cys = [y + r, y + h - r];
  if (px > cxs[0] && px < cxs[1]) return true;
  if (py > cys[0] && py < cys[1]) return true;
  const cx = px < cxs[0] ? cxs[0] : cxs[1];
  const cy = py < cys[0] ? cys[0] : cys[1];
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
}
const PADS = [
  [176, 214, 38, 50, -0.22], [238, 181, 36, 50, -0.07], [300, 187, 36, 48, 0.07], [350, 227, 33, 43, 0.22]
];
function pawInside(px, py) {
  for (const [cx, cy, rx, ry, rot] of PADS) if (ellipseInside(px, py, cx, cy, rx, ry, rot)) return true;
  // главная подушка — большая эллипсовидная форма
  return ellipseInside(px, py, 262, 328, 92, 74, 0);
}

function render(size) {
  const SS = 3;
  const out = Buffer.alloc(size * size * 4);
  const k = size / 512;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bg = 0, paw = 0, arch = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const px = (x + (sx + .5) / SS) / k, py = (y + (sy + .5) / SS) / k;
        if (roundRectInside(px, py, 0, 0, 512, 512, 112)) bg++;
        if (pawInside(px, py)) paw++;
        // сердце на подушечке
        const hx = (px - 262) / 31, hy = -(py - 286) / 31;
        if (Math.pow(hx * hx + hy * hy - 1, 3) - hx * hx * hy * hy * hy <= 0) arch++;
      }
      const n = SS * SS;
      const t = (y / size) * .55 + (x / size) * .45;
      let r = Math.round(42 + (20 - 42) * t), g = Math.round(122 + (73 - 122) * t), b = Math.round(86 + (54 - 86) * t);
      const wPaw = paw / n, wArch = arch / n, bgA = bg / n;
      if (wPaw) { r = Math.round(r * (1 - wPaw) + 244 * wPaw); g = Math.round(g * (1 - wPaw) + 193 * wPaw); b = Math.round(b * (1 - wPaw) + 92 * wPaw); }
      if (wArch) { r = Math.round(r * (1 - wArch) + 20 * wArch); g = Math.round(g * (1 - wArch) + 73 * wArch); b = Math.round(b * (1 - wArch) + 54 * wArch); }
      const i = (y * size + x) * 4;
      out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = Math.round(255 * bgA);
    }
  }
  return encodePNG(size, size, out);
}

const dir = path.join(__dirname, '..', 'tail', 'assets');
fs.mkdirSync(dir, { recursive: true });
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180], ['maskable-512.png', 512]]) {
  fs.writeFileSync(path.join(dir, name), render(size));
  console.log('ok', name);
}
