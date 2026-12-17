(function () {
// Commande vocale hors ligne : Vosk écoute le micro et ne reconnaît que quelques phrases.
const PHRASES = ['clip ça', 'clippe ça', 'clipe ça', 'clip', 'enregistre ça', 'garde ça', '[unk]'];
const TRIGGER = /\b(clip|clippe|clipe|enregistre|garde)\b/;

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
  recognizer = new model.KaldiRecognizer(ctx.sampleRate, JSON.stringify(PHRASES));
  recognizer.on('result', (msg) => {
    const text = (msg.result?.text || '').toLowerCase();
    if (!text || text === '[unk]') return;
    if (TRIGGER.test(text) && Date.now() - last > 3000) {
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
