import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { devCore } from "./devCore";
import type { Attachment } from "./threads";

// ---------- Rust core ----------

export interface ModeInfo {
  id: string;
  label: string;
  description: string;
  model_file: string;
  available: boolean;
  /** Thinking is set by `reasoning_effort` in this model's template, not by `enable_thinking`. */
  effort?: boolean;
  /** `reasoning_effort` that turns thinking off on this model ("minimal" for Caveling, "off" for Qwen4). */
  effort_off?: string;
}

export interface Status {
  running: boolean;
  base_url: string;
  lan_url: string | null;
  api_key: string;
  data_dir: string;
  idle_seconds: number;
  share_on_lan: boolean;
  modes: ModeInfo[];
  error: string | null;
}

export interface Mode {
  id: string;
  label: string;
  description: string;
  /** File name in the app's models folder, or an absolute path to a model found elsewhere. */
  model_file: string;
  /** Picked by the user in Settings (setup keeps it). */
  custom: boolean;
  effort_off: string;
  reasoning_budget: number;
  mtp: boolean;
  draft_file: string;
  sampling: Record<string, string>;
  /** Engine settings measured best for the model (catalog "preset"), e.g. {"spec-type": "draft-dspark"}. */
  preset: Record<string, string>;
  ctx: number;
}

export interface Config {
  port: number;
  idle_seconds: number;
  share_on_lan: boolean;
  threads: number;
  llama_dir: string;
  modes: Mode[];
  /** Extra folders scanned for GGUF models. */
  model_dirs: string[];
}

/** A GGUF model found on this computer (the app's folder, LM Studio, Hugging Face cache, Ollama, added folders). */
export interface LocalModel {
  file: string;
  name: string;
  source: string;
  size: number;
  complete: boolean;
  catalog: boolean;
}

// ---------- tools, skills, prompts ----------

export interface WebSettings {
  enabled: boolean;
  provider: "duckduckgo" | "searxng" | "brave";
  searxng_url: string;
  brave_key: string;
  results: number;
  read_pages: number;
}

export interface McpServer {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
  source: string;
}

export interface AppSettings {
  web: WebSettings;
  mcp: McpServer[];
  skills_enabled: string[];
  sleep: { enabled: boolean; idle_minutes: number; ac_only: boolean };
  memory: { auto_save: boolean; recall: boolean };
}

// ---------- memory, dreams, projects ----------

export interface Memory {
  id: string;
  text: string;
  created: number;
  source: "auto" | "user" | string;
}

export interface Dream {
  id: string;
  created: number;
  summary: Record<string, unknown>;
  text: string;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  /** "ask": every command needs a click unless trusted. "auto": safe commands run, risky ones ask. */
  permission: "ask" | "auto";
  trusted: string[];
  created: number;
}

export interface ProjectScan {
  kinds: string[];
  is_project: boolean;
  files: { path: string; size: number; kind: string }[];
  total_files: number;
  total_bytes: number;
  truncated: boolean;
  skipped_dirs: string[];
}

export interface CommandOutput {
  output: string;
  exit_code: number | null;
  timed_out: boolean;
  seconds: number;
}

export interface SearchOutput {
  results: { title: string; url: string; snippet: string }[];
  text: string;
  error: string | null;
}

export interface Skill {
  slug: string;
  name: string;
  description: string;
  body: string;
  enabled: boolean;
}

export interface SavedPrompt {
  name: string;
  text: string;
}

export interface McpTools {
  tools: { server_id: string; server_name: string; name: string; description: string; input_schema: unknown }[];
  errors: Record<string, string>;
}

// ---------- first-run setup ----------

export interface SetupItem {
  id: string;
  label: string;
  kind: "engine" | "model";
  received: number;
  total: number;
  /** Bytes per second while downloading; negative = verify progress (0..-1). */
  speed: number;
  state: "optional" | "queued" | "downloading" | "verifying" | "installing" | "done" | "error";
  error: string | null;
}

export interface EvalResult {
  model_file: string;
  backend: string;
  ok: boolean;
  passed: number;
  total: number;
  tok_s: number;
}

export interface SetupState {
  hardware: { os: string; arch: string; ram_gb: number; cpu_threads: number; vulkan: boolean };
  items: SetupItem[];
  evals: Record<string, EvalResult>;
  backend: string;
  message: string;
  engine_ready: boolean;
  /** Predicted tok/s per mode on this PC. */
  estimates: Record<string, number>;
}

/** Below this, the mode picker warns that the model is slow on this computer. */
export const SLOW_TOK_S = 10;

export function onSetup(cb: (s: SetupState) => void): () => void {
  if (!("__TAURI_INTERNALS__" in window)) return () => {};
  let unlisten: (() => void) | undefined;
  let gone = false;
  listen<SetupState>("setup", (e) => cb(e.payload)).then((u) => (gone ? u() : (unlisten = u)));
  return () => {
    gone = true;
    unlisten?.();
  };
}

const tauriCore = {
  setup: () => invoke<SetupState>("get_setup"),
  setBusy: (busy: boolean) => invoke<void>("set_busy", { busy }),
  downloadMode: (mode: string) => invoke<void>("download_mode", { mode }),
  cancelDownload: (id: string) => invoke<void>("cancel_download", { id }),
  resumeDownload: (id: string) => invoke<void>("resume_download", { id }),
  systemPrompt: () => invoke<string>("get_system_prompt"),
  fetchUrl: (url: string) => invoke<Attachment>("fetch_url", { url }),
  settings: () => invoke<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings) => invoke<void>("save_settings", { settings }),
  webSearch: (query: string) => invoke<SearchOutput>("web_search", { query }),
  weather: (place: string) => invoke<string>("get_weather", { place }),
  readFiles: (paths: string[]) => invoke<Attachment[]>("read_files", { paths }),
  skills: () => invoke<Skill[]>("list_skills"),
  fetchSkill: (url: string) => invoke<string>("fetch_skill", { url }),
  saveSkill: (s: { slug?: string; name: string; description: string; body: string; enable: boolean }) => invoke<string>("save_skill", s),
  deleteSkill: (slug: string) => invoke<void>("delete_skill", { slug }),
  prompts: () => invoke<SavedPrompt[]>("list_prompts"),
  savePrompt: (name: string, text: string, oldName?: string) => invoke<void>("save_prompt", { name, text, oldName }),
  deletePrompt: (name: string) => invoke<void>("delete_prompt", { name }),
  saveSystemPrompt: (text: string) => invoke<void>("save_system_prompt", { text }),
  runtimes: () => invoke<Record<string, boolean>>("runtimes"),
  mcpTools: () => invoke<McpTools>("mcp_tools"),
  mcpCall: (serverId: string, tool: string, args: unknown) => invoke<{ text: string; is_error: boolean }>("mcp_call", { serverId, tool, args }),
  mcpTest: (server: McpServer) => invoke<string[]>("mcp_test", { server }),
  status: () => invoke<Status>("get_status"),
  config: () => invoke<Config>("get_config"),
  saveConfig: (cfg: Config) => invoke<Status>("save_config", { cfg }),
  restart: () => invoke<Status>("restart_server"),
  scanModels: () => invoke<LocalModel[]>("scan_models"),
  /** `file` "" = back to the recommended model for this computer. */
  setModeModel: (mode: string, file: string) => invoke<Status>("set_mode_model", { mode, file }),
  loadThreads: () => invoke<string>("load_threads"),
  saveThreads: (json: string) => invoke<void>("save_threads", { json }),
  openDataDir: () => invoke<void>("open_data_dir"),
  logTail: () => invoke<string>("server_log_tail"),
  memories: () => invoke<Memory[]>("list_memories"),
  addMemory: (text: string, source: "auto" | "user") => invoke<Memory[]>("add_memory", { text, source }),
  updateMemory: (id: string, text: string) => invoke<Memory[]>("update_memory", { id, text }),
  deleteMemory: (id: string) => invoke<Memory[]>("delete_memory", { id }),
  dreams: () => invoke<{ dreams: Dream[]; done: Record<string, number> }>("list_dreams"),
  saveDream: (threadId: string, updatedAt: number, summary: Record<string, unknown> | null, text: string) =>
    invoke<void>("save_dream", { threadId, updatedAt, summary, text }),
  deleteDream: (id: string) => invoke<void>("delete_dream", { id }),
  onAcPower: () => invoke<boolean>("on_ac_power"),
  availableRamGb: () => invoke<number>("available_ram_gb"),
  projects: () => invoke<Project[]>("list_projects"),
  saveProject: (project: Partial<Project> & { path: string }) =>
    invoke<Project[]>("save_project", { project: { id: "", name: "", permission: "", trusted: [], created: 0, ...project } }),
  deleteProject: (id: string) => invoke<Project[]>("delete_project", { id }),
  scanProject: (path: string) => invoke<ProjectScan>("scan_project", { path }),
  readProjectFile: (root: string, path: string, maxChars?: number) => invoke<string>("read_project_file", { root, path, maxChars }),
  runCommand: (root: string, command: string, timeoutS?: number) => invoke<CommandOutput>("run_command", { root, command, timeoutS }),
  writeProjectFile: (root: string, path: string, content: string) => invoke<string>("write_project_file", { root, path, content }),
  compileDeck: (id: string, source: string, deckJson: string) => invoke<{ html: string; dir: string }>("compile_deck", { id, source, deckJson }),
  loadDeck: (id: string) => invoke<{ html: string; deck: string }>("load_deck", { id }),
  quarkdownAvailable: () => invoke<boolean>("quarkdown_available"),
};

/** Rust commands inside the app; a browser stand-in during UI development. */
export const core: typeof tauriCore =
  "__TAURI_INTERNALS__" in window ? tauriCore : (devCore as unknown as typeof tauriCore);

// ---------- llama-server ----------

/** Router state of one model: unloaded → loading → loaded → sleeping. */
export type ModelState = "unloaded" | "loading" | "loaded" | "sleeping" | "unknown";

export async function modelStates(s: Status): Promise<Record<string, ModelState>> {
  const res = await fetch(`${s.base_url}/v1/models`, {
    headers: { Authorization: `Bearer ${s.api_key}` },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  const out: Record<string, ModelState> = {};
  for (const m of body.data ?? []) out[m.id] = (m.status?.value ?? "unknown") as ModelState;
  return out;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface StreamResult {
  finishReason: string;
  toolCalls: ToolCall[];
}

export interface StreamStats {
  tokensPerSecond?: number;
  tokens?: number;
  /** Seconds from send until the first token (includes waking the model). */
  firstTokenSeconds?: number;
}

export interface StreamHandlers {
  onContent: (delta: string) => void;
  onReasoning: (delta: string) => void;
  onDone: (stats: StreamStats) => void;
}

/**
 * Loop guard: small models sometimes repeat the same paragraph forever. If the
 * last `win` characters already appeared earlier (twice), the text is looping.
 * Returns the text cut right after its first copy of the repeated block, or null.
 */
export function cutLoop(text: string, win = 160): string | null {
  if (text.length < win * 3) return null;
  const tail = text.slice(-win);
  const first = text.indexOf(tail);
  if (first < 0 || first >= text.length - win) return null;
  const second = text.indexOf(tail, first + 1);
  if (second < 0 || second >= text.length - win) return null;
  // From `first` on, the text repeats with period (second - first): keep one period.
  return text.slice(0, first + (second - first)).trimEnd();
}

/** Template switches for thinking on or off. Effort-controlled models (Inkling/Caveling) ignore enable_thinking and
 * keep their default effort from the engine preset when thinking is on. They cannot fully stop thinking: measured on
 * Caveling, "none" still thinks and answers worse, so "off" maps to "minimal", the fastest setting that kept accuracy. */
/** `level`: reasoning effort to ask for when thinking is on (effort-controlled models only; else the preset's). */
function thinkingKwargs(s: Status, model: string, think: boolean, level?: string): Record<string, unknown> {
  const info = s.modes.find((m) => m.id === model);
  const effort = info?.effort;
  const off = info?.effort_off || "minimal";
  return { enable_thinking: think, ...(effort && !think ? { reasoning_effort: off } : effort && level ? { reasoning_effort: level } : {}) };
}

/** Reasoning levels the user picks in the composer. The budget is sent with each request and overrides the
 * engine preset (checked 2026-12-07; -1 would fall back to the preset, so "Extra" is just very large). */
export type Reasoning = "low" | "medium" | "high" | "extra";
export const REASONING: { id: Reasoning; label: string; budget: number; effort: string; hint: string }[] = [
  { id: "low", label: "Low", budget: 512, effort: "low", hint: "A short check, then the answer" },
  { id: "medium", label: "Medium", budget: 2048, effort: "medium", hint: "Good answers without long waits" },
  { id: "high", label: "High", budget: 8192, effort: "high", hint: "Harder problems: slower start" },
  { id: "extra", label: "Extra", budget: 32768, effort: "high", hint: "Thinks as long as it needs: can take minutes" },
];
export const DEFAULT_REASONING: Reasoning = "medium";

/** Request fields for a reasoning level, or `false` for no thinking. Gemma 4's template ignores
 * enable_thinking=false and thinks anyway (measured 2026-12-07: 700 tokens of thought before a 90-token JSON
 * answer), so "off" also sets the engine's per-request thinking budget to 0, which every template obeys.
 * `effort` overrides the level's reasoning_effort (effort-controlled models only). */
export function thinkingFields(s: Status, model: string, reasoning: Reasoning | false, effort?: string): Record<string, unknown> {
  if (!reasoning) return { chat_template_kwargs: thinkingKwargs(s, model, false), thinking_budget_tokens: 0 };
  const r = REASONING.find((x) => x.id === reasoning) ?? REASONING[1];
  return { chat_template_kwargs: thinkingKwargs(s, model, true, effort ?? r.effort), thinking_budget_tokens: r.budget };
}

/** Ids of the models the engine has loaded right now (router mode: GET /models). */
export async function loadedModels(s: Status): Promise<string[]> {
  try {
    const r = await fetch(`${s.base_url}/models`, { headers: { Authorization: `Bearer ${s.api_key}` } });
    const j = await r.json();
    return (j.data ?? []).filter((m: any) => m.status?.value === "loaded").map((m: any) => m.id as string);
  } catch {
    return [];
  }
}

/** A short, non-streamed completion for helper steps (e.g. search keywords). */
export async function complete(s: Status, model: string, prompt: string, signal?: AbortSignal, maxTokens = 48, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await fetch(`${s.base_url}/v1/chat/completions`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.api_key}` },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
      temperature: 0,
      ...extra,
      ...thinkingFields(s, model, false),
    }),
  });
  const j = await r.json();
  return j.choices?.[0]?.message?.content ?? "";
}

/**
 * Reads a prompt into the engine's cache and answers 1 token, so the real request only reads what is new.
 * Called while the user types: on a 26B model the ~900-token system prompt + tools alone take ~30 s to read.
 * The body must render exactly like streamChat's (same tools, same thinking flags) or the cache won't match.
 */
export async function prefill(
  s: Status,
  opts: { model: string; messages: ChatMessage[]; reasoning: Reasoning; signal: AbortSignal; tools?: unknown[] },
): Promise<void> {
  await fetch(`${s.base_url}/v1/chat/completions`, {
    method: "POST",
    signal: opts.signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.api_key}` },
    body: JSON.stringify({
      model: opts.model,
      messages: opts.messages,
      max_tokens: 1,
      ...thinkingFields(s, opts.model, opts.reasoning),
      ...(opts.tools?.length ? { tools: opts.tools } : {}),
    }),
  }).then((r) => r.body?.cancel());
}

/** Streams an OpenAI-style chat completion from llama-server (SSE). */
export async function streamChat(
  s: Status,
  opts: { model: string; messages: ChatMessage[]; reasoning: Reasoning | false; signal: AbortSignal; tools?: unknown[]; toolChoice?: "auto" | "required" | "none"; effort?: string; noDry?: boolean },
  h: StreamHandlers,
): Promise<StreamResult> {
  const started = performance.now();
  let firstToken: number | undefined;
  const res = await fetch(`${s.base_url}/v1/chat/completions`, {
    method: "POST",
    signal: opts.signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.api_key}` },
    body: JSON.stringify({
      model: opts.model,
      messages: opts.messages,
      stream: true,
      ...thinkingFields(s, opts.model, opts.reasoning, opts.effort),
      // DRY penalises repeated sequences: it stops chat loops, but corrupts code, where repetition is normal
      // (measured: `m.group(3)` written as `m.groups(3)`, a regex mutated on its second use).
      ...(opts.noDry ? { dry_multiplier: 0 } : {}),
      ...(opts.tools?.length ? { tools: opts.tools, ...(opts.toolChoice ? { tool_choice: opts.toolChoice } : {}) } : {}),
    }),
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(text || `HTTP ${res.status}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const stats: StreamStats = {};
  const calls: ToolCall[] = [];
  let finishReason = "stop";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      const delta = chunk.choices?.[0]?.delta ?? {};
      if (delta.reasoning_content || delta.content) {
        firstToken ??= performance.now();
      }
      // Tool calls arrive in pieces, keyed by index; the arguments string is concatenated.
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].function.name += tc.function.name;
        if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
      }
      const fr = chunk.choices?.[0]?.finish_reason;
      if (fr) finishReason = fr;
      if (delta.reasoning_content) h.onReasoning(delta.reasoning_content);
      if (delta.content) h.onContent(delta.content);
      if (chunk.timings) {
        stats.tokensPerSecond = chunk.timings.predicted_per_second;
        stats.tokens = chunk.timings.predicted_n;
      }
    }
  }
  if (firstToken) stats.firstTokenSeconds = (firstToken - started) / 1000;
  h.onDone(stats);
  const toolCalls = calls.filter((c) => c && c.function.name);
  toolCalls.forEach((c, i) => (c.id ||= `call_${Date.now()}_${i}`));
  return { finishReason: toolCalls.length ? "tool_calls" : finishReason, toolCalls };
}
