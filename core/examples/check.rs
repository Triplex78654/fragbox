use std::path::Path;
fn main() {
    let f = std::env::args().nth(1).unwrap();
    let p = Path::new(&f);
    let t = std::time::Instant::now();
    let a = fragbox_core::cs2::analyze_demo(p, "76561199210978942").unwrap();
    println!("analyse {:?} map={} k={} d={} a={} hs={} score {}-{} highlights={}", t.elapsed(), a["map"], a["kills"], a["deaths"], a["assists"], a["headshots"], a["roundsWon"], a["roundsLost"], a["highlights"].as_array().unwrap().len());
    let t = std::time::Instant::now();
    let s = fragbox_core::stats::compute(p).unwrap().unwrap();
    println!("stats {:?}", t.elapsed());
    for pl in s["players"].as_array().unwrap() { println!("  {:<20} {}/{}/{} adr {} kast {} rating {}", pl["name"].as_str().unwrap(), pl["k"], pl["d"], pl["a"], pl["adr"], pl["kast"], pl["rating"]); }
    let t = std::time::Instant::now();
    let m = serde_json::json!({ "id": "x", "map": "Ancient" });
    let r = fragbox_core::cs2::build_replay(p, &m, "76561199210978942").unwrap();
    println!("replay {:?} frames={} kills={} nades={} throws={} blinds={} rounds={} me={} mapCode={}", t.elapsed(), r["frames"].as_array().unwrap().len(), r["kills"].as_array().unwrap().len(), r["nades"].as_array().unwrap().len(), r["throws"].as_array().unwrap().len(), r["blinds"].as_array().unwrap().len(), r["rounds"].as_array().unwrap().len(), r["me"], r["mapCode"]);
    println!("frame200 {}", r["frames"][200]);
    println!("kill0 {}", r["kills"][0]);
    println!("round0 {}", r["rounds"][0]);
    println!("bomb {}", r["bomb"][0]);
}
