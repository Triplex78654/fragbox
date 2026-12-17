//! Montage : découpe, vertical, ralenti, texte, son, et frag movies.
use crate::{ctx, ffmpeg, library};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const FONT: &str = "C\\:/Windows/Fonts/arialbd.ttf";

fn esc_text(t: &str) -> String {
    t.replace('\\', "\\\\").replace(':', "\\:").replace('\'', "\u{2019}").replace('%', "\\%")
}

pub fn video_codec_args(encoder: &str) -> Vec<String> {
    let v: &[&str] = match encoder {
        "h264_nvenc" => &["-c:v", "h264_nvenc", "-preset", "p5", "-cq", "21", "-b:v", "0"],
        "h264_amf" => &["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "20", "-qp_p", "22"],
        "h264_qsv" => &["-c:v", "h264_qsv", "-global_quality", "22"],
        _ => &["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"],
    };
    ffmpeg::args(v.iter().copied())
}

fn unique_name(dir: &Path, base: &str) -> PathBuf {
    let mut out = dir.join(format!("{base}.mp4"));
    let mut i = 2;
    while out.exists() {
        out = dir.join(format!("{base} {i}.mp4"));
        i += 1;
    }
    out
}

/// Exporte une version retouchée d'un clip, à côté de l'original.
pub async fn export_edit(opts: &Value, encoder: &str, on_progress: impl Fn(f64) + Send + Sync) -> Result<String> {
    let file = PathBuf::from(ctx::s(opts, "file"));
    let start = ctx::n(opts, "start");
    let end = ctx::n(opts, "end");
    let vertical = ctx::b(opts, "vertical");
    let slow = ctx::b(opts, "slow");
    let text = ctx::s(opts, "text");
    let volumes: Vec<f64> = opts.get("volumes").and_then(|v| v.as_array()).map(|a| a.iter().map(|x| x.as_f64().unwrap_or(1.0)).collect()).unwrap_or_default();
    let meta = library::read_meta(&file);
    let tracks = ffmpeg::probe_audio_tracks(&file).await;
    let duration = if end > 0.0 { end - start } else { ffmpeg::probe_duration(&file).await - start };
    let speed = if slow { 0.5 } else { 1.0 };

    let mut v: Vec<String> = Vec::new();
    if vertical { v.push("crop=ih*9/16:ih".into()); v.push("scale=1080:1920".into()); }
    if slow { v.push("setpts=2.0*PTS".into()); }
    if !text.is_empty() {
        v.push(format!("drawtext=fontfile='{FONT}':text='{}':fontcolor=white:fontsize=h/14:borderw=4:bordercolor=black@0.7:x=(w-text_w)/2:y=h*0.08", esc_text(&text)));
    }
    v.push("format=yuv420p".into());
    let mut filters = vec![format!("[0:v]{}[v]", v.join(","))];
    let mut map = ffmpeg::args(["-map", "[v]"]);
    if tracks > 0 {
        let mut parts = Vec::new();
        for i in 0..tracks {
            let vol = volumes.get(i).copied().unwrap_or(1.0);
            filters.push(format!("[0:a:{i}]volume={vol}{},aresample=48000[a{i}]", if slow { ",atempo=0.5" } else { "" }));
            parts.push(format!("[a{i}]"));
        }
        filters.push(if tracks > 1 { format!("{}amix=inputs={tracks}:normalize=0[a]", parts.join("")) } else { format!("{}anull[a]", parts[0]) });
        map.extend(ffmpeg::args(["-map", "[a]"]));
    }
    let suffix = [vertical.then_some("vertical"), slow.then_some("ralenti"), Some("montage")].into_iter().flatten().collect::<Vec<_>>().join(" ");
    let stem = file.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let out = unique_name(file.parent().unwrap_or(Path::new(".")), &format!("{stem} ({suffix})"));
    let mut args = ffmpeg::args(["-ss".to_string(), format!("{start}")]);
    if end > 0.0 { args.extend(ffmpeg::args(["-to".to_string(), format!("{end}")])); }
    args.extend(ffmpeg::args(["-i".to_string(), file.to_string_lossy().into(), "-filter_complex".into(), filters.join(";")]));
    args.extend(map);
    args.extend(video_codec_args(encoder));
    args.extend(ffmpeg::args(["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]));
    args.push(out.to_string_lossy().into());
    let total = duration / speed;
    ffmpeg::run_progress(&args, |t| on_progress((t / total).min(1.0))).await?;
    let title = format!("{} ({suffix})", meta.get("title").and_then(|t| t.as_str()).unwrap_or("Clip"));
    let mut m = meta.clone();
    m["title"] = json!(title); m["createdAt"] = json!(ctx::now_iso()); m["edited"] = json!(true); m["duration"] = json!(total);
    library::write_meta(&out, m);
    Ok(out.to_string_lossy().into())
}

/// Assemble plusieurs clips en un frag movie, avec titre et musique.
pub async fn frag_movie(opts: &Value, encoder: &str, on_progress: impl Fn(f64) + Send + Sync) -> Result<String> {
    let files: Vec<String> = opts.get("files").and_then(|f| f.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    if files.is_empty() { return Err(anyhow!("Choisis au moins un clip.")); }
    let title = { let t = ctx::s(opts, "title"); if t.is_empty() && opts.get("title").is_none() { "Frag movie".to_string() } else { t } };
    let music = ctx::s(opts, "music");
    let music_volume = opts.get("musicVolume").and_then(|x| x.as_f64()).unwrap_or(0.6);
    let game_volume = opts.get("gameVolume").and_then(|x| x.as_f64()).unwrap_or(0.8);
    let vertical = ctx::b(opts, "vertical");
    let (w, h) = if vertical { (1080, 1920) } else { (1920, 1080) };
    let mut inputs: Vec<String> = Vec::new();
    let mut filters: Vec<String> = Vec::new();
    let mut total = 0.0;
    for (i, f) in files.iter().enumerate() {
        inputs.extend(ffmpeg::args(["-i".to_string(), f.clone()]));
        let d = ffmpeg::probe_duration(Path::new(f)).await;
        let tracks = ffmpeg::probe_audio_tracks(Path::new(f)).await;
        total += d;
        let fit = if vertical { format!("crop=ih*9/16:ih,scale={w}:{h}") } else { format!("scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2") };
        filters.push(format!("[{i}:v]{fit},fps=60,setsar=1,format=yuv420p[v{i}]"));
        if tracks >= 2 {
            let parts: String = (0..tracks).map(|t| format!("[{i}:a:{t}]")).collect();
            filters.push(format!("{parts}amix=inputs={tracks}:normalize=0,volume={game_volume},aresample=48000,aformat=channel_layouts=stereo[a{i}]"));
        } else if tracks == 1 {
            filters.push(format!("[{i}:a:0]volume={game_volume},aresample=48000,aformat=channel_layouts=stereo[a{i}]"));
        } else {
            filters.push(format!("aevalsrc=0|0:d={d:.3}:s=48000[a{i}]"));
        }
    }
    let pairs: String = (0..files.len()).map(|i| format!("[v{i}][a{i}]")).collect();
    filters.push(format!("{pairs}concat=n={}:v=1:a=1[vc][ac]", files.len()));
    let mut v_out = "[vc]".to_string();
    if !title.is_empty() {
        filters.push(format!("[vc]drawtext=fontfile='{FONT}':text='{}':fontcolor=white:fontsize=h/9:borderw=6:bordercolor=black@0.6:x=(w-text_w)/2:y=(h-text_h)/2:enable='lt(t,2.5)':alpha='if(lt(t,2),1,(2.5-t)/0.5)'[vt]", esc_text(&title)));
        v_out = "[vt]".into();
    }
    let mut a_out = "[ac]".to_string();
    if !music.is_empty() {
        inputs.extend(ffmpeg::args(["-stream_loop".to_string(), "-1".into(), "-i".into(), music.clone()]));
        let mi = files.len();
        filters.push(format!("[{mi}:a]volume={music_volume},aresample=48000,aformat=channel_layouts=stereo,atrim=0:{total:.3},afade=t=out:st={:.3}:d=2[m]", (total - 2.0).max(0.0)));
        filters.push("[ac][m]amix=inputs=2:normalize=0:duration=first[am]".into());
        a_out = "[am]".into();
    }
    let clean: String = title.chars().filter(|c| !"<>:\"/\\|?*".contains(*c)).collect::<String>().trim().to_string();
    let out = unique_name(&library::movies_dir(), if clean.is_empty() { "Frag movie" } else { &clean });
    let mut args = inputs;
    args.extend(ffmpeg::args(["-filter_complex".to_string(), filters.join(";"), "-map".into(), v_out, "-map".into(), a_out]));
    args.extend(video_codec_args(encoder));
    args.extend(ffmpeg::args(["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]));
    args.push(out.to_string_lossy().into());
    ffmpeg::run_progress(&args, |t| on_progress((t / total).min(1.0))).await?;
    library::write_meta(&out, json!({ "title": title, "game": "Frag movie", "createdAt": ctx::now_iso(), "duration": total, "clips": files.len() }));
    Ok(out.to_string_lossy().into())
}

/// Réduit une vidéo pour qu'elle passe sous une taille donnée (pour Discord).
pub async fn shrink_to(file: &Path, max_bytes: u64) -> Result<PathBuf> {
    let d = ffmpeg::probe_duration(file).await.max(1.0);
    let kbps = ((max_bytes as f64 * 8.0 * 0.92 / d / 1000.0) as i64 - 128).max(300);
    let tracks = ffmpeg::probe_audio_tracks(file).await;
    let out = std::env::temp_dir().join(format!("fragbox-discord-{}.mp4", chrono::Utc::now().timestamp_millis()));
    let mut filters = vec!["[0:v]scale=-2:min(720\\,ih),format=yuv420p[v]".to_string()];
    let mut map = ffmpeg::args(["-map", "[v]"]);
    if tracks > 0 {
        let parts: String = (0..tracks).map(|t| format!("[0:a:{t}]")).collect();
        filters.push(if tracks > 1 { format!("{parts}amix=inputs={tracks}:normalize=0[a]") } else { format!("{parts}anull[a]") });
        map.extend(ffmpeg::args(["-map", "[a]"]));
    }
    let mut args = ffmpeg::args(["-i".to_string(), file.to_string_lossy().into(), "-filter_complex".into(), filters.join(";")]);
    args.extend(map);
    args.extend(ffmpeg::args(["-c:v".to_string(), "libx264".into(), "-preset".into(), "veryfast".into(), "-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{kbps}k"), "-bufsize".into(), format!("{}k", kbps * 2), "-c:a".into(), "aac".into(), "-b:a".into(), "128k".into(), "-ac".into(), "2".into(), "-movflags".into(), "+faststart".into()]));
    args.push(out.to_string_lossy().into());
    ffmpeg::run(&args).await?;
    Ok(out)
}
