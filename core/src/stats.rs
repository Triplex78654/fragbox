//! Statistiques détaillées d'un match, inspirées de Leetify : note d'impact, duels, échanges, clutchs,
//! utilitaires, précision. Calculées depuis la démo, pour les 10 joueurs.
use crate::{ctx, demo};
use anyhow::Result;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;

const TRADE_WINDOW: f64 = 5.0 * 64.0;
/// Version des stats : les matchs calculés avec une version plus ancienne sont recalculés au démarrage.
pub const STATS_VERSION: i64 = 3;

/// Étalonnage de la note d'impact sur celle de Leetify : à partir de matchs notés des deux côtés, la meilleure
/// correspondance compte les gains (kills, dégâts, flashs, échanges) à 0,56 et les morts à 0,35.
/// Sans ça, une mauvaise partie donnait −11 chez Fragbox contre −1 chez Leetify (écart moyen 3,9 → 2,2 points).
const CAL_GAIN: f64 = 0.56;
const CAL_LOSS: f64 = 0.35;

/// Chance de victoire des anti-terroristes selon les joueurs en vie et la bombe.
fn win_ct(ct: usize, t: usize, planted: bool) -> f64 {
    if ct == 0 { return 0.0; }
    if t == 0 { return 1.0; }
    let (c, tt) = (ct as f64, t as f64);
    let x = 0.95 * (c - tt) + 0.12 * (c + tt - 10.0) * (c - tt).signum() - if planted { 1.1 } else { 0.0 } + 0.05;
    1.0 / (1.0 + (-x).exp())
}

#[derive(Default)]
struct P {
    id: String, name: String, team: i64, k: i64, d: i64, a: i64, dmg: f64, hsk: i64, kast_rounds: i64, rounds: i64, impact: f64,
    open_att: i64, open_won: i64, trade_kills: i64, traded: i64, clutch_att: i64, clutch_won: i64, multi: [i64; 4],
    flashes: i64, smokes: i64, he: i64, fire: i64, enemies_flashed: i64, flash_assists: i64, he_dmg: f64, fire_dmg: f64,
    shots: i64, hits: i64, head: i64, round_impact: Vec<f64>,
    side_impact: [f64; 2], side_rounds: [i64; 2],
    parts: [f64; 5], // gains kill, dégâts, flash, échange ; pertes mort (points de %)
    seen_gain: f64, seen_loss: f64,
}

/// Type d'achat d'une équipe selon la valeur de son équipement (repères de Leetify).
fn buy_type(value: f64, pistol: bool) -> &'static str {
    if pistol { "pistol" } else if value >= 20000.0 { "full" } else if value >= 10000.0 { "force" } else if value >= 4000.0 { "semi" } else { "eco" }
}

pub fn compute(path: &Path) -> Result<Option<Value>> {
    let guns_excluded = Regex::new(r"(?i)knife|bayonet|grenade|flashbang|molotov|incgrenade|decoy|c4|taser|inferno|world").unwrap();
    let ev = demo::events(path, &["round_freeze_end", "round_end", "player_death", "player_hurt", "weapon_fire", "player_blind", "bomb_planted"], &["team_num"], &[])?;
    let of = |n: &str| ev.iter().filter(|e| ctx::s(e, "event_name") == n).cloned().collect::<Vec<_>>();
    let ends = of("round_end");
    let freezes = of("round_freeze_end");
    if ends.is_empty() { return Ok(None); }
    let tick = |e: &Value| ctx::n(e, "tick") as i64;
    let start_ticks: Vec<i64> = ends.iter().enumerate().map(|(i, e)| {
        freezes.iter().find(|f| tick(f) < tick(e) && (i == 0 || tick(f) > tick(&ends[i - 1]))).map(tick).unwrap_or(if i > 0 { tick(&ends[i - 1]) + 1 } else { 1 })
    }).collect();
    // Valeur de l'équipement une fois les achats faits (20 s après la fin du freeze time, ou au premier mort).
    let first_death: Vec<i64> = ends.iter().enumerate().map(|(i, e)| ev.iter().filter(|x| ctx::s(x, "event_name") == "player_death" && tick(x) > start_ticks[i] && tick(x) <= tick(e)).map(tick).next().unwrap_or(i64::MAX)).collect();
    let buy_ticks: Vec<i64> = start_ticks.iter().zip(&first_death).map(|(s, f)| (s + 20 * 64).min(f - 1).max(*s)).collect();
    let mut want: Vec<i64> = start_ticks.clone();
    want.extend(ends.iter().map(tick));
    want.extend(buy_ticks.iter().copied());
    want.sort(); want.dedup();
    let snap = demo::ticks(path, &["team_num", "is_alive", "current_equip_value"], &want, &[])?;
    let mut duels: HashMap<(String, String), i64> = HashMap::new();
    let half = ((ends.len().min(24) + 1) / 2).max(12).min(12);
    let mut ps: HashMap<String, P> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for r in &snap {
        if ctx::n(r, "team_num") >= 2.0 {
            let id = ctx::s(r, "steamid");
            if !ps.contains_key(&id) { order.push(id.clone()); ps.insert(id.clone(), P { id: id.clone(), name: ctx::s(r, "name"), ..Default::default() }); }
        }
    }
    let mut rounds_out = Vec::new();
    for (i, end) in ends.iter().enumerate() {
        let start = start_ticks[i];
        let prev = if i > 0 { tick(&ends[i - 1]) } else { 0 };
        let w = ctx::s(end, "winner");
        let winner = if w == "CT" || w == "3" { 3 } else { 2 };
        let mut team_at: HashMap<String, i64> = HashMap::new();
        let mut alive: HashMap<i64, HashSet<String>> = HashMap::from([(2, HashSet::new()), (3, HashSet::new())]);
        for r in snap.iter().filter(|x| tick(x) == start) {
            let t = ctx::n(r, "team_num") as i64; let id = ctx::s(r, "steamid");
            if t < 2 || !ps.contains_key(&id) { continue; }
            team_at.insert(id.clone(), t); alive.get_mut(&t).unwrap().insert(id);
        }
        let alive_end: HashSet<String> = snap.iter().filter(|x| tick(x) == tick(end) && ctx::b(x, "is_alive")).map(|x| ctx::s(x, "steamid")).collect();
        for id in team_at.keys() { let p = ps.get_mut(id).unwrap(); p.rounds += 1; p.team = team_at[id]; }
        let mut hp: HashMap<String, f64> = team_at.keys().map(|k| (k.clone(), 100.0)).collect();
        let mut dmg_on: HashMap<String, Vec<(String, f64)>> = HashMap::new();
        let mut kast: HashSet<String> = HashSet::new();
        let mut kills: HashMap<String, i64> = HashMap::new();
        let mut impact: HashMap<String, f64> = HashMap::new();
        let mut planted = false;
        let mut first = true;
        let mut deaths: Vec<(i64, String, String, bool)> = Vec::new(); // tick, tueur, victime, déjà échangée
        let mut clutcher: Option<(String, i64, usize)> = None;
        let mut feed: Vec<Value> = Vec::new();
        let mut prob: Vec<(f64, f64)> = vec![(0.0, win_ct(alive[&3].len(), alive[&2].len(), false))];
        let secs = |t: i64| ((t - start) as f64 / 64.0 * 10.0).round() / 10.0;
        let mut equip: HashMap<i64, f64> = HashMap::new();
        for r in snap.iter().filter(|x| tick(x) == buy_ticks[i]) {
            let t = ctx::n(r, "team_num") as i64; if t >= 2 { *equip.entry(t).or_default() += ctx::n(r, "current_equip_value"); }
        }
        let pistol = i == 0 || i == half;
        for e in ev.iter().filter(|e| tick(e) > prev && tick(e) <= tick(end)) {
            let name = ctx::s(e, "event_name");
            if tick(e) < start && name != "weapon_fire" { continue; }
            let a = ctx::s(e, "attacker_steamid"); let u = ctx::s(e, "user_steamid");
            match name.as_str() {
                "bomb_planted" => { let b = win_ct(alive[&3].len(), alive[&2].len(), false); planted = true; let a2 = win_ct(alive[&3].len(), alive[&2].len(), true); let _ = b; prob.push((secs(tick(e)), a2)); feed.push(json!({ "t": secs(tick(e)), "plant": true, "by": ctx::s(e, "user_steamid") })); }
                "weapon_fire" if ps.contains_key(&u) => {
                    let wpn = ctx::s(e, "weapon"); let p = ps.get_mut(&u).unwrap();
                    if wpn.contains("flashbang") { p.flashes += 1 } else if wpn.contains("smokegrenade") { p.smokes += 1 }
                    else if wpn.contains("hegrenade") { p.he += 1 } else if wpn.contains("molotov") || wpn.contains("incgrenade") { p.fire += 1 }
                    else if !guns_excluded.is_match(&wpn) { p.shots += 1 }
                }
                "player_blind" if ps.contains_key(&a) && ps.contains_key(&u) => {
                    if team_at.get(&a).is_some() && team_at.get(&a) != team_at.get(&u) && ctx::n(e, "blind_duration") > 1.1 { ps.get_mut(&a).unwrap().enemies_flashed += 1; }
                }
                "player_hurt" if ps.contains_key(&a) && ps.contains_key(&u) && team_at.get(&a) != team_at.get(&u) => {
                    let cur = *hp.get(&u).unwrap_or(&100.0);
                    let real = ctx::n(e, "dmg_health").min(cur);
                    hp.insert(u.clone(), (cur - real).max(0.0));
                    let wpn = ctx::s(e, "weapon");
                    let p = ps.get_mut(&a).unwrap();
                    p.dmg += real;
                    let list = dmg_on.entry(u.clone()).or_default();
                    if let Some(x) = list.iter_mut().find(|x| x.0 == a) { x.1 += real } else { list.push((a.clone(), real)) }
                    if wpn == "hegrenade" { p.he_dmg += real } else if wpn == "inferno" { p.fire_dmg += real }
                    else if !guns_excluded.is_match(&wpn) { p.hits += 1; if ctx::s(e, "hitgroup") == "head" { p.head += 1 } }
                }
                "player_death" if ps.contains_key(&u) => {
                    let Some(&ut) = team_at.get(&u) else { continue };
                    let ot = if ut == 3 { 2 } else { 3 };
                    let before = win_ct(alive[&3].len(), alive[&2].len(), planted);
                    alive.get_mut(&ut).unwrap().remove(&u);
                    let after = win_ct(alive[&3].len(), alive[&2].len(), planted);
                    let delta = (after - before).abs();
                    prob.push((secs(tick(e)), after));
                    ps.get_mut(&u).unwrap().d += 1;
                    *impact.entry(u.clone()).or_default() -= delta;
                    ps.get_mut(&u).unwrap().parts[4] += delta * 100.0;
                    let killer_ok = ps.contains_key(&a) && a != u && team_at.get(&a) == Some(&ot);
                    let t = tick(e) as f64;
                    let is_trade = killer_ok && deaths.iter().any(|x| x.1 == u && team_at.get(&x.2) == Some(&ot) && t - x.0 as f64 <= TRADE_WINDOW);
                    feed.push(json!({
                        "t": secs(tick(e)), "k": if killer_ok { a.clone() } else { String::new() }, "v": u.clone(), "w": ctx::s(e, "weapon"),
                        "hs": ctx::b(e, "headshot"), "wall": ctx::n(e, "penetrated") > 0.0, "smoke": ctx::b(e, "thrusmoke"), "ns": ctx::b(e, "noscope"),
                        "blind": ctx::b(e, "attackerblind"), "air": ctx::b(e, "attackerinair"), "trade": is_trade, "first": first,
                        "as": if ps.contains_key(&ctx::s(e, "assister_steamid")) { ctx::s(e, "assister_steamid") } else { String::new() }, "fa": ctx::b(e, "assistedflash"),
                        "p": (after * 1000.0).round() / 1000.0
                    }));
                    if killer_ok { *duels.entry((a.clone(), u.clone())).or_default() += 1; }
                    if killer_ok {
                        let k = ps.get_mut(&a).unwrap(); k.k += 1; if ctx::b(e, "headshot") { k.hsk += 1 }
                        if is_trade { k.trade_kills += 1 }
                        if first { k.open_att += 1; k.open_won += 1; }
                        *kills.entry(a.clone()).or_default() += 1; kast.insert(a.clone());
                        if is_trade {
                            for x in deaths.iter_mut() {
                                if x.1 == u && team_at.get(&x.2) == Some(&ot) && t - x.0 as f64 <= TRADE_WINDOW && !x.3 {
                                    x.3 = true; ps.get_mut(&x.2).unwrap().traded += 1; kast.insert(x.2.clone());
                                }
                            }
                        }
                        if first { ps.get_mut(&u).unwrap().open_att += 1; }
                    }
                    first = false;
                    let assister = ctx::s(e, "assister_steamid");
                    let flash = ctx::b(e, "assistedflash");
                    if ps.contains_key(&assister) && team_at.get(&assister) == Some(&ot) {
                        let p = ps.get_mut(&assister).unwrap(); p.a += 1; if flash { p.flash_assists += 1 } kast.insert(assister.clone());
                    }
                    // Partage façon Leetify : tueur 35, dégâts 30, flash 15, échange 20.
                    let dm: Vec<(String, f64)> = dmg_on.get(&u).cloned().unwrap_or_default().into_iter().filter(|(id, _)| *id != a && team_at.get(id) == Some(&ot)).collect();
                    let mut parts: Vec<(&str, f64)> = Vec::new();
                    if killer_ok { parts.push(("kill", 35.0)) }
                    if !dm.is_empty() { parts.push(("dmg", 30.0)) }
                    if flash && ps.contains_key(&assister) { parts.push(("flash", 15.0)) }
                    if is_trade { parts.push(("trade", 20.0)) }
                    let total: f64 = parts.iter().map(|x| x.1).sum::<f64>().max(1.0);
                    for (kind, wgt) in parts {
                        let share = delta * wgt / total;
                        match kind {
                            "kill" | "trade" => { *impact.entry(a.clone()).or_default() += share; ps.get_mut(&a).unwrap().parts[if kind == "kill" { 0 } else { 3 }] += share * 100.0; }
                            "flash" => { *impact.entry(assister.clone()).or_default() += share; ps.get_mut(&assister).unwrap().parts[2] += share * 100.0; }
                            _ => { let sum: f64 = dm.iter().map(|x| x.1).sum::<f64>().max(1.0); for (id, v) in &dm { *impact.entry(id.clone()).or_default() += share * v / sum; if let Some(q) = ps.get_mut(id) { q.parts[1] += share * v / sum * 100.0; } } }
                        }
                    }
                    deaths.push((tick(e), a.clone(), u.clone(), false));
                    if clutcher.is_none() {
                        for tm in [2i64, 3] {
                            let other = if tm == 3 { 2 } else { 3 };
                            if alive[&tm].len() == 1 && !alive[&other].is_empty() { clutcher = Some((alive[&tm].iter().next().unwrap().clone(), tm, alive[&other].len())); break; }
                        }
                    }
                }
                _ => {}
            }
        }
        if let Some((id, tm, _)) = &clutcher { let c = ps.get_mut(id).unwrap(); c.clutch_att += 1; if winner == *tm { c.clutch_won += 1 } }
        for id in team_at.keys() {
            if alive_end.contains(id) { kast.insert(id.clone()); }
            let p = ps.get_mut(id).unwrap();
            if kast.contains(id) { p.kast_rounds += 1 }
            let n = *kills.get(id).unwrap_or(&0);
            if n >= 2 { p.multi[(n.min(5) - 2) as usize] += 1 }
            let v = impact.get(id).copied().unwrap_or(0.0) * 100.0;
            p.impact += v; p.round_impact.push((v * 10.0).round() / 10.0);
            let side = if team_at[id] == 3 { 1 } else { 0 };
            let (g, l) = (p.parts[..4].iter().sum::<f64>(), p.parts[4]);
            p.side_impact[side] += CAL_GAIN * (g - p.seen_gain) - CAL_LOSS * (l - p.seen_loss); p.side_rounds[side] += 1;
            p.seen_gain = g; p.seen_loss = l;
        }
        prob.push((secs(tick(end)), if winner == 3 { 1.0 } else { 0.0 }));
        let rimpact: HashMap<String, f64> = team_at.keys().map(|id| (id.clone(), (impact.get(id).copied().unwrap_or(0.0) * 1000.0).round() / 10.0)).collect();
        rounds_out.push(json!({
            "n": i + 1, "winner": winner, "reason": ctx::s(end, "reason"), "planted": planted, "dur": secs(tick(end)),
            "clutch": clutcher.as_ref().map(|(id, tm, vs)| json!({ "id": id, "vs": vs, "won": winner == *tm })),
            "buy": { "2": buy_type(*equip.get(&2).unwrap_or(&0.0), pistol), "3": buy_type(*equip.get(&3).unwrap_or(&0.0), pistol) },
            "equip": { "2": equip.get(&2).copied().unwrap_or(0.0), "3": equip.get(&3).copied().unwrap_or(0.0) },
            "kills": feed, "prob": prob.iter().map(|(t, p)| json!([t, (p * 1000.0).round() / 1000.0])).collect::<Vec<_>>(),
            "impact": rimpact, "side": team_at.clone()
        }));
    }
    let mut players: Vec<Value> = order.iter().filter_map(|id| ps.get(id)).filter(|p| p.rounds > 0).map(|p| {
        let r = p.rounds as f64;
        json!({
            "id": p.id, "name": p.name, "team": p.team, "k": p.k, "d": p.d, "a": p.a, "rounds": p.rounds,
            "adr": (p.dmg / r).round(), "hs": if p.k > 0 { (p.hsk as f64 / p.k as f64 * 100.0).round() } else { 0.0 },
            "kast": (p.kast_rounds as f64 / r * 100.0).round(), "rating": ((CAL_GAIN * p.parts[..4].iter().sum::<f64>() - CAL_LOSS * p.parts[4]) / r * 100.0).round() / 100.0, "rawRating": (p.impact / r * 100.0).round() / 100.0,
            "open": { "att": p.open_att, "won": p.open_won }, "trades": { "kills": p.trade_kills, "traded": p.traded },
            "clutch": { "att": p.clutch_att, "won": p.clutch_won }, "multi": { "2": p.multi[0], "3": p.multi[1], "4": p.multi[2], "5": p.multi[3] },
            "util": { "flashes": p.flashes, "smokes": p.smokes, "he": p.he, "fire": p.fire, "enemiesFlashed": p.enemies_flashed, "flashAssists": p.flash_assists, "heDmg": p.he_dmg, "fireDmg": p.fire_dmg },
            "acc": { "shots": p.shots, "hits": p.hits, "pct": if p.shots > 0 { (p.hits as f64 / p.shots as f64 * 1000.0).round() / 10.0 } else { 0.0 }, "head": if p.hits > 0 { (p.head as f64 / p.hits as f64 * 100.0).round() } else { 0.0 } },
            "roundImpact": p.round_impact, "parts": p.parts.iter().map(|x| (x / r * 100.0).round() / 100.0).collect::<Vec<_>>(),
            "ratingT": if p.side_rounds[0] > 0 { (p.side_impact[0] / p.side_rounds[0] as f64 * 100.0).round() / 100.0 } else { 0.0 },
            "ratingCT": if p.side_rounds[1] > 0 { (p.side_impact[1] / p.side_rounds[1] as f64 * 100.0).round() / 100.0 } else { 0.0 },
            "dmg": p.dmg.round()
        })
    }).collect();
    players.sort_by(|x, y| ctx::n(y, "rating").partial_cmp(&ctx::n(x, "rating")).unwrap_or(std::cmp::Ordering::Equal));
    let duels_out: Vec<Value> = duels.into_iter().map(|((a, b), n)| json!([a, b, n])).collect();
    Ok(Some(json!({ "version": STATS_VERSION, "players": players, "rounds": rounds_out, "duels": duels_out })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buy_types_follow_equipment_value() {
        assert_eq!(buy_type(30000.0, true), "pistol");
        assert_eq!(buy_type(2500.0, false), "eco");
        assert_eq!(buy_type(4000.0, false), "semi");
        assert_eq!(buy_type(12000.0, false), "force");
        assert_eq!(buy_type(20000.0, false), "full");
    }

    #[test]
    fn win_chance_moves_with_players_alive() {
        assert_eq!(win_ct(0, 3, false), 0.0);
        assert_eq!(win_ct(2, 0, false), 1.0);
        assert!((win_ct(5, 5, false) - 0.5).abs() < 0.05);
        assert!(win_ct(5, 4, false) > win_ct(5, 5, false));
        assert!(win_ct(4, 5, false) < win_ct(5, 5, false));
        assert!(win_ct(5, 5, true) < win_ct(5, 5, false));
    }
}
