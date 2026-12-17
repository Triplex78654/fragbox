// Fragbox en Tauri : fenêtre, zone de notification, raccourci clavier, mises à jour,
// et un seul point d'entrée « call » qui reprend les canaux de l'ancienne version.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use fragbox_core::{cs2, ctx, editor, ffmpeg, library, map3d, recorder, settings, share, steam, voice};
use once_cell::sync::OnceCell;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

static APP: OnceCell<AppHandle> = OnceCell::new();
static CLIPPING: AtomicBool = AtomicBool::new(false);
static QUITTING: AtomicBool = AtomicBool::new(false);

fn send(ch: &str, v: Value) {
    if let Some(a) = APP.get() { let _ = a.emit(ch, v); }
}

fn arg(args: &[Value], i: usize) -> Value { args.get(i).cloned().unwrap_or(Value::Null) }
fn arg_s(args: &[Value], i: usize) -> String { args.get(i).and_then(|v| v.as_str()).unwrap_or("").to_string() }

/// Adresse du protocole fbx pour l'interface (http://fbx.localhost sous Windows).
fn proto_url(path: &str) -> String {
    if cfg!(windows) { format!("http://fbx.localhost/{path}") } else { format!("fbx://localhost/{path}") }
}

async fn clip_now(source: &str) -> Value {
    if CLIPPING.swap(true, Ordering::SeqCst) { return Value::Null; }
    send("rec:clipping", json!({ "source": source }));
    let r = recorder::save_clip(None, source, json!({})).await;
    CLIPPING.store(false, Ordering::SeqCst);
    match r { Ok(f) => json!(f), Err(e) => { send("rec:error", json!(e.to_string())); Value::Null } }
}

fn register_hotkey(app: &AppHandle) {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let key = { let k = settings::get_str(&["hotkey"]); if k.is_empty() { "F8".into() } else { k } };
    let accel = key.replace("Ctrl", "Control").replace("Cmd", "Super");
    if gs.on_shortcut(accel.as_str(), |_app, _s, ev| {
        if ev.state() == ShortcutState::Pressed { tauri::async_runtime::spawn(async { clip_now("touche").await; }); }
    }).is_err() {
        send("rec:error", json!(format!("La touche {key} est déjà prise ou n'est pas valide. Choisis-en une autre dans les réglages.")));
    }
}

fn update_state(status: &str, extra: Value) -> Value {
    let mut v = json!({ "status": status, "current": APP.get().map(|a| a.package_info().version.to_string()).unwrap_or_default(), "latest": null, "progress": 0, "error": "" });
    if let (Some(o), Value::Object(e)) = (v.as_object_mut(), extra) { for (k, x) in e { o.insert(k, x); } }
    send("update:state", v.clone());
    v
}

async fn pick_folder(app: &AppHandle) -> Option<String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |p| { let _ = tx.send(p); });
    rx.await.ok().flatten().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().to_string())
}
async fn pick_file(app: &AppHandle, name: &str, exts: Vec<String>) -> Option<String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let refs: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
    let mut d = app.dialog().file();
    if !refs.is_empty() { d = d.add_filter(name, &refs); }
    d.pick_file(move |p| { let _ = tx.send(p); });
    rx.await.ok().flatten().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
async fn call(app: AppHandle, ch: String, args: Vec<Value>) -> Result<Value, String> {
    dispatch(&app, &ch, &args).await.map_err(|e| e.to_string())
}

async fn dispatch(app: &AppHandle, ch: &str, a: &[Value]) -> anyhow::Result<Value> {
    Ok(match ch {
        "settings:get" => settings::public_view(),
        "settings:set" => {
            let mut patch = arg(a, 0);
            if patch["r2"]["secretAccessKey"].as_str() == Some("••••••••") { patch["r2"].as_object_mut().map(|o| o.remove("secretAccessKey")); }
            if patch.get("steam").is_some() { patch["steam"].as_object_mut().map(|o| o.remove("botRefreshToken")); }
            patch.as_object_mut().map(|o| o.remove("leetifyKey"));
            let before = settings::load();
            let after = settings::save(patch.clone());
            if patch.get("hotkey").is_some() && patch["hotkey"] != before["hotkey"] { register_hotkey(app); }
            let rec_keys = ["fps", "outputHeight", "bitrateMbps", "encoder", "captureMethod", "monitorIndex", "micDevice", "gameAudioDevice"];
            if rec_keys.iter().any(|k| patch.get(*k).is_some()) && ctx::b(&recorder::status(), "recording") { tauri::async_runtime::spawn(recorder::restart()); }
            if (patch.get("recordOnlyInGame").is_some() || patch.get("autoRecord").is_some()) && !ctx::b(&after, "recordOnlyInGame") && after["autoRecord"].as_bool() != Some(false) { tauri::async_runtime::spawn(recorder::start()); }
            settings::public_view()
        }
        "settings:pickFolder" => {
            let key = arg_s(a, 0);
            let v = pick_folder(app).await;
            if let (Some(p), false) = (&v, key.is_empty()) { settings::save(json!({ key: p })); }
            json!(v)
        }
        "pickFile" => {
            let f = arg(a, 0);
            let first = f.as_array().and_then(|x| x.first()).cloned().unwrap_or(json!({}));
            let exts: Vec<String> = first["extensions"].as_array().map(|e| e.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
            json!(pick_file(app, &ctx::s(&first, "name"), exts).await)
        }
        "audio:devices" => json!(ffmpeg::list_audio_devices().await),
        "rec:status" => recorder::status(),
        "rec:start" => { recorder::start().await; recorder::status() }
        "rec:stop" => { recorder::stop(); recorder::status() }
        "rec:clip" => clip_now(&{ let s = arg_s(a, 0); if s.is_empty() { "touche".to_string() } else { s } }).await,
        "rec:encoders" => {
            let mut out = Vec::new();
            for e in ["h264_nvenc", "h264_amf", "h264_qsv"] { if ffmpeg::encoder_works(e).await { out.push(e.to_string()); } }
            out.push("libx264".into());
            json!(out)
        }
        "clip:import3d" => json!(recorder::import_3d(&arg_s(a, 0), arg(a, 1)).await?),
        "lib:list" => {
            let items = library::list();
            let missing: Vec<Value> = items.iter().filter(|i| !Path::new(&ctx::s(i, "thumb")).exists() || ctx::n(i, "duration") <= 0.0).cloned().collect();
            if !missing.is_empty() { tauri::async_runtime::spawn(library::enrich(missing, |it| send("lib:item", it))); }
            json!(items)
        }
        "lib:remove" => { let f = arg_s(a, 0); library::remove(Path::new(&f)); cs2::forget_file(&f); json!(true) }
        "lib:reveal" => { let _ = app.opener().reveal_item_in_dir(arg_s(a, 0)); json!(true) }
        "lib:play" => { let _ = app.opener().open_path(arg_s(a, 0), None::<&str>); json!(true) }
        "lib:rename" => library::write_meta(Path::new(&arg_s(a, 0)), json!({ "title": arg_s(a, 1) })),
        "lib:tracks" => json!(ffmpeg::probe_audio_tracks(Path::new(&arg_s(a, 0))).await),
        "lib:openFolder" => { let _ = app.opener().open_path(settings::get_str(&["clipsDir"]), None::<&str>); json!(true) }
        "edit:export" => json!(editor::export_edit(&arg(a, 0), &recorder::encoder(), |p| send("progress", json!({ "job": "export", "p": p }))).await?),
        "movie:make" => json!(editor::frag_movie(&arg(a, 0), &recorder::encoder(), |p| send("progress", json!({ "job": "movie", "p": p }))).await?),
        "movie:list" => json!(library::list_movies()),
        "share:discord" => json!(share::to_discord(Path::new(&arg_s(a, 0)), "").await?),
        "share:r2" => { let url = share::to_r2(Path::new(&arg_s(a, 0))).await?; let _ = app.clipboard().write_text(url.clone()); json!(url) }
        "share:drive" => json!(share::to_drive(Path::new(&arg_s(a, 0)))?),
        "clipboard:write" => { let _ = app.clipboard().write_text(arg_s(a, 0)); json!(true) }
        "cs2:matches" => json!(cs2::with_map_images(cs2::list_matches())),
        "cs2:watch" => json!(cs2::watch_demo(&arg_s(a, 0)).await?),
        "cs2:replay" => cs2::replay_data(&arg_s(a, 0)).await?,
        "cs2:qrStart" => steam::qr_start().await?,
        "accounts:status" => { let mut v = steam::accounts_status().await; v["leetify"] = serde_json::json!({ "connected": fragbox_core::leetify::has_key() }); v }
        "leetify:validate" => fragbox_core::leetify::validate(&arg_s(a, 0)).await?,
        "leetify:sync" => serde_json::json!(fragbox_core::leetify::sync().await?),
        "leetify:forget" => { settings::save(serde_json::json!({ "leetifyKey": "" })); serde_json::json!(true) }
        "accounts:steamLogout" => steam::steam_logout(),
        "cs2:qrCancel" => { steam::qr_cancel(); json!(true) }
        "cs2:ranks" => cs2::load_ranks(),
        "cs2:refreshRanks" => steam::refresh_ranks().await?,
        "cs2:icons" => cs2::kill_icons().unwrap_or(Value::Null),
        "map3d:status" => map3d::status(&arg_s(a, 0)),
        "map3d:agentsStatus" => map3d::agents_status(),
        "map3d:agents" => map3d::build_agents(&cs2::find_cs2()?).await?,
        "map3d:build" => {
            let root = cs2::find_cs2()?;
            let textures = arg(a, 1)["textures"].as_bool().unwrap_or(true);
            map3d::build(&arg_s(a, 0), &root, textures, |p| send("map3d:progress", p)).await?
        }
        "cs2:fetchMatch" => cs2::fetch_match(&arg_s(a, 0)).await?,
        "cs2:sync" => json!(cs2::sync_matches(false).await?),
        "cs2:importDemo" => match pick_file(app, "Démo CS2", vec!["dem".into()]).await {
            Some(f) => cs2::import_demo(Path::new(&f)).await?,
            None => Value::Null,
        },
        "cs2:record" => {
            let o = arg(a, 1);
            let ticks: Vec<i64> = o["ticks"].as_array().map(|t| t.iter().filter_map(|x| x.as_i64()).collect()).unwrap_or_default();
            cs2::record_kills(&arg_s(a, 0), ticks, o["combine"].as_bool().unwrap_or(false)).await?
        }
        "cs2:recordQueue" => {
            let items: Vec<(String, Vec<i64>)> = arg(a, 0).as_array().cloned().unwrap_or_default().iter()
                .map(|it| (it["id"].as_str().unwrap_or("").to_string(), it["ticks"].as_array().map(|t| t.iter().filter_map(|x| x.as_i64()).collect()).unwrap_or_default())).collect();
            cs2::record_queue(items, arg(a, 1)["closeAfter"].as_bool().unwrap_or(true)).await?
        }
        "cs2:importReplays" => json!(cs2::import_replays().await),
        "cs2:botLogin" => anyhow::bail!("La connexion par mot de passe n'existe plus : utilise le QR code avec l'appli Steam."),
        "cs2:guardReply" => json!(true),
        "cs2:findGame" => json!(cs2::find_cs2()?.to_string_lossy()),
        "voice:model" => { voice::ensure().await?; json!(proto_url("voice/vosk-fr.tar.gz")) }
        "update:state" => update_state("idle", json!({})),
        "update:check" => {
            update_state("checking", json!({}));
            match app.updater()?.check().await {
                Ok(Some(u)) => update_state("available", json!({ "latest": u.version })),
                Ok(None) => update_state("uptodate", json!({})),
                Err(e) => { let t = e.to_string(); if t.contains("404") || t.contains("latest.json") { update_state("uptodate", json!({ "error": "Une nouvelle version est en cours de publication : réessaie dans quelques minutes." })) } else { update_state("error", json!({ "error": t })) } }
            }
        }
        "update:download" | "update:install" => {
            let Some(u) = app.updater()?.check().await? else { return Ok(update_state("uptodate", json!({}))) };
            update_state("downloading", json!({ "latest": u.version }));
            let mut got = 0usize;
            let latest = u.version.clone();
            // Sous Windows, l'installeur ferme Fragbox et ne le relance pas toujours : un petit relais le rouvre
            // une fois l'installation finie (l'instance unique évite un doublon s'il est déjà relancé).
            #[cfg(windows)]
            if let Ok(exe) = std::env::current_exe() {
                use std::os::windows::process::CommandExt;
                let script = format!("Start-Sleep -Seconds 20; Start-Process -FilePath '{}'", exe.to_string_lossy().replace('\'', "''"));
                let _ = std::process::Command::new("powershell").args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
                    .creation_flags(0x00000008 | 0x00000200 | 0x08000000).spawn();
            }
            // L'enregistrement et ses FFmpeg doivent être arrêtés, sinon l'installeur ne peut pas remplacer ffmpeg.exe.
            recorder::stop();
            tokio::time::sleep(std::time::Duration::from_millis(1800)).await;
            ffmpeg::kill_ours();
            u.download_and_install(|n, total| { got += n; if let Some(t) = total { update_state("downloading", json!({ "latest": latest, "progress": got as f64 / t as f64 })); } }, || {}).await?;
            update_state("ready", json!({ "progress": 1 }));
            app.restart();
        }
        "app:shortcut" => json!(true),
        "app:openExternal" => { let u = arg_s(a, 0); if u.starts_with("https://") { let _ = app.opener().open_url(u, None::<&str>); } json!(true) }
        "fileUrl" => json!(arg_s(a, 0)),
        _ => anyhow::bail!("Action inconnue : {ch}"),
    })
}

/// Fichiers servis à l'interface : modèle vocal et cartes 3D.
fn fbx_protocol(req: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let path = urlencoding_decode(req.uri().path().trim_start_matches('/'));
    let not_found = || tauri::http::Response::builder().status(404).header("Access-Control-Allow-Origin", "*").body(b"introuvable".to_vec()).unwrap();
    let file: PathBuf = if path == "voice/vosk-fr.tar.gz" { voice::archive() }
        else if let Some(rest) = path.strip_prefix("maps3d/") {
            let base = map3d::maps_dir();
            let f = base.join(rest);
            if rest.contains("..") || !f.starts_with(&base) { return not_found(); }
            f
        } else { return not_found() };
    if path.starts_with("maps3d/") && path.to_lowercase().ends_with(".png") {
        if let Some(data) = map3d::view_texture(&file) {
            return tauri::http::Response::builder().header("Content-Type", "image/png").header("Access-Control-Allow-Origin", "*").body(data).unwrap();
        }
    }
    match std::fs::read(&file) {
        Ok(data) => {
            let ty = if path.ends_with(".glb") { "model/gltf-binary" } else if path.ends_with(".png") { "image/png" } else if path.ends_with(".gz") { "application/gzip" } else { "application/octet-stream" };
            tauri::http::Response::builder().header("Content-Type", ty).header("Access-Control-Allow-Origin", "*").body(data).unwrap()
        }
        Err(_) => not_found(),
    }
}

fn urlencoding_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() + 0 && i + 2 <= b.len() - 1 + 1 {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) { out.push(v); i += 3; continue; }
        }
        out.push(b[i]); i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") { let _ = w.show(); let _ = w.unminimize(); let _ = w.set_focus(); }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .register_asynchronous_uri_scheme_protocol("fbx", |_ctx, req, responder| { std::thread::spawn(move || responder.respond(fbx_protocol(&req))); })
        .invoke_handler(tauri::generate_handler![call])
        .setup(|app| {
            let handle = app.handle().clone();
            let _ = APP.set(handle.clone());
            // Mêmes dossiers que l'ancienne version : réglages, matchs et clips sont repris tels quels.
            let data = dirs::config_dir().unwrap_or_default().join("Fragbox");
            let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|x| x.to_path_buf())).unwrap_or_default();
            ctx::init(data, exe_dir, |ch, v| {
                match ch {
                    "cs2:matches:changed" => send("cs2:matches", json!(cs2::with_map_images(cs2::list_matches()))),
                    "rec:clip" => {
                        send("rec:clip", v.clone());
                        let file = ctx::s(&v, "file");
                        tauri::async_runtime::spawn(async move {
                            if let Some(it) = library::list().into_iter().find(|x| ctx::s(x, "file") == file) { library::enrich(vec![it], |d| send("lib:item", d)).await; }
                        });
                    }
                    _ => send(ch, v),
                }
            });
            settings::load();

            let open = MenuItem::with_id(app, "open", "Ouvrir Fragbox", true, None::<&str>)?;
            let clip = MenuItem::with_id(app, "clip", "Clipper maintenant", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quitter", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &clip, &PredefinedMenuItem::separator(app)?, &quit])?;
            TrayIconBuilder::with_id("tray").icon(app.default_window_icon().unwrap().clone()).tooltip("Fragbox").menu(&menu)
                .on_menu_event(|app, e| match e.id().as_ref() {
                    "open" => show_main(app),
                    "clip" => { tauri::async_runtime::spawn(async { clip_now("touche").await; }); }
                    "quit" => { QUITTING.store(true, Ordering::SeqCst); recorder::stop(); std::thread::sleep(std::time::Duration::from_millis(1600)); ffmpeg::kill_ours(); app.exit(0); }
                    _ => {}
                })
                .on_tray_icon_event(|t, e| if let TrayIconEvent::Click { button: MouseButton::Left, .. } = e { show_main(t.app_handle()); })
                .build(app)?;

            register_hotkey(&handle);
            recorder::watch_games();
            cs2::start_auto();
            fragbox_core::gsi::start();
            if let Ok(root) = cs2::find_cs2() { fragbox_core::gsi::install_cfg(&root.join("game/csgo")); }
            if !ctx::b(&settings::load(), "recordOnlyInGame") && settings::load()["autoRecord"].as_bool() != Some(false) { tauri::async_runtime::spawn(recorder::start()); }
            // Vérifie les mises à jour au démarrage, puis toutes les 3 heures.
            let h2 = handle.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(20)).await;
                    if let Ok(u) = h2.updater() { if let Ok(Some(up)) = u.check().await { update_state("available", json!({ "latest": up.version })); } }
                    tokio::time::sleep(std::time::Duration::from_secs(3 * 3600)).await;
                }
            });
            Ok(())
        })
        .on_window_event(|w, e| {
            // Fermer la fenêtre la range dans la zone de notification : l'enregistrement continue.
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                if !QUITTING.load(Ordering::SeqCst) { api.prevent_close(); let _ = w.hide(); }
            }
        })
        .run(tauri::generate_context!())
        .expect("Fragbox n'a pas pu démarrer");
}
