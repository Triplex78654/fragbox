// Modèle de reconnaissance vocale française (Vosk), téléchargé une seule fois puis gardé en local.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { app } = require('electron');

const ZIP_URL = 'https://alphacephei.com/vosk/models/vosk-model-small-fr-0.22.zip';

const dir = () => path.join(app.getPath('userData'), 'voice');
const archive = () => path.join(dir(), 'vosk-fr.tar.gz');

const tar = (args, cwd) => new Promise((resolve, reject) => {
  execFile('tar', args, { cwd, windowsHide: true, maxBuffer: 1 << 26 }, (err, _o, stderr) => (err ? reject(new Error(`tar : ${stderr || err.message}`)) : resolve()));
});

let pending = null;
function ensure(onProgress) {
  if (fs.existsSync(archive())) return Promise.resolve(archive());
  if (pending) return pending;
  pending = (async () => {
    fs.mkdirSync(dir(), { recursive: true });
    const zip = path.join(dir(), 'model.zip');
    let res;
    try { res = await fetch(ZIP_URL); } catch {
      throw new Error('impossible de télécharger le modèle vocal. Vérifie ta connexion, puis réactive la commande vocale dans les réglages.');
    }
    if (!res.ok) throw new Error(`Téléchargement du modèle vocal impossible (${res.status}).`);
    const total = Number(res.headers.get('content-length')) || 0;
    let got = 0;
    const src = Readable.fromWeb(res.body);
    src.on('data', (c) => { got += c.length; if (total && onProgress) onProgress(got / total); });
    await pipeline(src, fs.createWriteStream(zip));

    // Le tar de Windows sait ouvrir les zip ; on remballe en tar.gz avec un dossier « model ».
    const work = path.join(dir(), 'work');
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });
    await tar(['-xf', zip, '-C', work]);
    const inner = fs.readdirSync(work).find((d) => fs.statSync(path.join(work, d)).isDirectory());
    if (!inner) throw new Error('Archive du modèle vocal inattendue.');
    fs.renameSync(path.join(work, inner), path.join(work, 'model'));
    await tar(['-czf', archive(), '-C', work, 'model']);
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(zip, { force: true });
    return archive();
  })().finally(() => { pending = null; });
  return pending;
}

module.exports = { ensure, archive };
