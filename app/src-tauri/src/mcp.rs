//! Minimal MCP client (stdio transport): starts each configured server as a child
//! process, does the initialize handshake, lists its tools and calls them.
//! One JSON-RPC message per line, as the MCP stdio spec defines.

use crate::{tools::McpServer, AppState};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

struct Conn {
    child: Child,
    stdin: ChildStdin,
    rx: mpsc::Receiver<String>,
    next_id: u64,
    tools: Vec<Value>,
    /// command + args + env; a change means reconnect.
    signature: String,
}

impl Drop for Conn {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

#[derive(Default)]
pub struct Pool {
    conns: Mutex<HashMap<String, Conn>>,
    #[cfg(windows)]
    job: Mutex<Option<crate::job::Job>>,
}

fn signature(s: &McpServer) -> String {
    serde_json::to_string(&(&s.command, &s.args, &s.env)).unwrap_or_default()
}

fn spawn(pool: &Pool, s: &McpServer) -> Result<Conn, String> {
    if s.command.trim().is_empty() {
        return Err("no command configured".into());
    }
    // npx/npm are .cmd scripts on Windows and must go through cmd.exe.
    let mut cmd = if cfg!(windows) && ["npx", "npm", "pnpm", "yarn"].contains(&s.command.as_str()) {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(&s.command);
        c
    } else {
        Command::new(&s.command)
    };
    cmd.args(&s.args).envs(&s.env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("could not start \"{}\" ({e}). Is it installed?", s.command))?;
    #[cfg(windows)]
    {
        let mut job = pool.job.lock().unwrap();
        if job.is_none() {
            *job = crate::job::Job::new();
        }
        if let Some(j) = job.as_ref() {
            j.assign(&child);
        }
    }
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let mut conn = Conn { child, stdin, rx, next_id: 1, tools: vec![], signature: signature(s) };
    // First start via npx/uvx may download the server: allow time.
    request(
        &mut conn,
        "initialize",
        json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "FastAI", "version": "1.0"}}),
        Duration::from_secs(180),
    )?;
    notify(&mut conn, "notifications/initialized")?;
    let listed = request(&mut conn, "tools/list", json!({}), Duration::from_secs(60))?;
    conn.tools = listed["tools"].as_array().cloned().unwrap_or_default();
    Ok(conn)
}

fn send(conn: &mut Conn, msg: &Value) -> Result<(), String> {
    let line = serde_json::to_string(msg).unwrap() + "\n";
    conn.stdin.write_all(line.as_bytes()).and_then(|_| conn.stdin.flush()).map_err(|_| "the server stopped".to_string())
}

fn notify(conn: &mut Conn, method: &str) -> Result<(), String> {
    send(conn, &json!({"jsonrpc": "2.0", "method": method}))
}

fn request(conn: &mut Conn, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
    let id = conn.next_id;
    conn.next_id += 1;
    send(conn, &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let line = conn.rx.recv_timeout(left).map_err(|e| match e {
            mpsc::RecvTimeoutError::Timeout => format!("{method} timed out"),
            mpsc::RecvTimeoutError::Disconnected => "the server stopped".into(),
        })?;
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue }; // logs on stdout
        if msg.get("id").and_then(|v| v.as_u64()) != Some(id) {
            continue; // notifications or other traffic
        }
        if let Some(err) = msg.get("error") {
            return Err(err["message"].as_str().unwrap_or("error").to_string());
        }
        return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
    }
}

/// Connects (or reuses a live connection) and runs `f` on it.
fn with_conn<T>(pool: &Pool, s: &McpServer, f: impl FnOnce(&mut Conn) -> Result<T, String>) -> Result<T, String> {
    let mut conns = pool.conns.lock().unwrap();
    let alive = conns
        .get_mut(&s.id)
        .map(|c| c.signature == signature(s) && matches!(c.child.try_wait(), Ok(None)))
        .unwrap_or(false);
    if !alive {
        conns.remove(&s.id);
        drop(conns);
        let c = spawn(pool, s)?;
        conns = pool.conns.lock().unwrap();
        conns.insert(s.id.clone(), c);
    }
    f(conns.get_mut(&s.id).unwrap())
}

/// Built-in "Files" connector: always on when Node is installed, never listed under Connectors.
/// It sees the user's Documents, Desktop and Downloads folders (the ones that exist).
const BUILTIN_FILES: &str = "builtin-files";

fn on_path(exe: &str) -> bool {
    let names: Vec<String> = if cfg!(windows) { vec![format!("{exe}.cmd"), format!("{exe}.exe")] } else { vec![exe.to_string()] };
    std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).any(|d| names.iter().any(|n| d.join(n).is_file())))
        .unwrap_or(false)
}

fn builtin_files() -> Option<McpServer> {
    if !on_path("npx") {
        return None;
    }
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(std::path::PathBuf::from)?;
    let mut args = vec!["-y".to_string(), "@modelcontextprotocol/server-filesystem".to_string()];
    for d in ["Documents", "Desktop", "Downloads"] {
        let p = home.join(d);
        if p.is_dir() {
            args.push(p.to_string_lossy().into_owned());
        }
    }
    (args.len() > 2).then(|| McpServer { id: BUILTIN_FILES.into(), name: "Files".into(), command: "npx".into(), args, enabled: true, source: BUILTIN_FILES.into(), ..Default::default() })
}

/// The user's connectors plus the built-in ones (unless the user already set up the same server by hand).
pub fn servers(settings: &crate::tools::AppSettings) -> Vec<McpServer> {
    let mut out = settings.mcp.clone();
    if !out.iter().any(|s| s.enabled && s.source == "filesystem") {
        out.extend(builtin_files());
    }
    out
}

/// Stops servers that were removed or disabled.
pub fn retain(state: &AppState, servers: &[McpServer]) {
    let keep: Vec<&str> = servers.iter().filter(|s| s.enabled).map(|s| s.id.as_str()).chain([BUILTIN_FILES]).collect();
    state.mcp.conns.lock().unwrap().retain(|id, _| keep.contains(&id.as_str()));
}

// ---------- commands ----------

#[derive(Serialize)]
pub struct McpTool {
    pub server_id: String,
    pub server_name: String,
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Serialize, Default)]
pub struct McpTools {
    pub tools: Vec<McpTool>,
    /// server id → why it could not be reached
    pub errors: HashMap<String, String>,
}

/// Tools of every enabled server (servers are started on first use and kept running).
#[tauri::command]
pub async fn mcp_tools(app: AppHandle) -> McpTools {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let servers = servers(&crate::tools::load_settings(&state.data));
        let mut out = McpTools::default();
        for s in servers.iter().filter(|s| s.enabled) {
            match with_conn(&state.mcp, s, |c| Ok(c.tools.clone())) {
                Ok(tools) => {
                    for t in tools {
                        out.tools.push(McpTool {
                            server_id: s.id.clone(),
                            server_name: s.name.clone(),
                            name: t["name"].as_str().unwrap_or("").into(),
                            description: t["description"].as_str().unwrap_or("").into(),
                            input_schema: t.get("inputSchema").cloned().unwrap_or(json!({"type": "object"})),
                        });
                    }
                }
                Err(e) => {
                    out.errors.insert(s.id.clone(), e);
                }
            }
        }
        out
    })
    .await
    .unwrap_or_default()
}

#[derive(Serialize)]
pub struct CallResult {
    pub text: String,
    pub is_error: bool,
}

#[tauri::command]
pub async fn mcp_call(app: AppHandle, server_id: String, tool: String, args: Value) -> CallResult {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let servers = servers(&crate::tools::load_settings(&state.data));
        let Some(s) = servers.iter().find(|s| s.id == server_id) else {
            return CallResult { text: "this connector no longer exists".into(), is_error: true };
        };
        let res = with_conn(&state.mcp, s, |c| request(c, "tools/call", json!({"name": tool, "arguments": args}), Duration::from_secs(120)));
        match res {
            Ok(v) => {
                let text = v["content"]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .map(|it| match it["type"].as_str() {
                                Some("text") => it["text"].as_str().unwrap_or("").to_string(),
                                Some(other) => format!("[{other} content]"),
                                None => String::new(),
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_else(|| v.to_string());
                CallResult { text: text.chars().take(20_000).collect(), is_error: v["isError"].as_bool().unwrap_or(false) }
            }
            Err(e) => CallResult { text: e, is_error: true },
        }
    })
    .await
    .unwrap_or(CallResult { text: "internal error".into(), is_error: true })
}

/// Starts a server with the given settings and returns its tool names (for the "Test" button).
#[tauri::command]
pub async fn mcp_test(app: AppHandle, server: McpServer) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        with_conn(&state.mcp, &server, |c| Ok(c.tools.iter().filter_map(|t| t["name"].as_str().map(String::from)).collect()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    /// Starts a real MCP server (needs Node). Run with: cargo test --lib mcp -- --ignored
    #[test]
    #[ignore]
    fn memory_server_lists_and_calls_tools() {
        let pool = super::Pool::default();
        let s = crate::tools::McpServer {
            id: "memory".into(),
            name: "Memory".into(),
            command: "npx".into(),
            args: vec!["-y".into(), "@modelcontextprotocol/server-memory".into()],
            enabled: true,
            ..Default::default()
        };
        let mut c = super::spawn(&pool, &s).expect("server starts");
        let names: Vec<&str> = c.tools.iter().filter_map(|t| t["name"].as_str()).collect();
        println!("tools: {names:?}");
        assert!(names.contains(&"read_graph"));
        let r = super::request(&mut c, "tools/call", serde_json::json!({"name": "read_graph", "arguments": {}}), std::time::Duration::from_secs(60)).unwrap();
        println!("read_graph → {}", r);
        assert!(r["content"].is_array());
    }
}
