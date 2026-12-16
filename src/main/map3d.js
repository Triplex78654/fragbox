// Vraie carte en 3D : Fragbox extrait la carte de tes fichiers CS2 avec l'outil libre Source 2 Viewer
// (ValveResourceFormat, licence MIT), une seule fois par carte, en un fichier .glb lu par la vue 3D.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { app } = require('electron');

const TOOL_URL = 'https://github.com/ValveResourceFormat/ValveResourceFormat/releases/latest/download/cli-windows-x64.zip';
const toolDir = () => path.join(app.getPath('userData'), 'tools', 'source2viewer');
const toolExe = () => path.join(toolDir(), 'Source2Viewer-CLI.exe');
const mapsDir = () => { const d = path.join(app.getPath('userData'), 'maps3d'); fs.mkdirSync(d, { recursive: true }); return d; };

const codeOf = (map) => {
  const k = String(map || '').toLowerCase().replace(/\s+/g, '').replace(/^dustii$/, 'dust2');
  return k.includes('_') ? k : `de_${k}`;
};
const glbPath = (map) => path.join(mapsDir(), codeOf(map), `${codeOf(map)}.glb`);

function status(map) {
  const file = glbPath(map);
  return fs.existsSync(file) ? { ready: true, file, size: fs.statSync(file).size } : { ready: false, toolReady: fs.existsSync(toolExe()) };
}

async function ensureTool(onProgress) {
  if (fs.existsSync(toolExe())) return toolExe();
  fs.mkdirSync(toolDir(), { recursive: true });
  const zip = path.join(toolDir(), 'cli.zip');
  onProgress({ step: 'tool', p: 0, text: 'Téléchargement de Source 2 Viewer…' });
  const res = await fetch(TOOL_URL);
  if (!res.ok) throw new Error(`Téléchargement de Source 2 Viewer impossible (${res.status}).`);
  const total = Number(res.headers.get('content-length')) || 0;
  let got = 0;
  const src = Readable.fromWeb(res.body);
  src.on('data', (c) => { got += c.length; if (total) onProgress({ step: 'tool', p: got / total, text: 'Téléchargement de Source 2 Viewer…' }); });
  await pipeline(src, fs.createWriteStream(zip));
  onProgress({ step: 'tool', p: 1, text: 'Installation de Source 2 Viewer…' });
  // tar de Windows 10 et 11 sait ouvrir les .zip.
  await new Promise((resolve, reject) => execFile('tar', ['-xf', zip, '-C', toolDir()], { windowsHide: true }, (e) => (e ? reject(new Error(`Décompression impossible : ${e.message}`)) : resolve())));
  fs.rmSync(zip, { force: true });
  if (!fs.existsSync(toolExe())) {
    // Certaines versions rangent l'exécutable dans un sous-dossier.
    const found = fs.readdirSync(toolDir(), { recursive: true }).find((f) => /Source2Viewer-CLI\.exe$/i.test(String(f)));
    if (!found) throw new Error('Source 2 Viewer est introuvable après l\'installation.');
    return path.join(toolDir(), String(found));
  }
  return toolExe();
}

let building = null;
async function build(map, root, { textures = true } = {}, onProgress = () => {}) {
  if (building) return building;
  building = (async () => {
    const code = codeOf(map);
    const vpk = path.join(root, 'game', 'csgo', 'maps', `${code}.vpk`);
    if (!fs.existsSync(vpk)) throw new Error(`La carte ${code} n'est pas installée dans CS2.`);
    const exe = await ensureTool(onProgress);
    const outDir = path.join(mapsDir(), code);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    const args = ['-i', vpk, '-f', `maps/${code}.vmap_c`, '-o', path.join(outDir, `${code}.glb`),
      '--gltf_export_format', 'glb', '--game', path.join(root, 'game', 'csgo')];
    if (textures) args.push('--gltf_export_materials', '--gltf_textures_adapt');
    onProgress({ step: 'map', p: 0, text: 'Extraction de la carte depuis tes fichiers CS2 (quelques minutes)…' });
    await new Promise((resolve, reject) => {
      const p = spawn(exe, args, { windowsHide: true, cwd: outDir });
      let log = '';
      const onData = (d) => {
        log = (log + d).slice(-4000);
        const line = String(d).trim().split(/\r?\n/).pop();
        if (line) onProgress({ step: 'map', p: null, text: line.replace(/^---\s*/, '').slice(0, 120) });
      };
      p.stdout.on('data', onData);
      p.stderr.on('data', onData);
      p.on('error', (e) => reject(new Error(`Source 2 Viewer n'a pas pu démarrer : ${e.message}`)));
      p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`L'extraction a échoué (code ${c}). ${log.trim().split(/\r?\n/).slice(-2).join(' ')}`))));
    });
    // Le fichier peut porter un autre nom selon la version de l'outil : on prend le plus gros .glb.
    let file = path.join(outDir, `${code}.glb`);
    if (!fs.existsSync(file)) {
      const glbs = fs.readdirSync(outDir, { recursive: true }).map(String).filter((f) => f.endsWith('.glb') && !f.includes('_physics'));
      if (!glbs.length) throw new Error('L\'outil n\'a produit aucun fichier 3D.');
      glbs.sort((a, b) => fs.statSync(path.join(outDir, b)).size - fs.statSync(path.join(outDir, a)).size);
      fs.renameSync(path.join(outDir, glbs[0]), file);
    }
    onProgress({ step: 'done', p: 1, text: 'Carte 3D prête.' });
    return status(map);
  })();
  try { return await building; } finally { building = null; }
}

module.exports = { status, build, glbPath, codeOf, mapsDir };
