// Mises à jour : l'app regarde la dernière version publiée sur GitHub.
// Un clic télécharge la mise à jour, un second redémarre Fragbox sur la nouvelle version.
// Version installée : electron-updater. Version zip : on télécharge l'installateur et on l'exécute en silence,
// ce qui installe Fragbox proprement (avec mises à jour automatiques ensuite) puis la relance.
const { app } = require('electron');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = 'Triplex78654/fragbox';
const events = new EventEmitter();
// Messages d'erreur lisibles au lieu du détail technique.
function friendly(e) {
  const msg = String(e?.message || e || '');
  if (/latest\.yml|404/.test(msg)) return { status: 'uptodate', error: 'Une nouvelle version est en cours de publication : réessaie dans quelques minutes.' };
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|network|net::/i.test(msg)) return { status: 'error', error: 'Pas de connexion à GitHub pour le moment.' };
  return { status: 'error', error: msg.split('\n')[0].slice(0, 160) };
}

let state = { status: 'idle', current: app.getVersion(), latest: null, progress: 0, error: '' };
let updater = null;
let setupUrl = null;
let setupFile = null;

const set = (patch) => { state = { ...state, ...patch }; events.emit('state', state); };

// Installée par l'installateur si le désinstalleur est à côté de l'exe.
function isInstalled() {
  try {
    return fs.readdirSync(path.dirname(process.execPath)).some((f) => /^Uninstall .*\.exe$/i.test(f));
  } catch { return false; }
}

const newer = (a, b) => {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
  return false;
};

function init() {
  if (!app.isPackaged) return;
  if (isInstalled()) {
    const { autoUpdater } = require('electron-updater');
    updater = autoUpdater;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = true;
    updater.on('update-available', (i) => set({ status: 'available', latest: i.version }));
    updater.on('update-not-available', () => set({ status: 'uptodate' }));
    updater.on('download-progress', (p) => set({ status: 'downloading', progress: p.percent / 100 }));
    updater.on('update-downloaded', () => set({ status: 'ready', progress: 1 }));
    updater.on('error', (e) => { set(friendly(e)); if (/latest\.yml|404/.test(String(e?.message))) setTimeout(check, 5 * 60 * 1000); });
  }
  check();
  setInterval(check, 3 * 60 * 60 * 1000);
}

async function check() {
  if (['downloading', 'ready'].includes(state.status)) return state;
  set({ status: 'checking', error: '' });
  try {
    if (updater) { await updater.checkForUpdates(); return state; }
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`GitHub a répondu ${res.status}`);
    const rel = await res.json();
    const asset = (rel.assets || []).find((a) => /Setup.*\.exe$/i.test(a.name));
    if (asset && newer(rel.tag_name, app.getVersion())) {
      setupUrl = asset.browser_download_url;
      set({ status: 'available', latest: rel.tag_name.replace(/^v/, '') });
    } else {
      set({ status: 'uptodate' });
    }
  } catch (e) {
    set(friendly(e));
  }
  return state;
}

async function download() {
  if (state.status !== 'available') return state;
  set({ status: 'downloading', progress: 0 });
  try {
    if (updater) { await updater.downloadUpdate(); set({ status: 'ready', progress: 1 }); return state; }
    const res = await fetch(setupUrl);
    if (!res.ok) throw new Error(`Téléchargement impossible (${res.status}).`);
    const total = Number(res.headers.get('content-length')) || 0;
    let got = 0;
    setupFile = path.join(os.tmpdir(), `Fragbox-Setup-${state.latest}.exe`);
    const src = Readable.fromWeb(res.body);
    src.on('data', (c) => { got += c.length; if (total) set({ progress: got / total }); });
    await pipeline(src, fs.createWriteStream(setupFile));
    set({ status: 'ready', progress: 1 });
  } catch (e) {
    set({ status: 'available', error: e.message });
    throw e;
  }
  return state;
}

function install() {
  if (state.status !== 'ready') return;
  if (updater) { setImmediate(() => updater.quitAndInstall(true, true)); return; }
  // Installation silencieuse, puis l'installateur relance Fragbox tout seul.
  const child = spawn(setupFile, ['/S', '--force-run'], { detached: true, stdio: 'ignore' });
  child.unref();
  setTimeout(() => app.quit(), 300);
}

module.exports = { init, check, download, install, events, getState: () => state };
