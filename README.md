# Fragbox

Fragbox enregistre tes meilleurs moments en jeu, récupère tes démos CS2 pour filmer tes kills tout seul, et monte des frag movies. Tout tourne sur ton PC : pas de quota, pas d'abonnement.

## Ce que fait la version 0.1

| Fonction | Détail |
| --- | --- |
| Enregistrement en continu | Garde les 15 à 90 dernières secondes de ton écran, encodées par ta carte graphique (NVIDIA, AMD ou Intel, sinon le processeur). |
| Clip à la touche | F8 par défaut, modifiable dans les réglages. |
| Clip à la voix | Dis « clip ça ». Reconnaissance vocale française hors ligne (Vosk), rien n'est envoyé sur internet. |
| Détection des jeux | CS2, Apex, Fortnite, Hunt, Valorant, LoL, WoW, Roblox, Garry's Mod, Rocket League, Overwatch 2. L'enregistrement démarre et s'arrête tout seul. |
| Son sur pistes séparées | Son du jeu et micro sur deux pistes, réglables au montage. |
| Matchs CS2 | Récupère tes nouveaux matchs via l'API Steam et un compte bot, télécharge les démos, trouve tes aces, clutchs, multi-kills et doubles têtes. |
| Tournage automatique | Rejoue la démo dans CS2 (console réseau) et filme chaque moment fort à la première personne, avec seulement le killfeed à l'écran. |
| Montage | Découpe, ralenti, format vertical, texte, volume par piste. |
| Frag movies | Assemble tes clips avec un titre et une musique, en 16:9 ou en vertical. |
| Partage | Discord (webhook, clips réduits sous 10 Mo), lien public via Cloudflare R2, copie dans ton dossier Google Drive. |

## Installer

Télécharge `Fragbox-Setup-x.y.z.exe` dans la dernière version publiée ([Releases](https://github.com/Triplex78654/fragbox/releases/latest)) et lance-le. L'installateur met une icône Fragbox sur ton bureau et dans le menu Démarrer. Windows SmartScreen peut prévenir que l'app n'est pas signée : clique sur « Informations complémentaires », puis « Exécuter quand même ».

Fragbox reste dans la zone de notification quand tu fermes la fenêtre. Clic droit sur l'icône pour quitter.

## Mises à jour

Fragbox vérifie les nouvelles versions au démarrage puis toutes les 3 heures. Quand il y en a une, un bouton « Mettre à jour » apparaît en bas à gauche : il télécharge la version, puis redémarre l'app pour l'installer. Tu peux aussi vérifier à la main dans Réglages, Application.

Pour publier une version : augmente `version` dans `src-tauri/tauri.conf.json` et `src-tauri/Cargo.toml`, puis pousse sur `main`. GitHub fabrique l'installateur et publie la version tout seul.

## Premiers réglages

1. **Son du jeu** : active « Mixage stéréo » dans Paramètres de son Windows, Plus de paramètres de son, onglet Enregistrement. Ou installe un câble audio virtuel. Puis choisis-le dans Réglages.
2. **Micro** : choisis-le dans Réglages. Il est enregistré sur sa propre piste.
3. **CS2** : dans Matchs CS2, renseigne ta clé API Steam, ton SteamID64, ton code d'authentification de matchs et le code de partage de ton dernier match. Connecte ensuite un compte Steam secondaire qui sert de bot.

## Développer

Il faut [Rust](https://rustup.rs), Node.js et un `ffmpeg.exe` copié dans `src-tauri/binaries/ffmpeg-x86_64-pc-windows-msvc.exe` (voir `tauri.yml`).

```bash
cargo test -p fragbox-core --release   # tests du moteur
npx @tauri-apps/cli@2 dev              # lance l'app en mode développement (Windows)
npx @tauri-apps/cli@2 build            # fabrique l'installateur (Windows)
```

Le workflow GitHub `.github/workflows/tauri.yml` fabrique et publie l'installateur Windows à chaque changement du code sur `main`.

## Limites connues

- Le tournage CS2 suppose que ton pseudo n'a pas changé depuis le match. Si la caméra suit un autre joueur, relance le tournage.
- La reconnaissance vocale comprend surtout les phrases prévues (« clip ça », « enregistre ça », « garde ça »).
- Valve efface les démos au bout de quelques semaines : synchronise tes matchs régulièrement.
- La musique des frag movies doit être libre de droits si tu publies la vidéo.

## Structure

```
src/main/      processus principal : enregistreur, CS2, montage, partage, réglages
src/renderer/  interface (HTML, CSS, JavaScript sans framework)
assets/        icône
```
