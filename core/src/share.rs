//! Partage : Discord (webhook), Cloudflare R2 (lien public), dossier Google Drive synchronisé.
use crate::{ctx, editor, library, settings};
use anyhow::{anyhow, Result};
use serde_json::json;
use std::path::Path;
use std::time::Duration;

const DISCORD_LIMIT: u64 = 10 * 1024 * 1024;

pub async fn to_discord(file: &Path, message: &str) -> Result<bool> {
    let hook = settings::get_str(&["discordWebhook"]);
    if hook.is_empty() { return Err(anyhow!("Ajoute l'adresse du webhook de ton salon Discord dans Réglages → Partage.")); }
    let size = std::fs::metadata(file)?.len();
    let temp = if size > DISCORD_LIMIT { Some(editor::shrink_to(file, DISCORD_LIMIT - 300 * 1024).await?) } else { None };
    let send = temp.clone().unwrap_or_else(|| file.to_path_buf());
    let meta = library::read_meta(file);
    let content = if message.is_empty() {
        let title = meta.get("title").and_then(|t| t.as_str()).unwrap_or("Nouveau clip");
        let map = ctx::s(&meta, "map");
        format!("**{title}**{}", if map.is_empty() { String::new() } else { format!(" sur {map}") })
    } else { message.to_string() };
    let bytes = tokio::fs::read(&send).await?;
    let name = file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "clip.mp4".into());
    let form = reqwest::multipart::Form::new()
        .text("payload_json", json!({ "content": content }).to_string())
        .part("files[0]", reqwest::multipart::Part::bytes(bytes).file_name(name).mime_str("video/mp4")?);
    let res = reqwest::Client::new().post(&hook).multipart(form).send().await?;
    if let Some(t) = temp { std::fs::remove_file(t).ok(); }
    if !res.status().is_success() { return Err(anyhow!("Discord a refusé l'envoi ({}).", res.status().as_u16())); }
    library::write_meta(file, json!({ "sharedDiscord": ctx::now_iso() }));
    Ok(true)
}

pub async fn to_r2(file: &Path) -> Result<String> {
    let s = settings::load();
    let r2 = &s["r2"];
    let (account, key_id, secret, bucket) = (ctx::s(r2, "accountId"), ctx::s(r2, "accessKeyId"), ctx::s(r2, "secretAccessKey"), ctx::s(r2, "bucket"));
    if account.is_empty() || key_id.is_empty() || secret.is_empty() || bucket.is_empty() {
        return Err(anyhow!("Remplis les accès Cloudflare R2 dans Réglages → Partage."));
    }
    let endpoint: url::Url = format!("https://{account}.r2.cloudflarestorage.com").parse()?;
    let b = rusty_s3::Bucket::new(endpoint, rusty_s3::UrlStyle::Path, bucket, "auto")?;
    let creds = rusty_s3::Credentials::new(key_id, secret);
    let clean: String = file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default().chars().map(|c| if c.is_alphanumeric() || ".-_".contains(c) { c } else { '_' }).collect();
    let key = format!("clips/{}-{clean}", chrono::Utc::now().timestamp_millis());
    use rusty_s3::S3Action;
    let url = b.put_object(Some(&creds), &key).sign(Duration::from_secs(3600));
    let body = tokio::fs::read(file).await?;
    let res = reqwest::Client::new().put(url).header("Content-Type", "video/mp4").body(body).send().await?;
    if !res.status().is_success() { return Err(anyhow!("Cloudflare R2 a refusé l'envoi ({}).", res.status().as_u16())); }
    let base = ctx::s(r2, "publicBaseUrl");
    let link = if base.is_empty() { key } else { format!("{}/{key}", base.trim_end_matches('/')) };
    library::write_meta(file, json!({ "link": link }));
    Ok(link)
}

pub fn to_drive(file: &Path) -> Result<String> {
    let dir = settings::get_str(&["driveDir"]);
    if dir.is_empty() { return Err(anyhow!("Choisis ton dossier Google Drive dans Réglages → Partage.")); }
    let dest = Path::new(&dir).join("Fragbox").join(file.file_name().unwrap_or_default());
    std::fs::create_dir_all(dest.parent().unwrap())?;
    std::fs::copy(file, &dest)?;
    library::write_meta(file, json!({ "drive": dest.to_string_lossy() }));
    Ok(dest.to_string_lossy().into())
}
