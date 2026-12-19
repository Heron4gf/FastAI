// Browser-only stand-in for the Rust commands, used when the UI runs in a plain browser
// (`npm run dev`) for UI work. It talks to an engine the desktop app already started.
// Set VITE_LOCALAI_KEY in app/.env.local (gitignored). Never used inside the Tauri app.
import type { Config, Status } from "./api";

const env = (import.meta as any).env ?? {};
const modes = [
  { id: "fast", label: "Fast", description: "Quick answers, short thinking", model_file: "Qwen3.5-2B-Q4_0.gguf", available: true },
  { id: "medium", label: "Medium", description: "Balanced speed and quality", model_file: "Qwen3.5-4B-Q4_0.gguf", available: true },
  { id: "smart", label: "Smart", description: "Best answers, thinks longer", model_file: "Qwen3.6-35B-A3B-UD-IQ4_NL.gguf", available: false },
];

const status = (): Status => ({
  running: true,
  base_url: env.VITE_LOCALAI_URL ?? "http://127.0.0.1:39217",
  lan_url: null,
  api_key: env.VITE_LOCALAI_KEY ?? "",
  data_dir: "(browser dev mode)",
  idle_seconds: 180,
  share_on_lan: false,
  modes,
  error: null,
});

const config = (): Config => ({
  port: 39217,
  idle_seconds: 180,
  share_on_lan: false,
  threads: 0,
  llama_dir: "",
  model_dirs: [],
  modes: modes.map((m) => ({ ...m, custom: false, effort_off: "", reasoning_budget: 256, mtp: false, draft_file: "", sampling: {}, preset: {}, ctx: 8192 })),
});

export const devCore = {
  setup: async () => ({
    hardware: { os: "windows", arch: "aarch64", ram_gb: 32, cpu_threads: 12, vulkan: true },
    items: [],
    evals: {},
    backend: "cpu",
    message: "Ready",
    engine_ready: true,
    estimates: {},
  }),
  setBusy: async (_: boolean) => {},
  downloadMode: async (_: string) => {},
  systemPrompt: async () => "You are FastAI. Today is {{date}}. Reply in the user's language.",
  fetchUrl: async (url: string) => ({ name: url, kind: "link" as const, text: "", error: "not available in browser dev mode" }),
  status: async () => status(),
  config: async () => config(),
  saveConfig: async (_: Config) => status(),
  restart: async () => status(),
  scanModels: async () => modes.map((m) => ({ file: m.model_file, name: m.model_file.replace(/\.gguf$/, ""), source: "FastAI", size: 4e9, complete: true, catalog: true })),
  setModeModel: async () => status(),
  loadThreads: async () => localStorage.getItem("dev-threads") ?? "[]",
  saveThreads: async (json: string) => localStorage.setItem("dev-threads", json),
  openDataDir: async () => {},
  logTail: async () => "(not available in browser dev mode)",
  // Browser preview only: settings sections render with sample data.
  settings: async () => ({ web: { enabled: true, provider: "duckduckgo", searxng_url: "", brave_key: "", results: 5, read_pages: 2 }, mcp: [], skills_enabled: [], sleep: { enabled: false, idle_minutes: 10, ac_only: true }, memory: { auto_save: true, recall: true } }),
  saveSettings: async () => {},
  skills: async () => [],
  prompts: async () => [],
  runtimes: async () => ({ node: true, uv: false }),
  // Memory, dreams, projects: in-browser stand-ins (no folders or terminal in a plain browser).
  memories: async () => JSON.parse(localStorage.getItem("dev-mem") ?? "[]"),
  addMemory: async (text: string, source: string) => {
    const all = JSON.parse(localStorage.getItem("dev-mem") ?? "[]");
    all.push({ id: String(Date.now()), text, source, created: Date.now() });
    localStorage.setItem("dev-mem", JSON.stringify(all));
    return all;
  },
  updateMemory: async () => JSON.parse(localStorage.getItem("dev-mem") ?? "[]"),
  deleteMemory: async (id: string) => {
    const all = JSON.parse(localStorage.getItem("dev-mem") ?? "[]").filter((m: any) => id !== "*" && m.id !== id);
    localStorage.setItem("dev-mem", JSON.stringify(all));
    return all;
  },
  dreams: async () => ({ dreams: [], done: {} }),
  saveDream: async () => {},
  deleteDream: async () => {},
  onAcPower: async () => true,
  availableRamGb: async () => 0,
  projects: async () => [],
  saveProject: async () => [],
  deleteProject: async () => [],
  scanProject: async () => {
    throw new Error("Projects need the desktop app.");
  },
  readProjectFile: async () => "",
  runCommand: async () => ({ output: "", exit_code: 1, timed_out: false, seconds: 0 }),
  writeProjectFile: async () => "",
};
