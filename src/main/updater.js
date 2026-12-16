// Mises à jour : l'app regarde les versions publiées sur GitHub et propose de s'installer elle-même.
// La version installée (installateur) se met à jour toute seule ; la version zip ouvre la page de téléchargement.
const { app, shell } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const REPO = 'Triplex78654/fragbox';
const events = new EventEmitter();
let state = { status: 'idle', current: app.getVersion(), latest: null, progress: 0, installable: false, error: '' };
let updater = null;

const set = (patch) => { state = { ...state, ...patch }; events.emit('state', state); };

// Installée par l'installateur si le désinstalleur est présent à côté de l'exe.
function isInstalled() {
  try {
    const dir = path.dirname(process.execPath);
    return fs.readdirSync(dir).some((f) => /^Uninstall .*\.exe$/i.test(f));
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
    updater.on('update-available', (i) => set({ status: 'available', latest: i.version, installable: true }));
    updater.on('update-not-available', () => set({ status: 'uptodate' }));
    updater.on('download-progress', (p) => set({ status: 'downloading', progress: p.percent / 100 }));
    updater.on('update-downloaded', () => set({ status: 'ready', progress: 1 }));
    updater.on('error', (e) => set({ status: 'error', error: e.message.split('\n')[0] }));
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
    if (newer(rel.tag_name, app.getVersion())) set({ status: 'available', latest: rel.tag_name.replace(/^v/, ''), installable: false, url: rel.html_url });
    else set({ status: 'uptodate' });
  } catch (e) {
    set({ status: 'error', error: e.message });
  }
  return state;
}

async function download() {
  if (!updater) { shell.openExternal(state.url || `https://github.com/${REPO}/releases/latest`); return state; }
  set({ status: 'downloading', progress: 0 });
  await updater.downloadUpdate();
  return state;
}

function install() {
  if (updater && state.status === 'ready') {
    app.isQuitting = true;
    setImmediate(() => updater.quitAndInstall(false, true));
  }
}

module.exports = { init, check, download, install, events, getState: () => state };
