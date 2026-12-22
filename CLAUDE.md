# Fragbox

Appli Windows de clips de jeu, démos CS2 et frag movies. Rust + Tauri 2, interface en HTML/JS sans framework. Dépôt public. Réponds en français.

## Où est quoi
- `core/` : moteur (enregistrement, FFmpeg, démos, Steam, stats, partage). `src-tauri/` : fenêtre et commandes. `ui/` : interface.
- `vendor/` : copies de bibliothèques externes (demoparser, steam-vent), à ne modifier qu'en cas de besoin réel.

## Vérifier
- `cargo test -p fragbox-core --release`
- `node --check ui/app.js` (pareil pour `ui/voice.js` et `ui/bridge.js`)
- L'appli complète se construit et se teste sous Windows : dis précisément quoi essayer en jeu.

## Publication : attention
Un push sur `main` qui touche `core/`, `src-tauri/`, `ui/`, `vendor/`, `Cargo.toml` ou `tauri.yml` **publie une release**, même sans changer de version (étiquette `v<version>-build.<n>`). Travaille sur une branche et demande avant de fusionner.
La version que l'appli compare est dans `src-tauri/tauri.conf.json` ; garder `src-tauri/Cargo.toml` identique.

## Règles
- Tout reste sur le PC de l'utilisateur. Aucune clé (Steam, R2, webhook) dans le code ni dans les journaux.
- À faire avec la prochaine version : passer `tauri.yml` de Node 20 (plus maintenu) à Node 24.
