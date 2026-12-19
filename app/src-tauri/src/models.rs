//! Models on this computer: the app's own downloads plus GGUF files other apps already fetched (LM Studio, the
//! Hugging Face cache, Ollama) and folders the user added. Settings lists them so any mode can use any of them
//! without downloading a model twice.

use crate::{setup, AppState, Status};
use serde::Serialize;
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};
use tauri::State;

#[derive(Serialize, Clone)]
pub struct LocalModel {
    /// What a mode stores in `model_file`: a bare file name for the app's own folder, else an absolute path.
    /// For a split model, its first part.
    pub file: String,
    pub name: String,
    /// Where it was found: "FastAI", "LM Studio", "Hugging Face", "Ollama" or "Folder".
    pub source: String,
    /// Bytes on disk, all parts together.
    pub size: u64,
    /// False if a part of a split model is missing (or still downloading).
    pub complete: bool,
    /// The catalog knows this file: picking it brings its tested sampling and engine settings.
    pub catalog: bool,
}

/// `name-00001-of-00003.gguf` → ("name", 1, 3).
fn split_info(file_name: &str) -> Option<(&str, u32, u32)> {
    let stem = file_name.strip_suffix(".gguf")?;
    let (rest, count) = stem.rsplit_once("-of-")?;
    let (prefix, idx) = rest.rsplit_once('-')?;
    if idx.len() != 5 || count.len() != 5 {
        return None;
    }
    Some((prefix, idx.parse().ok()?, count.parse().ok()?))
}

/// Whether a `.gguf` file is a model you can chat with, as opposed to a helper file that only works next to one.
/// Split parts after the first and catalog drafters are already filtered out before this is called.
fn is_main_model(file_name: &str) -> bool {
    // Block list, not allow list: a helper shown by mistake fails loudly when picked; a model hidden by mistake just
    // looks missing. Match where each kind puts its tag, so a chat model with "assistant" in its name still shows.
    let n = file_name.to_ascii_lowercase();
    let starts = ["mmproj", "mtp-", "dspark-", "imatrix"]; // vision projector, MTP/DSpark drafters, quant calibration
    let contains = ["-mmproj", "dspark", "-assistant.", "-assistant-", "engram", "-draft.", "-draft-"];
    !(starts.iter().any(|s| n.starts_with(s)) || contains.iter().any(|s| n.contains(s)))
}

fn home() -> PathBuf {
    std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).map(PathBuf::from).unwrap_or_default()
}

/// Folders to scan, with the name shown in Settings.
fn sources(data: &Path, extra: &[String]) -> Vec<(String, PathBuf)> {
    let h = home();
    let hf = std::env::var("HF_HUB_CACHE")
        .map(PathBuf::from)
        .or_else(|_| std::env::var("HF_HOME").map(|p| PathBuf::from(p).join("hub")))
        .unwrap_or_else(|_| h.join(".cache").join("huggingface").join("hub"));
    let mut out = vec![
        ("FastAI".to_string(), data.join("models")),
        ("LM Studio".into(), h.join(".lmstudio").join("models")),
        ("LM Studio".into(), h.join(".cache").join("lm-studio").join("models")),
        ("Hugging Face".into(), hf),
    ];
    out.extend(extra.iter().map(|d| ("Folder".to_string(), PathBuf::from(d))));
    out
}

/// Every `.gguf` under `dir`, a few levels deep (HF cache: models--org--name/snapshots/<rev>/<quant>/file.gguf).
fn walk(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        // metadata() follows links: the HF cache keeps files as symlinks into blobs/ on systems that allow them.
        let Ok(md) = fs::metadata(&p) else { continue };
        if md.is_dir() {
            if depth > 0 && p.file_name().is_some_and(|n| n != "blobs" && n != ".locks") {
                walk(&p, depth - 1, out);
            }
        } else if p.extension().is_some_and(|x| x.eq_ignore_ascii_case("gguf")) {
            out.push(p);
        }
    }
}

/// Ollama keeps GGUF weights as content-addressed blobs; its manifests map "name:tag" to the blob.
fn ollama(out: &mut Vec<LocalModel>) {
    let root = std::env::var("OLLAMA_MODELS").map(PathBuf::from).unwrap_or_else(|_| home().join(".ollama").join("models"));
    let mut manifests = Vec::new();
    fn files(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() && depth > 0 {
                files(&p, depth - 1, out);
            } else if p.is_file() {
                out.push(p);
            }
        }
    }
    files(&root.join("manifests"), 4, &mut manifests); // <registry>/<namespace>/<model>/<tag>
    for m in manifests {
        let Some(json) = fs::read_to_string(&m).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()) else { continue };
        let Some(digest) = json["layers"]
            .as_array()
            .and_then(|ls| ls.iter().find(|l| l["mediaType"] == "application/vnd.ollama.image.model"))
            .and_then(|l| l["digest"].as_str())
        else {
            continue;
        };
        let blob = root.join("blobs").join(digest.replace(':', "-"));
        let Ok(md) = fs::metadata(&blob) else { continue };
        let tag = m.file_name().unwrap_or_default().to_string_lossy();
        let model = m.parent().and_then(|p| p.file_name()).unwrap_or_default().to_string_lossy();
        out.push(LocalModel {
            file: blob.to_string_lossy().into(),
            name: format!("{model}:{tag}"),
            source: "Ollama".into(),
            size: md.len(),
            complete: true,
            catalog: false,
        });
    }
}

pub(crate) fn scan(data: &Path, extra: &[String]) -> Vec<LocalModel> {
    let cat = setup::catalog();
    let known: BTreeSet<&str> = cat.models.iter().map(|m| m.file.as_str()).collect();
    let drafts: BTreeSet<&str> = cat.models.iter().filter_map(|m| m.draft.as_ref().map(|d| d.file.as_str())).collect();
    let own = data.join("models");
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for (source, dir) in sources(data, extra) {
        let mut found = Vec::new();
        walk(&dir, 6, &mut found);
        for p in found {
            let name = p.file_name().unwrap_or_default().to_string_lossy().to_string();
            if drafts.contains(name.as_str()) || !is_main_model(&name) {
                continue;
            }
            let Ok(canon) = fs::canonicalize(&p) else { continue };
            if !seen.insert(canon) {
                continue; // the same file through two sources (e.g. the app folder added as a folder too)
            }
            // A split model shows once, as its first part, with every part's size.
            let (size, complete, label) = match split_info(&name) {
                Some((_, idx, _)) if idx != 1 => continue,
                Some((prefix, _, count)) => {
                    let parts: Vec<u64> = (1..=count)
                        .filter_map(|i| fs::metadata(p.with_file_name(format!("{prefix}-{i:05}-of-{count:05}.gguf"))).ok())
                        .map(|m| m.len())
                        .collect();
                    (parts.iter().sum(), parts.len() as u32 == count, prefix.to_string())
                }
                None => (fs::metadata(&p).map(|m| m.len()).unwrap_or(0), true, name.trim_end_matches(".gguf").to_string()),
            };
            let in_own = p.parent() == Some(own.as_path());
            out.push(LocalModel {
                file: if in_own { name.clone() } else { p.to_string_lossy().into() },
                name: label,
                source: source.clone(),
                size,
                complete,
                catalog: known.contains(name.as_str()),
            });
        }
    }
    ollama(&mut out);
    out.sort_by(|a, b| (a.source != "FastAI", &a.source, &a.name).cmp(&(b.source != "FastAI", &b.source, &b.name)));
    out
}

#[tauri::command]
pub fn scan_models(state: State<AppState>) -> Vec<LocalModel> {
    let extra = state.cfg.lock().unwrap().model_dirs.clone();
    scan(&state.data, &extra)
}

/// Uses `file` (from `scan_models`) for `mode`. An empty `file` goes back to the catalog's pick for this computer.
/// A file the catalog knows brings its tested settings; any other file runs with the engine's defaults.
#[tauri::command]
pub fn set_mode_model(state: State<AppState>, mode: String, file: String) -> Result<Status, String> {
    {
        let mut cfg = state.cfg.lock().unwrap();
        let i = cfg.modes.iter().position(|m| m.id == mode).ok_or(format!("no mode {mode}"))?;
        cfg.modes[i] = mode_with(&state.data, &cfg.modes[i], &file)?;
        crate::save_config_file(&state.data, &cfg);
    }
    crate::restart_engine(&state);
    Ok(crate::status_of(&state))
}

/// `prev` switched to model `file` ("" = the catalog's pick for this computer).
pub(crate) fn mode_with(data: &Path, prev: &crate::Mode, file: &str) -> Result<crate::Mode, String> {
    let cat = setup::catalog();
    let entry = cat.modes.iter().find(|m| m.id == prev.id).ok_or(format!("no mode {} in the catalog", prev.id))?;
    if file.is_empty() {
        let plan = setup::make_plan(&cat, &setup::probe());
        let (_, m) = plan.iter().find(|(md, _)| md.id == prev.id).ok_or("no catalog model fits this computer")?;
        return Ok(setup::mode_for(entry, m, Some(prev.reasoning_budget)));
    }
    if !crate::resolve_model(data, file).exists() {
        return Err(format!("{file} is not on this computer any more"));
    }
    let base = Path::new(file).file_name().unwrap_or_default().to_string_lossy().to_string();
    let mut m = match cat.models.iter().find(|m| m.file == base) {
        Some(known) => setup::mode_for(entry, known, Some(prev.reasoning_budget)),
        None => crate::Mode {
            draft_file: String::new(),
            mtp: false,
            effort_off: String::new(),
            sampling: Default::default(),
            preset: Default::default(),
            ..prev.clone()
        },
    };
    m.model_file = file.to_string();
    m.custom = true;
    Ok(m)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_split_names() {
        assert_eq!(split_info("Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf"), Some(("Qwen4-35B-A3B-UD-IQ3_S", 1, 2)));
        assert_eq!(split_info("gemma-4-E2B_q4_0-it.gguf"), None);
        assert_eq!(split_info("model-1-of-2.gguf"), None);
    }

    /// A 32 GB PC (like the dev laptop: 31.6 GB visible) gets Qwen4 for Smart, with both of its files.
    #[test]
    fn smart_defaults_to_qwen4_on_32gb() {
        let cat = setup::catalog();
        let plan = setup::make_plan(&cat, &setup::Hardware { ram_gb: 31.6, ..Default::default() });
        let (_, m) = plan.iter().find(|(md, _)| md.id == "smart").expect("a Smart model");
        assert!(m.file.starts_with("Qwen4-"), "Smart is {}", m.file);
        assert_eq!(m.total_size(), 18_288_935_008 + 11_520_258_240);
    }

    /// A split model in the catalog lists every further part, named in order, or a fresh install can't load it.
    #[test]
    fn catalog_split_models_list_all_parts() {
        for m in setup::catalog().models {
            let Some((prefix, 1, count)) = split_info(&m.file) else {
                assert!(m.parts.is_empty(), "{} is not split but has parts", m.file);
                continue;
            };
            let want: Vec<String> = (2..=count).map(|i| format!("{prefix}-{i:05}-of-{count:05}.gguf")).collect();
            let got: Vec<String> = m.parts.iter().map(|p| p.file.clone()).collect();
            assert_eq!(got, want, "parts of {}", m.file);
        }
    }

    #[test]
    fn hides_helper_files() {
        for helper in ["mmproj-Qwen3.5-9B-BF16.gguf", "LFM2.5-8B-A1B-DSpark-Q8_0.gguf", "dspark-Inkling-2-Mini-Q8_0.gguf",
                       "mtp-Qwen4-35B-A3B-Q8_0.gguf", "gemma-4-E2B-it-assistant.Q8_0.gguf", "Qwen4-35B-A3B-engram-Q8_0.gguf"] {
            assert!(!is_main_model(helper), "{helper} should be hidden");
        }
        for model in ["Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf", "gemma-4-E2B_q4_0-it.gguf", "Assistant-Pro-7B-Q4_K_M.gguf",
                      "Inkling-2-Mini-Caveling-GSQ-RCO-IQ3_S-attnQ8_0.gguf"] {
            assert!(is_main_model(model), "{model} should show");
        }
    }

    /// Picking Qwen4 for Smart brings its catalog settings into presets.ini; an unknown model gets none. With
    /// LOCALAI_PRESET_OUT=<file> the Qwen4 ini is also written there, for scripts/check_app_preset.py.
    #[test]
    fn picked_model_reaches_presets_ini() {
        let data = std::env::temp_dir().join(format!("fastai-pick-test-{}", std::process::id()));
        fs::create_dir_all(data.join("models")).unwrap();
        let real = std::env::var("LOCALAPPDATA").map(|d| PathBuf::from(d).join("FastAI/models")).ok();
        let qwen = "Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf";
        let file = match real.map(|d| d.join(qwen)) {
            Some(p) if p.exists() => p.to_string_lossy().to_string(), // the downloaded model, as an absolute path
            _ => {
                fs::write(data.join("models").join(qwen), b"").unwrap();
                qwen.to_string()
            }
        };
        let smart = crate::Mode { id: "smart".into(), reasoning_budget: 1234, ctx: 16384, ..Default::default() };
        let m = mode_with(&data, &smart, &file).unwrap();
        assert!(m.custom && m.effort_off == "off" && m.reasoning_budget == 1234);
        let ini = crate::presets_text(&data, &crate::Config { modes: vec![m], ..Default::default() });
        if let Ok(out) = std::env::var("LOCALAI_PRESET_OUT") {
            fs::write(out, &ini).unwrap();
        }
        for line in ["[smart]", "Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf", "temp = 1.0", "top-k = 20", "flash-attn = on",
                     "override-tensor = per_layer_token_embd=CPU", "lazy-mode = on", "parallel = 1", "dry-multiplier = 0.0"] {
            assert!(ini.contains(line), "missing {line:?} in:\n{ini}");
        }
        // Qwen4's template defaults to effort "high"; forcing "low" made answers worse and clashed with
        // enable_thinking=false (Jinja "Conflicting thinking settings" 500s).
        assert!(!ini.contains("reasoning_effort"), "Qwen4 must keep its default effort:\n{ini}");

        fs::write(data.join("models").join("mystery-7B.gguf"), b"").unwrap();
        let m = mode_with(&data, &smart, "mystery-7B.gguf").unwrap();
        assert!(m.custom && m.sampling.is_empty() && m.preset.is_empty() && m.draft_file.is_empty());
        assert!(mode_with(&data, &smart, "gone.gguf").is_err());
        let _ = fs::remove_dir_all(&data);
    }

    /// Lists what this computer really has (run with --nocapture to see it).
    #[test]
    fn scans_this_computer() {
        let data = std::env::var("LOCALAPPDATA").map(|d| PathBuf::from(d).join("FastAI")).unwrap_or_default();
        for m in scan(&data, &[]) {
            println!("{:<12} {:>6.1} GB {} {}", m.source, m.size as f64 / 1e9, if m.complete { " " } else { "…" }, m.name);
        }
    }
}
