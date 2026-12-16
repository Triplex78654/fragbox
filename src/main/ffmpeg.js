// Accès à FFmpeg (fourni avec l'app) et petites fonctions utilitaires.
const { spawn, execFile } = require('child_process');
const fs = require('fs');

function ffmpegPath() {
  let p = require('ffmpeg-static');
  // Dans l'app empaquetée, le binaire est sorti de l'archive asar.
  if (p && p.includes('app.asar')) p = p.replace('app.asar', 'app.asar.unpacked');
  return p;
}

// Lance FFmpeg et renvoie une promesse ; rejette avec la fin du journal d'erreur.
function run(args, { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath(), ['-hide_banner', '-y', ...args], { windowsHide: true });
    let log = '';
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      log = (log + s).slice(-8000);
      if (onProgress) {
        const m = s.match(/time=(\d+):(\d+):([\d.]+)/);
        if (m) onProgress(+m[1] * 3600 + +m[2] * 60 + +m[3]);
      }
    });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve(log) : reject(new Error(`FFmpeg a échoué (code ${code}) :\n${log.slice(-1500)}`))));
  });
}

// Durée d'une vidéo en secondes, lue dans la sortie de FFmpeg.
function probeDuration(file) {
  return new Promise((resolve) => {
    execFile(ffmpegPath(), ['-hide_banner', '-i', file], { windowsHide: true }, (_e, _o, stderr) => {
      const m = String(stderr).match(/Duration: (\d+):(\d+):([\d.]+)/);
      resolve(m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0);
    });
  });
}

// Nombre de pistes audio d'une vidéo.
function probeAudioTracks(file) {
  return new Promise((resolve) => {
    execFile(ffmpegPath(), ['-hide_banner', '-i', file], { windowsHide: true }, (_e, _o, stderr) => {
      resolve((String(stderr).match(/Stream #\d+:\d+.*Audio:/g) || []).length);
    });
  });
}

// Teste si un encodeur vidéo marche vraiment sur ce PC (pilote présent, carte compatible).
async function encoderWorks(name) {
  try {
    await run(['-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=0.3', '-c:v', name, '-f', 'null', '-']);
    return true;
  } catch { return false; }
}

// Liste les micros et entrées audio DirectShow de Windows.
function listAudioDevices() {
  return new Promise((resolve) => {
    execFile(ffmpegPath(), ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { windowsHide: true }, (_e, _o, stderr) => {
      const out = [];
      for (const line of String(stderr).split(/\r?\n/)) {
        const m = line.match(/"([^"]+)"\s*\(audio\)/);
        if (m) out.push(m[1]);
      }
      resolve([...new Set(out)]);
    });
  });
}

function thumbnail(video, out, at = 1) {
  if (fs.existsSync(out)) return Promise.resolve(out);
  return run(['-ss', String(at), '-i', video, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out]).then(() => out);
}

module.exports = { ffmpegPath, run, probeDuration, probeAudioTracks, encoderWorks, listAudioDevices, thumbnail };
