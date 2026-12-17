//! Steam en Rust : connexion par QR code (appli Steam du téléphone) et coordinateur de CS2,
//! pour obtenir l'adresse des démos et tes rangs.
use crate::{cs2, ctx, settings};
use anyhow::{anyhow, Result};
use base64::Engine;
use bytes::{Buf, BytesMut};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::fmt::Debug;
use std::io::Write;
use std::sync::Mutex;
use std::time::Duration;
use steam_vent::message::{EncodableMessage, MalformedBody};
use steam_vent::{Connection, ConnectionTrait, GameCoordinator, NetMessage, NetMessageHeader, ServerList};
use steam_vent_proto::csgo::cstrike15_gcmessages::{
    CMsgGCCStrike15_v2_ClientRequestPlayersProfile, CMsgGCCStrike15_v2_MatchList, CMsgGCCStrike15_v2_MatchListRequestFullGameInfo,
    CMsgGCCStrike15_v2_MatchmakingGC2ClientHello, CMsgGCCStrike15_v2_PlayersProfile, ECsgoGCMsg, PlayerRankingInfo,
};
use steam_vent_proto::csgo::gcsdk_gcmessages::CMsgClientHello;
use steam_vent_proto::csgo::GCHandshake;
use steam_vent_proto_common::protobuf::Message;

const API: &str = "https://api.steampowered.com/IAuthenticationService";

// ---------- Messages du coordinateur sans « kind » fourni par la bibliothèque ----------

macro_rules! gc_msg {
    ($name:ident, $inner:ty, $kind:ident) => {
        #[derive(Debug)]
        struct $name($inner);
        impl EncodableMessage for $name {
            fn read_body(data: BytesMut, _h: &NetMessageHeader) -> Result<Self, MalformedBody> {
                <$inner>::parse_from_reader(&mut data.reader()).map($name).map_err(|e| MalformedBody::new(ECsgoGCMsg::$kind, e))
            }
            fn write_body<W: Write>(&self, mut w: W) -> Result<(), std::io::Error> {
                self.0.write_to_writer(&mut w).map_err(std::io::Error::other)
            }
            fn encode_size(&self) -> usize { self.0.compute_size() as usize }
        }
        impl NetMessage for $name {
            type KindEnum = ECsgoGCMsg;
            const KIND: Self::KindEnum = ECsgoGCMsg::$kind;
            const IS_PROTOBUF: bool = true;
        }
    };
}
gc_msg!(RequestGame, CMsgGCCStrike15_v2_MatchListRequestFullGameInfo, k_EMsgGCCStrike15_v2_MatchListRequestFullGameInfo);
gc_msg!(MatchList, CMsgGCCStrike15_v2_MatchList, k_EMsgGCCStrike15_v2_MatchList);
gc_msg!(RequestProfile, CMsgGCCStrike15_v2_ClientRequestPlayersProfile, k_EMsgGCCStrike15_v2_ClientRequestPlayersProfile);
gc_msg!(PlayersProfile, CMsgGCCStrike15_v2_PlayersProfile, k_EMsgGCCStrike15_v2_PlayersProfile);
gc_msg!(ClientHello, CMsgGCCStrike15_v2_MatchmakingGC2ClientHello, k_EMsgGCCStrike15_v2_MatchmakingGC2ClientHello);

// ---------- Connexion par QR code ----------

static QR_RUN: Lazy<Mutex<u64>> = Lazy::new(|| Mutex::new(0));

fn steamid_from_jwt(token: &str) -> String {
    token.split('.').nth(1)
        .and_then(|p| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(p.trim_end_matches('=')).ok())
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .map(|v| ctx::s(&v, "sub")).unwrap_or_default()
}

/// Démarre une connexion par QR code ; renvoie l'image à afficher. L'avancement arrive par l'événement « cs2:qr ».
pub async fn qr_start() -> Result<Value> {
    let client = reqwest::Client::new();
    let r: Value = client.post(format!("{API}/BeginAuthSessionViaQR/v1"))
        .form(&[("device_friendly_name", "Fragbox"), ("platform_type", "1")]).send().await?.json().await?;
    let resp = &r["response"];
    let (client_id, request_id, url) = (ctx::s(resp, "client_id"), ctx::s(resp, "request_id"), ctx::s(resp, "challenge_url"));
    if client_id.is_empty() || url.is_empty() { return Err(anyhow!("Steam n'a pas répondu à la demande de QR code.")); }
    let interval = resp["interval"].as_f64().unwrap_or(5.0).max(1.0);
    let run = { let mut g = QR_RUN.lock().unwrap(); *g += 1; *g };
    let image = qr_image(&url)?;
    tokio::spawn(async move {
        let mut client_id = client_id;
        let started = std::time::Instant::now();
        let mut scanned = false;
        loop {
            tokio::time::sleep(Duration::from_secs_f64(interval)).await;
            if *QR_RUN.lock().unwrap() != run { return; }
            if started.elapsed() > Duration::from_secs(180) { ctx::emit("cs2:qr", json!({ "status": "expired" })); return; }
            let res = client.post(format!("{API}/PollAuthSessionStatus/v1")).form(&[("client_id", client_id.as_str()), ("request_id", request_id.as_str())]).send().await;
            let Ok(res) = res else { continue };
            let Ok(j) = res.json::<Value>().await else { continue };
            let p = &j["response"];
            let next = ctx::s(p, "new_client_id");
            if !next.is_empty() { client_id = next; }
            if ctx::b(p, "had_remote_interaction") && !scanned { scanned = true; ctx::emit("cs2:qr", json!({ "status": "scanned" })); }
            let refresh = ctx::s(p, "refresh_token");
            if !refresh.is_empty() {
                let account = ctx::s(p, "account_name");
                let sid = steamid_from_jwt(&refresh);
                let me = settings::get_str(&["steam", "steamId64"]);
                let is_main = me.is_empty() || me == sid;
                settings::save(json!({ "steam": { "botRefreshToken": refresh, "botUser": account, "botIsMain": is_main } }));
                if me.is_empty() && !sid.is_empty() { settings::save(json!({ "steam": { "steamId64": sid } })); }
                ctx::emit("cs2:qr", json!({ "status": "done", "account": account, "isMain": is_main }));
                ctx::log(format!("Compte Steam {account} connecté."));
                tokio::spawn(async { if let Err(e) = cs2::sync_matches(false).await { ctx::log(e.to_string()); } let _ = refresh_ranks().await; });
                return;
            }
        }
    });
    Ok(json!({ "image": image }))
}

pub fn qr_cancel() { *QR_RUN.lock().unwrap() += 1; }

fn qr_image(url: &str) -> Result<String> {
    let code = qrcode::QrCode::new(url.as_bytes())?;
    let svg = code.render::<qrcode::render::svg::Color>().min_dimensions(280, 280).quiet_zone(true)
        .dark_color(qrcode::render::svg::Color("#111318")).light_color(qrcode::render::svg::Color("#FFFFFF")).build();
    Ok(format!("data:image/svg+xml;base64,{}", base64::engine::general_purpose::STANDARD.encode(svg)))
}

async fn access_token() -> Result<(String, String)> {
    let st = settings::load()["steam"].clone();
    let refresh = ctx::s(&st, "botRefreshToken");
    if refresh.is_empty() { return Err(anyhow!("Connecte d'abord un compte Steam (Matchs CS2 → Récupération des matchs).")); }
    // Une connexion par QR code de type « client Steam » se présente directement aux serveurs de Steam :
    // Steam refuse d'en dériver un jeton d'application (c'est ce qui affichait « connexion expirée » à tort).
    if jwt_audience(&refresh).iter().any(|a| a == "client") {
        if jwt_expired(&refresh) { return Err(anyhow!("La connexion Steam a expiré : reconnecte ton compte avec le QR code.")); }
        return Ok((ctx::s(&st, "botUser"), refresh));
    }
    let sid = steamid_from_jwt(&refresh);
    let r: Value = reqwest::Client::new().post(format!("{API}/GenerateAccessTokenForApp/v1"))
        .form(&[("refresh_token", refresh.as_str()), ("steamid", sid.as_str()), ("renewal_type", "1")]).send().await?.json().await?;
    // Steam renouvelle la connexion quand elle approche de sa fin : on garde la nouvelle pour ne pas avoir à rescanner.
    let renewed = ctx::s(&r["response"], "refresh_token");
    if !renewed.is_empty() && renewed != refresh { settings::save(json!({ "steam": { "botRefreshToken": renewed } })); }
    let token = ctx::s(&r["response"], "access_token");
    if token.is_empty() { return Err(anyhow!("La connexion Steam a expiré : reconnecte ton compte avec le QR code.")); }
    Ok((ctx::s(&st, "botUser"), token))
}

// ---------- Coordinateur de CS2 ----------

async fn gc_connect() -> Result<(Connection, GameCoordinator, Option<CMsgGCCStrike15_v2_MatchmakingGC2ClientHello>)> {
    // Avec ton compte principal, ouvrir CS2 côté serveur te sortirait de ta partie : on attend que tu aies fini.
    if settings::load()["steam"]["botIsMain"].as_bool() == Some(true) && crate::recorder::cs2_running() {
        return Err(anyhow!("CS2 est ouvert sur ton compte : la récupération attend que tu quittes le jeu."));
    }
    let (account, token) = access_token().await?;
    let servers = ServerList::discover().await.map_err(|e| anyhow!("Steam injoignable : {e}"))?;
    let conn = Connection::access(&servers, &account, &token).await.map_err(|e| anyhow!("Connexion Steam impossible : {e}"))?;
    ctx::log("Compte Steam connecté, ouverture de CS2 côté serveur…");
    let hello_wait = conn.one::<ClientHello>();
    let (gc, _welcome) = tokio::time::timeout(Duration::from_secs(60), conn.game_coordinator(&GCHandshake {
        hello: CMsgClientHello { version: Some(2_000_651), client_session_need: Some(0), client_launcher: Some(0), steam_launcher: Some(0), ..Default::default() },
    })).await.map_err(|_| anyhow!("Le coordinateur de CS2 ne répond pas. Réessaie dans quelques minutes."))?.map_err(|e| anyhow!("Coordinateur de CS2 : {e}"))?;
    let _ = hello_wait;
    let hello = tokio::time::timeout(Duration::from_secs(8), gc.one::<ClientHello>()).await.ok().and_then(|r| r.ok()).map(|h| h.0);
    ctx::log("Connecté au coordinateur de CS2.");
    Ok((conn, gc, hello))
}

fn save_rank_infos(list: &[PlayerRankingInfo]) {
    let v: Vec<(u32, u32, u32)> = list.iter().map(|r| (r.rank_type_id(), r.rank_id(), r.wins())).collect();
    cs2::save_ranks(&v);
}

/// Adresse de la démo d'un match (le coordinateur la garde quelques semaines).
pub async fn demo_url_for(share_code: &str) -> Result<(String, Option<String>)> {
    let (_conn, gc, hello) = gc_connect().await?;
    if let Some(h) = &hello { if settings::load()["steam"]["botIsMain"].as_bool() == Some(true) { save_rank_infos(&if h.rankings.is_empty() { h.ranking.clone().into_option().into_iter().collect() } else { h.rankings.clone() }); } }
    let (match_id, outcome, token) = cs2::decode_share_code(share_code);
    let wait = gc.one::<MatchList>();
    gc.send(RequestGame(CMsgGCCStrike15_v2_MatchListRequestFullGameInfo {
        matchid: match_id.parse().ok(), outcomeid: outcome.parse().ok(), token: Some(token as u32), ..Default::default()
    })).await.map_err(|e| anyhow!("{e}"))?;
    let list = tokio::time::timeout(Duration::from_secs(30), wait).await.map_err(|_| anyhow!("Pas de réponse de CS2 pour ce match."))?.map_err(|e| anyhow!("{e}"))?.0;
    let m = list.matches.first().ok_or_else(|| anyhow!("Valve ne garde plus la démo de ce match (elles expirent après quelques semaines)."))?;
    let url = m.roundstats_legacy.as_ref().and_then(|r| r.map.clone()).filter(|s| !s.is_empty())
        .or_else(|| m.roundstatsall.iter().filter_map(|r| r.map.clone()).filter(|s| !s.is_empty()).last())
        .ok_or_else(|| anyhow!("Valve ne garde plus la démo de ce match (elles expirent après quelques semaines)."))?;
    let time = m.matchtime.map(|t| chrono::DateTime::from_timestamp(t as i64, 0).map(|d| d.to_rfc3339()).unwrap_or_default());
    Ok((url, time))
}

/// Infos d'une liste de matchs (date, score, mes K/D/A, adresse de la démo) en une seule connexion à CS2,
/// sans rien télécharger : de quoi afficher tous les matchs et laisser choisir lesquels récupérer.
pub async fn match_infos(codes: &[String]) -> Result<Vec<(String, Result<Value>)>> {
    let (_conn, gc, _hello) = gc_connect().await?;
    let me = settings::get_str(&["steam", "steamId64"]).parse::<u64>().ok().map(|s| (s - 76561197960265728) as u32);
    let mut out = Vec::new();
    for code in codes {
        let (match_id, outcome, token) = cs2::decode_share_code(code);
        let r: Result<Value> = async {
            let wait = gc.one::<MatchList>();
            gc.send(RequestGame(CMsgGCCStrike15_v2_MatchListRequestFullGameInfo {
                matchid: match_id.parse().ok(), outcomeid: outcome.parse().ok(), token: Some(token as u32), ..Default::default()
            })).await.map_err(|e| anyhow!("{e}"))?;
            let list = tokio::time::timeout(Duration::from_secs(20), wait).await.map_err(|_| anyhow!("Pas de réponse de CS2 pour ce match."))?.map_err(|e| anyhow!("{e}"))?.0;
            let Some(m) = list.matches.first() else { return Ok(json!({ "expired": true })); };
            let url = m.roundstats_legacy.as_ref().and_then(|r| r.map.clone()).filter(|s| !s.is_empty())
                .or_else(|| m.roundstatsall.iter().filter_map(|r| r.map.clone()).filter(|s| !s.is_empty()).last());
            let time = m.matchtime.and_then(|t| chrono::DateTime::from_timestamp(t as i64, 0)).map(|d| d.to_rfc3339());
            let last = m.roundstatsall.last().or(m.roundstats_legacy.as_ref());
            let ids: Vec<u32> = m.roundstatsall.iter().find_map(|r| r.reservation.as_ref().map(|x| x.account_ids.clone()).filter(|v| !v.is_empty()))
                .or_else(|| m.roundstats_legacy.as_ref().and_then(|r| r.reservation.as_ref()).map(|x| x.account_ids.clone())).unwrap_or_default();
            let mut v = json!({ "demoUrl": url, "playedAt": time, "expired": url.is_none() });
            if let Some(u) = &url { if let Some(map) = map_from_demo_start(u).await { v["mapCode"] = json!(map); v["map"] = json!(cs2::map_name(&map)); } }
            // Tableau des 10 joueurs fourni par Steam (sans la démo) : kills, morts, assists, têtes, MVP.
            if let Some(r) = last {
                let players: Vec<Value> = ids.iter().enumerate().map(|(i, acc)| {
                    let at = |a: &Vec<i32>| a.get(i).copied().unwrap_or(0) as i64;
                    let k = at(&r.kills); let hs = at(&r.enemy_headshots);
                    json!({ "id": (*acc as u64 + 76561197960265728).to_string(), "name": "", "team": if i < 5 { 3 } else { 2 },
                        "k": k, "d": at(&r.deaths), "a": at(&r.assists), "hs": if k > 0 { (hs as f64 / k as f64 * 100.0).round() } else { 0.0 },
                        "mvps": at(&r.mvps), "score": at(&r.scores), "rating": Value::Null, "adr": Value::Null, "kast": Value::Null,
                        "open": { "won": 0, "att": 0 }, "clutch": { "won": 0, "att": 0 }, "roundImpact": [], "multi": {} })
                }).collect();
                if !players.is_empty() { v["stats"] = json!({ "version": 0, "partial": true, "source": "steam", "players": players }); }
            }
            if let (Some(r), Some(me)) = (last, me) {
                if let Some(i) = ids.iter().position(|a| *a == me) {
                    let at = |a: &Vec<i32>| a.get(i).copied();
                    v["kills"] = json!(at(&r.kills)); v["deaths"] = json!(at(&r.deaths)); v["assists"] = json!(at(&r.assists));
                    v["headshots"] = json!(at(&r.enemy_headshots));
                    if r.team_scores.len() == 2 {
                        let (mine, theirs) = if i < 5 { (r.team_scores[0], r.team_scores[1]) } else { (r.team_scores[1], r.team_scores[0]) };
                        v["roundsWon"] = json!(mine); v["roundsLost"] = json!(theirs);
                        v["result"] = json!(if mine > theirs { "win" } else if mine < theirs { "loss" } else { "draw" });
                    }
                }
            }
            Ok(v)
        }.await;
        out.push((code.clone(), r));
    }
    // Pseudos des joueurs, en une demande à l'API Steam (avec ta clé API Steam).
    let key = settings::get_str(&["steam", "apiKey"]);
    let mut all: Vec<String> = out.iter().filter_map(|(_, r)| r.as_ref().ok()).flat_map(|v| v["stats"]["players"].as_array().cloned().unwrap_or_default()).map(|p| ctx::s(&p, "id")).collect();
    all.sort(); all.dedup();
    if !key.is_empty() && !all.is_empty() {
        let mut names = std::collections::HashMap::new();
        for chunk in all.chunks(100) {
            let url = format!("https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key={key}&steamids={}", chunk.join(","));
            if let Ok(r) = reqwest::get(&url).await { if let Ok(j) = r.json::<Value>().await {
                for p in j["response"]["players"].as_array().cloned().unwrap_or_default() { names.insert(ctx::s(&p, "steamid"), ctx::s(&p, "personaname")); }
            } }
        }
        for (_, r) in out.iter_mut() { if let Ok(v) = r { if let Some(ps) = v["stats"]["players"].as_array_mut() {
            for p in ps { let id = ctx::s(p, "id"); if let Some(n) = names.get(&id) { p["name"] = json!(n); } }
        } } }
    }
    Ok(out)
}

/// Nom de la carte lu dans les premiers octets de la démo (quelques centaines de Ko), sans la télécharger en entier.
async fn map_from_demo_start(url: &str) -> Option<String> {
    let res = reqwest::Client::new().get(url).header("Range", "bytes=0-1400000").timeout(Duration::from_secs(20)).send().await.ok()?;
    let bytes = res.bytes().await.ok()?;
    let mut out = Vec::new();
    {
        use std::io::Read;
        let mut d = bzip2::read::BzDecoder::new(std::io::Cursor::new(bytes.to_vec()));
        let mut buf = [0u8; 65536];
        loop { match d.read(&mut buf) { Ok(0) | Err(_) => break, Ok(n) => { out.extend_from_slice(&buf[..n]); if out.len() > 4_000_000 { break; } } } }
    }
    // Dans l'en-tête, le nom de la carte est une chaîne protobuf : l'octet juste avant donne sa longueur.
    let head = &out[..out.len().min(200_000)];
    let re = regex::bytes::Regex::new(r"(?:de|cs|ar)_[a-z0-9_]{3,24}").ok()?;
    let m = re.find(head)?;
    let len = if m.start() > 0 { head[m.start() - 1] as usize } else { 0 };
    let end = if (4..=32).contains(&len) && m.start() + len <= head.len() { m.start() + len } else { m.end() };
    Some(String::from_utf8_lossy(&head[m.start()..end]).to_string())
}

/// Rangs Premier, compétitif et ailiers de ton compte.
pub async fn refresh_ranks() -> Result<Value> {
    let (_conn, gc, hello) = gc_connect().await?;
    let me = settings::get_str(&["steam", "steamId64"]);
    if let Some(h) = hello { if !h.rankings.is_empty() || h.ranking.is_some() { save_rank_infos(&if h.rankings.is_empty() { h.ranking.clone().into_option().into_iter().collect() } else { h.rankings.clone() }); } }
    if let Ok(sid) = me.parse::<u64>() {
        let wait = gc.one::<PlayersProfile>();
        gc.send(RequestProfile(CMsgGCCStrike15_v2_ClientRequestPlayersProfile { account_id: Some((sid - 76561197960265728) as u32), request_level: Some(32), ..Default::default() })).await.ok();
        if let Ok(Ok(p)) = tokio::time::timeout(Duration::from_secs(15), wait).await {
            for prof in p.0.account_profiles { save_rank_infos(&if prof.rankings.is_empty() { prof.ranking.clone().into_option().into_iter().collect() } else { prof.rankings.clone() }); }
        }
    }
    Ok(cs2::load_ranks())
}

/// État des comptes et lanceurs, pour la page Réglages → Comptes.
pub async fn accounts_status() -> Value {
    let st = settings::load()["steam"].clone();
    let connected = !ctx::s(&st, "botRefreshToken").is_empty();
    let (valid, error) = if connected { match access_token().await { Ok(_) => (true, String::new()), Err(e) => (false, e.to_string()) } } else { (false, String::new()) };
    let launchers: Vec<Value> = [
        ("Steam", vec![r"C:\Program Files (x86)\Steam\steam.exe", r"C:\Program Files\Steam\steam.exe"]),
        ("Epic Games", vec![r"C:\Program Files (x86)\Epic Games\Launcher", r"C:\Program Files\Epic Games\Launcher"]),
        ("Riot Games", vec![r"C:\Riot Games\Riot Client"]),
        ("Battle.net", vec![r"C:\Program Files (x86)\Battle.net", r"C:\Program Files\Battle.net"]),
        ("EA app", vec![r"C:\Program Files\Electronic Arts\EA Desktop"]),
        ("Ubisoft Connect", vec![r"C:\Program Files (x86)\Ubisoft\Ubisoft Game Launcher"]),
        ("GOG Galaxy", vec![r"C:\Program Files (x86)\GOG Galaxy"]),
    ].iter().map(|(n, ps)| json!({ "name": n, "installed": ps.iter().any(|p| std::path::Path::new(p).exists()) })).collect();
    json!({
        "steam": { "connected": connected, "valid": valid, "error": error, "user": ctx::s(&st, "botUser"), "isMain": st["botIsMain"].as_bool().unwrap_or(false), "steamId": ctx::s(&st, "steamId64"), "name": ctx::s(&st, "playerName") },
        "launchers": launchers
    })
}

pub fn steam_logout() -> Value {
    settings::save(json!({ "steam": { "botRefreshToken": "", "botUser": "", "botIsMain": false } }));
    json!(true)
}

fn jwt_claims(token: &str) -> Value {
    use base64::Engine;
    token.split('.').nth(1).and_then(|p| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(p.trim_end_matches('=')).ok())
        .and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
}
fn jwt_audience(token: &str) -> Vec<String> {
    jwt_claims(token)["aud"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
}
fn jwt_expired(token: &str) -> bool {
    let exp = jwt_claims(token)["exp"].as_i64().unwrap_or(0);
    exp > 0 && exp < chrono::Utc::now().timestamp()
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    fn token(claims: serde_json::Value) -> String {
        let e = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        format!("{}.{}.sig", e.encode(r#"{"alg":"none"}"#), e.encode(claims.to_string()))
    }

    #[test]
    fn reads_audience_and_expiry() {
        let future = chrono::Utc::now().timestamp() + 3600;
        let t = token(serde_json::json!({ "sub": "76561198000000000", "aud": ["client", "web", "renew", "derive"], "exp": future }));
        assert_eq!(jwt_audience(&t), vec!["client", "web", "renew", "derive"]);
        assert!(!jwt_expired(&t));
        assert!(jwt_expired(&token(serde_json::json!({ "exp": 1000 }))));
        assert!(!jwt_expired("pas-un-jeton"));
        assert!(jwt_audience("pas-un-jeton").is_empty());
    }
}
