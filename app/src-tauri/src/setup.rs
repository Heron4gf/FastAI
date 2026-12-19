//! First-run setup: pick what this machine can run, download it, verify it, start serving.
//!
//! Order of work (one background thread, the user is never blocked):
//! 1. probe hardware → plan (llama.cpp build + one model per mode, from catalog.json)
//! 2. download the CPU engine and the smallest planned model in parallel
//! 3. start serving as soon as both are ready, then fetch the bigger models one by one
//! 4. after each model: restart the engine when the user isn't waiting, run a 10-question check
//! 5. if a GPU (Vulkan) build exists, benchmark it against CPU and keep the faster one
//!
//! Every file is downloaded to `<name>.part` (resumable) and only renamed after its
//! SHA-256 matches, so a file with its final name is always complete.

use crate::AppState;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::Ordering,
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};

// ---------- catalog ----------

#[derive(Deserialize, Clone)]
pub struct Build {
    pub id: String,
    pub os: String,
    pub arch: String,
    pub backend: String,
    pub requires: Option<String>,
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Deserialize, Clone)]
pub struct ModelEntry {
    pub file: String,
    pub label: String,
    pub url: String,
    pub sha256: String,
    pub size: u64,
    /// Writing speed relative to Gemma 4 E2B with its drafter. Used to predict speed on this PC.
    #[serde(default = "one")]
    pub rel_speed: f64,
    /// Optional drafter for speculative decoding, downloaded right after the model.
    #[serde(default)]
    pub draft: Option<DraftEntry>,
    /// Engine settings measured best for this model on its own (llama-server preset keys), e.g.
    /// {"spec-type": "draft-dspark", "spec-draft-n-max": 2}. A "spec-type" here replaces the draft-mtp default.
    #[serde(default)]
    pub preset: BTreeMap<String, serde_json::Value>,
    /// Recommended sampling (llama-server preset keys), e.g. {"temp": 1.0, "top-k": 64}.
    #[serde(default)]
    pub sampling: BTreeMap<String, serde_json::Value>,
    /// `reasoning_effort` that turns thinking off, for effort-controlled models ("" = "minimal").
    #[serde(default)]
    pub effort_off: String,
    /// Further files of a split model (`-00002-of-0000N.gguf` …), in order. `file` is the first part: llama.cpp
    /// finds the others next to it. Downloaded and verified like `file`, under the same progress item.
    #[serde(default)]
    pub parts: Vec<DraftEntry>,
}

impl ModelEntry {
    /// Bytes on disk, every part together.
    pub fn total_size(&self) -> u64 {
        self.size + self.parts.iter().map(|p| p.size).sum::<u64>()
    }
}

/// The config entry for `mode` running catalog model `m`. `budget` is the user's thinking budget, if already set.
pub(crate) fn mode_for(mode: &ModeEntry, m: &ModelEntry, budget: Option<i32>) -> crate::Mode {
    let s = |v: &serde_json::Value| v.to_string().trim_matches('"').to_string();
    crate::Mode {
        id: mode.id.clone(),
        label: mode.label.clone(),
        description: mode.description.clone(),
        model_file: m.file.clone(),
        custom: false,
        effort_off: m.effort_off.clone(),
        reasoning_budget: budget.unwrap_or(mode.reasoning_budget),
        mtp: false,
        draft_file: m.draft.as_ref().map(|d| d.file.clone()).unwrap_or_default(),
        ctx: mode.ctx,
        sampling: m.sampling.iter().map(|(k, v)| (k.clone(), s(v))).collect(),
        preset: m.preset.iter().map(|(k, v)| (k.clone(), s(v))).collect(),
    }
}

#[derive(Deserialize, Clone)]
pub struct DraftEntry {
    pub file: String,
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

fn one() -> f64 {
    1.0
}

/// Models predicted to write slower than this are not downloaded automatically.
pub const MIN_TOK_S: f64 = 30.0;

#[derive(Deserialize, Clone)]
pub struct Candidate {
    pub file: String,
    pub min_ram_gb: f64,
}

#[derive(Deserialize, Clone)]
pub struct ModeEntry {
    pub id: String,
    pub label: String,
    pub description: String,
    pub reasoning_budget: i32,
    pub ctx: u32,
    pub candidates: Vec<Candidate>,
    /// False for big models: downloaded only when the user asks for that mode.
    #[serde(default = "yes")]
    pub auto_download: bool,
}

fn yes() -> bool {
    true
}

/// One model per mode: the first candidate this machine has enough RAM for.
pub(crate) fn make_plan(cat: &Catalog, hw: &Hardware) -> Vec<(ModeEntry, ModelEntry)> {
    let mut plan = Vec::new();
    for mode in &cat.modes {
        if let Some(c) = mode.candidates.iter().find(|c| hw.ram_gb + 0.5 >= c.min_ram_gb) {
            if let Some(m) = cat.models.iter().find(|m| m.file == c.file) {
                plan.push((mode.clone(), m.clone()));
            }
        }
    }
    plan
}

#[derive(Deserialize, Clone)]
pub struct LlamaCatalog {
    pub version: String,
    pub builds: Vec<Build>,
}

#[derive(Deserialize, Clone)]
pub struct Catalog {
    pub llama: LlamaCatalog,
    pub models: Vec<ModelEntry>,
    pub modes: Vec<ModeEntry>,
}

pub fn catalog() -> Catalog {
    serde_json::from_str(include_str!("../catalog.json")).expect("catalog.json is valid")
}

// ---------- hardware ----------

#[derive(Serialize, Clone, Default)]
pub struct Hardware {
    pub os: String,
    pub arch: String,
    pub ram_gb: f64,
    pub cpu_threads: u32,
    pub vulkan: bool,
}

pub fn probe() -> Hardware {
    Hardware {
        os: std::env::consts::OS.into(),
        arch: std::env::consts::ARCH.into(),
        ram_gb: total_ram_gb(),
        cpu_threads: thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(4),
        vulkan: has_vulkan(),
    }
}

#[cfg(windows)]
fn total_ram_gb() -> f64 {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    unsafe {
        let mut m: MEMORYSTATUSEX = std::mem::zeroed();
        m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut m) != 0 {
            return m.ullTotalPhys as f64 / 1_073_741_824.0;
        }
    }
    8.0
}

#[cfg(not(windows))]
fn total_ram_gb() -> f64 {
    8.0
}

/// RAM the system could hand out right now (free + standby cache), in GB. Decides whether the Fast research helper
/// can stay loaded next to the chat's model.
#[tauri::command]
pub fn available_ram_gb() -> f64 {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        let mut m: MEMORYSTATUSEX = std::mem::zeroed();
        m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut m) != 0 {
            return m.ullAvailPhys as f64 / 1_073_741_824.0;
        }
    }
    0.0
}

fn has_vulkan() -> bool {
    #[cfg(windows)]
    {
        let sys = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        return Path::new(&sys).join("System32").join("vulkan-1.dll").exists();
    }
    #[allow(unreachable_code)]
    false
}

// ---------- state shown in the UI ----------

#[derive(Serialize, Clone)]
pub struct Item {
    pub id: String,
    pub label: String,
    pub kind: String, // "engine" | "model"
    pub received: u64,
    pub total: u64,
    pub speed: f64, // bytes per second
    pub state: String, // queued | downloading | verifying | installing | done | error
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Default)]
pub struct EvalResult {
    pub model_file: String,
    pub backend: String,
    pub ok: bool,
    pub passed: u32,
    pub total: u32,
    pub tok_s: f64,
}

#[derive(Serialize, Clone, Default)]
pub struct SetupState {
    pub hardware: Hardware,
    pub items: Vec<Item>,
    /// Keyed by mode id.
    pub evals: BTreeMap<String, EvalResult>,
    pub backend: String,
    /// One short human sentence about what is happening right now.
    pub message: String,
    pub engine_ready: bool,
    /// Predicted writing speed per mode on this PC (from the first model's measured speed).
    pub estimates: BTreeMap<String, f64>,
}

/// Files whose SHA-256 has been checked, so we never hash them twice.
#[derive(Serialize, Deserialize, Default)]
struct Installed {
    verified: BTreeSet<String>,
    /// Benchmark winner, e.g. "win-arm64-cpu".
    best_build: Option<String>,
}

fn load_installed(data: &Path) -> Installed {
    fs::read_to_string(data.join("installed.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_installed(data: &Path, i: &Installed) {
    let _ = fs::write(data.join("installed.json"), serde_json::to_string_pretty(i).unwrap());
}

// ---------- helpers bound to the app ----------

struct Ctx {
    app: AppHandle,
    data: PathBuf,
}

impl Ctx {
    fn state(&self) -> tauri::State<'_, AppState> {
        self.app.state::<AppState>()
    }

    fn update(&self, f: impl FnOnce(&mut SetupState)) {
        let snapshot = {
            let st = self.state();
            let mut s = st.setup.lock().unwrap();
            f(&mut s);
            s.clone()
        };
        let _ = self.app.emit("setup", snapshot);
    }

    fn item(&self, id: &str, f: impl FnOnce(&mut Item)) {
        self.update(|s| {
            if let Some(it) = s.items.iter_mut().find(|i| i.id == id) {
                f(it);
            }
        });
    }

    fn message(&self, m: impl Into<String>) {
        let m = m.into();
        self.update(|s| s.message = m);
    }

    fn user_busy(&self) -> bool {
        self.state().busy.load(Ordering::SeqCst)
    }

    /// Background work yields while the user is waiting for an answer.
    fn wait_until_idle(&self) {
        while self.user_busy() {
            thread::sleep(Duration::from_millis(500));
        }
    }
}

/// Error text used when the user stops a download.
pub const CANCELLED: &str = "cancelled";

/// After a failed download: a stopped one becomes "optional" (resumable from the mode
/// menu, the .part file is kept); anything else is shown as an error.
fn download_failed(ctx: &Ctx, id: &str, e: String) {
    ctx.state().cancelled.lock().unwrap().remove(id);
    ctx.item(id, |it| {
        if e == CANCELLED {
            it.state = "optional".into();
            it.error = None;
            it.speed = 0.0;
        } else {
            it.state = "error".into();
            it.error = Some(e);
        }
    });
}

// ---------- entry ----------

pub fn spawn(app: AppHandle) {
    thread::spawn(move || {
        let data = app.state::<AppState>().data.clone();
        let ctx = Ctx { app, data };
        if let Err(e) = run(&ctx) {
            ctx.message(format!("Setup problem: {e}"));
        }
    });
}

fn run(ctx: &Ctx) -> Result<(), String> {
    let cat = catalog();
    let hw = probe();
    let mut installed = load_installed(&ctx.data);

    // ---- plan ----
    let builds: Vec<Build> = cat
        .llama
        .builds
        .iter()
        .filter(|b| b.os == hw.os && b.arch == hw.arch)
        .filter(|b| match b.requires.as_deref() {
            Some("vulkan") => hw.vulkan,
            _ => true,
        })
        .cloned()
        .collect();
    let cpu = builds
        .iter()
        .find(|b| b.backend == "cpu")
        .cloned()
        .ok_or_else(|| format!("no engine build for {} {}", hw.os, hw.arch))?;
    let gpu = builds.iter().find(|b| b.backend != "cpu").cloned();

    let plan = make_plan(&cat, &hw);
    remove_unused(ctx, &cat, &plan, &builds, &mut installed);
    // Big optional models (Smart) are only fetched on request, unless already on disk.
    let auto: BTreeSet<String> = plan
        .iter()
        .filter(|(md, m)| md.auto_download || ctx.data.join("models").join(&m.file).exists())
        .map(|(_, m)| m.file.clone())
        .collect();
    let mut models: Vec<ModelEntry> = Vec::new();
    let mut optional: Vec<ModelEntry> = Vec::new();
    for (_, m) in &plan {
        if models.iter().chain(optional.iter()).any(|x| x.file == m.file) {
            continue;
        }
        if auto.contains(&m.file) {
            models.push(m.clone());
        } else {
            optional.push(m.clone());
        }
    }
    models.sort_by_key(|m| m.size); // smallest first: the first answer arrives sooner

    // Modes in the config follow the plan (one model per mode), except modes whose model the user picked.
    {
        let st = ctx.state();
        let mut cfg = st.cfg.lock().unwrap();
        cfg.modes = plan
            .iter()
            .map(|(mode, m)| {
                let prev = cfg.modes.iter().find(|x| x.id == mode.id);
                match prev {
                    Some(p) if p.custom => p.clone(),
                    _ => mode_for(mode, m, prev.map(|x| x.reasoning_budget)),
                }
            })
            .collect();
        // A benchmark winner from an older engine version (build ids carry the version) no longer applies.
        if installed.best_build.as_ref().is_some_and(|b| !builds.iter().any(|x| &x.id == b)) {
            installed.best_build = None;
            save_installed(&ctx.data, &installed);
        }
        let best = installed.best_build.clone().unwrap_or(cpu.id.clone());
        cfg.llama_dir = format!("bin/{best}");
        crate::save_config_file(&ctx.data, &cfg);
    }

    let mut items = vec![Item {
        id: cpu.id.clone(),
        label: format!("Engine (llama.cpp {}, CPU)", cat.llama.version),
        kind: "engine".into(),
        received: 0,
        total: cpu.size,
        speed: 0.0,
        state: "queued".into(),
        error: None,
    }];
    for m in &models {
        let modes: Vec<String> = plan.iter().filter(|(_, x)| x.file == m.file).map(|(md, _)| md.label.clone()).collect();
        items.push(Item {
            id: m.file.clone(),
            label: format!("{} · {}", modes.join(", "), m.label),
            kind: "model".into(),
            received: 0,
            total: m.total_size(),
            speed: 0.0,
            state: "queued".into(),
            error: None,
        });
    }
    for m in &optional {
        let modes: Vec<String> = plan.iter().filter(|(_, x)| x.file == m.file).map(|(md, _)| md.label.clone()).collect();
        items.push(Item {
            id: m.file.clone(),
            label: format!("{} · {}", modes.join(", "), m.label),
            kind: "model".into(),
            received: 0,
            total: m.total_size(),
            speed: 0.0,
            state: "optional".into(),
            error: None,
        });
    }
    ctx.update(|s| {
        s.hardware = hw.clone();
        s.items = items;
        s.backend = "cpu".into();
        s.message = "Getting things ready".into();
    });

    // ---- engine + smallest model, in parallel ----
    let first = models.first().cloned();
    let engine_ok = thread::scope(|sc| {
        let engine = sc.spawn(|| ensure_build(ctx, &cpu));
        let mut inst2 = load_installed(&ctx.data);
        if let Some(m) = &first {
            if let Err(e) = ensure_model(ctx, m, &mut inst2) {
                download_failed(ctx, &m.file, e);
            }
        }
        engine.join().unwrap_or_else(|_| Err("engine thread crashed".into()))
    });
    installed = load_installed(&ctx.data);
    if let Err(e) = engine_ok {
        ctx.item(&cpu.id, |it| {
            it.state = "error".into();
            it.error = Some(e.clone());
        });
        return Err(e);
    }
    mark_verified(ctx, &mut installed, &cpu.id);

    // If the chosen build isn't installed (e.g. GPU build removed), fall back to CPU.
    {
        let st = ctx.state();
        let mut cfg = st.cfg.lock().unwrap();
        if !ctx.data.join(&cfg.llama_dir).join(crate::SERVER_EXE).exists() {
            cfg.llama_dir = format!("bin/{}", cpu.id);
            crate::save_config_file(&ctx.data, &cfg);
        }
    }
    restart_when_idle(ctx);
    ctx.update(|s| s.engine_ready = true);

    // ---- check the first model right away, and predict the others' speed ----
    let mut base: Option<f64> = None; // tok/s this PC would get with rel_speed 1.0
    if let Some(m) = &first {
        if ctx.data.join("models").join(&m.file).exists() {
            let tps = evaluate(ctx, &plan, m);
            if tps > 0.0 {
                base = Some(tps / m.rel_speed);
            }
        }
    }
    if let Some(b) = base {
        let est: BTreeMap<String, f64> = plan.iter().map(|(md, m)| (md.id.clone(), b * m.rel_speed)).collect();
        ctx.update(|s| s.estimates = est);
    }

    // ---- remaining models, one at a time ----
    for m in models.iter().skip(1) {
        // Don't spend bandwidth and disk on a model this PC would run too slowly.
        if let Some(b) = base {
            if b * m.rel_speed < MIN_TOK_S && !ctx.data.join("models").join(&m.file).exists() {
                ctx.item(&m.file, |it| it.state = "optional".into());
                continue;
            }
        }
        if ctx.state().cancelled.lock().unwrap().contains(&m.file) {
            download_failed(ctx, &m.file, CANCELLED.into()); // stopped while still queued
            continue;
        }
        ctx.message(format!("Downloading {} in the background", m.label));
        match ensure_model(ctx, m, &mut installed) {
            Ok(()) => {
                restart_when_idle(ctx);
                evaluate(ctx, &plan, m);
            }
            Err(e) => download_failed(ctx, &m.file, e),
        }
    }

    // ---- GPU vs CPU: keep the faster build for this machine ----
    if let (Some(gpu), Some(m)) = (gpu, first) {
        if installed.best_build.is_none() {
            compare_backends(ctx, &cpu, &gpu, &m, &mut installed);
        }
    }

    ctx.message("Ready");
    Ok(())
}

/// Deletes models and engine builds this app downloaded that the current lineup no
/// longer uses (e.g. after switching model family). Files the user added themselves
/// were never verified by the app, so they are never touched.
fn remove_unused(ctx: &Ctx, cat: &Catalog, plan: &[(ModeEntry, ModelEntry)], builds: &[Build], installed: &mut Installed) {
    let mut keep: BTreeSet<String> = BTreeSet::new();
    for (_, m) in plan {
        keep.insert(m.file.clone());
        keep.extend(m.parts.iter().map(|p| p.file.clone()));
        if let Some(d) = &m.draft {
            keep.insert(d.file.clone());
        }
    }
    for b in builds {
        keep.insert(b.id.clone());
    }
    // Models the user picked for a mode stay, even if the catalog's lineup moved on.
    for m in &ctx.state().cfg.lock().unwrap().modes {
        keep.insert(m.model_file.clone());
        keep.insert(m.draft_file.clone());
    }
    let build_ids: BTreeSet<String> = cat.llama.builds.iter().map(|b| b.id.clone()).collect();
    let mut removed = false;
    for name in installed.verified.clone() {
        if keep.contains(&name) {
            continue;
        }
        let path = if build_ids.contains(&name) { ctx.data.join("bin").join(&name) } else { ctx.data.join("models").join(&name) };
        let gone = if path.is_dir() { fs::remove_dir_all(&path).is_ok() } else { fs::remove_file(&path).is_ok() || !path.exists() };
        if gone {
            installed.verified.remove(&name);
            removed = true;
        }
    }
    if removed {
        save_installed(&ctx.data, installed);
    }
}

/// Resumes a paused (or failed) model download by file name.
pub fn resume_file(app: AppHandle, file: String) {
    let plan = make_plan(&catalog(), &probe());
    if let Some((md, _)) = plan.iter().find(|(_, m)| m.file == file) {
        download_mode(app, md.id.clone());
    }
}

/// Downloads the model of an on-demand mode (e.g. Smart) when the user asks for it.
pub fn download_mode(app: AppHandle, mode_id: String) {
    thread::spawn(move || {
        let data = app.state::<AppState>().data.clone();
        let ctx = Ctx { app, data };
        let cat = catalog();
        let plan = make_plan(&cat, &probe());
        let Some((_, m)) = plan.iter().find(|(md, _)| md.id == mode_id).cloned() else { return };
        let busy = ctx
            .state()
            .setup
            .lock()
            .unwrap()
            .items
            .iter()
            .any(|i| i.id == m.file && i.state != "optional" && i.state != "error");
        if busy {
            return; // already downloading or done
        }
        ctx.state().cancelled.lock().unwrap().remove(&m.file);
        ctx.item(&m.file, |it| {
            it.state = "queued".into();
            it.error = None;
        });
        let mut installed = load_installed(&ctx.data);
        match ensure_model(&ctx, &m, &mut installed) {
            Ok(()) => {
                restart_when_idle(&ctx);
                evaluate(&ctx, &plan, &m);
            }
            Err(e) => download_failed(&ctx, &m.file, e),
        }
    });
}

// ---------- downloads ----------

fn mark_verified(ctx: &Ctx, installed: &mut Installed, key: &str) {
    installed.verified.insert(key.to_string());
    save_installed(&ctx.data, installed);
}

fn ensure_build(ctx: &Ctx, b: &Build) -> Result<(), String> {
    let dir = ctx.data.join("bin").join(&b.id);
    if dir.join(crate::SERVER_EXE).exists() && load_installed(&ctx.data).verified.contains(&b.id) {
        ctx.item(&b.id, |it| {
            it.state = "done".into();
            it.received = it.total;
        });
        return Ok(());
    }
    let zip_path = ctx.data.join("downloads").join(format!("{}.zip", b.id));
    fs::create_dir_all(zip_path.parent().unwrap()).map_err(|e| e.to_string())?;
    download_verified(ctx, &b.id, &b.url, &b.sha256, b.size, &zip_path)?;

    ctx.item(&b.id, |it| it.state = "installing".into());
    let tmp = ctx.data.join("bin").join(format!("{}.tmp", b.id));
    let _ = fs::remove_dir_all(&tmp);
    let file = fs::File::open(&zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    archive.extract(&tmp).map_err(|e| format!("unzip failed: {e}"))?;
    let _ = fs::remove_dir_all(&dir);
    fs::rename(&tmp, &dir).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&zip_path);

    let mut inst = load_installed(&ctx.data);
    mark_verified(ctx, &mut inst, &b.id);
    ctx.item(&b.id, |it| {
        it.state = "done".into();
        it.received = it.total;
    });
    Ok(())
}

fn ensure_model(ctx: &Ctx, m: &ModelEntry, installed: &mut Installed) -> Result<(), String> {
    ensure_main_model(ctx, m, installed)?;
    if let Some(d) = &m.draft {
        let path = ctx.data.join("models").join(&d.file);
        if !(path.exists() && installed.verified.contains(&d.file)) {
            ctx.item(&m.file, |it| it.state = "installing".into()); // "finishing up"
            let _ = fs::remove_file(&path);
            download_verified_quiet(ctx, &d.url, &d.sha256, d.size, &path)?;
            mark_verified(ctx, installed, &d.file);
        }
    }
    ctx.item(&m.file, |it| {
        it.state = "done".into();
        it.received = it.total;
    });
    Ok(())
}

/// Small extra files (drafters): verified like the rest, but with no progress bar of their own.
fn download_verified_quiet(ctx: &Ctx, url: &str, sha: &str, size: u64, dest: &Path) -> Result<(), String> {
    let id = format!("__quiet_{}", dest.display());
    let part = PathBuf::from(format!("{}.part", dest.display()));
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(None::<Duration>)
        .user_agent("FastAI-setup")
        .build()
        .map_err(|e| e.to_string())?;
    let mut last = Err(String::new());
    for attempt in 1..=5u64 {
        last = download_once(ctx, &client, &id, url, size, &part);
        if last.is_ok() {
            break;
        }
        thread::sleep(Duration::from_secs(2 * attempt));
    }
    last?;
    if sha256_file(ctx, &id, &part)? != sha {
        let _ = fs::remove_file(&part);
        return Err("drafter download was corrupted".into());
    }
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

/// The model file and, for a split model, each further part, all under the progress item `m.file`.
fn ensure_main_model(ctx: &Ctx, m: &ModelEntry, installed: &mut Installed) -> Result<(), String> {
    let files = std::iter::once((&m.file, &m.url, &m.sha256, m.size))
        .chain(m.parts.iter().map(|p| (&p.file, &p.url, &p.sha256, p.size)));
    for (file, url, sha, size) in files {
        // The bar follows the file being fetched: a split model fills it once per part, in turn.
        ctx.item(&m.file, |it| it.total = size);
        ensure_file(ctx, &m.file, file, url, sha, size, installed)?;
    }
    ctx.item(&m.file, |it| {
        it.state = "done".into();
        it.total = m.total_size();
        it.received = it.total;
    });
    Ok(())
}

/// One verified file in `<data>/models`, reported under progress item `id`.
fn ensure_file(ctx: &Ctx, id: &str, file: &str, url: &str, sha: &str, size: u64, installed: &mut Installed) -> Result<(), String> {
    let path = ctx.data.join("models").join(file);
    if path.exists() {
        if installed.verified.contains(file) {
            return Ok(());
        }
        // A file from before this version (or fetched by hand): check it once instead of downloading again.
        if fs::metadata(&path).map(|x| x.len()).unwrap_or(0) == size {
            ctx.item(id, |it| {
                it.state = "verifying".into();
                it.received = it.total;
            });
            if sha256_file(ctx, id, &path)? == sha {
                mark_verified(ctx, installed, file);
                return Ok(());
            }
        }
        let _ = fs::remove_file(&path);
    }
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    download_verified(ctx, id, url, sha, size, &path)?;
    mark_verified(ctx, installed, file);
    Ok(())
}

/// Downloads `url` to `dest` via `dest.part`, resuming if possible, and checks SHA-256.
fn download_verified(ctx: &Ctx, id: &str, url: &str, sha: &str, size: u64, dest: &Path) -> Result<(), String> {
    let part = PathBuf::from(format!("{}.part", dest.display()));
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(None::<Duration>)
        .user_agent("FastAI-setup")
        .build()
        .map_err(|e| e.to_string())?;

    let mut attempt = 0;
    loop {
        attempt += 1;
        match download_once(ctx, &client, id, url, size, &part) {
            Ok(()) => break,
            Err(e) if e == CANCELLED => return Err(e),
            Err(e) if attempt < 5 => {
                ctx.item(id, |it| it.error = Some(format!("{e} · retrying")));
                thread::sleep(Duration::from_secs(2 * attempt));
            }
            Err(e) => return Err(e),
        }
    }

    ctx.item(id, |it| {
        it.state = "verifying".into();
        it.error = None;
    });
    let got = sha256_file(ctx, id, &part)?;
    if got != sha {
        let _ = fs::remove_file(&part);
        return Err("download was corrupted (checksum mismatch), it will be fetched again next time".into());
    }
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

fn download_once(ctx: &Ctx, client: &reqwest::blocking::Client, id: &str, url: &str, size: u64, part: &Path) -> Result<(), String> {
    let mut have = fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    if have >= size && size > 0 {
        return Ok(());
    }
    let mut req = client.get(url);
    if have > 0 {
        req = req.header("Range", format!("bytes={have}-"));
    }
    let mut res = req.send().map_err(|e| format!("network error: {e}"))?;
    let status = res.status();
    if status.as_u16() == 200 && have > 0 {
        have = 0; // server ignored the range: start over
    } else if !status.is_success() {
        return Err(format!("server answered {status}"));
    }
    let mut out = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(have > 0)
        .truncate(have == 0)
        .open(part)
        .map_err(|e| e.to_string())?;

    ctx.item(id, |it| {
        it.state = "downloading".into();
        it.received = have;
        it.error = None;
    });
    let mut buf = vec![0u8; 1 << 20];
    let mut received = have;
    let mut last_emit = Instant::now();
    let mut window = (Instant::now(), received);
    let mut speed = 0.0;
    loop {
        if ctx.state().cancelled.lock().unwrap().contains(id) {
            return Err(CANCELLED.into()); // the .part file stays, so it can resume later
        }
        let n = res.read(&mut buf).map_err(|e| format!("network error: {e}"))?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n]).map_err(|e| format!("disk error: {e}"))?;
        received += n as u64;
        if last_emit.elapsed() > Duration::from_millis(250) {
            let dt = window.0.elapsed().as_secs_f64();
            if dt > 1.0 {
                speed = (received - window.1) as f64 / dt;
                window = (Instant::now(), received);
            }
            ctx.item(id, |it| {
                it.received = received;
                it.speed = speed;
            });
            last_emit = Instant::now();
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    if size > 0 && received < size {
        return Err("connection closed early".into());
    }
    ctx.item(id, |it| it.received = received);
    Ok(())
}

fn sha256_file(ctx: &Ctx, id: &str, path: &Path) -> Result<String, String> {
    let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
    let total = f.metadata().map(|m| m.len()).unwrap_or(1).max(1);
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 4 << 20];
    let mut done = 0u64;
    let mut last = Instant::now();
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
        done += n as u64;
        if last.elapsed() > Duration::from_millis(300) {
            let pct = done as f64 / total as f64;
            ctx.item(id, |it| it.speed = -pct); // negative speed = verify progress (UI shows %)
            last = Instant::now();
        }
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

// ---------- engine restarts ----------

/// Restarts the engine if its config or models changed. If nothing is serving yet,
/// restarts at once; otherwise waits until nobody is waiting for an answer.
fn restart_when_idle(ctx: &Ctx) {
    let st = ctx.state();
    if crate::engine_up_to_date(&st) {
        return;
    }
    let serving = crate::status_of(&st).modes.iter().any(|m| m.available);
    if serving {
        ctx.wait_until_idle();
    }
    if let Some(e) = crate::restart_engine(&st) {
        ctx.message(format!("Engine problem: {e}"));
    }
}

// ---------- 10-question check ----------

const CHECKS: &[(&str, &str)] = &[
    ("What is 2 + 2? Answer with just the number.", "4"),
    ("What is the capital of France? One word.", "paris"),
    ("Translate 'good morning' into Italian.", "buongiorno"),
    ("Reply with the single word OK.", "ok"),
    ("What colour is the sky on a clear day? One word.", "blue"),
    ("How many days are in a week? Just the number.", "7"),
    ("What is the opposite of 'hot'? One word.", "cold"),
    ("Complete: The quick brown fox jumps over the lazy ...", "dog"),
    ("Spell the word 'cat' backwards.", "tac"),
    ("Write a short paragraph about the sea.", ""),
];

/// Runs the 10-question check and returns the measured writing speed (0 if unknown).
fn evaluate(ctx: &Ctx, plan: &[(ModeEntry, ModelEntry)], m: &ModelEntry) -> f64 {
    let Some((mode, _)) = plan.iter().find(|(_, x)| x.file == m.file) else { return 0.0 };
    let (base, key, backend) = {
        let st = ctx.state();
        let s = crate::status_of(&st);
        let backend = st.setup.lock().unwrap().backend.clone();
        (s.base_url, s.api_key, backend)
    };
    ctx.message(format!("Checking that {} answers correctly", m.label));
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .unwrap();
    let mut answered = 0;
    let mut passed = 0;
    let mut speeds = Vec::new();
    for (q, expect) in CHECKS {
        ctx.wait_until_idle(); // the user's message always goes first
        let max_tokens = if expect.is_empty() { 160 } else { 40 };
        let body = serde_json::json!({
            "model": mode.id,
            "messages": [{"role": "user", "content": q}],
            "temperature": 0,
            "max_tokens": max_tokens,
            "chat_template_kwargs": {"enable_thinking": false},
            // Gemma 4 thinks even with enable_thinking=false and used up all 40 tokens (evals showed 1/10).
            "thinking_budget_tokens": 0,
        });
        let res = client
            .post(format!("{base}/v1/chat/completions"))
            .bearer_auth(&key)
            .json(&body)
            .send()
            .and_then(|r| r.json::<serde_json::Value>());
        if let Ok(v) = res {
            let text = v["choices"][0]["message"]["content"].as_str().unwrap_or("").to_lowercase();
            if !text.trim().is_empty() {
                answered += 1;
                if expect.is_empty() || text.contains(expect) {
                    passed += 1;
                }
            }
            if let Some(tps) = v["timings"]["predicted_per_second"].as_f64() {
                if v["timings"]["predicted_n"].as_u64().unwrap_or(0) >= 30 {
                    speeds.push(tps);
                }
            }
        }
    }
    let tok_s = if speeds.is_empty() { 0.0 } else { speeds.iter().sum::<f64>() / speeds.len() as f64 };
    let result = EvalResult {
        model_file: m.file.clone(),
        backend,
        ok: answered == CHECKS.len() as u32,
        passed,
        total: CHECKS.len() as u32,
        tok_s,
    };
    for (md, x) in plan {
        if x.file == m.file {
            let r = result.clone();
            ctx.update(|s| {
                s.evals.insert(md.id.clone(), r);
            });
        }
    }
    let _ = fs::write(
        ctx.data.join("evals.json"),
        serde_json::to_string_pretty(&ctx.state().setup.lock().unwrap().evals).unwrap(),
    );
    tok_s
}

// ---------- CPU vs GPU ----------

fn compare_backends(ctx: &Ctx, cpu: &Build, gpu: &Build, m: &ModelEntry, installed: &mut Installed) {
    ctx.message("Testing whether your GPU is faster than the CPU");
    let item = Item {
        id: gpu.id.clone(),
        label: format!("GPU engine ({})", gpu.backend),
        kind: "engine".into(),
        received: 0,
        total: gpu.size,
        speed: 0.0,
        state: "queued".into(),
        error: None,
    };
    ctx.update(|s| s.items.push(item));
    if ensure_build(ctx, gpu).is_err() {
        return;
    }
    let model = ctx.data.join("models").join(&m.file);
    let (cpu_dir, gpu_dir) = (ctx.data.join("bin").join(&cpu.id), ctx.data.join("bin").join(&gpu.id));
    // A fast GPU is no use if its maths is wrong: on the Adreno X1-85 the Vulkan build was "faster" yet wrote
    // `<unused32><unused32>…` (Gemma) and mixed-script garbage (Qwen4), so check the GPU's words first.
    ctx.wait_until_idle();
    let cpu_text = probe_output(&cpu_dir, &model, 0);
    ctx.wait_until_idle();
    let gpu_text = probe_output(&gpu_dir, &model, 99);
    let gpu_correct = match (&cpu_text, &gpu_text) {
        (Some(c), Some(g)) => gpu_output_ok(c, g),
        _ => false, // GPU crashed or timed out (or the CPU reference failed): don't trust it
    };
    ctx.wait_until_idle();
    let c = bench(&cpu_dir, &model, 0);
    ctx.wait_until_idle();
    let g = if gpu_correct { bench(&gpu_dir, &model, 99) } else { None };
    // Typical request: read ~512 tokens (pasted text), write ~256.
    let score = |r: Option<(f64, f64)>| r.map(|(pp, tg)| 512.0 / pp + 256.0 / tg).unwrap_or(f64::INFINITY);
    let (cs, gs) = (score(c), score(g));
    let best = if gpu_correct && gs < cs * 0.9 { gpu } else { cpu };
    installed.best_build = Some(best.id.clone());
    save_installed(&ctx.data, installed);
    if best.id == gpu.id {
        {
            let st = ctx.state();
            let mut cfg = st.cfg.lock().unwrap();
            cfg.llama_dir = format!("bin/{}", gpu.id);
            crate::save_config_file(&ctx.data, &cfg);
        }
        ctx.update(|s| s.backend = gpu.backend.clone());
        restart_when_idle(ctx);
    }
    let note = if gpu_correct {
        format!(
            "Engine: {} (CPU {:.1}s vs GPU {:.1}s for a typical answer)",
            if best.id == gpu.id { "GPU" } else { "CPU" },
            cs,
            gs
        )
    } else {
        "Engine: CPU (the GPU engine gave wrong answers or didn't finish)".to_string()
    };
    ctx.message(note);
}

/// Decides whether the GPU's greedy continuation of PROBE_PROMPT can be trusted, given the CPU's.
/// Both strings are already trimmed, with the end-of-text marker and colour codes removed.
/// The first word must match: FP16 and FP32 round differently, so a healthy GPU may drift from the CPU
/// after a few tokens ("Paris." vs "Paris, the capital…"), but a broken one is wrong from token one.
fn gpu_output_ok(cpu: &str, gpu: &str) -> bool {
    let norm = |s: &str| -> String {
        s.chars().filter(|c| c.is_alphanumeric() || c.is_whitespace()).collect::<String>().to_lowercase()
    };
    let (cpu, gpu) = (norm(cpu), norm(gpu));
    match (cpu.split_whitespace().next(), gpu.split_whitespace().next()) {
        (Some(a), Some(b)) => a == b,
        _ => false, // no reference or no answer: don't trust the GPU
    }
}

/// Greedy continuation used to check that a build computes correctly.
const PROBE_PROMPT: &str = "The capital of France is";

/// Writes 12 greedy tokens after PROBE_PROMPT with llama-completion; None if it fails or takes over 2 minutes.
fn probe_output(dir: &Path, model: &Path, ngl: u32) -> Option<String> {
    let mut cmd = std::process::Command::new(dir.join(crate::COMPLETION_EXE));
    cmd.arg("-m").arg(model).args(["-p", PROBE_PROMPT, "-n", "12", "--temp", "0", "-no-cnv", "--no-display-prompt"])
        .args(["--simple-io", "-ngl"]).arg(ngl.to_string());
    let out = run_with_timeout(cmd, Duration::from_secs(120))?;
    let text = String::from_utf8_lossy(&out);
    // Drop ANSI colour codes and llama-completion's end marker.
    let mut clean = String::new();
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' {
            chars.by_ref().find(|c| c.is_ascii_alphabetic());
        } else {
            clean.push(ch);
        }
    }
    Some(clean.replace("[end of text]", "").trim().to_string())
}

/// Runs a command with stdout captured, and kills it (only that child) if it outlives `limit`.
/// llama-bench on a broken GPU path can spin for hours: one was found still running 28 h after setup.
fn run_with_timeout(cmd: std::process::Command, limit: Duration) -> Option<Vec<u8>> {
    run_capture(cmd, limit).and_then(|(ok, out)| ok.then_some(out))
}

/// Like run_with_timeout, but also returns stdout when the command fails (for its error message).
/// None if it can't start or outlives `limit` (then it is killed).
pub(crate) fn run_capture(mut cmd: std::process::Command, limit: Duration) -> Option<(bool, Vec<u8>)> {
    use std::process::Stdio;
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        buf
    });
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let buf = reader.join().ok()?;
                return Some((status.success(), buf));
            }
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(200)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Returns (prompt tok/s, generation tok/s) using llama-bench; None if it fails or takes over 3 minutes.
fn bench(dir: &Path, model: &Path, ngl: u32) -> Option<(f64, f64)> {
    let mut cmd = std::process::Command::new(dir.join(crate::BENCH_EXE));
    cmd.arg("-m").arg(model).args(["-p", "512", "-n", "64", "-r", "1", "-o", "json", "-ngl"]).arg(ngl.to_string());
    let out = run_with_timeout(cmd, Duration::from_secs(180))?;
    let v: serde_json::Value = serde_json::from_slice(&out).ok()?;
    let mut pp = None;
    let mut tg = None;
    for r in v.as_array()? {
        let ts = r["avg_ts"].as_f64()?;
        if r["n_prompt"].as_u64().unwrap_or(0) > 0 {
            pp = Some(ts);
        } else if r["n_gen"].as_u64().unwrap_or(0) > 0 {
            tg = Some(ts);
        }
    }
    Some((pp?, tg?))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the Adreno X1-85 actually printed on 2026-12-05 (llama.cpp b12977, Gemma 4 E2B Q4_0, PROBE_PROMPT).
    #[test]
    fn gpu_check_rejects_known_garbage() {
        let cpu = "Paris.";
        assert!(gpu_output_ok(cpu, "Paris."), "identical output must pass");
        assert!(!gpu_output_ok(cpu, &"<unused32>".repeat(12)), "Vulkan/Adreno Gemma garbage must fail");
        assert!(!gpu_output_ok(cpu, "cadabugs玩得雪 Air面积约uling"), "Vulkan/Adreno Qwen4 garbage must fail");
        assert!(!gpu_output_ok(cpu, ""), "empty output must fail");
    }

    /// A command that outlives its limit is killed and reported as a failure.
    #[test]
    fn run_with_timeout_kills_slow_commands() {
        #[cfg(windows)]
        let cmd = { let mut c = std::process::Command::new("powershell"); c.args(["-NoProfile", "-Command", "Start-Sleep 30"]); c };
        #[cfg(not(windows))]
        let cmd = { let mut c = std::process::Command::new("sleep"); c.arg("30"); c };
        let t = Instant::now();
        assert!(run_with_timeout(cmd, Duration::from_secs(2)).is_none());
        assert!(t.elapsed() < Duration::from_secs(10));
    }

    /// Runs the real probe on the installed CPU and Vulkan builds (slow; needs the downloaded engine and Gemma E2B).
    #[test]
    #[ignore]
    fn probe_real_builds() {
        let data = PathBuf::from(std::env::var("LOCALAPPDATA").unwrap()).join("FastAI");
        let model = data.join("models/gemma-4-E2B_q4_0-it.gguf");
        let cpu = probe_output(&data.join("bin/win-arm64-cpu-b12977"), &model, 0).expect("CPU probe");
        let gpu = probe_output(&data.join("bin/win-arm64-vulkan-b12977"), &model, 99);
        println!("CPU: {cpu:?}\nGPU: {gpu:?}\nGPU trusted: {}", gpu.as_deref().is_some_and(|g| gpu_output_ok(&cpu, g)));
        assert!(cpu.to_lowercase().contains("paris"));
    }
}
