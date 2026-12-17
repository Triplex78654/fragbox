//! Clips automatiques en jeu (comme Medal et Allstar) : CS2 envoie à Fragbox l'état de la partie en direct
//! (Game State Integration, le système officiel de Valve). Quand tu enchaînes des kills dans une manche,
//! Fragbox enregistre le moment tout seul à partir de la mémoire tampon, avec un titre du genre « AK-47 3K ».
use crate::{ctx, recorder, settings};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const PORT: u16 = 32631;

/// Fichier de configuration que CS2 lit au démarrage pour envoyer l'état de la partie à Fragbox.
pub fn install_cfg(csgo_dir: &Path) {
    let dir = csgo_dir.join("cfg");
    if !dir.exists() { return; }
    let body = format!(r#""Fragbox"
{{
  "uri" "http://127.0.0.1:{PORT}/"
  "timeout" "1.0"
  "buffer" "0.0"
  "throttle" "0.1"
  "heartbeat" "30.0"
  "data"
  {{
    "provider" "1"
    "map" "1"
    "round" "1"
    "player_id" "1"
    "player_state" "1"
    "player_weapons" "1"
    "player_match_stats" "1"
  }}
}}
"#);
    let f = dir.join("gamestate_integration_fragbox.cfg");
    if std::fs::read_to_string(&f).map(|x| x != body).unwrap_or(true) {
        if std::fs::write(&f, body).is_ok() { ctx::log("Clips automatiques : CS2 est relié à Fragbox (redémarre CS2 s'il est ouvert)."); }
    }
    if crate::cs2::cs2_exclusive_fullscreen() {
        ctx::log("Attention : CS2 est en « Plein écran ». Windows ne peut pas filmer ce mode et tes clips montreraient une image figée. Dans CS2 → Paramètres → Vidéo, choisis « Plein écran fenêtré ».");
    }
}

#[derive(Default)]
struct Streak { round: i64, kills: i64, hs: i64, weapons: Vec<String>, first: Option<Instant>, last: Option<Instant>, map: String }

static STREAK: once_cell::sync::Lazy<Mutex<Streak>> = once_cell::sync::Lazy::new(|| Mutex::new(Streak::default()));

/// Dernier état reçu de CS2 (aussi pendant la lecture d'une démo) : sert à vérifier que la démo est chargée
/// et que la caméra suit bien le bon joueur.
static LAST: once_cell::sync::Lazy<Mutex<Option<(Instant, Value)>>> = once_cell::sync::Lazy::new(|| Mutex::new(None));

/// Vrai pendant que Fragbox filme une démo dans CS2 : pas de clips automatiques en double.
pub static FILMING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// État reçu depuis moins de `max_age`.
pub fn last_state(max_age: Duration) -> Option<Value> {
    LAST.lock().unwrap().as_ref().filter(|(t, _)| t.elapsed() <= max_age).map(|(_, v)| v.clone())
}

fn pretty_weapon(w: &str) -> String {
    let k = w.trim_start_matches("weapon_");
    match k {
        "ak47" => "AK-47".into(), "m4a1" => "M4A4".into(), "m4a1_silencer" => "M4A1-S".into(), "awp" => "AWP".into(), "deagle" => "Desert Eagle".into(),
        "usp_silencer" => "USP-S".into(), "glock" => "Glock-18".into(), "ssg08" => "SSG 08".into(), "mac10" => "MAC-10".into(), "mp9" => "MP9".into(),
        "galilar" => "Galil AR".into(), "famas" => "FAMAS".into(), "p250" => "P250".into(), "hkp2000" => "P2000".into(), "tec9" => "Tec-9".into(),
        "fiveseven" => "Five-SeveN".into(), "cz75a" => "CZ75-Auto".into(), "sg556" => "SG 553".into(), "aug" => "AUG".into(), "ump45" => "UMP-45".into(),
        "p90" => "P90".into(), "mp7" => "MP7".into(), "mp5sd" => "MP5-SD".into(), "revolver" => "R8".into(), "elite" => "Dual Berettas".into(),
        "xm1014" => "XM1014".into(), "mag7" => "MAG-7".into(), "nova" => "Nova".into(), "sawedoff" => "Sawed-Off".into(), "negev" => "Negev".into(), "m249" => "M249".into(),
        "taser" => "Zeus".into(), "hegrenade" => "HE".into(), "inferno" | "molotov" | "incgrenade" => "Molotov".into(),
        x if x.starts_with("knife") || x == "bayonet" => "Couteau".into(),
        x => x.to_uppercase(),
    }
}

fn on_state(v: &Value) {
    let first = { let mut l = LAST.lock().unwrap(); let was = l.is_none(); *l = Some((Instant::now(), v.clone())); was };
    if first && !FILMING.load(std::sync::atomic::Ordering::Relaxed) {
        let min = settings::load()["autoClipMin"].as_i64().unwrap_or(2).max(1);
        ctx::log(format!("CS2 est relié à Fragbox : clips automatiques actifs (dès {min} kill{} dans une manche).", if min > 1 { "s" } else { "" }));
    }
    if FILMING.load(std::sync::atomic::Ordering::Relaxed) { return; }
    let me = ctx::s(&v["provider"], "steamid");
    if me.is_empty() || ctx::s(&v["player"], "steamid") != me { return; } // en spectateur : ce n'est pas toi
    let round = v["map"]["round"].as_i64().unwrap_or(-1);
    let rk = v["player"]["state"]["round_kills"].as_i64().unwrap_or(0);
    let hs = v["player"]["state"]["round_killhs"].as_i64().unwrap_or(0);
    let active = v["player"]["weapons"].as_object().and_then(|w| w.values().find(|x| ctx::s(x, "state") == "active").map(|x| ctx::s(x, "name"))).unwrap_or_default();
    let mut s = STREAK.lock().unwrap();
    if round != s.round { *s = Streak { round, map: ctx::s(&v["map"], "name"), ..Default::default() }; }
    if rk > s.kills {
        let now = Instant::now();
        if s.first.is_none() { s.first = Some(now); }
        s.last = Some(now); s.kills = rk; s.hs = hs;
        if !active.is_empty() { s.weapons.push(pretty_weapon(&active)); }
    } else if rk < s.kills { s.kills = rk; }
}

/// Vérifie toutes les demi-secondes si une série de kills est terminée, et la clippe.
async fn watcher() {
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let st = settings::load();
        if st["autoClipCs2"].as_bool() == Some(false) { continue; }
        let min = st["autoClipMin"].as_i64().unwrap_or(2).max(1);
        let ready = {
            let s = STREAK.lock().unwrap();
            match (s.first, s.last) {
                (Some(f), Some(l)) if s.kills >= min && l.elapsed() >= Duration::from_secs(4) => Some((s.kills, s.hs, s.weapons.clone(), f.elapsed().as_secs_f64(), s.round, s.map.clone())),
                _ => None,
            }
        };
        let Some((kills, hs, weapons, since_first, round, map)) = ready else { continue };
        { let mut s = STREAK.lock().unwrap(); s.first = None; s.last = None; s.weapons.clear(); s.kills = 0; s.round = round; }
        let tag = match kills { 1 => "Kill".to_string(), 5 => "Ace".to_string(), n => format!("{n}K") };
        // Arme la plus utilisée dans la série.
        let mut best = String::new(); let mut n = 0;
        for w in &weapons { let c = weapons.iter().filter(|x| *x == w).count(); if c > n { n = c; best = w.clone(); } }
        let title = if best.is_empty() { tag.clone() } else { format!("{best} {tag}") };
        let len = (since_first + 8.0).clamp(12.0, 60.0);
        let meta = json!({ "game": "Counter-Strike 2", "title": title, "tag": tag, "kind": "Auto", "kills": kills, "headshots": hs, "round": round + 1, "map": map });
        match recorder::save_clip(Some(len), "auto", meta).await {
            Ok(_) => ctx::log(format!("Clip automatique : {title}.")),
            Err(e) => ctx::log(format!("Clip automatique impossible : {e}")),
        }
    }
}

/// Petit serveur local qui reçoit l'état de la partie envoyé par CS2.
pub fn start() {
    recorder::tauri_free_spawn(async {
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", PORT)).await { Ok(l) => l, Err(e) => { ctx::log(format!("Clips automatiques indisponibles : {e}")); return; } };
        tokio::spawn(watcher());
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { continue };
            tokio::spawn(async move {
                let mut buf = Vec::with_capacity(8192);
                let mut tmp = [0u8; 8192];
                let body = loop {
                    let Ok(n) = sock.read(&mut tmp).await else { return };
                    if n == 0 { return; }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..p]).to_lowercase();
                        let len = head.lines().find_map(|l| l.strip_prefix("content-length:").map(|x| x.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
                        while buf.len() < p + 4 + len { let Ok(n) = sock.read(&mut tmp).await else { return }; if n == 0 { break; } buf.extend_from_slice(&tmp[..n]); }
                        break buf[p + 4..].to_vec();
                    }
                    if buf.len() > 1_000_000 { return; }
                };
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                if let Ok(v) = serde_json::from_slice::<Value>(&body) { on_state(&v); }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weapon_names() {
        assert_eq!(pretty_weapon("weapon_ak47"), "AK-47");
        assert_eq!(pretty_weapon("weapon_knife_karambit"), "Couteau");
        assert_eq!(pretty_weapon("weapon_m4a1_silencer"), "M4A1-S");
    }

    #[test]
    fn spectating_someone_else_is_ignored_but_remembered() {
        let v = json!({ "provider": { "steamid": "1" }, "player": { "steamid": "2", "state": { "round_kills": 3 } }, "map": { "name": "de_nuke", "round": 4 } });
        on_state(&v);
        assert_eq!(ctx::s(&last_state(Duration::from_secs(5)).unwrap()["map"], "name"), "de_nuke");
        assert_eq!(STREAK.lock().unwrap().kills, 0);
    }
}
