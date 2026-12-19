//! Slide decks: compiles the Quarkdown that `deck.ts` writes into one self-contained HTML page the app shows in an
//! iframe. Quarkdown (a JVM tool, needs Java 17+) writes a folder (index.html + script/ + theme/); its local scripts
//! and styles are inlined, and the FastAI light theme is added on top. reveal.js still loads from cdnjs.

use crate::AppState;
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::State;

const THEME_CSS: &str = include_str!("../deck/fastai-light.css");

#[derive(Serialize)]
pub struct CompiledDeck {
    /// The whole presentation as one HTML document (for an iframe's srcdoc).
    pub html: String,
    /// Folder with deck.qd, deck.json and Quarkdown's output.
    pub dir: String,
}

/// Quarkdown's launcher: on PATH, or the default Windows install folder.
fn quarkdown() -> Option<PathBuf> {
    let name = if cfg!(windows) { "quarkdown.bat" } else { "quarkdown" };
    let on_path = std::env::var_os("PATH")
        .into_iter()
        .flat_map(|p| std::env::split_paths(&p).collect::<Vec<_>>())
        .map(|d| d.join(name))
        .find(|p| p.exists());
    on_path.or_else(|| {
        let default = PathBuf::from(r"C:\quarkdown\bin").join(name);
        default.exists().then_some(default)
    })
}

#[tauri::command]
pub fn quarkdown_available() -> bool {
    quarkdown().is_some()
}

#[derive(Serialize)]
pub struct StoredDeck {
    pub html: String,
    /// deck.json (title, intro, slides with their speaker notes), as written by deck.ts.
    pub deck: String,
}

/// A deck made earlier, for the viewer.
#[tauri::command]
pub fn load_deck(state: State<'_, AppState>, id: String) -> Result<StoredDeck, String> {
    let dir = state.data.join("decks").join(safe_id(&id)?);
    let gone = |_| "This presentation's files are gone (the decks folder was cleaned?).".to_string();
    Ok(StoredDeck {
        html: fs::read_to_string(dir.join("deck.html")).map_err(gone)?,
        deck: fs::read_to_string(dir.join("deck.json")).unwrap_or_else(|_| "{}".into()),
    })
}

/// Tells the app which slide is showing, so it can show that slide's speaker notes (and later play its audio).
const SLIDE_REPORTER: &str = r#"<script>
window.addEventListener("load", () => {
  const send = () => { try { parent.postMessage({ deckSlide: Reveal.getIndices().h }, "*"); } catch (e) {} };
  try { Reveal.on("slidechanged", send); Reveal.on("ready", send); } catch (e) {}
  setTimeout(send, 300);
});
</script>"#;

/// Ids are made by the app, but keep them to a safe folder name anyway.
fn safe_id(id: &str) -> Result<String, String> {
    let s: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(64).collect();
    if s.is_empty() {
        Err("invalid deck id".into())
    } else {
        Ok(s)
    }
}

#[tauri::command]
pub async fn compile_deck(state: State<'_, AppState>, id: String, source: String, deck_json: String) -> Result<CompiledDeck, String> {
    let dir = state.data.join("decks").join(safe_id(&id)?);
    tauri::async_runtime::spawn_blocking(move || compile_blocking(&dir, &source, &deck_json))
        .await
        .map_err(|e| e.to_string())?
}

fn compile_blocking(dir: &Path, source: &str, deck_json: &str) -> Result<CompiledDeck, String> {
    let qd = quarkdown().ok_or("Quarkdown isn't installed. Install it (it needs Java 17+) to make presentations.")?;
    let out = dir.join("out");
    let _ = fs::remove_dir_all(&out);
    fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    fs::write(dir.join("deck.qd"), source).map_err(|e| e.to_string())?;
    fs::write(dir.join("deck.json"), deck_json).map_err(|e| e.to_string())?;

    let mut cmd = if cfg!(windows) {
        let mut c = std::process::Command::new("cmd");
        c.arg("/C").arg(&qd);
        c
    } else {
        std::process::Command::new(&qd)
    };
    cmd.current_dir(dir).args(["c", "deck.qd", "-o", "out", "--strict"]);
    let (ok, log) = crate::setup::run_capture(cmd, Duration::from_secs(120)).ok_or("Quarkdown didn't finish in 2 minutes")?;
    if !ok {
        let log = String::from_utf8_lossy(&log);
        let why: Vec<&str> = log.lines().filter(|l| l.contains("rror") || l.contains("xception")).take(3).collect();
        return Err(format!("Quarkdown couldn't compile the deck: {}", why.join(" | ")));
    }
    // Quarkdown writes out/<document name>/index.html.
    let page_dir = fs::read_dir(&out)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.join("index.html").exists())
        .ok_or("Quarkdown wrote no index.html")?;
    let html = inline_page(&page_dir)?;
    fs::write(dir.join("deck.html"), &html).map_err(|e| e.to_string())?;
    Ok(CompiledDeck { html, dir: dir.to_string_lossy().into() })
}

/// Inlines Quarkdown's local scripts and styles and adds the FastAI theme, so the page works from srcdoc.
fn inline_page(page_dir: &Path) -> Result<String, String> {
    let mut html = fs::read_to_string(page_dir.join("index.html")).map_err(|e| e.to_string())?;
    for sub in ["script", "theme"] {
        let Ok(entries) = fs::read_dir(page_dir.join(sub)) else { continue };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(body) = fs::read_to_string(e.path()) else { continue };
            if sub == "script" {
                html = html.replace(&format!(r#"<script src="script/{name}"></script>"#), &format!("<script>\n{body}\n</script>"));
            } else {
                // theme.css @imports the other theme files: inline each where its link or import appears.
                html = html.replace(&format!(r#"<link rel="stylesheet" href="theme/{name}">"#), &format!("<style>\n{body}\n</style>"));
                html = html.replace(&format!(r#"@import url('{name}');"#), &body);
                html = html.replace(&format!(r#"@import url("{name}");"#), &body);
            }
        }
    }
    let theme = format!("<style>\n{THEME_CSS}\n</style>\n{SLIDE_REPORTER}\n</head>");
    Ok(html.replacen("</head>", &theme, 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Compiles a tiny deck with the installed Quarkdown (slow; needs Quarkdown + Java).
    #[test]
    #[ignore]
    fn compiles_a_deck() {
        let dir = std::env::temp_dir().join(format!("fastai-deck-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let qd = ".docname {Test}\n.doctype {slides}\n.doclang {English}\n.theme {paperwhite} layout:{minimal}\n\n# Test\n\nHello\n\n<<<\n\n## Two\n\n- a point here\n";
        let out = compile_blocking(&dir, qd, "{}").expect("compiles");
        assert!(out.html.contains("fastai") || out.html.contains("--la-accent"), "theme inlined");
        assert!(!out.html.contains(r#"src="script/"#), "scripts inlined");
        let _ = fs::remove_dir_all(&dir);
    }
}
