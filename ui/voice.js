(function () {
// Commande vocale hors ligne : Vosk transcrit librement ce qu'il entend, et on ne déclenche que si
// la phrase « clip ça » est reconnue avec une bonne confiance. (Une liste fermée de phrases forçait
// Vosk à ramener n'importe quel bruit ou n'importe quelle parole sur « clip », d'où des clips tout seuls.)
const CLIP = new Set(['clip', 'clips', 'clipe', 'clippe', 'clipper', 'clippé', 'clipé']);
const CA = new Set(['ça', 'ca', 'sa']);
const MIN_CONF = 0.8;
function isCommand(words) {
  for (let i = 0; i + 1 < words.length; i++) {
    const a = words[i], b = words[i + 1];
    if (CLIP.has(a.word) && CA.has(b.word) && a.conf >= MIN_CONF && b.conf >= MIN_CONF) return true;
  }
  return false;
}

let ctx = null; let stream = null; let model = null; let recognizer = null; let node = null;
let last = 0;

async function startVoice({ url, onState, onCommand }) {
  if (recognizer) return;
  if (!window.Vosk) throw new Error('moteur vocal absent');
  onState('Chargement du modèle vocal…');
  model = await window.Vosk.createModel(url);
  stream = await navigator.mediaDevices.getUserMedia({
    video: false,
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 }
  });
  ctx = new AudioContext();
  recognizer = new model.KaldiRecognizer(ctx.sampleRate);
  recognizer.setWords(true);
  recognizer.on('result', (msg) => {
    const text = (msg.result?.text || '').toLowerCase();
    const words = (msg.result?.result || []).map((w) => ({ word: String(w.word || '').toLowerCase(), conf: +w.conf || 0 }));
    if (!text || !words.length) return;
    if (isCommand(words) && Date.now() - last > 3000) {
      last = Date.now();
      onState(`Entendu : « ${text} »`, 'heard');
      setTimeout(() => onState('À l\'écoute : dis « clip ça »', 'on'), 2500);
      onCommand(text);
    }
  });
  const source = ctx.createMediaStreamSource(stream);
  node = ctx.createScriptProcessor(4096, 1, 1);
  node.onaudioprocess = (e) => { try { recognizer.acceptWaveform(e.inputBuffer); } catch { /* tampon ignoré */ } };
  source.connect(node);
  node.connect(ctx.destination);
  onState('À l\'écoute : dis « clip ça »', 'on');
}

function stopVoice(onState) {
  try { node && node.disconnect(); } catch { /* déjà coupé */ }
  try { recognizer && recognizer.remove(); } catch { /* déjà supprimé */ }
  try { stream && stream.getTracks().forEach((t) => t.stop()); } catch { /* rien */ }
  try { ctx && ctx.close(); } catch { /* rien */ }
  try { model && model.terminate(); } catch { /* rien */ }
  ctx = stream = model = recognizer = node = null;
  onState && onState('Commande vocale éteinte');
}

window.FragboxVoice = { startVoice, stopVoice };
})();
