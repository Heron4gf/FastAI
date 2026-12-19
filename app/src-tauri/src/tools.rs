//! Built-in tools and user content: settings, web search, reading files,
//! skills and saved prompts. Everything lives in the data folder as plain files.

use crate::{Attachment, AppState};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, path::Path, time::Duration};
use tauri::State;

// ---------- settings ----------

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct WebSettings {
    pub enabled: bool,
    /// "duckduckgo" (no key), "searxng" (your instance URL) or "brave" (API key).
    pub provider: String,
    pub searxng_url: String,
    pub brave_key: String,
    /// How many results to list, and how many of them to open and read.
    pub results: usize,
    pub read_pages: usize,
}

impl Default for WebSettings {
    fn default() -> Self {
        WebSettings { enabled: true, provider: "duckduckgo".into(), searxng_url: String::new(), brave_key: String::new(), results: 5, read_pages: 2 }
    }
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub enabled: bool,
    /// Marketplace entry it came from ("" = added by hand).
    pub source: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct AppSettings {
    pub web: WebSettings,
    pub mcp: Vec<McpServer>,
    /// Skill folder names that are switched on.
    pub skills_enabled: Vec<String>,
    pub sleep: SleepSettings,
    pub memory: MemorySettings,
}

/// "Sleep": while the computer is idle, the local model writes anonymised dreams about past chats.
#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct SleepSettings {
    pub enabled: bool,
    /// Minutes without any use of the app before dreaming starts.
    pub idle_minutes: u32,
    /// Only dream on mains power (laptops stay cool and keep their battery).
    pub ac_only: bool,
}

impl Default for SleepSettings {
    fn default() -> Self {
        SleepSettings { enabled: false, idle_minutes: 10, ac_only: true }
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct MemorySettings {
    /// Save durable facts from chats automatically.
    pub auto_save: bool,
    /// Put relevant memories into new answers.
    pub recall: bool,
}

impl Default for MemorySettings {
    fn default() -> Self {
        MemorySettings { auto_save: true, recall: true }
    }
}

pub fn load_settings(data: &Path) -> AppSettings {
    fs::read_to_string(data.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub fn get_settings(state: State<AppState>) -> AppSettings {
    load_settings(&state.data)
}

#[tauri::command]
pub fn save_settings(state: State<AppState>, settings: AppSettings) -> Result<(), String> {
    let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(state.data.join("settings.json"), json).map_err(|e| e.to_string())?;
    // MCP servers that were removed or disabled are stopped.
    crate::mcp::retain(&state, &settings.mcp);
    Ok(())
}

// ---------- web search ----------

#[derive(Serialize, Clone)]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

#[derive(Serialize)]
pub struct SearchOutput {
    pub results: Vec<SearchResult>,
    /// What the model reads: results plus the text of the top pages.
    pub text: String,
    pub error: Option<String>,
}

fn http() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; ARM64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36")
        .build()
        .expect("http client")
}

#[tauri::command]
pub async fn web_search(state: State<'_, AppState>, query: String) -> Result<SearchOutput, String> {
    let web = load_settings(&state.data).web;
    tauri::async_runtime::spawn_blocking(move || search_blocking(&web, &query))
        .await
        .map_err(|e| e.to_string())
}

fn search_blocking(web: &WebSettings, query: &str) -> SearchOutput {
    let found = match web.provider.as_str() {
        "searxng" => searxng(&web.searxng_url, query),
        "brave" => brave(&web.brave_key, query),
        _ => duckduckgo(query),
    };
    let mut results = match found {
        Ok(r) => r,
        Err(e) => return SearchOutput { results: vec![], text: format!("Web search failed: {e}"), error: Some(e) },
    };
    results.truncate(web.results.clamp(1, 10));
    if results.is_empty() {
        return SearchOutput { results, text: "No results found.".into(), error: None };
    }

    // Open the top pages in parallel and keep a short extract of each.
    let pages: Vec<(usize, String)> = std::thread::scope(|sc| {
        let handles: Vec<_> = results
            .iter()
            .take(web.read_pages.min(4))
            .enumerate()
            .map(|(i, r)| {
                let url = r.url.clone();
                sc.spawn(move || {
                    let a = crate::web::fetch_page(&url);
                    (i, if a.error.is_some() { String::new() } else { a.text.chars().take(3000).collect() })
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });

    let mut text = format!("Web search results for \"{query}\":\n");
    for (i, r) in results.iter().enumerate() {
        text += &format!("\n[{}] {}\n{}\n{}\n", i + 1, r.title, r.url, r.snippet);
        if let Some((_, page)) = pages.iter().find(|(j, p)| *j == i && !p.is_empty()) {
            text += &format!("Page extract:\n{page}\n");
        }
    }
    text += "\nCite sources as [1], [2]… with their links.";
    SearchOutput { results, text, error: None }
}

fn duckduckgo(query: &str) -> Result<Vec<SearchResult>, String> {
    // A plain GET gets a captcha page; the form POST (what the site's own form does) works.
    let html = http()
        .post("https://html.duckduckgo.com/html/")
        .header("Referer", "https://duckduckgo.com/")
        .form(&[("q", query)])
        .send()
        .and_then(|r| r.text())
        .map_err(|e| format!("DuckDuckGo could not be reached ({e})"))?;
    let mut out = Vec::new();
    for block in html.split("class=\"result__a\"").skip(1) {
        let href = attr(block, "href=\"").unwrap_or_default();
        let url = ddg_target(&href);
        let title = strip_tags(block.split_once('>').map(|x| x.1).unwrap_or("").split("</a>").next().unwrap_or(""));
        let snippet = block
            .split_once("class=\"result__snippet\"")
            .and_then(|(_, s)| s.split_once('>'))
            .map(|(_, s)| strip_tags(s.split("</a>").next().unwrap_or("")))
            .unwrap_or_default();
        if url.starts_with("http") && !url.contains("duckduckgo.com/y.js") {
            out.push(SearchResult { title, url, snippet });
        }
    }
    if out.is_empty() && html.contains("anomaly") {
        return Err("DuckDuckGo asked for a captcha; try again later or set up SearXNG/Brave in Settings".into());
    }
    Ok(out)
}

fn searxng(base: &str, query: &str) -> Result<Vec<SearchResult>, String> {
    if base.trim().is_empty() {
        return Err("SearXNG URL is not set (Settings → Web search)".into());
    }
    let v: serde_json::Value = http()
        .get(format!("{}/search", base.trim_end_matches('/')))
        .query(&[("q", query), ("format", "json")])
        .send()
        .and_then(|r| r.json())
        .map_err(|e| format!("SearXNG error ({e}); make sure JSON output is enabled on the instance"))?;
    Ok(v["results"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|r| SearchResult {
                    title: r["title"].as_str().unwrap_or("").into(),
                    url: r["url"].as_str().unwrap_or("").into(),
                    snippet: r["content"].as_str().unwrap_or("").into(),
                })
                .collect()
        })
        .unwrap_or_default())
}

fn brave(key: &str, query: &str) -> Result<Vec<SearchResult>, String> {
    if key.trim().is_empty() {
        return Err("Brave Search API key is not set (Settings → Web search)".into());
    }
    let v: serde_json::Value = http()
        .get("https://api.search.brave.com/res/v1/web/search")
        .query(&[("q", query)])
        .header("X-Subscription-Token", key.trim())
        .header("Accept", "application/json")
        .send()
        .and_then(|r| r.json())
        .map_err(|e| format!("Brave Search error ({e})"))?;
    Ok(v["web"]["results"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|r| SearchResult {
                    title: strip_tags(r["title"].as_str().unwrap_or("")),
                    url: r["url"].as_str().unwrap_or("").into(),
                    snippet: strip_tags(r["description"].as_str().unwrap_or("")),
                })
                .collect()
        })
        .unwrap_or_default())
}

fn attr(s: &str, key: &str) -> Option<String> {
    let start = s.find(key)? + key.len();
    let end = s[start..].find('"')? + start;
    Some(s[start..end].replace("&amp;", "&"))
}

/// DuckDuckGo wraps result links as //duckduckgo.com/l/?uddg=<encoded target>.
fn ddg_target(href: &str) -> String {
    if let Some(p) = href.find("uddg=") {
        let enc = href[p + 5..].split('&').next().unwrap_or("");
        return percent_decode(enc);
    }
    if href.starts_with("//") { format!("https:{href}") } else { href.to_string() }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn strip_tags(s: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in s.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&amp;", "&").replace("&#x27;", "'").replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">")
        .split_whitespace().collect::<Vec<_>>().join(" ")
}

// ---------- weather (Open-Meteo: free, no key) ----------

#[tauri::command]
pub async fn get_weather(place: String) -> String {
    tauri::async_runtime::spawn_blocking(move || weather_blocking(&place).unwrap_or_else(|e| format!("Weather lookup failed: {e}")))
        .await
        .unwrap_or_default()
}

fn weather_blocking(place: &str) -> Result<String, String> {
    let c = http();
    let geo: serde_json::Value = c
        .get("https://geocoding-api.open-meteo.com/v1/search")
        .query(&[("name", place), ("count", "1")])
        .send()
        .and_then(|r| r.json())
        .map_err(|e| e.to_string())?;
    let g = geo["results"].get(0).ok_or(format!("no place called \"{place}\" found"))?;
    let (lat, lon) = (g["latitude"].as_f64().unwrap_or(0.0), g["longitude"].as_f64().unwrap_or(0.0));
    let w: serde_json::Value = c
        .get("https://api.open-meteo.com/v1/forecast")
        .query(&[
            ("latitude", lat.to_string()),
            ("longitude", lon.to_string()),
            ("current", "temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m".into()),
            ("daily", "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max".into()),
            ("timezone", "auto".into()),
            ("forecast_days", "4".into()),
        ])
        .send()
        .and_then(|r| r.json())
        .map_err(|e| e.to_string())?;
    let cur = &w["current"];
    let mut out = format!(
        "Weather for {}, {} (Open-Meteo, https://open-meteo.com)
Now ({}): {}, {}°C (feels {}°C), wind {} km/h, precipitation {} mm
",
        g["name"].as_str().unwrap_or(place),
        g["country"].as_str().unwrap_or(""),
        cur["time"].as_str().unwrap_or(""),
        wmo(cur["weather_code"].as_i64().unwrap_or(-1)),
        cur["temperature_2m"], cur["apparent_temperature"], cur["wind_speed_10m"], cur["precipitation"]
    );
    let d = &w["daily"];
    for i in 0..d["time"].as_array().map(|a| a.len()).unwrap_or(0) {
        out += &format!(
            "{} {}: {}, {}–{}°C, rain chance {}%
",
            weekday(d["time"][i].as_str().unwrap_or("")),
            d["time"][i].as_str().unwrap_or(""),
            wmo(d["weather_code"][i].as_i64().unwrap_or(-1)),
            d["temperature_2m_min"][i], d["temperature_2m_max"][i], d["precipitation_probability_max"][i]
        );
    }
    Ok(out)
}

/// "2026-11-24" → "Tuesday" (so small models don't guess the weekday wrong).
fn weekday(date: &str) -> &'static str {
    let p: Vec<i64> = date.split('-').filter_map(|x| x.parse().ok()).collect();
    if p.len() != 3 {
        return "";
    }
    // Sakamoto's method; 0 = Sunday.
    let (mut y, m, d) = (p[0], p[1], p[2]);
    let t = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
    if m < 3 {
        y -= 1;
    }
    let w = (y + y / 4 - y / 100 + y / 400 + t[((m - 1) % 12) as usize] + d) % 7;
    ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][w as usize]
}

/// WMO weather codes used by Open-Meteo.
fn wmo(code: i64) -> &'static str {
    match code {
        0 => "clear sky",
        1 | 2 => "partly cloudy",
        3 => "overcast",
        45 | 48 => "fog",
        51..=57 => "drizzle",
        61..=67 => "rain",
        71..=77 => "snow",
        80..=82 => "rain showers",
        85 | 86 => "snow showers",
        95..=99 => "thunderstorm",
        _ => "unknown",
    }
}

// ---------- files ----------

/// Reads dropped or picked files as text: PDF, Word (.docx) and any text-like file.
/// The full text is returned; the chat decides how much of it to send.
#[tauri::command]
pub async fn read_files(paths: Vec<String>) -> Vec<Attachment> {
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| read_one(Path::new(p))).collect())
        .await
        .unwrap_or_default()
}

const MAX_TEXT: usize = 2_000_000;

fn read_one(path: &Path) -> Attachment {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let fail = |e: &str| Attachment { name: name.clone(), kind: "file".into(), text: String::new(), truncated: false, error: Some(e.into()) };
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) => return fail(&format!("could not read the file ({e})")),
    };
    if bytes.len() > 100_000_000 {
        return fail("file is larger than 100 MB");
    }
    let text = match ext.as_str() {
        "pdf" => match pdf_extract::extract_text_from_mem(&bytes) {
            Ok(t) if !t.trim().is_empty() => t,
            Ok(_) => return fail("this PDF has no text layer (scanned images); OCR is not supported yet"),
            Err(e) => return fail(&format!("could not read the PDF ({e})")),
        },
        "docx" => match docx_text(&bytes) {
            Ok(t) => t,
            Err(e) => return fail(&e),
        },
        "doc" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "png" | "jpg" | "jpeg" | "gif" | "zip" | "exe" => {
            return fail("this file type is not supported yet (PDF, Word .docx and text files are)")
        }
        _ => {
            if bytes.iter().take(8000).any(|&b| b == 0) {
                return fail("not a text file");
            }
            String::from_utf8_lossy(&bytes).into_owned()
        }
    };
    let text = tidy(&text);
    let truncated = text.chars().count() > MAX_TEXT;
    let text = if truncated { text.chars().take(MAX_TEXT).collect() } else { text };
    Attachment { name, kind: "file".into(), text, truncated, error: None }
}

/// Word: the text lives in word/document.xml; paragraphs are <w:p>, text runs <w:t>.
fn docx_text(bytes: &[u8]) -> Result<String, String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|_| "not a valid .docx file".to_string())?;
    let mut xml = String::new();
    {
        use std::io::Read;
        let mut f = zip.by_name("word/document.xml").map_err(|_| "not a valid .docx file".to_string())?;
        f.read_to_string(&mut xml).map_err(|e| e.to_string())?;
    }
    let xml = xml.replace("</w:p>", "\n").replace("<w:tab/>", "\t").replace("<w:br/>", "\n");
    Ok(strip_tags_keep_lines(&xml))
}

fn strip_tags_keep_lines(s: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in s.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'")
}

/// Normalises whitespace so long PDFs don't waste the model's context on blank space.
fn tidy(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut blank = 0;
    for line in s.lines() {
        let l = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if l.is_empty() {
            blank += 1;
            if blank == 1 {
                out.push('\n');
            }
        } else {
            blank = 0;
            out.push_str(&l);
            out.push('\n');
        }
    }
    out
}

// ---------- skills ----------

#[derive(Serialize, Clone)]
pub struct Skill {
    /// Folder name under <data>/skills.
    pub slug: String,
    pub name: String,
    pub description: String,
    /// Instructions (SKILL.md without the header).
    pub body: String,
    pub enabled: bool,
}

/// SKILL.md format: a header between --- lines with `name:` and `description:`, then instructions.
fn parse_skill(slug: &str, raw: &str, enabled: bool) -> Skill {
    let mut name = slug.to_string();
    let mut description = String::new();
    let mut body = raw.to_string();
    if let Some(rest) = raw.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            for line in rest[..end].lines() {
                if let Some(v) = line.strip_prefix("name:") {
                    name = v.trim().trim_matches('"').to_string();
                } else if let Some(v) = line.strip_prefix("description:") {
                    description = v.trim().trim_matches('"').to_string();
                }
            }
            body = rest[end + 4..].trim_start_matches(['-', '\r', '\n']).to_string();
        }
    }
    Skill { slug: slug.into(), name, description, body: body.trim().to_string(), enabled }
}

#[tauri::command]
pub fn list_skills(state: State<AppState>) -> Vec<Skill> {
    let enabled = load_settings(&state.data).skills_enabled;
    let dir = state.data.join("skills");
    let mut out: Vec<Skill> = fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().join("SKILL.md").exists())
        .filter_map(|e| {
            let slug = e.file_name().to_string_lossy().to_string();
            let raw = fs::read_to_string(e.path().join("SKILL.md")).ok()?;
            Some(parse_skill(&slug, &raw, enabled.contains(&slug)))
        })
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

fn slugify(s: &str) -> String {
    let s: String = s.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    s.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-")
}

/// Downloads a skill's SKILL.md for the gallery. Only raw GitHub files, at most 200 KB.
#[tauri::command]
pub async fn fetch_skill(url: String) -> Result<String, String> {
    if !url.starts_with("https://raw.githubusercontent.com/") || !url.ends_with("/SKILL.md") {
        return Err("only SKILL.md files on raw.githubusercontent.com can be added".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let r = http().get(&url).send().map_err(|e| e.to_string())?;
        if !r.status().is_success() {
            return Err(format!("download failed ({})", r.status()));
        }
        let text = r.text().map_err(|e| e.to_string())?;
        if text.len() > 200_000 {
            return Err("skill file is too large".into());
        }
        Ok(text)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Creates or updates a skill. Returns its folder name.
#[tauri::command]
pub fn save_skill(state: State<AppState>, slug: Option<String>, name: String, description: String, body: String, enable: bool) -> Result<String, String> {
    let slug = slug.filter(|s| !s.is_empty()).unwrap_or_else(|| slugify(&name));
    if slug.is_empty() {
        return Err("the skill needs a name".into());
    }
    let dir = state.data.join("skills").join(&slug);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let md = format!("---\nname: {}\ndescription: {}\n---\n\n{}\n", name.trim(), description.trim().replace('\n', " "), body.trim());
    fs::write(dir.join("SKILL.md"), md).map_err(|e| e.to_string())?;
    if enable {
        let mut s = load_settings(&state.data);
        if !s.skills_enabled.contains(&slug) {
            s.skills_enabled.push(slug.clone());
            let _ = fs::write(state.data.join("settings.json"), serde_json::to_string_pretty(&s).unwrap());
        }
    }
    Ok(slug)
}

#[tauri::command]
pub fn delete_skill(state: State<AppState>, slug: String) -> Result<(), String> {
    if slug.contains(['/', '\\', '.']) {
        return Err("invalid skill".into());
    }
    let _ = fs::remove_dir_all(state.data.join("skills").join(&slug));
    let mut s = load_settings(&state.data);
    s.skills_enabled.retain(|x| x != &slug);
    fs::write(state.data.join("settings.json"), serde_json::to_string_pretty(&s).unwrap()).map_err(|e| e.to_string())
}

// ---------- saved prompts ----------

#[derive(Serialize)]
pub struct SavedPrompt {
    pub name: String,
    pub text: String,
}

/// Saved prompts are `<data>/prompts/*.md` (system.md is the system prompt, not listed).
#[tauri::command]
pub fn list_prompts(state: State<AppState>) -> Vec<SavedPrompt> {
    let mut out: Vec<SavedPrompt> = fs::read_dir(state.data.join("prompts"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = p.file_stem()?.to_string_lossy().to_string();
            if p.extension()? != "md" || name == "system" {
                return None;
            }
            Some(SavedPrompt { name, text: fs::read_to_string(&p).ok()? })
        })
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

fn safe_name(name: &str) -> Result<String, String> {
    let n: String = name.trim().chars().filter(|c| !"\\/:*?\"<>|".contains(*c)).collect();
    if n.is_empty() || n.eq_ignore_ascii_case("system") {
        return Err("choose another name".into());
    }
    Ok(n)
}

#[tauri::command]
pub fn save_prompt(state: State<AppState>, name: String, text: String, old_name: Option<String>) -> Result<(), String> {
    let n = safe_name(&name)?;
    if let Some(old) = old_name.filter(|o| o != &n) {
        let _ = fs::remove_file(state.data.join("prompts").join(format!("{}.md", safe_name(&old)?)));
    }
    fs::write(state.data.join("prompts").join(format!("{n}.md")), text).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_prompt(state: State<AppState>, name: String) -> Result<(), String> {
    fs::remove_file(state.data.join("prompts").join(format!("{}.md", safe_name(&name)?))).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_system_prompt(state: State<AppState>, text: String) -> Result<(), String> {
    fs::write(state.data.join("prompts").join("system.md"), text).map_err(|e| e.to_string())
}

/// Which runtimes MCP marketplace entries need are installed (Node's npx, Python's uvx).
#[tauri::command]
pub fn runtimes() -> BTreeMap<String, bool> {
    let has = |cmd: &str| {
        let mut c = std::process::Command::new(if cfg!(windows) { "where" } else { "which" });
        c.arg(cmd).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000);
        }
        c.status().map(|s| s.success()).unwrap_or(false)
    };
    BTreeMap::from([("node".to_string(), has("npx")), ("uv".to_string(), has("uvx"))])
}

#[cfg(test)]
mod tests {
    #[test]
    fn duckduckgo_finds_results_and_reads_pages() {
        let web = super::WebSettings::default();
        let out = super::search_blocking(&web, "Olten Switzerland weather");
        assert!(out.error.is_none(), "{:?}", out.error);
        assert!(!out.results.is_empty());
        for r in &out.results {
            println!("{} | {}", r.title, r.url);
        }
        println!("--- model sees {} chars; first 600:\n{}", out.text.len(), out.text.chars().take(600).collect::<String>());
    }

    #[test]
    fn weather_for_olten() {
        let w = super::weather_blocking("Olten").unwrap();
        println!("{w}");
        assert!(w.contains("Olten") && w.contains("°C"));
        assert_eq!(super::weekday("2026-11-24"), "Tuesday");
        assert_eq!(super::weekday("2024-02-29"), "Thursday");
    }

    #[test]
    fn skill_header_is_parsed() {
        let s = super::parse_skill("x", "---\nname: Email writer\ndescription: Writes emails\n---\n\nDo this.", true);
        assert_eq!((s.name.as_str(), s.description.as_str(), s.body.as_str()), ("Email writer", "Writes emails", "Do this."));
    }
}

#[cfg(test)]
mod extract_for_evals {
    /// Dumps text the app would extract. LOCALAI_EXTRACT="a.pdf;b.docx" LOCALAI_OUT=<dir>
    #[test]
    #[ignore]
    fn dump() {
        let out = std::path::PathBuf::from(std::env::var("LOCALAI_OUT").unwrap());
        for p in std::env::var("LOCALAI_EXTRACT").unwrap().split(';') {
            let t = std::time::Instant::now();
            let a = super::read_one(std::path::Path::new(p));
            println!("{} → {} chars in {:.1}s, error: {:?}", a.name, a.text.len(), t.elapsed().as_secs_f32(), a.error);
            std::fs::write(out.join(format!("{}.txt", a.name)), &a.text).unwrap();
        }
    }
}
