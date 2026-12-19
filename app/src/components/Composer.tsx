import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { ArrowUp, Brain, ChevronDown, CornerUpLeft, FileText, Paperclip, Sparkles, Square, Terminal, X, Zap } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { Attachment } from "../lib/threads";
import { core, REASONING, SLOW_TOK_S, type Reasoning, type SavedPrompt, type Skill, type ModeInfo, type ModelState, type SetupState } from "../lib/api";
import { detail } from "./DownloadsPanel";

/** A local command typed as /name [arg], e.g. /model smart. */
export interface Command {
  name: string;
  args?: string;
  hint: string;
  /** `files`: what is attached in the composer (cleared after the command runs). */
  run: (arg: string, files: Attachment[]) => void;
}

export interface ComposerHandle {
  focus: () => void;
  setText: (t: string) => void;
  addFiles: (files: FileList | File[]) => void;
  /** Files dropped on the window (native drop gives paths, so PDF/Word can be read). */
  addPaths: (paths: string[]) => void;
}

const MAX_FILE_CHARS = 40_000;

/** Reads a dropped/picked file as text. Binary files are rejected with a short reason. */
async function readFile(f: File): Promise<Attachment> {
  const base = { name: f.name, kind: "file" as const };
  if (f.size > 5_000_000) return { ...base, text: "", error: "file is larger than 5 MB" };
  const text = await f.text();
  if (/\u0000/.test(text.slice(0, 4000))) return { ...base, text: "", error: "not a text file (PDF, images and Office files are not supported yet)" };
  return text.length > MAX_FILE_CHARS ? { ...base, text: text.slice(0, MAX_FILE_CHARS), truncated: true } : { ...base, text };
}

interface Props {
  modes: ModeInfo[];
  mode: string;
  onMode: (id: string) => void;
  reasoning: Reasoning;
  onReasoning: (v: Reasoning) => void;
  quote: string | null;
  onClearQuote: () => void;
  busy: boolean;
  onSend: (text: string, files: Attachment[], skill?: { name: string; body: string }) => void;
  /** The text being typed, on every change (used to read the prompt ahead). */
  onDraft?: (text: string) => void;
  onStop: () => void;
  modelState?: ModelState;
  setup?: SetupState | null;
  commands: Command[];
}

export const Composer = forwardRef<ComposerHandle, Props>(function Composer(p, ref) {
  const [text, setText] = useState("");
  const [menu, setMenu] = useState(false);
  const [effortMenu, setEffortMenu] = useState(false);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [skill, setSkill] = useState<Skill | null>(null);
  const [library, setLibrary] = useState<{ prompts: SavedPrompt[]; skills: Skill[] } | null>(null);
  const [pick, setPick] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  const addPaths = async (paths: string[]) => {
    if (!paths.length) return;
    setFiles((fs) => [...fs, ...paths.map((p) => ({ name: p.split(/[\\/]/).pop() ?? p, kind: "file" as const, text: "", error: "reading…" }))]);
    const read = await core.readFiles(paths);
    setFiles((fs) => [...fs.filter((f) => f.error !== "reading…"), ...read]);
    ta.current?.focus();
  };

  // "/" at the start opens the prompt and skill picker.
  const slash = /^\/(\S*)$/.exec(text);
  useEffect(() => {
    if (slash && !library) Promise.all([core.prompts(), core.skills()]).then(([prompts, skills]) => setLibrary({ prompts, skills }));
    if (!slash) setLibrary(null);
    setPick(0);
  }, [!!slash]);
  const q = slash?.[1].toLowerCase() ?? "";
  const options = library
    ? [
        ...p.commands.map((c) => ({ kind: "command" as const, label: "/" + c.name + (c.args ? ` ${c.args}` : ""), hint: c.hint, c })),
        ...library.skills.map((sk) => ({ kind: "skill" as const, label: sk.name, hint: sk.description, sk })),
        ...library.prompts.map((pr) => ({ kind: "prompt" as const, label: pr.name, hint: pr.text.slice(0, 80), pr })),
      ].filter((o) => o.label.toLowerCase().includes(q))
    : [];
  const choose = (o: (typeof options)[number]) => {
    if (o.kind === "command") {
      if (o.c.args) setText(`/${o.c.name} `);
      else {
        o.c.run("", []);
        setText("");
      }
    } else if (o.kind === "skill") {
      setSkill(o.sk);
      setText("");
    } else {
      setText(o.pr.text);
    }
    requestAnimationFrame(() => ta.current?.focus());
  };

  const addFiles = async (list: FileList | File[]) => {
    const read = await Promise.all([...list].map(readFile));
    setFiles((fs) => [...fs, ...read]);
    ta.current?.focus();
  };

  useImperativeHandle(ref, () => ({
    focus: () => ta.current?.focus(),
    setText: (t) => {
      setText(t);
      requestAnimationFrame(() => ta.current?.focus());
    },
    addFiles,
    addPaths,
  }));

  // Grow with the content, up to a limit.
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "0px";
      el.style.height = Math.min(el.scrollHeight, 260) + "px";
    };
    fit();
    // Measure again after layout settles (first paint, font load), or it can open too tall.
    const id = requestAnimationFrame(fit);
    return () => cancelAnimationFrame(id);
  }, [text]);

  const send = () => {
    const t = text.trim();
    // "/name arg" runs a local command instead of sending a message.
    const cmd = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(t);
    const c = cmd && p.commands.find((x) => x.name === cmd[1]);
    if (c) {
      if (p.busy) return;
      c.run((cmd![2] ?? "").trim(), files.filter((f) => !f.error));
      setText("");
      setFiles([]);
      return;
    }
    const ok = files.filter((f) => !f.error);
    if ((!t && !ok.length && !skill) || p.busy) return;
    p.onSend(t || (ok.length ? "Here is the file." : "Go ahead."), ok, skill ? { name: skill.name, body: skill.body } : undefined);
    setText("");
    setFiles([]);
    setSkill(null);
  };

  const current = p.modes.find((m) => m.id === p.mode);

  return (
    <div className="rounded-2xl border border-line bg-panel shadow-[0_8px_30px_rgba(0,0,0,0.18)] focus-within:border-faint">
      {p.quote && (
        <div className="mx-3 mt-3 flex items-start gap-2 rounded-lg bg-raised px-3 py-2 text-xs text-muted">
          <CornerUpLeft size={13} className="mt-0.5 shrink-0" />
          <span className="line-clamp-2 flex-1">{p.quote}</span>
          <button onClick={p.onClearQuote} className="hover:text-fg" title="Remove">
            <X size={13} />
          </button>
        </div>
      )}
      {options.length > 0 && (
        <div className="mx-2 mt-2 max-h-64 overflow-y-auto rounded-xl border border-line bg-raised p-1">
          {options.map((o, i) => (
            <button
              key={o.kind + o.label}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(o);
              }}
              onMouseEnter={() => setPick(i)}
              className={`flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left ${i === pick ? "bg-hover" : ""}`}
            >
              {o.kind === "command" ? (
                <Terminal size={13} className="shrink-0 text-muted" />
              ) : o.kind === "skill" ? (
                <Sparkles size={13} className="shrink-0 text-accent" />
              ) : (
                <FileText size={13} className="shrink-0 text-muted" />
              )}
              <span className="shrink-0 text-[13px]">{o.label}</span>
              <span className="truncate text-[11.5px] text-faint">{o.hint}</span>
            </button>
          ))}
        </div>
      )}
      {skill && (
        <div className="mx-3 mt-3 flex items-center gap-2 rounded-lg bg-accent/10 px-3 py-1.5 text-[12px] text-accent">
          <Sparkles size={13} />
          <span className="flex-1">Using skill: {skill.name}</span>
          <button onClick={() => setSkill(null)} className="hover:text-fg" title="Remove">
            <X size={13} />
          </button>
        </div>
      )}
      {files.length > 0 && (
        <div className="mx-3 mt-3 flex flex-wrap gap-1.5">
          {files.map((f, i) => (
            <span
              key={i}
              title={f.error ?? (f.truncated ? "Long file: only the first part is sent" : f.name)}
              className={`flex max-w-56 items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px] ${
                f.error ? "border-err/40 text-err" : "border-line text-muted"
              }`}
            >
              <FileText size={12} className="shrink-0" />
              <span className="truncate">{f.name}</span>
              {f.truncated && <span className="text-warn">·cut</span>}
              <button onClick={() => setFiles(files.filter((_, j) => j !== i))} className="hover:text-fg">
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={ta}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            addFiles(e.clipboardData.files);
          }
        }}
        value={text}
        rows={1}
        autoFocus
        onChange={(e) => {
          setText(e.target.value);
          p.onDraft?.(e.target.value);
        }}
        onKeyDown={(e) => {
          if (options.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setPick((i) => (i + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
            return;
          }
          if (options.length && (e.key === "Enter" || e.key === "Tab")) {
            e.preventDefault();
            choose(options[Math.min(pick, options.length - 1)]);
            return;
          }
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
        placeholder="Message FastAI  ·  / for prompts and skills"
        className="block w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[14px] leading-relaxed outline-none placeholder:text-faint"
      />
      <div className="flex items-center gap-1.5 px-2.5 pt-1 pb-2.5">
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <button
          onClick={async () => {
            if (!("__TAURI_INTERNALS__" in window)) return picker.current?.click();
            const sel = await openDialog({ multiple: true, title: "Attach files" }).catch(() => null);
            if (sel) addPaths(Array.isArray(sel) ? sel : [sel]);
          }}
          className="rounded-lg p-1.5 text-muted hover:bg-hover hover:text-fg"
          title="Attach files: PDF, Word, text, code… (or drop them anywhere)"
        >
          <Paperclip size={15} />
        </button>
        <div className="relative">
          <button
            onClick={() => setMenu(!menu)}
            className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] text-muted hover:bg-hover hover:text-fg"
            title="Mode"
          >
            <Zap size={13} className="text-accent" />
            {current?.label ?? "Mode"}
            <StateDot state={p.modelState} />
            <ChevronDown size={13} />
          </button>
          {menu && (
            <div
              className="absolute bottom-10 left-0 z-30 w-64 overflow-hidden rounded-xl border border-line bg-raised p-1 shadow-2xl"
              onMouseLeave={() => setMenu(false)}
            >
              {p.modes.map((m) => {
                const ev = p.setup?.evals[m.id];
                const dl = p.setup?.items.find((i) => i.id === m.model_file && i.state !== "done");
                const optional = dl?.state === "optional";
                const slow = ev && ev.tok_s > 0 && ev.tok_s < SLOW_TOK_S;
                return (
                  <button
                    key={m.id}
                    disabled={!m.available && !optional}
                    onClick={() => {
                      if (optional) return void core.downloadMode(m.id);
                      p.onMode(m.id);
                      setMenu(false);
                    }}
                    className={`flex w-full flex-col rounded-lg px-3 py-2 text-left disabled:cursor-not-allowed disabled:opacity-50 ${
                      m.id === p.mode ? "bg-hover" : "hover:bg-hover"
                    }`}
                  >
                    <span className="flex items-center gap-2 text-[13px] text-fg">
                      {m.label}
                      {ev && ev.tok_s > 0 && (
                        <span className={`text-[11px] ${slow ? "text-warn" : "text-faint"}`}>{ev.tok_s.toFixed(0)} tok/s</span>
                      )}
                      {ev && !ev.ok && <span className="text-[11px] text-err">check failed</span>}
                    </span>
                    <span className="text-[11.5px] text-muted">
                      {optional ? `Download ${(dl!.total / 1e9).toFixed(1)} GB${p.setup?.estimates[m.id] ? ` · about ${Math.round(p.setup.estimates[m.id])} tok/s on this PC` : ""}` : dl ? `Downloading · ${detail(dl)}` : !m.available ? "Starting…" : slow ? "Slow on this computer" : m.description}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="relative">
          <button
            onClick={() => setEffortMenu(!effortMenu)}
            className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] text-muted hover:bg-hover hover:text-fg"
            title="Reasoning: how long the model may think before answering"
          >
            <Brain size={13} className="text-accent" />
            {REASONING.find((r) => r.id === p.reasoning)?.label ?? "Medium"}
            <ChevronDown size={13} />
          </button>
          {effortMenu && (
            <div
              className="absolute bottom-10 left-0 z-30 w-64 overflow-hidden rounded-xl border border-line bg-raised p-1 shadow-2xl"
              onMouseLeave={() => setEffortMenu(false)}
            >
              <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-faint">Reasoning</div>
              {REASONING.map((r) => (
                <button
                  key={r.id}
                  onClick={() => {
                    p.onReasoning(r.id);
                    setEffortMenu(false);
                  }}
                  className={`flex w-full flex-col rounded-lg px-3 py-2 text-left ${r.id === p.reasoning ? "bg-hover" : "hover:bg-hover"}`}
                >
                  <span className="flex items-center gap-2 text-[13px] text-fg">
                    {r.label}
                    {r.id === "medium" && <span className="rounded-full bg-accent/15 px-1.5 py-px text-[10.5px] text-accent">Recommended</span>}
                  </span>
                  <span className="text-[11.5px] text-muted">{r.hint}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex-1" />
        {p.busy ? (
          <button
            onClick={p.onStop}
            className="flex size-8 items-center justify-center rounded-full bg-fg text-bg hover:opacity-90"
            title="Stop (Esc)"
          >
            <Square size={12} fill="currentColor" />
          </button>
        ) : (
          <button
            onClick={send}
            disabled={!text.trim() && !files.some((f) => !f.error) && !skill}
            className="flex size-8 items-center justify-center rounded-full bg-accent text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-30"
            title="Send (Enter)"
          >
            <ArrowUp size={16} strokeWidth={2.5} />
          </button>
        )}
      </div>
    </div>
  );
});

export function StateDot({ state }: { state?: ModelState }) {
  const map: Record<string, [string, string]> = {
    loaded: ["bg-ok", "Ready"],
    loading: ["bg-warn pulse", "Waking up"],
    sleeping: ["bg-faint", "Sleeping, wakes on your next message"],
    unloaded: ["bg-faint", "Not loaded, loads on your next message"],
  };
  const [cls, title] = map[state ?? ""] ?? ["bg-line", "Unknown"];
  return <span className={`size-1.5 rounded-full ${cls}`} title={title} />;
}
