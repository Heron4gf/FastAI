//! Memory, dreams and projects. Everything stays in the data folder as plain JSON; nothing here
//! talks to the network.
//!
//! - Memory: short durable facts about the user, recalled into a chat when relevant (like Claude Code's memory).
//! - Dreams: anonymised, capability-level summaries of past chats, written by the local model while the
//!   computer is idle. Kept on this machine only.
//! - Projects: a folder the user added. We list every file in it (text or not) and run terminal commands
//!   inside it, each one approved by the user unless the project's permission mode allows it.

use crate::AppState;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::State;

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn new_id() -> String {
    let mut b = [0u8; 6];
    let _ = getrandom::fill(&mut b);
    format!("{:x}{}", now_ms(), b.iter().map(|x| format!("{x:02x}")).collect::<String>())
}

fn read_json<T: for<'de> Deserialize<'de> + Default>(p: &Path) -> T {
    fs::read_to_string(p).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn write_json<T: Serialize>(p: &Path, v: &T) -> Result<(), String> {
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(v).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, p).map_err(|e| e.to_string())
}

// ---------- memory ----------

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Memory {
    pub id: String,
    pub text: String,
    pub created: u64,
    /// "auto" (extracted after a chat) or "user" (typed in the Memory page).
    pub source: String,
}

fn memory_file(s: &AppState) -> PathBuf {
    s.data.join("memory.json")
}

#[tauri::command]
pub fn list_memories(state: State<AppState>) -> Vec<Memory> {
    read_json(&memory_file(&state))
}

#[tauri::command]
pub fn add_memory(state: State<AppState>, text: String, source: String) -> Result<Vec<Memory>, String> {
    let text = text.trim().to_string();
    if text.is_empty() || text.len() > 500 {
        return Err("A memory is one short sentence.".into());
    }
    let mut all: Vec<Memory> = read_json(&memory_file(&state));
    if !all.iter().any(|m| m.text.eq_ignore_ascii_case(&text)) {
        all.push(Memory { id: new_id(), text, created: now_ms(), source });
    }
    write_json(&memory_file(&state), &all)?;
    Ok(all)
}

#[tauri::command]
pub fn update_memory(state: State<AppState>, id: String, text: String) -> Result<Vec<Memory>, String> {
    let mut all: Vec<Memory> = read_json(&memory_file(&state));
    if let Some(m) = all.iter_mut().find(|m| m.id == id) {
        m.text = text.trim().to_string();
    }
    write_json(&memory_file(&state), &all)?;
    Ok(all)
}

#[tauri::command]
pub fn delete_memory(state: State<AppState>, id: String) -> Result<Vec<Memory>, String> {
    let mut all: Vec<Memory> = read_json(&memory_file(&state));
    all.retain(|m| m.id != id && id != "*");
    write_json(&memory_file(&state), &all)?;
    Ok(all)
}

// ---------- dreams ----------

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Dream {
    pub id: String,
    pub created: u64,
    /// The structured, anonymised summary (fixed fields; see the app's dream schema).
    pub summary: serde_json::Value,
    /// One readable line built from the summary.
    pub text: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct DreamStore {
    dreams: Vec<Dream>,
    /// Chat id -> its updatedAt when it was dreamed about (or rejected), so it isn't processed twice.
    /// Kept locally only; dreams themselves carry no chat id.
    done: std::collections::BTreeMap<String, u64>,
}

fn dream_file(s: &AppState) -> PathBuf {
    s.data.join("dreams.json")
}

#[derive(Serialize)]
pub struct DreamList {
    dreams: Vec<Dream>,
    done: std::collections::BTreeMap<String, u64>,
}

#[tauri::command]
pub fn list_dreams(state: State<AppState>) -> DreamList {
    let s: DreamStore = read_json(&dream_file(&state));
    DreamList { dreams: s.dreams, done: s.done }
}

/// Saves a dream (if `summary` is given) and marks the chat as processed either way.
#[tauri::command]
pub fn save_dream(state: State<AppState>, thread_id: String, updated_at: u64, summary: Option<serde_json::Value>, text: String) -> Result<(), String> {
    let mut s: DreamStore = read_json(&dream_file(&state));
    if let Some(summary) = summary {
        s.dreams.push(Dream { id: new_id(), created: now_ms(), summary, text });
    }
    s.done.insert(thread_id, updated_at);
    write_json(&dream_file(&state), &s)
}

#[tauri::command]
pub fn delete_dream(state: State<AppState>, id: String) -> Result<(), String> {
    let mut s: DreamStore = read_json(&dream_file(&state));
    s.dreams.retain(|d| d.id != id && id != "*");
    write_json(&dream_file(&state), &s)
}

/// True when the computer runs on mains power (or can't tell, e.g. a desktop).
#[tauri::command]
pub fn on_ac_power() -> bool {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
        let mut st: SYSTEM_POWER_STATUS = std::mem::zeroed();
        if GetSystemPowerStatus(&mut st) != 0 {
            return st.ACLineStatus != 0; // 0 = battery, 1 = AC, 255 = unknown
        }
    }
    true
}

// ---------- projects ----------

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    /// "ask" (every command needs a click, unless trusted) or "auto" (rules + model decide).
    pub permission: String,
    /// Command prefixes the user chose to always allow in this project.
    pub trusted: Vec<String>,
    pub created: u64,
}

fn project_file(s: &AppState) -> PathBuf {
    s.data.join("projects.json")
}

#[tauri::command]
pub fn list_projects(state: State<AppState>) -> Vec<Project> {
    read_json(&project_file(&state))
}

#[tauri::command]
pub fn save_project(state: State<AppState>, project: Project) -> Result<Vec<Project>, String> {
    let mut all: Vec<Project> = read_json(&project_file(&state));
    let mut p = project;
    if p.id.is_empty() {
        let path = Path::new(&p.path);
        if !path.is_dir() {
            return Err("Drop a folder, not a file.".into());
        }
        if let Some(existing) = all.iter().find(|x| Path::new(&x.path) == path) {
            return Err(format!("This folder is already the project \"{}\".", existing.name));
        }
        p.id = new_id();
        p.created = now_ms();
        if p.name.is_empty() {
            p.name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| p.path.clone());
        }
        if p.permission.is_empty() {
            // Auto: commands inside the project run; only risky ones ask (see riskyCommand in mind.ts).
            p.permission = "auto".into();
        }
        all.push(p);
    } else if let Some(x) = all.iter_mut().find(|x| x.id == p.id) {
        *x = p;
    }
    write_json(&project_file(&state), &all)?;
    Ok(all)
}

#[tauri::command]
pub fn delete_project(state: State<AppState>, id: String) -> Result<Vec<Project>, String> {
    let mut all: Vec<Project> = read_json(&project_file(&state));
    all.retain(|p| p.id != id);
    write_json(&project_file(&state), &all)?;
    Ok(all)
}

#[derive(Serialize)]
pub struct FileEntry {
    path: String,
    size: u64,
    /// text, code, document, spreadsheet, image, audio, video, archive, binary
    kind: String,
}

#[derive(Serialize)]
pub struct ProjectScan {
    /// What the folder looks like: e.g. ["Node.js", "git"]. Empty = a plain folder of files.
    kinds: Vec<String>,
    is_project: bool,
    files: Vec<FileEntry>,
    total_files: usize,
    total_bytes: u64,
    /// More files than we list (the list is cut at MAX_FILES).
    truncated: bool,
    skipped_dirs: Vec<String>,
}

const MAX_FILES: usize = 5000;
const SKIP_DIRS: &[&str] = &[
    ".git", "node_modules", "target", "dist", "build", ".venv", "venv", "__pycache__", ".next", ".idea", ".vs", "bin", "obj",
    ".gradle", ".cache", ".pytest_cache", ".mypy_cache",
];
/// Marker file -> what it says about the folder.
const MARKERS: &[(&str, &str)] = &[
    ("package.json", "Node.js"), ("Cargo.toml", "Rust"), ("pyproject.toml", "Python"), ("requirements.txt", "Python"),
    ("setup.py", "Python"), ("go.mod", "Go"), ("pom.xml", "Java (Maven)"), ("build.gradle", "Java/Kotlin (Gradle)"),
    ("composer.json", "PHP"), ("Gemfile", "Ruby"), ("CMakeLists.txt", "C/C++ (CMake)"), ("Makefile", "Make"),
    ("Dockerfile", "Docker"), ("docker-compose.yml", "Docker Compose"), (".git", "git"), ("tauri.conf.json", "Tauri"),
    ("pubspec.yaml", "Flutter"), ("mix.exs", "Elixir"), ("deno.json", "Deno"),
];

fn file_kind(name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "rs" | "py" | "js" | "ts" | "tsx" | "jsx" | "go" | "java" | "kt" | "c" | "h" | "cpp" | "hpp" | "cs" | "rb" | "php"
        | "swift" | "scala" | "sh" | "ps1" | "bat" | "sql" | "lua" | "r" | "m" | "dart" | "vue" | "svelte" | "html" | "css"
        | "scss" => "code",
        "md" | "txt" | "json" | "yaml" | "yml" | "toml" | "ini" | "cfg" | "xml" | "log" | "env" | "rst" | "tex" | "lock" => "text",
        "csv" | "tsv" | "xlsx" | "xls" | "ods" | "parquet" => "spreadsheet",
        "pdf" | "docx" | "doc" | "odt" | "rtf" | "pptx" | "ppt" | "epub" => "document",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "tif" | "tiff" | "heic" | "ico" => "image",
        "mp3" | "wav" | "flac" | "m4a" | "ogg" => "audio",
        "mp4" | "mov" | "mkv" | "avi" | "webm" => "video",
        "zip" | "7z" | "rar" | "tar" | "gz" | "bz2" | "xz" => "archive",
        _ => "binary",
    }
}

#[tauri::command]
pub async fn scan_project(path: String) -> Result<ProjectScan, String> {
    tauri::async_runtime::spawn_blocking(move || scan_blocking(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())?
}

fn scan_blocking(root: &Path) -> Result<ProjectScan, String> {
    if !root.is_dir() {
        return Err("Not a folder.".into());
    }
    let mut kinds: Vec<String> = Vec::new();
    for (marker, what) in MARKERS {
        if root.join(marker).exists() && !kinds.iter().any(|k| k == what) {
            kinds.push(what.to_string());
        }
    }
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    let (mut total_files, mut total_bytes) = (0usize, 0u64);
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() {
                continue; // never leave the folder through a link
            }
            let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
            if ft.is_dir() {
                if SKIP_DIRS.contains(&name.as_str()) {
                    skipped.push(rel);
                } else {
                    stack.push(p);
                }
                continue;
            }
            let size = e.metadata().map(|m| m.len()).unwrap_or(0);
            total_files += 1;
            total_bytes += size;
            if files.len() < MAX_FILES {
                files.push(FileEntry { path: rel, size, kind: file_kind(&name).into() });
            }
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let code = files.iter().filter(|f| f.kind == "code").count();
    let is_project = !kinds.is_empty() || code >= 3;
    Ok(ProjectScan { kinds, is_project, truncated: total_files > files.len(), files, total_files, total_bytes, skipped_dirs: skipped })
}

/// Reads one file inside a project (text only; binary files get a short description instead).
#[tauri::command]
pub fn read_project_file(root: String, path: String, max_chars: Option<usize>) -> Result<String, String> {
    let full = inside(&root, &path)?;
    let bytes = fs::read(&full).map_err(|e| format!("Can't read {path}: {e}"))?;
    let max = max_chars.unwrap_or(20_000);
    match String::from_utf8(bytes.clone()) {
        Ok(t) if !t.contains('\0') => Ok(if t.chars().count() > max {
            format!("{}\n[…cut at {max} characters of {}. Read a smaller part or search with run_command.]", t.chars().take(max).collect::<String>(), t.chars().count())
        } else {
            t
        }),
        _ => Ok(format!(
            "{path} is a binary file ({} bytes, {}). It can't be shown as text: use run_command with a tool that understands it.",
            bytes.len(),
            file_kind(&path)
        )),
    }
}

/// Creates or replaces one text file inside a project (parent folders are created). Used by the agent's write_file
/// and edit_file tools.
#[tauri::command]
pub fn write_project_file(root: String, path: String, content: String) -> Result<String, String> {
    let root_c = fs::canonicalize(&root).map_err(|e| e.to_string())?;
    let mut full = root_c.clone();
    for c in Path::new(path.trim_start_matches(['/', '\\'])).components() {
        match c {
            std::path::Component::Normal(p) => full.push(p),
            std::path::Component::CurDir => {}
            _ => return Err("Use a path inside the project, without '..' or a drive letter.".into()),
        }
    }
    let parent = full.parent().ok_or("Give a file path.")?;
    fs::create_dir_all(parent).map_err(|e| format!("Can't create {}: {e}", parent.display()))?;
    // A link inside the project could still point outside it.
    if !fs::canonicalize(parent).map_err(|e| e.to_string())?.starts_with(&root_c) {
        return Err("That path is outside the project folder.".into());
    }
    let existed = full.exists();
    fs::write(&full, &content).map_err(|e| format!("Can't write {path}: {e}"))?;
    Ok(format!("{} {path} ({} lines).", if existed { "Replaced" } else { "Created" }, content.lines().count()))
}

/// `rel` resolved inside `root`; refuses anything outside the project folder.
fn inside(root: &str, rel: &str) -> Result<PathBuf, String> {
    let root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let full = fs::canonicalize(root.join(rel.trim_start_matches(['/', '\\']))).map_err(|_| format!("No such file: {rel}"))?;
    if !full.starts_with(&root) {
        return Err("That path is outside the project folder.".into());
    }
    Ok(full)
}

// ---------- terminal ----------

#[derive(Serialize)]
pub struct CommandOutput {
    output: String,
    exit_code: Option<i32>,
    timed_out: bool,
    seconds: f32,
}

const MAX_OUTPUT: usize = 12_000;

/// Runs one shell command in the project folder (PowerShell on Windows, sh elsewhere), with a timeout.
/// The child runs in a job object, so it and anything it starts die on timeout or when the app exits.
#[tauri::command]
pub async fn run_command(root: String, command: String, timeout_s: Option<u64>) -> Result<CommandOutput, String> {
    let cwd = fs::canonicalize(&root).map_err(|e| format!("Project folder not found: {e}"))?;
    let timeout = Duration::from_secs(timeout_s.unwrap_or(60).clamp(1, 600));
    tauri::async_runtime::spawn_blocking(move || run_blocking(&cwd, &command, timeout)).await.map_err(|e| e.to_string())?
}

fn run_blocking(cwd: &Path, command: &str, timeout: Duration) -> Result<CommandOutput, String> {
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("powershell.exe");
        // UTF-8 output so non-ASCII file names and text survive.
        c.args(["-NoProfile", "-NonInteractive", "-Command", &format!("[Console]::OutputEncoding=[Text.Encoding]::UTF8; {command}")]);
        c.creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };
    cmd.current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let start = Instant::now();
    let mut child = cmd.spawn().map_err(|e| format!("Could not start the shell: {e}"))?;
    #[cfg(windows)]
    let job = crate::job::Job::new().filter(|j| j.assign(&child));
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let t_out = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = out.read_to_end(&mut b);
        b
    });
    let t_err = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = err.read_to_end(&mut b);
        b
    });
    let mut timed_out = false;
    let status = loop {
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            break Some(st);
        }
        if start.elapsed() > timeout {
            timed_out = true;
            #[cfg(windows)]
            if let Some(j) = &job {
                j.terminate();
            }
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let mut text = String::from_utf8_lossy(&t_out.join().unwrap_or_default()).to_string();
    let e = String::from_utf8_lossy(&t_err.join().unwrap_or_default()).to_string();
    if !e.trim().is_empty() {
        text.push_str(if text.is_empty() { "" } else { "\n" });
        text.push_str(&e);
    }
    if text.chars().count() > MAX_OUTPUT {
        let head: String = text.chars().take(MAX_OUTPUT / 2).collect();
        let tail: String = text.chars().rev().take(MAX_OUTPUT / 2).collect::<Vec<_>>().into_iter().rev().collect();
        text = format!("{head}\n[…output cut in the middle. Narrow the command (filter, Select-Object -First) to see less.]\n{tail}");
    }
    Ok(CommandOutput { output: text, exit_code: status.and_then(|s| s.code()), timed_out, seconds: start.elapsed().as_secs_f32() })
}
