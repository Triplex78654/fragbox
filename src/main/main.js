// Processus principal de Fragbox : fenêtre, icône de la barre des tâches, touche de clip et échanges avec l'interface.
const { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, dialog, shell, clipboard, Notification, protocol, nativeImage, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const settings = require('./settings');
const recorder = require('./recorder');
const library = require('./library');
const editor = require('./editor');
const share = require('./share');
const cs2 = require('./cs2');
const ff = require('./ffmpeg');
const voiceModel = require('./voiceModel');
const updater = require('./updater');

protocol.registerSchemesAsPrivileged([
  { scheme: 'fbx', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
]);

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let tray = null;
let quitting = false;
const ICON = path.join(__dirname, '..', '..', 'assets', 'icon.png');

const send = (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); };

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#14161B',
    title: 'Fragbox',
    icon: ICON,
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#101216', symbolColor: '#A9ADB8', height: 36 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (!process.argv.includes('--hidden')) win.show(); });
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip('Fragbox');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Ouvrir Fragbox', click: () => { win.show(); win.focus(); } },
    { label: 'Clipper maintenant', click: () => clipNow('touche') },
    { type: 'separator' },
    { label: 'Quitter', click: () => { quitting = true; app.quit(); } }
  ]));
  tray.on('click', () => { win.show(); win.focus(); });
}

function registerHotkey() {
  globalShortcut.unregisterAll();
  const key = settings.load().hotkey || 'F8';
  try {
    const ok = globalShortcut.register(key, () => clipNow('touche'));
    if (!ok) send('rec:error', `La touche ${key} est déjà prise par un autre logiciel. Choisis-en une autre dans les réglages.`);
  } catch {
    send('rec:error', `La touche « ${key} » n'est pas valide.`);
  }
}

let clipping = false;
async function clipNow(source, meta = {}) {
  if (clipping) return null;
  clipping = true;
  send('rec:clipping', { source });
  try {
    return await recorder.saveClip({ source, meta });
  } catch (e) {
    send('rec:error', e.message);
    return null;
  } finally {
    clipping = false;
  }
}

// ---------- Événements envoyés à l'interface ----------

recorder.on('status', (s) => send('rec:status', s));
recorder.on('error', (m) => send('rec:error', m));
recorder.on('clip', async (c) => {
  send('rec:clip', c);
  if (Notification.isSupported() && (!win || !win.isFocused())) {
    new Notification({ title: 'Clip enregistré', body: `${c.title} · ${c.game}`, silent: true }).show();
  }
  const items = await library.list();
  const it = items.find((x) => x.file === c.file);
  if (it) library.enrich([it], (done) => send('lib:item', done));
});
cs2.events.on('log', (m) => send('cs2:log', m));
cs2.events.on('ranks', (r) => send('cs2:ranks', r));
updater.events.on('state', (s) => send('update:state', s));
cs2.events.on('matches', async (m) => send('cs2:matches', await cs2.withMapImages(m)));

let guardResolve = null;
cs2.setGuardAsker(({ domain, lastWrong }) => new Promise((resolve, reject) => {
  guardResolve = { resolve, reject };
  win.show();
  send('cs2:guard', { domain, lastWrong });
}));

// ---------- Appels de l'interface ----------

const handle = (ch, fn) => ipcMain.handle(ch, async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; } catch (e) { return { ok: false, error: e.message || String(e) }; }
});

handle('settings:get', () => settings.publicView());
handle('settings:set', (patch) => {
  // Les champs masqués renvoyés par l'interface ne remplacent jamais la vraie valeur.
  if (patch?.r2?.secretAccessKey === '••••••••') delete patch.r2.secretAccessKey;
  if (patch?.steam) delete patch.steam.botRefreshToken;
  const before = settings.load();
  const after = settings.save(patch);
  if (patch.hotkey && patch.hotkey !== before.hotkey) registerHotkey();
  const recKeys = ['fps', 'outputHeight', 'bitrateMbps', 'encoder', 'captureMethod', 'monitorIndex', 'micDevice', 'gameAudioDevice'];
  if (recKeys.some((k) => k in patch) && recorder.proc) recorder.restart();
  if (('recordOnlyInGame' in patch || 'autoRecord' in patch) && !after.recordOnlyInGame && after.autoRecord !== false) recorder.start();
  return settings.publicView();
});
handle('settings:pickFolder', async (key) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const val = r.filePaths[0];
  if (key) settings.save({ [key]: val });
  return val;
});
handle('pickFile', async (filters) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters });
  return r.canceled ? null : r.filePaths[0];
});
handle('audio:devices', () => ff.listAudioDevices());

handle('rec:status', () => recorder.status());
handle('rec:start', () => recorder.start().then(() => recorder.status()));
handle('rec:stop', () => { recorder.stop(); return recorder.status(); });
handle('rec:clip', (source = 'touche') => clipNow(source));
handle('rec:encoders', async () => {
  const out = [];
  for (const e of ['h264_nvenc', 'h264_amf', 'h264_qsv']) if (await ff.encoderWorks(e)) out.push(e);
  return [...out, 'libx264'];
});

handle('lib:list', async () => {
  const items = await library.list();
  const missing = items.filter((i) => !fs.existsSync(i.thumb) || !i.duration);
  if (missing.length) library.enrich(missing, (it) => send('lib:item', it));
  return items;
});
handle('lib:remove', (file) => { library.remove(file); cs2.forgetFile(file); return true; });
handle('lib:reveal', (file) => shell.showItemInFolder(file));
handle('lib:play', (file) => shell.openPath(file));
handle('lib:rename', (file, title) => library.writeMeta(file, { title }));
handle('lib:tracks', (file) => ff.probeAudioTracks(file));
handle('lib:openFolder', () => shell.openPath(settings.load().clipsDir));
handle('fileUrl', (p) => pathToFileURL(p).href);

handle('edit:export', (opts) => editor.exportEdit(opts, recorder.encoder || 'libx264', (p) => send('progress', { job: 'export', p })));
handle('movie:make', (opts) => editor.fragMovie(opts, recorder.encoder || 'libx264', (p) => send('progress', { job: 'movie', p })));
handle('movie:list', () => library.listMovies());

handle('share:discord', (file) => share.toDiscord(file));
handle('share:r2', async (file) => { const url = await share.toR2(file); clipboard.writeText(url); return url; });
handle('share:drive', (file) => share.toDrive(file));
handle('clipboard:write', (text) => clipboard.writeText(String(text)));

handle('cs2:matches', () => cs2.withMapImages(cs2.listMatches()));
handle('cs2:watch', (id) => cs2.watchDemo(id));
handle('cs2:replay', (id) => cs2.replayData(id));
handle('cs2:qrStart', () => cs2.qrLogin((st) => send('cs2:qr', st)));
handle('cs2:qrCancel', () => cs2.cancelQr());
handle('cs2:ranks', () => cs2.loadRanks());
handle('cs2:icons', () => cs2.killIcons());
handle('map3d:status', (map) => cs2.map3dStatus(map));
handle('map3d:build', (map, opts) => cs2.map3dBuild(map, opts, (p) => send('map3d:progress', p)));
handle('cs2:sync', () => cs2.syncMatches());
handle('cs2:importDemo', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Démo CS2', extensions: ['dem'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  return cs2.processDemoFile(r.filePaths[0]);
});
handle('cs2:record', (matchId, opts) => cs2.recordKills(matchId, recorder, opts));
handle('cs2:importReplays', () => cs2.importReplays());
handle('cs2:botLogin', async ({ user, password, isMain }) => {
  settings.save({ steam: { botUser: user, botRefreshToken: '', botIsMain: !!isMain } });
  cs2.disconnectBot();
  await cs2.connectBot({ password });
  cs2.disconnectBot();
  return true;
});
handle('cs2:guardReply', (code) => {
  if (guardResolve) { guardResolve.resolve(String(code).trim()); guardResolve = null; }
  return true;
});
handle('cs2:findGame', () => cs2.findCs2());

handle('voice:model', async () => {
  await voiceModel.ensure((p) => send('progress', { job: 'voice', p }));
  return 'fbx://voice/vosk-fr.tar.gz';
});

handle('update:state', () => updater.getState());
handle('update:check', () => updater.check());
handle('update:download', () => updater.download());
handle('update:install', () => updater.install());
handle('app:shortcut', () => createDesktopShortcut(true));

handle('app:openExternal', (url) => {
  if (/^https:\/\//.test(url)) shell.openExternal(url);
  return true;
});

// Raccourci sur le bureau : créé une seule fois au premier lancement (et à la demande depuis les réglages).
function createDesktopShortcut(force = false) {
  if (process.platform !== 'win32' || !app.isPackaged) return false;
  const s = settings.load();
  if (s.shortcutCreated && !force) return false;
  const link = path.join(app.getPath('desktop'), 'Fragbox.lnk');
  const ok = shell.writeShortcutLink(link, fs.existsSync(link) ? 'update' : 'create', {
    target: process.execPath,
    cwd: path.dirname(process.execPath),
    description: 'Fragbox',
    icon: process.execPath,
    iconIndex: 0
  });
  settings.save({ shortcutCreated: true });
  return ok;
}

// ---------- Démarrage ----------

app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });

app.whenReady().then(() => {
  // Sert le modèle vocal au moteur de reconnaissance (qui ne peut pas lire les fichiers locaux directement).
  protocol.handle('fbx', async (req) => {
    const u = new URL(req.url);
    if (u.host === 'voice' && u.pathname === '/vosk-fr.tar.gz') {
      const data = fs.readFileSync(voiceModel.archive());
      return new Response(data, { headers: { 'Content-Type': 'application/gzip', 'Access-Control-Allow-Origin': '*' } });
    }
    // Cartes 3D extraites (fichiers .glb et leurs textures).
    if (u.host === 'maps3d') {
      const base = require('./map3d').mapsDir();
      const file = path.normalize(path.join(base, decodeURIComponent(u.pathname)));
      if (!file.startsWith(base) || !fs.existsSync(file)) return new Response('introuvable', { status: 404 });
      const { net } = require('electron');
      const r = await net.fetch(require('url').pathToFileURL(file).toString());
      const type = file.endsWith('.glb') ? 'model/gltf-binary' : file.endsWith('.png') ? 'image/png' : 'application/octet-stream';
      return new Response(r.body, { headers: { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Content-Length': String(fs.statSync(file).size) } });
    }
    return new Response('introuvable', { status: 404 });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(['media', 'clipboard-sanitized-write', 'notifications'].includes(permission)));

  settings.load();
  createWindow();
  createTray();
  registerHotkey();
  recorder.watchGames();
  createDesktopShortcut();
  updater.init();
  cs2.startAuto();
  if (!settings.load().recordOnlyInGame && settings.load().autoRecord !== false) recorder.start();
  app.setLoginItemSettings({ openAtLogin: false });
});

app.on('before-quit', () => { quitting = true; recorder.stop(); });
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => { /* reste dans la barre des tâches */ });
