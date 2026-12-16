// Réglages de l'app, gardés dans un fichier JSON du dossier utilisateur.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULTS = {
  clipsDir: '',               // vide = Vidéos\Fragbox
  bufferSeconds: 30,
  fps: 60,
  outputHeight: 1080,          // 0 = résolution native
  bitrateMbps: 20,
  encoder: 'auto',             // auto | h264_nvenc | h264_amf | h264_qsv | libx264
  captureMethod: 'ddagrab',    // ddagrab (rapide) | gdigrab (compatible)
  monitorIndex: 0,
  recordOnlyInGame: true,
  autoRecord: true,            // false = l'enregistrement ne démarre que sur un clic
  hotkey: 'F8',
  micDevice: '',               // nom d'un périphérique DirectShow, vide = pas de micro
  gameAudioDevice: '__loopback__', // '__loopback__' = son du PC (écouteurs), sinon un périphérique DirectShow, vide = pas de son du jeu
  voiceEnabled: true,
  voiceWords: ['clip ça', 'clippe ça', 'clip'],
  clipSound: true,
  steam: {
    pendingCodes: [],          // matchs trouvés dont la démo reste à télécharger
    apiKey: '',
    steamId64: '',
    authCode: '',
    lastShareCode: '',
    botUser: '',
    botRefreshToken: '',
    botIsMain: false,
    playerName: ''
  },
  cs2Path: '',                 // vide = détection automatique
  keepDemos: true,
  discordWebhook: '',
  r2: { accountId: '', accessKeyId: '', secretAccessKey: '', bucket: '', publicBaseUrl: '' },
  driveDir: '',                // dossier Google Drive synchronisé, vide = pas de copie
  shortcutCreated: false,
  onboarded: false
};

let cache = null;
const file = () => path.join(app.getPath('userData'), 'settings.json');

function merge(base, extra) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = merge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function load() {
  if (cache) return cache;
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { /* premier lancement */ }
  cache = merge(DEFAULTS, saved);
  if (!cache.clipsDir) cache.clipsDir = path.join(app.getPath('videos'), 'Fragbox');
  fs.mkdirSync(cache.clipsDir, { recursive: true });
  return cache;
}

function save(patch) {
  cache = merge(load(), patch);
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(cache, null, 2));
  return cache;
}

// Ce que l'interface a le droit de voir : jamais le secret R2 ni le jeton du bot en clair.
function publicView() {
  const s = load();
  return {
    ...s,
    r2: { ...s.r2, secretAccessKey: s.r2.secretAccessKey ? '••••••••' : '' },
    steam: { ...s.steam, botRefreshToken: s.steam.botRefreshToken ? 'connecté' : '' }
  };
}

module.exports = { load, save, publicView, DEFAULTS };
