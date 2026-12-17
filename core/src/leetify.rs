//! Historique Leetify (API publique officielle, clé gratuite sur leetify.com/app/developer).
//! Leetify analyse déjà tous tes matchs : on récupère leurs stats pour chaque match, même ceux dont la démo
//! n'est pas téléchargée (ou n'existe plus chez Valve).
use crate::{cs2, ctx, settings};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::time::Duration;

const API: &str = "https://api-public.cs-prod.leetify.com";

fn client() -> reqwest::Client { reqwest::Client::builder().timeout(Duration::from_secs(25)).build().unwrap_or_default() }

async fn get(path: &str, key: &str) -> Result<Value> {
    let r = client().get(format!("{API}{path}")).header("Authorization", format!("Bearer {key}")).header("Accept", "application/json").send().await?;
    let status = r.status();
    if status.as_u16() == 401 || status.as_u16() == 403 { return Err(anyhow!("Leetify refuse la clé API : vérifie-la dans Réglages → Comptes.")); }
    if status.as_u16() == 429 { return Err(anyhow!("Leetify limite le nombre de demandes : réessaie dans une minute.")); }
    if !status.is_success() { return Err(anyhow!("Leetify a répondu {status}.")); }
    // Certaines réponses (comme la vérification de clé) n'ont pas de contenu JSON.
    let text = r.text().await.unwrap_or_default();
    Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
}

/// Vérifie une clé avant de l'enregistrer.
pub async fn validate(key: &str) -> Result<Value> {
    // Nettoie ce qui vient souvent avec un copier-coller : espaces, retours à la ligne, guillemets, « Bearer ».
    let cleaned: String = key.trim().trim_start_matches("Bearer ").trim_matches(|c: char| c == '"' || c == '\'' || c.is_whitespace()).chars().filter(|c| !c.is_whitespace()).collect();
    let key = cleaned.as_str();
    if key.is_empty() { return Err(anyhow!("Colle d'abord ta clé API Leetify.")); }
    get("/api-key/validate", key).await?;
    settings::save(json!({ "leetifyKey": key }));
    Ok(json!(true))
}

pub fn has_key() -> bool { !settings::get_str(&["leetifyKey"]).is_empty() }

/// Convertit la ligne Leetify d'un joueur au format des stats de Fragbox (les champs absents restent vides).
fn player(p: &Value) -> Value {
    let k = p["total_kills"].as_f64().unwrap_or(0.0);
    let hs = p["total_hs_kills"].as_f64().unwrap_or(0.0);
    let r = |f: &str| p[f].as_f64().map(|v| (v * 10000.0).round() / 100.0);
    json!({
        "id": ctx::s(p, "steam64_id"), "name": ctx::s(p, "name"), "team": p["initial_team_number"].as_i64().unwrap_or(0),
        "k": k as i64, "d": p["total_deaths"].as_i64().unwrap_or(0), "a": p["total_assists"].as_i64().unwrap_or(0),
        "adr": p["dpr"].as_f64().unwrap_or(0.0).round(), "hs": if k > 0.0 { (hs / k * 100.0).round() } else { 0.0 },
        "rating": r("leetify_rating").unwrap_or(0.0), "ratingT": r("t_leetify_rating"), "ratingCT": r("ct_leetify_rating"),
        "mvps": p["mvps"].as_i64().unwrap_or(0), "rounds": p["rounds_count"].as_i64().unwrap_or(0),
        "multi": { "3": p["multi3k"].as_i64().unwrap_or(0), "4": p["multi4k"].as_i64().unwrap_or(0), "5": p["multi5k"].as_i64().unwrap_or(0) },
        "kast": Value::Null, "open": { "won": 0, "att": 0 }, "clutch": { "won": 0, "att": 0 }, "roundImpact": [],
        "util": { "flashes": p["flashbang_thrown"].as_i64().unwrap_or(0), "enemiesFlashed": p["flashbang_hit_foe"].as_i64().unwrap_or(0), "flashAssists": p["flash_assist"].as_i64().unwrap_or(0),
                  "smokes": p["smoke_thrown"].as_i64().unwrap_or(0), "he": p["he_thrown"].as_i64().unwrap_or(0), "heDmg": p["he_foes_damage_avg"].as_f64().unwrap_or(0.0),
                  "fire": p["molotov_thrown"].as_i64().unwrap_or(0), "fireDmg": 0.0 },
        "acc": { "pct": p["accuracy_enemy_spotted"].as_f64().map(|v| (v * 100.0).round()).unwrap_or(0.0) },
    })
}

/// Récupère les 100 derniers matchs connus de Leetify et les ajoute (ou complète) dans ta liste.
pub async fn sync() -> Result<usize> {
    let key = settings::get_str(&["leetifyKey"]);
    if key.is_empty() { return Ok(0); }
    let me = settings::get_str(&["steam", "steamId64"]);
    if me.is_empty() { return Err(anyhow!("Relie d'abord ton compte Steam pour que Leetify sache qui tu es.")); }
    let list = get(&format!("/v3/profile/matches?steam64_id={me}"), &key).await?;
    let matches = list.as_array().cloned().unwrap_or_default();
    let existing = cs2::list_matches();
    let mut n = 0;
    for lm in &matches {
        let source = ctx::s(lm, "data_source");
        let id = { let v = ctx::s(lm, "data_source_match_id"); if v.is_empty() || !source.starts_with("matchmaking") { format!("lt-{}", ctx::s(lm, "id")) } else { v } };
        let players: Vec<Value> = lm["stats"].as_array().map(|a| a.iter().map(player).collect()).unwrap_or_default();
        let Some(mine) = players.iter().find(|p| ctx::s(p, "id") == me).cloned() else { continue };
        let my_team = mine["team"].as_i64().unwrap_or(0);
        let (mut won, mut lost) = (None, None);
        for t in lm["team_scores"].as_array().cloned().unwrap_or_default() {
            if t["team_number"].as_i64() == Some(my_team) { won = t["score"].as_i64(); } else { lost = t["score"].as_i64(); }
        }
        let leetify = json!({ "id": ctx::s(lm, "id"), "source": source, "rating": mine["rating"], "url": format!("https://leetify.com/app/match-details/{}", ctx::s(lm, "id")) });
        // Même match déjà présent sous un autre identifiant (récupéré depuis Steam) : même carte, même heure de fin.
        let when = chrono::DateTime::parse_from_rfc3339(&ctx::s(lm, "finished_at")).map(|d| d.timestamp()).unwrap_or(0);
        let same_time = |m: &Value| chrono::DateTime::parse_from_rfc3339(&ctx::s(m, "playedAt")).map(|d| (d.timestamp() - when).abs() <= 120).unwrap_or(false);
        let same_map = |m: &Value| { let c = ctx::s(m, "mapCode"); (!c.is_empty() && c == ctx::s(lm, "map_name")) || ctx::s(m, "map") == cs2::map_name(&ctx::s(lm, "map_name")) };
        let twin = existing.iter().find(|m| ctx::s(m, "id") != id && !ctx::s(m, "id").starts_with("lt-") && same_time(m) && same_map(m));
        if let Some(t) = twin { if id.starts_with("lt-") { cs2::delete_match_file(&id); } }
        if let Some(cur) = twin.or_else(|| existing.iter().find(|m| ctx::s(m, "id") == id)) {
            let mut m = cur.clone();
            m["leetify"] = leetify;
            // Match déjà analysé depuis sa démo : on garde nos stats, plus complètes. Sinon, on prend celles de Leetify.
            if m["remote"].as_bool() == Some(true) || m["stats"].is_null() {
                m["stats"] = json!({ "version": 0, "partial": true, "source": "leetify", "players": players });
                if m["map"].as_str().map(|s| s.is_empty() || s == "Match CS2").unwrap_or(true) { m["mapCode"] = json!(ctx::s(lm, "map_name")); m["map"] = json!(cs2::map_name(&ctx::s(lm, "map_name"))); }
                if m["playedAt"].is_null() { m["playedAt"] = json!(ctx::s(lm, "finished_at")); }
            }
            if cur != &m { cs2::save_match(&m); n += 1; }
            continue;
        }
        let result = match (won, lost) { (Some(a), Some(b)) if a > b => "win", (Some(a), Some(b)) if a < b => "loss", _ => "draw" };
        let m = json!({
            "id": id, "remote": true, "source": source, "map": cs2::map_name(&ctx::s(lm, "map_name")), "mapCode": ctx::s(lm, "map_name"),
            "playedAt": ctx::s(lm, "finished_at"), "roundsWon": won, "roundsLost": lost, "result": result,
            "kills": mine["k"], "deaths": mine["d"], "assists": mine["a"], "headshots": ((mine["hs"].as_f64().unwrap_or(0.0) / 100.0) * mine["k"].as_f64().unwrap_or(0.0)).round(),
            // Leetify donne parfois l'adresse de la démo chez Valve : on peut alors la récupérer comme les autres.
            "demoUrl": ctx::s(lm, "replay_url"), "expired": ctx::s(lm, "replay_url").is_empty(),
            "stats": { "version": 0, "partial": true, "source": "leetify", "players": players },
            "leetify": leetify, "addedAt": chrono::Utc::now().to_rfc3339(),
        });
        cs2::save_match(&m);
        n += 1;
    }
    if n > 0 { ctx::log(format!("Leetify : {n} match(s) ajouté(s) ou complété(s).")); }
    Ok(n)
}
