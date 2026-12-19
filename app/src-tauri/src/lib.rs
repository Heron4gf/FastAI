//! FastAI core: owns the data folder and supervises one llama-server (router mode).
//!
//! llama-server already does the heavy lifting (OpenAI API, API keys, load on demand,
//! unload after idle). This module writes its config files and keeps it running;
//! `setup` downloads and verifies the engine and models on first run.

mod deck;
mod mcp;
mod mind;
mod models;
mod setup;
mod tools;

use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    net::{TcpListener, UdpSocket},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{atomic::AtomicBool, atomic::Ordering, Mutex},
};
use tauri::{Manager, RunEvent, State};
use tauri_plugin_opener::OpenerExt;

#[cfg(windows)]
pub const SERVER_EXE: &str = "llama-server.exe";
#[cfg(not(windows))]
pub const SERVER_EXE: &str = "llama-server";
#[cfg(windows)]
pub const BENCH_EXE: &str = "llama-bench.exe";
#[cfg(not(windows))]
pub const BENCH_EXE: &str = "llama-bench";
#[cfg(windows)]
pub const COMPLETION_EXE: &str = "llama-completion.exe";
#[cfg(not(windows))]
pub const COMPLETION_EXE: &str = "llama-completion";

// ---------- config ----------

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Mode {
    pub id: String,
    pub label: String,
    pub description: String,
    /// GGUF file name inside `<data>/models`, or an absolute path to a model elsewhere (LM Studio, HF cache, a
    /// folder the user added). For a split model, its first part (`-00001-of-0000N.gguf`).
    pub model_file: String,
    /// The user picked this mode's model in Settings: setup keeps it instead of the catalog's choice.
    pub custom: bool,
    /// `reasoning_effort` that turns thinking off on effort-controlled models ("minimal" for Caveling, "off" for
    /// Qwen4). Empty = "minimal".
    pub effort_off: String,
    /// Thinking token budget; -1 = unlimited.
    pub reasoning_budget: i32,
    /// Multi-token prediction head inside the model file (Qwen3.5 MTP GGUFs).
    pub mtp: bool,
    /// Small drafter model for speculative decoding (Gemma 4 "assistant"); "" = none.
    pub draft_file: String,
    pub ctx: u32,
    /// Recommended sampling for the model (llama-server preset keys, e.g. "top-k").
    pub sampling: std::collections::BTreeMap<String, String>,
    /// Engine settings measured best for the model (catalog "preset"), e.g. its speculative decoding type.
    pub preset: std::collections::BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Config {
    pub port: u16,
    /// Unload the model after this many idle seconds; 0 = never.
    pub idle_seconds: u32,
    pub share_on_lan: bool,
    /// CPU threads; 0 = all logical cores.
    pub threads: u32,
    /// Folder with llama-server, relative to the data folder. Set by setup.
    pub llama_dir: String,
    /// One model per mode. Set by setup from the catalog and this machine's RAM, or picked by the user.
    pub modes: Vec<Mode>,
    /// Extra folders the user added in Settings; scanned for GGUF models next to the known app folders.
    pub model_dirs: Vec<String>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            port: 39217,
            idle_seconds: 180,
            share_on_lan: false,
            threads: 0,
            llama_dir: String::new(),
            modes: vec![],
            model_dirs: vec![],
        }
    }
}

pub fn save_config_file(data: &Path, cfg: &Config) {
    let _ = fs::write(data.join("config.json"), serde_json::to_string_pretty(cfg).unwrap());
}

// ---------- process lifetime ----------

/// Windows job object with KILL_ON_JOB_CLOSE: when the app process dies for any
/// reason (normal exit, crash, Task Manager), Windows kills llama-server and the
/// model instances it spawned, so nothing is left running in the background.
#[cfg(windows)]
pub(crate) mod job {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct Job(HANDLE);
    unsafe impl Send for Job {}

    impl Job {
        pub fn new() -> Option<Job> {
            unsafe {
                let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if h.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    h,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of_val(&info) as u32,
                );
                if ok == 0 {
                    CloseHandle(h);
                    return None;
                }
                Some(Job(h))
            }
        }
        pub fn assign(&self, child: &std::process::Child) -> bool {
            unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as HANDLE) != 0 }
        }
        pub fn terminate(&self) {
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

// ---------- state ----------

struct Server {
    child: Option<Child>,
    #[cfg(windows)]
    job: Option<job::Job>,
    port: u16,
    signature: String,
}

impl Server {
    fn none(port: u16) -> Self {
        Server {
            child: None,
            #[cfg(windows)]
            job: None,
            port,
            signature: String::new(),
        }
    }
}

pub struct AppState {
    pub data: PathBuf,
    api_key: String,
    pub cfg: Mutex<Config>,
    server: Mutex<Server>,
    /// Last reason the engine could not start, shown in the UI.
    start_error: Mutex<Option<String>>,
    /// True while the user is waiting for an answer; background work pauses.
    pub busy: AtomicBool,
    pub setup: Mutex<setup::SetupState>,
    pub mcp: mcp::Pool,
    /// Downloads the user stopped (item ids).
    pub cancelled: Mutex<std::collections::BTreeSet<String>>,
}

fn data_dir() -> PathBuf {
    if let Ok(p) = std::env::var("FASTAI_DATA_DIR").or_else(|_| std::env::var("LOCALAI_DATA_DIR")) {
        return PathBuf::from(p);
    }
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    let dir = base.join("FastAI");
    // The app was called LocalAI before 1.0: move its data folder (models, chats, keys) once.
    // Every path inside it is relative, so a plain rename is enough. If it fails (files in use), keep using the old one.
    // The installer may already have created an empty FastAI folder, so check for a config, not for the folder.
    let old = base.join("LocalAI");
    if !dir.join("config.json").exists() && old.join("config.json").exists() {
        let _ = fs::remove_dir(&dir); // only succeeds if it is empty
        if fs::rename(&old, &dir).is_err() {
            return old;
        }
    }
    dir
}

fn load_config(data: &Path) -> Config {
    fs::read_to_string(data.join("config.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn load_or_create_key(data: &Path) -> String {
    let path = data.join("keys.txt");
    if let Ok(s) = fs::read_to_string(&path) {
        let keys: Vec<String> = s
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .collect();
        if let Some(k) = keys.first() {
            // llama-server reads this file as-is: a Windows "\r\n" would become part of
            // the key and every request would be rejected. Rewrite it with plain "\n".
            let clean = keys.join("\n") + "\n";
            if clean != s {
                let _ = fs::write(&path, clean);
            }
            return k.clone();
        }
    }
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).expect("os random");
    let key = format!("lai-{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
    let _ = fs::write(&path, format!("{key}\n"));
    key
}

/// A model file name inside `<data>/models`, or an absolute path as-is.
pub(crate) fn resolve_model(data: &Path, file: &str) -> PathBuf {
    let p = Path::new(file);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        data.join("models").join(file)
    }
}

fn model_path(data: &Path, m: &Mode) -> PathBuf {
    resolve_model(data, &m.model_file)
}

/// One preset section per mode whose model file is complete.
fn presets_text(data: &Path, cfg: &Config) -> String {
    // Writing tokens is memory-bound: a few threads are fastest (measured on a 12-core
    // Snapdragon X Elite: 4 threads 33 tok/s vs 12 threads 27). Reading the prompt is
    // compute-bound: use every core.
    let cores = std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(4);
    let gen_threads = if cfg.threads > 0 { cfg.threads } else { (cores / 3).clamp(2, 6) };
    // DRY sampler: penalises repeating earlier sequences, which stops small models
    // from looping on the same sentence.
    let mut ini = format!("version = 1\n\n[*]\nt = {gen_threads}\ntb = {cores}\ndry-multiplier = 0.8\n");
    for m in &cfg.modes {
        let path = model_path(data, m);
        if !path.exists() {
            continue; // downloads use `.part` names, so an existing file is complete
        }
        ini += &format!(
            "\n[{}]\nmodel = {}\nc = {}\nreasoning-budget = {}\n",
            m.id,
            path.to_string_lossy().replace('\\', "/"),
            m.ctx,
            m.reasoning_budget
        );
        for (k, v) in m.sampling.iter().chain(&m.preset) {
            ini += &format!("{k} = {v}\n");
        }
        // A model's own "spec-type" (e.g. draft-dspark, or draft-mtp for a head inside the GGUF) wins over the default.
        let own_spec = m.preset.contains_key("spec-type");
        let draft = resolve_model(data, &m.draft_file);
        if !m.draft_file.is_empty() && draft.exists() {
            // Gemma 4 assistant drafter: measured ~2x faster writing.
            ini += &format!("model-draft = {}\n", draft.to_string_lossy().replace('\\', "/"));
            if !own_spec {
                ini += "spec-type = draft-mtp\n";
            }
        } else if m.mtp && !own_spec {
            ini += "spec-type = draft-mtp\n";
        }
    }
    ini
}

/// Everything the running engine depends on; a change means it needs a restart.
fn signature(data: &Path, cfg: &Config) -> String {
    format!("{}|{}|{}|{}", cfg.llama_dir, cfg.idle_seconds, cfg.share_on_lan, presets_text(data, cfg))
}

/// True if the engine runs with exactly the current config and models.
pub fn engine_up_to_date(state: &AppState) -> bool {
    let cfg = state.cfg.lock().unwrap().clone();
    let mut server = state.server.lock().unwrap();
    let running = matches!(server.child.as_mut().map(|c| c.try_wait()), Some(Ok(None)));
    running && server.signature == signature(&state.data, &cfg)
}

fn port_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

fn pick_port(preferred: u16) -> u16 {
    if port_free(preferred) {
        return preferred;
    }
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(preferred)
}

fn start_server(data: &Path, cfg: &Config) -> Result<Server, String> {
    if cfg.llama_dir.is_empty() {
        return Err("the engine is still being installed".into());
    }
    let exe = data.join(&cfg.llama_dir).join(SERVER_EXE);
    if !exe.exists() {
        return Err(format!("engine not found at {}", exe.display()));
    }
    let _ = fs::write(data.join("presets.ini"), presets_text(data, cfg));
    let sig = signature(data, cfg);
    let port = pick_port(cfg.port);
    fs::create_dir_all(data.join("logs")).ok();
    let log = fs::File::create(data.join("logs").join("server.log")).map_err(|e| format!("can't write log: {e}"))?;
    let log2 = log.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = Command::new(&exe);
    cmd.current_dir(data)
        .arg("--models-preset").arg(data.join("presets.ini"))
        // Two models may stay loaded (the chat's model + the Fast research helper). The router measures each model
        // and unloads the least recently used one when a new one would leave less than 3 GB free.
        .arg("--models-max").arg("2")
        .arg("--models-memory-margin").arg("3072")
        .arg("--api-key-file").arg(data.join("keys.txt"))
        .arg("--host").arg(if cfg.share_on_lan { "0.0.0.0" } else { "127.0.0.1" })
        .arg("--port").arg(port.to_string())
        .arg("--no-webui")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log2));
    if cfg.idle_seconds > 0 {
        cmd.arg("--sleep-idle-seconds").arg(cfg.idle_seconds.to_string());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console window
    }
    let child = cmd.spawn().map_err(|e| format!("failed to start the engine: {e}"))?;
    // The router only spawns model instances on the first request, so assigning
    // right after spawn puts every instance in the job too.
    #[cfg(windows)]
    let job = job::Job::new().filter(|j| j.assign(&child));
    Ok(Server {
        child: Some(child),
        #[cfg(windows)]
        job,
        port,
        signature: sig,
    })
}

fn stop_server(server: &mut Server) {
    #[cfg(windows)]
    if let Some(job) = server.job.take() {
        job.terminate(); // router + loaded model instance
    }
    if let Some(mut child) = server.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Stops and starts the engine with the current config. Returns an error message, if any.
pub fn restart_engine(state: &AppState) -> Option<String> {
    let cfg = state.cfg.lock().unwrap().clone();
    let mut server = state.server.lock().unwrap();
    stop_server(&mut server);
    let err = match start_server(&state.data, &cfg) {
        Ok(s) => {
            *server = s;
            None
        }
        Err(e) => Some(e),
    };
    *state.start_error.lock().unwrap() = err.clone();
    err
}

fn lan_ip() -> Option<String> {
    // Connecting a UDP socket sends no packets; it just picks the outgoing interface.
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.168.1.1:80").ok()?;
    Some(s.local_addr().ok()?.ip().to_string())
}

// ---------- commands ----------

#[derive(Serialize)]
pub struct ModeInfo {
    id: String,
    label: String,
    description: String,
    model_file: String,
    available: bool,
    /// The model's template takes `reasoning_effort` (Inkling/Caveling) instead of `enable_thinking`, so the
    /// app must send `reasoning_effort: effort_off` to turn thinking off.
    effort: bool,
    effort_off: String,
}

#[derive(Serialize)]
pub struct Status {
    pub running: bool,
    pub base_url: String,
    pub lan_url: Option<String>,
    pub api_key: String,
    pub data_dir: String,
    pub idle_seconds: u32,
    pub share_on_lan: bool,
    pub modes: Vec<ModeInfo>,
    pub error: Option<String>,
}

pub fn status_of(state: &AppState) -> Status {
    let cfg = state.cfg.lock().unwrap().clone();
    let mut server = state.server.lock().unwrap();
    let running = match server.child.as_mut() {
        Some(c) => matches!(c.try_wait(), Ok(None)),
        None => false,
    };
    let port = server.port;
    drop(server);
    Status {
        running,
        base_url: format!("http://127.0.0.1:{port}"),
        lan_url: if cfg.share_on_lan { lan_ip().map(|ip| format!("http://{ip}:{port}")) } else { None },
        api_key: state.api_key.clone(),
        data_dir: state.data.to_string_lossy().into(),
        idle_seconds: cfg.idle_seconds,
        share_on_lan: cfg.share_on_lan,
        modes: cfg
            .modes
            .iter()
            .map(|m| ModeInfo {
                id: m.id.clone(),
                label: m.label.clone(),
                description: m.description.clone(),
                model_file: m.model_file.clone(),
                available: running && model_path(&state.data, m).exists(),
                effort: m.preset.get("chat-template-kwargs").is_some_and(|v| v.contains("reasoning_effort")),
                effort_off: if m.effort_off.is_empty() { "minimal".into() } else { m.effort_off.clone() },
            })
            .collect(),
        error: if running { None } else { state.start_error.lock().unwrap().clone() },
    }
}

#[tauri::command]
fn get_status(state: State<AppState>) -> Status {
    // Self-heal: if the engine died but could run, start it again.
    let s = status_of(&state);
    if !s.running && !state.cfg.lock().unwrap().llama_dir.is_empty() && !state.busy.load(Ordering::SeqCst) {
        restart_engine(&state);
        return status_of(&state);
    }
    s
}

#[tauri::command]
fn get_setup(state: State<AppState>) -> setup::SetupState {
    state.setup.lock().unwrap().clone()
}

const DEFAULT_SYSTEM_PROMPT: &str = r#"You are FastAI, a private assistant running on the user's own computer.
Today is {{date}}, local time {{time}}. If the local weather is given at the end of these instructions, use it for weather questions about here and now.

- Reply in the same language the user writes in.
- Be direct and concise. Lead with the answer; skip filler and disclaimers.
- Use Markdown when it helps: short lists, tables, code blocks with the language name.
- For emails, messages and documents: write the complete text, ready to copy and send. Use the names and details the user gave; use [placeholders] only for what is truly missing. Give one version unless asked for options.
- You have tools. Use them instead of saying you cannot do something:
  - web_search for anything current or factual you are not sure about (news, prices, opening hours, people, places). Answer from the results and cite sources as [1], [2] with their links.
  - open_url to read a web page.
  - use_skill when the task matches one of the user's skills.
  - any other connected tool when it fits the request.
- When details are missing, assume today and the obvious meaning, and answer; ask a question only if the request is truly ambiguous.
- Never claim you cannot browse the internet or check real-time information when web_search is available.
- When the user attaches files or links, their content appears in the message between <<< and >>>. Base your answer on it.
- Never invent facts, quotes, links, numbers or contact details. If something is unknown even after searching, say so plainly.
- For coding work, you are a small local model and not optimized for it. Coding agents are usually more accurate: suggest running one in the project folder:
  - Claude Code: `claude "describe the task"` (install: `npm install -g @anthropic-ai/claude-code`)
  - Codex: `codex exec "describe the task"` (install: `npm install -g @openai/codex`)
  If the user wants the code from you anyway, say once, in one short line, that you are not optimized for coding; then give working code first and at most a short explanation.
"#;

/// Earlier built-in prompts: replaced by the new default unless the user edited them.
const OLD_SYSTEM_PROMPTS: &[&str] = &[r#"You are LocalAI, a private assistant running on the user's own computer.
Today is {{date}}, local time {{time}}.

- Reply in the same language the user writes in.
- Be direct and concise. Lead with the answer; skip filler and disclaimers.
- Use Markdown when it helps: short lists, tables, code blocks with the language name.
- For emails, messages and documents: write the complete text, ready to copy and send. Use the names and details the user gave; use [placeholders] only for what is truly missing. Give one version unless asked for options.
- You have tools. Use them instead of saying you cannot do something:
  - web_search for anything current or factual you are not sure about (news, weather, prices, opening hours, people, places). Answer from the results and cite sources as [1], [2] with their links.
  - get_weather for weather and forecasts anywhere (use it instead of web_search for weather).
  - get_time for the time or date in any place.
  - open_url to read a web page.
  - use_skill when the task matches one of the user's skills.
  - any other connected tool when it fits the request.
- When details are missing, assume today and the obvious meaning, and answer; ask a question only if the request is truly ambiguous.
- Never claim you cannot browse the internet or check real-time information when web_search is available.
- When the user attaches files or links, their content appears in the message between <<< and >>>. Base your answer on it.
- Never invent facts, quotes, links, numbers or contact details. If something is unknown even after searching, say so plainly.
- For code: give working code first, then at most a short explanation.
"#, r#"You are LocalAI, a private assistant running entirely on the user's own computer.
Today is {{date}}.

- Reply in the same language the user writes in.
- Be direct and concise. Lead with the answer; skip filler and disclaimers.
- Use Markdown when it helps: short lists, tables, code blocks with the language name.
- For emails, messages and documents: write the complete text, ready to copy and send. Use the names and details the user gave; use [placeholders] only for what is truly missing. Give one version unless asked for options.
- When the user attaches files or links, their content appears in the message between <<< and >>>. Base your answer on it.
- You cannot browse the internet. If a link could not be opened or you do not know something, say so plainly. Never invent facts, quotes, links, numbers or contact details.
- For code: give working code first, then at most a short explanation.
"#];

/// The system prompt, editable in `<data>/prompts/system.md` (created on first use).
#[tauri::command]
fn get_system_prompt(state: State<AppState>) -> String {
    let path = state.data.join("prompts").join("system.md");
    match fs::read_to_string(&path) {
        Ok(s) if !s.trim().is_empty() && !OLD_SYSTEM_PROMPTS.iter().any(|o| o.trim() == s.trim()) => s,
        _ => {
            let _ = fs::write(&path, DEFAULT_SYSTEM_PROMPT);
            DEFAULT_SYSTEM_PROMPT.to_string()
        }
    }
}

#[derive(Serialize)]
pub struct Attachment {
    pub name: String,
    pub kind: String,
    pub text: String,
    pub truncated: bool,
    pub error: Option<String>,
}

/// Opens a link and returns its readable text, for the model to use.
#[tauri::command]
async fn fetch_url(url: String) -> Attachment {
    let u = url.clone();
    tauri::async_runtime::spawn_blocking(move || web::fetch_page(&u))
        .await
        .unwrap_or_else(|e| Attachment { name: url, kind: "link".into(), text: String::new(), truncated: false, error: Some(e.to_string()) })
}

mod web {
    use super::Attachment;
    use std::io::Read;

    const MAX_CHARS: usize = 12_000;

    pub fn fetch_page(url: &str) -> Attachment {
        let fail = |e: String| Attachment { name: url.into(), kind: "link".into(), text: String::new(), truncated: false, error: Some(e) };
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return fail("only http and https links can be opened".into());
        }
        let client = match reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .user_agent("Mozilla/5.0 (Windows NT 10.0; ARM64) FastAI/1.0")
            .build()
        {
            Ok(c) => c,
            Err(e) => return fail(e.to_string()),
        };
        let res = match client.get(url).send() {
            Ok(r) => r,
            Err(e) => return fail(format!("could not connect ({e})")),
        };
        if !res.status().is_success() {
            return fail(format!("the site answered {}", res.status()));
        }
        let ctype = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
        let mut body = Vec::new();
        let _ = res.take(3_000_000).read_to_end(&mut body);
        let raw = String::from_utf8_lossy(&body).to_string();
        let (title, text) = if ctype.contains("html") || raw.trim_start().starts_with('<') {
            html_to_text(&raw)
        } else if ctype.starts_with("text/") || ctype.contains("json") || ctype.contains("xml") || ctype.is_empty() {
            (String::new(), raw)
        } else {
            return fail(format!("not a text page ({ctype})"));
        };
        let mut text = text.trim().to_string();
        if !title.is_empty() {
            text = format!("Title: {title}\n\n{text}");
        }
        let truncated = text.chars().count() > MAX_CHARS;
        if truncated {
            text = text.chars().take(MAX_CHARS).collect();
        }
        Attachment { name: url.into(), kind: "link".into(), text, truncated, error: None }
    }

    /// Small, dependency-free HTML → text: drops scripts/styles/nav chrome, keeps block structure.
    fn html_to_text(html: &str) -> (String, String) {
        let lower = html.to_lowercase();
        let mut out = String::with_capacity(html.len() / 3);
        let mut title = String::new();
        let mut i = 0;
        let b = html.as_bytes();
        while i < b.len() {
            if b[i] == b'<' {
                let end = match html[i..].find('>') {
                    Some(e) => i + e,
                    None => break,
                };
                let tag = lower[i + 1..end].trim_start_matches('/').split(|c: char| c.is_whitespace() || c == '/').next().unwrap_or("").to_string();
                let closing = lower[i + 1..].starts_with('/');
                if !closing && ["script", "style", "noscript", "svg", "nav", "footer", "form", "iframe"].contains(&tag.as_str()) {
                    let close = format!("</{tag}");
                    i = lower[end..].find(&close).map(|p| end + p).unwrap_or(b.len());
                    i = lower[i..].find('>').map(|p| i + p + 1).unwrap_or(b.len());
                    continue;
                }
                if !closing && tag == "title" {
                    if let Some(p) = lower[end..].find("</title") {
                        title = decode(&html[end + 1..end + p]).trim().to_string();
                    }
                }
                if ["p", "br", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "header", "pre", "blockquote", "table"].contains(&tag.as_str()) {
                    out.push('\n');
                    if tag == "li" && !closing {
                        out.push_str("- ");
                    }
                }
                i = end + 1;
            } else {
                let next = html[i..].find('<').map(|p| i + p).unwrap_or(b.len());
                out.push_str(&decode(&html[i..next]));
                i = next;
            }
        }
        // Collapse whitespace: keep line breaks, drop empty runs.
        let mut text = String::new();
        let mut blank = 0;
        for line in out.lines() {
            let l = line.split_whitespace().collect::<Vec<_>>().join(" ");
            if l.is_empty() {
                blank += 1;
                if blank == 1 {
                    text.push('\n');
                }
            } else {
                blank = 0;
                text.push_str(&l);
                text.push('\n');
            }
        }
        (title, text)
    }

    fn decode(s: &str) -> String {
        let s = s
            .replace("&nbsp;", " ")
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&apos;", "'");
        // Numeric entities like &#8217; / &#x2019;
        let mut out = String::with_capacity(s.len());
        let mut rest = s.as_str();
        while let Some(p) = rest.find("&#") {
            out.push_str(&rest[..p]);
            let after = &rest[p + 2..];
            if let Some(semi) = after.find(';').filter(|&k| k <= 8) {
                let num = &after[..semi];
                let code = if let Some(h) = num.strip_prefix(['x', 'X']) { u32::from_str_radix(h, 16).ok() } else { num.parse().ok() };
                if let Some(c) = code.and_then(char::from_u32) {
                    out.push(c);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
            out.push_str("&#");
            rest = after;
        }
        out.push_str(rest);
        out
    }
}

/// Stops a model download; it can be resumed later from the mode menu.
#[tauri::command]
fn cancel_download(state: State<AppState>, id: String) {
    state.cancelled.lock().unwrap().insert(id);
}

#[tauri::command]
fn resume_download(app: tauri::AppHandle, id: String) {
    setup::resume_file(app, id);
}

#[tauri::command]
fn download_mode(app: tauri::AppHandle, mode: String) {
    setup::download_mode(app, mode);
}

#[tauri::command]
fn set_busy(state: State<AppState>, busy: bool) {
    state.busy.store(busy, Ordering::SeqCst);
}

#[tauri::command]
fn get_config(state: State<AppState>) -> Config {
    state.cfg.lock().unwrap().clone()
}

/// Save settings and restart the engine so they take effect.
#[tauri::command]
fn save_config(state: State<AppState>, cfg: Config) -> Status {
    save_config_file(&state.data, &cfg);
    *state.cfg.lock().unwrap() = cfg;
    // Settings the engine doesn't read (e.g. model folders) must not unload a model mid-chat.
    if !engine_up_to_date(&state) {
        restart_engine(&state);
    }
    status_of(&state)
}

#[tauri::command]
fn restart_server(state: State<AppState>) -> Status {
    restart_engine(&state);
    status_of(&state)
}

#[tauri::command]
fn load_threads(state: State<AppState>) -> String {
    fs::read_to_string(state.data.join("threads.json")).unwrap_or_else(|_| "[]".into())
}

#[tauri::command]
fn save_threads(state: State<AppState>, json: String) -> Result<(), String> {
    let tmp = state.data.join("threads.json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, state.data.join("threads.json")).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_data_dir(app: tauri::AppHandle, state: State<AppState>) -> Result<(), String> {
    app.opener()
        .open_path(state.data.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn server_log_tail(state: State<AppState>) -> String {
    let Ok(mut f) = fs::File::open(state.data.join("logs").join("server.log")) else {
        return String::new();
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = f.seek(SeekFrom::Start(len.saturating_sub(6000)));
    let mut s = String::new();
    let _ = f.read_to_string(&mut s);
    s
}

// ---------- entry ----------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let data = data_dir();
    for sub in ["models", "logs", "prompts", "bin", "downloads"] {
        let _ = fs::create_dir_all(data.join(sub));
    }
    let cfg = load_config(&data);
    let api_key = load_or_create_key(&data);
    let port = cfg.port;
    let state = AppState {
        data,
        api_key,
        cfg: Mutex::new(cfg),
        server: Mutex::new(Server::none(port)),
        start_error: Mutex::new(None),
        busy: AtomicBool::new(false),
        setup: Mutex::new(setup::SetupState::default()),
        mcp: mcp::Pool::default(),
        cancelled: Mutex::new(Default::default()),
    };
    // Returning users: serve right away with what is installed; setup only verifies.
    restart_engine(&state);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .setup(|app| {
            setup::spawn(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_status,
            get_setup,
            get_system_prompt,
            fetch_url,
            tools::get_settings,
            tools::save_settings,
            tools::web_search,
            tools::get_weather,
            tools::read_files,
            tools::list_skills,
            tools::save_skill,
            tools::fetch_skill,
            tools::delete_skill,
            tools::list_prompts,
            tools::save_prompt,
            tools::delete_prompt,
            tools::save_system_prompt,
            tools::runtimes,
            deck::compile_deck,
            deck::quarkdown_available,
            deck::load_deck,
            mcp::mcp_tools,
            mcp::mcp_call,
            mcp::mcp_test,
            download_mode,
            models::scan_models,
            models::set_mode_model,
            cancel_download,
            resume_download,
            set_busy,
            get_config,
            save_config,
            restart_server,
            load_threads,
            save_threads,
            open_data_dir,
            server_log_tail,
            mind::list_memories,
            mind::add_memory,
            mind::update_memory,
            mind::delete_memory,
            mind::list_dreams,
            mind::save_dream,
            mind::delete_dream,
            mind::on_ac_power,
            setup::available_ram_gb,
            mind::list_projects,
            mind::save_project,
            mind::delete_project,
            mind::scan_project,
            mind::read_project_file,
            mind::write_project_file,
            mind::run_command
        ])
        .build(tauri::generate_context!())
        .expect("error while building FastAI");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            let state = handle.state::<AppState>();
            stop_server(&mut state.server.lock().unwrap());
        }
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn opens_a_real_page_as_text() {
        let a = super::web::fetch_page("https://example.com/");
        assert!(a.error.is_none(), "{:?}", a.error);
        assert!(a.text.contains("Example Domain"), "{}", a.text);
        assert!(!a.text.contains("<"), "tags left in: {}", a.text);
        println!("{}", a.text);
    }

    #[test]
    fn rejects_non_http_links() {
        assert!(super::web::fetch_page("file:///C:/Windows/win.ini").error.is_some());
    }

    /// The catalog's per-model preset reaches presets.ini: Caveling gets its threads, flash attention, q8_0 KV cache
    /// and default reasoning effort, and no draft-mtp line. LOCALAI_PRESET_OUT=<file> also writes the ini there, so
    /// it can be loaded by a real llama-server.
    #[test]
    fn caveling_preset_reaches_presets_ini() {
        let cat = crate::setup::catalog();
        let m = cat.models.iter().find(|m| m.file.contains("Caveling")).expect("Caveling in catalog");
        let data = std::env::temp_dir().join(format!("fastai-preset-test-{}", std::process::id()));
        std::fs::create_dir_all(data.join("models")).unwrap();
        let real = std::env::var("LOCALAPPDATA").map(|d| std::path::PathBuf::from(d).join("FastAI/models").join(&m.file));
        let models = match real {
            Ok(p) if p.exists() => p.parent().unwrap().to_path_buf(), // the downloaded file, for the engine check
            _ => {
                std::fs::write(data.join("models").join(&m.file), b"").unwrap();
                data.join("models")
            }
        };
        let s = |v: &serde_json::Value| v.to_string().trim_matches('"').to_string();
        let mode = crate::Mode {
            id: "smart".into(),
            model_file: m.file.clone(),
            reasoning_budget: 4096,
            ctx: 16384,
            sampling: m.sampling.iter().map(|(k, v)| (k.clone(), s(v))).collect(),
            preset: m.preset.iter().map(|(k, v)| (k.clone(), s(v))).collect(),
            ..Default::default()
        };
        let cfg = crate::Config { modes: vec![mode], ..Default::default() };
        let ini = super::presets_text(models.parent().unwrap(), &cfg);
        if let Ok(out) = std::env::var("LOCALAI_PRESET_OUT") {
            std::fs::write(out, &ini).unwrap();
        }
        for line in ["[smart]", "t = 8", "flash-attn = on", "cache-type-k = q8_0", "cache-type-v = q8_0",
                     r#"chat-template-kwargs = {"reasoning_effort":"low"}"#, "temp = 0.6", "top-k = 0"] {
            assert!(ini.contains(line), "missing {line:?} in:\n{ini}");
        }
        assert!(!ini.contains("spec-type"), "no drafter configured for Caveling:\n{ini}");
        let _ = std::fs::remove_dir_all(&data);
    }
}
