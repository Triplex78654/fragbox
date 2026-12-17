//! Vraie carte en 3D : extraction de la carte de tes fichiers CS2 avec l'outil libre Source 2 Viewer
//! (ValveResourceFormat, MIT), une seule fois par carte, en .glb lu par la vue 3D.
use crate::ctx;
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};

const TOOL_URL: &str = "https://github.com/ValveResourceFormat/ValveResourceFormat/releases/latest/download/cli-windows-x64.zip";

fn tool_dir() -> PathBuf { ctx::data_dir().join("tools").join("source2viewer") }
pub fn maps_dir() -> PathBuf { let d = ctx::data_dir().join("maps3d"); std::fs::create_dir_all(&d).ok(); d }

pub fn code_of(map: &str) -> String {
    let k: String = map.to_lowercase().chars().filter(|c| !c.is_whitespace()).collect();
    let k = if k == "dustii" { "dust2".into() } else { k };
    if k.contains('_') { k } else { format!("de_{k}") }
}
fn glb_path(map: &str) -> PathBuf { let c = code_of(map); maps_dir().join(&c).join(format!("{c}.glb")) }

pub fn status(map: &str) -> Value {
    let f = glb_path(map);
    if f.exists() { json!({ "ready": true, "file": f.to_string_lossy(), "size": std::fs::metadata(&f).map(|m| m.len()).unwrap_or(0) }) }
    else { json!({ "ready": false, "toolReady": find_tool().is_some() }) }
}

fn find_tool() -> Option<PathBuf> {
    fn walk(d: &Path) -> Option<PathBuf> {
        for e in std::fs::read_dir(d).ok()?.flatten() {
            let p = e.path();
            if p.is_dir() { if let Some(x) = walk(&p) { return Some(x); } }
            else if p.file_name().map(|n| n.to_string_lossy().eq_ignore_ascii_case("Source2Viewer-CLI.exe")).unwrap_or(false) { return Some(p); }
        }
        None
    }
    walk(&tool_dir())
}

async fn ensure_tool(progress: &(dyn Fn(Value) + Send + Sync)) -> Result<PathBuf> {
    if let Some(p) = find_tool() { return Ok(p); }
    std::fs::create_dir_all(tool_dir())?;
    progress(json!({ "step": "tool", "p": 0, "text": "Téléchargement de Source 2 Viewer…" }));
    let res = reqwest::get(TOOL_URL).await?;
    if !res.status().is_success() { return Err(anyhow!("Téléchargement de Source 2 Viewer impossible ({}).", res.status().as_u16())); }
    let total = res.content_length().unwrap_or(0) as f64;
    let zip_path = tool_dir().join("cli.zip");
    let mut f = std::fs::File::create(&zip_path)?;
    let mut got = 0f64;
    let mut s = res.bytes_stream();
    while let Some(c) = s.next().await { let c = c?; got += c.len() as f64; f.write_all(&c)?; if total > 0.0 { progress(json!({ "step": "tool", "p": got / total, "text": "Téléchargement de Source 2 Viewer…" })); } }
    drop(f);
    progress(json!({ "step": "tool", "p": 1, "text": "Installation de Source 2 Viewer…" }));
    let dest = tool_dir();
    let zp = zip_path.clone();
    tokio::task::spawn_blocking(move || -> Result<()> { zip::ZipArchive::new(std::fs::File::open(&zp)?)?.extract(&dest)?; Ok(()) }).await??;
    std::fs::remove_file(zip_path).ok();
    find_tool().ok_or_else(|| anyhow!("Source 2 Viewer est introuvable après l'installation."))
}

pub async fn build(map: &str, root: &Path, textures: bool, progress: impl Fn(Value) + Send + Sync) -> Result<Value> {
    let code = code_of(map);
    let vpk = root.join("game/csgo/maps").join(format!("{code}.vpk"));
    if !vpk.exists() { return Err(anyhow!("La carte {code} n'est pas installée dans CS2.")); }
    let exe = ensure_tool(&progress).await?;
    let out_dir = maps_dir().join(&code);
    std::fs::remove_dir_all(&out_dir).ok();
    std::fs::create_dir_all(&out_dir)?;
    let mut args: Vec<String> = vec!["-i".into(), vpk.to_string_lossy().into(), "-f".into(), format!("maps/{code}.vmap_c"), "-o".into(), out_dir.join(format!("{code}.glb")).to_string_lossy().into(),
        "--gltf_export_format".into(), "glb".into(), "--game".into(), root.join("game/csgo").to_string_lossy().into()];
    if textures { args.push("--gltf_export_materials".into()); args.push("--gltf_textures_adapt".into()); }
    progress(json!({ "step": "map", "p": 0, "text": "Extraction de la carte depuis tes fichiers CS2 (quelques minutes)…" }));
    let mut cmd = tokio::process::Command::new(&exe);
    ctx::hidden(&mut cmd);
    let mut child = cmd.args(&args).current_dir(&out_dir).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| anyhow!("Source 2 Viewer n'a pas pu démarrer : {e}"))?;
    let err = child.stderr.take().unwrap();
    let err_tail = tokio::spawn(async move {
        let mut l = BufReader::new(err).lines();
        let mut t = Vec::new();
        while let Ok(Some(x)) = l.next_line().await { t.push(x); if t.len() > 3 { t.remove(0); } }
        t.join(" ")
    });
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut tail = Vec::new();
    while let Ok(Some(l)) = lines.next_line().await {
        let t = l.trim_start_matches("---").trim().to_string();
        if !t.is_empty() { progress(json!({ "step": "map", "p": null, "text": t.chars().take(120).collect::<String>() })); tail.push(t); if tail.len() > 3 { tail.remove(0); } }
    }
    let st = child.wait().await?;
    let errs = err_tail.await.unwrap_or_default();
    if !st.success() { return Err(anyhow!("L'extraction a échoué (code {}). {} {}", st.code().unwrap_or(-1), tail.join(" "), errs)); }
    let file = out_dir.join(format!("{code}.glb"));
    if !file.exists() {
        let mut glbs: Vec<PathBuf> = std::fs::read_dir(&out_dir)?.flatten().map(|e| e.path()).filter(|p| p.extension().map(|x| x == "glb").unwrap_or(false) && !p.to_string_lossy().contains("_physics")).collect();
        glbs.sort_by_key(|p| std::cmp::Reverse(std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)));
        let first = glbs.first().ok_or_else(|| anyhow!("L'outil n'a produit aucun fichier 3D."))?;
        std::fs::rename(first, &file)?;
    }
    if !agents_ready() {
        progress(json!({ "step": "map", "p": null, "text": "Extraction des modèles CT et T…" }));
        if let Err(e) = build_agents(root).await { ctx::log(&format!("Modèles CT/T : {e}")); }
    }
    progress(json!({ "step": "done", "p": 1, "text": "Carte 3D prête." }));
    Ok(status(map))
}

/// Vrais modèles des joueurs (SAS côté CT, Phoenix côté T), tirés de pak01_dir.vpk.
// Les fichiers sous characters/models/ ne sont que des coquilles (un cube orange de remplacement) :
// les vrais modèles sont sous agents/models/.
const AGENTS: [(&str, &str); 2] = [("ct", "agents/models/ctm_sas/ctm_sas.vmdl_c"), ("t", "agents/models/tm_phoenix/tm_phoenix.vmdl_c")];
/// Version des modèles extraits : les anciens (cubes) sont refaits automatiquement.
const AGENTS_VERSION: &str = "2";
fn agent_path(k: &str) -> PathBuf { maps_dir().join("agents").join(k).join(format!("{k}.glb")) }
fn agents_stamp() -> PathBuf { maps_dir().join("agents").join("version.txt") }
pub fn agents_ready() -> bool {
    std::fs::read_to_string(agents_stamp()).map(|v| v.trim() == AGENTS_VERSION).unwrap_or(false) && AGENTS.iter().all(|(k, _)| agent_path(k).exists())
}
pub fn agents_status() -> Value { json!({ "ready": agents_ready(), "toolReady": find_tool().is_some() }) }

pub async fn build_agents(root: &Path) -> Result<Value> {
    let exe = find_tool().ok_or_else(|| anyhow!("Source 2 Viewer n'est pas encore installé."))?;
    let pak = root.join("game/csgo/pak01_dir.vpk");
    if !agents_ready() { std::fs::remove_dir_all(maps_dir().join("agents")).ok(); }
    for (k, model) in AGENTS {
        let file = agent_path(k);
        if file.exists() { continue; }
        let dir = file.parent().unwrap().to_path_buf();
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir)?;
        let mut cmd = tokio::process::Command::new(&exe);
        ctx::hidden(&mut cmd);
        let out = cmd.args(["-i", &pak.to_string_lossy(), "-f", model, "-o", &file.to_string_lossy(), "--gltf_export_format", "glb", "--gltf_textures_adapt", "--game", &root.join("game/csgo").to_string_lossy()])
            .current_dir(&dir).stdout(Stdio::piped()).stderr(Stdio::piped()).output().await?;
        if !file.exists() {
            let mut glbs: Vec<PathBuf> = std::fs::read_dir(&dir)?.flatten().map(|e| e.path()).filter(|p| p.extension().map(|x| x == "glb").unwrap_or(false)).collect();
            glbs.sort_by_key(|p| std::cmp::Reverse(std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)));
            match glbs.first() {
                Some(g) => std::fs::rename(g, &file)?,
                None => return Err(anyhow!("Modèle {k} non extrait : {}", String::from_utf8_lossy(&out.stderr).chars().rev().take(300).collect::<String>().chars().rev().collect::<String>())),
            }
        }
        // Un fichier minuscule = cube de remplacement, pas un vrai modèle.
        if std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0) < 50_000 {
            std::fs::remove_file(&file).ok();
            return Err(anyhow!("Le modèle {k} extrait est vide (cube de remplacement)."));
        }
    }
    std::fs::write(agents_stamp(), AGENTS_VERSION)?;
    Ok(agents_status())
}

/// Textures servies à la vue 3D. Les cartes de CS2 en contiennent des centaines en 2K-4K : décodées telles
/// quelles, elles prenaient plus de 15 Go de mémoire. On ne garde que la couleur, réduite à 512 px (gardée en
/// cache), et on remplace les textures de relief, de rugosité et d'occlusion par un pixel neutre.
pub fn view_texture(file: &Path) -> Option<Vec<u8>> {
    let name = file.file_name()?.to_string_lossy().to_lowercase();
    let neutral = |rgba: [u8; 4]| -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(1, 1, image::Rgba(rgba));
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img).write_to(&mut out, image::ImageFormat::Png).ok();
        out.into_inner()
    };
    if name.contains("_normal") { return Some(neutral([128, 128, 255, 255])); }
    if name.contains("_orm") || name.contains("_ao_") || name.contains("rough") || name.contains("metal") || name.contains("_tmetalness") { return Some(neutral([255, 255, 0, 255])); }
    let cache = file.parent()?.join("_vue").join(file.file_name()?);
    if let Ok(b) = std::fs::read(&cache) { return Some(b); }
    let img = image::open(file).ok()?;
    let small = if img.width().max(img.height()) > 512 { img.thumbnail(512, 512) } else { img };
    let mut out = std::io::Cursor::new(Vec::new());
    small.write_to(&mut out, image::ImageFormat::Png).ok()?;
    let bytes = out.into_inner();
    std::fs::create_dir_all(cache.parent()?).ok();
    std::fs::write(&cache, &bytes).ok();
    Some(bytes)
}
