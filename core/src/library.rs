//! Bibliothèque : tous les clips du dossier, avec leurs infos et miniatures.
use crate::{ctx, ffmpeg, settings};
use base64::Engine;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

fn thumbs_dir() -> PathBuf {
    let d = ctx::data_dir().join("thumbs");
    std::fs::create_dir_all(&d).ok();
    d
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if p.is_dir() && name != "Frag movies" {
            walk(&p, out);
        } else if p.is_file() && name.to_lowercase().ends_with(".mp4") {
            out.push(p);
        }
    }
}

pub fn meta_path(file: &Path) -> PathBuf {
    file.with_extension("json")
}

pub fn read_meta(file: &Path) -> Value {
    std::fs::read_to_string(meta_path(file)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(json!({}))
}

pub fn write_meta(file: &Path, patch: Value) -> Value {
    let mut m = read_meta(file);
    if let (Some(a), Value::Object(b)) = (m.as_object_mut(), patch) {
        for (k, v) in b {
            a.insert(k, v);
        }
    }
    std::fs::write(meta_path(file), serde_json::to_string_pretty(&m).unwrap_or_default()).ok();
    m
}

fn mtime_iso(p: &Path) -> String {
    std::fs::metadata(p).and_then(|m| m.modified()).map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_default()
}

/// Même nom de miniature que la version Electron (base64url de « chemin|taille », 60 derniers caractères).
pub fn thumb_path(file: &Path) -> PathBuf {
    let size = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
    let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!("{}|{}", file.to_string_lossy(), size));
    let key = if key.len() > 60 { key[key.len() - 60..].to_string() } else { key };
    thumbs_dir().join(format!("{key}.jpg"))
}

fn item(file: &Path) -> Value {
    let meta = read_meta(file);
    let stem = file.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let parent = file.parent().and_then(|p| p.file_name()).map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let mut o = Map::new();
    o.insert("file".into(), json!(file.to_string_lossy()));
    o.insert("title".into(), json!(stem));
    o.insert("game".into(), json!(parent));
    o.insert("createdAt".into(), json!(mtime_iso(file)));
    o.insert("size".into(), json!(std::fs::metadata(file).map(|m| m.len()).unwrap_or(0)));
    if let Value::Object(m) = meta {
        for (k, v) in m {
            o.insert(k, v);
        }
    }
    o.insert("thumb".into(), json!(thumb_path(file).to_string_lossy()));
    Value::Object(o)
}

pub fn list() -> Vec<Value> {
    let dir = PathBuf::from(settings::get_str(&["clipsDir"]));
    let mut files = Vec::new();
    walk(&dir, &mut files);
    let mut items: Vec<Value> = files.iter().map(|f| item(f)).collect();
    items.sort_by(|a, b| ctx::s(b, "createdAt").cmp(&ctx::s(a, "createdAt")));
    items
}

/// Miniatures et durées manquantes, un clip à la fois.
pub async fn enrich(items: Vec<Value>, on_each: impl Fn(Value)) {
    for mut it in items {
        let file = PathBuf::from(ctx::s(&it, "file"));
        let thumb = PathBuf::from(ctx::s(&it, "thumb"));
        let at = it.get("killOffsets").and_then(|k| k.as_array()).and_then(|a| a.first()).and_then(|x| x.as_f64()).map(|x| (x + 0.15).max(0.2)).unwrap_or(1.0);
        if !thumb.exists() && ffmpeg::thumbnail(&file, &thumb, at).await.is_err() {
            continue;
        }
        if ctx::n(&it, "duration") <= 0.0 {
            let d = ffmpeg::probe_duration(&file).await;
            write_meta(&file, json!({ "duration": d }));
            it["duration"] = json!(d);
        }
        on_each(it);
    }
}

pub fn remove(file: &Path) {
    let thumb = thumb_path(file);
    for f in [file.to_path_buf(), meta_path(file), thumb] {
        std::fs::remove_file(f).ok();
    }
}

pub fn movies_dir() -> PathBuf {
    let d = PathBuf::from(settings::get_str(&["clipsDir"])).join("Frag movies");
    std::fs::create_dir_all(&d).ok();
    d
}

pub fn list_movies() -> Vec<Value> {
    let d = movies_dir();
    let mut v: Vec<Value> = std::fs::read_dir(&d).into_iter().flatten().flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().map(|x| x == "mp4").unwrap_or(false))
        .map(|p| {
            let mut o = json!({
                "file": p.to_string_lossy(), "title": p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
                "createdAt": mtime_iso(&p), "thumb": thumb_path(&p).to_string_lossy()
            });
            if let (Some(a), Value::Object(m)) = (o.as_object_mut(), read_meta(&p)) {
                for (k, val) in m { a.insert(k, val); }
            }
            o
        })
        .collect();
    v.sort_by(|a, b| ctx::s(b, "createdAt").cmp(&ctx::s(a, "createdAt")));
    v
}
