// Pont entre l'interface et le moteur Rust de Fragbox (Tauri).
(function () {
  const T = window.__TAURI__;
  window.fragbox = {
    call: (ch, ...args) => T.core.invoke('call', { ch, args }).catch((e) => { throw new Error(typeof e === 'string' ? e : (e && e.message) || String(e)); }),
    on(ch, fn) {
      let off = null; let dead = false;
      T.event.listen(ch, (e) => fn(e.payload)).then((u) => { if (dead) u(); else off = u; });
      return () => { dead = true; if (off) off(); };
    },
    // Fichier local → adresse lisible par la fenêtre (protocole asset de Tauri).
    fileSrc: (p) => T.core.convertFileSrc(p),
    // Fichiers servis par Fragbox (modèle vocal, cartes 3D).
    proto: (path) => (navigator.userAgent.includes('Windows') ? `http://fbx.localhost/${path}` : `fbx://localhost/${path}`)
  };
})();
