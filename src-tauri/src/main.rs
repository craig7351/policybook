#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod claude;
mod engines;
mod mask;
mod pdfpages;
mod update;
mod vault;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use engines::Engine;
use image::{
    codecs::jpeg::JpegEncoder, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    io::Cursor,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State, WebviewWindowBuilder};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use vault::Vault;

type Outcome<T> = Result<T, String>;
const WAIT: &str = "請先等目前操作結束。";
const NEED: &str = "請先選擇資料目錄。";
const BAD_PREVIEW: &str = "送出預覽無效或已過期，請重新確認。";
const NO_VAULT: &str = "資料目錄已切換。";
const LAST_VAULT: &str = "last-vault.json";
/// App identifier used before the PolicyBook rename; its settings are migrated once.
const OLD_IDENTIFIER: &str = "com.family-policy.desktop.trial";

#[derive(Default)]
struct Desk(Mutex<Inner>, Mutex<VecDeque<(u128, &'static str)>>);

/// Wall-clock time (Unix ms) of `START`, so renderer events can join the same timeline.
static START_WALL: std::sync::OnceLock<u128> = std::sync::OnceLock::new();

fn start_ms() -> u128 {
    START.get_or_init(Instant::now);
    *START_WALL.get_or_init(|| {
        let elapsed = START.get().map_or(0, |s| s.elapsed().as_millis());
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis())
            .saturating_sub(elapsed)
    })
}
#[derive(Default)]
struct Inner {
    vault: Option<Arc<Vault>>,
    images: Vec<Photo>,
    preview: Option<Preview>,
    executable: Option<String>,
    /// Picked or remembered Codex / Antigravity executables.
    codex_exe: Option<String>,
    agy_exe: Option<String>,
    busy: bool,
    selecting: bool,
    /// Progress of the running Claude request: start time, timeout, steps.
    started: Option<Instant>,
    limit: u64,
    steps: Vec<String>,
    /// Claude's quota as last reported during a run (`at` in ms).
    quota_claude: Option<Value>,
}

fn stamped(mut quota: Value) -> Value {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    quota["at"] = json!(now);
    quota
}
#[derive(Clone)]
struct Photo {
    id: String,
    name: String,
    /// Resized JPEG (base64) sent to Claude.
    data: String,
    /// The original file, copied into a policy folder after import.
    original: Arc<Vec<u8>>,
}
struct Preview {
    token: String,
    expires: Instant,
    request: Value,
    executable: Option<String>,
    engine: Engine,
}

impl Inner {
    fn exe_for(&self, engine: Engine) -> Option<String> {
        match engine {
            Engine::Claude => self.executable.clone(),
            Engine::Codex => self.codex_exe.clone(),
            Engine::Agy => self.agy_exe.clone(),
        }
    }
    fn set_exe(&mut self, engine: Engine, exe: Option<String>) {
        match engine {
            Engine::Claude => self.executable = exe,
            Engine::Codex => self.codex_exe = exe,
            Engine::Agy => self.agy_exe = exe,
        }
    }
}

impl Desk {
    fn guard(&self) -> Outcome<std::sync::MutexGuard<'_, Inner>> {
        self.0.lock().map_err(|_| WAIT.into())
    }
    fn log(&self, event: &'static str) {
        if let Ok(mut log) = self.1.lock() {
            if log.len() >= 400 {
                log.pop_front();
            }
            start_ms();
            log.push_back((START.get_or_init(Instant::now).elapsed().as_millis(), event));
        }
    }
    fn vault(&self) -> Outcome<Arc<Vault>> {
        self.guard()?.vault.clone().ok_or_else(|| NEED.into())
    }
    fn revoke(&self) -> Outcome<()> {
        self.guard()?.preview = None;
        Ok(())
    }
}

static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

async fn work<T: Send + 'static>(f: impl FnOnce() -> Outcome<T> + Send + 'static) -> Outcome<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| "操作未能完成。請查看 Debug 記錄。".to_string())?
}

/// Opens a vault and reconciles the remembered Claude executable: a path stored
/// in the vault wins; otherwise the one already chosen this session is stored.
fn open_vault(path: &Path, current_exe: Option<String>) -> Outcome<(Arc<Vault>, Option<String>)> {
    let vault = Vault::open(path)?;
    let _ = vault.expire_trash(); // 最近刪除 older than 30 days; best effort
    let saved = vault
        .claude_executable()
        .filter(|exe| Path::new(exe).is_file());
    if saved.is_none() {
        if let Some(exe) = &current_exe {
            let _ = vault.set_claude_executable(exe);
        }
    }
    Ok((Arc::new(vault), saved))
}

fn last_vault_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join(LAST_VAULT))
}

/// Up to this many folders are remembered for Settings → 最近用過的資料夾.
const MAX_RECENT: usize = 6;

fn read_last_vault(app: &AppHandle) -> Option<PathBuf> {
    let value = read_vault_memory(app)?;
    let root = PathBuf::from(value["root"].as_str()?);
    root.is_absolute().then_some(root)
}

/// Remembered folders, most recent first (older files only have `root`).
fn recent_roots(app: &AppHandle) -> Vec<PathBuf> {
    let Some(value) = read_vault_memory(app) else {
        return Vec::new();
    };
    let mut list: Vec<PathBuf> = value["recent"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(PathBuf::from)
                .collect()
        })
        .unwrap_or_default();
    if list.is_empty() {
        list.extend(value["root"].as_str().map(PathBuf::from));
    }
    list.retain(|p| p.is_absolute());
    list.truncate(MAX_RECENT);
    list
}

fn same_root(a: &Path, b: &Path) -> bool {
    display_root(a).to_lowercase() == display_root(b).to_lowercase()
}

fn write_vault_memory(app: &AppHandle, root: Option<&Path>, recent: &[PathBuf]) -> bool {
    let Some(file) = last_vault_file(app) else {
        return false;
    };
    let Some(dir) = file.parent() else {
        return false;
    };
    let recent: Vec<String> = recent
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    // Keep other remembered options (askOnStart) when the folder list changes.
    let mut body = read_vault_memory(app)
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    body["root"] = json!(root.map(|r| r.to_string_lossy().into_owned()));
    body["recent"] = json!(recent);
    let body = body.to_string();
    std::fs::create_dir_all(dir).is_ok() && std::fs::write(&file, body).is_ok()
}

fn read_vault_memory(app: &AppHandle) -> Option<Value> {
    let file = last_vault_file(app)?;
    let text = std::fs::read_to_string(&file).ok().or_else(|| {
        // First start after the rename: carry the chosen folder over.
        let old = app
            .path()
            .config_dir()
            .ok()?
            .join(OLD_IDENTIFIER)
            .join(LAST_VAULT);
        let text = std::fs::read_to_string(old).ok()?;
        if let Some(dir) = file.parent() {
            if std::fs::create_dir_all(dir).is_ok() {
                let _ = std::fs::write(&file, &text);
            }
        }
        Some(text)
    })?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

fn write_last_vault(app: &AppHandle, root: &Path) -> bool {
    let mut recent = recent_roots(app);
    recent.retain(|p| !same_root(p, root));
    recent.insert(0, root.to_path_buf());
    recent.truncate(MAX_RECENT);
    write_vault_memory(app, Some(root), &recent)
}

#[tauri::command]
async fn recent_vaults(app: AppHandle, desk: State<'_, Desk>) -> Outcome<Vec<Value>> {
    let current = desk.guard()?.vault.as_ref().map(|v| v.root().to_path_buf());
    work(move || {
        Ok(recent_roots(&app)
            .iter()
            .enumerate()
            .map(|(i, p)| {
                json!({"index": i, "root": display_root(p), "exists": p.is_dir(), "name": vault::peek_profile_name(p),
                       "current": current.as_deref().is_some_and(|c| same_root(c, p))})
            })
            .collect())
    })
    .await
}

/// Opens a folder from the remembered list. Only an index crosses IPC, never a path.
#[tauri::command]
async fn open_recent_vault(app: AppHandle, desk: State<'_, Desk>, index: usize) -> Outcome<Value> {
    let current_exe = {
        let mut s = desk.guard()?;
        if s.selecting || s.busy {
            return Err(WAIT.into());
        }
        s.selecting = true;
        s.preview = None;
        s.executable.clone()
    };
    let reader = app.clone();
    let result = work(move || {
        let root = recent_roots(&reader)
            .into_iter()
            .nth(index)
            .ok_or("找不到這筆資料夾記錄。")?;
        if !root.is_dir() {
            return Err("這個資料夾已不存在或無法存取。".into());
        }
        open_vault(&root, current_exe)
    })
    .await;
    let mut s = desk.guard()?;
    s.selecting = false;
    match result {
        Ok((vault, saved)) => {
            desk.log("recent_vault_opened");
            Ok(activate(&app, &desk, &mut s, vault, saved))
        }
        Err(e) => {
            desk.log("recent_vault_error");
            Err(e)
        }
    }
}

#[tauri::command]
async fn forget_recent_vault(app: AppHandle, index: usize) -> Outcome<bool> {
    work(move || {
        let mut recent = recent_roots(&app);
        if index >= recent.len() {
            return Ok(false);
        }
        recent.remove(index);
        let root = read_last_vault(&app);
        Ok(write_vault_memory(&app, root.as_deref(), &recent))
    })
    .await
}

/// Startup options: whether to ask which person to open, and the remembered people.
#[tauri::command]
async fn start_options(app: AppHandle) -> Outcome<Value> {
    work(move || {
        let ask = read_vault_memory(&app)
            .and_then(|v| v["askOnStart"].as_bool())
            .unwrap_or(false);
        let users = recent_roots(&app).iter().filter(|p| p.is_dir()).count();
        Ok(json!({"askOnStart": ask, "users": users}))
    })
    .await
}

#[tauri::command]
async fn set_ask_on_start(app: AppHandle, ask: bool) -> Outcome<bool> {
    work(move || {
        let mut body = read_vault_memory(&app)
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        body["askOnStart"] = json!(ask);
        let file = last_vault_file(&app).ok_or("無法儲存設定。")?;
        let dir = file.parent().ok_or("無法儲存設定。")?;
        std::fs::create_dir_all(dir)
            .and_then(|_| std::fs::write(&file, body.to_string()))
            .map_err(|_| "無法儲存設定。")?;
        Ok(ask)
    })
    .await
}

/// Names the person the open folder belongs to.
#[tauri::command]
async fn set_profile_name(desk: State<'_, Desk>, name: String) -> Outcome<String> {
    let vault = desk.vault()?;
    let result = work(move || vault.set_profile_name(&name)).await;
    desk.log(if result.is_ok() {
        "profile_named"
    } else {
        "profile_name_error"
    });
    result
}

/// 最近刪除: list, restore, or delete for good (`id: None` empties it).
#[tauri::command]
async fn list_trash(desk: State<'_, Desk>) -> Outcome<Vec<Value>> {
    let vault = desk.vault()?;
    work(move || vault.list_trash()).await
}

#[tauri::command]
async fn restore_trash(desk: State<'_, Desk>, id: String) -> Outcome<String> {
    let vault = desk.vault()?;
    let result = work(move || vault.restore_trash(&id)).await;
    desk.log(if result.is_ok() {
        "trash_restored"
    } else {
        "trash_restore_error"
    });
    result
}

#[tauri::command]
async fn delete_trash(desk: State<'_, Desk>, id: Option<String>) -> Outcome<usize> {
    let vault = desk.vault()?;
    let result = work(move || vault.delete_trash(id.as_deref())).await;
    desk.log(if result.is_ok() {
        "trash_deleted"
    } else {
        "trash_delete_error"
    });
    result
}

#[tauri::command]
async fn get_prefs(desk: State<'_, Desk>) -> Outcome<Value> {
    let vault = desk.vault()?;
    let prefs = work(move || vault.prefs()).await?;
    Ok(json!({"prefs": prefs, "version": env!("CARGO_PKG_VERSION")}))
}

#[tauri::command]
async fn save_prefs(desk: State<'_, Desk>, prefs: Value) -> Outcome<Value> {
    let vault = desk.vault()?;
    let result = work(move || vault.save_prefs(prefs)).await;
    desk.log(if result.is_ok() {
        "prefs_saved"
    } else {
        "prefs_save_error"
    });
    result
}

#[tauri::command]
async fn open_vault_folder(desk: State<'_, Desk>) -> Outcome<bool> {
    let vault = desk.vault()?;
    reveal(vault.root())
}

/// Shows a folder in the system file manager.
fn reveal(dir: &Path) -> Outcome<bool> {
    #[cfg(windows)]
    let opener = "explorer";
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let opener = "xdg-open";
    std::process::Command::new(opener)
        .arg(display_root(dir))
        .spawn()
        .map_err(|_| "無法開啟資料夾。")?;
    Ok(true)
}

/// Installs an opened vault into the session and returns the renderer answer.
fn activate(
    app: &AppHandle,
    desk: &Desk,
    s: &mut Inner,
    vault: Arc<Vault>,
    saved: Option<String>,
) -> Value {
    let restored = saved.is_some();
    if restored {
        s.executable = saved;
        desk.log("claude_path_restored");
    }
    for engine in [Engine::Codex, Engine::Agy] {
        let exe = vault
            .executable_setting(engine.setting())
            .filter(|exe| Path::new(exe).is_file());
        s.set_exe(engine, exe);
    }
    desk.log(if write_last_vault(app, vault.root()) {
        "last_vault_saved"
    } else {
        "last_vault_save_error"
    });
    // Engines whose remembered executable no longer exists (worth telling the user).
    let missing: Vec<&str> = [Engine::Claude, Engine::Codex, Engine::Agy]
        .into_iter()
        .filter(|e| {
            let remembered = match e {
                Engine::Claude => vault.claude_executable(),
                _ => vault.executable_setting(e.setting()),
            };
            remembered.is_some_and(|exe| !Path::new(&exe).is_file())
        })
        .map(|e| e.label())
        .collect();
    let answer = json!({"root": display_root(vault.root()), "name": vault.profile_name(),
                        "claudeRestored": restored, "missingExe": missing});
    s.vault = Some(vault);
    s.images.clear();
    desk.log("vault_ready");
    answer
}

#[tauri::command]
async fn pick_vault(app: AppHandle, desk: State<'_, Desk>) -> Outcome<Option<Value>> {
    let current_exe = {
        let mut s = desk.guard()?;
        if s.selecting || s.busy {
            return Err(WAIT.into());
        }
        s.selecting = true;
        s.preview = None;
        s.executable.clone()
    };
    desk.log("folder_dialog_opening");
    let dialog_app = app.clone();
    let result = work(move || {
        let app = dialog_app;
        let dialog = app.dialog().file().set_title("選擇家保簿資料目錄");
        let choice = match app.get_webview_window("main") {
            Some(window) => dialog.set_parent(&window).blocking_pick_folder(),
            None => return Err("找不到主畫面。".into()),
        };
        match choice {
            None => Ok(None),
            Some(path) => {
                let path = path.into_path().map_err(|_| "無法選擇這個資料目錄。")?;
                open_vault(&path, current_exe).map(Some)
            }
        }
    })
    .await;
    let mut s = desk.guard()?;
    s.selecting = false;
    match result {
        Ok(Some((vault, saved))) => Ok(Some(activate(&app, &desk, &mut s, vault, saved))),
        Ok(None) => {
            desk.log("folder_dialog_cancelled");
            Ok(None)
        }
        Err(e) => {
            desk.log("vault_error");
            Err(e)
        }
    }
}

/// Reopens the folder used last time, if it still exists. Never shows a dialog;
/// any failure simply returns `None` so the welcome screen stays.
#[tauri::command]
async fn open_last_vault(app: AppHandle, desk: State<'_, Desk>) -> Outcome<Option<Value>> {
    let current_exe = {
        let mut s = desk.guard()?;
        if s.selecting || s.busy || s.vault.is_some() {
            return Ok(None);
        }
        s.selecting = true;
        s.executable.clone()
    };
    let reader = app.clone();
    let result = work(move || {
        Ok(match read_last_vault(&reader) {
            Some(root) if root.is_dir() => open_vault(&root, current_exe).ok(),
            _ => None,
        })
    })
    .await;
    let mut s = desk.guard()?;
    s.selecting = false;
    match result {
        Ok(Some((vault, saved))) => {
            desk.log("last_vault_reopened");
            Ok(Some(activate(&app, &desk, &mut s, vault, saved)))
        }
        _ => {
            desk.log("last_vault_unavailable");
            Ok(None)
        }
    }
}

fn display_root(root: &std::path::Path) -> String {
    let text = root.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
    }
}

#[tauri::command]
async fn list(desk: State<'_, Desk>, kind: String) -> Outcome<Vec<Value>> {
    desk.log("ipc_read_records_begin");
    let vault = desk.vault()?;
    let result = work(move || vault.list(&kind)).await;
    desk.log(if result.is_ok() {
        "ipc_read_records_ok"
    } else {
        "ipc_read_records_error"
    });
    result
}

#[tauri::command]
async fn save(desk: State<'_, Desk>, kind: String, value: Value) -> Outcome<Value> {
    desk.log("ipc_save_record_begin");
    desk.revoke()?;
    let vault = desk.vault()?;
    let result = work(move || vault.save(&kind, value)).await;
    desk.log(if result.is_ok() {
        "ipc_save_record_ok"
    } else {
        "ipc_save_record_error"
    });
    result
}

#[tauri::command]
async fn remove(desk: State<'_, Desk>, kind: String, id: String) -> Outcome<bool> {
    desk.log("ipc_remove_record_begin");
    desk.revoke()?;
    let vault = desk.vault()?;
    let result = work(move || vault.remove(&kind, &id)).await;
    desk.log(if result.is_ok() {
        "ipc_remove_record_ok"
    } else {
        "ipc_remove_record_error"
    });
    result
}

/// Copies the photos used for a photo import into the saved policy's folder.
/// Live progress of the running Claude request, polled by the renderer.
#[tauri::command]
fn ai_progress(desk: State<'_, Desk>) -> Outcome<Value> {
    let s = desk.guard()?;
    Ok(json!({
        "running": s.started.is_some(),
        "elapsed": s.started.map(|t| t.elapsed().as_secs()).unwrap_or(0),
        "limit": s.limit,
        "steps": s.steps,
    }))
}

/// Resized JPEG of a photo as a data: URL (the CSP allows data: images).
fn preview_data_url(raw: &[u8], size: u32) -> Outcome<String> {
    let error = "無法讀取這張圖片。";
    let pixels = decode_photo(raw, 16_000, error)?;
    let size = size.clamp(64, 2400);
    let thumb = if pixels.width().max(pixels.height()) > size {
        pixels.thumbnail(size, size).into_rgb8()
    } else {
        pixels.into_rgb8()
    };
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 84)
        .encode_image(&thumb)
        .map_err(|_| error)?;
    Ok(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)))
}

#[tauri::command]
async fn list_photos(desk: State<'_, Desk>, id: String) -> Outcome<Vec<Value>> {
    let vault = desk.vault()?;
    work(move || vault.list_photos(&id)).await
}

#[tauri::command]
async fn photo_preview(
    desk: State<'_, Desk>,
    id: String,
    name: String,
    size: u32,
) -> Outcome<String> {
    let vault = desk.vault()?;
    work(move || preview_data_url(&vault.read_photo(&id, &name)?, size)).await
}

/// Copies images chosen anywhere on the computer into the policy's folder.
#[tauri::command]
async fn upload_photos(app: AppHandle, desk: State<'_, Desk>, id: String) -> Outcome<Vec<String>> {
    let vault = desk.vault()?;
    desk.log("ipc_upload_photos_begin");
    let result = work(move || {
        let window = app.get_webview_window("main").ok_or("找不到主畫面。")?;
        let Some(paths) = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("選擇要加入保單的附件")
            .add_filter(
                "圖片、PDF 或文字檔",
                &["jpg", "jpeg", "png", "webp", "pdf", "md", "txt"],
            )
            .blocking_pick_files()
        else {
            return Ok(vec![]);
        };
        if paths.len() > 50 {
            return Err("一次最多加入 50 個檔案。".into());
        }
        let mut added = Vec::new();
        for entry in paths {
            let path = entry.into_path().map_err(|_| "無法讀取選擇的檔案。")?;
            let meta = std::fs::metadata(&path).map_err(|_| "無法讀取選擇的檔案。")?;
            if !meta.is_file() || meta.len() > 50 * 1024 * 1024 {
                return Err("檔案超過 50 MB。".into());
            }
            let bytes = std::fs::read(&path).map_err(|_| "無法讀取選擇的檔案。")?;
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("圖片");
            added.push(store_attachment(&vault, &id, name, &bytes)?);
        }
        Ok(added)
    })
    .await;
    desk.log(if result.is_ok() {
        "ipc_upload_photos_ok"
    } else {
        "ipc_upload_photos_error"
    });
    result
}

/// Adds an image dropped onto the window (sent as base64).
#[tauri::command]
async fn add_photo_data(
    desk: State<'_, Desk>,
    id: String,
    name: String,
    data: String,
) -> Outcome<String> {
    if data.len() > 68 * 1024 * 1024 {
        return Err("檔案超過 50 MB。".into());
    }
    let vault = desk.vault()?;
    work(move || {
        let bytes = STANDARD
            .decode(data.as_bytes())
            .map_err(|_| "圖片資料不正確。")?;
        store_attachment(&vault, &id, &name, &bytes)
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadItem {
    policy_id: String,
    url: String,
    #[serde(default)]
    file_name: String,
}

/// Fetches one https file with the system curl (no shell), into a temp file.
fn fetch(url: &str, dest: &Path) -> Outcome<()> {
    if !claude::safe_download_url(url) {
        return Err("只接受 https 網址。".into());
    }
    #[cfg(windows)]
    let curl = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32")
        .join("curl.exe");
    #[cfg(not(windows))]
    let curl = PathBuf::from("/usr/bin/curl");
    let mut cmd = std::process::Command::new(&curl);
    cmd.args([
        "--silent",
        "--show-error",
        "--fail",
        "--location",
        "--max-redirs",
        "5",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--max-filesize",
        "31457280",
        "--max-time",
        "120",
        "--connect-timeout",
        "20",
        "--user-agent",
        "PolicyBook",
    ])
    .arg("--output")
    .arg(dest)
    .arg("--url")
    .arg(url)
    .env_clear()
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::null());
    for key in ["SystemRoot", "TEMP", "TMP"] {
        if let Some(v) = std::env::var_os(key) {
            cmd.env(key, v);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let status = cmd
        .status()
        .map_err(|_| "無法啟動下載（找不到系統的 curl）。")?;
    if !status.success() {
        return Err(match status.code() {
            Some(63) => "檔案超過 30 MB。",
            Some(28) => "下載逾時。",
            Some(22) => "網站回應錯誤（可能需要登入或檔案已不存在）。",
            Some(6) | Some(7) => "連不上這個網站。",
            _ => "下載失敗。",
        }
        .into());
    }
    Ok(())
}

/// Downloads files the user confirmed into their policy folders, prefixed
/// 「【待審核】」. Only PDFs and images are kept; nothing is overwritten.
#[tauri::command]
async fn download_files(desk: State<'_, Desk>, items: Vec<DownloadItem>) -> Outcome<Vec<Value>> {
    if items.len() > 10 {
        return Err("一次最多下載 10 個檔案。".into());
    }
    let vault = desk.vault()?;
    desk.log("ipc_download_files_begin");
    let results = work(move || {
        Ok(items
            .iter()
            .map(|it| {
                let one = || -> Outcome<String> {
                    vault
                        .get("policies", &it.policy_id)?
                        .ok_or("找不到這張保單。")?;
                    let tmp = tempfile::tempdir().map_err(|_| "無法建立暫存資料夾。")?;
                    let file = tmp.path().join("download.bin");
                    fetch(&it.url, &file)?;
                    let bytes = std::fs::read(&file).map_err(|_| "無法讀取下載的檔案。")?;
                    if bytes.is_empty() || bytes.len() > 30 * 1024 * 1024 {
                        return Err("檔案是空的或超過 30 MB。".into());
                    }
                    let is_pdf = bytes.starts_with(b"%PDF-");
                    let is_image = bytes.starts_with(&[0xFF, 0xD8, 0xFF])
                        || bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(&b"WEBP"[..]));
                    if !is_pdf && !is_image {
                        return Err("下載到的不是 PDF 或圖片（可能是網頁），已略過。".into());
                    }
                    let base = if it.file_name.trim().is_empty() {
                        it.url
                            .rsplit('/')
                            .next()
                            .unwrap_or("下載")
                            .split(['?', '#'])
                            .next()
                            .unwrap_or("下載")
                            .to_owned()
                    } else {
                        it.file_name.trim().to_owned()
                    };
                    store_attachment(&vault, &it.policy_id, &format!("【待審核】{base}"), &bytes)
                };
                match one() {
                    Ok(name) => json!({"ok":true,"name":name}),
                    Err(e) => json!({"ok":false,"error":e}),
                }
            })
            .collect())
    })
    .await;
    desk.log(if results.is_ok() {
        "ipc_download_files_ok"
    } else {
        "ipc_download_files_error"
    });
    results
}

/// Saves a copy of a photo wherever the user chooses.
#[tauri::command]
async fn download_photo(
    app: AppHandle,
    desk: State<'_, Desk>,
    id: String,
    name: String,
) -> Outcome<bool> {
    let vault = desk.vault()?;
    work(move || {
        let bytes = vault.read_photo(&id, &name)?;
        let window = app.get_webview_window("main").ok_or("找不到主畫面。")?;
        let ext = name
            .rsplit_once('.')
            .map(|(_, e)| e.to_owned())
            .unwrap_or_default();
        let Some(target) = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("下載附件")
            .set_file_name(&name)
            .add_filter("附件", &[ext.as_str()])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let target = target.into_path().map_err(|_| "無法存到這個位置。")?;
        std::fs::write(&target, bytes).map_err(|_| "無法存到這個位置。")?;
        Ok(true)
    })
    .await
}

/// Opens an attachment (e.g. a PDF) with the system's default program.
#[tauri::command]
async fn open_attachment(desk: State<'_, Desk>, id: String, name: String) -> Outcome<bool> {
    let vault = desk.vault()?;
    let path = work(move || vault.photo_file(&id, &name)).await?;
    #[cfg(windows)]
    let opener = "explorer";
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let opener = "xdg-open";
    std::process::Command::new(opener)
        .arg(display_root(&path))
        .spawn()
        .map_err(|_| "無法開啟檔案。")?;
    desk.log("open_attachment");
    Ok(true)
}

#[tauri::command]
async fn rename_photo(
    desk: State<'_, Desk>,
    id: String,
    name: String,
    new_name: String,
) -> Outcome<String> {
    let vault = desk.vault()?;
    work(move || vault.rename_photo(&id, &name, &new_name)).await
}

#[tauri::command]
async fn delete_photo(desk: State<'_, Desk>, id: String, name: String) -> Outcome<bool> {
    let vault = desk.vault()?;
    work(move || vault.delete_photo(&id, &name)).await
}

/// Converts a PDF attachment into an AI text (Markdown) version saved next
/// to it, using Claude Code. Progress is reported through ai_progress.
#[tauri::command]
async fn convert_pdf(
    app: AppHandle,
    desk: State<'_, Desk>,
    id: String,
    name: String,
    engine: Option<String>,
    model: Option<String>,
) -> Outcome<Value> {
    let vault = desk.vault()?;
    let engine = Engine::parse(engine.as_deref().unwrap_or("")).ok_or("AI 引擎不是支援的選項。")?;
    let model = model.unwrap_or_default();
    if !vault::valid_model(&model) {
        return Err("模型名稱不正確。".into());
    }
    let executable = {
        let mut s = desk.guard()?;
        if s.busy || s.selecting {
            return Err(WAIT.into());
        }
        s.busy = true;
        s.started = Some(Instant::now());
        s.limit = 600;
        s.steps = vec![format!("啟動 {}", engine.label())];
        s.exe_for(engine)
    };
    desk.log("ipc_convert_pdf_begin");
    let reporter = app.clone();
    // The model the CLI says it is using (Claude and Antigravity report it).
    let seen: Arc<Mutex<Option<String>>> = Arc::default();
    let noted = Arc::clone(&seen);
    let sink: claude::LineSink = Arc::new(move |line: &str| {
        if let Some(m) = engines::reported_model(engine, line) {
            if let Ok(mut n) = noted.lock() {
                *n = Some(m);
            }
        }
        if engine == Engine::Claude {
            if let Some(q) = engines::claude_quota(line) {
                if let Ok(mut s) = reporter.state::<Desk>().0.lock() {
                    s.quota_claude = Some(stamped(q));
                }
            }
        }
        let mut steps = engines::describe(engine, line);
        for step in &mut steps {
            if step == "撰寫回答中" {
                *step = "轉錄文字中".into();
            }
        }
        if let Ok(mut s) = reporter.state::<Desk>().0.lock() {
            for step in steps {
                if s.steps.last() != Some(&step) && s.steps.len() < 40 {
                    s.steps.push(step);
                }
            }
        }
    });
    let result = work(move || {
        if !name.to_ascii_lowercase().ends_with(".pdf") {
            return Err("只能轉換 PDF。".to_string());
        }
        // Claude gets the whole file in one request (about 20 MB at most once
        // encoded); Antigravity reads it locally and Codex gets page images.
        let bytes = vault
            .read_photo_max(&id, &name, vault::MAX_PDF_READ)
            .map_err(|e| if e.contains("大小限制") { "PDF 超過 200 MB，無法轉換。".to_string() } else { e })?;
        if !bytes.starts_with(b"%PDF-") {
            return Err("只能轉換 PDF。".to_string());
        }
        if engine == Engine::Claude && bytes.len() > 20 * 1024 * 1024 {
            return Err(format!(
                "PDF 有 {} MB，超過 Claude 的 20 MB 上限。請在轉換框改選 Antigravity 或 Codex（不受這個限制）。",
                bytes.len() / (1024 * 1024)
            ));
        }
        let text = if engine == Engine::Agy {
            engines::transcribe_agy(executable.as_deref(), &model, &bytes, Some(sink))?
        } else if engine == Engine::Codex {
            engines::transcribe_codex(executable.as_deref(), &model, &bytes, Some(sink))?
        } else {
            let mut request: claude::ClaudeRequest = serde_json::from_value(
                json!({"mode":"transcribe","model":model,"pdfs":[{"name":name,"data":STANDARD.encode(bytes)}]}),
            )
            .map_err(|_| "無法建立轉換請求。")?;
            request.executable = executable;
            let answer = claude::run_claude_with(request, Some(sink))?;
            answer["answer"].as_str().ok_or("Claude 未回傳文字。")?.to_owned()
        };
        let text = text.as_str();
        let date = {
            let days = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() / 86_400)
                .unwrap_or(0) as i64;
            civil_date(days)
        };
        let used = if model.is_empty() {
            seen.lock().ok().and_then(|m| m.clone()).unwrap_or_else(|| "預設模型".into())
        } else {
            model.clone()
        };
        let by = format!("{} · {used}", engine.label());
        let file = vault.save_doc(&id, &name, text, &date, &by)?;
        Ok(json!({"name": file, "by": by}))
    })
    .await;
    {
        let mut s = desk.guard()?;
        s.busy = false;
        s.started = None;
    }
    desk.log(if result.is_ok() {
        "ipc_convert_pdf_ok"
    } else {
        "ipc_convert_pdf_error"
    });
    result
}

/// Today as YYYY-MM-DD (UTC).
fn today() -> String {
    let days = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() / 86_400)
        .unwrap_or(0) as i64;
    civil_date(days)
}

/// Lets the user pick a Markdown / text file they converted themselves and
/// stores it as the text version of a PDF. `None` when the picker is cancelled.
#[tauri::command]
async fn attach_doc(
    app: AppHandle,
    desk: State<'_, Desk>,
    id: String,
    pdf: String,
) -> Outcome<Option<String>> {
    let vault = desk.vault()?;
    desk.log("ipc_attach_doc_begin");
    let result = work(move || {
        let window = app.get_webview_window("main").ok_or("找不到主畫面。")?;
        let Some(entry) = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(format!("選擇「{pdf}」的文字版（.md 或 .txt）"))
            .add_filter("Markdown 或文字檔", &["md", "txt"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = entry.into_path().map_err(|_| "無法讀取選擇的檔案。")?;
        let meta = std::fs::metadata(&path).map_err(|_| "無法讀取選擇的檔案。")?;
        if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
            return Err("文字檔超過 2 MB。".into());
        }
        let bytes = std::fs::read(&path).map_err(|_| "無法讀取選擇的檔案。")?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("文字檔.md");
        vault
            .save_user_doc(&id, Some(&pdf), name, &bytes, &today())
            .map(Some)
    })
    .await;
    desk.log(if result.is_ok() {
        "ipc_attach_doc_ok"
    } else {
        "ipc_attach_doc_error"
    });
    result
}

/// A Markdown / text file dropped onto a PDF (base64): its text version.
#[tauri::command]
async fn add_doc_data(
    desk: State<'_, Desk>,
    id: String,
    pdf: String,
    name: String,
    data: String,
) -> Outcome<String> {
    if data.len() > 3 * 1024 * 1024 {
        return Err("文字檔超過 2 MB。".into());
    }
    let vault = desk.vault()?;
    work(move || {
        let bytes = STANDARD
            .decode(data.as_bytes())
            .map_err(|_| "檔案資料不正確。")?;
        vault.save_user_doc(&id, Some(&pdf), &name, &bytes, &today())
    })
    .await
}

/// YYYY-MM-DD for a day count since 1970-01-01 (UTC).
fn civil_date(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Copies the original files of photos picked for import (by photo id)
/// into a policy's folder. Returns the stored file names.
#[tauri::command]
async fn attach_photos(
    desk: State<'_, Desk>,
    id: String,
    photos: Vec<String>,
) -> Outcome<Vec<String>> {
    let vault = desk.vault()?;
    let picked: Vec<(String, Arc<Vec<u8>>)> = {
        let s = desk.guard()?;
        photos
            .iter()
            .filter_map(|pid| s.images.iter().find(|p| &p.id == pid))
            .map(|p| (p.name.clone(), Arc::clone(&p.original)))
            .collect()
    };
    if picked.is_empty() {
        return Err("照片已過期，請重新選擇後再加入。".into());
    }
    let result = work(move || {
        picked
            .iter()
            .map(|(name, bytes)| store_attachment(&vault, &id, name, bytes))
            .collect::<Outcome<Vec<_>>>()
    })
    .await;
    desk.log(if result.is_ok() {
        "ipc_attach_photos_ok"
    } else {
        "ipc_attach_photos_error"
    });
    result
}

/// Shows a policy's folder in the system file manager.
#[tauri::command]
async fn open_policy_folder(desk: State<'_, Desk>, id: String) -> Outcome<bool> {
    let vault = desk.vault()?;
    let dir = work(move || vault.policy_folder(&id)).await?;
    let Some(dir) = dir else {
        return Ok(false);
    };
    #[cfg(windows)]
    let opener = "explorer";
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let opener = "xdg-open";
    std::process::Command::new(opener)
        .arg(display_root(&dir))
        .spawn()
        .map_err(|_| "無法開啟資料夾。")?;
    desk.log("open_policy_folder");
    Ok(true)
}

#[tauri::command]
async fn list_notes(desk: State<'_, Desk>) -> Outcome<Vec<Value>> {
    let vault = desk.vault()?;
    work(move || vault.list_notes()).await
}

#[tauri::command]
async fn get_note(desk: State<'_, Desk>, id: String) -> Outcome<Option<Value>> {
    let vault = desk.vault()?;
    work(move || vault.get_note(&id)).await
}

#[tauri::command]
async fn save_note(desk: State<'_, Desk>, note: Value) -> Outcome<Value> {
    let vault = desk.vault()?;
    let result = work(move || vault.save_note(note)).await;
    desk.log(if result.is_ok() {
        "note_saved"
    } else {
        "note_save_error"
    });
    result
}

#[tauri::command]
async fn remove_note(desk: State<'_, Desk>, id: String) -> Outcome<bool> {
    let vault = desk.vault()?;
    work(move || vault.remove_note(&id)).await
}

#[tauri::command]
async fn open_notes_folder(desk: State<'_, Desk>) -> Outcome<bool> {
    let vault = desk.vault()?;
    let dir = work(move || vault.notes_folder()).await?;
    #[cfg(windows)]
    let opener = "explorer";
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let opener = "xdg-open";
    std::process::Command::new(opener)
        .arg(display_root(&dir))
        .spawn()
        .map_err(|_| "無法開啟資料夾。")?;
    Ok(true)
}

#[tauri::command]
async fn list_chats(desk: State<'_, Desk>) -> Outcome<Vec<Value>> {
    let vault = desk.vault()?;
    let result = work(move || vault.list_chats()).await;
    desk.log(if result.is_ok() {
        "ipc_list_chats_ok"
    } else {
        "ipc_list_chats_error"
    });
    result
}

#[tauri::command]
async fn get_chat(desk: State<'_, Desk>, id: String) -> Outcome<Option<Value>> {
    let vault = desk.vault()?;
    let result = work(move || vault.get_chat(&id)).await;
    desk.log(if result.is_ok() {
        "ipc_get_chat_ok"
    } else {
        "ipc_get_chat_error"
    });
    result
}

#[tauri::command]
async fn save_chat(desk: State<'_, Desk>, value: Value) -> Outcome<Value> {
    let vault = desk.vault()?;
    let result = work(move || vault.save_chat(value)).await;
    desk.log(if result.is_ok() {
        "ipc_save_chat_ok"
    } else {
        "ipc_save_chat_error"
    });
    result
}

#[tauri::command]
async fn remove_chat(desk: State<'_, Desk>, id: String) -> Outcome<bool> {
    let vault = desk.vault()?;
    let result = work(move || vault.remove_chat(&id)).await;
    desk.log(if result.is_ok() {
        "ipc_remove_chat_ok"
    } else {
        "ipc_remove_chat_error"
    });
    result
}

#[tauri::command]
async fn pick_images(app: AppHandle, desk: State<'_, Desk>) -> Outcome<Vec<Value>> {
    let vault = desk.vault()?;
    desk.revoke()?;
    desk.log("ipc_pick_images_begin");
    let result = work(move || {
        let window = app.get_webview_window("main").ok_or("找不到主畫面。")?;
        let paths = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("選擇保單照片（可從任何位置）")
            .add_filter("JPG、PNG 或 WebP", &["jpg", "jpeg", "png", "webp"])
            .blocking_pick_files();
        let Some(paths) = paths else {
            return Ok(None);
        };
        if paths.len() > 4 {
            return Err("一次最多選 4 張照片。".into());
        }
        let mut photos = Vec::new();
        let mut total = 0;
        for entry in paths {
            let path = entry.into_path().map_err(|_| "無法讀取選擇的照片。")?;
            let meta = std::fs::metadata(&path).map_err(|_| "無法讀取選擇的照片。")?;
            if !meta.is_file() || meta.len() > 30 * 1024 * 1024 {
                return Err("照片超過 30 MB。".into());
            }
            let raw = std::fs::read(&path).map_err(|_| "無法讀取選擇的照片。")?;
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("照片.jpg")
                .to_owned();
            let jpeg = normalize_image(&raw)?;
            total += jpeg.len();
            if total > 8 * 1024 * 1024 || jpeg.len() > 3 * 1024 * 1024 {
                return Err("照片轉換後太大，請減少張數或先縮小。".into());
            }
            photos.push(Photo {
                id: uuid::Uuid::new_v4().to_string(),
                name,
                data: STANDARD.encode(jpeg),
                original: Arc::new(raw),
            });
        }
        Ok(Some(photos))
    })
    .await;
    let mut s = desk.guard()?;
    if !s.vault.as_ref().is_some_and(|v| Arc::ptr_eq(v, &vault)) {
        return Err(NO_VAULT.into());
    }
    match result {
        Ok(Some(photos)) => {
            let visible = photos
                .iter()
                .map(|p| json!({"id":p.id,"name":p.name}))
                .collect();
            s.preview = None;
            s.images = photos;
            desk.log("ipc_pick_images_ok");
            Ok(visible)
        }
        Ok(None) => {
            desk.log("ipc_pick_images_cancelled");
            Ok(vec![])
        }
        Err(e) => {
            desk.log("ipc_pick_images_error");
            Err(e)
        }
    }
}

/// Decodes a JPG, PNG or WebP photo within size limits and turns it upright
/// according to its EXIF orientation (phone photos are often stored sideways).
fn decode_photo(raw: &[u8], max_side: u32, error: &str) -> Outcome<DynamicImage> {
    let format = image::guess_format(raw).map_err(|_| error.to_owned())?;
    if !matches!(
        format,
        ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP
    ) {
        return Err(error.into());
    }
    let mut reader = ImageReader::with_format(Cursor::new(raw), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(max_side);
    limits.max_image_height = Some(max_side);
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|_| error.to_owned())?;
    let orientation = decoder.orientation().ok();
    let mut pixels = DynamicImage::from_decoder(decoder).map_err(|_| error.to_owned())?;
    if let Some(orientation) = orientation {
        pixels.apply_orientation(orientation);
    }
    Ok(pixels)
}

/// Longest side kept when storing a photo; plenty for reading documents.
const STORE_MAX_SIDE: u32 = 4096;

/// Re-encodes a JPG/PNG/WebP photo as lossy WebP (quality 85) for storage.
fn to_webp(raw: &[u8]) -> Outcome<Vec<u8>> {
    let pixels = decode_photo(raw, 16_000, "無法讀取這張照片。")?;
    let pixels = if pixels.width().max(pixels.height()) > STORE_MAX_SIDE {
        pixels.resize(
            STORE_MAX_SIDE,
            STORE_MAX_SIDE,
            image::imageops::FilterType::Lanczos3,
        )
    } else {
        pixels
    };
    let rgb = pixels.into_rgb8();
    let encoded = webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height()).encode(85.0);
    Ok(encoded.to_vec())
}

/// Stores an attachment in a policy folder; photos are converted to WebP
/// first, PDFs are kept as they are.
fn store_attachment(vault: &Vault, id: &str, name: &str, bytes: &[u8]) -> Outcome<String> {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".md") || lower.ends_with(".txt") {
        return vault.save_user_doc(id, None, name, bytes, &today());
    }
    if bytes.starts_with(b"%PDF-") {
        return vault.add_photo(id, name, bytes);
    }
    vault.add_photo(id, name, &to_webp(bytes)?)
}

fn normalize_image(raw: &[u8]) -> Outcome<Vec<u8>> {
    let pixels = decode_photo(
        raw,
        10_000,
        "只接受可讀取的 JPG、PNG 或 WebP 圖片（原始長寬上限 10,000 像素）。",
    )?;
    let thumb = if pixels.width().max(pixels.height()) > 2200 {
        pixels.thumbnail(2200, 2200).into_rgb8()
    } else {
        pixels.into_rgb8()
    };
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 87)
        .encode_image(&thumb)
        .map_err(|_| "無法處理這張圖片。")?;
    Ok(jpeg)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Prepare {
    mode: String,
    question: String,
    /// "claude" (default), "codex" or "agy".
    #[serde(default)]
    engine: String,
    #[serde(default)]
    image_ids: Vec<String>,
    #[serde(default)]
    history: Vec<Prior>,
    #[serde(default)]
    web: bool,
    /// Also send the original PDFs behind the selected AI text sections.
    #[serde(default)]
    with_pdf: bool,
    /// Let relevant sections of the user's notes be sent too (off by default).
    #[serde(default)]
    with_notes: bool,
    /// Let the AI suggest files to download into policy folders (implies web).
    #[serde(default)]
    download: bool,
    /// Ask about this policy only (with its main policy / riders).
    #[serde(default)]
    policy_id: String,
    /// The model to use ("" = the CLI's default).
    #[serde(default)]
    model: String,
    /// Mask ID numbers, phone numbers and addresses before sending (default on).
    #[serde(default = "default_true")]
    mask: bool,
    /// Ask the AI to fill this policy's fields from its text versions
    /// (needs `policy_id`; the question is fixed by the app).
    #[serde(default)]
    fill: bool,
}

fn default_true() -> bool {
    true
}
#[derive(Serialize, Deserialize)]
struct Prior {
    question: String,
    answer: String,
}

fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

#[tauri::command]
async fn prepare_ai(desk: State<'_, Desk>, mut input: Prepare) -> Outcome<Value> {
    desk.log("ipc_prepare_ai_begin");
    let vault = desk.vault()?;
    let question = input.question.trim();
    if !matches!(input.mode.as_str(), "ask" | "import")
        || question.chars().count() > 3000
        || input.image_ids.len() > 4
    {
        return Err("請確認問題與照片選擇。".into());
    }
    if input.mode == "import" && input.image_ids.is_empty() {
        return Err("請先在資料目錄內選擇照片。".into());
    }
    let engine = Engine::parse(&input.engine).ok_or("AI 引擎不是支援的選項。")?;
    if !vault::valid_model(&input.model) {
        return Err("模型名稱不正確。".into());
    }
    if engine != Engine::Claude && input.with_pdf {
        return Err("這個 AI 引擎不能讀 PDF。請取消「附上原始 PDF」，或改用 Claude。".into());
    }
    if input.mode == "ask" && question.is_empty() {
        return Err("請輸入提問。".into());
    }
    let question = if question.is_empty() {
        "辨識照片中的保單，將可確認的欄位整理成草稿。"
    } else {
        question
    };
    let fill = input.fill && input.mode == "ask";
    if fill && input.policy_id.is_empty() {
        return Err("請先選擇要補齊的保單。".into());
    }
    let download = input.download && input.mode == "ask" && !fill;
    let focus = if input.mode == "ask" && !input.policy_id.is_empty() {
        let vault = Arc::clone(&vault);
        let id = input.policy_id.clone();
        Some(
            work(move || vault.focus_sources(&id))
                .await?
                .ok_or("找不到這張保單，可能已被刪除。")?,
        )
    } else {
        None
    };
    let existing: Vec<Value> = if input.mode == "import" || download {
        let vault = Arc::clone(&vault);
        work(move || vault.list("policies"))
            .await?
            .iter()
            .map(|p| {
                let f = |k: &str| p[k].as_str().unwrap_or("").to_owned();
                json!({"id":f("id"),"member":f("member"),"name":f("name"),"insurer":f("insurer"),"type":f("type"),
                    "policyNumber":f("policyNumber"),"parentId":f("parentId")})
            })
            .filter(|p| {
                focus
                    .as_ref()
                    .is_none_or(|(_, ids, _)| p["id"].as_str().is_some_and(|id| ids.iter().any(|i| i == id)))
            })
            .collect()
    } else {
        vec![]
    };
    let focus_label = focus.as_ref().map(|(label, _, _)| label.clone());
    let fill_question;
    let question = if fill {
        fill_question = fill_prompt(focus_label.as_deref().unwrap_or(""));
        fill_question.as_str()
    } else {
        question
    };
    let source_rows = if let Some((_, _, rows)) = focus {
        rows
    } else if input.mode == "ask" {
        let vault = Arc::clone(&vault);
        let with_notes = input.with_notes;
        work(move || {
            let mut rows = vault.list_sources()?;
            if with_notes {
                rows.extend(vault.note_sources()?);
            }
            Ok(rows)
        })
        .await?
    } else {
        vec![]
    };
    let total = source_rows.len();
    let mut sources = if fill {
        fill_sources(&input.policy_id, source_rows)
    } else {
        select_sources(question, source_rows)
    };
    if fill && !sources.iter().any(|s| s.kind == "doc") {
        return Err(
            "這張保單還沒有文字版。請先在「附件」把 PDF 轉成文字，或上傳你轉好的 .md。".into(),
        );
    }
    let mut masked = 0;
    if input.mask {
        for s in &mut sources {
            let (text, n) = mask::mask_pii(&s.markdown);
            s.markdown = text;
            masked += n;
        }
    }
    // Original PDFs behind the chosen AI text sections (at most two).
    let mut pdf_paths: Vec<String> = Vec::new();
    if input.with_pdf && input.mode == "ask" && !fill {
        for p in sources.iter().filter_map(|s| s.pdf.clone()) {
            if !pdf_paths.contains(&p) && pdf_paths.len() < 2 {
                pdf_paths.push(p);
            }
        }
    }
    let pdfs: Vec<(String, String)> = if pdf_paths.is_empty() {
        vec![]
    } else {
        let vault = Arc::clone(&vault);
        work(move || {
            pdf_paths
                .iter()
                .map(|rel| {
                    let (name, bytes) = vault.read_attachment_rel(rel)?;
                    if bytes.len() > 20 * 1024 * 1024 {
                        return Err(format!("「{name}」超過 20 MB，無法附上原始 PDF。"));
                    }
                    Ok((name, STANDARD.encode(bytes)))
                })
                .collect::<Outcome<Vec<_>>>()
        })
        .await?
    };
    let pdf_names: Vec<&str> = pdfs.iter().map(|(n, _)| n.as_str()).collect();
    let pdf_json: Vec<Value> = pdfs
        .iter()
        .map(|(n, d)| json!({"name":n,"data":d}))
        .collect();
    if input.mode == "import" || fill {
        input.history.clear();
    } else if input.history.len() > 10 {
        input.history.drain(..input.history.len() - 10);
    }
    for p in &mut input.history {
        p.question = take(&p.question, 600);
        p.answer = take(&p.answer, 1200);
    }
    let mut s = desk.guard()?;
    if s.busy || s.selecting {
        return Err(WAIT.into());
    }
    if !s.vault.as_ref().is_some_and(|v| Arc::ptr_eq(v, &vault)) {
        return Err(NO_VAULT.into());
    }
    let mut ids = std::collections::HashSet::new();
    let mut images = Vec::new();
    let mut visible = Vec::new();
    for id in &input.image_ids {
        let photo = s
            .images
            .iter()
            .find(|p| &p.id == id && ids.insert(id))
            .ok_or("照片選擇已過期，請重新選擇。")?;
        images.push(json!({"mimeType":"image/jpeg","data":photo.data}));
        visible.push(json!({"id":photo.id,"name":photo.name}));
    }
    let token = uuid::Uuid::new_v4().to_string();
    let web = (input.web || download) && input.mode == "ask" && !fill;
    let asked = match &focus_label {
        Some(label) => format!(
            "【這次只針對「{label}」這張保單（含它的主約／附約）提問；附上的資料只有這些。】\n{question}"
        ),
        None => question.to_owned(),
    };
    let prompt = if input.history.is_empty() {
        asked
    } else {
        json!({"priorThread":input.history,"question":asked}).to_string()
    };
    s.preview = Some(Preview {
        token: token.clone(),
        expires: Instant::now() + Duration::from_secs(300),
        request: json!({"mode":input.mode,"question":prompt,"records":sources,"images":images,"web":web,"pdfs":pdf_json,"existing":existing,"download":download,"model":input.model}),
        executable: s.exe_for(engine),
        engine,
    });
    desk.log("ipc_prepare_ai_ok");
    Ok(
        json!({"token":token,"sources":sources,"images":visible,"question":question,"history":input.history,"omitted":total - sources.len(),"web":web,"pdfs":pdf_names,"existing":if download { json!([]) } else { json!(existing) },"download":download,"focus":focus_label,"fill":fill,"masked":masked,"model":input.model,"engine":engine.key(),"engineLabel":engine.label()}),
    )
}

/// The fixed request for 「從文字版補齊欄位」: one JSON object, nulls for unknowns.
fn fill_prompt(label: &str) -> String {
    format!(
        "請只根據附上的保單文件，整理「{label}」這張保單的下列欄位。只輸出一個 ```json 區塊，不要其他文字。\n\
         {{\"policyNumber\":保單號碼,\"holder\":要保人姓名,\"insurer\":保險公司名稱（例如「某某人壽」，用保單上的全名）,\
         \"startDate\":\"契約生效日 YYYY-MM-DD（民國年請換算成西元）\",\"payYears\":繳費年期（數字）,\
         \"premium\":每期實際應繳保費（數字；有折扣就用折扣後的金額）,\"frequency\":\"月繳、季繳、半年繳、年繳或躉繳\",\
         \"sumAssured\":基本保額（數字）,\"expiry\":\"保障到期日 YYYY-MM-DD\",\"term\":\"一年一約、定期或終身\",\
         \"beneficiary\":\"身故受益人；文件寫未指定或空白就填「未指定（依法定繼承）」\",\"rate\":預定利率百分比（例如 2.25）,\
         \"contacts\":\"保險公司客服專線與急難救援電話，以「；」分隔\"}}\n\
         文件裡找不到的欄位填 null，不要猜測。"
    )
}

/// What 「補齊欄位」 sends: the policy's own record and the sections of its
/// text versions that usually hold the policy data (face page, application,
/// service and contact pages), never the whole contract; 16,000 characters.
fn fill_sources(policy_id: &str, rows: Vec<vault::Source>) -> Vec<vault::Source> {
    const HEADINGS: [&str; 13] = [
        "前言",
        "保險單",
        "保單面頁",
        "要保書",
        "受益",
        "主要給付",
        "商品",
        "保戶服務",
        "客服",
        "聯絡",
        "專線",
        "繳納明細",
        "高保額折扣",
    ];
    const CHAPTERS: [&str; 4] = ["要保書", "保單面頁", "保戶服務", "繳納明細"];
    let heading_of = |s: &vault::Source| -> (String, String) {
        let mut lines = s.markdown.lines();
        let first = lines.next().unwrap_or("");
        let chapter = first
            .strip_prefix('（')
            .and_then(|r| r.strip_suffix('）'))
            .unwrap_or("")
            .to_owned();
        let head = s
            .markdown
            .lines()
            .find(|l| l.starts_with('#'))
            .unwrap_or("")
            .to_owned();
        (head, chapter)
    };
    let mut out: Vec<vault::Source> = Vec::new();
    let mut others: Vec<vault::Source> = Vec::new();
    for r in rows {
        if r.kind == "policies" && r.id == policy_id {
            out.push(r);
        } else if r.kind == "doc" {
            let (head, chapter) = heading_of(&r);
            let wanted = HEADINGS.iter().any(|k| head.contains(k)) && !head.contains("條款")
                || CHAPTERS.iter().any(|k| chapter.contains(k));
            if wanted {
                out.push(r)
            } else {
                others.push(r)
            }
        }
    }
    // A text version without those headings: its opening sections instead.
    if !out.iter().any(|s| s.kind == "doc") {
        out.extend(others);
    }
    let mut budget = 16_000usize;
    out.retain(|s| {
        let cost = s.markdown.chars().count();
        (s.kind == "policies" || cost <= budget) && {
            budget = budget.saturating_sub(cost);
            true
        }
    });
    out
}

/// Everyday wording mapped to the terms policy documents use, so that
/// 「什麼情況不理賠」 also finds 「除外責任」.
const SYNONYMS: [(&[&str], &str); 10] = [
    (
        &["不理賠", "不賠", "不給付", "拒賠", "不保"],
        "除外責任 受益權之喪失",
    ),
    (&["解約", "退保", "不想保"], "契約的終止 解約金"),
    (&["貸款", "借錢", "借款"], "保險單借款"),
    (
        &["身故", "死亡", "過世", "往生"],
        "身故保險金 喪葬費用保險金",
    ),
    (&["殘廢", "失能", "殘障"], "完全殘廢"),
    (&["猶豫期", "撤銷", "反悔"], "契約撤銷權"),
    (
        &["沒繳", "欠繳", "忘了繳", "繳不出"],
        "寬限期間 墊繳 效力的停止",
    ),
    (&["復效", "恢復效力"], "效力的恢復"),
    (&["理賠文件", "申請文件", "要準備什麼"], "申領 文件"),
    (&["滿期", "到期", "祝壽"], "祝壽保險金"),
];

fn expand_query(question: &str) -> String {
    let mut text = question.to_owned();
    for (words, terms) in SYNONYMS {
        if words.iter().any(|w| question.contains(w)) {
            text.push(' ');
            text.push_str(terms);
        }
    }
    text
}

/// Search terms of a text: whole ASCII words and, for CJK runs, character
/// bigrams (Chinese has no spaces, so whole-run matching never hits).
fn terms(text: &str) -> std::collections::HashSet<String> {
    let lower = text.to_lowercase();
    let mut out = std::collections::HashSet::new();
    for run in lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|r| !r.is_empty())
    {
        if run.is_ascii() {
            if run.len() >= 2 {
                out.insert(run.to_owned());
            }
            continue;
        }
        let chars: Vec<char> = run.chars().collect();
        for pair in chars.windows(2) {
            out.insert(pair.iter().collect());
        }
    }
    out
}

/// Picks what to send with a question: policy/claim records ranked by
/// overlap (they are small, so most fit), then the most relevant sections of
/// AI text documents, weighted so common words like「保險」count little.
fn select_sources(question: &str, rows: Vec<vault::Source>) -> Vec<vault::Source> {
    let wanted = terms(&expand_query(question));
    let (mut records, docs): (Vec<_>, Vec<_>) = rows
        .into_iter()
        .partition(|r| r.kind != "doc" && r.kind != "note");
    records.sort_by_cached_key(|row| {
        let have = terms(&row.markdown);
        std::cmp::Reverse(wanted.iter().filter(|t| have.contains(*t)).count())
    });
    let mut budget = 22_000;
    let mut result = Vec::new();
    for row in records {
        let cost = row.markdown.chars().count();
        if cost <= budget {
            budget -= cost;
            result.push(row);
            if result.len() >= 24 {
                break;
            }
        }
    }
    let doc_terms: Vec<_> = docs.iter().map(|d| terms(&d.markdown)).collect();
    let n = docs.len().max(1) as f64;
    let weight = |t: &String| {
        let df = doc_terms.iter().filter(|d| d.contains(t)).count().max(1) as f64;
        (1.0 + n / df).ln()
    };
    let weights: std::collections::HashMap<&String, f64> =
        wanted.iter().map(|t| (t, weight(t))).collect();
    let mut scored: Vec<(f64, vault::Source)> = docs
        .into_iter()
        .zip(&doc_terms)
        .map(|(doc, have)| {
            let score = weights
                .iter()
                .filter(|(t, _)| have.contains(**t))
                .map(|(_, w)| w)
                .sum();
            (score, doc)
        })
        .filter(|(score, _)| *score > 0.0)
        .collect();
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    let top = scored.first().map(|(s, _)| *s).unwrap_or(0.0);
    let mut doc_budget = 14_000;
    let mut picked = 0;
    for (score, doc) in scored {
        if score < top * 0.35 || picked >= 12 {
            break;
        }
        let cost = doc.markdown.chars().count();
        if cost <= doc_budget {
            doc_budget -= cost;
            picked += 1;
            result.push(doc);
        }
    }
    result
}

#[tauri::command]
async fn run_ai(app: AppHandle, desk: State<'_, Desk>, token: String) -> Outcome<Value> {
    let preview = {
        let mut s = desk.guard()?;
        if s.busy
            || s.selecting
            || !s
                .preview
                .as_ref()
                .is_some_and(|p| p.token == token && p.expires > Instant::now())
        {
            return Err(BAD_PREVIEW.into());
        }
        let preview = s.preview.take().ok_or(BAD_PREVIEW)?;
        s.busy = true;
        s.started = Some(Instant::now());
        s.steps = vec![format!("啟動 {}", preview.engine.label())];
        preview
    };
    let engine = preview.engine;
    let allow_download = preview.request["download"] == true;
    let reporter = app.clone();
    let sink: claude::LineSink = Arc::new(move |line: &str| {
        if engine == Engine::Claude {
            if let Some(q) = engines::claude_quota(line) {
                if let Ok(mut s) = reporter.state::<Desk>().0.lock() {
                    s.quota_claude = Some(stamped(q));
                }
            }
        }
        let steps = engines::describe(engine, line);
        if steps.is_empty() {
            return;
        }
        if let Ok(mut s) = reporter.state::<Desk>().0.lock() {
            for step in steps {
                if s.steps.last() != Some(&step) && s.steps.len() < 40 {
                    s.steps.push(step);
                }
            }
        }
    });
    desk.log("ipc_run_ai_begin");
    let progress_app = app.clone();
    let result = work(move || {
        let mut request: claude::ClaudeRequest =
            serde_json::from_value(preview.request).map_err(|_| BAD_PREVIEW)?;
        request.executable = preview.executable;
        if let Ok(mut s) = progress_app.state::<Desk>().0.lock() {
            s.limit = claude::request_timeout(&request);
        }
        engines::run(engine, request, Some(sink))
    })
    .await;
    {
        let mut s = desk.guard()?;
        s.busy = false;
        s.started = None;
    }
    let result = match result {
        Ok(mut value) => {
            if !allow_download {
                value["downloads"] = json!([]);
            } else if let Some(list) = value["downloads"].as_array().cloned() {
                // Keep only suggestions that point at a real policy.
                let vault = desk.vault()?;
                let kept = work(move || {
                    Ok(list
                        .into_iter()
                        .filter(|d| {
                            d["policyId"].as_str().is_some_and(|id| {
                                vault.get("policies", id).ok().flatten().is_some()
                            })
                        })
                        .collect::<Vec<_>>())
                })
                .await?;
                value["downloads"] = json!(kept);
            }
            if let Some(pid) = value["match"]["policyId"].as_str().map(str::to_owned) {
                let vault = desk.vault()?;
                let real = work(move || vault.get("policies", &pid))
                    .await
                    .ok()
                    .flatten()
                    .is_some();
                if !real {
                    value["match"] = Value::Null;
                }
            }
            Ok(value)
        }
        err => err,
    };
    desk.log(if result.is_ok() {
        "ipc_run_ai_ok"
    } else {
        "ipc_run_ai_error"
    });
    result
}

fn probe_engine(engine: Engine, exe: Option<String>) -> Outcome<Value> {
    if engine == Engine::Claude {
        return probe(exe);
    }
    Ok(match engines::probe(engine, exe.as_deref()) {
        Ok(p) => {
            json!({"ok":true,"version":p.version,"ready":false,"source":p.source,"loggedIn":p.logged_in})
        }
        Err(e) => json!({"ok":false,"ready":false,"code":engines::error_code(engine, &e)}),
    })
}

fn probe(exe: Option<String>) -> Outcome<Value> {
    match claude::probe_claude(exe.as_deref()) {
        Ok(p) => Ok(
            json!({"ok":true,"version":p.version,"ready":false,"source":p.source,"loggedIn":p.logged_in}),
        ),
        Err(code) => {
            let code = match claude::cli_error_code(&code) {
                "MISSING" => "not_found",
                "WRAPPER_ONLY" => "wrapper_only",
                "UNSUPPORTED" => "unsupported",
                "TIMEOUT" => "timeout",
                _ => "launch_failed",
            };
            Ok(json!({"ok":false,"ready":false,"code":code}))
        }
    }
}

#[tauri::command]
async fn probe_ai(desk: State<'_, Desk>, engine: Option<String>) -> Outcome<Value> {
    let engine = Engine::parse(engine.as_deref().unwrap_or("")).ok_or("AI 引擎不是支援的選項。")?;
    let exe = desk.guard()?.exe_for(engine);
    desk.log("ipc_probe_ai_begin");
    let result = work(move || probe_engine(engine, exe)).await;
    desk.log(if result.as_ref().is_ok_and(|v| v["ok"] == true) {
        "ipc_probe_ai_ok"
    } else {
        "ipc_probe_ai_error"
    });
    result
}

/// An engine's quota: Claude's as last reported (null if not yet), Codex's
/// read live (free), Antigravity's not readable (`{unsupported: true}`).
#[tauri::command]
async fn ai_quota(desk: State<'_, Desk>, engine: Option<String>) -> Outcome<Value> {
    let engine = Engine::parse(engine.as_deref().unwrap_or("")).ok_or("AI 引擎不是支援的選項。")?;
    match engine {
        Engine::Claude => Ok(desk.guard()?.quota_claude.clone().unwrap_or(Value::Null)),
        Engine::Agy => Ok(json!({"unsupported": true})),
        Engine::Codex => {
            let exe = desk.guard()?.exe_for(engine);
            let result = work(move || engines::codex_quota(exe.as_deref())).await;
            desk.log(if result.is_ok() {
                "ipc_codex_quota_ok"
            } else {
                "ipc_codex_quota_error"
            });
            result.map(stamped)
        }
    }
}

/// Sends Claude a tiny Haiku request just to learn the current quota.
#[tauri::command]
async fn refresh_claude_quota(desk: State<'_, Desk>) -> Outcome<Value> {
    let exe = {
        let s = desk.guard()?;
        if s.busy || s.selecting {
            return Err(WAIT.into());
        }
        s.executable.clone()
    };
    let seen: Arc<Mutex<Option<Value>>> = Arc::default();
    let noted = Arc::clone(&seen);
    let sink: claude::LineSink = Arc::new(move |line: &str| {
        if let Some(q) = engines::claude_quota(line) {
            if let Ok(mut n) = noted.lock() {
                *n = Some(q);
            }
        }
    });
    desk.log("ipc_claude_quota_begin");
    let ran = work(move || {
        let mut request: claude::ClaudeRequest = serde_json::from_value(
            json!({"mode":"ask","question":"只回覆一個字：好","model":"haiku"}),
        )
        .map_err(|_| "無法建立請求。")?;
        request.executable = exe;
        engines::run(Engine::Claude, request, Some(sink)).map(|_| ())
    })
    .await;
    let quota = seen.lock().ok().and_then(|q| q.clone());
    desk.log(if quota.is_some() {
        "ipc_claude_quota_ok"
    } else {
        "ipc_claude_quota_error"
    });
    let quota = match (quota, ran) {
        (Some(q), _) => stamped(q),
        (None, Err(e)) => return Err(e),
        (None, Ok(())) => return Err("Claude 沒有回報額度資訊（API 金鑰登入時不提供）。".into()),
    };
    desk.guard()?.quota_claude = Some(quota.clone());
    Ok(quota)
}

/// Each main policy's value table, parsed from its text versions.
#[tauri::command]
async fn value_tables(desk: State<'_, Desk>) -> Outcome<Value> {
    let vault = desk.vault()?;
    work(move || vault.value_tables()).await
}

/// The models the user can pick for an engine: `{models: [{id, name}]}`.
#[tauri::command]
async fn list_models(desk: State<'_, Desk>, engine: Option<String>) -> Outcome<Value> {
    let engine = Engine::parse(engine.as_deref().unwrap_or("")).ok_or("AI 引擎不是支援的選項。")?;
    let exe = desk.guard()?.exe_for(engine);
    let result = work(move || engines::models(engine, exe.as_deref())).await;
    desk.log(if result.is_ok() {
        "ipc_list_models_ok"
    } else {
        "ipc_list_models_error"
    });
    Ok(json!({"models": result?}))
}

#[tauri::command]
async fn choose_claude(
    app: AppHandle,
    desk: State<'_, Desk>,
    engine: Option<String>,
) -> Outcome<Option<Value>> {
    let engine = Engine::parse(engine.as_deref().unwrap_or("")).ok_or("AI 引擎不是支援的選項。")?;
    desk.log("ipc_choose_claude_begin");
    {
        let mut s = desk.guard()?;
        if s.busy || s.selecting {
            return Err(WAIT.into());
        }
        s.selecting = true;
        s.preview = None;
    }
    let result = work(move || {
        let window = app.get_webview_window("main").ok_or("找不到主畫面。")?;
        let path = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(format!("選擇 {} 執行檔", engine.label()))
            .add_filter(engine.label(), &["exe"])
            .blocking_pick_file();
        let Some(path) = path else {
            return Ok(None);
        };
        let path = path.into_path().map_err(|_| "無法選擇這個執行檔。")?;
        let exe = path
            .into_os_string()
            .into_string()
            .map_err(|_| "無法讀取執行檔位置。")?;
        let checked = probe_engine(engine, Some(exe.clone()))?;
        Ok(Some((exe, checked)))
    })
    .await;
    let mut s = desk.guard()?;
    s.selecting = false;
    match result {
        Ok(Some((exe, checked))) => {
            if checked["ok"] == true {
                if let Some(vault) = s.vault.clone() {
                    desk.log(match vault.set_executable_setting(engine.setting(), &exe) {
                        Ok(()) => "claude_path_saved",
                        Err(_) => "claude_path_save_error",
                    });
                }
                s.set_exe(engine, Some(exe));
                desk.log("ipc_choose_claude_ok");
            } else {
                desk.log("ipc_choose_claude_error");
            }
            Ok(Some(checked))
        }
        Ok(None) => {
            desk.log("ipc_choose_claude_cancelled");
            Ok(None)
        }
        Err(e) => {
            desk.log("ipc_choose_claude_error");
            Err(e)
        }
    }
}

const UI_EVENTS: &[&str] = &[
    "diagnostics_loaded",
    "renderer_loaded",
    "preload_available",
    "preload_missing",
    "renderer_ready",
    "renderer_error",
    "renderer_resource_failed",
    "renderer_promise_rejected",
    "pick_clicked",
    "pick_requested",
    "pick_opened",
    "pick_cancelled",
    "pick_error",
    "pick_no_bridge",
    "pick_not_ready",
    "pick_still_waiting",
    "vault_list_error",
    "clipboard_ipc_error",
    "clipboard_fallback_used",
];

/// A renderer event code: a fixed startup code, or `ipc_*` / `page_*` / `ui_*`
/// made only of lowercase ASCII, digits and underscores (never user values).
fn ui_event_ok(code: &str) -> bool {
    if UI_EVENTS.contains(&code) {
        return true;
    }
    let rest = ["ipc_", "page_", "ui_"]
        .iter()
        .find_map(|p| code.strip_prefix(p));
    rest.is_some_and(|r| {
        (1..=50).contains(&r.len())
            && r.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    })
}

fn diagnostics(desk: &Desk, ui: Vec<Value>) -> Value {
    let mut lines = vec![
        "家保簿 PolicyBook 診斷記錄".to_owned(),
        format!(
            "app={} runtime=tauri2 os={} arch={}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH
        ),
    ];
    // (time since start, order, line); renderer events without a time sort last.
    let mut rows: Vec<(u128, usize, String)> = Vec::new();
    if let Ok(log) = desk.1.lock() {
        rows.extend(
            log.iter()
                .enumerate()
                .map(|(i, (ms, event))| (*ms, i, format!("main +{ms}ms {event}"))),
        );
    }
    let start = start_ms();
    let n = ui.len().saturating_sub(200);
    for entry in ui.iter().skip(n) {
        let Some(code) = entry
            .as_str()
            .or_else(|| entry.get("code").and_then(Value::as_str))
        else {
            continue;
        };
        if !ui_event_ok(code) {
            continue;
        }
        let order = rows.len();
        let took = entry
            .get("ms")
            .and_then(Value::as_u64)
            .map(|ms| format!(" {}ms", ms.min(86_400_000)))
            .unwrap_or_default();
        match entry.get("at").and_then(Value::as_f64) {
            Some(at) if at.is_finite() && at >= start as f64 => {
                let rel = (at as u128).saturating_sub(start);
                rows.push((rel, order, format!("ui   +{rel}ms {code}{took}")));
            }
            _ => rows.push((u128::MAX, order, format!("ui {code}{took}"))),
        }
    }
    rows.sort_by_key(|r| (r.0, r.1));
    lines.extend(rows.into_iter().map(|r| r.2));
    json!({"text":lines.join("\n")})
}

#[tauri::command]
fn get_diagnostics(desk: State<'_, Desk>, renderer_events: Vec<Value>) -> Value {
    diagnostics(&desk, renderer_events)
}

#[tauri::command]
fn copy_diagnostics(
    app: AppHandle,
    desk: State<'_, Desk>,
    renderer_events: Vec<Value>,
) -> Outcome<Value> {
    desk.log("copy_requested");
    let log = diagnostics(&desk, renderer_events);
    app.clipboard()
        .write_text(log["text"].as_str().unwrap_or_default().to_owned())
        .map_err(|_| "無法寫入剪貼簿。")?;
    Ok(log)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Desk::default())
        .manage(update::Pending::default())
        .setup(|app| {
            let info = app.state::<Desk>();
            info.log("app_ready");
            update::clean_up();
            WebviewWindowBuilder::from_config(app.handle(), &app.config().app.windows[0])?
                .on_navigation(|url| {
                    (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                        || (matches!(url.scheme(), "http" | "https")
                            && url.host_str() == Some("tauri.localhost")
                            && url.port().is_none())
                })
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .on_page_load(|window, _| window.state::<Desk>().log("index_event"))
                .build()?;
            info.log("window_created");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_vault,
            open_last_vault,
            list,
            save,
            remove,
            pick_images,
            attach_photos,
            convert_pdf,
            list_photos,
            photo_preview,
            upload_photos,
            attach_doc,
            add_doc_data,
            add_photo_data,
            download_photo,
            rename_photo,
            open_attachment,
            delete_photo,
            open_policy_folder,
            list_chats,
            get_chat,
            save_chat,
            remove_chat,
            list_notes,
            get_note,
            save_note,
            remove_note,
            open_notes_folder,
            recent_vaults,
            open_recent_vault,
            forget_recent_vault,
            start_options,
            set_ask_on_start,
            set_profile_name,
            list_trash,
            restore_trash,
            delete_trash,
            update::update_options,
            update::set_auto_update,
            update::check_update,
            update::update_progress,
            update::install_update,
            update::open_release_page,
            get_prefs,
            save_prefs,
            open_vault_folder,
            download_files,
            prepare_ai,
            run_ai,
            ai_progress,
            probe_ai,
            ai_quota,
            value_tables,
            refresh_claude_quota,
            list_models,
            choose_claude,
            get_diagnostics,
            copy_diagnostics
        ])
        .run(tauri::generate_context!())
        .expect("無法啟動家保簿 PolicyBook");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs the fill prompt on a made-up contract. `cargo test -- --ignored live_fill`
    #[test]
    #[ignore]
    fn live_fill() {
        let doc = "# 範例人壽 保險單
* 保單號碼：9900001111
* 要保人：王小明
## 保單面頁
契約始期：中華民國110年03月15日
                   | 保險種類 | 保險金額 | 保險費 | 繳費年限 |
|---|---|---|---|
| 十年繳增額終身壽險 | 300,000 | 52,000（折扣1%後 51,480） | 10年 |
                   本保單預定利率為 0.02。繳法：年繳。
## 人壽保險要保書
### 三、受益人
* 身故受益人：未填寫
                   ## 保戶服務小百科
免付費客服專線：0800-000-123；海外急難救援：+886-2-1234-5678";
        let (masked, _) = mask::mask_pii(doc);
        let request = json!({
            "mode":"ask","question":fill_prompt("王小明 · 十年繳增額終身壽險"),
            "records":[{"id":"p1","kind":"policies","file":"policy.md","markdown":"# 十年繳增額終身壽險
- 成員：王小明"},
                       {"id":"範例 · 保單","kind":"doc","file":"x.md","markdown":masked}]});
        // LIVE_FILL_ENGINES=claude,codex,agy (default all); LIVE_CLAUDE = claude.exe path.
        let engines =
            std::env::var("LIVE_FILL_ENGINES").unwrap_or_else(|_| "claude,codex,agy".into());
        for key in engines.split(',') {
            let engine = Engine::parse(key).expect("engine");
            let mut req: claude::ClaudeRequest = serde_json::from_value(request.clone()).unwrap();
            req.executable = (engine == Engine::Claude)
                .then(|| std::env::var("LIVE_CLAUDE").ok())
                .flatten();
            let r = engines::run(engine, req, None).unwrap_or_else(|e| panic!("{key}: {e}"));
            let answer = r["answer"].as_str().unwrap_or_default();
            println!(
                "== {key}
{answer}"
            );
            assert!(
                answer.contains("9900001111") && answer.contains("王小明"),
                "{key} did not fill the fields"
            );
        }
    }

    #[test]
    fn fill_sends_the_policy_record_and_its_data_pages_only() {
        let src = |kind: &str, id: &str, md: &str| vault::Source {
            id: id.into(),
            kind: kind.into(),
            file: "f".into(),
            markdown: md.into(),
            pdf: None,
        };
        let rows = vec![
            src("policies", "p1", "# 本保單"),
            src("policies", "r1", "# 附約"),
            src(
                "doc",
                "d · 前言",
                "# 某某人壽 保險單
保單號碼 1",
            ),
            src(
                "doc",
                "d · 保單面頁",
                "## 保單面頁
保費",
            ),
            src(
                "doc",
                "d · 一、要保人資料",
                "（人壽保險要保書）
### 一、要保人資料
姓名",
            ),
            src(
                "doc",
                "d · 第二十二條",
                "（某某 保險單條款）
### 第二十二條【除外責任】
不理賠",
            ),
            src(
                "doc",
                "d · 第四條【聯絡方法】",
                "（海外緊急救援服務辦法）
### 第四條【聯絡方法】
電話",
            ),
            src("note", "n", "筆記"),
        ];
        let picked: Vec<String> = fill_sources("p1", rows).into_iter().map(|s| s.id).collect();
        assert_eq!(
            picked,
            [
                "p1",
                "d · 前言",
                "d · 保單面頁",
                "d · 一、要保人資料",
                "d · 第四條【聯絡方法】"
            ]
        );
        assert!(
            fill_prompt("家人 · 壽險").contains("「家人 · 壽險」")
                && fill_prompt("x").contains("```json")
        );
    }
    #[test]
    fn diagnostic_log_never_copies_user_values() {
        let desk = Desk::default();
        desk.log("vault_ready");
        let report = diagnostics(
            &desk,
            vec![
                json!({"code":"renderer_ready","error":"sensitive"}),
                json!("secret-path"),
                json!("pick_clicked"),
                json!({"code":"ipc_save_note_ok","at":1.0e15,"ms":12}),
                json!({"code":"ipc_D:/secret","ms":1}),
                json!({"code":"page_notes"}),
            ],
        );
        let text = report["text"].as_str().unwrap();
        assert!(
            text.contains("vault_ready")
                && text.contains("renderer_ready")
                && text.contains("pick_clicked")
                && text.contains("ipc_save_note_ok 12ms")
                && text.contains("page_notes")
        );
        assert!(!text.contains("sensitive") && !text.contains("secret"));
    }
    #[test]
    fn selects_relevant_document_sections_by_chinese_terms() {
        let src = |kind: &str, id: &str, md: &str| vault::Source {
            id: id.into(),
            kind: kind.into(),
            file: "policies/a/x.md".into(),
            markdown: md.into(),
            pdf: None,
        };
        let rows = vec![
            src("policies", "p1", "# 住院醫療 保險"),
            src("doc", "第一條", "## 第一條 保險契約的構成 本保險"),
            src(
                "doc",
                "第十條",
                "## 第十條 契約的終止 要保人終止契約時償付解約金 保險",
            ),
            src("doc", "第二十二條", "## 第二十二條 除外責任 保險"),
        ];
        let picked = select_sources("解約金怎麼算？", rows);
        let ids: Vec<_> = picked.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["p1", "第十條"]);
        let rows = vec![
            src("doc", "第十條", "## 第十條 契約的終止 解約金"),
            src(
                "doc",
                "第二十二條",
                "## 第二十二條 除外責任 有下列情形之一者，本公司不負給付責任",
            ),
        ];
        let ids: Vec<_> = select_sources("什麼情況不理賠", rows)
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(ids, vec!["第二十二條"]);
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(civil_date(20_779), "2026-11-22");
    }

    #[test]
    fn photos_are_stored_as_webp_and_capped() {
        let mut sample = Vec::new();
        JpegEncoder::new(&mut sample)
            .encode_image(&image::RgbImage::new(5000, 100))
            .unwrap();
        let webp = to_webp(&sample).unwrap();
        assert!(webp.starts_with(b"RIFF") && &webp[8..12] == b"WEBP");
        let back = decode_photo(&webp, 16_000, "x").unwrap();
        assert!(back.width() == 4096 && (81..=82).contains(&back.height()));
        assert!(to_webp(b"%PDF-1.7").is_err());
        assert!(normalize_image(&webp).is_ok());
    }

    #[test]
    fn image_rejects_non_image_and_converts_jpeg() {
        assert!(normalize_image(b"not an image").is_err());
        let mut sample = Vec::new();
        JpegEncoder::new(&mut sample)
            .encode_image(&image::RgbImage::new(16, 16))
            .unwrap();
        let jpeg = normalize_image(&sample).unwrap();
        assert_eq!(image::guess_format(&jpeg).unwrap(), ImageFormat::Jpeg);
    }
}
