//! Pilotage de CS2 pendant la lecture d'une démo.
//!
//! La console réseau (`-netconport`) existe encore dans CS2 mais ne s'ouvre jamais : c'est pour ça que
//! « Filmer dans CS2 » lançait le jeu sans rien faire. À la place, Fragbox :
//! 1. lance CS2 avec `+exec fragbox_boot`, un fichier qui lie une touche à `exec fragbox_cmd` puis lit la démo ;
//! 2. pour chaque ordre, réécrit `cfg/fragbox_cmd.cfg` puis appuie sur cette touche dans la fenêtre de CS2.
//! Aucune modification du jeu, rien d'injecté dans son processus : seulement un appui de touche Windows.
use anyhow::{anyhow, Result};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Touche utilisée pour exécuter les ordres (nom CS2, code clavier matériel, touche étendue).
pub const KEY_NAME: &str = "INS";
const KEY_SCAN: u16 = 0x52;
const KEY_EXTENDED: bool = true;

pub const BOOT_CFG: &str = "fragbox_boot";
pub const CMD_CFG: &str = "fragbox_cmd";

/// Contenu du fichier lu au lancement : liaison de la touche, puis lecture de la démo.
pub fn boot_cfg(demo: &str) -> String {
    format!("// Écrit par Fragbox pour filmer une démo. Peut être supprimé.\nbind \"{KEY_NAME}\" \"exec {CMD_CFG}\"\nplaydemo {demo}\n")
}

/// Contenu d'un fichier d'ordres : une commande par ligne, sans guillemets parasites ni retours à la ligne cachés.
pub fn cmd_cfg(cmds: &[String]) -> String {
    let mut s = String::from("// Écrit par Fragbox. Peut être supprimé.\n");
    for c in cmds {
        let c = c.replace(['\r', '\n'], " ");
        if !c.trim().is_empty() { s.push_str(c.trim()); s.push('\n'); }
    }
    s
}

pub struct Ctl { cfg_dir: PathBuf }

impl Ctl {
    pub fn new(csgo_dir: &Path) -> Result<Ctl> {
        let cfg_dir = csgo_dir.join("cfg");
        if !cfg_dir.exists() { return Err(anyhow!("Dossier de configuration de CS2 introuvable : {}", cfg_dir.display())); }
        Ok(Ctl { cfg_dir })
    }

    pub fn write_boot(&self, demo: &str) -> Result<()> {
        std::fs::write(self.cfg_dir.join(format!("{BOOT_CFG}.cfg")), boot_cfg(demo))?;
        Ok(())
    }

    /// Envoie des commandes à CS2 : écrit le fichier d'ordres puis appuie sur la touche.
    pub async fn send(&self, cmds: &[&str]) -> Result<()> {
        let cmds: Vec<String> = cmds.iter().map(|c| c.to_string()).collect();
        std::fs::write(self.cfg_dir.join(format!("{CMD_CFG}.cfg")), cmd_cfg(&cmds))?;
        tokio::time::sleep(Duration::from_millis(120)).await;
        press_key()?;
        tokio::time::sleep(Duration::from_millis(350)).await;
        Ok(())
    }

    /// Remet tout comme avant : touche libérée, fichiers enlevés.
    pub async fn cleanup(&self) {
        let _ = self.send(&["cl_draw_only_deathnotices 0", "demo_timescale 1", &format!("unbind {KEY_NAME}")]).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let _ = std::fs::remove_file(self.cfg_dir.join(format!("{BOOT_CFG}.cfg")));
        let _ = std::fs::write(self.cfg_dir.join(format!("{CMD_CFG}.cfg")), "");
    }
}

/// Vrai si une fenêtre CS2 est ouverte.
pub fn window_open() -> bool { find_window().is_some() }

#[cfg(windows)]
fn find_window() -> Option<isize> {
    use windows_sys::Win32::UI::WindowsAndMessaging::FindWindowW;
    let title: Vec<u16> = "Counter-Strike 2\0".encode_utf16().collect();
    let h = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
    if h.is_null() { None } else { Some(h as isize) }
}
#[cfg(not(windows))]
fn find_window() -> Option<isize> { None }

/// Met CS2 au premier plan (pour qu'il reçoive la touche et qu'on le filme).
pub fn focus() -> bool {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        let Some(h) = find_window() else { return false };
        let h = h as windows_sys::Win32::Foundation::HWND;
        if GetForegroundWindow() == h { return true; }
        if IsIconic(h) != 0 { ShowWindow(h, SW_RESTORE); }
        // Windows refuse de changer la fenêtre active sauf juste après une touche : un appui sur Alt débloque.
        let alt = |up: bool| INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VK_MENU, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { 0 }, time: 0, dwExtraInfo: 0 } } };
        let seq = [alt(false), alt(true)];
        SendInput(2, seq.as_ptr(), std::mem::size_of::<INPUT>() as i32);
        SetForegroundWindow(h);
        std::thread::sleep(Duration::from_millis(150));
        return GetForegroundWindow() == h;
    }
    #[allow(unreachable_code)]
    false
}

fn press_key() -> Result<()> {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
        if !focus() { return Err(anyhow!("Impossible de mettre CS2 au premier plan. Clique sur la fenêtre de CS2 puis relance.")); }
        let ext = if KEY_EXTENDED { KEYEVENTF_EXTENDEDKEY } else { 0 };
        let key = |up: bool| INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: 0, wScan: KEY_SCAN, dwFlags: KEYEVENTF_SCANCODE | ext | if up { KEYEVENTF_KEYUP } else { 0 }, time: 0, dwExtraInfo: 0 } } };
        SendInput(1, [key(false)].as_ptr(), std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(Duration::from_millis(60));
        SendInput(1, [key(true)].as_ptr(), std::mem::size_of::<INPUT>() as i32);
        return Ok(());
    }
    #[allow(unreachable_code)]
    Err(anyhow!("Filmer dans CS2 n'est possible que sous Windows."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boot_binds_key_then_plays_demo() {
        let b = boot_cfg("fragbox/123");
        let lines: Vec<&str> = b.lines().filter(|l| !l.starts_with("//")).collect();
        assert_eq!(lines, vec!["bind \"INS\" \"exec fragbox_cmd\"", "playdemo fragbox/123"]);
    }

    #[test]
    fn cmd_file_strips_newlines_and_blanks() {
        let c = cmd_cfg(&["demo_pause".into(), "  ".into(), "spec_player \"a\nquit\"".into()]);
        let lines: Vec<&str> = c.lines().filter(|l| !l.starts_with("//")).collect();
        assert_eq!(lines, vec!["demo_pause", "spec_player \"a quit\""]);
    }
}
