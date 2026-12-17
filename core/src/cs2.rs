//! Pipeline CS2 : codes de partage → démo → kills → stats → replay 2D/3D → tournage dans CS2.
use crate::{cs2ctl, ctx, demo, editor, ffmpeg, gsi, library, recorder, settings, stats, steam, vpk};
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use num_bigint::BigUint;
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

const TICKRATE: f64 = 64.0;
const DICT: &str = "ABCDEFGHJKLMNOPQRSTUVWXYZabcdefhijkmnopqrstuvwxyz23456789";
pub const ANALYSIS_VERSION: i64 = 3;
const REPLAY_VERSION: i64 = 4;
const STEP: i64 = 16;

fn data_dir() -> PathBuf {
    let d = ctx::data_dir().join("cs2");
    std::fs::create_dir_all(d.join("matches")).ok();
    std::fs::create_dir_all(d.join("demos")).ok();
    d
}

// ---------- Codes de partage ----------

pub fn decode_share_code(code: &str) -> (String, String, u16) {
    let clean: String = code.trim_start_matches("CSGO-").replace('-', "");
    let mut big = BigUint::from(0u32);
    for c in clean.chars().rev() {
        big = big * 57u32 + BigUint::from(DICT.find(c).unwrap_or(0) as u32);
    }
    let mut bytes = big.to_bytes_be();
    while bytes.len() < 18 { bytes.insert(0, 0); }
    let b = &bytes[bytes.len() - 18..];
    let match_id = u64::from_le_bytes(b[0..8].try_into().unwrap());
    let outcome = u64::from_le_bytes(b[8..16].try_into().unwrap());
    let token = u16::from_le_bytes(b[16..18].try_into().unwrap());
    (match_id.to_string(), outcome.to_string(), token)
}

/// Codes des matchs joués depuis le dernier connu (API Steam).
pub async fn fetch_new_share_codes() -> Result<Vec<String>> {
    let s = settings::load();
    let st = &s["steam"];
    let (key, sid, auth, mut known) = (ctx::s(st, "apiKey"), ctx::s(st, "steamId64"), ctx::s(st, "authCode"), ctx::s(st, "lastShareCode"));
    if key.is_empty() || sid.is_empty() || auth.is_empty() || known.is_empty() {
        return Err(anyhow!("Il manque la clé API Steam, ton SteamID, le code d'authentification ou un premier code de partage (Réglages → CS2)."));
    }
    let client = reqwest::Client::new();
    let mut codes = Vec::new();
    for _ in 0..30 {
        let res = client.get("https://api.steampowered.com/ICSGOPlayers_730/GetNextMatchSharingCode/v1")
            .query(&[("key", key.as_str()), ("steamid", sid.as_str()), ("steamidkey", auth.as_str()), ("knowncode", known.as_str())]).send().await?;
        match res.status().as_u16() {
            202 => break,
            403 => return Err(anyhow!("Steam refuse la clé API ou le code d'authentification.")),
            412 => return Err(anyhow!("Steam ne reconnaît pas le premier code de partage : copie le code de ton plus ancien match récent.")),
            c if !(200..300).contains(&c) => return Err(anyhow!("Steam a répondu {c}.")),
            _ => {}
        }
        let j: Value = res.json().await?;
        let next = j["result"]["nextcode"].as_str().unwrap_or("").to_string();
        if next.is_empty() || next == "n/a" { break; }
        codes.push(next.clone());
        known = next;
    }
    if !codes.is_empty() { settings::save(json!({ "steam": { "lastShareCode": known } })); }
    Ok(codes)
}

async fn download_demo(url: &str, out: &Path) -> Result<()> {
    let res = reqwest::get(url).await?;
    if !res.status().is_success() { return Err(anyhow!("Téléchargement de la démo impossible ({}).", res.status().as_u16())); }
    let tmp = out.with_extension("part");
    let mut f = std::fs::File::create(&tmp)?;
    let mut s = res.bytes_stream();
    while let Some(c) = s.next().await { f.write_all(&c?)?; }
    drop(f);
    if url.ends_with(".bz2") {
        let (t2, o2) = (tmp.clone(), out.to_path_buf());
        tokio::task::spawn_blocking(move || -> Result<()> {
            let mut dec = bzip2::read::BzDecoder::new(std::fs::File::open(&t2)?);
            std::io::copy(&mut dec, &mut std::fs::File::create(&o2)?)?;
            Ok(())
        }).await??;
        std::fs::remove_file(tmp).ok();
    } else {
        std::fs::rename(tmp, out)?;
    }
    Ok(())
}

// ---------- Analyse ----------

pub fn weapon_name(w: &str) -> String {
    let k = w.trim_start_matches("weapon_").to_lowercase();
    let m: &[(&str, &str)] = &[("ak47", "AK-47"), ("m4a1", "M4A4"), ("m4a1_silencer", "M4A1-S"), ("m4a1_silencer_off", "M4A1-S"), ("awp", "AWP"), ("deagle", "Desert Eagle"),
        ("usp_silencer", "USP-S"), ("usp_silencer_off", "USP-S"), ("hkp2000", "P2000"), ("glock", "Glock-18"), ("p250", "P250"), ("tec9", "Tec-9"),
        ("fiveseven", "Five-SeveN"), ("cz75a", "CZ75-Auto"), ("elite", "Dual Berettas"), ("revolver", "R8"), ("ssg08", "SSG 08"), ("galilar", "Galil AR"),
        ("famas", "FAMAS"), ("sg556", "SG 553"), ("aug", "AUG"), ("scar20", "SCAR-20"), ("g3sg1", "G3SG1"), ("mac10", "MAC-10"), ("mp9", "MP9"), ("mp7", "MP7"),
        ("mp5sd", "MP5-SD"), ("ump45", "UMP-45"), ("p90", "P90"), ("bizon", "PP-Bizon"), ("nova", "Nova"), ("xm1014", "XM1014"), ("mag7", "MAG-7"),
        ("sawedoff", "Sawed-Off"), ("m249", "M249"), ("negev", "Negev"), ("hegrenade", "Grenade"), ("inferno", "Molotov"), ("molotov", "Molotov"),
        ("incgrenade", "Incendiaire"), ("taser", "Zeus"), ("knife", "Couteau"), ("bayonet", "Couteau"), ("world", "Chute")];
    if let Some((_, n)) = m.iter().find(|(a, _)| *a == k) { return n.to_string(); }
    if k.starts_with("knife") { return "Couteau".into(); }
    if k.is_empty() { "?".into() } else { k.to_uppercase() }
}

pub fn map_name(m: &str) -> String {
    let k = Regex::new(r"^(de|cs|ar)_").unwrap().replace(m, "").to_string();
    match k.as_str() {
        "dust2" => "Dust II".into(), "" => "Inconnue".into(),
        _ => { let mut c = k.chars(); c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default() }
    }
}

fn team_num(v: &Value, k: &str) -> i64 {
    let s = ctx::s(v, k).to_uppercase();
    match s.as_str() { "CT" | "3" => 3, "T" | "TERRORIST" | "2" => 2, _ => ctx::n(v, k) as i64 }
}

fn tick(e: &Value) -> i64 { ctx::n(e, "tick") as i64 }
fn or_q(s: String) -> String { if s.is_empty() { "?".into() } else { s } }

pub fn analyze_demo(path: &Path, steam_id: &str) -> Result<Value> {
    let me = steam_id.to_string();
    let header = demo::header(path).unwrap_or(json!({}));
    let all = demo::events(path, &["player_death", "round_end"], &["team_num"], &["total_rounds_played"])?;
    let deaths: Vec<&Value> = all.iter().filter(|e| ctx::s(e, "event_name") == "player_death").collect();
    let round_ends: Vec<&Value> = all.iter().filter(|e| ctx::s(e, "event_name") == "round_end").collect();
    let roster = demo::player_info(path).unwrap_or_default();
    let mut my_team_at: HashMap<i64, i64> = HashMap::new();
    if let Ok(rows) = demo::ticks(path, &["team_num"], &round_ends.iter().map(|r| tick(r)).collect::<Vec<_>>(), &[me.as_str()]) {
        for r in rows { my_team_at.insert(tick(&r), ctx::n(&r, "team_num") as i64); }
    }
    let my_name = roster.iter().find(|p| ctx::s(p, "steamid") == me).map(|p| ctx::s(p, "name"))
        .or_else(|| deaths.iter().find(|d| ctx::s(d, "attacker_steamid") == me).map(|d| ctx::s(d, "attacker_name"))).unwrap_or_default();
    let round_of = |d: &Value| ctx::n(d, "total_rounds_played") as i64 + 1;
    let mut rounds: std::collections::BTreeMap<i64, (Vec<&Value>, Option<&Value>)> = Default::default();
    for d in &deaths { rounds.entry(round_of(d)).or_default().0.push(d); }
    for (i, e) in round_ends.iter().enumerate() { rounds.entry(i as i64 + 1).or_default().1 = Some(e); }
    let is_kill = |d: &Value| ctx::s(d, "attacker_steamid") == me && ctx::s(d, "user_steamid") != me;
    let kills: Vec<Value> = deaths.iter().filter(|d| is_kill(d)).map(|d| json!({
        "tick": tick(d), "round": round_of(d), "victim": or_q(ctx::s(d, "user_name")),
        "weapon": weapon_name(&ctx::s(d, "weapon")), "headshot": ctx::b(d, "headshot"), "wallbang": ctx::n(d, "penetrated") > 0.0,
        "noscope": ctx::b(d, "noscope"), "smoke": ctx::b(d, "thrusmoke"), "inair": ctx::b(d, "attackerinair"), "blind": ctx::b(d, "attackerblind"),
        "weaponRaw": ctx::s(d, "weapon")
    })).collect();
    let my_deaths = deaths.iter().filter(|d| ctx::s(d, "user_steamid") == me).count();
    let assists = deaths.iter().filter(|d| ctx::s(d, "assister_steamid") == me).count();
    let (mut won_n, mut lost_n) = (0, 0);
    let mut highlights = Vec::new();
    let mut round_list = Vec::new();
    for (round, (ds, end)) in &rounds {
        let mine_death = ds.iter().find(|x| ctx::s(x, "attacker_steamid") == me || ctx::s(x, "user_steamid") == me);
        let mut team = end.and_then(|e| my_team_at.get(&tick(e)).copied());
        if team.is_none() { if let Some(md) = mine_death { team = Some(if ctx::s(md, "attacker_steamid") == me { ctx::n(md, "attacker_team_num") } else { ctx::n(md, "user_team_num") } as i64); } }
        let won: Option<bool> = match (end, team) { (Some(e), Some(t)) if t > 0 => Some(team_num(e, "winner") == t), _ => None };
        match won { Some(true) => won_n += 1, Some(false) => lost_n += 1, None => {} }
        let mine: Vec<&&Value> = ds.iter().filter(|d| is_kill(d)).collect();
        round_list.push(json!({ "round": round, "won": won, "kills": mine.len() }));
        if mine.is_empty() { continue; }
        let mut clutch_vs = 0usize;
        if let (Some(t), Some(true)) = (team, won) {
            let (mut team_dead, mut enemy_dead) = (HashSet::new(), HashSet::new());
            for d in ds {
                if ctx::n(d, "user_team_num") as i64 == t { team_dead.insert(ctx::s(d, "user_steamid")); } else { enemy_dead.insert(ctx::s(d, "user_steamid")); }
                if clutch_vs == 0 && !team_dead.contains(&me) && team_dead.len() == 4 && 5 - enemy_dead.len().min(5) >= 2 { clutch_vs = 5 - enemy_dead.len(); }
            }
        }
        let n = mine.len();
        let heads = mine.iter().filter(|d| ctx::b(d, "headshot")).count();
        let tag = if n >= 5 { "Ace".to_string() } else if clutch_vs >= 2 { format!("Clutch 1v{clutch_vs}") } else if n >= 3 { format!("{n}K") } else if n == 2 && heads == 2 { "2 HS".into() } else { continue };
        let kind = if n >= 5 { "Aces" } else if clutch_vs >= 2 { "Clutchs" } else if n >= 3 { "Multi-kills" } else { "Headshots" };
        let mut weapons: Vec<String> = Vec::new();
        for d in &mine { let w = weapon_name(&ctx::s(d, "weapon")); if !weapons.contains(&w) { weapons.push(w); } }
        highlights.push(json!({ "id": format!("r{round}"), "round": round, "tag": tag, "kind": kind, "kills": n, "headshots": heads,
            "ticks": mine.iter().map(|d| tick(d)).collect::<Vec<_>>(), "weapon": weapons.join(", ") }));
    }
    Ok(json!({
        "analysisVersion": ANALYSIS_VERSION, "map": map_name(&ctx::s(&header, "map_name")), "playerName": my_name,
        "kills": kills.len(), "deaths": my_deaths, "assists": assists, "headshots": kills.iter().filter(|k| ctx::b(k, "headshot")).count(),
        "roundsWon": won_n, "roundsLost": lost_n, "result": if won_n > lost_n { "win" } else if won_n < lost_n { "loss" } else { "draw" },
        "rounds": round_list, "killList": kills, "highlights": highlights
    }))
}

/// Les kills choisis deviennent des passages à filmer.
fn segments_for(m: &Value, ticks: &[i64], max_seconds: f64) -> Vec<Value> {
    let mut chosen: Vec<Value> = m["killList"].as_array().cloned().unwrap_or_default().into_iter().filter(|k| ticks.contains(&tick(k))).collect();
    chosen.sort_by_key(tick);
    let mut segs: Vec<(i64, Vec<Value>, i64, i64)> = Vec::new();
    for k in chosen {
        let t = tick(&k); let r = ctx::n(&k, "round") as i64;
        if let Some(last) = segs.last_mut() {
            let span = (t - last.2) as f64 / TICKRATE + 2.0;
            if last.0 == r && span <= max_seconds { last.1.push(k); last.3 = t + 2 * 64; continue; }
        }
        segs.push((r, vec![k], (t - 4 * 64).max(0), t + 2 * 64));
    }
    let hls = m["highlights"].as_array().cloned().unwrap_or_default();
    segs.into_iter().map(|(round, kills, start, end)| {
        let n = kills.len();
        let hl = hls.iter().find(|h| ctx::n(h, "round") as i64 == round && ctx::n(h, "kills") as usize == n);
        let tag = hl.map(|h| ctx::s(h, "tag")).unwrap_or_else(|| if n > 1 { format!("{n}K") } else if ctx::b(&kills[0], "headshot") { "HS".into() } else { "Kill".into() });
        let kind = hl.map(|h| ctx::s(h, "kind")).unwrap_or_else(|| if n > 1 { "Multi-kills".into() } else { "Kills".into() });
        let mut ws: Vec<String> = Vec::new();
        for k in &kills { let w = ctx::s(k, "weapon"); if !ws.contains(&w) { ws.push(w); } }
        json!({ "round": round, "kills": kills, "startTick": start, "endTick": end, "id": format!("r{round}-{}", tick(&kills[0])), "tag": tag, "kind": kind,
            "weapon": ws.join(", "), "seconds": ((end - start) as f64 / TICKRATE).round(),
            "killOffsets": kills.iter().map(|k| ((tick(k) - start) as f64 / TICKRATE * 10.0).round() / 10.0).collect::<Vec<_>>() })
    }).collect()
}

// ---------- Matchs enregistrés ----------

pub fn list_matches() -> Vec<Value> {
    let dir = data_dir().join("matches");
    let mut v: Vec<Value> = std::fs::read_dir(dir).into_iter().flatten().flatten()
        .filter(|e| e.path().extension().map(|x| x == "json").unwrap_or(false))
        .filter_map(|e| serde_json::from_str(&std::fs::read_to_string(e.path()).ok()?).ok()).collect();
    let key = |m: &Value| { let p = ctx::s(m, "playedAt"); if p.is_empty() { ctx::s(m, "addedAt") } else { p } };
    v.sort_by(|a, b| key(b).cmp(&key(a)));
    v
}

pub fn save_match(m: &Value) {
    let f = data_dir().join("matches").join(format!("{}.json", ctx::s(m, "id")));
    std::fs::write(f, serde_json::to_string_pretty(m).unwrap_or_default()).ok();
    ctx::emit("cs2:matches:changed", json!(null));
}

pub fn delete_match_file(id: &str) {
    std::fs::remove_file(data_dir().join("matches").join(format!("{id}.json"))).ok();
}

fn find_match(id: &str) -> Result<Value> {
    list_matches().into_iter().find(|m| ctx::s(m, "id") == id).ok_or_else(|| anyhow!("Match introuvable."))
}

fn mtime_iso(p: &Path) -> String {
    std::fs::metadata(p).and_then(|m| m.modified()).map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_else(|_| ctx::now_iso())
}

pub async fn process_demo_file(path: &Path, id: Option<String>, share_code: Option<String>, played_at: Option<String>) -> Result<Value> {
    if settings::get_str(&["steam", "steamId64"]).is_empty() { auto_configure(); }
    let me = settings::get_str(&["steam", "steamId64"]);
    if me.is_empty() { return Err(anyhow!("Indique ton SteamID64 dans Matchs CS2.")); }
    ctx::log("Analyse de la démo…");
    let p = path.to_path_buf();
    let (mut a, st) = tokio::task::spawn_blocking(move || (analyze_demo(&p, &me), stats::compute(&p).ok().flatten())).await?;
    let a = a.as_mut().map_err(|e| anyhow!("{e}"))?.clone();
    let mut m = json!({
        "id": id.unwrap_or_else(|| path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()),
        "shareCode": share_code, "playedAt": played_at.unwrap_or_else(|| mtime_iso(path)), "addedAt": ctx::now_iso(),
        "demoPath": path.to_string_lossy(), "recorded": []
    });
    if let (Some(o), Value::Object(x)) = (m.as_object_mut(), a.clone()) { for (k, v) in x { o.insert(k, v); } }
    if let Some(s) = st { m["stats"] = s; }
    if !ctx::s(&a, "playerName").is_empty() && settings::get_str(&["steam", "playerName"]).is_empty() {
        settings::save(json!({ "steam": { "playerName": ctx::s(&a, "playerName") } }));
    }
    save_match(&m);
    ctx::log(format!("{} : {} kills, {} moments forts.", ctx::s(&a, "map"), ctx::n(&a, "kills"), a["highlights"].as_array().map(|h| h.len()).unwrap_or(0)));
    Ok(m)
}

static SYNCING: Lazy<Mutex<bool>> = Lazy::new(|| Mutex::new(false));

pub async fn sync_matches(quiet: bool) -> Result<Vec<Value>> {
    if *SYNCING.lock().unwrap() { return Ok(vec![]); }
    // Leetify d'abord : ses stats arrivent sans démo et sans connexion au jeu.
    if crate::leetify::has_key() { if let Err(e) = crate::leetify::sync().await { ctx::log(format!("Leetify : {e}")); } }
    if ctx::b(&settings::load()["steam"], "botIsMain") && recorder::cs2_running() {
        return Err(anyhow!("Ferme CS2 pour récupérer tes démos : avec ton compte principal, Steam te déconnecterait de la partie."));
    }
    *SYNCING.lock().unwrap() = true;
    let r = do_sync(quiet).await;
    *SYNCING.lock().unwrap() = false;
    r
}

async fn do_sync(quiet: bool) -> Result<Vec<Value>> {
    let fresh = fetch_new_share_codes().await?;
    let st = settings::load()["steam"].clone();
    // Les matchs déjà listés sans leurs infos (connexion Steam indisponible la première fois) sont redemandés.
    let all = list_matches();
    let incomplete: Vec<String> = all.iter().filter(|m| m["remote"].as_bool() == Some(true) && m.get("playedAt").map(|v| v.is_null()).unwrap_or(true) && m["expired"].as_bool() != Some(true)).map(|m| ctx::s(m, "shareCode")).filter(|c| !c.is_empty()).collect();
    let known: HashSet<String> = all.iter().filter(|m| !incomplete.contains(&ctx::s(m, "shareCode"))).map(|m| ctx::s(m, "id")).collect();
    let mut codes: Vec<String> = Vec::new();
    for c in incomplete.into_iter().chain(st["pendingCodes"].as_array().cloned().unwrap_or_default().iter().filter_map(|x| x.as_str().map(String::from)).collect::<Vec<_>>()).chain(fresh) {
        if !codes.contains(&c) && !known.contains(&decode_share_code(&c).0) { codes.push(c); }
    }
    if codes.is_empty() { if !quiet { ctx::log("Aucun nouveau match."); } settings::save(json!({ "steam": { "pendingCodes": [] } })); return Ok(vec![]); }
    // Chaque match trouvé apparaît tout de suite dans la liste ; la démo n'est téléchargée que si tu le demandes.
    let infos: Vec<(String, Result<Value>)> = if ctx::s(&st, "botRefreshToken").is_empty() {
        codes.iter().map(|c| (c.clone(), Ok(json!({})))).collect()
    } else {
        match steam::match_infos(&codes).await { Ok(v) => v, Err(e) => { ctx::log(format!("Infos des matchs indisponibles : {e}")); codes.iter().map(|c| (c.clone(), Ok(json!({})))).collect() } }
    };
    let mut added = Vec::new();
    for (code, info) in infos {
        let (match_id, _, _) = decode_share_code(&code);
        let mut m = all.iter().find(|x| ctx::s(x, "id") == match_id && x["remote"].as_bool() == Some(true)).cloned()
            .unwrap_or_else(|| json!({ "id": match_id, "shareCode": code, "remote": true, "map": "Match CS2", "addedAt": chrono::Utc::now().to_rfc3339() }));
        if let Ok(Value::Object(i)) = info { for (k, v) in i {
            if v.is_null() { continue; }
            // Les stats de Leetify (plus complètes) ne sont pas remplacées par le simple tableau de Steam.
            if k == "stats" && m["stats"]["source"].as_str() == Some("leetify") { continue; }
            m[k.as_str()] = v;
        } }
        save_match(&m);
        added.push(m);
    }
    ctx::log(format!("{} match(s) dans ta liste mis à jour.", added.len()));
    settings::save(json!({ "steam": { "pendingCodes": [] } }));
    // Puis on récupère les démos une par une pour que chaque match ait sa fiche complète (carte, stats, kills).
    // La création des clips, elle, reste à ta demande.
    if settings::load()["cs2AutoFetch"].as_bool() != Some(false) {
        // Seulement tes nouveaux matchs Steam : l'historique Leetify (jusqu'à 100 matchs, ~100 Mo chacun) se récupère à la demande.
        let todo: Vec<String> = list_matches().into_iter().filter(|m| m["remote"].as_bool() == Some(true) && m["expired"].as_bool() != Some(true) && !ctx::s(m, "shareCode").is_empty()).map(|m| ctx::s(&m, "id")).collect();
        let n = todo.len();
        for (i, id) in todo.into_iter().enumerate() {
            if recorder::cs2_running() && ctx::b(&settings::load()["steam"], "botIsMain") { ctx::log("CS2 est ouvert : la suite des téléchargements attend la prochaine vérification."); break; }
            ctx::log(format!("Récupération du match {}/{}…", i + 1, n));
            if let Err(e) = fetch_match(&id).await {
                ctx::log(format!("Match {}/{} : {e}", i + 1, n));
                // Inutile d'insister : des connexions refusées à la chaîne peuvent faire bloquer le compte par Steam.
                if e.to_string().contains("Connexion Steam impossible") { ctx::log("Récupération mise en pause : reconnecte Steam dans Réglages → Comptes."); break; }
            }
        }
    }
    Ok(added)
}

/// Télécharge et analyse la démo d'un match de la liste qui n'avait pas encore été récupéré.
pub async fn fetch_match(id: &str) -> Result<Value> {
    let m = find_match(id)?;
    let code = ctx::s(&m, "shareCode");
    let played = { let p = ctx::s(&m, "playedAt"); if p.is_empty() { None } else { Some(p) } };
    let url = { let u = ctx::s(&m, "demoUrl"); if !u.is_empty() { u } else if !code.is_empty() { steam::demo_url_for(&code).await?.0 } else { return Err(anyhow!("La démo de ce match n'est pas disponible.")); } };
    let demo = data_dir().join("demos").join(format!("{id}.dem"));
    ctx::emit("cs2:fetch", json!({ "id": id, "text": "Téléchargement de la démo…" }));
    if let Err(e) = download_demo(&url, &demo).await {
        let t = e.to_string();
        if t.contains("404") || t.contains("410") { let mut x = m.clone(); x["expired"] = json!(true); save_match(&x); return Err(anyhow!("Valve ne garde plus la démo de ce match (elles expirent après quelques semaines).")); }
        return Err(e);
    }
    ctx::emit("cs2:fetch", json!({ "id": id, "text": "Analyse de la démo…" }));
    process_demo_file(&demo, Some(id.to_string()), if code.is_empty() { None } else { Some(code) }, played).await
}

// ---------- Configuration automatique ----------

fn reg_query(key: &str, value: &str) -> String {
    #[cfg(windows)]
    {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        let sub = key.trim_start_matches("HKCU\\");
        RegKey::predef(HKEY_CURRENT_USER).open_subkey(sub).and_then(|k| k.get_value::<String, _>(value)).unwrap_or_default()
    }
    #[cfg(not(windows))]
    { let _ = (key, value); String::new() }
}

pub fn detect_steam_account() -> Option<(String, String)> {
    let steam = reg_query("HKCU\\Software\\Valve\\Steam", "SteamPath").replace('/', "\\");
    if steam.is_empty() { return None; }
    let vdf = std::fs::read_to_string(Path::new(&steam).join("config").join("loginusers.vdf")).ok()?;
    let re = Regex::new(r#""(\d{17})"\s*\{([^}]*)\}"#).unwrap();
    let name_re = Regex::new(r#"(?i)"PersonaName"\s+"([^"]*)""#).unwrap();
    let users: Vec<(String, String, bool)> = re.captures_iter(&vdf).map(|c| (c[1].to_string(), name_re.captures(&c[2]).map(|n| n[1].to_string()).unwrap_or_default(), Regex::new(r#"(?i)"MostRecent"\s+"1""#).unwrap().is_match(&c[2]))).collect();
    users.iter().find(|u| u.2).or(users.first()).map(|u| (u.0.clone(), u.1.clone()))
}

pub fn auto_configure() {
    if settings::get_str(&["steam", "steamId64"]).is_empty() {
        if let Some((id, name)) = detect_steam_account() {
            let pn = settings::get_str(&["steam", "playerName"]);
            settings::save(json!({ "steam": { "steamId64": id, "playerName": if pn.is_empty() { name.clone() } else { pn } } }));
            ctx::log(format!("Compte Steam détecté : {}.", if name.is_empty() { id } else { name }));
        }
    }
}

pub fn find_cs2() -> Result<PathBuf> {
    let mut cands: Vec<PathBuf> = Vec::new();
    let custom = settings::get_str(&["cs2Path"]);
    if !custom.is_empty() { cands.push(custom.into()); }
    let steam = reg_query("HKCU\\Software\\Valve\\Steam", "SteamPath").replace('/', "\\");
    if !steam.is_empty() {
        let mut libs = vec![steam.clone()];
        if let Ok(vdf) = std::fs::read_to_string(Path::new(&steam).join("steamapps").join("libraryfolders.vdf")) {
            for c in Regex::new(r#""path"\s+"([^"]+)""#).unwrap().captures_iter(&vdf) { libs.push(c[1].replace("\\\\", "\\")); }
        }
        for l in libs { cands.push(Path::new(&l).join("steamapps").join("common").join("Counter-Strike Global Offensive")); }
    }
    cands.into_iter().find(|c| c.join("game/bin/win64/cs2.exe").exists()).ok_or_else(|| anyhow!("CS2 introuvable. Indique son dossier dans Réglages → CS2."))
}

fn find_steam_exe() -> Result<PathBuf> {
    let exe = reg_query("HKCU\\Software\\Valve\\Steam", "SteamExe").replace('/', "\\");
    if !exe.is_empty() && Path::new(&exe).exists() { return Ok(exe.into()); }
    let dir = reg_query("HKCU\\Software\\Valve\\Steam", "SteamPath").replace('/', "\\");
    let guess = if dir.is_empty() { PathBuf::from(r"C:\Program Files (x86)\Steam\steam.exe") } else { Path::new(&dir).join("steam.exe") };
    if guess.exists() { Ok(guess) } else { Err(anyhow!("Steam introuvable : ouvre Steam puis relance le tournage.")) }
}

static SEEN: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

/// Les démos téléchargées dans CS2 (onglet Regarder) arrivent dans game/csgo/replays.
pub async fn import_replays() -> Vec<Value> {
    let Ok(root) = find_cs2() else { return vec![] };
    let dir = root.join("game/csgo/replays");
    let known: HashSet<String> = list_matches().iter().map(|m| ctx::s(m, "demoPath")).collect();
    let mut added = Vec::new();
    for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.extension().map(|x| x != "dem").unwrap_or(true) { continue; }
        let full = p.to_string_lossy().to_string();
        if known.contains(&full) || !SEEN.lock().unwrap().insert(full.clone()) { continue; }
        match process_demo_file(&p, None, None, None).await { Ok(m) => added.push(m), Err(e) => ctx::log(format!("Démo {} ignorée : {e}", p.file_name().unwrap_or_default().to_string_lossy())) }
    }
    added
}

/// Les matchs analysés par une ancienne version sont refaits.
pub async fn upgrade_old_matches() {
    let me = settings::get_str(&["steam", "steamId64"]);
    if me.is_empty() { return; }
    for m in list_matches() {
        if m["remote"].as_bool() == Some(true) { continue; }
        let demo = PathBuf::from(ctx::s(&m, "demoPath"));
        if !demo.exists() { continue; }
        let old = (ctx::n(&m, "analysisVersion") as i64).max(1) < ANALYSIS_VERSION;
        if !old && (m["stats"]["version"].as_i64().unwrap_or(0) >= stats::STATS_VERSION || m["stats"].is_null() && m.get("stats").is_some()) { continue; }
        let me2 = me.clone();
        let res = tokio::task::spawn_blocking(move || -> Result<Value> {
            let mut next = m.clone();
            if old { if let Value::Object(a) = analyze_demo(&demo, &me2)? { for (k, v) in a { next[k.as_str()] = v; } } }
            next["stats"] = stats::compute(&demo)?.unwrap_or(Value::Null);
            Ok(next)
        }).await;
        if let Ok(Ok(next)) = res { save_match(&next); }
    }
}

pub fn start_auto() {
    recorder::tauri_free_spawn(async {
        auto_configure();
        upgrade_old_matches().await;
        import_replays().await;
        // Surveille le dossier des démos de CS2.
        loop {
            tokio::time::sleep(Duration::from_secs(20)).await;
            if !import_replays().await.is_empty() { ctx::emit("cs2:matches:changed", json!(null)); }
        }
    });
    recorder::tauri_free_spawn(async {
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            let st = settings::load()["steam"].clone();
            if ["apiKey", "steamId64", "authCode", "lastShareCode"].iter().all(|k| !ctx::s(&st, k).is_empty()) { let _ = sync_matches(true).await; }
            tokio::time::sleep(Duration::from_secs(30 * 60)).await;
        }
    });
}

// ---------- Rangs ----------

fn ranks_file() -> PathBuf { data_dir().join("ranks.json") }
pub fn load_ranks() -> Value { std::fs::read_to_string(ranks_file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(json!({ "history": [] })) }
pub fn save_ranks(list: &[(u32, u32, u32)]) {
    let mut r = load_ranks();
    let mut changed = false;
    for (kind, rank, wins) in list {
        let t = match kind { 6 => "competitive", 7 => "wingman", 11 => "premier", _ => continue };
        if *rank == 0 { continue; }
        r[t] = json!({ "rank": rank, "wins": wins });
        if t == "premier" {
            let hist = r["history"].as_array_mut();
            if let Some(h) = hist { if h.last().map(|l| ctx::n(l, "rating") as u32 != *rank).unwrap_or(true) { h.push(json!({ "at": ctx::now_iso(), "rating": rank })); } }
        }
        changed = true;
    }
    if !changed { return; }
    r["updatedAt"] = json!(ctx::now_iso());
    std::fs::write(ranks_file(), serde_json::to_string_pretty(&r).unwrap_or_default()).ok();
    ctx::emit("cs2:ranks", r);
}

// ---------- Cartes, icônes, 3D ----------

pub fn with_map_images(list: Vec<Value>) -> Vec<Value> {
    let root = find_cs2().ok();
    list.into_iter().map(|mut m| { let img = vpk::map_image(&ctx::s(&m, "map"), root.as_deref()); m["mapImage"] = json!(img.map(|p| p.to_string_lossy().to_string())); m }).collect()
}
pub fn kill_icons() -> Result<Value> { vpk::icons(find_cs2().ok().as_deref()) }

pub fn forget_file(file: &str) {
    for mut m in list_matches() {
        let rec: Vec<Value> = m["recorded"].as_array().cloned().unwrap_or_default();
        let kept: Vec<Value> = rec.iter().filter(|r| ctx::s(r, "file") != file).cloned().collect();
        if kept.len() != rec.len() || ctx::s(&m, "movie") == file {
            m["recorded"] = json!(kept);
            if ctx::s(&m, "movie") == file { m["movie"] = Value::Null; }
            save_match(&m);
        }
    }
}

// ---------- Replay 2D / 3D ----------

pub async fn replay_data(match_id: &str) -> Result<Value> {
    let m = find_match(match_id)?;
    let dir = data_dir().join("replays");
    std::fs::create_dir_all(&dir)?;
    let cache = dir.join(format!("{}.json", ctx::s(&m, "id")));
    let root = find_cs2().ok();
    if let Some(c) = std::fs::read_to_string(&cache).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        if ctx::n(&c, "version") as i64 == REPLAY_VERSION {
            let mut c = c;
            let code = { let x = ctx::s(&c, "mapCode"); if x.is_empty() { ctx::s(&m, "map") } else { x } };
            c["radar"] = json!(vpk::radar(&code, root.as_deref()));
            return Ok(c);
        }
    }
    let demo = PathBuf::from(ctx::s(&m, "demoPath"));
    if !demo.exists() { return Err(anyhow!("La démo de ce match a été supprimée : impossible de le revoir.")); }
    ctx::log(format!("Préparation du replay de {}…", ctx::s(&m, "map")));
    let me = settings::get_str(&["steam", "steamId64"]);
    let m2 = m.clone();
    let mut out = tokio::task::spawn_blocking(move || build_replay(&demo, &m2, &me)).await??;
    std::fs::write(&cache, out.to_string())?;
    let code = ctx::s(&out, "mapCode");
    out["radar"] = json!(vpk::radar(&code, root.as_deref()));
    Ok(out)
}

pub fn build_replay(f: &Path, m: &Value, me: &str) -> Result<Value> {
    let header = demo::header(f).unwrap_or(json!({}));
    let nades_map: HashMap<&str, &str> = HashMap::from([("smokegrenade_detonate", "smoke"), ("inferno_startburn", "fire"), ("flashbang_detonate", "flash"), ("hegrenade_detonate", "he")]);
    let mut names = vec!["round_freeze_end", "round_end", "round_start", "player_death", "bomb_planted", "bomb_defused", "bomb_exploded", "smokegrenade_expired", "inferno_expire", "player_blind"];
    names.extend(nades_map.keys());
    let all = demo::events(f, &names, &["X", "Y"], &[])?;
    let of = |n: &str| all.iter().filter(|e| ctx::s(e, "event_name") == n).collect::<Vec<_>>();
    let (freeze, ends, starts) = (of("round_freeze_end"), of("round_end"), of("round_start"));
    if ends.is_empty() { return Err(anyhow!("Cette démo ne contient aucune manche.")); }
    let first = (freeze.first().map(|e| tick(e)).unwrap_or(tick(ends[0])) - 64 * 10).max(0);
    let last = tick(ends[ends.len() - 1]) + 64 * 4;
    let ticks: Vec<i64> = (first..=last).step_by(STEP as usize).collect();
    let rows = demo::ticks(f, &["X", "Y", "Z", "yaw", "health", "team_num", "is_alive"], &ticks, &[])?;
    let mut players: Vec<Value> = Vec::new();
    let mut idx: HashMap<String, usize> = HashMap::new();
    for r in &rows {
        let id = ctx::s(r, "steamid");
        if !idx.contains_key(&id) && ctx::n(r, "team_num") >= 2.0 { idx.insert(id.clone(), players.len()); players.push(json!({ "id": id, "name": or_q(ctx::s(r, "name")) })); }
    }
    let mut by_tick: HashMap<i64, Vec<Value>> = HashMap::new();
    for r in &rows {
        let Some(&i) = idx.get(&ctx::s(r, "steamid")) else { continue };
        let slot = by_tick.entry(tick(r)).or_insert_with(|| vec![json!(0); players.len()]);
        let alive = ctx::b(r, "is_alive") && ctx::n(r, "health") > 0.0;
        slot[i] = json!([ctx::n(r, "X").round(), ctx::n(r, "Y").round(), ctx::n(r, "yaw").round(), if alive { ctx::n(r, "health") } else { 0.0 }, ctx::n(r, "team_num"), ctx::n(r, "Z").round()]);
    }
    let frames: Vec<Value> = ticks.iter().map(|t| json!(by_tick.remove(t).unwrap_or_default())).collect();
    let sid = |v: &str| idx.get(v).copied();
    let kills: Vec<Value> = of("player_death").iter().filter(|d| sid(&ctx::s(d, "user_steamid")).is_some()).map(|d| json!({
        "t": tick(d), "a": sid(&ctx::s(d, "attacker_steamid")).map(|x| x as i64).unwrap_or(-1), "v": sid(&ctx::s(d, "user_steamid")),
        "w": weapon_name(&ctx::s(d, "weapon")), "wr": ctx::s(d, "weapon"), "hs": ctx::b(d, "headshot"), "wall": ctx::n(d, "penetrated") > 0.0,
        "smoke": ctx::b(d, "thrusmoke"), "air": ctx::b(d, "attackerinair"), "blind": ctx::b(d, "attackerblind"), "ns": ctx::b(d, "noscope"),
        "as": sid(&ctx::s(d, "assister_steamid")).map(|x| x as i64).unwrap_or(-1), "fa": ctx::b(d, "assistedflash")
    })).collect();
    let ends_of: HashMap<&str, &str> = HashMap::from([("smokegrenade_detonate", "smokegrenade_expired"), ("inferno_startburn", "inferno_expire")]);
    let nades: Vec<Value> = all.iter().filter(|e| nades_map.contains_key(ctx::s(e, "event_name").as_str()) && e.get("x").map(|x| !x.is_null()).unwrap_or(false)).map(|e| {
        let name = ctx::s(e, "event_name");
        let end = ends_of.get(name.as_str()).and_then(|en| all.iter().find(|x| ctx::s(x, "event_name") == *en && ctx::s(x, "entityid") == ctx::s(e, "entityid") && tick(x) > tick(e)));
        json!({ "t": tick(e), "end": end.map(tick), "type": nades_map[name.as_str()], "x": ctx::n(e, "x").round(), "y": ctx::n(e, "y").round(), "z": ctx::n(e, "z").round() })
    }).collect();
    let blinds: Vec<Value> = of("player_blind").iter().filter(|e| sid(&ctx::s(e, "user_steamid")).is_some() && ctx::n(e, "blind_duration") > 0.3)
        .map(|e| json!({ "t": tick(e), "v": sid(&ctx::s(e, "user_steamid")), "d": (ctx::n(e, "blind_duration") * 10.0).round() / 10.0 })).collect();
    let thrown: HashMap<&str, &str> = HashMap::from([("CSmokeGrenadeProjectile", "smoke"), ("CMolotovProjectile", "fire"), ("CFlashbangProjectile", "flash"), ("CHEGrenadeProjectile", "he"), ("CDecoyProjectile", "decoy")]);
    let mut throws: Vec<Value> = Vec::new();
    let mut cur: HashMap<String, usize> = HashMap::new();
    if let Ok(gs) = demo::grenades(f) {
        for g in gs {
            let Some(ty) = thrown.get(ctx::s(&g, "grenade_type").as_str()) else { continue };
            if g.get("x").map(|x| x.is_null()).unwrap_or(true) { continue; }
            let ent = ctx::s(&g, "grenade_entity_id");
            let t = tick(&g);
            let fresh = cur.get(&ent).map(|&i| t - ctx::n(&throws[i], "t1") as i64 > 32).unwrap_or(true);
            if fresh {
                cur.insert(ent.clone(), throws.len());
                throws.push(json!({ "type": ty, "p": sid(&ctx::s(&g, "steamid")).map(|x| x as i64).unwrap_or(-1), "t0": t, "t1": t, "pts": [] }));
            }
            let tr = &mut throws[cur[&ent]];
            let empty = tr["pts"].as_array().map(|a| a.is_empty()).unwrap_or(true);
            if t - ctx::n(tr, "t1") as i64 >= 4 || empty {
                tr["pts"].as_array_mut().unwrap().push(json!([ctx::n(&g, "x").round(), ctx::n(&g, "y").round(), ctx::n(&g, "z").round()]));
                tr["t1"] = json!(t);
            }
        }
    }
    for tr in throws.iter_mut() {
        let n = tr["pts"].as_array().map(|a| a.len()).unwrap_or(0);
        tr["step"] = json!(if n > 1 { (ctx::n(tr, "t1") - ctx::n(tr, "t0")) / (n - 1) as f64 } else { 4.0 });
    }
    let bomb: Vec<Value> = all.iter().filter(|e| matches!(ctx::s(e, "event_name").as_str(), "bomb_planted" | "bomb_defused" | "bomb_exploded"))
        .map(|e| json!({ "t": tick(e), "type": ctx::s(e, "event_name").replace("bomb_", ""), "x": ctx::n(e, "user_X").round(), "y": ctx::n(e, "user_Y").round() })).collect();
    let rounds: Vec<Value> = ends.iter().enumerate().map(|(i, e)| {
        let prev = if i > 0 { tick(ends[i - 1]) } else { first };
        let start = starts.iter().find(|s| tick(s) >= prev && tick(s) < tick(e)).map(|s| tick(s)).unwrap_or(prev);
        let live = freeze.iter().find(|s| tick(s) >= prev && tick(s) < tick(e)).map(|s| tick(s)).unwrap_or(start);
        json!({ "n": i + 1, "start": start, "live": live, "end": tick(e) + 64 * 3, "winner": if team_num(e, "winner") == 3 { 3 } else { 2 } })
    }).collect();
    let map_code = { let c = ctx::s(&header, "map_name"); if c.is_empty() { ctx::s(m, "map") } else { c } };
    Ok(json!({ "version": REPLAY_VERSION, "matchId": ctx::s(m, "id"), "map": ctx::s(m, "map"), "mapCode": map_code, "tickrate": 64, "first": first, "step": STEP,
        "me": idx.get(me).map(|x| *x as i64).unwrap_or(-1), "players": players, "frames": frames, "kills": kills, "nades": nades, "blinds": blinds,
        "throws": throws, "bomb": bomb, "rounds": rounds }))
}

// ---------- Rejeu dans CS2 (fichier d'ordres + touche, voir cs2ctl) ----------

fn account_id(steam64: &str) -> String { steam64.parse::<u64>().map(|v| (v - 76561197960265728u64).to_string()).unwrap_or_default() }

/// Dernières lignes du journal de CS2 (lancé avec -condebug) qui parlent de démo, pour expliquer un échec.
fn console_demo_error(csgo: &Path, from: u64) -> Option<String> {
    let t = std::fs::read(csgo.join("console.log")).ok()?;
    let t = String::from_utf8_lossy(&t[(from as usize).min(t.len())..]).to_string();
    t.lines().rev().find(|l| { let l = l.to_lowercase(); l.contains("demo") && (l.contains("fail") || l.contains("error") || l.contains("couldn't") || l.contains("unable") || l.contains("version")) })
        .map(|l| l.trim().to_string())
}

/// Copie la démo dans CS2, ouvre le jeu dessus et attend qu'elle soit chargée.
async fn open_demo(m: &Value, root: &Path, why: &str, reuse: bool) -> Result<cs2ctl::Ctl> {
    let id = ctx::s(m, "id");
    let csgo = root.join("game/csgo");
    let dest = csgo.join("fragbox");
    std::fs::create_dir_all(&dest)?;
    let target = dest.join(format!("{id}.dem"));
    let src = ctx::s(m, "demoPath");
    let same = std::fs::metadata(&target).ok().zip(std::fs::metadata(&src).ok()).map(|(a, b)| a.len() == b.len()).unwrap_or(false);
    if !same { std::fs::copy(&src, &target)?; }
    let ctl = cs2ctl::Ctl::new(&csgo)?;
    ctl.write_boot(&format!("fragbox/{id}"))?;
    let log_start = std::fs::metadata(csgo.join("console.log")).map(|x| x.len()).unwrap_or(0);
    let launched = std::time::Instant::now();
    let already = recorder::cs2_running();
    if already {
        ctx::log("CS2 est déjà ouvert : essai de chargement de la démo…");
        ctl.send(&["exec fragbox_boot"]).await.ok();
    } else {
        let steam = find_steam_exe()?;
        ctx::log(format!("Ouverture de CS2 via Steam{}…", if why.is_empty() { String::new() } else { format!(" ({why})") }));
        std::process::Command::new(steam).args(["-applaunch", "730", "-novid", "-condebug", "+exec", cs2ctl::BOOT_CFG]).spawn()?;
    }
    // On attend que CS2 envoie l'état de la démo (carte chargée) ; sans nouvelles, on continue après un délai raisonnable.
    let mut window_since: Option<std::time::Instant> = None;
    loop {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if launched.elapsed() > Duration::from_secs(4) {
            if let Some(st) = gsi::last_state(Duration::from_secs(3)) {
                if !ctx::s(&st["map"], "name").is_empty() { break; }
            }
        }
        if already && !reuse && launched.elapsed() > Duration::from_secs(20) {
            return Err(anyhow!("CS2 était déjà ouvert et n'a pas chargé la démo. Ferme CS2, puis relance : Fragbox l'ouvrira lui-même. (Ou utilise « Créer mes clips », sans CS2.)"));
        }
        if cs2ctl::window_open() { window_since.get_or_insert_with(std::time::Instant::now); }
        if let Some(e) = console_demo_error(&csgo, log_start) { return Err(anyhow!("CS2 n'a pas pu lire la démo : {e}")); }
        if window_since.map(|w| w.elapsed() > Duration::from_secs(75)).unwrap_or(false) {
            ctx::log("CS2 ne confirme pas le chargement de la démo : on continue quand même.");
            break;
        }
        if launched.elapsed() > Duration::from_secs(240) { return Err(anyhow!("CS2 ne s'est pas ouvert à temps. Vérifie que Steam est connecté, puis relance.")); }
    }
    tokio::time::sleep(Duration::from_secs(4)).await;
    cs2ctl::focus();
    ctx::log("Démo chargée dans CS2.");
    Ok(ctl)
}

/// Fait suivre ton joueur à la caméra, et vérifie avec l'état envoyé par CS2 quand c'est possible.
async fn follow_me(ctl: &cs2ctl::Ctl, me64: &str, name: &str) {
    let acc = account_id(me64);
    for attempt in 0..3 {
        let mut cmds = vec![format!("spec_player_by_accountid {acc}")];
        if attempt > 0 && !name.is_empty() { cmds.push(format!("spec_player \"{}\"", name.replace('"', ""))); }
        cmds.push("spec_mode 4".into());
        let refs: Vec<&str> = cmds.iter().map(|s| s.as_str()).collect();
        ctl.send(&refs).await.ok();
        tokio::time::sleep(Duration::from_millis(700)).await;
        match gsi::last_state(Duration::from_secs(2)) {
            Some(st) if ctx::s(&st["player"], "steamid") == me64 => return,
            Some(_) => continue,
            None => return, // pas d'état pendant les démos sur ce PC : on fait confiance à la commande
        }
    }
    ctx::log("La caméra n'a pas pu confirmer qu'elle te suit : vérifie le clip.");
}

pub async fn watch_demo(match_id: &str) -> Result<bool> {
    let m = find_match(match_id)?;
    if !Path::new(&ctx::s(&m, "demoPath")).exists() { return Err(anyhow!("La démo de ce match a été supprimée : impossible de le revoir.")); }
    let root = find_cs2()?;
    let ctl = open_demo(&m, &root, "revoir le match", false).await?;
    let me = settings::get_str(&["steam", "steamId64"]);
    if !me.is_empty() { follow_me(&ctl, &me, &ctx::s(&m, "playerName")).await; }
    Ok(true)
}

/// Filme dans CS2 les kills choisis : un clip par passage, et en option la vidéo du match.
pub async fn record_kills(match_id: &str, ticks: Vec<i64>, combine: bool) -> Result<Value> {
    gsi::FILMING.store(true, std::sync::atomic::Ordering::Relaxed);
    struct Reset;
    impl Drop for Reset { fn drop(&mut self) { gsi::FILMING.store(false, std::sync::atomic::Ordering::Relaxed); } }
    let _reset = Reset;
    let (v, ctl) = film_match(match_id, ticks, combine, false).await?;
    ctl.cleanup().await;
    Ok(v)
}

/// File de tournage : filme plusieurs matchs à la suite dans une seule ouverture de CS2,
/// lancée uniquement quand tu cliques. `close_after` ferme CS2 à la fin.
pub async fn record_queue(items: Vec<(String, Vec<i64>)>, close_after: bool) -> Result<Value> {
    if items.is_empty() { return Err(anyhow!("La file de tournage est vide.")); }
    gsi::FILMING.store(true, std::sync::atomic::Ordering::Relaxed);
    struct Reset;
    impl Drop for Reset { fn drop(&mut self) { gsi::FILMING.store(false, std::sync::atomic::Ordering::Relaxed); } }
    let _reset = Reset;
    let mut done: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    let mut ctl: Option<cs2ctl::Ctl> = None;
    let total = items.len();
    for (i, (id, ticks)) in items.into_iter().enumerate() {
        ctx::log(format!("File de tournage : match {} sur {total}…", i + 1));
        match film_match(&id, ticks, false, i > 0).await {
            Ok((v, c)) => { done.push(json!({ "id": id, "files": v["files"] })); ctl = Some(c); }
            Err(e) => { ctx::log(format!("Match {id} ignoré : {e}")); errors.push(json!({ "id": id, "error": e.to_string() })); }
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    if let Some(c) = &ctl {
        c.cleanup().await;
        if close_after { let _ = c.send(&["quit"]).await; ctx::log("CS2 fermé."); }
    }
    let n: usize = done.iter().map(|d| d["files"].as_array().map(|a| a.len()).unwrap_or(0)).sum();
    ctx::log(format!("File de tournage terminée : {n} clip(s) dans ta bibliothèque."));
    Ok(json!({ "done": done, "errors": errors, "clips": n }))
}

/// Filme un match dans CS2 et rend la session ouverte (pour enchaîner d'autres matchs ou tout remettre en place).
async fn film_match(match_id: &str, ticks: Vec<i64>, combine: bool, reuse: bool) -> Result<(Value, cs2ctl::Ctl)> {
    let mut m = find_match(match_id)?;
    if !Path::new(&ctx::s(&m, "demoPath")).exists() { return Err(anyhow!("La démo de ce match a été supprimée.")); }
    let s = settings::load();
    let segs = segments_for(&m, &ticks, ctx::n(&s, "bufferSeconds").max(10.0));
    if segs.is_empty() { return Err(anyhow!("Choisis au moins un kill.")); }
    if cs2_exclusive_fullscreen() {
        return Err(anyhow!("CS2 est en « Plein écran » : Windows ne peut pas le filmer. Dans CS2 → Paramètres → Vidéo, choisis « Plein écran fenêtré », puis relance."));
    }
    let root = find_cs2()?;
    let ctl = open_demo(&m, &root, &format!("{} passage{} à filmer", segs.len(), if segs.len() > 1 { "s" } else { "" }), reuse).await?;
    recorder::start().await;
    ctl.send(&["cl_draw_only_deathnotices 1", "demo_timescale 1"]).await?;
    let me64 = ctx::s(&s["steam"], "steamId64");
    let name = { let n = ctx::s(&m, "playerName"); if n.is_empty() { ctx::s(&s["steam"], "playerName") } else { n } };
    let mut files: Vec<String> = Vec::new();
    let mut failure: Option<String> = None;
    for (i, h) in segs.iter().enumerate() {
        ctx::log(format!("Passage {} sur {} : manche {}, {}…", i + 1, segs.len(), ctx::n(h, "round"), ctx::s(h, "tag")));
        if let Err(e) = ctl.send(&["demo_pause", &format!("demo_gototick {}", ctx::n(h, "startTick") as i64)]).await { failure = Some(e.to_string()); break; }
        tokio::time::sleep(Duration::from_secs(3)).await;
        follow_me(&ctl, &me64, &name).await;
        ctl.send(&["demo_resume"]).await.ok();
        let secs = ctx::n(h, "seconds");
        tokio::time::sleep(Duration::from_millis((secs * 1000.0) as u64 + 800)).await;
        ctl.send(&["demo_pause"]).await.ok();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let kills = h["kills"].as_array().cloned().unwrap_or_default();
        let meta = json!({ "game": "Counter-Strike 2", "title": format!("{} en manche {}", ctx::s(h, "tag"), ctx::n(h, "round")), "map": ctx::s(&m, "map"),
            "weapon": ctx::s(h, "weapon"), "tag": ctx::s(h, "tag"), "kind": ctx::s(h, "kind"), "kills": kills.len(),
            "headshots": kills.iter().filter(|k| ctx::b(k, "headshot")).count(), "killOffsets": h["killOffsets"], "matchId": ctx::s(&m, "id") });
        match recorder::save_clip(Some(secs), "démo", meta).await {
            Ok(file) => {
                files.push(file.clone());
                let rec = json!({ "id": ctx::s(h, "id"), "round": h["round"], "tag": ctx::s(h, "tag"), "ticks": kills.iter().map(tick).collect::<Vec<_>>(), "killOffsets": h["killOffsets"], "file": file });
                if let Some(a) = m["recorded"].as_array_mut() { a.push(rec); } else { m["recorded"] = json!([rec]); }
                save_match(&m);
            }
            Err(e) => ctx::log(format!("Clip raté : {e}")),
        }
    }
    ctl.send(&["disconnect"]).await.ok();
    if let Some(e) = failure { if files.is_empty() { return Err(anyhow!(e)); } ctx::log(format!("Arrêt avant la fin : {e}")); }
    let mut movie: Option<String> = None;
    if combine && files.len() > 1 {
        ctx::log("Montage de la vidéo du match…");
        let date = chrono::DateTime::parse_from_rfc3339(&ctx::s(&m, "playedAt")).map(|d| d.format("%d/%m").to_string()).unwrap_or_default();
        movie = Some(editor::frag_movie(&json!({ "files": files, "title": format!("{}, {date}", ctx::s(&m, "map")) }), &recorder::encoder(), |_| {}).await?);
    }
    if let Some(mv) = &movie { m["movie"] = json!(mv); save_match(&m); }
    if !ctx::b(&s, "keepDemos") {
        std::fs::remove_file(ctx::s(&m, "demoPath")).ok();
        std::fs::remove_file(root.join("game/csgo/fragbox").join(format!("{}.dem", ctx::s(&m, "id")))).ok();
        m["demoPath"] = Value::Null; save_match(&m);
    }
    ctx::log(if movie.is_some() { "Terminé : la vidéo du match est dans Frag movies, les clips dans ta bibliothèque." } else { "Terminé : les clips sont dans ta bibliothèque." });
    Ok((json!({ "files": files, "movie": movie }), ctl))
}

/// Ajoute une démo choisie à la main.
pub async fn import_demo(path: &Path) -> Result<Value> {
    let dest = data_dir().join("demos").join(path.file_name().unwrap_or_default());
    if dest != path { std::fs::copy(path, &dest)?; }
    process_demo_file(&dest, None, None, None).await
}

pub fn _unused() { let _ = (ffmpeg::path(), library::movies_dir()); }

/// CS2 en plein écran exclusif : la capture d'écran de Windows ne voit qu'une image figée (souvent l'écran titre).
/// Renvoie vrai si c'est le cas pour ton compte, pour prévenir et proposer de passer en plein écran fenêtré.
pub fn cs2_exclusive_fullscreen() -> bool {
    let steam = reg_query("HKCU\\Software\\Valve\\Steam", "SteamPath").replace('/', "\\");
    let sid: u64 = settings::get_str(&["steam", "steamId64"]).parse().unwrap_or(0);
    if steam.is_empty() || sid == 0 { return false; }
    let f = PathBuf::from(steam).join("userdata").join((sid - 76561197960265728).to_string()).join("730/local/cfg/cs2_video.txt");
    std::fs::read_to_string(f).map(|t| t.lines().any(|l| { let l = l.trim(); l.starts_with("\"setting.fullscreen\"") && l.ends_with("\"1\"") })).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_share_code() {
        let (id, outcome, token) = decode_share_code("CSGO-GADqf-jjyJ8-cSP2r-smZRo-TO2xK");
        assert_eq!(id, "3230642215713767580");
        assert_eq!(outcome, "3230647599455273103");
        assert_eq!(token, 55788);
    }

    #[test]
    fn pretty_map_names() {
        assert_eq!(map_name("de_dust2"), "Dust II");
        assert_eq!(map_name("de_nuke"), "Nuke");
        assert_eq!(map_name("cs_office"), "Office");
        assert_eq!(map_name(""), "Inconnue");
    }

    #[test]
    fn account_id_from_steam64() {
        assert_eq!(account_id("76561199210978942"), "1250713214");
        assert_eq!(account_id("abc"), "");
    }
}
