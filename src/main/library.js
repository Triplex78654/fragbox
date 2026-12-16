// Bibliothèque : tous les clips du dossier, avec leurs infos et miniatures.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const ff = require('./ffmpeg');
const settings = require('./settings');

const thumbsDir = () => {
  const d = path.join(app.getPath('userData'), 'thumbs');
  fs.mkdirSync(d, { recursive: true });
  return d;
};

function walk(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && e.name !== 'Frag movies') walk(p, out);
    else if (e.isFile() && /\.mp4$/i.test(e.name)) out.push(p);
  }
  return out;
}

function readMeta(file) {
  try { return JSON.parse(fs.readFileSync(file.replace(/\.mp4$/i, '.json'), 'utf8')); } catch { return {}; }
}

function writeMeta(file, patch) {
  const meta = { ...readMeta(file), ...patch };
  fs.writeFileSync(file.replace(/\.mp4$/i, '.json'), JSON.stringify(meta, null, 2));
  return meta;
}

function thumbPath(file) {
  const st = fs.statSync(file);
  const key = Buffer.from(`${file}|${st.size}`).toString('base64url').slice(-60);
  return path.join(thumbsDir(), `${key}.jpg`);
}

async function list() {
  const s = settings.load();
  const files = walk(s.clipsDir);
  const items = files.map((file) => {
    const st = fs.statSync(file);
    const meta = readMeta(file);
    return {
      file,
      title: meta.title || path.basename(file, '.mp4'),
      game: meta.game || path.basename(path.dirname(file)),
      createdAt: meta.createdAt || st.mtime.toISOString(),
      size: st.size,
      ...meta,
      thumb: thumbPath(file)
    };
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return items;
}

// Fabrique les miniatures manquantes et la durée, un clip à la fois.
async function enrich(items, onEach) {
  for (const it of items) {
    try {
      // Miniature prise au moment du premier kill quand on le connaît, sinon à 1 s.
      const at = Array.isArray(it.killOffsets) && it.killOffsets.length ? Math.max(0.2, it.killOffsets[0] + 0.15) : 1;
      if (!fs.existsSync(it.thumb)) await ff.thumbnail(it.file, it.thumb, at);
      if (!it.duration) {
        const d = await ff.probeDuration(it.file);
        writeMeta(it.file, { duration: d });
        it.duration = d;
      }
      onEach && onEach(it);
    } catch { /* clip illisible, on passe */ }
  }
}

function remove(file) {
  for (const f of [file, file.replace(/\.mp4$/i, '.json'), thumbPath(file)]) {
    try { fs.unlinkSync(f); } catch { /* déjà parti */ }
  }
}

function frageMoviesDir() {
  const d = path.join(settings.load().clipsDir, 'Frag movies');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function listMovies() {
  const d = frageMoviesDir();
  return fs.readdirSync(d).filter((f) => f.endsWith('.mp4')).map((f) => {
    const file = path.join(d, f);
    return { file, title: path.basename(f, '.mp4'), createdAt: fs.statSync(file).mtime.toISOString(), thumb: thumbPath(file), ...readMeta(file) };
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

module.exports = { list, enrich, readMeta, writeMeta, remove, listMovies, frageMoviesDir, thumbPath };
