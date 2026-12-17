//! Fichiers du jeu CS2 (pak01_dir.vpk) : images des cartes, radars, icônes du fil des kills.
use crate::ctx;
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Clone, Copy)]
struct Entry { arc: u16, off: u32, len: u32 }

static INDEX: Lazy<Mutex<Option<HashMap<String, Entry>>>> = Lazy::new(|| Mutex::new(None));

fn cache_dir() -> PathBuf {
    let d = ctx::data_dir().join("maps");
    std::fs::create_dir_all(&d).ok();
    d
}

fn wanted(dir: &str) -> bool {
    dir.starts_with("panorama/images/map_icons/screenshots/") || dir == "panorama/images/overheadmaps" || dir == "resource/overviews"
        || dir == "panorama/images/hud/deathnotice" || dir == "panorama/images/icons/equipment"
}

fn read_index(root: &Path) -> Result<HashMap<String, Entry>> {
    let buf = std::fs::read(root.join("game/csgo/pak01_dir.vpk"))?;
    let ver = u32::from_le_bytes(buf[4..8].try_into()?);
    let mut p = if ver == 2 { 28 } else { 12 };
    let mut out = HashMap::new();
    let mut str = |p: &mut usize| -> String {
        let e = buf[*p..].iter().position(|&c| c == 0).map(|i| *p + i).unwrap_or(buf.len());
        let s = String::from_utf8_lossy(&buf[*p..e]).to_string();
        *p = e + 1;
        s
    };
    loop {
        let ext = str(&mut p);
        if ext.is_empty() { break; }
        loop {
            let dir = str(&mut p);
            if dir.is_empty() { break; }
            loop {
                let name = str(&mut p);
                if name.is_empty() { break; }
                let pre = u16::from_le_bytes([buf[p + 4], buf[p + 5]]) as usize;
                let arc = u16::from_le_bytes([buf[p + 6], buf[p + 7]]);
                let off = u32::from_le_bytes(buf[p + 8..p + 12].try_into()?);
                let len = u32::from_le_bytes(buf[p + 12..p + 16].try_into()?);
                p += 18 + pre;
                if wanted(&dir) { out.insert(format!("{dir}/{name}.{ext}"), Entry { arc, off, len }); }
            }
        }
    }
    Ok(out)
}

fn read_entry(root: &Path, key: &str) -> Option<Vec<u8>> {
    let mut idx = INDEX.lock().unwrap();
    if idx.is_none() { *idx = read_index(root).ok(); }
    let e = *idx.as_ref()?.get(key)?;
    drop(idx);
    let file = root.join("game/csgo").join(format!("pak01_{:03}.vpk", e.arc));
    let mut f = std::fs::File::open(file).ok()?;
    f.seek(SeekFrom::Start(e.off as u64)).ok()?;
    let mut data = vec![0u8; e.len as usize];
    f.read_exact(&mut data).ok()?;
    Some(data)
}

fn keys_matching(root: &Path, f: impl Fn(&str) -> bool) -> Vec<String> {
    let mut idx = INDEX.lock().unwrap();
    if idx.is_none() { *idx = read_index(root).ok(); }
    idx.as_ref().map(|m| m.keys().filter(|k| f(k)).cloned().collect()).unwrap_or_default()
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> { hay.windows(needle.len()).position(|w| w == needle) }
fn rfind(hay: &[u8], needle: &[u8]) -> Option<usize> { hay.windows(needle.len()).rposition(|w| w == needle) }

pub fn codes(map: &str) -> Vec<String> {
    let k: String = map.to_lowercase().chars().filter(|c| !c.is_whitespace()).collect();
    let k = if k == "dustii" { "dust2".to_string() } else { k };
    if k.contains('_') { vec![k] } else { vec![format!("de_{k}"), format!("cs_{k}"), format!("ar_{k}")] }
}

/// Image d'une carte (capture du menu de CS2).
pub fn map_image(map: &str, root: Option<&Path>) -> Option<PathBuf> {
    let dir = cache_dir();
    for c in codes(map) { let p = dir.join(format!("{c}.png")); if p.exists() { return Some(p); } }
    let root = root?;
    for c in codes(map) {
        for size in ["360p", "720p"] {
            let Some(d) = read_entry(root, &format!("panorama/images/map_icons/screenshots/{size}/{c}_png.vtex_c")) else { continue };
            let (Some(a), Some(b)) = (find(&d, &[0x89, 0x50, 0x4e, 0x47]), rfind(&d, b"IEND")) else { continue };
            let out = dir.join(format!("{c}.png"));
            std::fs::write(&out, &d[a..b + 8]).ok()?;
            return Some(out);
        }
    }
    None
}

fn lz4(src: &[u8], size: usize) -> Vec<u8> {
    let mut out = vec![0u8; size];
    let (mut i, mut o) = (0usize, 0usize);
    while i < src.len() && o < size {
        let tok = src[i]; i += 1;
        let mut l = (tok >> 4) as usize;
        if l == 15 { loop { let b = src[i]; i += 1; l += b as usize; if b != 255 { break; } } }
        let l2 = l.min(size - o).min(src.len() - i);
        out[o..o + l2].copy_from_slice(&src[i..i + l2]); i += l; o += l;
        if i >= src.len() || o >= size { break; }
        let off = src[i] as usize | ((src[i + 1] as usize) << 8); i += 2;
        let mut m = (tok & 15) as usize;
        if m == 15 { loop { let b = src[i]; i += 1; m += b as usize; if b != 255 { break; } } }
        m += 4;
        for _ in 0..m { if o >= size { break; } out[o] = out[o - off]; o += 1; }
    }
    out
}

fn png_from_bgra(px: &[u8], w: usize, h: usize) -> Vec<u8> {
    use flate2::{write::ZlibEncoder, Compression};
    use std::io::Write;
    let mut raw = Vec::with_capacity((w * 4 + 1) * h);
    for y in 0..h {
        raw.push(0);
        for x in 0..w {
            let s = (y * w + x) * 4;
            raw.extend_from_slice(&[px[s + 2], px[s + 1], px[s], px[s + 3]]);
        }
    }
    let mut z = ZlibEncoder::new(Vec::new(), Compression::new(6));
    z.write_all(&raw).ok();
    let idat = z.finish().unwrap_or_default();
    let chunk = |t: &[u8], d: &[u8]| {
        let mut c = (d.len() as u32).to_be_bytes().to_vec();
        let mut td = t.to_vec(); td.extend_from_slice(d);
        let crc = crc32(&td);
        c.extend_from_slice(&td); c.extend_from_slice(&crc.to_be_bytes());
        c
    };
    let mut ihdr = (w as u32).to_be_bytes().to_vec();
    ihdr.extend_from_slice(&(h as u32).to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    let mut out = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    out.extend(chunk(b"IHDR", &ihdr)); out.extend(chunk(b"IDAT", &idat)); out.extend(chunk(b"IEND", &[]));
    out
}

fn crc32(b: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for &x in b {
        c ^= x as u32;
        for _ in 0..8 { c = if c & 1 != 0 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 }; }
    }
    c ^ 0xffff_ffff
}

fn u32_at(d: &[u8], p: usize) -> usize { u32::from_le_bytes(d[p..p + 4].try_into().unwrap_or([0; 4])) as usize }

/// Texture Source 2 (.vtex_c) en BGRA8888, compressée ou non → PNG.
pub fn vtex_to_png(d: &[u8]) -> Option<Vec<u8>> {
    let block_off = 8 + u32_at(d, 8);
    let count = u32_at(d, 12);
    let mut data = None;
    for i in 0..count {
        let p = block_off + i * 12;
        if &d[p..p + 4] == b"DATA" { data = Some(p + 4 + u32_at(d, p + 4)); }
    }
    let data = data?;
    let w = u16::from_le_bytes([d[data + 20], d[data + 21]]) as usize;
    let h = u16::from_le_bytes([d[data + 22], d[data + 23]]) as usize;
    if d[data + 26] != 28 { return None; }
    let extra_off = data + 32 + u32_at(d, data + 32);
    let extra_count = u32_at(d, data + 36);
    let mut compressed = 0usize;
    for j in 0..extra_count {
        let p = extra_off + j * 12;
        if u32_at(d, p) == 4 { let b = p + 4 + u32_at(d, p + 4); if u32_at(d, b) == 1 { compressed = u32_at(d, b + 12); } }
    }
    let start = u32_at(d, 0);
    let size = w * h * 4;
    let px = if compressed > 0 { lz4(&d[start..start + compressed], size) } else { d.get(start..start + size)?.to_vec() };
    Some(png_from_bgra(&px, w, h))
}

/// Radar vu du dessus + calage des coordonnées.
pub fn radar(map: &str, root: Option<&Path>) -> Option<Value> {
    let dir = cache_dir();
    for c in codes(map) {
        let (img, meta) = (dir.join(format!("{c}_radar.png")), dir.join(format!("{c}_radar.json")));
        if img.exists() && meta.exists() {
            let mut v: Value = serde_json::from_str(&std::fs::read_to_string(meta).ok()?).ok()?;
            v["image"] = json!(img.to_string_lossy());
            return Some(v);
        }
    }
    let root = root?;
    for c in codes(map) {
        let Some(txt) = read_entry(root, &format!("resource/overviews/{c}.txt")) else { continue };
        let tex = read_entry(root, &format!("panorama/images/overheadmaps/{c}_radar_psd.vtex_c")).or_else(|| read_entry(root, &format!("panorama/images/overheadmaps/{c}_radar_tga.vtex_c")));
        let Some(tex) = tex else { continue };
        let t = String::from_utf8_lossy(&txt);
        let num = |k: &str| regex::Regex::new(&format!(r#""{k}"\s+"(-?[\d.]+)""#)).ok()?.captures(&t).and_then(|c| c[1].parse::<f64>().ok());
        let (Some(px), Some(py), Some(sc)) = (num("pos_x"), num("pos_y"), num("scale")) else { continue };
        let Some(png) = vtex_to_png(&tex) else { continue };
        let img = dir.join(format!("{c}_radar.png"));
        std::fs::write(&img, png).ok()?;
        let info = json!({ "posX": px, "posY": py, "scale": sc });
        std::fs::write(dir.join(format!("{c}_radar.json")), info.to_string()).ok()?;
        let mut v = info; v["image"] = json!(img.to_string_lossy());
        return Some(v);
    }
    None
}

/// Icônes du fil des kills et des armes (SVG rangés tels quels dans les .vsvg_c).
pub fn icons(root: Option<&Path>) -> Result<Value> {
    let dir = cache_dir().join("icons");
    let done = dir.join("index.json");
    if done.exists() { return Ok(serde_json::from_str(&std::fs::read_to_string(done)?)?); }
    let root = root.ok_or_else(|| anyhow!("CS2 introuvable"))?;
    std::fs::create_dir_all(&dir)?;
    let re = regex::Regex::new(r"^panorama/images/(hud/deathnotice|icons/equipment)/([\w-]+)\.vsvg_c$").unwrap();
    let mut notice = serde_json::Map::new();
    let mut weapons = serde_json::Map::new();
    for key in keys_matching(root, |k| re.is_match(k)) {
        let caps = re.captures(&key).unwrap();
        let (kind, name) = (caps[1].to_string(), caps[2].to_string());
        let Some(data) = read_entry(root, &key) else { continue };
        let (Some(a), Some(b)) = (find(&data, b"<svg"), rfind(&data, b"</svg>")) else { continue };
        let hud = kind.starts_with("hud");
        let file = dir.join(format!("{}{}.svg", if hud { "n_" } else { "w_" }, name));
        std::fs::write(&file, &data[a..b + 6])?;
        if hud { notice.insert(name, json!(file.to_string_lossy())); } else { weapons.insert(name, json!(file.to_string_lossy())); }
    }
    let out = json!({ "notice": notice, "weapons": weapons, "dir": dir.to_string_lossy() });
    std::fs::write(done, out.to_string())?;
    Ok(out)
}
