// Headless run of FastAI's project agent: the app's own loop pieces (PROJECT_TOOLS, runProjectTool, projectOverview,
// toChatMessages, clearOldToolResults, streamChat) against a real llama-server, with Node doing what the Rust core
// does (files, commands). Logs every round so the slow part of a long agent task is visible.
//
//   npx esbuild scripts/agent_run.ts --bundle --platform=node --format=esm --outfile=<out>.mjs
//   node <out>.mjs --project <dir> --task <TASK.md> --base http://127.0.0.1:18196 --mode smart --minutes 25 --log <file.jsonl>
(globalThis as any).window ??= globalThis; // api.ts checks window for Tauri
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { core, streamChat, type ChatMessage, type Status, type Project, type ProjectScan } from "../src/lib/api";
import { projectOverview, projectTools, runProjectTool } from "../src/lib/mind";
import { AGENT_EFFORT, AGENT_ROUNDS, clearOldToolResults, CONTEXT_BUDGET_CHARS, stubWrittenFiles } from "../src/lib/agent";
import { toChatMessages } from "../src/lib/threads";

const arg = (k: string, d = "") => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const root = resolve(arg("project"));
const task = readFileSync(arg("task"), "utf8");
const mode = arg("mode", "smart");
const minutes = Number(arg("minutes", "25"));
const logFile = arg("log", join(root, "..", "agent_run.jsonl"));
const system = existsSync(arg("system")) ? readFileSync(arg("system"), "utf8") : "You are FastAI, a private assistant running on the user's own computer.";
const think = arg("think", "true") === "true";
/** --fill fast: the Fast model writes the `# fill:` parts of files (the app does this when both models fit in RAM). */
const helper = arg("fill") || undefined;

// ---- the Rust core's project commands, in Node ----
const SKIP = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "target", "dist", "build", ".pytest_cache"]);
const kindOf = (p: string) => (/\.(py|ts|tsx|js|rs|go|java|c|cpp|h|cs|rb|php|sh|ps1|toml|json|ya?ml|html|css)$/i.test(p) ? "code" : /\.(md|txt|log|csv)$/i.test(p) ? "text" : "binary");
function scan(dir: string): ProjectScan {
  const files: ProjectScan["files"] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) walk(join(d, e.name));
      } else files.push({ path: relative(dir, join(d, e.name)).split(sep).join("/"), size: statSync(join(d, e.name)).size, kind: kindOf(e.name) });
    }
  };
  walk(dir);
  return { kinds: ["python"], is_project: true, files, total_files: files.length, total_bytes: files.reduce((n, f) => n + f.size, 0), truncated: false, skipped_dirs: [] };
}
const safe = (rootDir: string, rel: string) => {
  const full = resolve(rootDir, rel.replace(/^[\\/]+/, ""));
  if (!(full + sep).startsWith(realpathSync(rootDir) + sep) && full !== realpathSync(rootDir)) throw new Error("That path is outside the project folder.");
  return full;
};
Object.assign(core, {
  readProjectFile: async (r: string, p: string, max = 20_000) => {
    const t = readFileSync(safe(r, p), "utf8");
    return t.length > max ? `${t.slice(0, max)}\n[…cut at ${max} characters of ${t.length}. Read a smaller part or search with run_command.]` : t;
  },
  writeProjectFile: async (r: string, p: string, content: string) => {
    const full = safe(r, p);
    const existed = existsSync(full);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    return `${existed ? "Replaced" : "Created"} ${p} (${content.split("\n").length} lines).`;
  },
  runCommand: (r: string, command: string, timeoutS = 120) =>
    new Promise((res) => {
      const t0 = Date.now();
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { cwd: r, timeout: timeoutS * 1000, maxBuffer: 1 << 24 }, (err: any, stdout, stderr) => {
        const output = `${stdout}${stderr}`.slice(0, 12_000);
        res({ output, exit_code: err ? (typeof err.code === "number" ? err.code : 1) : 0, timed_out: !!err?.killed, seconds: (Date.now() - t0) / 1000 });
      });
    }),
});

// ---- the app's project loop ----
const status = { running: true, base_url: arg("base"), api_key: "", lan_url: null, modes: [{ id: mode, available: true, effort: mode === "smart" }, { id: "fast", available: true }] } as unknown as Status;
const project: Project = { id: "run", name: root.split(sep).pop()!, path: root, permission: "ask", trusted: [], created: Date.now() };
const sc = scan(root);
const log = (row: object) => appendFileSync(logFile, JSON.stringify({ t: Math.round((Date.now() - t0) / 1000), ...row }) + "\n");
const t0 = Date.now();
const deadline = t0 + minutes * 60_000;
const ctrl = new AbortController();
setTimeout(() => ctrl.abort(), minutes * 60_000).unref(); // must not keep Node alive after the agent is done

const convo: ChatMessage[] = toChatMessages([{ id: "u", role: "user", content: task }], system, Date.now());
const ui = convo.findIndex((m) => m.role === "user");
convo[ui] = { ...convo[ui], content: `${convo[ui].content}\n\n${projectOverview(project, sc)}` };

const totals = { read: 0, readMs: 0, written: 0, writeMs: 0, rounds: 0, cleared: 0 };
let final = "";
try {
  for (let round = 0; round < AGENT_ROUNDS && Date.now() < deadline; round++) {
    const cleared = clearOldToolResults(convo, CONTEXT_BUDGET_CHARS);
    totals.cleared += cleared;
    let content = "";
    let reasoning = "";
    let timings: any = {};
    const r0 = Date.now();
    const res = await streamChat(
      status,
      { model: mode, messages: convo, think, signal: ctrl.signal, tools: projectTools(!!helper), toolChoice: round === AGENT_ROUNDS - 1 ? "none" : round === 0 ? "required" : undefined, effort: arg("effort", AGENT_EFFORT), noDry: arg("dry", "off") === "off" },
      { onContent: (d) => (content += d), onReasoning: (d) => (reasoning += d), onDone: () => {} },
    );
    timings = { wall_s: (Date.now() - r0) / 1000 };
    totals.rounds++;
    const calls = res.toolCalls;
    log({ round, cleared, wall_s: timings.wall_s, reasoning_chars: reasoning.length, reasoning: reasoning.slice(0, 400), content_chars: content.length, calls: calls.map((c) => `${c.function.name} ${c.function.arguments.slice(0, 120)}`) });
    if (res.finishReason !== "tool_calls" || !calls.length) {
      final = content;
      break;
    }
    const callIdx = convo.push({ role: "assistant", content, tool_calls: calls }) - 1;
    const written = new Set<string>();
    for (const call of calls) {
      let args: any = {};
      try {
        args = JSON.parse(call.function.arguments || "{}");
      } catch {}
      const out = await runProjectTool(call.function.name, args, { project, scan: sc, status, model: mode, helper, task, signal: ctrl.signal }, async () => "always", (p) => project.trusted.push(p));
      if (!out.error) written.add(call.id);
      log({ round, tool: call.function.name, label: out.label, error: !!out.error, out: out.text.slice(0, 300) });
      convo.push({ role: "tool", tool_call_id: call.id, content: out.text.slice(0, 16_000) });
    }
    if (arg("stub") === "on") convo[callIdx] = { ...convo[callIdx], tool_calls: stubWrittenFiles(calls, written) };
  }
} catch (e: any) {
  log({ error: String(e?.message ?? e) });
}
log({ done: true, minutes: +((Date.now() - t0) / 60_000).toFixed(1), rounds: totals.rounds, cleared: totals.cleared, final: final.slice(0, 1500) });
console.log(`done in ${((Date.now() - t0) / 60_000).toFixed(1)} min, ${totals.rounds} rounds`);
