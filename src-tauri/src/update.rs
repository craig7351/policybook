//! App updates from GitHub Releases (`latest.json`), signed with the updater key.
//!
//! - Installed Windows / macOS app / Linux AppImage: the updater plugin installs the new package.
//! - Windows portable exe: the signed portable exe is downloaded and swapped in place.
//! - Linux .deb or anything else: only tells the user a new version exists.
//!
//! Every package is verified against the public key in `tauri.conf.json` before it is used.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::{last_vault_file, read_vault_memory, Outcome};

const DAY_MS: u64 = 86_400_000;
const CHECK_FAILED: &str = "檢查更新失敗，請確認網路連線後再試。";
const INSTALL_FAILED: &str = "下載或安裝更新失敗，請稍後再試，或到下載頁手動更新。";
const NO_UPDATE: &str = "沒有待安裝的更新，請重新檢查。";

/// The update found by the last check, and download progress for the UI.
#[derive(Default)]
pub struct Pending {
    update: Mutex<Option<Update>>,
    done: AtomicU64,
    total: AtomicU64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Install,
    Portable,
    Manual,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Install => "install",
            Kind::Portable => "portable",
            Kind::Manual => "manual",
        }
    }
}

/// How this copy of the app can be updated.
fn kind() -> Kind {
    let exe = std::env::current_exe().ok();
    kind_for(
        exe.as_deref(),
        std::env::var_os("APPIMAGE").is_some(),
        std::env::consts::OS,
    )
}

fn kind_for(exe: Option<&Path>, appimage: bool, os: &str) -> Kind {
    match os {
        // The NSIS installer leaves uninstall.exe next to the app; the portable exe stands alone.
        "windows" => {
            let installed = exe
                .and_then(Path::parent)
                .is_some_and(|d| d.join("uninstall.exe").is_file());
            if installed {
                Kind::Install
            } else {
                Kind::Portable
            }
        }
        "macos" => {
            let in_bundle =
                exe.is_some_and(|e| e.parent().is_some_and(|d| d.ends_with("Contents/MacOS")));
            if in_bundle {
                Kind::Install
            } else {
                Kind::Manual
            }
        }
        "linux" if appimage => Kind::Install,
        _ => Kind::Manual,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn memory(app: &AppHandle) -> Value {
    read_vault_memory(app)
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

fn remember(app: &AppHandle, key: &str, value: Value) -> Outcome<()> {
    let mut body = memory(app);
    body[key] = value;
    let file = last_vault_file(app).ok_or("無法儲存設定。")?;
    let dir = file.parent().ok_or("無法儲存設定。")?;
    std::fs::create_dir_all(dir)
        .and_then(|_| std::fs::write(&file, body.to_string()))
        .map_err(|_| "無法儲存設定。".into())
}

fn auto_enabled(body: &Value) -> bool {
    body["autoUpdate"].as_bool().unwrap_or(true)
}

/// Whether a quiet startup check is due: enabled and not checked in the last day.
fn startup_check_due(body: &Value, now: u64) -> bool {
    auto_enabled(body)
        && body["lastUpdateCheck"]
            .as_u64()
            .is_none_or(|last| now.saturating_sub(last) >= DAY_MS || last > now)
}

#[tauri::command]
pub async fn update_options(app: AppHandle) -> Outcome<Value> {
    let body = memory(&app);
    Ok(json!({
        "auto": auto_enabled(&body),
        "kind": kind().name(),
        "lastCheck": body["lastUpdateCheck"].as_u64(),
    }))
}

#[tauri::command]
pub async fn set_auto_update(app: AppHandle, on: bool) -> Outcome<bool> {
    remember(&app, "autoUpdate", json!(on))?;
    Ok(on)
}

/// Looks for a newer release. `startup` checks stay quiet: at most once a day and only when
/// automatic checks are on, and errors are swallowed.
#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    pending: State<'_, Pending>,
    startup: bool,
) -> Outcome<Option<Value>> {
    if startup && !startup_check_due(&memory(&app), now_ms()) {
        return Ok(None);
    }
    let kind = kind();
    let mut builder = app.updater_builder();
    if kind == Kind::Portable {
        if let Some(target) = tauri_plugin_updater::target() {
            builder = builder.target(format!("{target}-portable"));
        }
    }
    let found = match builder.build() {
        Ok(updater) => updater.check().await,
        Err(e) => Err(e),
    };
    let found = match found {
        Ok(found) => found,
        Err(_) if startup => return Ok(None),
        Err(_) => return Err(CHECK_FAILED.into()),
    };
    let _ = remember(&app, "lastUpdateCheck", json!(now_ms()));
    let info = found.as_ref().map(|u| {
        json!({
            "version": u.version,
            "current": u.current_version,
            "notes": u.body.clone().unwrap_or_default(),
            "date": u.date.map(|d| d.unix_timestamp() * 1000),
            "kind": kind.name(),
        })
    });
    if let Ok(mut slot) = pending.update.lock() {
        *slot = found;
    }
    Ok(info)
}

/// Bytes downloaded so far and the expected total (0 when unknown).
#[tauri::command]
pub async fn update_progress(pending: State<'_, Pending>) -> Outcome<Value> {
    Ok(json!({
        "done": pending.done.load(Ordering::Relaxed),
        "total": pending.total.load(Ordering::Relaxed),
    }))
}

/// Downloads, verifies and installs the update found by the last check, then restarts.
#[tauri::command]
pub async fn install_update(app: AppHandle, pending: State<'_, Pending>) -> Outcome<bool> {
    let kind = kind();
    if kind == Kind::Manual {
        return Err("這個版本無法自動更新，請到下載頁下載新版。".into());
    }
    let update = pending
        .update
        .lock()
        .map_err(|_| NO_UPDATE)?
        .take()
        .ok_or(NO_UPDATE)?;
    pending.done.store(0, Ordering::Relaxed);
    pending.total.store(0, Ordering::Relaxed);
    let on_chunk = |len: usize, total: Option<u64>| {
        pending.done.fetch_add(len as u64, Ordering::Relaxed);
        pending.total.store(total.unwrap_or(0), Ordering::Relaxed);
    };
    // `download` verifies the signature before returning the bytes.
    let bytes = match update.download(on_chunk, || {}).await {
        Ok(bytes) => bytes,
        Err(_) => {
            if let Ok(mut slot) = pending.update.lock() {
                *slot = Some(update);
            }
            return Err(INSTALL_FAILED.into());
        }
    };
    match kind {
        Kind::Portable => {
            let exe = std::env::current_exe().map_err(|_| INSTALL_FAILED)?;
            replace_exe(&exe, &bytes)?;
            std::process::Command::new(&exe)
                .spawn()
                .map_err(|_| "已更新，但無法重新啟動，請手動開啟家保簿。")?;
            app.exit(0);
        }
        // Windows: starts the installer and exits. macOS / AppImage: replaced in place.
        _ => {
            update.install(&bytes).map_err(|_| INSTALL_FAILED)?;
            app.restart();
        }
    }
    Ok(true)
}

const RELEASES: &str = "https://github.com/craig7351/policybook/releases/latest";

/// Opens the download page in the default browser (fixed URL, nothing from the page).
#[tauri::command]
pub async fn open_release_page() -> Outcome<bool> {
    #[cfg(windows)]
    let opener = "explorer";
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let opener = "xdg-open";
    std::process::Command::new(opener)
        .arg(RELEASES)
        .spawn()
        .map(|_| true)
        .map_err(|_| format!("無法開啟瀏覽器，請自行前往 {RELEASES}"))
}

fn old_copy(exe: &Path) -> PathBuf {
    let mut name = exe.file_name().unwrap_or_default().to_os_string();
    name.push(".old");
    exe.with_file_name(name)
}

/// Swaps a running exe: Windows lets a running exe be renamed but not overwritten.
fn replace_exe(exe: &Path, bytes: &[u8]) -> Outcome<()> {
    let old = old_copy(exe);
    let _ = std::fs::remove_file(&old);
    std::fs::rename(exe, &old).map_err(|_| {
        "無法更新：這個資料夾沒有寫入權限。請把家保簿移到可寫入的位置，或到下載頁手動更新。"
    })?;
    if std::fs::write(exe, bytes).is_err() {
        let _ = std::fs::remove_file(exe);
        let _ = std::fs::rename(&old, exe);
        return Err(INSTALL_FAILED.into());
    }
    Ok(())
}

/// Removes the previous portable exe left behind by an update.
pub fn clean_up() {
    if let Ok(exe) = std::env::current_exe() {
        let old = old_copy(&exe);
        if old.is_file() {
            let _ = std::fs::remove_file(old);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_kind_follows_how_the_app_was_installed() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("policybook.exe");
        assert_eq!(kind_for(Some(&exe), false, "windows"), Kind::Portable);
        std::fs::write(dir.path().join("uninstall.exe"), b"x").unwrap();
        assert_eq!(kind_for(Some(&exe), false, "windows"), Kind::Install);

        let bundled = Path::new("/Applications/PolicyBook.app/Contents/MacOS/policybook");
        assert_eq!(kind_for(Some(bundled), false, "macos"), Kind::Install);
        assert_eq!(
            kind_for(Some(Path::new("/tmp/policybook")), false, "macos"),
            Kind::Manual
        );

        assert_eq!(kind_for(None, true, "linux"), Kind::Install);
        assert_eq!(kind_for(None, false, "linux"), Kind::Manual);
    }

    #[test]
    fn startup_checks_are_daily_and_can_be_turned_off() {
        let now = 10 * DAY_MS;
        assert!(startup_check_due(&json!({}), now));
        assert!(!startup_check_due(&json!({"autoUpdate": false}), now));
        assert!(!startup_check_due(
            &json!({"lastUpdateCheck": now - 1000}),
            now
        ));
        assert!(startup_check_due(
            &json!({"lastUpdateCheck": now - DAY_MS}),
            now
        ));
        // A clock that went backwards must not block checks forever.
        assert!(startup_check_due(
            &json!({"lastUpdateCheck": now + DAY_MS}),
            now
        ));
    }

    #[test]
    fn portable_exe_is_swapped_and_the_old_copy_cleaned() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("PolicyBook.exe");
        std::fs::write(&exe, b"old").unwrap();
        replace_exe(&exe, b"new").unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"new");
        assert_eq!(std::fs::read(old_copy(&exe)).unwrap(), b"old");
        assert!(old_copy(&exe).ends_with("PolicyBook.exe.old"));
    }
}
