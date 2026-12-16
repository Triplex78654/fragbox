// Image de chaque carte CS2, tirée des fichiers du jeu (panorama/images/map_icons/screenshots).
// Les images y sont rangées dans pak01 sous forme de .vtex_c qui contiennent un PNG : on le recopie tel quel.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

let index = null; // chemin → { arc, off, len }
const cacheDir = () => { const d = path.join(app.getPath('userData'), 'maps'); fs.mkdirSync(d, { recursive: true }); return d; };

function readIndex(root) {
  const file = path.join(root, 'game', 'csgo', 'pak01_dir.vpk');
  const buf = fs.readFileSync(file);
  const ver = buf.readUInt32LE(4);
  let p = ver === 2 ? 28 : 12;
  const str = () => { const e = buf.indexOf(0, p); const s = buf.toString('utf8', p, e); p = e + 1; return s; };
  const out = new Map();
  for (;;) {
    const ext = str(); if (!ext) break;
    for (;;) {
      const dir = str(); if (!dir) break;
      for (;;) {
        const name = str(); if (!name) break;
        const pre = buf.readUInt16LE(p + 4), arc = buf.readUInt16LE(p + 6), off = buf.readUInt32LE(p + 8), len = buf.readUInt32LE(p + 12);
        p += 18 + pre;
        if (dir.startsWith('panorama/images/map_icons/screenshots/') || dir === 'panorama/images/overheadmaps' || dir === 'resource/overviews' || dir === 'panorama/images/hud/deathnotice' || dir === 'panorama/images/icons/equipment') out.set(`${dir}/${name}.${ext}`, { arc, off, len });
      }
    }
  }
  return out;
}

function readEntry(root, key) {
  if (!index) index = readIndex(root);
  const e = index.get(key);
  if (!e) return null;
  const file = e.arc === 0x7fff ? path.join(root, 'game', 'csgo', 'pak01_dir.vpk') : path.join(root, 'game', 'csgo', `pak01_${String(e.arc).padStart(3, '0')}.vpk`);
  const fd = fs.openSync(file, 'r');
  const data = Buffer.alloc(e.len);
  fs.readSync(fd, data, 0, e.len, e.off);
  fs.closeSync(fd);
  return data;
}

// Décompression LZ4 (format « block »).
function lz4(src, size) {
  const out = Buffer.alloc(size);
  let i = 0, o = 0;
  while (i < src.length && o < size) {
    const tok = src[i++];
    let l = tok >> 4;
    if (l === 15) { let b; do { b = src[i++]; l += b; } while (b === 255); }
    src.copy(out, o, i, i + l); i += l; o += l;
    if (i >= src.length || o >= size) break;
    const off = src[i] | (src[i + 1] << 8); i += 2;
    let m = tok & 15;
    if (m === 15) { let b; do { b = src[i++]; m += b; } while (b === 255); }
    m += 4;
    for (let k = 0; k < m; k++, o++) out[o] = out[o - off];
  }
  return out;
}

const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function pngFromBGRA(px, w, h) {
  const zlib = require('zlib');
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const ro = y * (w * 4 + 1);
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4, d = ro + 1 + x * 4;
      raw[d] = px[s + 2]; raw[d + 1] = px[s + 1]; raw[d + 2] = px[s]; raw[d + 3] = px[s + 3];
    }
  }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

// Texture Source 2 (.vtex_c) en BGRA8888, compressée ou non → PNG.
function vtexToPng(d) {
  const blockOff = 8 + d.readUInt32LE(8), count = d.readUInt32LE(12);
  let data = null;
  for (let i = 0; i < count; i++) {
    const p = blockOff + i * 12;
    if (d.toString('ascii', p, p + 4) === 'DATA') data = p + 4 + d.readUInt32LE(p + 4);
  }
  if (data === null) return null;
  const w = d.readUInt16LE(data + 20), h = d.readUInt16LE(data + 22), fmt = d[data + 26];
  if (fmt !== 28) return null; // seulement BGRA8888
  const extraOff = data + 32 + d.readUInt32LE(data + 32), extraCount = d.readUInt32LE(data + 36);
  let compressedSize = 0;
  for (let j = 0; j < extraCount; j++) {
    const p = extraOff + j * 12;
    if (d.readUInt32LE(p) === 4) { const b = p + 4 + d.readUInt32LE(p + 4); if (d.readUInt32LE(b) === 1) compressedSize = d.readUInt32LE(b + 12); }
  }
  const start = d.readUInt32LE(0); // les pixels suivent l'en-tête
  const size = w * h * 4;
  const px = compressedSize ? lz4(d.subarray(start, start + compressedSize), size) : d.subarray(start, start + size);
  return pngFromBGRA(px, w, h);
}

// Radar vu du dessus + calage des coordonnées, pour revoir une partie en 2D.
function radar(map, root) {
  const dir = cacheDir();
  for (const code of codes(map)) {
    const img = path.join(dir, `${code}_radar.png`), meta = path.join(dir, `${code}_radar.json`);
    if (fs.existsSync(img) && fs.existsSync(meta)) return { image: img, ...JSON.parse(fs.readFileSync(meta, 'utf8')) };
  }
  if (!root) return null;
  try {
    for (const code of codes(map)) {
      const txt = readEntry(root, `resource/overviews/${code}.txt`);
      const tex = readEntry(root, `panorama/images/overheadmaps/${code}_radar_psd.vtex_c`) || readEntry(root, `panorama/images/overheadmaps/${code}_radar_tga.vtex_c`);
      if (!txt || !tex) continue;
      const num = (k) => { const m = txt.toString('utf8').match(new RegExp(`"${k}"\\s+"(-?[\\d.]+)"`)); return m ? Number(m[1]) : null; };
      const info = { posX: num('pos_x'), posY: num('pos_y'), scale: num('scale') };
      const png = vtexToPng(tex);
      if (!png || info.scale === null) continue;
      const img = path.join(dir, `${code}_radar.png`);
      fs.writeFileSync(img, png);
      fs.writeFileSync(path.join(dir, `${code}_radar.json`), JSON.stringify(info));
      return { image: img, ...info };
    }
  } catch { /* pas de radar */ }
  return null;
}

// Icônes du fil des kills (tête, à travers un mur, à travers la fumée, en l'air, aveuglé, no-scope)
// et des armes, tirées des fichiers du jeu : des SVG rangés tels quels dans les .vsvg_c.
let iconCache = null;
function icons(root) {
  if (iconCache) return iconCache;
  const dir = path.join(cacheDir(), 'icons');
  const done = path.join(dir, 'index.json');
  if (fs.existsSync(done)) { iconCache = JSON.parse(fs.readFileSync(done, 'utf8')); return iconCache; }
  if (!root) return null;
  try {
    if (!index) index = readIndex(root);
    fs.mkdirSync(dir, { recursive: true });
    const out = { notice: {}, weapons: {}, dir };
    for (const key of index.keys()) {
      const m = key.match(/^panorama\/images\/(hud\/deathnotice|icons\/equipment)\/([\w-]+)\.vsvg_c$/);
      if (!m) continue;
      const data = readEntry(root, key);
      const i = data.indexOf('<svg'), j = data.lastIndexOf('</svg>');
      if (i < 0 || j < 0) continue;
      const file = path.join(dir, `${m[1].startsWith('hud') ? 'n_' : 'w_'}${m[2]}.svg`);
      fs.writeFileSync(file, data.subarray(i, j + 6));
      (m[1].startsWith('hud') ? out.notice : out.weapons)[m[2]] = file;
    }
    fs.writeFileSync(done, JSON.stringify(out));
    iconCache = out;
    return out;
  } catch { return null; }
}

const codes = (map) => {
  const k = String(map || '').toLowerCase().replace(/\s+/g, '').replace(/^dustii$/, 'dust2');
  return k.includes('_') ? [k] : [`de_${k}`, `cs_${k}`, `ar_${k}`];
};

// Renvoie le chemin d'une image locale pour la carte, ou null.
function mapImage(map, root) {
  const dir = cacheDir();
  for (const code of codes(map)) {
    const cached = path.join(dir, `${code}.png`);
    if (fs.existsSync(cached)) return cached;
  }
  if (!root) return null;
  try {
    if (!index) index = readIndex(root);
    for (const code of codes(map)) {
      for (const size of ['360p', '720p']) {
        const e = index.get(`panorama/images/map_icons/screenshots/${size}/${code}_png.vtex_c`);
        if (!e) continue;
        const fd = fs.openSync(path.join(root, 'game', 'csgo', `pak01_${String(e.arc).padStart(3, '0')}.vpk`), 'r');
        const data = Buffer.alloc(e.len);
        fs.readSync(fd, data, 0, e.len, e.off);
        fs.closeSync(fd);
        const start = data.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        const end = data.lastIndexOf(Buffer.from('IEND'));
        if (start < 0 || end < 0) continue;
        const out = path.join(dir, `${code}.png`);
        fs.writeFileSync(out, data.subarray(start, end + 8));
        return out;
      }
    }
  } catch { /* pas d'image : la tuile garde le nom de la carte */ }
  return null;
}

module.exports = { mapImage, radar, vtexToPng, icons };
