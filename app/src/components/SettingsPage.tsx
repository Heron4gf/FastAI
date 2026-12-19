import { useEffect, useState } from "react";
import {
  ArrowLeft, Check, ChevronRight, Copy, Cpu, Download, Eye, EyeOff, FileText, FolderOpen, Globe, HardDrive, Loader2,
  Plug, Plus, RefreshCw, Search, Sparkles, Square, Trash2, Wifi, X, Brain, Moon,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  core, SLOW_TOK_S, type AppSettings, type Config, type LocalModel, type McpServer, type ModelState, type SavedPrompt, type SearchOutput,
  type SetupState, type Skill, type Status, type Memory, type Dream,
} from "../lib/api";
import { COMING_SOON, MCP_MARKETPLACE, RUNTIME_HELP, SKILL_CATALOG, parseSkillMd, type McpEntry, type SkillEntry } from "../lib/marketplace";
import { StateDot } from "./Composer";
import { detail } from "./DownloadsPanel";

interface Props {
  status: Status;
  states: Record<string, ModelState>;
  setup: SetupState | null;
  onClose: () => void;
  onStatus: (s: Status) => void;
}

const SECTIONS = [
  { id: "general", label: "General", icon: Cpu },
  { id: "models", label: "Models", icon: HardDrive },
  { id: "web", label: "Web search", icon: Globe },
  { id: "connectors", label: "Connectors", icon: Plug },
  { id: "skills", label: "Skills", icon: Sparkles },
  { id: "prompts", label: "Prompts", icon: FileText },
  { id: "memory", label: "Memory", icon: Brain },
  { id: "sleep", label: "Sleep & dreams", icon: Moon },
  { id: "api", label: "API & devices", icon: Wifi },
  { id: "storage", label: "Storage & logs", icon: FolderOpen },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

const external = (url: string) => ("__TAURI_INTERNALS__" in window ? openUrl(url).catch(() => {}) : window.open(url, "_blank"));

export function SettingsPage(p: Props) {
  const [section, setSection] = useState<SectionId>("general");
  const [cfg, setCfg] = useState<Config | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);

  useEffect(() => {
    core.config().then(setCfg);
    core.settings().then(setSettings);
  }, []);

  const applyCfg = async (next: Config) => {
    setCfg(next);
    p.onStatus(await core.saveConfig(next));
  };
  const applySettings = async (next: AppSettings) => {
    setSettings(next);
    await core.saveSettings(next);
  };

  return (
    <div className="flex h-full w-full">
      <nav className="flex w-56 shrink-0 flex-col border-r border-line bg-panel p-3">
        <button onClick={p.onClose} className="mb-4 flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-fg">
          <ArrowLeft size={15} /> Back to chat
        </button>
        <div className="px-2 pb-2 text-[11px] font-medium tracking-wider text-faint uppercase">Settings</div>
        {SECTIONS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            onClick={() => setSection(id)}
            className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] ${
              section === id ? "bg-hover text-fg" : "text-muted hover:bg-raised hover:text-fg"
            }`}
          >
            <Icon size={15} /> {label}
          </button>
        ))}
      </nav>
      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-8 py-8">
          {!cfg || !settings ? (
            <Loader2 className="animate-spin text-muted" />
          ) : section === "general" ? (
            <General cfg={cfg} status={p.status} apply={applyCfg} onStatus={p.onStatus} />
          ) : section === "models" ? (
            <Models cfg={cfg} setCfg={setCfg} apply={applyCfg} {...p} />
          ) : section === "web" ? (
            <WebSearch settings={settings} apply={applySettings} />
          ) : section === "connectors" ? (
            <Connectors settings={settings} apply={applySettings} />
          ) : section === "skills" ? (
            <Skills settings={settings} reloadSettings={() => core.settings().then(setSettings)} apply={applySettings} />
          ) : section === "prompts" ? (
            <Prompts />
          ) : section === "memory" ? (
            <MemorySection settings={settings} apply={applySettings} />
          ) : section === "sleep" ? (
            <SleepSection settings={settings} apply={applySettings} />
          ) : section === "api" ? (
            <Api status={p.status} />
          ) : (
            <Storage status={p.status} />
          )}
        </div>
      </main>
    </div>
  );
}

// ---------- sections ----------

function MemorySection({ settings, apply }: { settings: AppSettings; apply: (s: AppSettings) => void }) {
  const [items, setItems] = useState<Memory[] | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => {
    core.memories().then(setItems).catch(() => setItems([]));
  }, []);
  const mem = settings.memory;
  return (
    <>
      <Title title="Memory" sub="Short facts about you that the assistant brings into later chats, like a colleague who remembers how you work. Stored only on this computer." />
      <Card>
        <Row label="Save memories automatically" hint="After each answer, the model notes lasting facts from your message (your role, languages, preferences). Never task details.">
          <Toggle on={mem.auto_save} onChange={(v) => apply({ ...settings, memory: { ...mem, auto_save: v } })} />
        </Row>
        <Row label="Use memories in answers" hint="The most relevant memories are added to your message, so the model can take them into account.">
          <Toggle on={mem.recall} onChange={(v) => apply({ ...settings, memory: { ...mem, recall: v } })} />
        </Row>
      </Card>
      <div className="mt-6 mb-2 flex items-center">
        <h3 className="flex-1 text-[13px] font-medium">What it remembers {items ? `(${items.length})` : ""}</h3>
        {!!items?.length && (
          <Btn onClick={async () => confirm("Delete all memories? This can't be undone.") && setItems(await core.deleteMemory("*"))}>
            <Trash2 size={13} /> Delete all
          </Btn>
        )}
      </div>
      <Card className="space-y-2">
        <form
          className="flex gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (draft.trim()) setItems(await core.addMemory(draft, "user"));
            setDraft("");
          }}
        >
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Add a memory, e.g. The user prefers answers in Italian"
            className="flex-1 rounded-lg border border-line bg-bg px-3 py-1.5 text-[13px] outline-none focus:border-faint"
          />
          <Btn primary type="submit" disabled={!draft.trim()}>
            <Plus size={13} /> Add
          </Btn>
        </form>
        {items?.length === 0 && <p className="py-3 text-center text-[12.5px] text-faint">Nothing yet.</p>}
        {items?.map((m) => (
          <div key={m.id} className="group flex items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-hover">
            {editing === m.id ? (
              <input
                autoFocus
                defaultValue={m.text}
                onBlur={async (e) => {
                  setItems(await core.updateMemory(m.id, e.target.value));
                  setEditing(null);
                }}
                onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                className="flex-1 rounded bg-bg px-2 py-0.5 text-[13px] outline-none ring-1 ring-accent"
              />
            ) : (
              <button className="flex-1 text-left text-[13px]" onClick={() => setEditing(m.id)} title="Click to edit">
                {m.text}
                <span className="ml-2 text-[11px] text-faint">{m.source === "user" ? "added by you" : "saved from a chat"} · {new Date(m.created).toLocaleDateString()}</span>
              </button>
            )}
            <button onClick={async () => setItems(await core.deleteMemory(m.id))} className="rounded p-1 text-faint opacity-0 hover:text-err group-hover:opacity-100" title="Delete">
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </Card>
    </>
  );
}

function SleepSection({ settings, apply }: { settings: AppSettings; apply: (s: AppSettings) => void }) {
  const [dreams, setDreams] = useState<Dream[] | null>(null);
  const load = () => core.dreams().then((d) => setDreams([...d.dreams].reverse())).catch(() => setDreams([]));
  useEffect(() => {
    load();
  }, []);
  const sl = settings.sleep;
  return (
    <>
      <Title
        title="Sleep & dreams"
        sub="While you're away, the local model looks back at past chats and writes 'dreams': short, anonymous notes about what kind of work it did (e.g. 'searched a long manual for one value'). They will later help train a better local model."
      />
      <Card>
        <Row label="Sleep" hint="Dream about past chats when the computer is idle. Stops the moment you touch the app.">
          <Toggle on={sl.enabled} onChange={(v) => apply({ ...settings, sleep: { ...sl, enabled: v } })} />
        </Row>
        <Row label="Start after" hint="Time without using the app.">
          <Select
            value={sl.idle_minutes}
            onChange={(v) => apply({ ...settings, sleep: { ...sl, idle_minutes: Number(v) } })}
            options={[["5", "5 minutes"], ["10", "10 minutes"], ["30", "30 minutes"], ["60", "1 hour"]]}
          />
        </Row>
        <Row label="Only when plugged in" hint="Laptops on battery don't dream (saves battery and heat).">
          <Toggle on={sl.ac_only} onChange={(v) => apply({ ...settings, sleep: { ...sl, ac_only: v } })} />
        </Row>
      </Card>
      <p className="mt-3 text-[12px] text-muted">
        Privacy: dreams are written by the model on this computer and saved only here. They describe skills, not content: the model picks from fixed
        lists, and a check rejects any dream that contains a number, an address, a code, or a name or other word from the chat that could identify
        someone. Nothing is sent anywhere.
      </p>
      <div className="mt-6 mb-2 flex items-center">
        <h3 className="flex-1 text-[13px] font-medium">Dreams {dreams ? `(${dreams.length})` : ""}</h3>
        {!!dreams?.length && (
          <Btn
            onClick={async () => {
              if (!confirm("Delete all dreams? This can't be undone.")) return;
              await core.deleteDream("*");
              load();
            }}
          >
            <Trash2 size={13} /> Delete all
          </Btn>
        )}
      </div>
      <Card className="space-y-1">
        {dreams?.length === 0 && <p className="py-3 text-center text-[12.5px] text-faint">No dreams yet. Turn on Sleep and leave the app idle.</p>}
        {dreams?.map((d) => (
          <div key={d.id} className="group flex items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-hover">
            <div className="flex-1 text-[13px]">
              {d.text}
              <div className="text-[11px] text-faint">{new Date(d.created).toLocaleString()}</div>
            </div>
            <button
              onClick={async () => {
                await core.deleteDream(d.id);
                load();
              }}
              className="rounded p-1 text-faint opacity-0 hover:text-err group-hover:opacity-100"
              title="Delete"
            >
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </Card>
    </>
  );
}

const IDLE = [
  [60, "1 minute"],
  [180, "3 minutes"],
  [600, "10 minutes"],
  [1800, "30 minutes"],
  [0, "Never"],
] as const;

function General({ cfg, status, apply, onStatus }: { cfg: Config; status: Status; apply: (c: Config) => void; onStatus: (s: Status) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Title title="General" sub="How the local engine runs on this computer." />
      <Card>
        <Row label="Engine" hint={status.error ?? "llama.cpp, running in the background"}>
          <span className={`text-[13px] ${status.running ? "text-ok" : "text-err"}`}>{status.running ? "Running" : "Stopped"}</span>
        </Row>
        <Row label="Unload the model when idle for" hint="Frees memory. Your next message loads it again in a few seconds.">
          <Select value={cfg.idle_seconds} onChange={(v) => apply({ ...cfg, idle_seconds: Number(v) })} options={IDLE.map(([v, l]) => [String(v), l])} />
        </Row>
        <Row label="CPU threads for writing" hint="0 = automatic (fastest on most machines).">
          <input
            type="number"
            min={0}
            max={64}
            value={cfg.threads}
            onChange={(e) => apply({ ...cfg, threads: Number(e.target.value) })}
            className="w-20 rounded-lg border border-line bg-bg px-2 py-1 text-[13px] outline-none"
          />
        </Row>
        <Row label="Restart engine" hint="Use if something seems stuck.">
          <Btn
            onClick={async () => {
              setBusy(true);
              onStatus(await core.restart());
              setBusy(false);
            }}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Restart
          </Btn>
        </Row>
      </Card>
    </>
  );
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/** Which model a mode uses: the recommended one, or any GGUF found on this computer. */
function ModelPicker({ mode, found, busy, onPick }: { mode: Config["modes"][number]; found: LocalModel[] | null; busy: boolean; onPick: (file: string) => void }) {
  const current = found?.find((f) => f.file === mode.model_file);
  const sources = [...new Set((found ?? []).map((f) => f.source))];
  return (
    <div className="mt-3 flex items-center gap-2">
      <select
        value={mode.custom ? mode.model_file : ""}
        disabled={busy || !found}
        onChange={(e) => onPick(e.target.value)}
        className="min-w-0 flex-1 rounded-lg border border-line bg-bg px-2 py-1 text-[12.5px] outline-none"
      >
        <option value="">Recommended for this computer{!mode.custom ? ` · ${mode.model_file}` : ""}</option>
        {mode.custom && !current && <option value={mode.model_file}>Missing: {mode.model_file}</option>}
        {sources.map((src) => (
          <optgroup key={src} label={src}>
            {found!
              .filter((f) => f.source === src)
              .map((f) => (
                <option key={f.file} value={f.file} disabled={!f.complete}>
                  {f.name} · {gb(f.size)}
                  {f.catalog ? " · tested" : ""}
                  {!f.complete ? " · incomplete" : ""}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
      {busy && <Loader2 size={14} className="animate-spin text-muted" />}
    </div>
  );
}

function Models({ cfg, setCfg, apply, status, states, setup, onStatus }: Props & { cfg: Config; setCfg: (c: Config) => void; apply: (c: Config) => void }) {
  const [found, setFound] = useState<LocalModel[] | null>(null);
  const [picking, setPicking] = useState<string | null>(null);
  const rescan = () => core.scanModels().then(setFound).catch(() => setFound([]));
  useEffect(() => {
    rescan();
  }, []);
  const pick = async (modeId: string, file: string) => {
    setPicking(modeId);
    try {
      onStatus(await core.setModeModel(modeId, file));
      setCfg(await core.config());
    } catch (e) {
      alert(String(e));
    }
    setPicking(null);
  };
  const setDirs = async (model_dirs: string[]) => {
    await apply({ ...cfg, model_dirs });
    rescan();
  };
  return (
    <>
      <Title title="Models" sub="Each mode uses one model, picked for this computer. Bigger modes answer better but slower. You can also pick any model already on this computer." />
      {setup && (
        <p className="-mt-3 mb-5 text-[12.5px] text-muted">
          This computer: {setup.hardware.ram_gb.toFixed(0)} GB RAM · {setup.hardware.cpu_threads} CPU threads · engine on {setup.backend.toUpperCase()}
        </p>
      )}
      <div className="space-y-3">
        {cfg.modes.map((m) => {
          const info = status.modes.find((x) => x.id === m.id);
          const item = setup?.items.find((x) => x.id === m.model_file);
          const ev = setup?.evals[m.id];
          const est = setup?.estimates[m.id];
          return (
            <Card key={m.id}>
              <div className="flex items-center gap-2">
                <span className="text-[14px] font-medium">{m.label}</span>
                <StateDot state={states[m.id]} />
                <span className="text-[12px] text-faint">{m.description}</span>
                <span className="flex-1" />
                {ev && ev.tok_s > 0 && (
                  <span className={`text-[12px] ${ev.tok_s < SLOW_TOK_S ? "text-warn" : "text-muted"}`}>
                    {ev.tok_s.toFixed(0)} tok/s · {ev.passed}/{ev.total} checks
                  </span>
                )}
              </div>
              <ModelPicker mode={m} found={found} busy={picking === m.id} onPick={(f) => pick(m.id, f)} />
              <div className="mt-1 truncate font-mono text-[11.5px] text-faint" title={m.model_file}>
                {m.model_file}
                {m.draft_file ? " + speed booster" : ""}
                {m.custom && !Object.keys(m.sampling).length ? " · engine default settings" : ""}
              </div>
              {!info?.available && item && (
                <div className="mt-3 flex items-center gap-3">
                  {item.state === "optional" ? (
                    <Btn onClick={() => core.downloadMode(m.id)}>
                      <Download size={13} /> Download {(item.total / 1e9).toFixed(1)} GB
                      {est ? ` · about ${Math.round(est)} tok/s here` : ""}
                    </Btn>
                  ) : (
                    <>
                      <span className="text-[12.5px] text-muted">{detail(item)}</span>
                      {(item.state === "downloading" || item.state === "queued") && (
                        <Btn onClick={() => core.cancelDownload(item.id)}>
                          <Square size={11} /> Stop
                        </Btn>
                      )}
                    </>
                  )}
                </div>
              )}
            </Card>
          );
        })}
      </div>
      <h3 className="mt-8 mb-2 text-[13px] font-medium">Where models are found</h3>
      <Card>
        <p className="text-[12px] text-muted">
          The app's own folder, LM Studio, the Hugging Face cache and Ollama are checked automatically. Add any other folder that holds .gguf files.
        </p>
        {cfg.model_dirs.map((d) => (
          <div key={d} className="group mt-2 flex items-center gap-2 rounded-lg px-2 py-1 hover:bg-hover">
            <FolderOpen size={13} className="text-muted" />
            <code className="flex-1 truncate font-mono text-[12px]">{d}</code>
            <button onClick={() => setDirs(cfg.model_dirs.filter((x) => x !== d))} className="p-1 text-faint opacity-0 hover:text-err group-hover:opacity-100" title="Remove">
              <Trash2 size={13} />
            </button>
          </div>
        ))}
        <div className="mt-3 flex items-center gap-2">
          <Btn
            onClick={async () => {
              const sel = await openDialog({ directory: true, multiple: false }).catch(() => null);
              if (typeof sel === "string" && !cfg.model_dirs.includes(sel)) setDirs([...cfg.model_dirs, sel]);
            }}
          >
            <Plus size={13} /> Add folder
          </Btn>
          <Btn onClick={() => (setFound(null), rescan())}>
            <RefreshCw size={13} /> Scan again
          </Btn>
          <span className="text-[12px] text-faint">{found ? `${found.length} models found` : "Scanning…"}</span>
        </div>
      </Card>
    </>
  );
}

function WebSearch({ settings, apply }: { settings: AppSettings; apply: (s: AppSettings) => void }) {
  const w = settings.web;
  const set = (patch: Partial<typeof w>) => apply({ ...settings, web: { ...w, ...patch } });
  const [q, setQ] = useState("");
  const [test, setTest] = useState<SearchOutput | "loading" | null>(null);
  const [showKey, setShowKey] = useState(false);
  return (
    <>
      <Title title="Web search" sub="The assistant searches the web on its own when a question needs current information." />
      <Card>
        <Row label="Allow web search" hint="Search queries leave your computer; your chats do not.">
          <Toggle on={w.enabled} onChange={(v) => set({ enabled: v })} />
        </Row>
      </Card>
      <h3 className="mt-6 mb-2 text-[13px] font-medium">Search provider</h3>
      <div className="space-y-2">
        {(
          [
            ["duckduckgo", "DuckDuckGo", "Works out of the box. No account, no key."],
            ["searxng", "SearXNG", "Your own (or a trusted) SearXNG instance. Private and configurable."],
            ["brave", "Brave Search API", "Reliable, with a free tier. Needs an API key."],
          ] as const
        ).map(([id, name, hint]) => (
          <label
            key={id}
            className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 ${w.provider === id ? "border-accent bg-accent/5" : "border-line hover:bg-raised"}`}
          >
            <input type="radio" checked={w.provider === id} onChange={() => set({ provider: id })} className="mt-1 accent-[var(--color-accent)]" />
            <div className="flex-1">
              <div className="text-[13px] font-medium">{name}</div>
              <div className="text-[12px] text-muted">{hint}</div>
              {id === "searxng" && w.provider === "searxng" && (
                <input
                  value={w.searxng_url}
                  onChange={(e) => set({ searxng_url: e.target.value })}
                  placeholder="https://searx.example.org"
                  className="mt-2 w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 font-mono text-[12.5px] outline-none"
                />
              )}
              {id === "brave" && w.provider === "brave" && (
                <div className="mt-2 flex items-center gap-1 rounded-lg border border-line bg-bg px-2.5 py-1">
                  <input
                    type={showKey ? "text" : "password"}
                    value={w.brave_key}
                    onChange={(e) => set({ brave_key: e.target.value })}
                    placeholder="Brave Search API key"
                    className="flex-1 bg-transparent font-mono text-[12.5px] outline-none"
                  />
                  <button onClick={() => setShowKey(!showKey)} className="p-1 text-muted hover:text-fg">
                    {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                </div>
              )}
            </div>
          </label>
        ))}
      </div>
      <Card className="mt-6">
        <Row label="Results to read" hint="How many results the assistant sees.">
          <Select value={w.results} onChange={(v) => set({ results: Number(v) })} options={[3, 5, 8, 10].map((n) => [String(n), String(n)])} />
        </Row>
        <Row label="Pages to open" hint="The top results are opened and read for better answers (slower).">
          <Select value={w.read_pages} onChange={(v) => set({ read_pages: Number(v) })} options={[0, 1, 2, 3, 4].map((n) => [String(n), String(n)])} />
        </Row>
      </Card>
      <h3 className="mt-6 mb-2 text-[13px] font-medium">Try it</h3>
      <div className="flex gap-2">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && q && (setTest("loading"), core.webSearch(q).then(setTest))}
          placeholder="Search something…"
          className="flex-1 rounded-lg border border-line bg-bg px-3 py-1.5 text-[13px] outline-none"
        />
        <Btn onClick={() => q && (setTest("loading"), core.webSearch(q).then(setTest))}>
          <Search size={13} /> Search
        </Btn>
      </div>
      {test === "loading" && <Loader2 size={16} className="mt-3 animate-spin text-muted" />}
      {test && test !== "loading" && (
        <div className="mt-3 space-y-2">
          {test.error && <p className="text-[12.5px] text-err">{test.error}</p>}
          {test.results.map((r, i) => (
            <button key={i} onClick={() => external(r.url)} className="block w-full rounded-lg border border-line p-2.5 text-left hover:bg-raised">
              <div className="text-[13px] text-accent">{r.title}</div>
              <div className="truncate text-[11.5px] text-faint">{r.url}</div>
              <div className="mt-0.5 line-clamp-2 text-[12px] text-muted">{r.snippet}</div>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function Connectors({ settings, apply }: { settings: AppSettings; apply: (s: AppSettings) => void }) {
  const [runtimes, setRuntimes] = useState<Record<string, boolean>>({});
  const [configuring, setConfiguring] = useState<McpEntry | null>(null);
  const [custom, setCustom] = useState(false);
  const [testing, setTesting] = useState<Record<string, string | string[]>>({});
  useEffect(() => {
    core.runtimes().then(setRuntimes);
  }, []);

  const save = (servers: McpServer[]) => apply({ ...settings, mcp: servers });
  const runTest = async (s: McpServer) => {
    setTesting((t) => ({ ...t, [s.id]: "testing…" }));
    try {
      setTesting((t) => ({ ...t, [s.id]: [] as string[] }));
      const tools = await core.mcpTest(s);
      setTesting((t) => ({ ...t, [s.id]: tools }));
    } catch (e: any) {
      setTesting((t) => ({ ...t, [s.id]: `Error: ${e}` }));
    }
  };
  const install = async (server: McpServer) => {
    const servers = [...settings.mcp.filter((x) => x.id !== server.id), server];
    await save(servers);
    setConfiguring(null);
    setCustom(false);
    runTest(server);
  };

  return (
    <>
      <Title title="Connectors" sub="MCP servers give the assistant new tools, such as GitHub. Access to your files is built in." />
      <h3 className="mb-2 text-[13px] font-medium">Installed</h3>
      {settings.mcp.length === 0 && <p className="mb-4 text-[12.5px] text-muted">None yet. Pick one from the marketplace below.</p>}
      <div className="space-y-2">
        {settings.mcp.map((s) => {
          const t = testing[s.id];
          return (
            <Card key={s.id}>
              <div className="flex items-center gap-3">
                <ConnectorIcon source={s.source} />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium">{s.name}</div>
                  <div className="truncate font-mono text-[11.5px] text-faint">{[s.command, ...s.args].join(" ")}</div>
                </div>
                <Btn onClick={() => runTest(s)}>Test</Btn>
                <Toggle on={s.enabled} onChange={(v) => save(settings.mcp.map((x) => (x.id === s.id ? { ...x, enabled: v } : x)))} />
                <button onClick={() => save(settings.mcp.filter((x) => x.id !== s.id))} className="p-1 text-faint hover:text-err" title="Remove">
                  <Trash2 size={14} />
                </button>
              </div>
              {t !== undefined && (
                <div className={`mt-2 text-[12px] ${typeof t === "string" && t.startsWith("Error") ? "text-err" : "text-muted"}`}>
                  {typeof t === "string" ? (
                    t
                  ) : t.length ? (
                    <>
                      <Check size={12} className="mr-1 inline text-ok" />
                      {t.length} tools: {t.join(", ")}
                    </>
                  ) : (
                    <span className="flex items-center gap-1.5">
                      <Loader2 size={12} className="animate-spin" /> Starting (the first time it may download the server)…
                    </span>
                  )}
                </div>
              )}
            </Card>
          );
        })}
      </div>

      <div className="mt-8 mb-2 flex items-center">
        <h3 className="flex-1 text-[13px] font-medium">Marketplace</h3>
        <Btn onClick={() => setCustom(true)}>
          <Plus size={13} /> Add custom
        </Btn>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {MCP_MARKETPLACE.map((e) => {
          const installed = settings.mcp.some((s) => s.source === e.id);
          const hasRuntime = runtimes[e.runtime];
          return (
            <Card key={e.id} className="flex flex-col">
              <div className="flex items-center gap-2">
                <ConnectorIcon source={e.id} />
                <span className="text-[13px] font-medium">{e.name}</span>
                <span className="flex-1" />
                <span className={`rounded px-1.5 text-[10.5px] ${hasRuntime === false ? "bg-warn/15 text-warn" : "bg-raised text-faint"}`}>
                  {RUNTIME_HELP[e.runtime].label}
                </span>
              </div>
              <p className="mt-1 flex-1 text-[12px] text-muted">{e.description}</p>
              <div className="mt-2 flex items-center gap-2">
                {installed ? (
                  <span className="text-[12px] text-ok">Installed</span>
                ) : hasRuntime === false ? (
                  <button onClick={() => external(RUNTIME_HELP[e.runtime].url)} className="text-[12px] text-warn underline">
                    Needs {RUNTIME_HELP[e.runtime].label}: install it first
                  </button>
                ) : (
                  <Btn onClick={() => (e.fields.length ? setConfiguring(e) : install(fromEntry(e, {})))}>
                    <Download size={13} /> Install
                  </Btn>
                )}
                <span className="flex-1" />
                <button onClick={() => external(e.link)} className="text-[11.5px] text-faint hover:text-fg">
                  Details
                </button>
              </div>
            </Card>
          );
        })}
      </div>
      <h3 className="mt-8 mb-2 text-[13px] font-medium">Coming soon</h3>
      <div className="grid grid-cols-2 gap-2">
        {COMING_SOON.map((c) => (
          <Card key={c.id} className="flex flex-col opacity-60">
            <div className="flex items-center gap-2">
              <ConnectorIcon source={c.id} />
              <span className="text-[13px] font-medium">{c.name}</span>
              <span className="flex-1" />
              <span className="rounded bg-raised px-1.5 text-[10.5px] text-faint">Soon</span>
            </div>
            <p className="mt-1 text-[12px] text-muted">{c.description}</p>
          </Card>
        ))}
      </div>
      {configuring && <ConfigureEntry entry={configuring} onCancel={() => setConfiguring(null)} onInstall={(vals) => install(fromEntry(configuring, vals))} />}
      {custom && <CustomServer onCancel={() => setCustom(false)} onInstall={install} />}
    </>
  );
}

function fromEntry(e: McpEntry, vals: Record<string, string>): McpServer {
  const args = [...e.args];
  const env: Record<string, string> = {};
  for (const f of e.fields) {
    const v = (vals[f.key] ?? "").trim();
    if (!v) continue;
    if (f.target === "arg") args.push(v);
    else if (f.name) env[f.name] = v;
  }
  return { id: e.id, name: e.name, command: e.command, args, env, enabled: true, source: e.id };
}

function ConfigureEntry({ entry, onCancel, onInstall }: { entry: McpEntry; onCancel: () => void; onInstall: (v: Record<string, string>) => void }) {
  const [vals, setVals] = useState<Record<string, string>>({});
  const missing = entry.fields.some((f) => !f.optional && !vals[f.key]?.trim());
  return (
    <Modal title={`Install ${entry.name}`} onClose={onCancel}>
      {entry.fields.map((f) => (
        <label key={f.key} className="mb-3 block">
          <div className="mb-1 text-[12.5px] text-muted">{f.label}</div>
          <div className="flex gap-2">
            <input
              type={f.kind === "secret" ? "password" : "text"}
              value={vals[f.key] ?? ""}
              onChange={(e) => setVals({ ...vals, [f.key]: e.target.value })}
              placeholder={f.placeholder}
              className="flex-1 rounded-lg border border-line bg-bg px-2.5 py-1.5 font-mono text-[12.5px] outline-none"
            />
            {f.kind === "path" && (
              <Btn
                onClick={async () => {
                  const sel = await openDialog({ directory: !f.placeholder?.includes("."), multiple: false }).catch(() => null);
                  if (typeof sel === "string") setVals({ ...vals, [f.key]: sel });
                }}
              >
                Browse
              </Btn>
            )}
          </div>
        </label>
      ))}
      <div className="mt-4 flex justify-end gap-2">
        <Btn onClick={onCancel}>Cancel</Btn>
        <Btn primary disabled={missing} onClick={() => onInstall(vals)}>
          Install
        </Btn>
      </div>
    </Modal>
  );
}

function CustomServer({ onCancel, onInstall }: { onCancel: () => void; onInstall: (s: McpServer) => void }) {
  const [name, setName] = useState("");
  const [cmd, setCmd] = useState("");
  const [env, setEnv] = useState("");
  const parts = cmd.match(/"[^"]*"|\S+/g)?.map((x) => x.replace(/^"|"$/g, "")) ?? [];
  return (
    <Modal title="Add a custom connector" onClose={onCancel}>
      <Field label="Name" value={name} onChange={setName} placeholder="My server" />
      <Field label="Command" value={cmd} onChange={setCmd} placeholder="npx -y @some/mcp-server --flag value" mono />
      <label className="mb-3 block">
        <div className="mb-1 text-[12.5px] text-muted">Environment variables (one per line, NAME=value)</div>
        <textarea
          value={env}
          onChange={(e) => setEnv(e.target.value)}
          rows={3}
          className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 font-mono text-[12.5px] outline-none"
        />
      </label>
      <div className="mt-4 flex justify-end gap-2">
        <Btn onClick={onCancel}>Cancel</Btn>
        <Btn
          primary
          disabled={!name.trim() || !parts.length}
          onClick={() =>
            onInstall({
              id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `server-${Date.now()}`,
              name: name.trim(),
              command: parts[0],
              args: parts.slice(1),
              env: Object.fromEntries(
                env
                  .split("\n")
                  .map((l) => l.split("="))
                  .filter((kv) => kv[0]?.trim() && kv.length > 1)
                  .map(([k, ...v]) => [k.trim(), v.join("=").trim()]),
              ),
              enabled: true,
              source: "",
            })
          }
        >
          Add
        </Btn>
      </div>
    </Modal>
  );
}

function Skills({ settings, apply, reloadSettings }: { settings: AppSettings; apply: (s: AppSettings) => void; reloadSettings: () => void }) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [editing, setEditing] = useState<Partial<Skill> | null>(null);
  const reload = () => core.skills().then(setSkills);
  useEffect(() => {
    reload();
  }, []);
  const toggle = (slug: string, on: boolean) => {
    const en = new Set(settings.skills_enabled);
    on ? en.add(slug) : en.delete(slug);
    apply({ ...settings, skills_enabled: [...en] });
    setSkills(skills.map((s) => (s.slug === slug ? { ...s, enabled: on } : s)));
  };
  const installed = new Set(skills.map((s) => s.name));
  const [adding, setAdding] = useState<string | null>(null);
  const [addError, setAddError] = useState<Record<string, string>>({});
  const addFromCatalog = async (g: SkillEntry) => {
    setAdding(g.name);
    try {
      const md = parseSkillMd(await core.fetchSkill(g.url), g);
      await core.saveSkill({ name: md.name, description: md.description, body: md.body, enable: true });
      reload();
      reloadSettings();
    } catch (e: any) {
      setAddError({ ...addError, [g.name]: String(e?.message ?? e) });
    } finally {
      setAdding(null);
    }
  };
  return (
    <>
      <Title title="Skills" sub="Reusable instructions for tasks you do often. The assistant loads a skill when a task matches it, or you pick one with / in the chat." />
      <div className="mb-2 flex items-center">
        <h3 className="flex-1 text-[13px] font-medium">Your skills</h3>
        <Btn onClick={() => setEditing({ name: "", description: "", body: "" })}>
          <Plus size={13} /> New skill
        </Btn>
      </div>
      {skills.length === 0 && <p className="mb-4 text-[12.5px] text-muted">No skills yet. Add one from the gallery or write your own.</p>}
      <div className="space-y-2">
        {skills.map((s) => (
          <Card key={s.slug}>
            <div className="flex items-center gap-3">
              <Sparkles size={15} className="text-accent" />
              <button onClick={() => setEditing(s)} className="min-w-0 flex-1 text-left">
                <div className="text-[13px] font-medium">{s.name}</div>
                <div className="truncate text-[12px] text-muted">{s.description}</div>
              </button>
              <Toggle on={s.enabled} onChange={(v) => toggle(s.slug, v)} />
              <button
                onClick={async () => {
                  await core.deleteSkill(s.slug);
                  reload();
                  reloadSettings();
                }}
                className="p-1 text-faint hover:text-err"
                title="Delete"
              >
                <Trash2 size={14} />
              </button>
            </div>
          </Card>
        ))}
      </div>
      <div className="mt-8 mb-2 flex items-baseline gap-2">
        <h3 className="text-[13px] font-medium">Popular skills</h3>
        <span className="text-[11.5px] text-faint">Top 10 from Vercel&apos;s skills page, by installs on skills.sh. Added from each skill&apos;s own repository.</span>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {SKILL_CATALOG.map((g) => (
          <Card key={g.name} className="flex flex-col">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium">{g.name}</span>
              <span className="rounded bg-raised px-1.5 text-[10.5px] text-faint">{g.installs}</span>
            </div>
            <p className="mt-1 flex-1 text-[12px] text-muted">{g.description}</p>
            {addError[g.name] && <p className="mt-1 text-[11.5px] text-err">{addError[g.name]}</p>}
            <div className="mt-2 flex items-center gap-2">
              {installed.has(g.name) ? (
                <span className="text-[12px] text-ok">Added</span>
              ) : (
                <Btn disabled={adding === g.name} onClick={() => addFromCatalog(g)}>
                  {adding === g.name ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} Add
                </Btn>
              )}
              <span className="flex-1" />
              <button onClick={() => external(`https://github.com/${g.repo}`)} className="text-[11.5px] text-faint hover:text-fg">
                {g.repo}
              </button>
            </div>
          </Card>
        ))}
      </div>
      {editing && (
        <Modal title={editing.slug ? "Edit skill" : "New skill"} onClose={() => setEditing(null)} wide>
          <Field label="Name" value={editing.name ?? ""} onChange={(v) => setEditing({ ...editing, name: v })} />
          <Field
            label="When to use it (the assistant reads this to decide)"
            value={editing.description ?? ""}
            onChange={(v) => setEditing({ ...editing, description: v })}
          />
          <label className="block">
            <div className="mb-1 text-[12.5px] text-muted">Instructions</div>
            <textarea
              value={editing.body ?? ""}
              onChange={(e) => setEditing({ ...editing, body: e.target.value })}
              rows={12}
              className="w-full rounded-lg border border-line bg-bg px-3 py-2 font-mono text-[12.5px] leading-relaxed outline-none"
            />
          </label>
          <div className="mt-4 flex justify-end gap-2">
            <Btn onClick={() => setEditing(null)}>Cancel</Btn>
            <Btn
              primary
              disabled={!editing.name?.trim() || !editing.body?.trim()}
              onClick={async () => {
                await core.saveSkill({
                  slug: editing.slug,
                  name: editing.name!,
                  description: editing.description ?? "",
                  body: editing.body!,
                  enable: !editing.slug,
                });
                setEditing(null);
                reload();
                reloadSettings();
              }}
            >
              Save
            </Btn>
          </div>
        </Modal>
      )}
    </>
  );
}

function Prompts() {
  const [system, setSystem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [prompts, setPrompts] = useState<SavedPrompt[]>([]);
  const [editing, setEditing] = useState<{ name: string; text: string; old?: string } | null>(null);
  const reload = () => core.prompts().then(setPrompts);
  useEffect(() => {
    core.systemPrompt().then(setSystem);
    reload();
  }, []);
  return (
    <>
      <Title title="Prompts" sub="The system prompt shapes every answer. Saved prompts are shortcuts you insert with / in the chat." />
      <h3 className="mb-2 text-[13px] font-medium">System prompt</h3>
      <p className="mb-2 text-[12px] text-muted">
        <code className="rounded bg-raised px-1">{"{{date}}"}</code> and <code className="rounded bg-raised px-1">{"{{time}}"}</code> are filled in automatically.
      </p>
      <textarea
        value={system ?? ""}
        onChange={(e) => {
          setSystem(e.target.value);
          setSaved(false);
        }}
        rows={14}
        className="w-full rounded-xl border border-line bg-bg px-3 py-2 font-mono text-[12.5px] leading-relaxed outline-none focus:border-faint"
      />
      <div className="mt-2 flex items-center gap-3">
        <Btn
          primary
          onClick={async () => {
            await core.saveSystemPrompt(system ?? "");
            setSaved(true);
          }}
        >
          Save
        </Btn>
        <Btn
          onClick={async () => {
            await core.saveSystemPrompt("");
            setSystem(await core.systemPrompt());
            setSaved(true);
          }}
        >
          Reset to default
        </Btn>
        {saved && <span className="text-[12px] text-ok">Saved · used from your next message</span>}
      </div>

      <div className="mt-8 mb-2 flex items-center">
        <h3 className="flex-1 text-[13px] font-medium">Saved prompts</h3>
        <Btn onClick={() => setEditing({ name: "", text: "" })}>
          <Plus size={13} /> New prompt
        </Btn>
      </div>
      {prompts.length === 0 && <p className="text-[12.5px] text-muted">None yet. Save text you type often, then insert it with / in the chat.</p>}
      <div className="space-y-2">
        {prompts.map((pr) => (
          <Card key={pr.name}>
            <div className="flex items-center gap-3">
              <FileText size={15} className="text-muted" />
              <button onClick={() => setEditing({ ...pr, old: pr.name })} className="min-w-0 flex-1 text-left">
                <div className="text-[13px] font-medium">{pr.name}</div>
                <div className="truncate text-[12px] text-muted">{pr.text}</div>
              </button>
              <button
                onClick={async () => {
                  await core.deletePrompt(pr.name);
                  reload();
                }}
                className="p-1 text-faint hover:text-err"
              >
                <Trash2 size={14} />
              </button>
            </div>
          </Card>
        ))}
      </div>
      {editing && (
        <Modal title={editing.old ? "Edit prompt" : "New prompt"} onClose={() => setEditing(null)} wide>
          <Field label="Name" value={editing.name} onChange={(v) => setEditing({ ...editing, name: v })} />
          <label className="block">
            <div className="mb-1 text-[12.5px] text-muted">Text</div>
            <textarea
              value={editing.text}
              onChange={(e) => setEditing({ ...editing, text: e.target.value })}
              rows={8}
              className="w-full rounded-lg border border-line bg-bg px-3 py-2 text-[13px] leading-relaxed outline-none"
            />
          </label>
          <div className="mt-4 flex justify-end gap-2">
            <Btn onClick={() => setEditing(null)}>Cancel</Btn>
            <Btn
              primary
              disabled={!editing.name.trim() || !editing.text.trim()}
              onClick={async () => {
                await core.savePrompt(editing.name, editing.text, editing.old);
                setEditing(null);
                reload();
              }}
            >
              Save
            </Btn>
          </div>
        </Modal>
      )}
    </>
  );
}

function Api({ status }: { status: Status }) {
  const [show, setShow] = useState(false);
  const url = (status.lan_url ?? status.base_url) + "/v1";
  return (
    <>
      <Title title="API & devices" sub="Any app that speaks the OpenAI API can use your local models. Use fast, medium or smart as the model name." />
      <Card>
        <Copyable label="Base URL" value={url} />
        <div className="mt-3">
          <div className="mb-1 text-[12px] text-muted">API key</div>
          <div className="flex items-center gap-1 rounded-lg border border-line bg-bg px-3 py-1.5">
            <code className="flex-1 truncate font-mono text-[12.5px]">{show ? status.api_key : "•".repeat(28)}</code>
            <button onClick={() => setShow(!show)} className="p-1 text-muted hover:text-fg">
              {show ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
            <CopyIcon text={status.api_key} />
          </div>
        </div>
        <div className="mt-3">
          <div className="mb-1 text-[12px] text-muted">Example</div>
          <pre className="overflow-x-auto rounded-lg border border-line bg-bg p-3 font-mono text-[11.5px] text-muted">{`curl ${url}/chat/completions \\
  -H "Authorization: Bearer $LOCALAI_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"fast","messages":[{"role":"user","content":"Hi"}]}'`}</pre>
        </div>
      </Card>
      <ShareOnLan />
    </>
  );
}

function ShareOnLan() {
  const [cfg, setCfg] = useState<Config | null>(null);
  useEffect(() => {
    core.config().then(setCfg);
  }, []);
  if (!cfg) return null;
  return (
    <Card className="mt-4">
      <Row label="Share on local network" hint="Phones and other computers on your Wi-Fi can use it with the API key.">
        <Toggle
          on={cfg.share_on_lan}
          onChange={async (v) => {
            const next = { ...cfg, share_on_lan: v };
            setCfg(next);
            await core.saveConfig(next);
          }}
        />
      </Row>
    </Card>
  );
}

function Storage({ status }: { status: Status }) {
  const [log, setLog] = useState<string | null>(null);
  return (
    <>
      <Title title="Storage & logs" sub="Models, chats, prompts, skills, keys and logs are plain files in one folder." />
      <Card>
        <div className="flex items-center gap-2">
          <code className="flex-1 truncate rounded-lg border border-line bg-bg px-3 py-1.5 font-mono text-[12px]">{status.data_dir}</code>
          <Btn onClick={() => core.openDataDir()}>
            <FolderOpen size={13} /> Open
          </Btn>
        </div>
      </Card>
      <button
        onClick={async () => setLog(log === null ? await core.logTail() : null)}
        className="mt-6 flex items-center gap-1.5 text-[13px] text-muted hover:text-fg"
      >
        <ChevronRight size={14} className={`transition-transform ${log !== null ? "rotate-90" : ""}`} />
        {log === null ? "Show engine log" : "Hide engine log"}
      </button>
      {log !== null && (
        <pre className="mt-2 max-h-96 overflow-auto rounded-xl border border-line bg-bg p-3 font-mono text-[11px] whitespace-pre-wrap text-muted">
          {log || "(empty)"}
        </pre>
      )}
    </>
  );
}

// ---------- small building blocks ----------

/** Brand-ish icon per connector; GitHub's mark is inline because lucide no longer ships brand icons. */
export function ConnectorIcon({ source }: { source: string }) {
  const box = "flex size-7 shrink-0 items-center justify-center rounded-lg";
  if (source === "github")
    return (
      <span className={`${box} bg-[#24292f] text-white`}>
        <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-label="GitHub">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
        </svg>
      </span>
    );
  if (source === "filesystem")
    return (
      <span className={`${box} bg-amber-500/15 text-amber-500`}>
        <FolderOpen size={15} />
      </span>
    );
  return (
    <span className={`${box} bg-raised text-muted`}>
      <Plug size={15} />
    </span>
  );
}

function Title({ title, sub }: { title: string; sub: string }) {
  return (
    <div className="mb-6">
      <h1 className="text-[20px] font-semibold tracking-tight">{title}</h1>
      <p className="mt-1 text-[13px] text-muted">{sub}</p>
    </div>
  );
}

function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`rounded-xl border border-line bg-panel p-4 ${className}`}>{children}</div>;
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 border-b border-line/60 py-3 first:pt-0 last:border-0 last:pb-0">
      <div>
        <div className="text-[13px]">{label}</div>
        {hint && <div className="mt-0.5 text-[12px] text-muted">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Btn({ primary, className = "", ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return (
    <button
      {...props}
      className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] disabled:opacity-40 ${
        primary ? "bg-accent text-accent-fg hover:opacity-90" : "border border-line hover:bg-hover"
      } ${className}`}
    />
  );
}

function Select({ value, onChange, options }: { value: string | number; onChange: (v: string) => void; options: (readonly [string, string])[] }) {
  return (
    <select
      value={String(value)}
      onChange={(e) => onChange(e.target.value)}
      className="rounded-lg border border-line bg-bg px-2 py-1 text-[13px] outline-none"
    >
      {options.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );
}

function Field({ label, value, onChange, placeholder, mono }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; mono?: boolean }) {
  return (
    <label className="mb-3 block">
      <div className="mb-1 text-[12.5px] text-muted">{label}</div>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={`w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[13px] outline-none ${mono ? "font-mono text-[12.5px]" : ""}`}
      />
    </label>
  );
}

function Modal({ title, children, onClose, wide }: { title: string; children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6" onMouseDown={onClose}>
      <div
        className={`max-h-full w-full overflow-y-auto rounded-2xl border border-line bg-panel p-5 shadow-2xl ${wide ? "max-w-2xl" : "max-w-md"}`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center">
          <h2 className="flex-1 text-[15px] font-semibold">{title}</h2>
          <button onClick={onClose} className="rounded-md p-1 text-muted hover:bg-hover hover:text-fg">
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Copyable({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="mb-1 text-[12px] text-muted">{label}</div>
      <div className="flex items-center gap-1 rounded-lg border border-line bg-bg px-3 py-1.5">
        <code className="flex-1 truncate font-mono text-[12.5px]">{value}</code>
        <CopyIcon text={value} />
      </div>
    </div>
  );
}

function CopyIcon({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
      className="p-1 text-muted hover:text-fg"
    >
      {done ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

function Toggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${on ? "bg-accent" : "bg-line"}`}
    >
      <span className={`absolute top-0.5 size-4 rounded-full bg-white transition-all ${on ? "left-4.5" : "left-0.5"}`} />
    </button>
  );
}

