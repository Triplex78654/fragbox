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
        if (dir.startsWith('panorama/images/map_icons/screenshots/')) out.set(`${dir}/${name}.${ext}`, { arc, off, len });
      }
    }
  }
  return out;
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

module.exports = { mapImage };
