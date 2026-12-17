//! Son du PC (écouteurs, haut-parleurs) sans « Mixage stéréo » : capture WASAPI en boucle,
//! envoyée à FFmpeg en PCM 48 kHz stéréo par un tube nommé.
use anyhow::Result;

pub const LOOPBACK: &str = "__loopback__";

#[cfg(windows)]
mod imp {
    use anyhow::{anyhow, Result};
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use once_cell::sync::Lazy;
    use std::sync::{mpsc, Mutex};
    use tokio::io::AsyncWriteExt;
    use tokio::net::windows::named_pipe::ServerOptions;

    struct Cap { stop: Option<mpsc::Sender<()>>, counter: u32 }
    static CAP: Lazy<Mutex<Cap>> = Lazy::new(|| Mutex::new(Cap { stop: None, counter: 0 }));

    pub async fn open_pipe() -> Result<String> {
        close_pipe();
        let name = { let mut c = CAP.lock().unwrap(); c.counter += 1; format!(r"\\.\pipe\fragbox-son-{}-{}", std::process::id(), c.counter) };
        let server = ServerOptions::new().first_pipe_instance(true).create(&name)?;
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        // Fil de capture : cpal ouvre la sortie par défaut en mode « loopback ».
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        std::thread::spawn(move || {
            let host = cpal::default_host();
            let Some(dev) = host.default_output_device() else { let _ = ready_tx.send(Err("aucune sortie audio".into())); return; };
            let Ok(cfg) = dev.default_output_config() else { let _ = ready_tx.send(Err("sortie audio illisible".into())); return; };
            let rate = cfg.sample_rate().0 as f64;
            let ch = cfg.channels() as usize;
            let mut pos = 0f64;
            let err_fn = |_e| {};
            let stream = dev.build_input_stream(&cfg.config(), move |data: &[f32], _| {
                // Rééchantillonnage simple vers 48 kHz stéréo.
                let frames = data.len() / ch.max(1);
                let step = rate / 48000.0;
                let mut out = Vec::with_capacity((frames as f64 / step) as usize * 8 + 8);
                while (pos as usize) < frames {
                    let i = pos as usize * ch;
                    let l = data[i];
                    let r = if ch > 1 { data[i + 1] } else { l };
                    out.extend_from_slice(&l.to_le_bytes());
                    out.extend_from_slice(&r.to_le_bytes());
                    pos += step;
                }
                pos -= frames as f64;
                let _ = tx.send(out);
            }, err_fn, None);
            match stream {
                Ok(s) => { let _ = s.play(); let _ = ready_tx.send(Ok(())); let _ = stop_rx.recv(); drop(s); }
                Err(e) => { let _ = ready_tx.send(Err(e.to_string())); }
            }
        });
        match ready_rx.recv_timeout(std::time::Duration::from_secs(5)) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(anyhow!("Son du PC indisponible : {e}.")),
            Err(_) => return Err(anyhow!("Son du PC : la capture ne démarre pas.")),
        }
        CAP.lock().unwrap().stop = Some(stop_tx);
        // Écrit le son dans le tube dès que FFmpeg s'y connecte. Silence si rien ne joue.
        tokio::spawn(async move {
            let mut server = server;
            if server.connect().await.is_err() { return; }
            let mut rx = rx;
            let mut last = std::time::Instant::now();
            loop {
                match tokio::time::timeout(std::time::Duration::from_millis(20), rx.recv()).await {
                    Ok(Some(buf)) => { last = std::time::Instant::now(); if server.write_all(&buf).await.is_err() { break; } }
                    Ok(None) => break,
                    Err(_) => {
                        // WASAPI ne donne rien quand aucun son ne sort : on comble avec du silence.
                        let gap = last.elapsed().as_secs_f64();
                        if gap >= 0.02 { let frames = (gap * 48000.0) as usize; last = std::time::Instant::now(); if server.write_all(&vec![0u8; frames * 8]).await.is_err() { break; } }
                    }
                }
            }
        });
        Ok(name)
    }

    pub fn close_pipe() {
        if let Some(s) = CAP.lock().unwrap().stop.take() { let _ = s.send(()); }
    }
}

#[cfg(not(windows))]
mod imp {
    use anyhow::{anyhow, Result};
    pub async fn open_pipe() -> Result<String> { Err(anyhow!("Son du PC disponible seulement sous Windows.")) }
    pub fn close_pipe() {}
}

pub async fn open_pipe() -> Result<String> { imp::open_pipe().await }
pub fn close_pipe() { imp::close_pipe() }
