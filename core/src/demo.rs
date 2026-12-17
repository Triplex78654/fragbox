//! Lecture des démos CS2 avec le parseur Rust de LaihoE (le même que demoparser2),
//! en renvoyant les mêmes données JSON que la version JavaScript.
use ahash::AHashMap;
use anyhow::{anyhow, Result};
use memmap2::MmapOptions;
use parser::first_pass::parser_settings::{rm_user_friendly_names, FirstPassParser, ParserInputs};
use parser::parse_demo::{DemoOutput, Parser, ParsingMode};
use parser::second_pass::parser_settings::create_huffman_lookup_table;
use parser::second_pass::variants::{soa_to_aos, OutputSerdeHelperStruct};
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

fn map_file(path: &Path) -> Result<memmap2::Mmap> {
    let f = std::fs::File::open(path)?;
    Ok(unsafe { MmapOptions::new().map(&f)? })
}

fn names(props: &[&str]) -> Result<(Vec<String>, AHashMap<String, String>)> {
    let og: Vec<String> = props.iter().map(|s| s.to_string()).collect();
    let real = rm_user_friendly_names(&og).map_err(|e| anyhow!("{e}"))?;
    let mut map = AHashMap::default();
    for (r, o) in real.iter().zip(&og) {
        map.insert(r.clone(), o.clone());
    }
    Ok((real, map))
}

struct Opts<'a> {
    player: &'a [&'a str],
    other: &'a [&'a str],
    events: Vec<String>,
    ticks: Vec<i32>,
    players: Vec<u64>,
    only_header: bool,
    parse_ents: bool,
    grenades: bool,
}

fn run(path: &Path, o: Opts) -> Result<DemoOutput> {
    let (real_p, mut map) = names(o.player)?;
    let (real_o, map2) = names(o.other)?;
    map.extend(map2);
    let huf = create_huffman_lookup_table();
    let settings = ParserInputs {
        real_name_to_og_name: map,
        wanted_players: o.players,
        wanted_player_props: real_p,
        wanted_other_props: real_o,
        wanted_prop_states: AHashMap::default(),
        wanted_events: o.events,
        parse_ents: o.parse_ents,
        wanted_ticks: o.ticks,
        parse_projectiles: o.grenades,
        only_header: o.only_header,
        list_props: false,
        only_convars: false,
        huffman_lookup_table: &huf,
        order_by_steamid: false,
        fallback_bytes: None,
        parse_grenades: o.grenades,
        parse_weapons: false,
        vector_props_as_lists: o.grenades,
    };
    let bytes = map_file(path)?;
    let mut p = Parser::new(settings, ParsingMode::Normal);
    p.parse_demo(&bytes).map_err(|e| anyhow!("Démo illisible : {e}"))
}

/// En-tête de la démo (carte, serveur…).
pub fn header(path: &Path) -> Result<Value> {
    let huf = create_huffman_lookup_table();
    let settings = ParserInputs {
        real_name_to_og_name: AHashMap::default(), wanted_players: vec![], wanted_player_props: vec![], wanted_other_props: vec![],
        wanted_prop_states: AHashMap::default(), wanted_events: vec![], parse_ents: false, wanted_ticks: vec![], parse_projectiles: false,
        only_header: true, list_props: false, only_convars: false, huffman_lookup_table: &huf, order_by_steamid: false,
        fallback_bytes: None, parse_grenades: false, parse_weapons: false, vector_props_as_lists: false,
    };
    let bytes = map_file(path)?;
    let mut p = FirstPassParser::new(&settings);
    let out = p.parse_header_only(&bytes).map_err(|e| anyhow!("{e}"))?;
    let mut hm: HashMap<String, String> = HashMap::default();
    hm.extend(out);
    Ok(serde_json::to_value(hm)?)
}

/// Plusieurs types d'événements en un seul passage, triés par tick.
pub fn events(path: &Path, names: &[&str], player: &[&str], other: &[&str]) -> Result<Vec<Value>> {
    let out = run(path, Opts { player, other, events: names.iter().map(|s| s.to_string()).collect(), ticks: vec![], players: vec![], only_header: true, parse_ents: true, grenades: false })?;
    let v = serde_json::to_value(&out.game_events)?;
    let mut list = v.as_array().cloned().unwrap_or_default();
    list.sort_by_key(|e| e.get("tick").and_then(|t| t.as_i64()).unwrap_or(0));
    Ok(list)
}

/// Propriétés des joueurs à des ticks donnés (une ligne par joueur et par tick).
pub fn ticks(path: &Path, props: &[&str], ticks: &[i64], players: &[&str]) -> Result<Vec<Value>> {
    let out = run(path, Opts {
        player: props, other: &[], events: vec![], ticks: ticks.iter().map(|t| *t as i32).collect(),
        players: players.iter().filter_map(|p| p.parse().ok()).collect(), only_header: false, parse_ents: true, grenades: false,
    })?;
    let mut prop_infos = out.prop_controller.prop_infos.clone();
    prop_infos.sort_by_key(|x| x.prop_name.clone());
    let helper = OutputSerdeHelperStruct { prop_infos, inner: out.df.clone().into() };
    let v = serde_json::to_value(soa_to_aos(helper))?;
    Ok(v.as_array().cloned().unwrap_or_default())
}

/// Positions des grenades à chaque tick.
pub fn grenades(path: &Path) -> Result<Vec<Value>> {
    let out = run(path, Opts { player: &[], other: &[], events: vec![], ticks: vec![], players: vec![], only_header: true, parse_ents: true, grenades: true })?;
    let mut prop_infos = out.prop_controller.prop_infos.clone();
    prop_infos.sort_by_key(|x| x.prop_name.clone());
    let helper = OutputSerdeHelperStruct { prop_infos, inner: out.df.clone().into() };
    let v = serde_json::to_value(soa_to_aos(helper))?;
    Ok(v.as_array().cloned().unwrap_or_default())
}

/// Joueurs de la partie (nom, SteamID).
pub fn player_info(path: &Path) -> Result<Vec<Value>> {
    let out = run(path, Opts { player: &[], other: &[], events: vec![], ticks: vec![], players: vec![], only_header: true, parse_ents: false, grenades: false })?;
    Ok(serde_json::to_value(&out.player_md)?.as_array().cloned().unwrap_or_default())
}
