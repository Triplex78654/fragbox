//! Accès à FFmpeg (livré à côté de l'app) et petites fonctions utilitaires.
use crate::ctx;
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use regex::Regex;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

pub fn path() -> PathBuf {
    // Pour les tests automatiques : FFmpeg indiqué à la main.
    if let Ok(p) = std::env::var("FRAGBOX_FFMPEG") { if !p.is_empty() { return PathBuf::from(p); } }
    let name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    for dir in [ctx::exe_dir(), ctx::exe_dir().join("binaries")] {
        let p = dir.join(name);
        if p.exists() {
            return p;
        }
    }
    // Tauri nomme parfois le binaire avec la cible.
    let alt = ctx::exe_dir().join(if cfg!(windows) { "ffmpeg-x86_64-pc-windows-msvc.exe" } else { "ffmpeg-x86_64-unknown-linux-gnu" });
    if alt.exists() {
        return alt;
    }
    PathBuf::from(name)
}

pub fn command() -> Command {
    let mut c = Command::new(path());
    ctx::hidden(&mut c);
    c
}

static TIME_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"time=(\d+):(\d+):([\d.]+)").unwrap());
static DUR_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"Duration: (\d+):(\d+):([\d.]+)").unwrap());

/// Lance FFmpeg ; rejette avec la fin du journal d'erreur. `on_progress` reçoit le temps traité en secondes.
pub async fn run_progress(args: &[String], mut on_progress: impl FnMut(f64) + Send) -> Result<String> {
    let mut cmd = command();
    cmd.arg("-hide_banner").arg("-y").args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| anyhow!("FFmpeg introuvable : {e}"))?;
    let mut err = child.stderr.take().unwrap();
    let mut log = String::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = err.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        let chunk = String::from_utf8_lossy(&buf[..n]).to_string();
        if let Some(c) = TIME_RE.captures_iter(&chunk).last() {
            let t = c[1].parse::<f64>().unwrap_or(0.0) * 3600.0 + c[2].parse::<f64>().unwrap_or(0.0) * 60.0 + c[3].parse::<f64>().unwrap_or(0.0);
            on_progress(t);
        }
        log.push_str(&chunk);
        if log.len() > 8000 {
            log = log[log.len() - 8000..].to_string();
        }
    }
    let status = child.wait().await?;
    if status.success() {
        Ok(log)
    } else {
        let tail: String = log.chars().rev().take(1500).collect::<Vec<_>>().into_iter().rev().collect();
        Err(anyhow!("FFmpeg a échoué ({}) :\n{}", status.code().unwrap_or(-1), tail))
    }
}

pub async fn run(args: &[String]) -> Result<String> {
    run_progress(args, |_| {}).await
}

pub fn args<I: IntoIterator<Item = S>, S: Into<String>>(it: I) -> Vec<String> {
    it.into_iter().map(Into::into).collect()
}

async fn probe(file: &Path) -> String {
    let out = command().arg("-hide_banner").arg("-i").arg(file).stdin(Stdio::null()).output().await;
    out.map(|o| String::from_utf8_lossy(&o.stderr).to_string()).unwrap_or_default()
}

/// Durée d'une vidéo en secondes.
pub async fn probe_duration(file: &Path) -> f64 {
    let s = probe(file).await;
    DUR_RE.captures(&s).map(|c| c[1].parse::<f64>().unwrap_or(0.0) * 3600.0 + c[2].parse::<f64>().unwrap_or(0.0) * 60.0 + c[3].parse::<f64>().unwrap_or(0.0)).unwrap_or(0.0)
}

/// Nombre de pistes audio.
pub async fn probe_audio_tracks(file: &Path) -> usize {
    let s = probe(file).await;
    Regex::new(r"Stream #\d+:\d+.*Audio:").unwrap().find_iter(&s).count()
}

/// Vérifie qu'un encodeur vidéo marche vraiment sur ce PC.
pub async fn encoder_works(name: &str) -> bool {
    run(&args(["-f", "lavfi", "-i", "color=c=black:s=640x360:d=0.3", "-c:v", name, "-f", "null", "-"])).await.is_ok()
}

/// Micros et entrées audio DirectShow de Windows.
pub async fn list_audio_devices() -> Vec<String> {
    let out = command().args(["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"]).stdin(Stdio::null()).output().await;
    let text = out.map(|o| String::from_utf8_lossy(&o.stderr).to_string()).unwrap_or_default();
    let re = Regex::new(r#""([^"]+)"\s*\(audio\)"#).unwrap();
    let mut v: Vec<String> = Vec::new();
    for c in re.captures_iter(&text) {
        let name = c[1].to_string();
        if !v.contains(&name) {
            v.push(name);
        }
    }
    v
}

pub async fn thumbnail(video: &Path, out: &Path, at: f64) -> Result<PathBuf> {
    if out.exists() {
        return Ok(out.to_path_buf());
    }
    run(&args([
        "-ss".to_string(), format!("{at}"), "-i".into(), video.to_string_lossy().into(),
        "-frames:v".into(), "1".into(), "-vf".into(), "scale=480:-2".into(), "-q:v".into(), "4".into(), out.to_string_lossy().into(),
    ])).await?;
    Ok(out.to_path_buf())
}

/// Arrête tous les FFmpeg lancés par Fragbox (enregistrement, conversions). Sans ça, un FFmpeg resté ouvert
/// empêche l'installeur de remplacer ffmpeg.exe pendant une mise à jour.
pub fn kill_ours() {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let p = path().to_string_lossy().replace('\'', "''");
        let script = format!("Get-Process ffmpeg -ErrorAction SilentlyContinue | Where-Object {{ $_.Path -eq '{p}' }} | Stop-Process -Force");
        let _ = std::process::Command::new("powershell").args(["-NoProfile", "-Command", &script]).creation_flags(0x08000000).status();
    }
}
