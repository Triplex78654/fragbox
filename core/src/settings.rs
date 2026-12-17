//! Réglages de l'app, gardés dans settings.json (même format que la version Electron).
use crate::ctx;
use once_cell::sync::Lazy;
use serde_json::{json, Map, Value};
use std::sync::Mutex;

static CACHE: Lazy<Mutex<Option<Value>>> = Lazy::new(|| Mutex::new(None));

pub fn defaults() -> Value {
    json!({
        "clipsDir": "", "bufferSeconds": 30, "fps": 60, "outputHeight": 1080, "bitrateMbps": 20,
        "encoder": "auto", "captureMethod": "ddagrab", "monitorIndex": 0,
        "recordOnlyInGame": true, "autoRecord": true, "hotkey": "F8",
        "micDevice": "", "gameAudioDevice": "__loopback__",
        "voiceEnabled": true, "voiceWords": ["clip ça", "clippe ça", "clip"], "clipSound": true, "leetifyKey": "", "autoClipCs2": true, "autoClipMin": 2,
        "steam": { "pendingCodes": [], "apiKey": "", "steamId64": "", "authCode": "", "lastShareCode": "",
                   "botUser": "", "botRefreshToken": "", "botIsMain": false, "playerName": "" },
        "cs2Path": "", "keepDemos": true, "discordWebhook": "",
        "r2": { "accountId": "", "accessKeyId": "", "secretAccessKey": "", "bucket": "", "publicBaseUrl": "" },
        "driveDir": "", "shortcutCreated": false, "onboarded": false
    })
}

/// Fusion profonde : les objets se combinent, le reste est remplacé.
pub fn merge(base: &Value, extra: &Value) -> Value {
    match (base, extra) {
        (Value::Object(a), Value::Object(b)) => {
            let mut out: Map<String, Value> = a.clone();
            for (k, v) in b {
                let merged = match (a.get(k), v) {
                    (Some(old @ Value::Object(_)), Value::Object(_)) => merge(old, v),
                    _ => v.clone(),
                };
                out.insert(k.clone(), merged);
            }
            Value::Object(out)
        }
        (_, e) if !e.is_null() => e.clone(),
        _ => base.clone(),
    }
}

fn file() -> std::path::PathBuf {
    ctx::data_dir().join("settings.json")
}

pub fn load() -> Value {
    let mut c = CACHE.lock().unwrap();
    if let Some(v) = c.as_ref() {
        return v.clone();
    }
    let saved: Value = std::fs::read_to_string(file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(json!({}));
    let mut v = merge(&defaults(), &saved);
    if ctx::s(&v, "clipsDir").is_empty() {
        let dir = dirs::video_dir().unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join("Videos")).join("Fragbox");
        v["clipsDir"] = Value::String(dir.to_string_lossy().into());
    }
    std::fs::create_dir_all(ctx::s(&v, "clipsDir")).ok();
    // « Son du jeu » réglé sur le micro : les clips enregistraient ta voix à la place du jeu. On repasse sur le son du PC.
    let game = ctx::s(&v, "gameAudioDevice");
    if !game.is_empty() && game != "__loopback__" && (game == ctx::s(&v, "micDevice") || game.to_lowercase().contains("micro")) {
        v["gameAudioDevice"] = json!("__loopback__");
        if let Ok(t) = serde_json::to_string_pretty(&v) { std::fs::write(file(), t).ok(); }
    }
    // Une ancienne version repassait en capture « compatible » (gdigrab, incapable de filmer les jeux) quand le son
    // du PC faisait planter l'enregistrement. Ce bug est corrigé : on revient une fois à la capture rapide.
    if v["captureReset1"].as_bool() != Some(true) {
        v["captureMethod"] = json!("ddagrab");
        v["captureReset1"] = json!(true);
        if let Ok(t) = serde_json::to_string_pretty(&v) { std::fs::write(file(), t).ok(); }
    }
    *c = Some(v.clone());
    v
}

pub fn save(patch: Value) -> Value {
    let cur = load();
    let next = merge(&cur, &patch);
    std::fs::create_dir_all(ctx::data_dir()).ok();
    std::fs::write(file(), serde_json::to_string_pretty(&next).unwrap_or_default()).ok();
    *CACHE.lock().unwrap() = Some(next.clone());
    next
}

/// Ce que l'interface a le droit de voir : jamais le secret R2 ni le jeton Steam en clair.
pub fn public_view() -> Value {
    let mut s = load();
    if !ctx::s(&s["r2"], "secretAccessKey").is_empty() {
        s["r2"]["secretAccessKey"] = json!("••••••••");
    }
    if !ctx::s(&s["steam"], "botRefreshToken").is_empty() {
        s["steam"]["botRefreshToken"] = json!("connecté");
    }
    // La clé Leetify ne repart jamais vers l'interface.
    let has = !ctx::s(&s, "leetifyKey").is_empty();
    s["leetifyKey"] = json!(if has { "connectée" } else { "" });
    s
}

pub fn get_str(path: &[&str]) -> String {
    let s = load();
    let mut v = &s;
    for k in path {
        v = &v[*k];
    }
    v.as_str().map(|x| x.to_string()).unwrap_or_else(|| if v.is_number() { v.to_string() } else { String::new() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_keeps_nested_values() {
        let base = serde_json::json!({ "steam": { "apiKey": "a", "steamId64": "1" }, "fps": 60 });
        let m = merge(&base, &serde_json::json!({ "steam": { "steamId64": "2" }, "fps": 120 }));
        assert_eq!(m["steam"]["apiKey"], "a");
        assert_eq!(m["steam"]["steamId64"], "2");
        assert_eq!(m["fps"], 120);
    }
}
