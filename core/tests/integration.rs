//! Tests de bout en bout : FFmpeg (vidéo, pistes son, miniature), capture d'écran Windows, analyse d'une vraie démo.
//! Lancés à chaque compilation sur Windows avant de publier une version.
//!   FRAGBOX_FFMPEG    : chemin de ffmpeg (sinon « ffmpeg » du système)
//!   FRAGBOX_TEST_DEMO : chemin d'une démo CS2 (le test d'analyse est sauté sans elle)
use fragbox_core::{ffmpeg, stats};
use std::path::PathBuf;

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join("fragbox-tests");
    std::fs::create_dir_all(&d).unwrap();
    d.join(name)
}

/// Une vidéo comme celles de l'enregistreur : image + son du PC + micro sur deux pistes.
#[tokio::test]
async fn ffmpeg_makes_clip_with_two_audio_tracks() {
    let out = tmp("clip.mp4");
    ffmpeg::run(&ffmpeg::args([
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=60:duration=4",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
        "-f", "lavfi", "-i", "sine=frequency=880:duration=4",
        "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest",
        out.to_str().unwrap(),
    ])).await.expect("FFmpeg doit produire le clip");
    let dur = ffmpeg::probe_duration(&out).await;
    assert!((dur - 4.0).abs() < 0.3, "durée inattendue : {dur}");
    assert_eq!(ffmpeg::probe_audio_tracks(&out).await, 2);
    let thumb = ffmpeg::thumbnail(&out, &tmp("clip.jpg"), 1.0).await.expect("miniature");
    assert!(std::fs::metadata(thumb).unwrap().len() > 1000);
}

/// La capture d'écran de Windows fonctionne (gdigrab, le mode de secours de l'enregistreur).
/// Ignoré par défaut (les machines de compilation n'ont pas toujours d'écran) : `cargo test -- --ignored`.
#[cfg(windows)]
#[ignore]
#[tokio::test]
async fn windows_screen_capture() {
    let out = tmp("ecran.mp4");
    ffmpeg::run(&ffmpeg::args(["-f", "gdigrab", "-framerate", "30", "-t", "2", "-i", "desktop", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", out.to_str().unwrap()]))
        .await.expect("capture de l'écran");
    assert!(ffmpeg::probe_duration(&out).await > 1.0);
}

/// Analyse complète d'une vraie démo : 10 joueurs, des manches, des kills, des notes calculées.
#[test]
fn stats_from_real_demo() {
    let Ok(demo) = std::env::var("FRAGBOX_TEST_DEMO") else { eprintln!("FRAGBOX_TEST_DEMO absent : test sauté"); return };
    let v = stats::compute(std::path::Path::new(&demo)).expect("analyse").expect("stats");
    let players = v["players"].as_array().expect("joueurs");
    assert_eq!(players.len(), 10);
    let rounds = v["rounds"].as_array().map(|r| r.len()).unwrap_or(0);
    assert!(rounds >= 10, "trop peu de manches : {rounds}");
    let kills: i64 = players.iter().map(|p| p["k"].as_i64().unwrap_or(0)).sum();
    assert!(kills > 50, "trop peu de kills : {kills}");
    for p in players {
        let r = p["rating"].as_f64().expect("note");
        assert!(r.is_finite() && r.abs() < 30.0, "note aberrante pour {} : {r}", p["name"]);
    }
}
