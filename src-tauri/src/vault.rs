//! Local Markdown vault interoperable with family-policy:v1 from the Electron app.
//! Path/identity checks fail closed for common substitutions. This is not a sandbox
//! against arbitrary concurrent filesystem changes by another process of the same user.
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tempfile::NamedTempFile;
use uuid::Uuid;

const FORMAT: &str = "family-policy:v1";
const KINDS: [&str; 2] = ["policies", "claims"];
const POLICIES: &str = "policies";
const CLAIMS: &str = "claims";
const POLICY_FILE: &str = "policy.md";
/// Riders live in their main policy's folder: `<folder>/riders/<name>.md`.
const RIDERS: &str = "riders";
const MAX_RECORD: usize = 65536;
const SETTINGS: &str = "family-policy-settings.json";
const MAX_SETTINGS: usize = 16384;
const CHATS: &str = "chats";
const CHAT_FORMAT: &str = "family-policy-chat:v1";
/// Notes: plain Markdown files `notes/<title>.md`; the first line may carry
/// `<!-- family-policy-note:v1 {json} -->` with id, created, pinned, policies.
const NOTES: &str = "notes";
/// 最近刪除: deleted items wait here (one folder each) before going for good.
const TRASH: &str = ".trash";
const TRASH_ITEM: &str = "item.json";
pub const TRASH_DAYS: u64 = 30;
const DAY_MS: u64 = 86_400_000;
const NOTE_MARK: &str = "<!-- family-policy-note:v1 ";
const MAX_NOTE: usize = 512 * 1024;
const MAX_CHAT: usize = 1024 * 1024;
const MAX_PHOTO: usize = 50 * 1024 * 1024;
const MAX_DOC: usize = 2 * 1024 * 1024;
/// PDFs read for transcription by engines that do not upload the file itself.
pub const MAX_PDF_READ: usize = 200 * 1024 * 1024;
type VResult<T> = Result<T, String>;
type Identity = (u64, u64);

#[derive(Clone, Debug, Serialize)]
pub struct Source {
    pub id: String,
    pub kind: String,
    pub file: String,
    pub markdown: String,
    /// For AI text documents: the vault-relative path of the original PDF.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf: Option<String>,
}

/// A policy record with where it lives. `dir` is the folder holding the
/// attachments and claims (for a rider: its main policy's folder).
struct Entry {
    dir: PathBuf,
    file: PathBuf,
    rider: bool,
    record: Value,
}

/// A free path `<base>/<wanted><ext>`, adding " (2)", " (3)"… on clashes.
/// `keep` (the record's current path) counts as free, also when it differs
/// only in letter case.
fn free_name(base: &Path, wanted: &str, ext: &str, keep: Option<&Path>) -> VResult<PathBuf> {
    for n in 1..1000 {
        let name = if n == 1 {
            format!("{wanted}{ext}")
        } else {
            format!("{wanted} ({n}){ext}")
        };
        let path = base.join(&name);
        if let Some(k) = keep {
            if k == path
                || (k.parent() == Some(base)
                    && k.file_name()
                        .and_then(|f| f.to_str())
                        .is_some_and(|f| f.to_lowercase() == name.to_lowercase()))
            {
                return Ok(k.to_path_buf());
            }
        }
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(path),
            Err(e) => return Err(io_err(e)),
            Ok(_) => {}
        }
    }
    Err("同名檔案太多。".into())
}

/// Splits a note file into its metadata line (if any) and the body.
fn parse_note(text: &str) -> (Map<String, Value>, &str) {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    if let Some(rest) = text.strip_prefix(NOTE_MARK) {
        let (line, body) = rest.split_once('\n').unwrap_or((rest, ""));
        if let Some(json) = line.trim_end_matches('\r').strip_suffix(" -->") {
            if let Ok(Value::Object(meta)) = serde_json::from_str::<Value>(json) {
                return (meta, body);
            }
        }
    }
    (Map::new(), text)
}

/// A stable id for a note file written outside the app (no metadata line).
fn note_file_id(name: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in name.as_bytes() {
        hash = (hash ^ u64::from(*b)).wrapping_mul(0x100000001b3);
    }
    format!("f{hash:016x}")
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Policy ids linked from a note: safe ids only, at most 50.
fn note_policies(value: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(Value::Array(items)) = value {
        for id in items.iter().filter_map(Value::as_str) {
            if safe_id(id).is_ok() && !out.iter().any(|x| x == id) && out.len() < 50 {
                out.push(id.to_owned());
            }
        }
    }
    out
}

/// One note read from disk.
struct Note {
    path: PathBuf,
    id: String,
    title: String,
    body: String,
    created: u64,
    updated: u64,
    pinned: bool,
    policies: Vec<String>,
}

impl Note {
    fn summary(&self) -> Value {
        let preview: String = self
            .body
            .lines()
            .map(|l| l.trim_start_matches(['#', '-', '*', '>', ' ']).trim())
            .filter(|l| !l.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(80)
            .collect();
        json!({"id":self.id, "title":self.title, "created":self.created, "updated":self.updated,
            "pinned":self.pinned, "policies":self.policies, "preview":preview})
    }
}

pub struct Vault {
    root: PathBuf,
    identities: [Identity; 2],
    writes: Mutex<()>,
}

fn io_err(e: io::Error) -> String {
    format!("無法讀寫資料夾或檔案：{}", e.kind())
}

fn unsafe_path() -> String {
    "資料路徑不安全或已變更；請重新選擇實際資料夾。".into()
}

fn kind_idx(kind: &str) -> VResult<usize> {
    KINDS
        .iter()
        .position(|k| *k == kind)
        .ok_or_else(|| "不支援的資料類型。".into())
}

fn safe_id(value: &str) -> VResult<&str> {
    let bytes = value.as_bytes();
    let alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    let reserved = matches!(value, "con" | "prn" | "aux" | "nul")
        || (bytes.len() == 4
            && (value.starts_with("com") || value.starts_with("lpt"))
            && bytes[3].is_ascii_digit());
    if reserved
        || bytes.is_empty()
        || bytes.len() > 80
        || !alnum(bytes[0])
        || !bytes.iter().all(|&c| alnum(c) || matches!(c, b'_' | b'-'))
    {
        return Err("ID 只能使用小寫英數字、底線或連字號，且不可使用保留名稱。".into());
    }
    Ok(value)
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c| {
        matches!(c,
        '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
        '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

fn str_field<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    label: &str,
    limit: usize,
    required: bool,
) -> VResult<&'a str> {
    match obj.get(key) {
        None | Some(Value::Null) if !required => Ok(""),
        Some(Value::String(s))
            if s.encode_utf16().count() <= limit
                && !s.contains('\0')
                && (!required || !js_trim(s).is_empty()) =>
        {
            Ok(js_trim(s))
        }
        _ => Err(format!(
            "{label}必須是{}{limit} 字以內文字。",
            if required { "非空的" } else { "" }
        )),
    }
}

fn pick<'a>(obj: &'a Map<String, Value>, key: &str, list: &[&str]) -> VResult<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| list.contains(s))
        .ok_or_else(|| format!("{key} 不是支援的選項。"))
}

fn date<'a>(obj: &'a Map<String, Value>, key: &str) -> VResult<&'a str> {
    let s = match obj.get(key) {
        None | Some(Value::Null) => return Ok(""),
        Some(Value::String(s)) if s.is_empty() => return Ok(""),
        Some(Value::String(s)) => s.as_str(),
        _ => return Err(format!("{key} 必須是有效日期（YYYY-MM-DD）。")),
    };
    let bytes = s.as_bytes();
    if bytes.len() == 10
        && bytes.iter().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                *b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
    {
        let year: u32 = s[0..4].parse().unwrap_or_default();
        let mon: u32 = s[5..7].parse().unwrap_or_default();
        let day: u32 = s[8..10].parse().unwrap_or_default();
        let days = match mon {
            1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
            4 | 6 | 9 | 11 => 30,
            2 => {
                if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400))
                {
                    29
                } else {
                    28
                }
            }
            _ => 0,
        };
        if year >= 1900 && day >= 1 && day <= days {
            return Ok(s);
        }
    }
    Err(format!("{key} 必須是有效日期（YYYY-MM-DD）。"))
}

/// 保障型態: renewed yearly, fixed term, or for life.
const TERMS: [&str; 3] = ["一年一約", "定期", "終身"];

/// An optional choice: missing, null or "" become "".
fn opt_pick<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    label: &str,
    list: &[&str],
) -> VResult<&'a str> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(""),
        Some(Value::String(s)) if s.is_empty() || list.contains(&s.as_str()) => Ok(s),
        _ => Err(format!("{label}不是支援的選項。")),
    }
}

/// An optional number between 0 and `max`: missing, null or "" become null.
fn opt_num(obj: &Map<String, Value>, key: &str, label: &str, max: f64) -> VResult<Value> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(Value::Null),
        Some(Value::String(v)) if v.is_empty() => Ok(Value::Null),
        Some(Value::Number(n)) if n.as_f64().is_some_and(|v| (0.0..=max).contains(&v)) => {
            Ok(Value::Number(n.clone()))
        }
        _ => Err(format!("{label}必須是 0 至 {max} 的數值。")),
    }
}

/// Normalises user preferences: unknown keys are dropped, missing ones get defaults.
/// A model id that is safe to hand to a CLI as one argument ("" = its default).
pub fn valid_model(s: &str) -> bool {
    s.len() <= 80
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "._:/-".contains(c))
}

/// Colour slots (0–7) for insurers and agents: `{insurer: {name: n}, agent: {name: n}}`.
fn clean_colors(input: Option<&Value>) -> VResult<Value> {
    let mut out = Map::new();
    for kind in ["insurer", "agent"] {
        let mut map = Map::new();
        match input.and_then(|v| v.get(kind)) {
            None | Some(Value::Null) => {}
            Some(Value::Object(src)) => {
                for (name, slot) in src {
                    let ok = !name.trim().is_empty()
                        && name.chars().count() <= 160
                        && slot.as_u64().is_some_and(|n| n < 8);
                    if !ok {
                        return Err("顏色設定格式不正確。".into());
                    }
                    if map.len() < 300 {
                        map.insert(name.clone(), slot.clone());
                    }
                }
            }
            _ => return Err("顏色設定格式不正確。".into()),
        }
        out.insert(kind.into(), Value::Object(map));
    }
    Ok(Value::Object(out))
}

fn clean_prefs(input: &Value) -> VResult<Value> {
    let none = Map::new();
    let obj = match input {
        Value::Object(m) => m,
        Value::Null => &none,
        _ => return Err("設定格式不正確。".into()),
    };
    let ai = match obj.get("ai") {
        Some(Value::Object(m)) => m,
        None | Some(Value::Null) => &none,
        _ => return Err("AI 設定格式不正確。".into()),
    };
    let int = |m: &Map<String, Value>,
               key: &str,
               label: &str,
               lo: u64,
               hi: u64,
               def: u64|
     -> VResult<u64> {
        match m.get(key) {
            None | Some(Value::Null) => Ok(def),
            Some(v) => v
                .as_u64()
                .filter(|n| (lo..=hi).contains(n))
                .ok_or_else(|| format!("{label}必須是 {lo} 至 {hi} 的整數。")),
        }
    };
    let flag = |key: &str, def: bool| -> VResult<bool> {
        match ai.get(key) {
            None | Some(Value::Null) => Ok(def),
            Some(Value::Bool(b)) => Ok(*b),
            _ => Err("AI 預設選項必須是勾選或不勾選。".into()),
        }
    };
    let models = match ai.get("models") {
        Some(Value::Object(m)) => m,
        None | Some(Value::Null) => &none,
        _ => return Err("AI 模型設定格式不正確。".into()),
    };
    let model = |k: &str| -> VResult<String> {
        match models.get(k) {
            None | Some(Value::Null) => Ok(String::new()),
            Some(Value::String(s)) if valid_model(s) => Ok(s.clone()),
            _ => Err("模型名稱不正確。".into()),
        }
    };
    let models =
        json!({"claude": model("claude")?, "codex": model("codex")?, "agy": model("agy")?});
    let remind = int(obj, "remindDays", "提醒範圍", 7, 365, 30)?;
    let warn = int(obj, "warnDays", "警示天數", 0, 60, 7)?.min(remind);
    Ok(json!({
        "agent": str_field(obj, "agent", "預設保險員", 80, false)?,
        "frequency": opt_pick(obj, "frequency", "預設繳費頻率", &["月繳","季繳","半年繳","年繳","躉繳"])?,
        "type": opt_pick(obj, "type", "預設險種", &["醫療險","壽險","意外險","車險","其他"])?,
        "remindDays": remind, "warnDays": warn,
        "colors": clean_colors(obj.get("colors"))?,
        "ai": {
            "engine": match ai.get("engine") {
                None | Some(Value::Null) => "claude",
                Some(Value::String(e)) if ["claude", "codex", "agy"].contains(&e.as_str()) => e.as_str(),
                _ => return Err("AI 引擎不是支援的選項。".into()),
            },
            "allowWeb": flag("allowWeb", true)?, "withHistory": flag("withHistory", true)?,
            "withPdf": flag("withPdf", false)?, "withNotes": flag("withNotes", false)?,
            "allowDownload": flag("allowDownload", false)?,
            "maskPii": flag("maskPii", true)?,
            "historyTurns": int(ai, "historyTurns", "問答組數", 1, 10, 4)?,
            "models": models,
        }
    }))
}

fn normalize(kind: &str, input: &Value, id: &str) -> VResult<Value> {
    kind_idx(kind)?;
    safe_id(id)?;
    let obj = input.as_object().ok_or("資料格式不正確。")?;
    if kind == "policies" {
        let premium = match obj.get("premium") {
            None | Some(Value::Null) => Value::Null,
            Some(Value::String(v)) if v.is_empty() => Value::Null,
            Some(Value::Number(n)) if n.as_f64().is_some_and(|p| (0.0..=1e9).contains(&p)) => {
                Value::Number(n.clone())
            }
            _ => return Err("保費必須是 0 至 10 億的有限數值。".into()),
        };
        let parent = match obj.get("parentId") {
            None | Some(Value::Null) => "",
            Some(Value::String(s)) if s.is_empty() => "",
            Some(Value::String(s)) => safe_id(s)?,
            _ => return Err("主約 ID 格式不正確。".into()),
        };
        if parent == id {
            return Err("保單不能是自己的附約。".into());
        }
        Ok(json!({
            "parentId":parent, "policyNumber":str_field(obj,"policyNumber","保單號碼",60,false)?,
            "holder":str_field(obj,"holder","要保人",80,false)?, "agent":str_field(obj,"agent","保險員",80,false)?,
            "term":opt_pick(obj,"term","保障型態",&TERMS)?, "startDate":date(obj,"startDate")?,
            "payYears":opt_num(obj,"payYears","繳費年期",100.0)?, "sumAssured":opt_num(obj,"sumAssured","保額",1e11)?,
            "id":id, "member":str_field(obj,"member","成員",80,true)?, "insurer":str_field(obj,"insurer","保險公司",120,true)?,
            "name":str_field(obj,"name","名稱",160,true)?, "type":pick(obj,"type",&["醫療險","壽險","意外險","車險","其他"])?, "premium":premium,
            "frequency":pick(obj,"frequency",&["月繳","季繳","半年繳","年繳","躉繳"])?, "nextPayment":date(obj,"nextPayment")?,
            "expiry":date(obj,"expiry")?, "status":pick(obj,"status",&["生效中","已失效","已終止"])?,
            "progress":opt_pick(obj,"progress","資料完整度",&["待整理","整理中","已完成"])?,
            "beneficiary":str_field(obj,"beneficiary","受益人",120,false)?, "rate":opt_num(obj,"rate","預定利率",20.0)?,
            "contacts":str_field(obj,"contacts","客服／急難救援電話",200,false)?,
            "location":str_field(obj,"location","人工備註",500,false)?, "notes":str_field(obj,"notes","AI 備註",2000,false)?
        }))
    } else {
        Ok(json!({
            "id":id, "policyId":safe_id(obj.get("policyId").and_then(Value::as_str).unwrap_or(""))?,
            "title":str_field(obj,"title","理賠名稱",160,true)?, "status":pick(obj,"status",&["準備中","已送件","待補件","已結案"])?,
            "date":date(obj,"date")?, "nextAction":str_field(obj,"nextAction","下一步",500,false)?,
            "notes":str_field(obj,"notes","備註",2000,false)?
        }))
    }
}

/// Who transcribed a document ("Codex · gpt-5.6-luna"), safe inside an
/// HTML comment attribute: no quotes, brackets, control chars or "--".
fn doc_by(s: &str) -> String {
    let mut out: String = s
        .chars()
        .filter(|c| !c.is_control() && !"\"<>\\".contains(*c))
        .take(80)
        .collect();
    while out.contains("--") {
        out = out.replace("--", "-");
    }
    out.trim().to_owned()
}

/// The `by` attribute of a document's header comment, and whether the user
/// uploaded it (`origin="upload"`), if the file has our header.
fn read_doc_meta(path: &Path) -> Option<(String, bool)> {
    let (file, _) = checked_handle(path, false).ok()?;
    let mut head = Vec::new();
    file.take(600).read_to_end(&mut head).ok()?;
    let head = String::from_utf8_lossy(&head);
    let line = head.lines().next()?;
    if !line.starts_with("<!-- family-policy-doc:v1 ") {
        return None;
    }
    let by = line.split_once(" by=\"")?.1.split_once('"')?.0;
    let by = doc_by(by);
    (!by.is_empty()).then(|| (by, line.contains(" origin=\"upload\"")))
}

fn md_text(s: &str) -> String {
    s.chars().fold(String::new(), |mut out, c| {
        match c {
            '\r' | '\n' | '\u{2028}' | '\u{2029}' => out.push(' '),
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            c => {
                if "\\`*_{}[]()#+-.!|~@".contains(c) {
                    out.push('\\');
                }
                out.push(c);
            }
        }
        out
    })
}

fn markdown(kind: &str, record: &Value) -> VResult<String> {
    let claims = kind == "claims";
    let summary: &[(&str, &str)] = if claims {
        &[
            ("保單 ID", "policyId"),
            ("狀態", "status"),
            ("日期", "date"),
            ("下一步", "nextAction"),
        ]
    } else {
        &[
            ("成員", "member"),
            ("要保人", "holder"),
            ("保險員", "agent"),
            ("保險公司", "insurer"),
            ("保單號碼", "policyNumber"),
            ("主約 ID", "parentId"),
            ("類型", "type"),
            ("狀態", "status"),
            ("資料完整度", "progress"),
            ("保障型態", "term"),
            ("契約生效日", "startDate"),
            ("繳費年期", "payYears"),
            ("保額", "sumAssured"),
            ("保費", "premium"),
            ("繳費頻率", "frequency"),
            ("受益人", "beneficiary"),
            ("預定利率（%）", "rate"),
            ("客服／急難救援電話", "contacts"),
            ("下次繳費", "nextPayment"),
            ("到期日", "expiry"),
            ("人工備註", "location"),
        ]
    };
    let mut out = format!(
        "# {}\n\n",
        md_text(
            record[if claims { "title" } else { "name" }]
                .as_str()
                .unwrap_or("")
        )
    );
    for &(label, key) in summary {
        let v = &record[key];
        if key == "parentId" && v.as_str().unwrap_or("").is_empty() {
            continue; // main policies have no parent
        }
        let value = if key == "progress" && v.as_str().unwrap_or("").is_empty() {
            "待整理".into() // not set yet counts as 待整理
        } else if v.is_null() || v.as_str() == Some("") {
            "未填".into()
        } else if let Some(s) = v.as_str() {
            md_text(s)
        } else {
            md_text(&v.to_string())
        };
        out.push_str(&format!("- {label}：{value}\n"));
    }
    out.push_str("\n下方 JSON 為應用程式讀取的資料；請優先使用應用程式編輯。\n\n```json\n");
    let payload = json!({"format":FORMAT,"kind":kind,"record":record});
    out.push_str(&serde_json::to_string_pretty(&payload).map_err(|_| "無法產生資料區塊。")?);
    out.push_str("\n```\n");
    Ok(out)
}

fn from_markdown(kind: &str, id: Option<&str>, source: &str) -> VResult<Value> {
    let mut lines = source.lines();
    lines
        .find(|line| *line == "```json")
        .ok_or("Markdown 缺少資料區塊。")?;
    let mut payload = String::new();
    for line in lines {
        if line == "```" {
            let parsed: Value =
                serde_json::from_str(&payload).map_err(|_| "Markdown 資料區塊不是有效 JSON。")?;
            let found = parsed["record"]["id"].as_str().unwrap_or("");
            if parsed["format"].as_str() != Some(FORMAT)
                || parsed["kind"].as_str() != Some(kind)
                || id.is_some_and(|id| id != found)
            {
                return Err("Markdown 資料類型、格式版本或 ID 不符。".into());
            }
            return normalize(kind, &parsed["record"], safe_id(found)?);
        }
        payload.push_str(line);
        payload.push('\n');
    }
    Err("Markdown 缺少資料區塊結尾。".into())
}

fn linked(meta: &Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        } // FILE_ATTRIBUTE_REPARSE_POINT
    }
    false
}

fn open_path(path: &Path, directory: bool) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(
            libc::O_NOFOLLOW | libc::O_NONBLOCK | if directory { libc::O_DIRECTORY } else { 0 },
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // OPEN_REPARSE_POINT plus BACKUP_SEMANTICS to open directories.
        opts.custom_flags(0x00200000 | if directory { 0x02000000 } else { 0 });
    }
    opts.open(path)
}

#[cfg(unix)]
fn identity(file: &File) -> io::Result<(Identity, u64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata()?;
    Ok(((meta.dev(), meta.ino()), meta.nlink()))
}

#[cfg(windows)]
fn identity(file: &File) -> io::Result<(Identity, u64)> {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct FileInfo {
        attributes: u32,
        creation: [u32; 2],
        access: [u32; 2],
        write: [u32; 2],
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        index_high: u32,
        index_low: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(handle: *mut c_void, info: *mut FileInfo) -> i32;
    }
    let mut buffer = std::mem::MaybeUninit::<FileInfo>::uninit();
    // A live handle is borrowed from File and the out-parameter has the documented C layout.
    let result = unsafe { GetFileInformationByHandle(file.as_raw_handle(), buffer.as_mut_ptr()) };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    let data = unsafe { buffer.assume_init() };
    Ok((
        (
            u64::from(data.volume),
            (u64::from(data.index_high) << 32) | u64::from(data.index_low),
        ),
        u64::from(data.links),
    ))
}

fn checked_handle(path: &Path, directory: bool) -> VResult<(File, Identity)> {
    let pre = fs::symlink_metadata(path).map_err(io_err)?;
    let expected_type =
        |m: &Metadata| !linked(m) && if directory { m.is_dir() } else { m.is_file() };
    if !expected_type(&pre) {
        return Err(unsafe_path());
    }
    let file = open_path(path, directory).map_err(io_err)?;
    let meta = file.metadata().map_err(io_err)?;
    let (id, nlink) = identity(&file).map_err(io_err)?;
    if !expected_type(&meta) || (!directory && nlink != 1) {
        return Err(unsafe_path());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if id != (pre.dev(), pre.ino()) {
            return Err(unsafe_path());
        }
    }
    Ok((file, id))
}

fn exists_checked(path: &Path) -> VResult<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => {
            checked_handle(path, false)?;
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(io_err(e)),
    }
}

fn safe_component(value: &std::ffi::OsStr) -> VResult<()> {
    let text = value.to_str().ok_or_else(unsafe_path)?;
    if (text.ends_with(' ') || text.ends_with('.'))
        || text.chars().any(|c| {
            c.is_control() || matches!(c, ':' | '\\' | '/' | '"' | '<' | '>' | '|' | '?' | '*')
        })
    {
        return Err(unsafe_path());
    }
    Ok(())
}

fn no_link_ancestors(path: &Path) -> VResult<()> {
    let mut current = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => return Err(unsafe_path()),
            Component::Normal(value) => {
                safe_component(value)?;
                current.push(value);
                let m = fs::symlink_metadata(&current).map_err(io_err)?;
                if linked(&m) || !m.is_dir() {
                    return Err(unsafe_path());
                }
            }
            _ => current.push(component.as_os_str()),
        }
    }
    Ok(())
}

fn read_bounded(file: File, limit: usize) -> VResult<Vec<u8>> {
    let meta = file.metadata().map_err(io_err)?;
    if meta.len() > limit as u64 {
        return Err("檔案超過大小限制。".into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io_err)?;
    if bytes.len() > limit {
        return Err("檔案超過大小限制。".into());
    }
    Ok(bytes)
}

/// Folder name for a policy: "member - name", made safe for Windows.
fn folder_name(record: &Value) -> String {
    let raw = format!(
        "{} - {}",
        record["member"].as_str().unwrap_or("").trim(),
        record["name"].as_str().unwrap_or("").trim()
    );
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, ':' | '\\' | '/' | '"' | '<' | '>' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .take(80)
        .collect();
    let name = cleaned
        .trim()
        .trim_end_matches(['.', ' '])
        .trim()
        .to_owned();
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit());
    if name.is_empty() || name == "-" {
        "保單".into()
    } else if reserved {
        format!("_{name}")
    } else {
        name
    }
}

fn make_dir(path: &Path) -> VResult<()> {
    #[allow(unused_mut)]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(io_err(e)),
    }
}

/// A real (non-link) directory whose canonical path is itself.
fn checked_dir(path: &Path) -> VResult<()> {
    checked_handle(path, true)?;
    if fs::canonicalize(path).map_err(io_err)? != path {
        return Err(unsafe_path());
    }
    Ok(())
}

fn write_atomic(dir: &Path, name: &str, bytes: &[u8]) -> VResult<()> {
    let path = dir.join(name);
    exists_checked(&path)?;
    let mut tmp = NamedTempFile::new_in(dir).map_err(io_err)?;
    tmp.as_file_mut().write_all(bytes).map_err(io_err)?;
    tmp.as_file().sync_all().map_err(io_err)?;
    let temp_id = identity(tmp.as_file()).map_err(io_err)?.0;
    if checked_handle(tmp.path(), false)?.1 != temp_id {
        return Err(unsafe_path());
    }
    checked_dir(dir)?;
    exists_checked(&path)?;
    tmp.persist(&path).map_err(|e| io_err(e.error))?;
    Ok(())
}

fn read_record(path: &Path, kind: &str, id: Option<&str>) -> VResult<Value> {
    let (file, expected) = checked_handle(path, false)?;
    let data = read_bounded(file, MAX_RECORD)?;
    if checked_handle(path, false)?.1 != expected {
        return Err(unsafe_path());
    }
    let source = std::str::from_utf8(&data).map_err(|_| "Markdown 資料檔不是有效 UTF-8。")?;
    from_markdown(kind, id, source)
}

/// Attachments kept in a policy folder: JPG/PNG images and PDF documents.
/// Splits an AI text document into (heading, section markdown) pairs at
/// "## " headings; text before the first heading becomes "前言".
/// Very long sections are cut so one section cannot crowd out the rest.
fn doc_sections(text: &str) -> Vec<(String, String)> {
    let text = match text.strip_prefix("<!--") {
        Some(rest) => rest.split_once("-->").map(|(_, r)| r).unwrap_or(rest),
        None => text,
    };
    let clean = |h: &str| -> String {
        h.trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(40)
            .collect()
    };
    let mut out: Vec<(String, String)> = Vec::new();
    // Sections start at "## " (chapter) and "### " / "#### " (article); an
    // article keeps its chapter title as context.
    let mut chapter = String::new();
    let mut heading = "前言".to_owned();
    let mut context = String::new();
    let mut body = String::new();
    for line in text.lines() {
        let level = line.chars().take_while(|c| *c == '#').count();
        let title = line[level..]
            .strip_prefix(' ')
            .filter(|_| (2..=4).contains(&level));
        if let Some(title) = title {
            push_section(&mut out, &heading, &context, &body);
            if level == 2 {
                chapter = clean(title);
                heading = chapter.clone();
                context.clear();
            } else {
                heading = clean(title);
                context = chapter.clone();
            }
            body = format!("{line}\n");
        } else {
            body.push_str(line);
            body.push('\n');
        }
    }
    push_section(&mut out, &heading, &context, &body);
    out
}

/// Adds one section; one longer than 6,000 characters is split at line
/// breaks into parts of about 5,000, and a table cut in two gets its header
/// row again so every part can be read on its own.
fn push_section(out: &mut Vec<(String, String)>, heading: &str, context: &str, body: &str) {
    let trimmed = body.trim();
    if trimmed.chars().filter(|c| !c.is_whitespace()).count() < 8 {
        return;
    }
    let prefix = if context.is_empty() {
        String::new()
    } else {
        format!("（{context}）\n")
    };
    if trimmed.chars().count() <= 6000 {
        out.push((heading.to_owned(), format!("{prefix}{trimmed}")));
        return;
    }
    let is_row = |l: &str| l.trim_start().starts_with('|');
    let is_rule = |l: &str| is_row(l) && l.chars().all(|c| "|:- \t".contains(c));
    let lines: Vec<&str> = trimmed.lines().collect();
    let mut parts: Vec<String> = Vec::new();
    let mut chunk = String::new();
    let mut size = 0;
    let mut table_head: Vec<&str> = Vec::new();
    let mut in_table = false;
    for (i, line) in lines.iter().enumerate() {
        let row = is_row(line);
        if row && !in_table {
            table_head = vec![line];
            if let Some(next) = lines.get(i + 1).filter(|n| is_rule(n)) {
                table_head.push(next);
            }
        }
        in_table = row;
        let len = line.chars().count() + 1;
        if size + len > 5000 && !chunk.trim().is_empty() {
            parts.push(std::mem::take(&mut chunk));
            size = 0;
            if in_table && !table_head.contains(line) {
                for h in &table_head {
                    chunk.push_str(h);
                    chunk.push('\n');
                    size += h.chars().count() + 1;
                }
            }
        }
        chunk.push_str(line);
        chunk.push('\n');
        size += len;
    }
    if !chunk.trim().is_empty() {
        parts.push(chunk);
    }
    for (n, part) in parts.iter().enumerate() {
        let mut text: String = part.trim().chars().take(6000).collect();
        if part.trim().chars().count() > 6000 {
            text.push_str("\n…（本段過長，以下省略；請看原文）");
        }
        let name = if n == 0 {
            heading.to_owned()
        } else {
            format!("{heading}（續{}）", n + 1)
        };
        out.push((name, format!("{prefix}{text}")));
    }
}

/// The policy value table (保單價值表 / 解約金表) in a document: the first
/// Markdown table whose header has 保單年度 and 解約金 (or 解約退還金). Repeated headers,
/// blank lines and page breaks inside the table are skipped. Returns
/// `{columns: [names], rows: [[year, values…]]}`, at most 120 years.
/// A surrender-value column: 解約金, or 解約退還金 as some insurers write it.
/// A display name for a person: trimmed, no control characters, 1–20 characters.
/// One policy's group for a focused question: label, policy ids, sources.
pub type FocusGroup = (String, Vec<String>, Vec<Source>);

fn valid_trash_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

pub fn clean_profile_name(s: &str) -> Option<String> {
    let t: String = s.trim().chars().filter(|c| !c.is_control()).collect();
    let n = t.chars().count();
    (1..=20).contains(&n).then_some(t)
}

/// Reads a folder's person name without opening it as a vault (for the user list).
/// Any problem (missing, unreadable, oversized, malformed) simply yields `None`.
pub fn peek_profile_name(root: &Path) -> Option<String> {
    let path = root.join(SETTINGS);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > MAX_SETTINGS as u64 {
        return None;
    }
    let value: Value = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
    value
        .get("profileName")?
        .as_str()
        .and_then(clean_profile_name)
}

pub fn is_cash_column(s: &str) -> bool {
    s.contains("解約金") || s.contains("解約退還金")
}

pub fn value_table(text: &str) -> Option<Value> {
    let cells = |l: &str| -> Vec<String> {
        l.trim()
            .trim_matches('|')
            .split('|')
            .map(|c| c.replace(['*', '`'], "").trim().to_owned())
            .collect()
    };
    let is_rule =
        |l: &str| l.trim_start().starts_with('|') && l.chars().all(|c| "|:- \t".contains(c));
    let mut lines = text.lines().peekable();
    let header = loop {
        let l = lines.next()?;
        if l.trim_start().starts_with('|') && l.contains("保單年度") && is_cash_column(l) {
            break cells(l);
        }
    };
    let year_col = header.iter().position(|h| h.contains("保單年度"))?;
    let columns: Vec<String> = header
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != year_col)
        .map(|(_, h)| h.chars().take(30).collect())
        .collect();
    let num = |c: &str| -> Option<f64> {
        let t: String = c
            .chars()
            .filter(|ch| !matches!(ch, ',' | ' ' | '$'))
            .collect();
        if t.is_empty() || t == "-" || t == "—" {
            Some(0.0)
        } else {
            t.parse::<f64>().ok().filter(|v| v.is_finite())
        }
    };
    let mut rows: Vec<Value> = Vec::new();
    for l in lines {
        let t = l.trim();
        if t.is_empty() || is_rule(t) || (t.starts_with('|') && t.contains("保單年度")) {
            continue;
        }
        if !t.starts_with('|') {
            if rows.is_empty() {
                continue;
            } else {
                break;
            }
        }
        let c = cells(t);
        let Some(year) = c
            .get(year_col)
            .and_then(|y| y.parse::<u32>().ok())
            .filter(|y| (1..=120).contains(y))
        else {
            continue;
        };
        let mut row = vec![json!(year)];
        for (i, cell) in c.iter().enumerate() {
            if i != year_col {
                row.push(num(cell).map_or(Value::Null, |v| json!(v)));
            }
        }
        if row.len() == columns.len() + 1 && !rows.iter().any(|r| r[0] == year) {
            rows.push(Value::Array(row));
        }
        if rows.len() >= 120 {
            break;
        }
    }
    (rows.len() >= 2).then(|| json!({"columns": columns, "rows": rows}))
}

/// The policy year (1 = the first year) on `today`, both "YYYY-MM-DD".
pub fn policy_year(start: &str, today: &str) -> Option<u32> {
    let p = |d: &str| -> Option<(i32, u32, u32)> {
        let mut it = d.split('-');
        Some((
            it.next()?.parse().ok()?,
            it.next()?.parse().ok()?,
            it.next()?.parse().ok()?,
        ))
    };
    let (sy, sm, sd) = p(start)?;
    let (ty, tm, td) = p(today)?;
    let years = ty - sy - i32::from((tm, td) < (sm, sd));
    u32::try_from(years + 1).ok().filter(|y| *y >= 1)
}

fn is_photo_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == POLICY_FILE {
        return false;
    }
    [".jpg", ".jpeg", ".png", ".webp", ".pdf", ".md"]
        .iter()
        .any(|e| lower.ends_with(e))
        && !name.starts_with('.')
}

/// "jpg", "png" or "pdf" from the file's magic bytes.
fn photo_kind(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("jpg")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else if bytes.starts_with(b"%PDF-") {
        Some("pdf")
    } else {
        None
    }
}

/// A safe file stem from a user-supplied name (extension dropped).
fn clean_photo_stem(name: &str) -> String {
    let name = name.rsplit(['/', '\\']).next().unwrap_or("");
    let stem = match name.rsplit_once('.') {
        Some((s, e))
            if matches!(
                e.to_ascii_lowercase().as_str(),
                "jpg" | "jpeg" | "png" | "webp" | "pdf" | "md"
            ) =>
        {
            s
        }
        _ => name,
    };
    let cleaned: String = stem
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, ':' | '\\' | '/' | '"' | '<' | '>' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .take(80)
        .collect();
    let cleaned = cleaned
        .trim()
        .trim_start_matches('.')
        .trim_end_matches(['.', ' '])
        .trim()
        .to_owned();
    let upper = cleaned.to_ascii_uppercase();
    let reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.as_bytes()[3].is_ascii_digit());
    if cleaned.is_empty() {
        "圖片".into()
    } else if reserved {
        format!("_{cleaned}")
    } else {
        cleaned
    }
}

impl Vault {
    pub fn open(selected: &Path) -> VResult<Self> {
        if !selected.is_absolute() || selected.parent().is_none() {
            return Err(unsafe_path());
        }
        no_link_ancestors(selected)?;
        let (_, first) = checked_handle(selected, true)?;
        let root = fs::canonicalize(selected).map_err(io_err)?;
        no_link_ancestors(&root)?;
        let (_, root_id) = checked_handle(&root, true)?;
        if first != root_id {
            return Err(unsafe_path());
        }
        let policies = root.join(POLICIES);
        make_dir(&policies)?;
        let (_, policies_id) = checked_handle(&policies, true)?;
        if fs::canonicalize(&policies).map_err(io_err)? != policies {
            return Err(unsafe_path());
        }
        let vault = Self {
            root,
            identities: [root_id, policies_id],
            writes: Mutex::new(()),
        };
        vault.migrate_legacy()?;
        Ok(vault)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn read_settings(&self) -> VResult<Map<String, Value>> {
        self.verify_root()?;
        let path = self.root.join(SETTINGS);
        if !exists_checked(&path)? {
            return Ok(Map::new());
        }
        let (file, _) = checked_handle(&path, false)?;
        let data = read_bounded(file, MAX_SETTINGS)?;
        match serde_json::from_slice::<Value>(&data) {
            Ok(Value::Object(map)) => Ok(map),
            _ => Ok(Map::new()),
        }
    }

    /// The Claude executable remembered in this vault, if any.
    pub fn claude_executable(&self) -> Option<String> {
        self.read_settings()
            .ok()?
            .get("claudeExecutable")?
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }

    /// The `chats/` folder, verified to be a real directory inside the vault.
    /// Returns `None` when it does not exist yet and `create` is false.
    fn chats_folder(&self, create: bool) -> VResult<Option<PathBuf>> {
        self.named_folder(CHATS, create)
    }

    /// A verified top-level folder of the vault (`chats/`, `notes/`).
    fn named_folder(&self, name: &str, create: bool) -> VResult<Option<PathBuf>> {
        self.verify_root()?;
        let folder = self.root.join(name);
        match fs::symlink_metadata(&folder) {
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                match fs::create_dir(&folder) {
                    Ok(()) => {}
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(io_err(e)),
                }
            }
            Err(e) => return Err(io_err(e)),
        }
        checked_handle(&folder, true)?;
        if fs::canonicalize(&folder).map_err(io_err)? != folder {
            return Err(unsafe_path());
        }
        Ok(Some(folder))
    }

    fn read_chat(path: &Path) -> VResult<Option<Value>> {
        if !exists_checked(path)? {
            return Ok(None);
        }
        let (file, _) = checked_handle(path, false)?;
        let data = read_bounded(file, MAX_CHAT)?;
        Ok(serde_json::from_slice::<Value>(&data)
            .ok()
            .filter(Value::is_object))
    }

    /// Conversation summaries (id, title, updated), newest first.
    pub fn list_chats(&self) -> VResult<Vec<Value>> {
        let Some(folder) = self.chats_folder(false)? else {
            return Ok(Vec::new());
        };
        let mut items = Vec::new();
        for entry in fs::read_dir(&folder).map_err(io_err)? {
            let name = entry.map_err(io_err)?.file_name();
            let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".json")) else {
                continue;
            };
            if safe_id(id).is_err() {
                continue;
            }
            if let Ok(Some(chat)) = Self::read_chat(&folder.join(name.as_os_str())) {
                items.push(json!({
                    "id": id,
                    "title": chat["title"].as_str().unwrap_or("未命名對話"),
                    "updated": chat["updated"].as_u64().unwrap_or(0),
                }));
            }
        }
        items.sort_by_key(|c| std::cmp::Reverse(c["updated"].as_u64().unwrap_or(0)));
        Ok(items)
    }

    pub fn get_chat(&self, id: &str) -> VResult<Option<Value>> {
        let id = safe_id(id)?;
        let Some(folder) = self.chats_folder(false)? else {
            return Ok(None);
        };
        let mut chat = Self::read_chat(&folder.join(format!("{id}.json")))?;
        if let Some(Value::Object(map)) = chat.as_mut() {
            map.insert("id".into(), Value::String(id.into()));
        }
        Ok(chat)
    }

    /// Saves a conversation `{id?, title, messages}`; returns its summary.
    pub fn save_chat(&self, input: Value) -> VResult<Value> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let Value::Object(input) = input else {
            return Err("對話格式不正確。".into());
        };
        let id = match input.get("id").and_then(Value::as_str) {
            Some(id) => safe_id(id)?.to_owned(),
            None => Uuid::new_v4().to_string(),
        };
        let title: String = input
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .filter(|c| !c.is_control())
            .take(80)
            .collect();
        let title = if title.trim().is_empty() {
            "未命名對話".to_owned()
        } else {
            title.trim().to_owned()
        };
        let messages = match input.get("messages") {
            Some(Value::Array(m)) => m.clone(),
            _ => return Err("對話格式不正確。".into()),
        };
        let updated = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let record = json!({"format": CHAT_FORMAT, "title": title, "updated": updated, "messages": messages});
        let output = serde_json::to_vec_pretty(&record).map_err(|_| "無法寫入對話。")?;
        if output.len() > MAX_CHAT {
            return Err("對話太長，請開新對話。".into());
        }
        let folder = self.chats_folder(true)?.ok_or_else(unsafe_path)?;
        let path = folder.join(format!("{id}.json"));
        let mut tmp = NamedTempFile::new_in(&folder).map_err(io_err)?;
        tmp.as_file_mut().write_all(&output).map_err(io_err)?;
        tmp.as_file().sync_all().map_err(io_err)?;
        self.chats_folder(false)?;
        exists_checked(&path)?;
        tmp.persist(&path).map_err(|e| io_err(e.error))?;
        Ok(json!({"id": id, "title": title, "updated": updated}))
    }

    pub fn remove_chat(&self, id: &str) -> VResult<bool> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let id = safe_id(id)?;
        let Some(folder) = self.chats_folder(false)? else {
            return Ok(false);
        };
        let path = folder.join(format!("{id}.json"));
        if !exists_checked(&path)? {
            return Ok(false);
        }
        let title = Self::read_chat(&path)
            .ok()
            .flatten()
            .and_then(|c| c["title"].as_str().map(str::to_owned))
            .unwrap_or_default();
        self.to_trash("chat", &title, &[(path, None)])?;
        Ok(true)
    }

    /// Every note in `notes/`, unsorted.
    fn read_notes(&self) -> VResult<Vec<Note>> {
        let Some(folder) = self.named_folder(NOTES, false)? else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for entry in fs::read_dir(&folder).map_err(io_err)? {
            let entry = entry.map_err(io_err)?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some(stem) = name.strip_suffix(".md") else {
                continue;
            };
            if name.starts_with('.') || safe_component(entry.file_name().as_os_str()).is_err() {
                continue;
            }
            let path = folder.join(&name);
            let Ok((file, _)) = checked_handle(&path, false) else {
                continue;
            };
            let modified = file
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let Ok(bytes) = read_bounded(file, MAX_NOTE) else {
                continue;
            };
            let Ok(text) = String::from_utf8(bytes) else {
                continue;
            };
            let (meta, body) = parse_note(&text);
            let id = meta
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| safe_id(id).is_ok())
                .map(str::to_owned)
                .unwrap_or_else(|| note_file_id(&name));
            out.push(Note {
                path,
                id,
                title: stem.to_owned(),
                body: body.to_owned(),
                created: meta
                    .get("created")
                    .and_then(Value::as_u64)
                    .unwrap_or(modified),
                updated: modified,
                pinned: meta.get("pinned").and_then(Value::as_bool).unwrap_or(false),
                policies: note_policies(meta.get("policies")),
            });
        }
        Ok(out)
    }

    /// Note summaries: pinned first, then most recently changed.
    pub fn list_notes(&self) -> VResult<Vec<Value>> {
        let mut notes = self.read_notes()?;
        notes.sort_by_key(|n| (std::cmp::Reverse(n.pinned), std::cmp::Reverse(n.updated)));
        Ok(notes.iter().map(Note::summary).collect())
    }

    pub fn get_note(&self, id: &str) -> VResult<Option<Value>> {
        let id = safe_id(id)?;
        Ok(self
            .read_notes()?
            .into_iter()
            .find(|n| n.id == id)
            .map(|n| {
                let mut v = n.summary();
                v["body"] = json!(n.body);
                v
            }))
    }

    /// Saves `{id?, title, body, pinned, policies}`; the file is named after
    /// the title and renamed with it. Returns the note's summary.
    pub fn save_note(&self, input: Value) -> VResult<Value> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let Value::Object(input) = input else {
            return Err("筆記格式不正確。".into());
        };
        let body = input.get("body").and_then(Value::as_str).unwrap_or("");
        if body.contains('\0') {
            return Err("筆記內容不正確。".into());
        }
        let raw_title = input
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let stem = if raw_title.is_empty() {
            "未命名筆記".to_owned()
        } else {
            clean_photo_stem(raw_title)
        };
        let existing = match input.get("id").and_then(Value::as_str) {
            Some(id) if !id.is_empty() => {
                let id = safe_id(id)?;
                self.read_notes()?.into_iter().find(|n| n.id == id)
            }
            _ => None,
        };
        let id = existing
            .as_ref()
            .map(|n| n.id.clone())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let meta = json!({
            "id": id,
            "created": existing.as_ref().map(|n| n.created).unwrap_or_else(now_ms),
            "pinned": input.get("pinned").and_then(Value::as_bool).unwrap_or(false),
            "policies": note_policies(input.get("policies")),
        });
        let text = format!("{NOTE_MARK}{meta} -->\n{body}");
        if text.len() > MAX_NOTE {
            return Err("筆記太長（上限 512 KB），請分成兩本。".into());
        }
        let folder = self.named_folder(NOTES, true)?.ok_or_else(unsafe_path)?;
        let path = free_name(
            &folder,
            &stem,
            ".md",
            existing.as_ref().map(|n| n.path.as_path()),
        )?;
        let name = path
            .file_name()
            .and_then(|f| f.to_str())
            .ok_or_else(unsafe_path)?
            .to_owned();
        write_atomic(&folder, &name, text.as_bytes())?;
        if let Some(old) = existing
            .as_ref()
            .map(|n| &n.path)
            .filter(|old| **old != path)
        {
            if exists_checked(old)? {
                fs::remove_file(old).map_err(io_err)?;
            }
        }
        drop(_guard);
        let id = meta["id"].as_str().unwrap_or_default().to_owned();
        self.read_notes()?
            .into_iter()
            .find(|n| n.id == id)
            .map(|n| n.summary())
            .ok_or_else(|| "筆記寫入後讀不到。".into())
    }

    pub fn remove_note(&self, id: &str) -> VResult<bool> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let id = safe_id(id)?;
        let Some(note) = self.read_notes()?.into_iter().find(|n| n.id == id) else {
            return Ok(false);
        };
        self.to_trash("note", &note.title, &[(note.path, None)])?;
        Ok(true)
    }

    /// The `notes/` folder, created when missing (for "open folder").
    pub fn notes_folder(&self) -> VResult<PathBuf> {
        self.named_folder(NOTES, true)?.ok_or_else(unsafe_path)
    }

    /// Notes as AI sources, split into sections at "## " headings.
    pub fn note_sources(&self) -> VResult<Vec<Source>> {
        let mut out = Vec::new();
        for note in self.read_notes()? {
            out.extend(self.note_rows(&note));
        }
        Ok(out)
    }

    /// One note split into sections, as AI sources.
    fn note_rows(&self, note: &Note) -> Vec<Source> {
        let file = self.relative(&note.path);
        doc_sections(&note.body)
            .into_iter()
            .map(|(heading, body)| Source {
                id: format!("筆記 {} · {heading}", note.title)
                    .chars()
                    .take(45)
                    .collect(),
                kind: "note".into(),
                file: file.clone(),
                markdown: format!("（使用者的筆記「{}」）\n{body}", note.title),
                pdf: None,
            })
            .collect()
    }

    /// Sources about one policy only: it, its main policy and all riders of
    /// that main policy (they share a folder), their claims and AI text
    /// documents, and the notes that link any of them. Returns a label for
    /// the policy and the group's ids too; `None` for an unknown id.
    pub fn focus_sources(&self, id: &str) -> VResult<Option<FocusGroup>> {
        let entries = self.entries()?;
        let Some(hit) = entries.iter().find(|e| e.record["id"] == id) else {
            return Ok(None);
        };
        let ids: Vec<String> = entries
            .iter()
            .filter(|e| e.dir == hit.dir)
            .filter_map(|e| e.record["id"].as_str().map(str::to_owned))
            .collect();
        let folder = format!("{}/", self.relative(&hit.dir));
        let mut rows: Vec<Source> = self
            .list_sources()?
            .into_iter()
            .filter(|s| match s.kind.as_str() {
                "policies" => ids.contains(&s.id),
                _ => s.file.starts_with(&folder),
            })
            .collect();
        for note in self.read_notes()? {
            if note.policies.iter().any(|p| ids.contains(p)) {
                rows.extend(self.note_rows(&note));
            }
        }
        let f = |k: &str| hit.record[k].as_str().unwrap_or("").to_owned();
        let label = [f("member"), f("name")]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        Ok(Some((label, ids, rows)))
    }

    /// Remember the Claude executable in this vault's settings file.
    pub fn set_claude_executable(&self, executable: &str) -> VResult<()> {
        self.write_setting("claudeExecutable", Value::String(executable.into()))
    }

    /// A remembered executable path under `key` (Codex, Antigravity), if any.
    pub fn executable_setting(&self, key: &str) -> Option<String> {
        self.read_settings()
            .ok()?
            .get(key)?
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }

    /// Remembers an executable path under `key`.
    pub fn set_executable_setting(&self, key: &str, executable: &str) -> VResult<()> {
        self.write_setting(key, Value::String(executable.into()))
    }

    /// The person this folder belongs to (Settings → 使用者), if named.
    pub fn profile_name(&self) -> Option<String> {
        self.read_settings()
            .ok()?
            .get("profileName")?
            .as_str()
            .and_then(clean_profile_name)
    }

    /// Names this folder's person; an empty name clears it. Returns what was stored.
    pub fn set_profile_name(&self, name: &str) -> VResult<String> {
        let clean = if name.trim().is_empty() {
            String::new()
        } else {
            clean_profile_name(name).ok_or("名字請用 1 到 20 個字。")?
        };
        self.write_setting("profileName", Value::String(clean.clone()))?;
        Ok(clean)
    }

    /// The user's preferences for this vault, always complete and normalised.
    pub fn prefs(&self) -> VResult<Value> {
        let stored = self
            .read_settings()?
            .get("prefs")
            .cloned()
            .unwrap_or(Value::Null);
        clean_prefs(&stored).or_else(|_| clean_prefs(&Value::Null))
    }

    /// Validates and stores preferences; returns what was stored.
    pub fn save_prefs(&self, input: Value) -> VResult<Value> {
        let clean = clean_prefs(&input)?;
        self.write_setting("prefs", clean.clone())?;
        Ok(clean)
    }

    /// Replaces one key of the settings file, keeping the others.
    fn write_setting(&self, key: &str, value: Value) -> VResult<()> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let mut settings = self.read_settings()?;
        settings.insert(key.into(), value);
        let output =
            serde_json::to_vec_pretty(&Value::Object(settings)).map_err(|_| "無法寫入設定檔。")?;
        if output.len() > MAX_SETTINGS {
            return Err("檔案超過大小限制。".into());
        }
        self.verify_root()?;
        let path = self.root.join(SETTINGS);
        let mut tmp = NamedTempFile::new_in(&self.root).map_err(io_err)?;
        tmp.as_file_mut().write_all(&output).map_err(io_err)?;
        tmp.as_file().sync_all().map_err(io_err)?;
        self.verify_root()?;
        exists_checked(&path)?;
        tmp.persist(&path).map_err(|e| io_err(e.error))?;
        Ok(())
    }

    fn verify_root(&self) -> VResult<()> {
        no_link_ancestors(&self.root)?;
        if checked_handle(&self.root, true)?.1 != self.identities[0] {
            return Err(unsafe_path());
        }
        Ok(())
    }

    /// The verified `policies/` folder.
    fn policies_dir(&self) -> VResult<PathBuf> {
        self.verify_root()?;
        let folder = self.root.join(POLICIES);
        if checked_handle(&folder, true)?.1 != self.identities[1] {
            return Err(unsafe_path());
        }
        Ok(folder)
    }

    /// Every policy folder (`policies/<name>/policy.md`) with its record.
    fn policy_dirs(&self) -> VResult<Vec<(PathBuf, Value)>> {
        let base = self.policies_dir()?;
        let mut out = Vec::new();
        for entry in fs::read_dir(&base).map_err(io_err)? {
            let entry = entry.map_err(io_err)?;
            let meta = fs::symlink_metadata(entry.path()).map_err(io_err)?;
            if linked(&meta) || !meta.is_dir() {
                continue;
            }
            let dir = base.join(entry.file_name());
            if safe_component(dir.file_name().unwrap_or_default()).is_err() {
                continue;
            }
            let file = dir.join(POLICY_FILE);
            if !exists_checked(&file)? {
                continue;
            }
            checked_dir(&dir)?;
            let mut record = read_record(&file, "policies", None)?;
            record["parentId"] = json!(""); // policy.md is always a main policy
            out.push((dir, record));
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(out)
    }

    /// Riders stored in a main policy folder, sorted by file name.
    fn rider_files(&self, dir: &Path) -> VResult<Vec<(PathBuf, Value)>> {
        let riders = dir.join(RIDERS);
        match fs::symlink_metadata(&riders) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(io_err(e)),
            Ok(_) => checked_dir(&riders)?,
        }
        let mut files = Vec::new();
        for entry in fs::read_dir(&riders).map_err(io_err)? {
            let name = entry.map_err(io_err)?.file_name();
            let Some(text) = name.to_str() else { continue };
            if text.starts_with('.')
                || !text.to_ascii_lowercase().ends_with(".md")
                || safe_component(&name).is_err()
            {
                continue;
            }
            files.push(riders.join(&name));
        }
        files.sort();
        let mut out = Vec::new();
        for file in files {
            if exists_checked(&file)? {
                let record = read_record(&file, "policies", None)?;
                out.push((file, record));
            }
        }
        Ok(out)
    }

    /// Every policy: each main policy followed by its riders. A rider's
    /// parentId always follows the folder it is stored in.
    fn entries(&self) -> VResult<Vec<Entry>> {
        let mut out = Vec::new();
        for (dir, record) in self.policy_dirs()? {
            let main_id = record["id"].clone();
            let riders = self.rider_files(&dir)?;
            out.push(Entry {
                file: dir.join(POLICY_FILE),
                dir: dir.clone(),
                rider: false,
                record,
            });
            for (file, mut record) in riders {
                record["parentId"] = main_id.clone();
                out.push(Entry {
                    dir: dir.clone(),
                    file,
                    rider: true,
                    record,
                });
            }
        }
        Ok(out)
    }

    fn find_entry(&self, id: &str) -> VResult<Option<Entry>> {
        let id = safe_id(id)?;
        Ok(self
            .entries()?
            .into_iter()
            .find(|e| e.record["id"].as_str() == Some(id)))
    }

    /// The folder holding a policy's attachments and claims (a rider shares
    /// its main policy's folder) together with the policy record.
    fn find_policy(&self, id: &str) -> VResult<Option<(PathBuf, Value)>> {
        Ok(self.find_entry(id)?.map(|e| (e.dir, e.record)))
    }

    /// Writes a rider into `<main folder>/riders/`, renaming its file when the
    /// name changed and removing the previous file. Returns the new file.
    fn place_rider(
        &self,
        record: &Value,
        main_dir: &Path,
        current: Option<&Path>,
    ) -> VResult<PathBuf> {
        let riders = main_dir.join(RIDERS);
        make_dir(&riders)?;
        checked_dir(&riders)?;
        let stem = clean_photo_stem(record["name"].as_str().unwrap_or(""));
        let path = free_name(&riders, &stem, ".md", current)?;
        let output = markdown("policies", record)?;
        if output.len() > MAX_RECORD {
            return Err("檔案超過大小限制。".into());
        }
        let name = path
            .file_name()
            .and_then(|f| f.to_str())
            .ok_or_else(unsafe_path)?
            .to_owned();
        write_atomic(&riders, &name, output.as_bytes())?;
        if let Some(old) = current.filter(|old| *old != path) {
            if exists_checked(old)? {
                fs::remove_file(old).map_err(io_err)?;
            }
            if let Some(folder) = old.parent().filter(|f| *f != riders) {
                let _ = fs::remove_dir(folder); // only when empty
            }
        }
        Ok(path)
    }

    /// Moves the claims of policy `id` into `<to>/claims/`.
    fn move_claims(&self, id: &str, to: &Path) -> VResult<()> {
        for (file, record) in self.claim_files()? {
            if record["policyId"].as_str() != Some(id)
                || file.parent().and_then(Path::parent) == Some(to)
            {
                continue;
            }
            self.place_claim(&record, to)?;
            fs::remove_file(&file).map_err(io_err)?;
            if let Some(folder) = file.parent() {
                let _ = fs::remove_dir(folder);
            }
        }
        Ok(())
    }

    /// Moves the attachments (photos, PDFs, AI text versions) of one policy
    /// folder into another; a PDF and its text version keep the same stem.
    fn move_attachments(&self, from: &Path, to: &Path) -> VResult<()> {
        checked_dir(from)?;
        checked_dir(to)?;
        let mut stems: Vec<(String, Vec<String>)> = Vec::new();
        for entry in fs::read_dir(from).map_err(io_err)? {
            let entry = entry.map_err(io_err)?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let meta = fs::symlink_metadata(entry.path()).map_err(io_err)?;
            if !is_photo_name(&name) || linked(&meta) || !meta.is_file() {
                continue;
            }
            let Some((stem, ext)) = name.rsplit_once('.') else {
                continue;
            };
            match stems.iter_mut().find(|(s, _)| s == stem) {
                Some((_, exts)) => exts.push(ext.to_owned()),
                None => stems.push((stem.to_owned(), vec![ext.to_owned()])),
            }
        }
        for (stem, exts) in stems {
            let mut target = stem.clone();
            for n in 2..1000 {
                let taken = exts
                    .iter()
                    .any(|e| to.join(format!("{target}.{e}")).exists());
                if !taken {
                    break;
                }
                target = format!("{stem} ({n})");
            }
            for ext in exts {
                let source = from.join(format!("{stem}.{ext}"));
                checked_handle(&source, false)?;
                fs::rename(&source, to.join(format!("{target}.{ext}"))).map_err(io_err)?;
            }
        }
        Ok(())
    }

    /// Saves a policy record, keeping it where its parentId says: a main
    /// policy in its own folder, a rider in its main policy's `riders/`.
    fn save_policy(&self, record: &Value) -> VResult<()> {
        let id = record["id"].as_str().ok_or("保單無 ID。")?;
        let parent = record["parentId"].as_str().unwrap_or("");
        let entries = self.entries()?;
        let current = entries.iter().find(|e| e.record["id"].as_str() == Some(id));
        if parent.is_empty() {
            match current {
                Some(e) if e.rider => {
                    let dir = self.place_policy(record, None)?;
                    self.move_claims(id, &dir)?;
                    fs::remove_file(&e.file).map_err(io_err)?;
                    if let Some(folder) = e.file.parent() {
                        let _ = fs::remove_dir(folder);
                    }
                }
                Some(e) => {
                    self.place_policy(record, Some(&e.dir))?;
                }
                None => {
                    self.place_policy(record, None)?;
                }
            }
            return Ok(());
        }
        let main = entries
            .iter()
            .find(|e| e.record["id"].as_str() == Some(parent))
            .filter(|e| !e.rider)
            .ok_or("找不到所選的主約（附約不能再掛附約）。")?;
        match current {
            Some(e) if !e.rider => {
                if entries
                    .iter()
                    .any(|r| r.rider && r.record["parentId"].as_str() == Some(id))
                {
                    return Err("這張保單底下還有附約，不能改成附約。".into());
                }
                self.place_rider(record, &main.dir, None)?;
                self.move_claims(id, &main.dir)?;
                self.move_attachments(&e.dir, &main.dir)?;
                fs::remove_file(&e.file).map_err(io_err)?;
                let _ = fs::remove_dir(e.dir.join(CLAIMS));
                let _ = fs::remove_dir(&e.dir); // left in place if other files remain
            }
            Some(e) => {
                let same = e.dir == main.dir;
                self.place_rider(record, &main.dir, Some(&e.file))?;
                if !same {
                    self.move_claims(id, &main.dir)?;
                }
            }
            None => {
                self.place_rider(record, &main.dir, None)?;
            }
        }
        Ok(())
    }

    /// Every claim file (`policies/<name>/claims/<id>.md`) with its record.
    fn claim_files(&self) -> VResult<Vec<(PathBuf, Value)>> {
        let mut out = Vec::new();
        for (dir, _) in self.policy_dirs()? {
            let claims = dir.join(CLAIMS);
            match fs::symlink_metadata(&claims) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(io_err(e)),
                Ok(_) => checked_dir(&claims)?,
            }
            let mut files = Vec::new();
            for entry in fs::read_dir(&claims).map_err(io_err)? {
                let name = entry.map_err(io_err)?.file_name();
                if let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".md")) {
                    if safe_id(id).is_ok() {
                        files.push((claims.join(&name), id.to_owned()));
                    }
                }
            }
            files.sort();
            for (file, id) in files {
                let record = read_record(&file, "claims", Some(&id))?;
                out.push((file, record));
            }
        }
        Ok(out)
    }

    fn find_claim(&self, id: &str) -> VResult<Option<(PathBuf, Value)>> {
        let id = safe_id(id)?;
        Ok(self
            .claim_files()?
            .into_iter()
            .find(|(_, r)| r["id"].as_str() == Some(id)))
    }

    /// A free folder name under `policies/` for `wanted`, adding " (2)", " (3)"…
    /// `keep` is the record's current folder, which counts as free.
    fn free_policy_dir(&self, wanted: &str, keep: Option<&Path>) -> VResult<PathBuf> {
        free_name(&self.policies_dir()?, wanted, "", keep)
    }

    /// Places a policy record in its folder, creating or renaming the folder to
    /// match "member - name". Returns the folder.
    fn place_policy(&self, record: &Value, current: Option<&Path>) -> VResult<PathBuf> {
        let dir = self.free_policy_dir(&folder_name(record), current)?;
        match current {
            Some(old) if old != dir => {
                checked_dir(old)?;
                fs::rename(old, &dir).map_err(io_err)?;
            }
            Some(_) => {}
            None => make_dir(&dir)?,
        }
        checked_dir(&dir)?;
        let output = markdown("policies", record)?;
        if output.len() > MAX_RECORD {
            return Err("檔案超過大小限制。".into());
        }
        write_atomic(&dir, POLICY_FILE, output.as_bytes())?;
        Ok(dir)
    }

    fn place_claim(&self, record: &Value, policy_dir: &Path) -> VResult<PathBuf> {
        let id = record["id"].as_str().ok_or("理賠無 ID。")?;
        let claims = policy_dir.join(CLAIMS);
        make_dir(&claims)?;
        checked_dir(&claims)?;
        let output = markdown("claims", record)?;
        if output.len() > MAX_RECORD {
            return Err("檔案超過大小限制。".into());
        }
        let name = format!("{id}.md");
        write_atomic(&claims, &name, output.as_bytes())?;
        Ok(claims.join(name))
    }

    /// Moves the flat v0.2.0 layout (`policies/<id>.md`, `claims/<id>.md`) into
    /// per-policy folders. Files that cannot be read are left where they are.
    fn migrate_legacy(&self) -> VResult<()> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let base = self.policies_dir()?;
        let mut flat = Vec::new();
        for entry in fs::read_dir(&base).map_err(io_err)? {
            let entry = entry.map_err(io_err)?;
            let name = entry.file_name();
            if let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".md")) {
                if safe_id(id).is_ok() && exists_checked(&base.join(&name)).unwrap_or(false) {
                    flat.push((base.join(&name), id.to_owned()));
                }
            }
        }
        for (file, id) in flat {
            let Ok(record) = read_record(&file, "policies", Some(&id)) else {
                continue;
            };
            if self.find_policy(&id)?.is_some() {
                continue;
            }
            self.place_policy(&record, None)?;
            fs::remove_file(&file).map_err(io_err)?;
        }
        let legacy = self.root.join(CLAIMS);
        let Ok(meta) = fs::symlink_metadata(&legacy) else {
            return Ok(());
        };
        if linked(&meta) || !meta.is_dir() {
            return Ok(());
        }
        checked_dir(&legacy)?;
        let mut moved = Vec::new();
        for entry in fs::read_dir(&legacy).map_err(io_err)? {
            let name = entry.map_err(io_err)?.file_name();
            if let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".md")) {
                if safe_id(id).is_ok() {
                    moved.push((legacy.join(&name), id.to_owned()));
                }
            }
        }
        for (file, id) in moved {
            let Ok(record) = read_record(&file, "claims", Some(&id)) else {
                continue;
            };
            let Some((dir, _)) = self.find_policy(record["policyId"].as_str().unwrap_or(""))?
            else {
                continue;
            };
            self.place_claim(&record, &dir)?;
            fs::remove_file(&file).map_err(io_err)?;
        }
        let _ = fs::remove_dir(&legacy); // only succeeds when empty
        Ok(())
    }

    pub fn get(&self, kind: &str, id: &str) -> VResult<Option<Value>> {
        Ok(match kind_idx(kind)? {
            0 => self.find_policy(id)?.map(|(_, r)| r),
            _ => self.find_claim(id)?.map(|(_, r)| r),
        })
    }

    pub fn list(&self, kind: &str) -> VResult<Vec<Value>> {
        let rows = match kind_idx(kind)? {
            0 => return Ok(self.entries()?.into_iter().map(|e| e.record).collect()),
            _ => self.claim_files()?,
        };
        Ok(rows.into_iter().map(|(_, r)| r).collect())
    }

    pub fn save(&self, kind: &str, input: Value) -> VResult<Value> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        kind_idx(kind)?;
        let obj = input.as_object().ok_or("資料格式不正確。")?;
        let id = match obj.get("id") {
            None | Some(Value::Null) => Uuid::new_v4().to_string(),
            Some(Value::String(s)) if s.is_empty() => Uuid::new_v4().to_string(),
            Some(Value::String(s)) => safe_id(s)?.to_owned(),
            _ => return Err("ID 格式不正確。".into()),
        };
        let record = normalize(kind, &input, &id)?;
        if kind == "policies" {
            self.save_policy(&record)?;
        } else {
            let pid = record["policyId"].as_str().ok_or("理賠無保單 ID。")?;
            let (dir, _) = self.find_policy(pid)?.ok_or("找不到理賠對應的保單。")?;
            let old = self.find_claim(&id)?.map(|(file, _)| file);
            let new = self.place_claim(&record, &dir)?;
            if let Some(old) = old.filter(|old| *old != new) {
                if exists_checked(&old)? {
                    fs::remove_file(&old).map_err(io_err)?;
                }
            }
        }
        Ok(record)
    }

    pub fn remove(&self, kind: &str, id: &str) -> VResult<bool> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        if kind_idx(kind)? == 1 {
            let Some((file, record)) = self.find_claim(id)? else {
                return Ok(false);
            };
            let pid = record["policyId"].as_str().unwrap_or("");
            let dir = file
                .parent()
                .and_then(Path::parent)
                .ok_or_else(unsafe_path)?
                .to_path_buf();
            let title = record["title"].as_str().unwrap_or("");
            self.to_trash("claim", title, &[(file.clone(), Some((pid, &dir)))])?;
            if let Some(claims) = file.parent() {
                let _ = fs::remove_dir(claims); // only when empty
            }
            return Ok(true);
        }
        let entries = self.entries()?;
        let Some(entry) = entries
            .iter()
            .find(|e| e.record["id"].as_str() == Some(safe_id(id).unwrap_or("")))
        else {
            return Ok(false);
        };
        if self
            .claim_files()?
            .iter()
            .any(|(_, v)| v["policyId"].as_str() == Some(id))
        {
            return Err("這張保單仍有理賠紀錄，無法刪除。".into());
        }
        let label = [&entry.record["member"], &entry.record["name"]]
            .iter()
            .filter_map(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        if entry.rider {
            if exists_checked(&entry.file)? {
                let main = entry.record["parentId"].as_str().unwrap_or("");
                self.to_trash(
                    "rider",
                    &label,
                    &[(entry.file.clone(), Some((main, &entry.dir)))],
                )?;
            }
            let _ = fs::remove_dir(entry.dir.join(RIDERS));
            return Ok(true);
        }
        if entries
            .iter()
            .any(|e| e.rider && e.record["parentId"].as_str() == Some(id))
        {
            return Err("這張主約還有附約，請先刪除附約或改成獨立保單。".into());
        }
        let dir = entry.dir.clone();
        checked_dir(&dir)?;
        let file = dir.join(POLICY_FILE);
        if !exists_checked(&file)? {
            return Ok(false);
        }
        // The whole folder goes, attachments and text versions included, so it comes back intact.
        self.to_trash("policy", &label, &[(dir, None)])?;
        Ok(true)
    }

    fn relative(&self, path: &Path) -> String {
        path.strip_prefix(&self.root)
            .unwrap_or(path)
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/")
    }

    pub fn list_sources(&self) -> VResult<Vec<Source>> {
        let mut output = Vec::new();
        let entries = self.entries()?;
        for e in &entries {
            let mut text = markdown("policies", &e.record)?;
            if e.rider {
                let main = entries
                    .iter()
                    .find(|m| !m.rider && m.dir == e.dir)
                    .map(|m| m.record["name"].as_str().unwrap_or("").to_owned())
                    .unwrap_or_default();
                text = format!("（這是主約「{main}」的附約）\n{text}");
            } else {
                let riders: Vec<&str> = entries
                    .iter()
                    .filter(|r| r.rider && r.dir == e.dir)
                    .filter_map(|r| r.record["name"].as_str())
                    .collect();
                if !riders.is_empty() {
                    text = format!("（這是主約，附約：{}）\n{text}", riders.join("、"));
                }
            }
            if !e.rider {
                if let Some(line) =
                    self.value_line(&e.dir, e.record["startDate"].as_str().unwrap_or(""))
                {
                    text.push_str(&line);
                }
            }
            output.push(Source {
                id: e.record["id"].as_str().unwrap_or_default().into(),
                kind: "policies".into(),
                file: self.relative(&e.file),
                markdown: text,
                pdf: None,
            });
        }
        for (file, record) in self.claim_files()? {
            output.push(Source {
                id: record["id"].as_str().unwrap_or_default().into(),
                kind: "claims".into(),
                file: self.relative(&file),
                markdown: markdown("claims", &record)?,
                pdf: None,
            });
        }
        for (dir, record) in self.policy_dirs()? {
            let label = format!(
                "{} · {}",
                record["member"].as_str().unwrap_or(""),
                record["name"].as_str().unwrap_or("")
            );
            for (name, text) in self.read_docs(&dir)? {
                let stem = name.strip_suffix(".md").unwrap_or(&name).to_owned();
                let pdf = format!("{stem}.pdf");
                let pdf = exists_checked(&dir.join(&pdf))
                    .unwrap_or(false)
                    .then(|| self.relative(&dir.join(&pdf)));
                let file = self.relative(&dir.join(&name));
                for (heading, body) in doc_sections(&text) {
                    let id: String = format!("{stem} · {heading}").chars().take(45).collect();
                    output.push(Source {
                        id,
                        kind: "doc".into(),
                        file: file.clone(),
                        markdown: format!("（{label}的附件「{stem}」）\n{body}"),
                        pdf: pdf.clone(),
                    });
                }
            }
        }
        Ok(output)
    }

    /// The value table of each main policy that has one: `{policyId: {doc, columns, rows}}`.
    pub fn value_tables(&self) -> VResult<Value> {
        let mut out = Map::new();
        for (dir, record) in self.policy_dirs()? {
            if let Some((doc, table)) = self.find_value_table(&dir)? {
                let mut t = table;
                t["doc"] = json!(doc);
                out.insert(record["id"].as_str().unwrap_or_default().to_owned(), t);
            }
        }
        Ok(Value::Object(out))
    }

    fn find_value_table(&self, dir: &Path) -> VResult<Option<(String, Value)>> {
        Ok(self
            .read_docs(dir)?
            .into_iter()
            .find_map(|(name, text)| value_table(&text).map(|t| (name, t))))
    }

    /// "This year" in words for the AI, from a policy folder's value table.
    fn value_line(&self, dir: &Path, start: &str) -> Option<String> {
        let (doc, t) = self.find_value_table(dir).ok()??;
        let year = policy_year(start, &crate::today())?;
        let rows = t["rows"].as_array()?;
        let row = rows.iter().find(|r| r[0] == year).or_else(|| rows.last())?;
        let cols = t["columns"].as_array()?;
        let parts: Vec<String> = cols
            .iter()
            .zip(row.as_array()?.iter().skip(1))
            .filter_map(|(c, v)| {
                Some(format!(
                    "{} {}",
                    c.as_str()?,
                    v.as_f64().map(|n| format!("{n:.0}"))?
                ))
            })
            .collect();
        Some(format!(
            "
（依附件「{doc}」的保單價值表，今天是第 {year} 保單年度；該年度：{}。）
",
            parts.join("、")
        ))
    }

    /// AI text documents (`*.md` other than policy.md) in a policy folder.
    fn read_docs(&self, dir: &Path) -> VResult<Vec<(String, String)>> {
        let mut out = Vec::new();
        for entry in fs::read_dir(dir).map_err(io_err)? {
            let entry = entry.map_err(io_err)?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !is_photo_name(&name) || !name.to_ascii_lowercase().ends_with(".md") {
                continue;
            }
            let path = dir.join(&name);
            let Ok((file, _)) = checked_handle(&path, false) else {
                continue;
            };
            let Ok(bytes) = read_bounded(file, MAX_DOC) else {
                continue;
            };
            if let Ok(text) = String::from_utf8(bytes) {
                out.push((name, text));
            }
        }
        out.sort();
        Ok(out)
    }

    /// Writes the AI text version of a PDF attachment next to it
    /// (`<stem>.md`), replacing an earlier conversion. Returns its name.
    pub fn save_doc(
        &self,
        id: &str,
        pdf_name: &str,
        text: &str,
        date: &str,
        by: &str,
    ) -> VResult<String> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        self.photo_file(id, pdf_name)?;
        let stem = pdf_name
            .strip_suffix(".pdf")
            .or_else(|| pdf_name.strip_suffix(".PDF"))
            .ok_or("只能轉換 PDF。")?;
        let name = format!("{stem}.md");
        let (dir, _) = self.photo_path(id, &name)?;
        let source = pdf_name.replace(['"', '-'], "_");
        let by = doc_by(by);
        let made = if by.is_empty() {
            "AI".to_owned()
        } else {
            format!("AI（{by}）")
        };
        let body = format!(
            "<!-- family-policy-doc:v1 source=\"{source}\" converted=\"{date}\" by=\"{by}\" -->\n> 本文件由 {made} 從「{pdf_name}」轉錄，供查閱與 AI 問答使用；如有出入，以 PDF 原文為準。\n\n{}\n",
            text.trim()
        );
        if body.len() > MAX_DOC {
            return Err("轉出的文字太長。".into());
        }
        write_atomic(&dir, &name, body.as_bytes())?;
        Ok(name)
    }

    /// Stores a Markdown / text file the user made themselves: as the text
    /// version of `pdf_name` (`<stem>.md`, replacing an earlier one), or on
    /// its own. The text must be UTF-8; our header is added (an exported
    /// header is not doubled) and the rest is kept as is. Returns its name.
    pub fn save_user_doc(
        &self,
        id: &str,
        pdf_name: Option<&str>,
        file_name: &str,
        bytes: &[u8],
        date: &str,
    ) -> VResult<String> {
        if bytes.len() > MAX_DOC {
            return Err("文字檔超過 2 MB。".into());
        }
        let text = std::str::from_utf8(bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes))
            .map_err(|_| {
                "這個檔案不是 UTF-8 編碼。請用記事本開啟後「另存新檔」，編碼選 UTF-8，再上傳。"
            })?;
        if text.contains('\0') {
            return Err("這不是純文字檔。".into());
        }
        let mut body = text.trim_start();
        if body.starts_with("<!-- family-policy-doc:v1") {
            body = body.split_once('\n').map_or("", |(_, r)| r).trim_start();
            if body.starts_with("> 本文件由") {
                body = body.split_once('\n').map_or("", |(_, r)| r);
            }
        }
        let body = body.trim();
        if body.is_empty() {
            return Err("檔案是空的。".into());
        }
        let original = doc_by(
            Path::new(file_name)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("文字檔"),
        );
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let (name, note) = match pdf_name {
            Some(pdf) => {
                self.photo_file(id, pdf)?;
                let stem = pdf
                    .strip_suffix(".pdf")
                    .or_else(|| pdf.strip_suffix(".PDF"))
                    .ok_or("只能對應到 PDF。")?;
                (
                    format!("{stem}.md"),
                    format!("，對應「{pdf}」；供查閱與 AI 問答使用，如有出入，以 PDF 原文為準。"),
                )
            }
            None => {
                let stem = Path::new(&original)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("文字檔");
                let mut base = clean_photo_stem(stem);
                if base.eq_ignore_ascii_case("policy") {
                    base.push_str(" 文件");
                }
                let mut target = format!("{base}.md");
                let mut n = 2;
                loop {
                    let (_, path) = self.photo_path(id, &target)?;
                    match fs::symlink_metadata(&path) {
                        Err(e) if e.kind() == io::ErrorKind::NotFound => break,
                        Err(e) => return Err(io_err(e)),
                        Ok(_) => {}
                    }
                    target = format!("{base} ({n}).md");
                    n += 1;
                    if n > 999 {
                        return Err("同名檔案太多。".into());
                    }
                }
                (target, "，供查閱與 AI 問答使用。".to_owned())
            }
        };
        let (dir, _) = self.photo_path(id, &name)?;
        let source = pdf_name.unwrap_or("").replace(['"', '-'], "_");
        let out = format!(
            "<!-- family-policy-doc:v1 source=\"{source}\" converted=\"{date}\" by=\"{original}\" origin=\"upload\" -->\n> 本文件由使用者自行上傳（原檔「{original}」）{note}\n\n{body}\n"
        );
        if out.len() > MAX_DOC {
            return Err("文字檔超過 2 MB。".into());
        }
        write_atomic(&dir, &name, out.as_bytes())?;
        Ok(name)
    }

    /// Bytes of an attachment given its vault-relative path
    /// (`policies/<folder>/<name>`), as listed in a Source.
    pub fn read_attachment_rel(&self, rel: &str) -> VResult<(String, Vec<u8>)> {
        let (folder, name) = rel.rsplit_once('/').ok_or_else(unsafe_path)?;
        let (_, record) = self
            .policy_dirs()?
            .into_iter()
            .find(|(dir, _)| self.relative(dir) == folder)
            .ok_or_else(unsafe_path)?;
        let id = record["id"].as_str().ok_or_else(unsafe_path)?;
        Ok((name.to_owned(), self.read_photo(id, name)?))
    }

    /// The folder of a policy, relative to the vault root (for display).
    pub fn policy_folder(&self, id: &str) -> VResult<Option<PathBuf>> {
        Ok(self.find_policy(id)?.map(|(dir, _)| dir))
    }

    /// The path of photo `name` inside a policy's folder. `name` must be a
    /// plain JPG/PNG file name (no directories).
    fn photo_path(&self, id: &str, name: &str) -> VResult<(PathBuf, PathBuf)> {
        let (dir, _) = self.find_policy(id)?.ok_or("找不到保單。")?;
        let plain = Path::new(name);
        if name.is_empty()
            || name.chars().count() > 120
            || plain.components().count() != 1
            || !matches!(plain.components().next(), Some(Component::Normal(_)))
            || !is_photo_name(name)
        {
            return Err("檔名不正確。".into());
        }
        safe_component(plain.as_os_str())?;
        checked_dir(&dir)?;
        Ok((dir.clone(), dir.join(name)))
    }

    /// Photos (JPG/PNG) directly inside a policy's folder, sorted by name.
    pub fn list_photos(&self, id: &str) -> VResult<Vec<Value>> {
        let (dir, _) = self.find_policy(id)?.ok_or("找不到保單。")?;
        checked_dir(&dir)?;
        let mut out = Vec::new();
        for entry in fs::read_dir(&dir).map_err(io_err)? {
            let entry = entry.map_err(io_err)?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !is_photo_name(&name) {
                continue;
            }
            let meta = fs::symlink_metadata(entry.path()).map_err(io_err)?;
            if linked(&meta) || !meta.is_file() {
                continue;
            }
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let lower = name.to_ascii_lowercase();
            let kind = if lower.ends_with(".md") {
                "doc"
            } else if lower.ends_with(".pdf") {
                "pdf"
            } else {
                "image"
            };
            let mut row =
                json!({"name": name, "kind": kind, "size": meta.len(), "modified": modified});
            if kind == "doc" {
                if let Some((by, uploaded)) = read_doc_meta(&entry.path()) {
                    row["by"] = json!(by);
                    row["uploaded"] = json!(uploaded);
                }
            }
            out.push(row);
        }
        out.sort_by(|a, b| {
            a["name"]
                .as_str()
                .unwrap_or("")
                .cmp(b["name"].as_str().unwrap_or(""))
        });
        Ok(out)
    }

    /// Verified path of an existing attachment (for opening it externally).
    pub fn photo_file(&self, id: &str, name: &str) -> VResult<PathBuf> {
        let (_, path) = self.photo_path(id, name)?;
        checked_handle(&path, false)?;
        Ok(path)
    }

    /// Bytes of one photo in a policy's folder.
    pub fn read_photo(&self, id: &str, name: &str) -> VResult<Vec<u8>> {
        self.read_photo_max(id, name, MAX_PHOTO)
    }

    /// Like `read_photo`, with a caller-chosen size limit.
    pub fn read_photo_max(&self, id: &str, name: &str, limit: usize) -> VResult<Vec<u8>> {
        let (_, path) = self.photo_path(id, name)?;
        let (file, expected) = checked_handle(&path, false)?;
        let bytes = read_bounded(file, limit)?;
        if checked_handle(&path, false)?.1 != expected {
            return Err(unsafe_path());
        }
        Ok(bytes)
    }

    /// Stores a new photo in a policy's folder; returns the name used (a
    /// numbered variant when the name is taken).
    pub fn add_photo(&self, id: &str, name: &str, bytes: &[u8]) -> VResult<String> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        if bytes.len() > MAX_PHOTO {
            return Err("檔案超過 50 MB。".into());
        }
        let ext = match photo_kind(bytes) {
            Some(ext) => ext,
            None => return Err("只接受 JPG、PNG、WebP 圖片或 PDF。".into()),
        };
        let base = clean_photo_stem(name);
        let mut target = format!("{base}.{ext}");
        let mut n = 2;
        loop {
            let (_, path) = self.photo_path(id, &target)?;
            match fs::symlink_metadata(&path) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => break,
                Err(e) => return Err(io_err(e)),
                Ok(_) => {}
            }
            target = format!("{base} ({n}).{ext}");
            n += 1;
            if n > 999 {
                return Err("同名圖片太多。".into());
            }
        }
        let (dir, _) = self.photo_path(id, &target)?;
        write_atomic(&dir, &target, bytes)?;
        Ok(target)
    }

    /// Renames a photo; the extension is kept. Returns the new name.
    pub fn rename_photo(&self, id: &str, name: &str, new_stem: &str) -> VResult<String> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let (_, from) = self.photo_path(id, name)?;
        checked_handle(&from, false)?;
        let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("jpg");
        let target = format!("{}.{ext}", clean_photo_stem(new_stem));
        if target == name {
            return Ok(target);
        }
        let (_, to) = self.photo_path(id, &target)?;
        let same_file_case_change = target.to_lowercase() == name.to_lowercase();
        if !same_file_case_change && fs::symlink_metadata(&to).is_ok() {
            return Err("已有同名圖片。".into());
        }
        fs::rename(&from, &to).map_err(io_err)?;
        Ok(target)
    }

    // ---------- 最近刪除 ----------

    /// Moves files or folders into a new 最近刪除 entry. `owner` ties a path to
    /// the policy folder it sits in (policy id, folder), so it can go back even
    /// after that folder was renamed.
    #[allow(clippy::type_complexity)]
    fn to_trash(
        &self,
        kind: &str,
        label: &str,
        paths: &[(PathBuf, Option<(&str, &Path)>)],
    ) -> VResult<()> {
        let trash = self.named_folder(TRASH, true)?.ok_or_else(unsafe_path)?;
        let now = now_ms();
        let id = format!("{now}-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let entry = trash.join(&id);
        make_dir(&entry)?;
        let mut items = Vec::new();
        for (i, (path, owner)) in paths.iter().enumerate() {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(unsafe_path)?;
            let mut item = json!({"from": self.relative(path), "stored": format!("{i}-{name}")});
            if let Some((pid, dir)) = owner {
                let sub = path.strip_prefix(dir).map_err(|_| unsafe_path())?;
                item["policyId"] = json!(pid);
                item["sub"] = json!(sub
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/"));
            }
            items.push(item);
        }
        let manifest = json!({"kind": kind, "label": label, "deletedAt": now, "items": items});
        let bytes = serde_json::to_vec_pretty(&manifest).map_err(|_| "無法寫入刪除紀錄。")?;
        write_atomic(&entry, TRASH_ITEM, &bytes)?;
        for ((path, _), item) in paths.iter().zip(&items) {
            let stored = item["stored"].as_str().unwrap_or_default();
            fs::rename(path, entry.join(stored)).map_err(io_err)?;
        }
        Ok(())
    }

    fn trash_entry(&self, id: &str) -> VResult<(PathBuf, Value)> {
        let missing = || "找不到這筆刪除紀錄。".to_string();
        if !valid_trash_id(id) {
            return Err(missing());
        }
        let trash = self.named_folder(TRASH, false)?.ok_or_else(missing)?;
        let entry = trash.join(id);
        let meta = fs::symlink_metadata(&entry).map_err(|_| missing())?;
        if linked(&meta) || !meta.is_dir() {
            return Err(missing());
        }
        let (file, _) = checked_handle(&entry.join(TRASH_ITEM), false).map_err(|_| missing())?;
        let manifest = serde_json::from_slice(&read_bounded(file, 256 * 1024)?)
            .map_err(|_| "刪除紀錄已損毀。".to_string())?;
        Ok((entry, manifest))
    }

    /// Everything in 最近刪除, newest first.
    pub fn list_trash(&self) -> VResult<Vec<Value>> {
        let Some(trash) = self.named_folder(TRASH, false)? else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for entry in fs::read_dir(&trash).map_err(io_err)? {
            let Some(id) = entry
                .map_err(io_err)?
                .file_name()
                .to_str()
                .map(str::to_owned)
            else {
                continue;
            };
            let Ok((_, m)) = self.trash_entry(&id) else {
                continue;
            };
            let at = m["deletedAt"].as_u64().unwrap_or(0);
            out.push(
                json!({"id": id, "kind": m["kind"], "label": m["label"], "deletedAt": at,
                            "expiresAt": at + TRASH_DAYS * DAY_MS}),
            );
        }
        out.sort_by_key(|v| std::cmp::Reverse(v["deletedAt"].as_u64()));
        Ok(out)
    }

    /// Puts an entry back where it came from (with " (2)" on a name clash).
    /// Returns its label. Nothing moves when any part has nowhere to go.
    pub fn restore_trash(&self, id: &str) -> VResult<String> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let (entry, m) = self.trash_entry(id)?;
        let mut moves = Vec::new();
        for item in m["items"].as_array().into_iter().flatten() {
            let stored = item["stored"].as_str().unwrap_or("");
            if stored.is_empty() || stored.contains(['/', '\\']) {
                return Err(unsafe_path());
            }
            let src = entry.join(stored);
            let Ok(meta) = fs::symlink_metadata(&src) else {
                continue; // already gone
            };
            if linked(&meta) {
                return Err(unsafe_path());
            }
            let (base, rel) = match item["policyId"].as_str() {
                Some(pid) => {
                    let (dir, _) = self
                        .find_policy(pid)?
                        .ok_or("它原本所屬的保單已不在，請先還原那張保單。")?;
                    (dir, item["sub"].as_str().unwrap_or(""))
                }
                None => {
                    let from = item["from"].as_str().unwrap_or("");
                    let top = from.split('/').next().unwrap_or("");
                    if ![POLICIES, NOTES, CHATS].contains(&top) {
                        return Err(unsafe_path());
                    }
                    (self.root.clone(), from)
                }
            };
            let parts: Vec<&str> = rel.split('/').collect();
            for p in &parts {
                if p.is_empty() || *p == "." || *p == ".." {
                    return Err(unsafe_path());
                }
                safe_component(std::ffi::OsStr::new(p))?;
            }
            let (name, dirs) = parts.split_last().ok_or_else(unsafe_path)?;
            let parent = dirs.iter().fold(base.clone(), |acc, p| acc.join(p));
            moves.push((src, base, parent, name.to_string(), meta.is_dir()));
        }
        if moves.is_empty() {
            return Err("這筆刪除紀錄裡沒有可還原的檔案。".into());
        }
        for (src, base, parent, name, is_dir) in moves {
            checked_dir(&base)?;
            fs::create_dir_all(&parent).map_err(io_err)?;
            no_link_ancestors(&parent)?;
            let (stem, ext) = match name.rsplit_once('.') {
                Some((s, e)) if !is_dir && !s.is_empty() => (s.to_owned(), format!(".{e}")),
                _ => (name.clone(), String::new()),
            };
            let target = free_name(&parent, &stem, &ext, None)?;
            fs::rename(&src, &target).map_err(io_err)?;
        }
        let _ = fs::remove_file(entry.join(TRASH_ITEM));
        let _ = fs::remove_dir(&entry); // only when empty
        Ok(m["label"].as_str().unwrap_or("").to_owned())
    }

    /// Deletes one entry for good, or (`None`) empties 最近刪除. Returns how many.
    pub fn delete_trash(&self, id: Option<&str>) -> VResult<usize> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let ids: Vec<String> = match id {
            Some(id) => vec![id.to_owned()],
            None => self
                .list_trash()?
                .iter()
                .filter_map(|v| v["id"].as_str().map(str::to_owned))
                .collect(),
        };
        let mut n = 0;
        for id in ids {
            let (entry, _) = self.trash_entry(&id)?;
            fs::remove_dir_all(&entry).map_err(io_err)?;
            n += 1;
        }
        Ok(n)
    }

    /// Removes entries older than `TRASH_DAYS`. Returns how many.
    pub fn expire_trash(&self) -> VResult<usize> {
        let cutoff = now_ms().saturating_sub(TRASH_DAYS * DAY_MS);
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let mut n = 0;
        for v in self.list_trash()? {
            if v["deletedAt"].as_u64().unwrap_or(0) < cutoff {
                if let Ok((entry, _)) = self.trash_entry(v["id"].as_str().unwrap_or("")) {
                    if fs::remove_dir_all(&entry).is_ok() {
                        n += 1;
                    }
                }
            }
        }
        Ok(n)
    }

    pub fn delete_photo(&self, id: &str, name: &str) -> VResult<bool> {
        let _guard = self.writes.lock().map_err(|_| "資料庫忙碌，請重新開啟。")?;
        let (dir, path) = self.photo_path(id, name)?;
        if !exists_checked(&path)? {
            return Ok(false);
        }
        // A PDF's text version (same name, .md) goes with it, so one restore brings both back.
        let mut paths = vec![(path, Some((id, dir.as_path())))];
        let doc = name
            .rsplit_once('.')
            .filter(|(_, ext)| ext.eq_ignore_ascii_case("pdf"))
            .map(|(stem, _)| dir.join(format!("{stem}.md")));
        if let Some(doc) = doc {
            if exists_checked(&doc)? {
                paths.push((doc, Some((id, dir.as_path()))));
            }
        }
        let with_doc = if paths.len() > 1 {
            "（含文字版）"
        } else {
            ""
        };
        let label = match self.find_policy(id)? {
            Some((_, p)) => format!("{name}{with_doc} · {}", p["name"].as_str().unwrap_or("")),
            None => format!("{name}{with_doc}"),
        };
        self.to_trash("file", &label, &paths)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::{tempdir, TempDir};

    fn vault() -> (TempDir, Vault) {
        let scratch = tempdir().unwrap();
        let path = fs::canonicalize(scratch.path()).unwrap();
        let vault = Vault::open(&path).unwrap();
        (scratch, vault)
    }

    fn policy() -> Value {
        json!({"member":"家人 A","insurer":"範例保險","name":"住院（假資料）","type":"醫療險","premium":1000,"frequency":"年繳","status":"生效中","nextPayment":"2028-02-29",
            "term":"終身","startDate":"2014-04-30","payYears":6,"sumAssured":500000})
    }

    #[test]
    fn deleted_items_go_to_trash_and_come_back() {
        let (_tmp, v) = vault();
        let main = v.save("policies", policy()).unwrap();
        let mid = main["id"].as_str().unwrap().to_owned();
        let mut r = policy();
        r["name"] = json!("防癌（假資料）");
        r["parentId"] = json!(mid);
        let rider = v.save("policies", r).unwrap();
        let rid = rider["id"].as_str().unwrap().to_owned();
        let (dir, _) = v.find_policy(&mid).unwrap().unwrap();
        fs::write(dir.join("條款.pdf"), b"%PDF-1.4 fake").unwrap();
        fs::write(dir.join("條款.md"), "# 文字版").unwrap();
        let claim = v
            .save(
                "claims",
                json!({"policyId":mid,"title":"住院理賠","status":"準備中"}),
            )
            .unwrap();
        let cid = claim["id"].as_str().unwrap().to_owned();
        let note = v.save_note(json!({"title":"健檢","body":"內容"})).unwrap();
        let chat = v.save_chat(json!({"title":"問題","messages":[]})).unwrap();

        // A PDF takes its text version along, in one entry.
        assert!(v.delete_photo(&mid, "條款.pdf").unwrap());
        assert!(!dir.join("條款.pdf").exists() && !dir.join("條款.md").exists());
        let t = v.list_trash().unwrap();
        assert_eq!(t.len(), 1);
        assert!(t[0]["label"]
            .as_str()
            .unwrap()
            .starts_with("條款.pdf（含文字版）"));
        v.restore_trash(t[0]["id"].as_str().unwrap()).unwrap();
        assert!(dir.join("條款.pdf").is_file() && dir.join("條款.md").is_file());

        // Attachment and claim, then a rename of the policy folder: both still go back.
        assert!(v.delete_photo(&mid, "條款.md").unwrap());
        assert!(v.remove("claims", &cid).unwrap());
        assert!(!dir.join("條款.md").exists());
        let mut renamed = main.clone();
        renamed["name"] = json!("改名後（假資料）");
        v.save("policies", renamed).unwrap();
        let (dir, _) = v.find_policy(&mid).unwrap().unwrap();
        let trash = v.list_trash().unwrap();
        assert_eq!(trash.len(), 2);
        assert_eq!(trash[0]["kind"], "claim");
        assert_eq!(trash[0]["label"], "住院理賠");
        for t in &trash {
            v.restore_trash(t["id"].as_str().unwrap()).unwrap();
        }
        assert!(dir.join("條款.md").is_file());
        assert!(v.get("claims", &cid).unwrap().is_some());
        assert!(v.list_trash().unwrap().is_empty());
        v.remove("claims", &cid).unwrap();

        // Rider, then main (whole folder, attachments included).
        assert!(v.remove("policies", &rid).unwrap());
        assert!(v.remove("policies", &mid).unwrap());
        assert!(!dir.exists());
        assert!(v.get("policies", &mid).unwrap().is_none());
        let trash = v.list_trash().unwrap();
        let id_of = |kind: &str| {
            trash.iter().find(|t| t["kind"] == kind).unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        // The rider needs its main policy back first.
        assert!(v.restore_trash(&id_of("rider")).is_err());
        v.restore_trash(&id_of("policy")).unwrap();
        v.restore_trash(&id_of("rider")).unwrap();
        let (dir, _) = v.find_policy(&mid).unwrap().unwrap();
        assert!(dir.join("條款.pdf").is_file());
        assert_eq!(
            v.get("policies", &rid).unwrap().unwrap()["parentId"],
            mid.as_str()
        );

        // Notes and chats; a clash on restore gets a new name instead of overwriting.
        let nid = note["id"].as_str().unwrap();
        assert!(v.remove_note(nid).unwrap());
        assert!(v.remove_chat(chat["id"].as_str().unwrap()).unwrap());
        assert!(v.list_notes().unwrap().is_empty());
        v.save_note(json!({"title":"健檢","body":"新的"})).unwrap();
        for t in v.list_trash().unwrap() {
            v.restore_trash(t["id"].as_str().unwrap()).unwrap();
        }
        assert_eq!(v.list_notes().unwrap().len(), 2);
        assert_eq!(v.list_chats().unwrap().len(), 1);

        // Delete for good, empty, and expiry.
        v.remove_note(nid).unwrap();
        let t = v.list_trash().unwrap();
        assert_eq!(
            v.delete_trash(Some(t[0]["id"].as_str().unwrap())).unwrap(),
            1
        );
        assert!(v.delete_trash(Some("../policies")).is_err());
        v.remove_chat(chat["id"].as_str().unwrap()).unwrap();
        let t = v.list_trash().unwrap();
        let entry = v
            .root()
            .join(TRASH)
            .join(t[0]["id"].as_str().unwrap())
            .join(TRASH_ITEM);
        let mut m: Value = serde_json::from_slice(&fs::read(&entry).unwrap()).unwrap();
        m["deletedAt"] = json!(now_ms() - (TRASH_DAYS + 1) * DAY_MS);
        fs::write(&entry, serde_json::to_vec(&m).unwrap()).unwrap();
        assert_eq!(v.expire_trash().unwrap(), 1);
        v.remove("policies", &rid).unwrap();
        assert_eq!(v.delete_trash(None).unwrap(), 1);
        assert!(v.list_trash().unwrap().is_empty());
    }

    #[test]
    fn profile_name_is_stored_in_folder_and_peekable() {
        let (tmp, v) = vault();
        assert_eq!(v.profile_name(), None);
        assert_eq!(peek_profile_name(tmp.path()), None);
        assert_eq!(v.set_profile_name("  小明\u{7}  ").unwrap(), "小明");
        assert_eq!(v.profile_name().as_deref(), Some("小明"));
        assert_eq!(peek_profile_name(tmp.path()).as_deref(), Some("小明"));
        assert!(v.set_profile_name(&"長".repeat(21)).is_err());
        assert_eq!(v.set_profile_name(" ").unwrap(), "");
        assert_eq!(v.profile_name(), None);
        // Other settings survive.
        v.set_claude_executable("C:/x/claude.exe").unwrap();
        v.set_profile_name("阿美").unwrap();
        assert_eq!(v.claude_executable().as_deref(), Some("C:/x/claude.exe"));
    }

    #[test]
    fn migrates_legacy_claims_and_attaches_photos() {
        let (tmp, v) = vault();
        let p = v.save("policies", policy()).unwrap();
        let pid = p["id"].as_str().unwrap();
        // Simulate a v0.2.0 flat claim.
        let claim = normalize(
            "claims",
            &json!({"policyId":pid,"title":"舊理賠","status":"準備中"}),
            "old-c1",
        )
        .unwrap();
        fs::create_dir(v.root().join("claims")).unwrap();
        fs::write(
            v.root().join("claims/old-c1.md"),
            markdown("claims", &claim).unwrap(),
        )
        .unwrap();
        let v = Vault::open(&fs::canonicalize(tmp.path()).unwrap()).unwrap();
        assert!(!v.root().join("claims").exists());
        assert_eq!(v.get("claims", "old-c1").unwrap().unwrap(), claim);
        assert_eq!(
            v.add_photo(pid, "掃描.jpg", &[0xff, 0xd8, 0xff, 1])
                .unwrap(),
            "掃描.jpg"
        );
        let dir = v.root().join("policies/家人 A - 住院（假資料）");
        assert!(dir.join("掃描.jpg").exists());
        // Deleting a policy moves its whole folder, photos included, to 最近刪除.
        v.remove("claims", "old-c1").unwrap();
        assert!(v.remove("policies", pid).unwrap());
        assert!(!dir.exists());
        assert!(v.list("policies").unwrap().is_empty());
        let t = v.list_trash().unwrap();
        let kinds: Vec<_> = t.iter().map(|x| x["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds.len(), 2);
        assert!(kinds.contains(&"policy") && kinds.contains(&"claim"));
        let policy_entry = t.iter().find(|x| x["kind"] == "policy").unwrap();
        v.restore_trash(policy_entry["id"].as_str().unwrap())
            .unwrap();
        assert!(dir.join("掃描.jpg").exists() && dir.join("policy.md").exists());
    }

    #[test]
    fn riders_live_in_main_folder_and_follow_changes() {
        let (tmp, v) = vault();
        let root = fs::canonicalize(tmp.path()).unwrap().join(POLICIES);
        let main = v.save("policies", policy()).unwrap();
        let mid = main["id"].as_str().unwrap().to_owned();
        assert_eq!(main["parentId"], "");
        let mut r = policy();
        r["name"] = json!("防癌終身");
        r["parentId"] = json!(mid);
        r["policyNumber"] = json!("750AM1");
        let rider = v.save("policies", r.clone()).unwrap();
        let rid = rider["id"].as_str().unwrap().to_owned();
        let folder = root.join("家人 A - 住院（假資料）");
        assert!(folder.join("riders/防癌終身.md").is_file());
        // attachments are shared with the main policy
        v.add_photo(&mid, "正面.jpg", &[0xff, 0xd8, 0xff, 1])
            .unwrap();
        assert_eq!(v.list_photos(&rid).unwrap().len(), 1);
        // renaming the main policy carries its riders along
        let mut m = main.clone();
        m["name"] = json!("終身壽險");
        v.save("policies", m).unwrap();
        let folder = root.join("家人 A - 終身壽險");
        assert!(folder.join("riders/防癌終身.md").is_file());
        assert_eq!(
            v.get("policies", &rid).unwrap().unwrap()["parentId"],
            json!(mid)
        );
        // a rider can't get riders, and a main with riders can't be removed
        let mut nested = policy();
        nested["parentId"] = json!(rid);
        assert!(v.save("policies", nested).is_err());
        assert!(v.remove("policies", &mid).is_err());
        // rename the rider file; claims follow the rider when it becomes a main policy
        let claim = v
            .save(
                "claims",
                json!({"policyId":rid,"title":"住院","status":"準備中"}),
            )
            .unwrap();
        r["id"] = json!(rid);
        r["name"] = json!("防癌終身－個人型");
        v.save("policies", r.clone()).unwrap();
        assert!(folder.join("riders/防癌終身－個人型.md").is_file());
        assert!(!folder.join("riders/防癌終身.md").exists());
        r["parentId"] = json!("");
        v.save("policies", r.clone()).unwrap();
        let own = root.join("家人 A - 防癌終身－個人型");
        assert!(own.join(POLICY_FILE).is_file());
        assert!(own
            .join(format!("claims/{}.md", claim["id"].as_str().unwrap()))
            .is_file());
        assert!(!folder.join(RIDERS).exists());
        // and back: a main policy with photos becomes a rider, its files move over
        v.add_photo(&rid, "附約.jpg", &[0xff, 0xd8, 0xff, 2])
            .unwrap();
        r["parentId"] = json!(mid);
        v.save("policies", r).unwrap();
        assert!(!own.exists());
        assert!(folder.join("附約.jpg").is_file());
        assert_eq!(v.list("claims").unwrap().len(), 1);
        assert_eq!(v.list("policies").unwrap().len(), 2);
        v.remove("claims", claim["id"].as_str().unwrap()).unwrap();
        assert!(v.remove("policies", &rid).unwrap());
        assert!(v.remove("policies", &mid).unwrap());
    }

    #[test]
    fn prefs_are_validated_and_keep_other_settings() {
        let (_dir, vault) = vault();
        assert_eq!(vault.prefs().unwrap()["remindDays"], 30);
        vault.set_claude_executable("C:/x/claude.exe").unwrap();
        let saved = vault
            .save_prefs(json!({"agent":" 王小明 ","remindDays":14,"warnDays":30,"evil":1,"ai":{"withNotes":true,"historyTurns":6}}))
            .unwrap();
        assert_eq!(saved["agent"], "王小明");
        assert_eq!(saved["warnDays"], 14);
        assert!(saved.get("evil").is_none());
        assert_eq!(vault.prefs().unwrap()["ai"]["historyTurns"], 6);
        assert_eq!(
            vault.claude_executable().as_deref(),
            Some("C:/x/claude.exe")
        );
        assert!(vault.save_prefs(json!({"remindDays":3})).is_err());
        assert!(vault.save_prefs(json!({"frequency":"每天"})).is_err());
        let m = vault
            .save_prefs(json!({"ai":{"models":{"codex":"gpt-5.6-sol"}}}))
            .unwrap();
        assert_eq!(
            m["ai"]["models"],
            json!({"claude":"","codex":"gpt-5.6-sol","agy":""})
        );
        assert!(vault
            .save_prefs(json!({"ai":{"models":{"claude":"--dangerously"}}}))
            .is_err());
        assert!(vault
            .save_prefs(json!({"ai":{"models":{"claude":"a b"}}}))
            .is_err());
        let c = vault
            .save_prefs(json!({"colors":{"insurer":{"和平人壽":0,"環宇人壽":3}}}))
            .unwrap();
        assert_eq!(
            c["colors"],
            json!({"insurer":{"和平人壽":0,"環宇人壽":3},"agent":{}})
        );
        assert!(vault
            .save_prefs(json!({"colors":{"agent":{"張家豪":8}}}))
            .is_err());
        assert!(vault
            .save_prefs(json!({"colors":{"agent":{" ":1}}}))
            .is_err());
    }

    #[test]
    fn notes_are_plain_markdown_named_after_their_title() {
        let (tmp, v) = vault();
        let folder = fs::canonicalize(tmp.path()).unwrap().join(NOTES);
        assert!(v.list_notes().unwrap().is_empty());
        let a = v
            .save_note(json!({"title":"家庭保障健檢","body":"## 爸爸\n- [ ] 補醫療","policies":["p1","../x","p1"]}))
            .unwrap();
        let id = a["id"].as_str().unwrap().to_owned();
        assert_eq!(a["policies"], json!(["p1"]));
        let text = fs::read_to_string(folder.join("家庭保障健檢.md")).unwrap();
        assert!(text.starts_with(NOTE_MARK) && text.ends_with("- [ ] 補醫療"));
        // rename follows the title, body round-trips, pinned sorts first
        v.save_note(json!({"id":id,"title":"健檢 2026","body":"新內容","pinned":true}))
            .unwrap();
        assert!(!folder.join("家庭保障健檢.md").exists());
        assert_eq!(v.get_note(&id).unwrap().unwrap()["body"], "新內容");
        // a file written outside the app is listed with a stable id
        fs::write(folder.join("手寫.md"), "## 待辦\n比較醫療險").unwrap();
        let list = v.list_notes().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["id"], json!(id));
        let other = list[1]["id"].as_str().unwrap().to_owned();
        assert_eq!(v.list_notes().unwrap()[1]["id"], json!(other));
        assert_eq!(
            v.get_note(&other).unwrap().unwrap()["body"],
            "## 待辦\n比較醫療險"
        );
        let sources = v.note_sources().unwrap();
        assert!(sources
            .iter()
            .any(|s| s.kind == "note" && s.markdown.contains("比較醫療險")));
        assert!(v.remove_note(&other).unwrap());
        assert!(!folder.join("手寫.md").exists());
        // same title twice gets a suffix
        let b = v.save_note(json!({"title":"健檢 2026","body":""})).unwrap();
        assert_eq!(b["title"], "健檢 2026 (2)");
    }

    /// Prints how a real document is split. `LIVE_DOC=<path> cargo test -- --ignored live_doc_sections`
    #[test]
    #[ignore]
    fn live_doc_sections() {
        let doc = fs::read_to_string(std::env::var("LIVE_DOC").expect("LIVE_DOC")).unwrap();
        for (h, b) in doc_sections(&doc) {
            println!("{:5} {h}", b.chars().count());
        }
    }

    #[test]
    fn documents_split_by_article_and_long_tables_keep_their_header() {
        let mut doc = String::from(
            "# 保險單
前言文字說明在這裡
## 解約金表
| 保單年度 | 解約金 |
| :---: | :---: |
",
        );
        for y in 1..=400 {
            doc.push_str(&format!(
                "| {y} | {},000.00 |
",
                y * 13
            ));
        }
        doc.push_str(
            "## 保險單條款
共同說明文字很多很多
",
        );
        for n in 1..=40 {
            doc.push_str(&format!(
                "### 第{n}條【條文{n}】
{}
",
                "條文內容。".repeat(60)
            ));
        }
        let secs = doc_sections(&doc);
        let names: Vec<&str> = secs.iter().map(|(h, _)| h.as_str()).collect();
        assert!(
            names.contains(&"第40條【條文40】"),
            "the last article is reachable"
        );
        let art = secs.iter().find(|(h, _)| h == "第22條【條文22】").unwrap();
        assert!(art.1.starts_with(
            "（保險單條款）
### 第22條"
        ));
        let parts: Vec<_> = secs
            .iter()
            .filter(|(h, _)| h.starts_with("解約金表"))
            .collect();
        assert!(parts.len() >= 2);
        assert!(
            parts[1].0 == "解約金表（續2）"
                && parts[1].1.starts_with(
                    "| 保單年度 | 解約金 |
| :---: | :---: |
|"
                )
        );
        assert!(parts
            .iter()
            .any(|(_, b)| b.contains("| 400 | 5200,000.00 |")));
        assert!(secs.iter().all(|(_, b)| b.chars().count() <= 6100));
    }

    /// `LIVE_DOC=<path> cargo test -- --ignored live_value_table`
    #[test]
    #[ignore]
    fn live_value_table() {
        let doc = fs::read_to_string(std::env::var("LIVE_DOC").unwrap()).unwrap();
        let t = value_table(&doc).expect("table");
        let rows = t["rows"].as_array().unwrap();
        println!(
            "columns {} rows {} first {} year13 {} last {}",
            t["columns"],
            rows.len(),
            rows[0],
            rows[12],
            rows[rows.len() - 1]
        );
    }

    #[test]
    fn value_tables_are_parsed_across_page_breaks() {
        let doc = "## 解約金暨各項保險金額表\n| 保單年度 | 年度末保險金額 | 年度末解約金 |\n| :---: | :---: | :---: |\n\
                   | 1 | 600,000.00 | 153,550.00 |\n| 2 | 700,000.00 | 427,450.00 |\n\n\
                   | 保單年度 | 年度末保險金額 | 年度末解約金 |\n| :---: | :---: | :---: |\n| 3 | 800,000.00 | |\n\n* 註記\n| 9 | 1 | 1 |";
        let t = value_table(doc).unwrap();
        assert_eq!(t["columns"], json!(["年度末保險金額", "年度末解約金"]));
        assert_eq!(
            t["rows"],
            json!([
                [1, 600000.0, 153550.0],
                [2, 700000.0, 427450.0],
                [3, 800000.0, 0.0]
            ])
        );
        assert!(
            value_table("| 保單年度 | 保險金額 |\n|---|---|\n| 1 | 2 |\n| 2 | 3 |").is_none(),
            "needs 解約金"
        );
        let refund = value_table("| 保單年度 | 身故保險金 | 解約退還金 |\n|---|---|---|\n| 1 | 100 | 10 |\n| 2 | 200 | 50 |").unwrap();
        assert_eq!(refund["columns"], json!(["身故保險金", "解約退還金"]));
        assert_eq!(refund["rows"][1], json!([2, 200.0, 50.0]));
        assert_eq!(policy_year("2014-04-30", "2026-11-23"), Some(13));
        assert_eq!(policy_year("2014-04-30", "2026-04-29"), Some(12));
        assert_eq!(policy_year("2014-04-30", "2014-04-30"), Some(1));
        assert_eq!(policy_year("2030-01-01", "2026-11-23"), None);
    }

    #[test]
    fn progress_is_optional_and_reads_as_todo() {
        let (_tmp, v) = vault();
        let p = v.save("policies", policy()).unwrap();
        assert_eq!(p["progress"], "");
        let text = markdown("policies", &p).unwrap();
        assert!(text.contains("- 資料完整度：待整理"));
        let mut done = p.clone();
        done["progress"] = json!("已完成");
        assert_eq!(v.save("policies", done).unwrap()["progress"], "已完成");
        let mut bad = p.clone();
        bad["progress"] = json!("一半");
        assert!(v.save("policies", bad).is_err());
        let mut more = p.clone();
        more["beneficiary"] = json!("未指定（依法定繼承）");
        more["rate"] = json!(2.25);
        more["contacts"] = json!("客服 0800-000-123");
        let saved = v.save("policies", more).unwrap();
        assert_eq!(
            (saved["rate"].as_f64(), saved["beneficiary"].as_str()),
            (Some(2.25), Some("未指定（依法定繼承）"))
        );
        assert!(markdown("policies", &saved)
            .unwrap()
            .contains(r"- 預定利率（%）：2\.25"));
        let mut high = p.clone();
        high["rate"] = json!(25);
        assert!(v.save("policies", high).is_err());
    }

    #[test]
    fn focus_sources_keep_to_one_policy_group() {
        let (_tmp, v) = vault();
        let main = v.save("policies", policy()).unwrap();
        let mid = main["id"].as_str().unwrap().to_owned();
        let mut r = policy();
        r["name"] = json!("附約甲");
        r["parentId"] = json!(mid);
        let rider = v.save("policies", r).unwrap();
        let rid = rider["id"].as_str().unwrap().to_owned();
        let mut o = policy();
        o["name"] = json!("另一張壽險");
        let other = v.save("policies", o).unwrap();
        let oid = other["id"].as_str().unwrap().to_owned();
        let dir = v.root().join("policies/家人 A - 住院（假資料）");
        fs::write(dir.join("條款.md"), "## 除外責任\n不理賠美容整形與自費療程").unwrap();
        let odir = v.root().join("policies/家人 A - 另一張壽險");
        fs::write(odir.join("條款.md"), "## 除外責任\n其他條款內容與說明文字").unwrap();
        v.save_note(json!({"title":"甲","policies":[rid],"body":format!("@[附約甲](policy:{rid}) 記得續約並比較保費")}))
            .unwrap();
        v.save_note(json!({"title":"乙","policies":[oid],"body":format!("@[另一張壽險](policy:{oid}) 不相干的內容與備忘")}))
            .unwrap();
        // Asking about the rider also brings its main policy and folder.
        let (label, ids, rows) = v.focus_sources(&rid).unwrap().unwrap();
        assert_eq!(label, "家人 A · 附約甲");
        assert!(ids.contains(&mid) && ids.contains(&rid) && !ids.contains(&oid));
        let text: String = rows.iter().map(|s| s.markdown.as_str()).collect();
        assert!(text.contains("不理賠美容整形與自費療程") && text.contains("記得續約"));
        assert!(
            !text.contains("其他條款內容與說明文字")
                && !text.contains("不相干")
                && !text.contains("另一張壽險")
        );
        assert!(v.focus_sources("nope").unwrap().is_none());
    }

    #[test]
    fn manages_policy_photos() {
        let (_tmp, v) = vault();
        let p = v.save("policies", policy()).unwrap();
        let id = p["id"].as_str().unwrap();
        assert!(v.list_photos(id).unwrap().is_empty());
        let jpg = [0xffu8, 0xd8, 0xff, 0xe0, 1, 2, 3];
        assert_eq!(
            v.add_photo(id, "保單正面.JPG", &jpg).unwrap(),
            "保單正面.jpg"
        );
        assert_eq!(
            v.add_photo(id, "保單正面.jpg", &jpg).unwrap(),
            "保單正面 (2).jpg"
        );
        assert_eq!(
            v.add_photo(id, "../../evil.png", b"\x89PNG\r\n\x1a\nxx")
                .unwrap(),
            "evil.png"
        );
        assert!(v.add_photo(id, "x.jpg", b"not an image").is_err());
        assert_eq!(
            v.add_photo(id, "條款.pdf", b"%PDF-1.7 x").unwrap(),
            "條款.pdf"
        );
        assert_eq!(
            v.list_photos(id)
                .unwrap()
                .iter()
                .filter(|p| p["kind"] == "pdf")
                .count(),
            1
        );
        assert!(v.photo_file(id, "條款.pdf").is_ok());
        let webp: &[u8] = b"RIFF   WEBPVP8 ";
        assert_eq!(v.add_photo(id, "正面.jpg", webp).unwrap(), "正面.webp");
        assert!(v.delete_photo(id, "正面.webp").unwrap());
        assert!(v.delete_photo(id, "條款.pdf").unwrap());
        assert_eq!(v.list_photos(id).unwrap().len(), 3);
        assert_eq!(v.read_photo(id, "保單正面.jpg").unwrap(), jpg);
        assert!(v.read_photo(id, "../policy.md").is_err());
        assert!(v.read_photo(id, "policy.md").is_err());
        assert_eq!(v.rename_photo(id, "evil.png", "背面").unwrap(), "背面.png");
        assert!(v.rename_photo(id, "背面.png", "保單正面 (2)").is_ok());
        assert!(v.rename_photo(id, "保單正面 (2).png", "保單正面").is_ok());
        assert!(v.delete_photo(id, "保單正面.jpg").unwrap());
        assert!(!v.delete_photo(id, "保單正面.jpg").unwrap());
        let names: Vec<_> = v
            .list_photos(id)
            .unwrap()
            .iter()
            .map(|p| p["name"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(names, vec!["保單正面 (2).jpg", "保單正面.png"]);
    }

    #[test]
    fn ai_text_documents_become_sections() {
        let (_tmp, v) = vault();
        let p = v.save("policies", policy()).unwrap();
        let id = p["id"].as_str().unwrap();
        v.add_photo(id, "條款.pdf", b"%PDF-1.7 x").unwrap();
        let name = v
            .save_doc(id, "條款.pdf", "# 條款\n說明文字很多很多很多\n## 第一條 定義\n本契約所稱…內容一\n## 第十條 契約的終止\n解約金於一個月內償付。", "2026-11-22", "Codex · gpt-5.6-luna\"-->")
            .unwrap();
        assert_eq!(name, "條款.md");
        let docs: Vec<_> = v
            .list_sources()
            .unwrap()
            .into_iter()
            .filter(|s| s.kind == "doc")
            .collect();
        assert_eq!(docs.len(), 3);
        assert_eq!(docs[2].id, "條款 · 第十條 契約的終止");
        assert!(docs[2].markdown.contains("解約金"));
        assert_eq!(
            docs[2].pdf.as_deref(),
            Some("policies/家人 A - 住院（假資料）/條款.pdf")
        );
        let (n, bytes) = v
            .read_attachment_rel(docs[2].pdf.as_deref().unwrap())
            .unwrap();
        assert_eq!(
            (n.as_str(), bytes.as_slice()),
            ("條款.pdf", b"%PDF-1.7 x".as_slice())
        );
        assert!(v.read_attachment_rel("policies/../x.pdf").is_err());
        let kinds: Vec<_> = v
            .list_photos(id)
            .unwrap()
            .iter()
            .map(|p| p["kind"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(kinds, vec!["doc", "pdf"]);
        assert!(v.save_doc(id, "missing.pdf", "x", "d", "").is_err());
        let doc = v
            .list_photos(id)
            .unwrap()
            .into_iter()
            .find(|p| p["kind"] == "doc")
            .unwrap();
        assert_eq!(doc["by"], "Codex · gpt-5.6-luna-");
        assert_eq!(doc["uploaded"], false);
        // The user's own Markdown replaces the AI version, keeping their text.
        let mine = "\u{feff}<!-- family-policy-doc:v1 source=\"x\" -->\n> 本文件由 AI 轉錄\n\n## 第一條 定義\n我自己轉的內容很多很多";
        assert_eq!(
            v.save_user_doc(
                id,
                Some("條款.pdf"),
                "my\"terms.md",
                mine.as_bytes(),
                "2026-11-23"
            )
            .unwrap(),
            "條款.md"
        );
        let rows = v.list_photos(id).unwrap();
        let doc = rows.iter().find(|p| p["kind"] == "doc").unwrap();
        assert_eq!(
            (doc["by"].as_str(), doc["uploaded"].as_bool()),
            (Some("myterms.md"), Some(true))
        );
        let saved = String::from_utf8(v.read_photo(id, "條款.md").unwrap()).unwrap();
        assert_eq!(saved.matches("family-policy-doc:v1").count(), 1);
        assert!(
            saved.contains("## 第一條 定義\n我自己轉的內容很多很多") && !saved.contains("AI 轉錄")
        );
        // On its own, under its own (cleaned) name; policy.md is never touched.
        assert_eq!(
            v.save_user_doc(
                id,
                None,
                "理賠須知.txt",
                "## 須知\n先打電話給業務員".as_bytes(),
                "d"
            )
            .unwrap(),
            "理賠須知.md"
        );
        assert_eq!(
            v.save_user_doc(
                id,
                None,
                "理賠須知.md",
                "## 須知\n第二份內容在這裡".as_bytes(),
                "d"
            )
            .unwrap(),
            "理賠須知 (2).md"
        );
        assert_ne!(
            v.save_user_doc(
                id,
                None,
                "policy.md",
                "## 須知\n不可以覆蓋保單檔".as_bytes(),
                "d"
            )
            .unwrap(),
            "policy.md"
        );
        assert!(v
            .save_user_doc(id, None, "big5.md", &[0xa4, 0xa4, 0xa4, 0xe5], "d")
            .unwrap_err()
            .contains("UTF-8"));
        assert!(v.save_user_doc(id, None, "empty.md", b"  \n", "d").is_err());
        assert!(v
            .save_user_doc(
                id,
                Some("missing.pdf"),
                "a.md",
                b"## a\nbody text here",
                "d"
            )
            .is_err());
    }

    #[test]
    fn chats_round_trip_newest_first() {
        let (_tmp, v) = vault();
        assert!(v.list_chats().unwrap().is_empty());
        let a = v
            .save_chat(json!({"title":"第一個","messages":[{"question":"q","answer":"a"}]}))
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let b = v.save_chat(json!({"title":"","messages":[]})).unwrap();
        assert_eq!(b["title"], "未命名對話");
        let list = v.list_chats().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["id"], b["id"]);
        let id = a["id"].as_str().unwrap();
        let chat = v.get_chat(id).unwrap().unwrap();
        assert_eq!(chat["messages"][0]["answer"], "a");
        assert!(v.save_chat(json!({"id":"../x","messages":[]})).is_err());
        assert!(v.remove_chat(id).unwrap());
        assert!(v.get_chat(id).unwrap().is_none());
        assert_eq!(v.list_chats().unwrap().len(), 1);
    }

    #[test]
    fn remembers_claude_executable_across_reopen() {
        let (tmp, v) = vault();
        assert_eq!(v.claude_executable(), None);
        v.set_claude_executable(r"C:\Tools\claude.exe").unwrap();
        v.set_claude_executable(r"D:\Apps\claude.exe").unwrap();
        let reopened = Vault::open(&fs::canonicalize(tmp.path()).unwrap()).unwrap();
        assert_eq!(
            reopened.claude_executable().as_deref(),
            Some(r"D:\Apps\claude.exe")
        );
        fs::write(reopened.root().join(SETTINGS), b"not json").unwrap();
        assert_eq!(reopened.claude_executable(), None);
    }

    #[test]
    fn imports_electron_fenced_markdown_and_writes_same_schema() {
        let (_tmp, v) = vault();
        let original = concat!("# 住院\n\n- 保險公司：範例\n\n",
            "```json\n{\n  \"format\": \"family-policy:v1\",\n  \"kind\": \"policies\",\n  \"record\": {\n",
            "    \"id\": \"demo-p1\", \"member\": \"家人 A\", \"insurer\": \"範例\", \"name\": \"住院\",\n",
            "    \"type\": \"醫療險\", \"premium\": null, \"frequency\": \"年繳\", \"nextPayment\": \"\",\n",
            "    \"expiry\": \"\", \"status\": \"生效中\", \"location\": \"\", \"notes\": \"假資料\"\n  }\n}\n```\n");
        let legacy = v.root().join("policies/demo-p1.md");
        fs::write(&legacy, original.replace('\n', "\r\n")).unwrap();
        // Reopening migrates the flat v0.2.0 file into its own folder.
        let v = Vault::open(v.root()).unwrap();
        assert!(!legacy.exists());
        let file = v.root().join("policies/家人 A - 住院/policy.md");
        assert!(file.exists());
        let mut record = v.get("policies", "demo-p1").unwrap().unwrap();
        assert_eq!(record["premium"], Value::Null);
        record["name"] = json!("<script>假資料</script>");
        v.save("policies", record.clone()).unwrap();
        // Renaming the policy renames its folder (unsafe characters replaced).
        assert!(!file.exists());
        let file = v
            .root()
            .join("policies/家人 A - _script_假資料__script_/policy.md");
        let edited = fs::read_to_string(file).unwrap();
        assert!(edited.starts_with("# &lt;script&gt;"));
        assert_eq!(
            from_markdown("policies", Some("demo-p1"), &edited).unwrap(),
            record
        );
        assert_eq!(
            Vault::open(v.root()).unwrap().list("policies").unwrap(),
            vec![record]
        );
    }

    #[test]
    fn enforces_records_and_claim_links() {
        let (_tmp, v) = vault();
        assert!(v.get("policies", "../test").is_err());
        assert!(v.get("../outside", "test").is_err());
        let mut wrong = policy();
        wrong["nextPayment"] = json!("2027-02-29");
        assert!(v.save("policies", wrong).is_err());
        let mut wrong = policy();
        wrong["premium"] = json!("12");
        assert!(v.save("policies", wrong).is_err());
        assert!(v
            .save(
                "claims",
                json!({"policyId":"missing","title":"假資料","status":"準備中"})
            )
            .is_err());
        let p = v.save("policies", policy()).unwrap();
        let pid = p["id"].as_str().unwrap();
        let c = v
            .save(
                "claims",
                json!({"policyId":pid,"title":"假理賠","status":"準備中"}),
            )
            .unwrap();
        let sources = v.list_sources().unwrap();
        assert_eq!(
            sources[0].file,
            "policies/家人 A - 住院（假資料）/policy.md"
        );
        let cid = c["id"].as_str().unwrap();
        assert_eq!(
            sources[1].file,
            format!("policies/家人 A - 住院（假資料）/claims/{cid}.md")
        );
        // Same member and name gets a numbered folder.
        let twin = v.save("policies", policy()).unwrap();
        assert!(v
            .root()
            .join("policies/家人 A - 住院（假資料） (2)/policy.md")
            .exists());
        // Moving a claim to another policy moves its file.
        let mut moved = c.clone();
        moved["policyId"] = twin["id"].clone();
        v.save("claims", moved.clone()).unwrap();
        assert!(v
            .root()
            .join(format!(
                "policies/家人 A - 住院（假資料） (2)/claims/{cid}.md"
            ))
            .exists());
        assert!(!v
            .root()
            .join(format!("policies/家人 A - 住院（假資料）/claims/{cid}.md"))
            .exists());
        moved["policyId"] = json!(pid);
        v.save("claims", moved).unwrap();
        assert!(v.remove("policies", twin["id"].as_str().unwrap()).unwrap());
        assert!(v.remove("policies", pid).is_err());
        assert!(v.remove("claims", c["id"].as_str().unwrap()).unwrap());
        assert!(v.remove("policies", pid).unwrap());
        assert!(!v.remove("policies", pid).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_replaced_policies_directory() {
        use std::os::unix::fs::symlink;
        let (_tmp, v) = vault();
        let outside = tempdir().unwrap();
        let policies = v.root().join("policies");
        fs::rename(&policies, v.root().join("old-policies")).unwrap();
        symlink(outside.path(), &policies).unwrap();
        assert!(v.list("policies").is_err());
        assert!(Vault::open(v.root()).is_err());
    }
}
