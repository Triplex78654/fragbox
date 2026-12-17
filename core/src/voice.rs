//! Modèle de reconnaissance vocale française (Vosk), téléchargé une fois, remballé en .tar.gz pour le navigateur.
use crate::ctx;
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use std::io::Write;
use std::path::PathBuf;

const ZIP_URL: &str = "https://alphacephei.com/vosk/models/vosk-model-small-fr-0.22.zip";

fn dir() -> PathBuf { ctx::data_dir().join("voice") }
pub fn archive() -> PathBuf { dir().join("vosk-fr.tar.gz") }

pub async fn ensure() -> Result<PathBuf> {
    if archive().exists() { return Ok(archive()); }
    std::fs::create_dir_all(dir())?;
    let res = reqwest::get(ZIP_URL).await.map_err(|_| anyhow!("impossible de télécharger le modèle vocal. Vérifie ta connexion, puis réactive la commande vocale dans les réglages."))?;
    if !res.status().is_success() { return Err(anyhow!("Téléchargement du modèle vocal impossible ({}).", res.status().as_u16())); }
    let zip_path = dir().join("model.zip");
    let mut f = std::fs::File::create(&zip_path)?;
    let mut s = res.bytes_stream();
    while let Some(c) = s.next().await { f.write_all(&c?)?; }
    drop(f);
    let zip_path2 = zip_path.clone();
    let out = archive();
    tokio::task::spawn_blocking(move || -> Result<()> {
        let mut z = zip::ZipArchive::new(std::fs::File::open(&zip_path2)?)?;
        let gz = flate2::write::GzEncoder::new(std::fs::File::create(&out)?, flate2::Compression::default());
        let mut tar = tar::Builder::new(gz);
        for i in 0..z.len() {
            let mut e = z.by_index(i)?;
            if e.is_dir() { continue; }
            let name = e.name().to_string();
            // Le premier dossier de l'archive devient « model ».
            let rest = name.splitn(2, '/').nth(1).unwrap_or(&name).to_string();
            if rest.is_empty() { continue; }
            let mut buf = Vec::new();
            std::io::copy(&mut e, &mut buf)?;
            let mut h = tar::Header::new_gnu();
            h.set_size(buf.len() as u64); h.set_mode(0o644); h.set_cksum();
            tar.append_data(&mut h, format!("model/{rest}"), &buf[..])?;
        }
        tar.into_inner()?.finish()?;
        Ok(())
    }).await??;
    std::fs::remove_file(zip_path).ok();
    Ok(archive())
}
