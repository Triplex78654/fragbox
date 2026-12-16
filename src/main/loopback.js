// Son du PC sans « Mixage stéréo » : une fenêtre cachée capte la sortie audio de Windows (loopback)
// et Fragbox la passe à FFmpeg par un tube nommé.
const { BrowserWindow, desktopCapturer, ipcMain, session } = require('electron');
const net = require('net');
const path = require('path');
const os = require('os');

const LOOPBACK = '__loopback__';
let win = null;
let ready = null;
let server = null;
let socket = null;
let pipeName = null;
let counter = 0;

ipcMain.on('loopback:pcm', (_e, buf) => {
  if (socket && !socket.destroyed && socket.writableLength < 4 * 1024 * 1024) socket.write(Buffer.from(buf));
});

function startCapture() {
  if (ready) return ready;
  ready = new Promise((resolve, reject) => {
    const ses = session.fromPartition('fragbox-loopback');
    ses.setDisplayMediaRequestHandler((_req, cb) => {
      desktopCapturer.getSources({ types: ['screen'] })
        .then((sources) => cb({ video: sources[0], audio: 'loopback' }))
        .catch(() => cb({}));
    });
    win = new BrowserWindow({
      show: false,
      webPreferences: { session: ses, preload: path.join(__dirname, '..', 'loopback', 'preload.js'), backgroundThrottling: false, contextIsolation: true }
    });
    const onState = (_e, s) => {
      if (s.ok) resolve(true);
      else { ready = null; try { win.destroy(); } catch { /* fermée */ } win = null; reject(new Error(`Son du PC indisponible : ${s.error}`)); }
    };
    ipcMain.on('loopback:state', onState);
    // La capture doit partir d'un « geste » : on la lance comme un clic.
    win.loadFile(path.join(__dirname, '..', 'loopback', 'index.html'))
      .then(() => win.webContents.executeJavaScript('window.start()', true))
      .catch((e) => reject(e));
    setTimeout(() => reject(new Error('Son du PC : la capture ne démarre pas.')), 15000);
  });
  return ready;
}

// Ouvre un nouveau tube pour une session FFmpeg et renvoie son chemin.
async function openPipe() {
  await startCapture();
  closePipe();
  counter += 1;
  pipeName = process.platform === 'win32'
    ? `\\\\.\\pipe\\fragbox-son-${process.pid}-${counter}`
    : path.join(os.tmpdir(), `fragbox-son-${process.pid}-${counter}.sock`);
  server = net.createServer((s) => {
    if (socket) socket.destroy();
    socket = s;
    s.on('error', () => {});
    s.on('close', () => { if (socket === s) socket = null; });
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(pipeName, res); });
  return pipeName;
}

function closePipe() {
  if (socket) { socket.destroy(); socket = null; }
  if (server) { server.close(); server = null; }
}

module.exports = { LOOPBACK, openPipe, closePipe, startCapture };
