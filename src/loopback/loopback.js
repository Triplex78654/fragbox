// Capte le son qui sort du PC (écouteurs, haut-parleurs) et l'envoie à Fragbox en PCM 48 kHz stéréo.
window.start = async () => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    stream.getVideoTracks().forEach((t) => t.stop());
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('aucune piste audio');
    const ctx = new AudioContext({ sampleRate: 48000 });
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    const node = ctx.createScriptProcessor(2048, 2, 2);
    node.onaudioprocess = (e) => {
      const l = e.inputBuffer.getChannelData(0);
      const r = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : l;
      const out = new Float32Array(l.length * 2);
      for (let i = 0; i < l.length; i++) { out[2 * i] = l[i]; out[2 * i + 1] = r[i]; }
      window.loopback.pcm(out.buffer);
    };
    // Sortie muette : le nœud doit être relié pour tourner, sans rejouer le son.
    const mute = ctx.createGain(); mute.gain.value = 0;
    src.connect(node); node.connect(mute); mute.connect(ctx.destination);
    track.onended = () => window.loopback.state({ ok: false, error: 'capture arrêtée' });
    window.loopback.state({ ok: true });
  } catch (e) {
    window.loopback.state({ ok: false, error: e.message });
  }
};
