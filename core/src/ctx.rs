//! Contexte partagé : dossier de données, envoi d'événements à l'interface, journal.
use once_cell::sync::OnceCell;
use serde_json::Value;
use std::path::PathBuf;

type Emitter = Box<dyn Fn(&str, Value) + Send + Sync>;

static DATA_DIR: OnceCell<PathBuf> = OnceCell::new();
static EXE_DIR: OnceCell<PathBuf> = OnceCell::new();
static EMIT: OnceCell<Emitter> = OnceCell::new();

/// À appeler une fois au démarrage.
pub fn init(data_dir: PathBuf, exe_dir: PathBuf, emit: impl Fn(&str, Value) + Send + Sync + 'static) {
    std::fs::create_dir_all(&data_dir).ok();
    let _ = DATA_DIR.set(data_dir);
    let _ = EXE_DIR.set(exe_dir);
    let _ = EMIT.set(Box::new(emit));
}

/// Dossier des données : le même que l'ancienne version (%APPDATA%\Fragbox), pour garder réglages et matchs.
pub fn data_dir() -> PathBuf {
    DATA_DIR.get().cloned().unwrap_or_else(|| dirs::config_dir().unwrap_or_else(std::env::temp_dir).join("Fragbox"))
}

/// Dossier de l'exécutable (FFmpeg est livré à côté).
pub fn exe_dir() -> PathBuf {
    EXE_DIR.get().cloned().unwrap_or_else(|| std::env::current_exe().ok().and_then(|p| p.parent().map(|x| x.to_path_buf())).unwrap_or_default())
}

pub fn emit(channel: &str, payload: Value) {
    if let Some(f) = EMIT.get() {
        f(channel, payload);
    }
}

/// Message du journal CS2 affiché dans l'onglet Matchs.
pub fn log(msg: impl Into<String>) {
    let m: String = msg.into();
    eprintln!("[cs2] {m}");
    emit("cs2:log", Value::String(m));
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Lit un champ texte d'un objet JSON.
pub fn s(v: &Value, k: &str) -> String {
    match v.get(k) {
        Some(Value::String(x)) => x.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}
pub fn n(v: &Value, k: &str) -> f64 {
    match v.get(k) {
        Some(Value::Number(x)) => x.as_f64().unwrap_or(0.0),
        Some(Value::String(x)) => x.parse().unwrap_or(0.0),
        Some(Value::Bool(b)) => if *b { 1.0 } else { 0.0 },
        _ => 0.0,
    }
}
pub fn b(v: &Value, k: &str) -> bool {
    match v.get(k) {
        Some(Value::Bool(x)) => *x,
        Some(Value::Number(x)) => x.as_f64().unwrap_or(0.0) != 0.0,
        Some(Value::String(x)) => !x.is_empty() && x != "0" && x != "false",
        _ => false,
    }
}

/// Commande sans fenêtre console sous Windows.
pub fn hidden(cmd: &mut tokio::process::Command) -> &mut tokio::process::Command {
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}
pub fn hidden_std(cmd: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}
