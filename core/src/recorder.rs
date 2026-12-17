//! Enregistrement en continu : FFmpeg écrit des morceaux de 2 s en boucle,
//! et un clip assemble les derniers morceaux quand tu appuies sur la touche ou dis « clip ça ».
use crate::{ctx, ffmpeg, loopback, settings};
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const SEGMENT: u64 = 2;

pub const GAMES: &[(&str, &str)] = &[
    ("cs2.exe", "Counter-Strike 2"), ("r5apex.exe", "Apex Legends"), ("r5apex_dx12.exe", "Apex Legends"),
    ("fortniteclient-win64-shipping.exe", "Fortnite"), ("huntgame.exe", "Hunt: Showdown"),
    ("valorant-win64-shipping.exe", "Valorant"), ("leagueoflegends.exe", "League of Legends"),
    ("wow.exe", "World of Warcraft"), ("robloxplayerbeta.exe", "Roblox"), ("gmod.exe", "Garry's Mod"),
    ("rocketleague.exe", "Rocket League"), ("overwatch.exe", "Overwatch 2"),
];

struct State {
    child: Option<Child>,
    wanted: bool,
    encoder: Option<String>,
    game: Option<String>,
    failures: u32,
    last_error: String,
    generation: u64,
}

static ST: Lazy<Mutex<State>> = Lazy::new(|| Mutex::new(State { child: None, wanted: false, encoder: None, game: None, failures: 0, last_error: String::new(), generation: 0 }));

fn dir() -> PathBuf {
    std::env::temp_dir().join("fragbox-buffer")
}

pub fn status() -> Value {
    let s = ST.lock().unwrap();
    json!({ "recording": s.child.is_some(), "wanted": s.wanted, "encoder": s.encoder, "game": s.game, "error": s.last_error })
}

pub fn encoder() -> String {
    ST.lock().unwrap().encoder.clone().unwrap_or_else(|| "libx264".into())
}

pub fn current_game() -> Option<String> {
    ST.lock().unwrap().game.clone()
}

fn emit_status() {
    ctx::emit("rec:status", status());
}

async fn pick_encoder() -> String {
    let wanted = settings::get_str(&["encoder"]);
    if wanted != "auto" && !wanted.is_empty() {
        return wanted;
    }
    for e in ["h264_nvenc", "h264_amf", "h264_qsv"] {
        if ffmpeg::encoder_works(e).await {
            return e.into();
        }
    }
    "libx264".into()
}

fn build_args(encoder: &str, game_pipe: Option<&str>) -> Vec<String> {
    let s = settings::load();
    let fps = ctx::n(&s, "fps").max(10.0) as i64;
    let kbps = (ctx::n(&s, "bitrateMbps") * 1000.0).round() as i64;
    let mut a = ffmpeg::args(["-hide_banner", "-loglevel", "warning", "-y"]);
    let mut vf: Vec<String> = Vec::new();
    if ctx::s(&s, "captureMethod") == "ddagrab" {
        a.extend(ffmpeg::args(["-f".to_string(), "lavfi".into(), "-i".into(), format!("ddagrab=output_idx={}:framerate={fps}:draw_mouse=1", ctx::n(&s, "monitorIndex") as i64)]));
        vf.push("hwdownload".into());
        vf.push("format=bgra".into());
    } else {
        a.extend(ffmpeg::args(["-f".to_string(), "gdigrab".into(), "-framerate".into(), fps.to_string(), "-draw_mouse".into(), "1".into(), "-i".into(), "desktop".into()]));
    }
    let mut audio: Vec<(bool, String)> = Vec::new();
    let game_dev = ctx::s(&s, "gameAudioDevice");
    if let Some(p) = game_pipe {
        audio.push((true, p.to_string()));
    } else if !game_dev.is_empty() && game_dev != loopback::LOOPBACK {
        audio.push((false, game_dev));
    }
    let mic = ctx::s(&s, "micDevice");
    if !mic.is_empty() {
        audio.push((false, mic));
    }
    for (is_pipe, dev) in &audio {
        if *is_pipe {
            a.extend(ffmpeg::args(["-f".to_string(), "f32le".into(), "-ar".into(), "48000".into(), "-ac".into(), "2".into(), "-thread_queue_size".into(), "1024".into(), "-i".into(), dev.clone()]));
        } else {
            a.extend(ffmpeg::args(["-f".to_string(), "dshow".into(), "-audio_buffer_size".into(), "50".into(), "-thread_queue_size".into(), "1024".into(), "-i".into(), format!("audio={dev}")]));
        }
    }
    let h = ctx::n(&s, "outputHeight") as i64;
    if h > 0 {
        vf.push(format!("scale=-2:{h}"));
    }
    vf.push(if encoder == "libx264" { "format=yuv420p".into() } else { "format=nv12".into() });
    a.extend(ffmpeg::args(["-map".to_string(), "0:v".into(), "-vf".into(), vf.join(",")]));
    for i in 0..audio.len() {
        a.extend(ffmpeg::args(["-map".to_string(), format!("{}:a", i + 1)]));
    }
    a.extend(ffmpeg::args(["-c:v".to_string(), encoder.into(), "-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{kbps}k"), "-bufsize".into(), format!("{}k", kbps * 2), "-g".into(), fps.to_string(), "-keyint_min".into(), fps.to_string()]));
    match encoder {
        "h264_nvenc" => a.extend(ffmpeg::args(["-preset", "p4", "-rc", "cbr", "-forced-idr", "1"])),
        "h264_amf" => a.extend(ffmpeg::args(["-quality", "speed", "-rc", "cbr"])),
        "h264_qsv" => a.extend(ffmpeg::args(["-preset", "veryfast"])),
        "libx264" => a.extend(ffmpeg::args(["-preset", "ultrafast", "-tune", "zerolatency"])),
        _ => {}
    }
    if !audio.is_empty() {
        a.extend(ffmpeg::args(["-c:a", "aac", "-b:a", "160k", "-ar", "48000"]));
    }
    let wrap = (ctx::n(&s, "bufferSeconds") / SEGMENT as f64).ceil() as i64 + 4;
    a.extend(ffmpeg::args(["-f".to_string(), "segment".into(), "-segment_time".into(), SEGMENT.to_string(), "-segment_wrap".into(), wrap.to_string(), "-reset_timestamps".into(), "1".into(), "-segment_format".into(), "mpegts".into(), dir().join("buf%03d.ts").to_string_lossy().into()]));
    a
}

/// Démarre l'enregistrement (renvoie une tâche boîte : elle peut se relancer elle-même).
pub fn start() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(start_inner())
}

async fn start_inner() {
    {
        let mut s = ST.lock().unwrap();
        s.wanted = true;
        if s.child.is_some() {
            return;
        }
    }
    let enc = { ST.lock().unwrap().encoder.clone() };
    let enc = match enc { Some(e) => e, None => { let e = pick_encoder().await; ST.lock().unwrap().encoder = Some(e.clone()); e } };
    std::fs::remove_dir_all(dir()).ok();
    std::fs::create_dir_all(dir()).ok();
    let mut game_pipe = None;
    if settings::get_str(&["gameAudioDevice"]) == loopback::LOOPBACK {
        match loopback::open_pipe().await {
            Ok(p) => game_pipe = Some(p),
            Err(e) => ctx::emit("rec:error", json!(format!("{e} Le clip sera enregistré sans le son du PC."))),
        }
    }
    let args = build_args(&enc, game_pipe.as_deref());
    let mut cmd = std::process::Command::new(ffmpeg::path());
    ctx::hidden_std(&mut cmd);
    cmd.args(&args).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
    let mut s = ST.lock().unwrap();
    if !s.wanted || s.child.is_some() {
        return;
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => { s.last_error = format!("FFmpeg introuvable : {e}"); drop(s); emit_status(); return; }
    };
    let stderr = child.stderr.take();
    s.generation += 1;
    let gen = s.generation;
    s.child = Some(child);
    drop(s);
    emit_status();
    let started = Instant::now();
    // Surveille la fin du processus ; plantage → on réessaie, en mode compatible si ça échoue tout de suite.
    std::thread::spawn(move || {
        let mut log = String::new();
        if let Some(mut e) = stderr {
            use std::io::Read;
            let mut buf = [0u8; 2048];
            while let Ok(n) = e.read(&mut buf) {
                if n == 0 { break; }
                log.push_str(&String::from_utf8_lossy(&buf[..n]));
                if log.len() > 4000 { log = log[log.len() - 4000..].to_string(); }
            }
        }
        let code = {
            let mut s = ST.lock().unwrap();
            if s.generation != gen { return; }
            let code = s.child.as_mut().and_then(|c| c.wait().ok()).and_then(|st| st.code()).unwrap_or(-1);
            s.child = None;
            code
        };
        loopback::close_pipe();
        emit_status();
        let mut s = ST.lock().unwrap();
        if !s.wanted { return; }
        s.last_error = log.trim().lines().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" ");
        s.failures += 1;
        if started.elapsed() < Duration::from_secs(5) && s.failures >= 2 {
            if settings::get_str(&["captureMethod"]) == "ddagrab" { settings::save(json!({ "captureMethod": "gdigrab" })); }
            else if s.encoder.as_deref() != Some("libx264") { s.encoder = Some("libx264".into()); }
        }
        let retry = s.failures < 6;
        let msg = format!("L'enregistrement s'est arrêté (code {code}). {}", s.last_error);
        drop(s);
        ctx::emit("rec:error", json!(msg));
        if retry {
            std::thread::sleep(Duration::from_secs(3));
            if ST.lock().unwrap().wanted {
                tauri_free_spawn(start());
            }
        }
    });
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(8));
        let mut s = ST.lock().unwrap();
        if s.child.is_some() && s.generation == gen { s.failures = 0; s.last_error.clear(); }
    });
}

/// Lance une tâche asynchrone même depuis un fil sans runtime.
pub fn tauri_free_spawn<F: std::future::Future<Output = ()> + Send + 'static>(f: F) {
    match tokio::runtime::Handle::try_current() {
        Ok(h) => { h.spawn(f); }
        Err(_) => { std::thread::spawn(move || { tokio::runtime::Runtime::new().unwrap().block_on(f) }); }
    }
}

pub fn stop() {
    let mut s = ST.lock().unwrap();
    s.wanted = false;
    if let Some(c) = s.child.as_mut() {
        if let Some(stdin) = c.stdin.as_mut() { let _ = stdin.write_all(b"q"); let _ = stdin.flush(); }
        let gen = s.generation;
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1500));
            let mut s = ST.lock().unwrap();
            if s.generation == gen { if let Some(c) = s.child.as_mut() { let _ = c.kill(); } }
        });
    }
}

pub async fn restart() {
    stop();
    ST.lock().unwrap().encoder = None;
    tokio::time::sleep(Duration::from_millis(1800)).await;
    start().await;
}

/// Assemble les dernières secondes du tampon en un MP4.
pub async fn save_clip(seconds: Option<f64>, source: &str, meta: Value) -> Result<String> {
    let s = settings::load();
    let buffer = ctx::n(&s, "bufferSeconds");
    let len = seconds.unwrap_or(buffer).min(buffer);
    if !dir().exists() { return Err(anyhow!("L'enregistrement n'est pas lancé.")); }
    let mut parts: Vec<(PathBuf, std::time::SystemTime)> = std::fs::read_dir(dir())?.flatten()
        .filter(|e| e.path().extension().map(|x| x == "ts").unwrap_or(false))
        .filter_map(|e| { let m = e.metadata().ok()?; if m.len() == 0 { return None; } Some((e.path(), m.modified().ok()?)) })
        .collect();
    parts.sort_by_key(|p| p.1);
    if parts.is_empty() { return Err(anyhow!("Rien n'est encore enregistré : attends quelques secondes.")); }
    let need = (len / SEGMENT as f64).ceil() as usize + 1;
    let pick = &parts[parts.len().saturating_sub(need)..];
    let stamp = chrono::Utc::now();
    let game = meta.get("game").and_then(|g| g.as_str()).map(String::from).or_else(current_game).unwrap_or_else(|| "Bureau".into());
    let clean: String = game.chars().filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-' || *c == ' ').collect::<String>().trim().to_string();
    let local = chrono::Local::now();
    let base = format!("{} {}", if clean.is_empty() { "Clip" } else { &clean }, local.format("%Y-%m-%d %H-%M-%S"));
    let out_dir = PathBuf::from(ctx::s(&s, "clipsDir")).join(if clean.is_empty() { "Bureau" } else { &clean });
    std::fs::create_dir_all(&out_dir)?;
    let out = out_dir.join(format!("{base}.mp4"));
    let work = std::env::temp_dir().join(format!("fragbox-clip-{}", stamp.timestamp_millis()));
    std::fs::create_dir_all(&work)?;
    let mut list = String::new();
    for (i, (p, _)) in pick.iter().enumerate() {
        let copy = work.join(format!("p{i}.ts"));
        std::fs::copy(p, &copy)?;
        list.push_str(&format!("file '{}'\n", copy.to_string_lossy().replace('\\', "/").replace('\'', "'\\''")));
    }
    let list_file = work.join("list.txt");
    std::fs::write(&list_file, list)?;
    let joined = work.join("joined.ts");
    ffmpeg::run(&ffmpeg::args(["-f".to_string(), "concat".into(), "-safe".into(), "0".into(), "-i".into(), list_file.to_string_lossy().into(), "-map".into(), "0".into(), "-c".into(), "copy".into(), joined.to_string_lossy().into()])).await?;
    ffmpeg::run(&ffmpeg::args(["-sseof".to_string(), format!("-{len}"), "-i".into(), joined.to_string_lossy().into(), "-map".into(), "0".into(), "-c".into(), "copy".into(), "-bsf:a".into(), "aac_adtstoasc".into(), "-movflags".into(), "+faststart".into(), out.to_string_lossy().into()])).await?;
    std::fs::remove_dir_all(&work).ok();
    let mut info = json!({
        "title": if source == "voix" { "Clip vocal".to_string() } else { format!("Clip {game}") },
        "game": game, "source": source, "createdAt": stamp.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    });
    if let (Some(a), Value::Object(m)) = (info.as_object_mut(), meta) { for (k, v) in m { a.insert(k, v); } }
    std::fs::write(out.with_extension("json"), serde_json::to_string_pretty(&info)?)?;
    let mut ev = info.clone();
    ev["file"] = json!(out.to_string_lossy());
    ctx::emit("rec:clip", ev);
    Ok(out.to_string_lossy().into())
}

fn running_processes() -> String {
    #[cfg(windows)]
    {
        let mut c = std::process::Command::new("tasklist");
        ctx::hidden_std(&mut c);
        c.args(["/FO", "CSV", "/NH"]).output().map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase()).unwrap_or_default()
    }
    #[cfg(not(windows))]
    { String::new() }
}

pub fn cs2_running() -> bool {
    running_processes().contains("\"cs2.exe\"")
}

/// Regarde quel jeu tourne, pour nommer les clips et lancer l'enregistrement tout seul.
pub fn watch_games() {
    std::thread::spawn(|| loop {
        let running = running_processes();
        let found = GAMES.iter().find(|(exe, _)| running.contains(&format!("\"{exe}\""))).map(|(_, n)| n.to_string());
        let changed = { let mut s = ST.lock().unwrap(); if s.game != found { s.game = found.clone(); true } else { false } };
        if changed {
            let st = settings::load();
            if ctx::b(&st, "recordOnlyInGame") && st.get("autoRecord").and_then(|v| v.as_bool()) != Some(false) {
                if found.is_some() { tauri_free_spawn(start()); } else { stop(); }
            }
            emit_status();
        }
        std::thread::sleep(Duration::from_secs(5));
    });
}

/// Enregistre un clip filmé dans le replay 3D de Fragbox (vidéo WebM envoyée par l'interface), converti en MP4.
pub async fn import_3d(b64: &str, meta: Value) -> Result<String> {
    use base64::Engine;
    let data = base64::engine::general_purpose::STANDARD.decode(b64.trim()).map_err(|e| anyhow!("Vidéo 3D illisible : {e}"))?;
    if data.len() < 1000 { return Err(anyhow!("La vidéo 3D est vide.")); }
    let s = settings::load();
    let out_dir = PathBuf::from(ctx::s(&s, "clipsDir")).join("Counter-Strike 2");
    std::fs::create_dir_all(&out_dir)?;
    let stamp = chrono::Utc::now();
    let out = out_dir.join(format!("Counter-Strike 2 3D {}.mp4", chrono::Local::now().format("%Y-%m-%d %H-%M-%S")));
    let tmp = std::env::temp_dir().join(format!("fragbox-3d-{}.webm", stamp.timestamp_millis()));
    std::fs::write(&tmp, &data)?;
    let r = ffmpeg::run(&ffmpeg::args(["-i".to_string(), tmp.to_string_lossy().into(), "-c:v".into(), "libx264".into(), "-preset".into(), "veryfast".into(),
        "-crf".into(), "18".into(), "-pix_fmt".into(), "yuv420p".into(), "-r".into(), "60".into(), "-movflags".into(), "+faststart".into(), "-an".into(), out.to_string_lossy().into()])).await;
    std::fs::remove_file(&tmp).ok();
    r?;
    let mut info = json!({ "game": "Counter-Strike 2", "source": "3d", "kind": "3D", "createdAt": stamp.to_rfc3339_opts(chrono::SecondsFormat::Millis, true) });
    if let (Some(a), Value::Object(m)) = (info.as_object_mut(), meta) { for (k, v) in m { a.insert(k, v); } }
    std::fs::write(out.with_extension("json"), serde_json::to_string_pretty(&info)?)?;
    let mut ev = info.clone();
    ev["file"] = json!(out.to_string_lossy());
    ctx::emit("rec:clip", ev);
    Ok(out.to_string_lossy().into())
}
