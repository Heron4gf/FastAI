import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, PanelLeftOpen, SquarePen } from "lucide-react";
import { complete, core, cutLoop, DEFAULT_REASONING, REASONING, type Reasoning, modelStates, onSetup, prefill, streamChat, type ChatMessage, type StreamStats, type ModelState, type SetupState, type Status, type Project, type ProjectScan, type Memory } from "./lib/api";
import { loadWeather, withContext } from "./lib/context";
import { chatStamp, findUrls, titleFrom, toChatMessages, uid, type Attachment, type Msg, type Thread } from "./lib/threads";
import { Sidebar, IconButton } from "./components/Sidebar";
import { MessageView } from "./components/MessageView";
import { Composer, StateDot, type Command, type ComposerHandle } from "./components/Composer";
import { SettingsPage } from "./components/SettingsPage";
import { DeckViewer } from "./components/DeckViewer";
import { makePresentation, progressText, type DeckRef } from "./lib/slides";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { AGENT_EFFORT, AGENT_ROUNDS, clearOldToolResults, CONTEXT_BUDGET_CHARS, fitAttachments, fitToolResult, loadToolContext, runTool, searchTerms, TOOL_RESULT_BUDGET, toolDefinitions, type ToolActivity } from "./lib/agent";
import { DownloadsPanel, detail } from "./components/DownloadsPanel";
import { pickHelper } from "./lib/research";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  dreamAbout, dreamText, extractMemories, memoryNote, projectOverview, projectTools, recallMemories, runProjectTool,
  type ApprovalRequest,
} from "./lib/mind";

const SUGGESTIONS = [
  "Write a polite email asking my landlord to fix a leaking tap",
  "Explain what a REST API is in three sentences",
  "Write a Python function that checks if a string is a valid IPv4 address",
];

const pref = {
  get: (k: string, d: string) => {
    try {
      return localStorage.getItem(k) ?? d;
    } catch {
      return d;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
};

export default function App() {
  const [status, setStatus] = useState<Status | null>(null);
  const [setup, setSetup] = useState<SetupState | null>(null);
  const [states, setStates] = useState<Record<string, ModelState>>({});
  const [threads, setThreads] = useState<Thread[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [mode, setMode] = useState(pref.get("mode", "fast"));
  const [reasoning, setReasoning] = useState<Reasoning>(() => {
    const v = pref.get("reasoning", DEFAULT_REASONING);
    return REASONING.some((r) => r.id === v) ? (v as Reasoning) : DEFAULT_REASONING;
  });
  const [quote, setQuote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sidebar, setSidebar] = useState(pref.get("sidebar", "true") === "true");
  const [settings, setSettings] = useState(false);
  const [viewDeck, setViewDeck] = useState<DeckRef | null>(null);
  const abort = useRef<AbortController | null>(null);
  const composer = useRef<ComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const retryQueue = useRef<string[]>([]);
  const [dropping, setDropping] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const projectsRef = useRef<Project[]>([]);
  projectsRef.current = projects;
  const threadsRef = useRef<Thread[]>([]);
  /** Terminal commands waiting for a click: tool call id -> resolver. */
  const approvals = useRef(new Map<string, (c: "run" | "always" | "skip") => void>());
  /** Last time the user touched the app (for sleep / dreams). */
  const lastActivity = useRef(Date.now());
  const dreaming = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let un: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        const t = e.payload.type;
        if (t === "enter" || t === "over") setDropping(true);
        else setDropping(false);
        if (t === "drop") dropPaths(e.payload.paths);
      })
      .then((u) => (un = u));
    return () => un?.();
  }, []);
  // Editable in <data>/prompts/system.md; {{date}} and {{time}} are filled in per message, local weather is appended.
  const systemPrompt = useRef("");
  useEffect(() => {
    core.systemPrompt().then((p) => (systemPrompt.current = p)).catch(() => {});
  }, []);

  const active = threads.find((t) => t.id === activeId) ?? null;
  threadsRef.current = threads;
  const activeProject = active?.projectId ? projects.find((p) => p.id === active.projectId) ?? null : null;

  useEffect(() => {
    core.projects().then(setProjects).catch(() => {});
  }, []);

  /** Starts an empty chat inside a project. */
  const openProjectChat = (p: Project) => {
    const t: Thread = { id: uid(), title: `${p.name}: new chat`, mode, reasoning, projectId: p.id, messages: [], createdAt: Date.now(), updatedAt: Date.now() };
    setThreads((ts) => [t, ...ts]);
    setActiveId(t.id);
    setTimeout(() => composer.current?.focus(), 0);
  };

  /** A dropped folder becomes a project; dropped files are attached to the message. */
  const addProject = async (path: string) => {
    try {
      const scan = await core.scanProject(path);
      const list = await core.saveProject({ path });
      setProjects(list);
      const p = list.find((x) => x.path === path) ?? list[list.length - 1];
      setNotice(`Added ${scan.is_project ? `${scan.kinds.join(" + ") || "code"} project` : "folder"} "${p.name}" with ${scan.total_files} files.`);
      openProjectChat(p);
    } catch (e: any) {
      const existing = projectsRef.current.find((x) => x.path === path);
      if (existing) openProjectChat(existing);
      else setNotice(String(e?.message ?? e));
    }
  };
  const dropPaths = async (paths: string[]) => {
    const files: string[] = [];
    for (const path of paths) {
      const isDir = await core.scanProject(path).then(() => true, () => false);
      if (isDir) await addProject(path);
      else files.push(path);
    }
    if (files.length) composer.current?.addPaths(files);
  };
  const pickProjectFolder = async () => {
    const path = await openDialog({ directory: true, multiple: false, title: "Choose a project folder" }).catch(() => null);
    if (typeof path === "string") addProject(path);
  };
  const saveProject = async (p: Project) => setProjects(await core.saveProject(p));

  // ---- boot: status + threads ----
  useEffect(() => {
    core.setup().then(setSetup);
    return onSetup(setSetup);
  }, []);

  // Re-read status while setup is still bringing models online.
  const allReady = !!status?.running && !!status.modes.length && status.modes.every((m) => m.available);
  useEffect(() => {
    if (allReady) return;
    const id = setInterval(() => core.status().then(setStatus).catch(() => {}), 1500);
    return () => clearInterval(id);
  }, [allReady]);

  useEffect(() => {
    core.status().then(setStatus);
    core.loadThreads().then((json) => {
      try {
        const list: Thread[] = JSON.parse(json);
        // Answers cut off by closing the app (or never started) are retried on start.
        const retry: string[] = [];
        for (const t of list) {
          const last = t.messages[t.messages.length - 1];
          if (last?.role === "assistant" && (last.streaming || last.waiting)) {
            t.messages = t.messages.slice(0, -1);
            retry.push(t.id);
          } else if (last?.role === "user") {
            retry.push(t.id);
          }
          t.messages.forEach((m) => (m.streaming = m.waiting = false));
        }
        retryQueue.current = retry;
        setThreads(list);
      } catch {}
      setLoaded(true);
    });
  }, []);

  // Pick an available mode once we know which models exist.
  useEffect(() => {
    if (!status) return;
    const avail = status.modes.filter((m) => m.available);
    if (avail.length && !avail.some((m) => m.id === mode)) setMode(avail[0].id);
  }, [status]);

  // ---- poll model states (cheap: does not wake the model) ----
  useEffect(() => {
    if (!status?.running) return;
    let alive = true;
    const tick = () => modelStates(status).then((s) => alive && setStates(s)).catch(() => {});
    tick();
    const id = setInterval(tick, busy ? 1000 : 3000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [status, busy]);

  // ---- persist threads: right away, then at most once a second (also mid-answer) ----
  const latest = useRef<Thread[]>([]);
  const saveTimer = useRef<number | null>(null);
  const dirty = useRef(false);
  useEffect(() => {
    if (!loaded) return;
    latest.current = threads;
    if (saveTimer.current !== null) {
      dirty.current = true;
      return;
    }
    core.saveThreads(JSON.stringify(threads)).catch(() => {});
    saveTimer.current = window.setTimeout(function tick() {
      if (dirty.current) {
        dirty.current = false;
        core.saveThreads(JSON.stringify(latest.current)).catch(() => {});
        saveTimer.current = window.setTimeout(tick, 1000);
      } else {
        saveTimer.current = null;
      }
    }, 1000);
  }, [threads, loaded]);

  useEffect(() => pref.set("mode", mode), [mode]);
  useEffect(() => pref.set("reasoning", reasoning), [reasoning]);
  useEffect(() => pref.set("sidebar", String(sidebar)), [sidebar]);

  // ---- auto-scroll while streaming, unless the user scrolled up ----
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [active?.messages]);

  const patchThread = useCallback((id: string, fn: (t: Thread) => Thread) => {
    setThreads((ts) => ts.map((t) => (t.id === id ? fn(t) : t)));
  }, []);

  const patchMsg = useCallback(
    (threadId: string, msgId: string, fn: (m: Msg) => Msg) =>
      patchThread(threadId, (t) => ({ ...t, messages: t.messages.map((m) => (m.id === msgId ? fn(m) : m)) })),
    [patchThread],
  );

  /**
   * Waits until a model can answer: the chosen mode if ready, otherwise any ready mode.
   * On first run this covers the engine and first model still downloading.
   */
  const waitForModel = async (want: string, signal: AbortSignal, onWait: () => void) => {
    for (let i = 0; ; i++) {
      if (signal.aborted) throw new DOMException("Stopped", "AbortError");
      const s = await core.status().catch(() => null);
      if (s) {
        setStatus(s);
        const m = s.modes.find((x) => x.id === want && x.available) ?? s.modes.find((x) => x.available);
        if (s.running && m) return { s, modeId: m.id };
      }
      if (i === 0) onWait();
      await new Promise((r) => setTimeout(r, 1000));
    }
  };

  /** Streams an assistant reply for `history` into thread `threadId`. */
  const generate = useCallback(
    async (threadId: string, history: Msg[], modeOverride?: string) => {
      const want = modeOverride ?? mode;
      const reply: Msg = { id: uid(), role: "assistant", content: "", reasoning: "", mode: want, streaming: true };
      patchThread(threadId, (t) => ({ ...t, messages: [...history, reply], updatedAt: Date.now() }));
      setBusy(true);
      stick.current = true;
      const ctrl = new AbortController();
      abort.current = ctrl;

      // Batch token updates per animation frame to keep rendering smooth.
      let content = "";
      let thought = "";
      let looped = false;
      let frame = 0;
      const flush = () => {
        frame = 0;
        patchMsg(threadId, reply.id, (m) => ({ ...m, content, reasoning: thought }));
      };
      const schedule = () => {
        if (!frame) frame = requestAnimationFrame(flush);
      };

      try {
        const { s, modeId } = await waitForModel(want, ctrl.signal, () =>
          patchMsg(threadId, reply.id, (m) => ({ ...m, waiting: true })),
        );
        patchMsg(threadId, reply.id, (m) => ({ ...m, waiting: false, mode: modeId }));
        // Background work (model checks, restarts) pauses while the answer streams.
        core.setBusy(true);

        // Tools for this answer: web search, time, skills, connected MCP servers.
        const toolCtx = await loadToolContext().catch(() => null);
        if (toolCtx) {
          toolCtx.signal = ctrl.signal;
          // Slow mode + enough RAM for both models: web research goes to the Fast helper (research.ts).
          toolCtx.helper = await pickHelper(s, modeId, toolCtx.settings.web.enabled);
        }
        // Project chats get the project tools instead (few tools work best for small models).
        const thread = threadsRef.current.find((t) => t.id === threadId);
        const project = thread?.projectId ? projectsRef.current.find((p) => p.id === thread.projectId) ?? null : null;
        // The same clock as the read-ahead and the previous turns, so the engine reuses what it already read.
        const stamp = chatStamp(thread?.stampAt);
        if (thread && stamp !== thread.stampAt) patchThread(threadId, (t) => ({ ...t, stampAt: stamp }));
        const scan: ProjectScan | null = project ? await core.scanProject(project.path).catch(() => null) : null;
        const memSettings = toolCtx?.settings.memory ?? { auto_save: true, recall: true };
        const memories: Memory[] = memSettings.recall || memSettings.auto_save ? await core.memories().catch(() => []) : [];
        // Long files: send the start plus the passages relevant to the question.
        // Long documents: every attached file in the chat is searched with the *latest*
        // question (so follow-ups find new passages), plus model-written keywords in the
        // document's language. The newest attachments get the full budget.
        const question = [...history].reverse().find((m) => m.role === "user")?.content ?? "";
        const allAtts = history.flatMap((m) => m.attachments ?? []);
        const terms = await searchTerms(question, allAtts, (prompt) => complete(s, modeId, prompt, ctrl.signal));
        const lastWithFiles = history.map((m) => !!m.attachments?.length).lastIndexOf(true);
        const fitted = history.map((m, i) =>
          m.attachments?.length
            ? { ...m, attachments: fitAttachments(`${question} ${terms}`, m.attachments, i === lastWithFiles ? undefined : 6000) }
            : m,
        );
        // If a document had to be trimmed, the model may search its full text again.
        if (toolCtx && fitted.some((m) => m.attachments?.some((a) => a.truncated))) toolCtx.docs = allAtts.filter((a) => !a.error);
        await loadWeather(stamp, !!toolCtx?.settings.web.enabled);
        const convo: ChatMessage[] = toChatMessages(fitted, withContext(systemPrompt.current, stamp), stamp, thread?.compact);
        // Pre-loaded context sits in the user messages, next to the question (small models ignore the system prompt).
        const userIdx = convo.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0);
        if (project && scan && userIdx.length) convo[userIdx[0]] = { ...convo[userIdx[0]], content: `${convo[userIdx[0]].content}\n\n${projectOverview(project, scan)}` };
        if (memSettings.recall && userIdx.length) {
          const last = userIdx[userIdx.length - 1];
          convo[last] = { ...convo[last], content: convo[last].content + memoryNote(recallMemories(question, memories)) };
        }
        // Project chats on a slow model: the Fast helper writes the `# fill:` parts of files when both fit in RAM.
        const fillHelper = project && scan ? await pickHelper(s, modeId, true) : undefined;
        const tools = project && scan ? projectTools(!!fillHelper) : toolCtx ? toolDefinitions(toolCtx) : undefined;
        let stats: StreamStats | undefined;
        const activity: ToolActivity[] = [];

        // Project chats can build things (write/edit files, run tests): many more rounds.
        const maxRounds = project ? AGENT_ROUNDS : 5;
        for (let round = 0; round < maxRounds; round++) {
          const roundStart = content.length;
          // Keep the prompt inside the context: old tool output becomes stubs once it passes the budget.
          clearOldToolResults(convo, CONTEXT_BUDGET_CHARS);
          const last = round === maxRounds - 1;
          const res = await streamChat(
          s,
          {
            model: modeId,
            messages: convo,
            reasoning,
            signal: ctrl.signal,
            // The tool list stays on the last round too (it opens the prompt: dropping it means re-reading everything);
            // tool_choice "none" makes the model answer instead.
            tools,
            // Forced first step: in a project the model must look at the files before answering.
            toolChoice: last ? "none" : project && scan && round === 0 ? "required" : undefined,
            effort: project ? AGENT_EFFORT : undefined,
            noDry: !!project,
          },
          {
            onContent: (d) => {
              content += d;
              // Loop guard: stop as soon as a whole block repeats; keep the first copy.
              const cut = cutLoop(content);
              if (cut !== null) {
                content = cut;
                looped = true;
                ctrl.abort();
              }
              schedule();
            },
            onReasoning: (d) => {
              thought += d;
              const cut = cutLoop(thought);
              if (cut !== null) {
                thought = cut;
                looped = true;
                ctrl.abort();
              }
              schedule();
            },
            onDone: (st) => {
              stats = st;
            },
          },
        );
          if (res.finishReason !== "tool_calls" || !res.toolCalls.length || (!toolCtx && !project)) break;
          // The model asked for tools: run them, show what happened, and continue.
          convo.push({ role: "assistant", content: content.slice(roundStart), tool_calls: res.toolCalls });
          const show = (a: ToolActivity) => {
            const i = activity.findIndex((x) => x.id === a.id);
            if (i >= 0) activity[i] = { ...a };
            else activity.push({ ...a });
            patchMsg(threadId, reply.id, (m) => ({ ...m, tools: [...activity] }));
          };
          for (const call of res.toolCalls) {
            let out: string;
            if (project && scan) {
              let args: any = {};
              try {
                args = JSON.parse(call.function.arguments || "{}");
              } catch {}
              const act: ToolActivity = { id: call.id, name: call.function.name, label: call.function.name, status: "running" };
              show(act);
              const approve = (req: ApprovalRequest) =>
                new Promise<"run" | "always" | "skip">((resolve) => {
                  show({ ...act, status: "waiting", label: "Wants to run a command", approval: req });
                  const done = (c: "run" | "always" | "skip") => {
                    approvals.current.delete(call.id);
                    show({ ...act, status: "running", label: c === "skip" ? "Skipping" : `Running ${req.command}`, approval: undefined });
                    resolve(c);
                  };
                  approvals.current.set(call.id, done);
                  ctrl.signal.addEventListener("abort", () => done("skip"));
                });
              const trust = (prefix: string) => {
                const cur = projectsRef.current.find((p) => p.id === project.id) ?? project;
                if (!cur.trusted.includes(prefix)) saveProject({ ...cur, trusted: [...cur.trusted, prefix] });
              };
              const r = await runProjectTool(call.function.name, args, { project: projectsRef.current.find((p) => p.id === project.id) ?? project, scan, status: s, model: modeId, helper: fillHelper?.model, task: question, signal: ctrl.signal }, approve, trust);
              show({ ...act, status: r.error ? "error" : "done", label: r.label, output: r.error ? r.text.slice(0, 400) : undefined });
              out = r.text;
            } else {
              out = await runTool(call, toolCtx!, show);
            }
            // Project tools (files, commands) stay exact: edits need the real text. Other results are fitted to the mode.
            const budget = TOOL_RESULT_BUDGET[modeId] ?? 16_000;
            const fittedOut = project && scan ? out.slice(0, 16_000) : fitToolResult(`${question} ${call.function.arguments}`, call.function.name, out, budget, toolCtx);
            convo.push({ role: "tool", tool_call_id: call.id, content: fittedOut });
          }
        }
        cancelAnimationFrame(frame);
        patchMsg(threadId, reply.id, (m) => ({ ...m, content, reasoning: thought, stats, streaming: false }));
        // Memory: durable facts from the user's message, saved in the background (one short constrained call).
        if (memSettings.auto_save && question.trim())
          extractMemories(s, modeId, question, memories)
            .then((saved) => saved.length && setNotice(`Remembered: ${saved.join(" ")}`))
            .catch(() => {});
      } catch (e: any) {
        cancelAnimationFrame(frame);
        const stopped = e?.name === "AbortError";
        patchMsg(threadId, reply.id, (m) => ({
          ...m,
          content,
          reasoning: thought,
          streaming: false,
          waiting: false,
          note: looped ? "Stopped because the answer started repeating itself." : undefined,
          error: looped
            ? content
              ? undefined
              : "The model got stuck repeating its thinking. Try again, or pick a lower reasoning level."
            : stopped
              ? content
                ? undefined
                : "Stopped."
              : `Couldn't get an answer: ${e?.message ?? e}`,
        }));
      } finally {
        core.setBusy(false);
        setBusy(false);
        abort.current = null;
      }
    },
    [mode, reasoning, patchThread, patchMsg],
  );

  // ---- sleep: while the app is idle, the local model writes anonymised dreams about past chats ----
  useEffect(() => {
    const touch = () => {
      lastActivity.current = Date.now();
      dreaming.current?.abort(); // the user is back: stop dreaming at once
    };
    const evs = ["pointerdown", "keydown", "wheel"] as const;
    evs.forEach((e) => window.addEventListener(e, touch, { passive: true }));
    return () => evs.forEach((e) => window.removeEventListener(e, touch));
  }, []);
  useEffect(() => {
    if (!loaded || !status?.running) return;
    const tick = async () => {
      if (busy || dreaming.current) return;
      const settings = await core.settings().catch(() => null);
      const sl = settings?.sleep;
      if (!sl?.enabled || Date.now() - lastActivity.current < sl.idle_minutes * 60_000) return;
      if (sl.ac_only && !(await core.onAcPower().catch(() => true))) return;
      const { done } = await core.dreams().catch(() => ({ done: {} as Record<string, number> }));
      const next = threadsRef.current.find(
        (t) => t.messages.length >= 2 && !t.messages.some((m) => m.streaming) && (done[t.id] ?? -1) < t.updatedAt,
      );
      if (!next) return;
      const m = status.modes.find((x) => x.available);
      if (!m) return;
      const ctrl = new AbortController();
      dreaming.current = ctrl;
      try {
        const d = await dreamAbout(status, m.id, next, ctrl.signal);
        // Saved on this computer only. A chat whose dream failed the anonymity check is marked done without a dream.
        await core.saveDream(next.id, next.updatedAt, d ? { ...d } : null, d ? dreamText(d) : "");
      } catch {
        // aborted (the user came back) or the model was unavailable: try again at the next idle period
      } finally {
        dreaming.current = null;
      }
    };
    const id = setInterval(tick, 60_000);
    return () => clearInterval(id);
  }, [loaded, status, busy]);

  // Answers interrupted by closing the app are retried, one at a time, once loaded.
  useEffect(() => {
    if (!loaded || busy || !retryQueue.current.length) return;
    const id = retryQueue.current.shift()!;
    const t = threads.find((x) => x.id === id);
    if (t?.messages.length) generate(id, t.messages);
  }, [loaded, busy, threads, generate]);

  // ---- read-ahead: while the user types, the engine reads the prompt so far (system prompt, tools, chat, draft) ----
  // Sending then only reads the last few words: first token in ~2 s instead of ~35 s on the Smart model.
  const live = useRef({ busy, status, active, mode, reasoning, quote });
  live.current = { busy, status, active, mode, reasoning, quote };
  const warming = useRef<{ ctrl: AbortController; done: Promise<void> } | null>(null);
  const nextDraft = useRef<string | null>(null);
  const draftTimer = useRef(0);
  /** Clock for a chat that doesn't exist yet: the read-ahead and the first message must agree on it. */
  const draftStamp = useRef<number | undefined>(undefined);
  useEffect(() => {
    draftStamp.current = undefined;
  }, [activeId]);

  /** `prime`: read the chat so far with an empty draft (on opening a chat or switching mode; also loads the model). */
  const readAhead = (text: string, prime = false) => {
    const { busy, status, active, mode, reasoning, quote } = live.current;
    const draft = text.trim();
    if (busy || !status?.running || (!prime && draft.length < 12) || draft.startsWith("/") || active?.projectId) return;
    const modeId = status.modes.find((m) => m.id === mode && m.available)?.id;
    if (!modeId) return;
    if (warming.current) {
      nextDraft.current = text; // one at a time
      return;
    }
    const ctrl = new AbortController();
    const done = warm(ctrl, status, modeId, active, reasoning, quote, draft);
    warming.current = { ctrl, done };
    done.finally(() => {
      warming.current = null;
      const next = nextDraft.current;
      nextDraft.current = null;
      if (next !== null && !ctrl.signal.aborted) readAhead(next);
    });
  };
  // Open chat + mode: start loading the model and reading the system prompt, tools and history right away.
  useEffect(() => {
    if (!loaded || !status?.running) return;
    const id = window.setTimeout(() => readAhead("", true), 300);
    return () => clearTimeout(id);
  }, [loaded, status?.running, activeId, mode, reasoning, active?.compact?.upTo]);

  /**
   * /compact: the fastest downloaded model summarises the chat so far; from then on the model sees the summary
   * instead of those messages. Fast reads ~800 tokens/s, so a full 16k chat compacts in about half a minute,
   * where Smart (~25 tokens/s) would take over ten minutes.
   */
  const compactChat = async () => {
    const { active: t, status: s, busy, mode } = live.current;
    if (!t || !s?.running) return setNotice("Open a chat to compact it.");
    if (busy) return setNotice("Wait for the answer to finish, then /compact.");
    const upTo = t.messages.length;
    const fresh = t.messages.slice(t.compact?.upTo ?? 0).filter((m) => !m.error && !m.streaming);
    if (fresh.length < 2) return setNotice("Nothing new to compact yet.");
    const model = s.modes.find((m) => m.id === "fast" && m.available) ?? s.modes.find((m) => m.id === mode && m.available);
    if (!model) return setNotice("No model is ready yet.");
    let transcript = fresh
      .map((m) => {
        const atts = (m.attachments ?? []).filter((a) => !a.error).map((a) => `\n[Attached ${a.name}: ${a.text.slice(0, 1500)}${a.text.length > 1500 ? "…" : ""}]`);
        return `${m.role === "user" ? "User" : "Assistant"}: ${m.content}${atts.join("")}`;
      })
      .join("\n\n");
    // Fast's context is 16k tokens: keep the start (the goal) and the most recent part.
    if (transcript.length > 44_000) transcript = `${transcript.slice(0, 8_000)}\n\n[…]\n\n${transcript.slice(-34_000)}`;
    // Measured on Gemma 4 E2B (scripts/check_compact.py, 2.7k-token chat): instructions *after* the conversation and a
    // bullet cap gave 114 accurate words in 10 s; headings + "copy exactly" before it gave 309 words in 21 s, with an
    // invented next step, or copied whole paragraphs.
    const prompt =
      (t.compact ? `<earlier-notes>\n${t.compact.summary}\n</earlier-notes>\n\n` : "") +
      `<conversation>\n${transcript}\n</conversation>\n\n` +
      `Write notes on the conversation above${t.compact ? " (and the earlier notes)" : ""} so it can continue without it. ` +
      "At most 15 bullet points, each under 25 words, in your own words (never copy paragraphs or tables):\n" +
      "- first, what the user wants;\n" +
      "- then the key facts and decisions, keeping names, numbers and file names exact;\n" +
      "- last, what is still open.\n" +
      "Only what the conversation says: no new facts, steps or advice. Same language as the conversation. Only the bullets.";
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy(true);
    setNotice(`Compacting ${fresh.length} messages with ${model.label}…`);
    const t0 = performance.now();
    try {
      const summary = (await complete(s, model.id, prompt, ctrl.signal, 450)).trim();
      if (!summary) throw new Error("the model returned nothing");
      patchThread(t.id, (x) => ({ ...x, compact: { upTo, summary } }));
      setNotice(`Compacted ${fresh.length} messages into ${summary.split(/\s+/).length} words in ${Math.round((performance.now() - t0) / 1000)} s. The model now sees the summary; the messages stay on screen.`);
    } catch (e: any) {
      setNotice(e?.name === "AbortError" ? "Compacting stopped." : `Couldn't compact: ${e?.message ?? e}`);
    } finally {
      abort.current = null;
      setBusy(false);
      // Reload the chat's own model and read the shortened prompt while the user types.
      window.setTimeout(() => readAhead("", true), 300);
    }
  };

  const warm = async (ctrl: AbortController, status: Status, modeId: string, active: Thread | null, reasoning: Reasoning, quote: string | null, draft: string) => {
    try {
      const toolCtx = await loadToolContext().catch(() => null);
      // Same decision as generate(): the helper changes web_search's description, which is part of the prompt.
      if (toolCtx) toolCtx.helper = await pickHelper(status, modeId, toolCtx.settings.web.enabled);
      const stamp = active ? chatStamp(active.stampAt) : (draftStamp.current = chatStamp(draftStamp.current));
      const draftMsg: Msg = { id: "draft", role: "user", content: draft, quote: quote ?? undefined };
      await loadWeather(stamp, !!toolCtx?.settings.web.enabled, 1500);
      await prefill(status, {
        model: modeId,
        messages: toChatMessages([...(active?.messages ?? []), draftMsg], withContext(systemPrompt.current, stamp), stamp, active?.compact),
        reasoning,
        signal: ctrl.signal,
        tools: toolCtx ? toolDefinitions(toolCtx) : undefined,
      });
    } catch {
      // stopped, or the engine is busy: the real request simply reads everything
    }
  };
  const onDraft = (text: string) => {
    clearTimeout(draftTimer.current);
    draftTimer.current = window.setTimeout(() => readAhead(text), 800);
  };

  const send = async (text: string, files: Attachment[], skill?: { name: string; body: string }) => {
    clearTimeout(draftTimer.current);
    nextDraft.current = null;
    // A read-ahead still running is not cancelled: the answer needs the same tokens read, and a cancelled read
    // can be lost (e.g. while the model is still loading). The message waits for it below.
    const pending = warming.current?.done;
    const userMsg: Msg = {
      id: uid(),
      role: "user",
      content: text,
      skill,
      quote: quote ?? undefined,
      attachments: files.length ? files : undefined,
    };
    setQuote(null);
    let thread = active;
    if (!thread) {
      thread = {
        id: uid(),
        title: titleFrom(text),
        mode,
        reasoning,
        stampAt: chatStamp(draftStamp.current),
        messages: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      setThreads((ts) => [thread!, ...ts]);
      setActiveId(thread.id);
    }
    const threadId = thread.id;
    const history = [...thread.messages, userMsg];
    // Show (and save) the message at once, then open any links it contains.
    patchThread(threadId, (t) => ({ ...t, messages: history, updatedAt: Date.now() }));
    const urls = findUrls(text);
    if (urls.length) {
      setBusy(true);
      const pages = await Promise.all(urls.map((u) => core.fetchUrl(u)));
      userMsg.attachments = [...(userMsg.attachments ?? []), ...pages];
      patchThread(threadId, (t) => ({ ...t, messages: t.messages.map((m) => (m.id === userMsg.id ? { ...userMsg } : m)) }));
    }
    if (pending) {
      setBusy(true);
      await pending;
    }
    generate(threadId, history.map((m) => (m.id === userMsg.id ? { ...userMsg } : m)));
  };

  /** Answers `msg` again (everything after it is replaced), optionally with another mode. */
  const regenerate = (msg?: Msg, modeId?: string) => {
    if (!active) return;
    const idx = msg ? active.messages.findIndex((m) => m.id === msg.id) : active.messages.length;
    const msgs = active.messages.slice(0, idx);
    while (msgs.length && msgs[msgs.length - 1].role === "assistant") msgs.pop();
    generate(active.id, msgs, modeId);
  };

  /** Copies the chat up to `msg` into a new chat, to explore another direction. */
  const branch = (msg?: Msg) => {
    if (!active) return;
    const idx = msg ? active.messages.findIndex((m) => m.id === msg.id) : active.messages.length - 1;
    const t: Thread = {
      ...active,
      id: uid(),
      title: `↳ ${active.title}`,
      pinned: false,
      messages: active.messages.slice(0, idx + 1).map((m) => ({ ...m, id: uid() })),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    setThreads((ts) => [t, ...ts]);
    setActiveId(t.id);
  };

  const edit = (msg: Msg) => {
    if (!active) return;
    const idx = active.messages.findIndex((m) => m.id === msg.id);
    patchThread(active.id, (t) => ({ ...t, messages: t.messages.slice(0, idx) }));
    setQuote(msg.quote ?? null);
    composer.current?.setText(msg.content);
  };

  const newChat = useCallback(() => {
    abort.current?.abort();
    setActiveId(null);
    setQuote(null);
    composer.current?.focus();
  }, []);

  // ---- keyboard shortcuts ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "n") {
        e.preventDefault();
        newChat();
      } else if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSidebar(true);
        setTimeout(() => document.getElementById("chat-search")?.focus(), 0);
      } else if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebar((s) => !s);
      } else if (mod && e.key === ",") {
        e.preventDefault();
        setSettings((s) => !s);
      } else if (e.key === "Escape") {
        if (settings) setSettings(false);
        else abort.current?.abort();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newChat, settings]);

  const modeLabel = useMemo(
    () => Object.fromEntries((status?.modes ?? []).map((m) => [m.id, m.label])),
    [status],
  );
  // What a waiting message says: the engine or model download that blocks the answer.
  const waitingText = useMemo(() => {
    const items = setup?.items ?? [];
    const pending = items.find((i) => i.kind === "engine" && i.state !== "done") ?? items.find((i) => i.kind === "model" && i.state !== "done");
    if (pending) return `Getting your model ready · ${pending.label} · ${detail(pending)}`;
    return "Starting the model…";
  }, [setup]);
  const setupError =
    setup?.items.find((i) => i.state === "error")?.error ??
    (setup?.engine_ready && status && !status.running ? status.error ?? "The engine stopped. Restarting…" : null);

  /** /slides: a presentation from the request and any attached documents, shown as a card in the chat. */
  const makeSlides = async (request: string, files: Attachment[]) => {
    if (busy) return;
    const label = request || files.map((f) => f.name).join(", ");
    const userMsg: Msg = { id: uid(), role: "user", content: `/slides ${request}`.trim(), attachments: files.length ? files : undefined };
    let thread = active;
    if (!thread) {
      thread = { id: uid(), title: titleFrom(`Slides: ${label}`), mode, reasoning, stampAt: chatStamp(draftStamp.current), messages: [], createdAt: Date.now(), updatedAt: Date.now() };
      setThreads((ts) => [thread!, ...ts]);
      setActiveId(thread.id);
    }
    const threadId = thread.id;
    const reply: Msg = { id: uid(), role: "assistant", content: "", mode, streaming: true, note: "Planning the slides" };
    patchThread(threadId, (t) => ({ ...t, messages: [...t.messages, userMsg, reply], updatedAt: Date.now() }));
    setBusy(true);
    stick.current = true;
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      const { s, modeId } = await waitForModel(mode, ctrl.signal, () => patchMsg(threadId, reply.id, (m) => ({ ...m, waiting: true })));
      const t0 = performance.now();
      const { ref, deck } = await makePresentation(s, modeId, request, files, (p) => patchMsg(threadId, reply.id, (m) => ({ ...m, waiting: false, note: progressText(p) })), ctrl.signal);
      const secs = Math.round((performance.now() - t0) / 1000);
      patchMsg(threadId, reply.id, (m) => ({
        ...m,
        streaming: false,
        note: undefined,
        deck: ref,
        content: [
          `**${deck.title}**`,
          deck.subtitle,
          deck.slides.map((x, i) => `${i + 1}. ${x.title}`).join("\n"),
          `_${ref.slides} slides in ${secs} s_`,
        ].join("\n\n"),
      }));
      setViewDeck(ref);
    } catch (e: any) {
      const stopped = e?.name === "AbortError";
      patchMsg(threadId, reply.id, (m) => ({ ...m, streaming: false, waiting: false, note: stopped ? "Stopped." : undefined, error: stopped ? undefined : String(e?.message ?? e) }));
    } finally {
      setBusy(false);
      abort.current = null;
    }
  };

  const commands: Command[] = [
    { name: "slides", args: "topic", hint: "Make a presentation (attach a document to study it)", run: (a, files) => void makeSlides(a, files) },
    { name: "new", hint: "Start a new chat", run: () => newChat() },
    { name: "compact", hint: "Summarize this chat with the fastest model so the next answers read less", run: () => compactChat() },
    {
      name: "model",
      args: "fast|medium|smart",
      hint: "Switch mode",
      run: (a) => {
        const m = status?.modes.find((x) => x.id === a.toLowerCase() || x.label.toLowerCase() === a.toLowerCase());
        if (m?.available) setMode(m.id);
        setNotice(m ? (m.available ? `Mode: ${m.label}` : `${m.label} isn't downloaded yet (Settings → Models)`) : "Use /model fast, /model medium or /model smart");
      },
    },
    {
      name: "reasoning",
      args: "low|medium|high|extra",
      hint: "How long the model may think",
      run: (a) => {
        const r = REASONING.find((x) => x.id === a.trim().toLowerCase());
        if (r) setReasoning(r.id);
        setNotice(r ? `Reasoning: ${r.label}` : "Use /reasoning low, medium, high or extra");
      },
    },
    { name: "search", args: "query", hint: "Search the web and answer", run: (a) => a && send(`Search the web and answer: ${a}`, []) },
    { name: "branch", hint: "Continue this chat in a new one", run: () => branch() },
    { name: "usage", hint: "Speed and size of this chat", run: () => setNotice(usageText()) },
    { name: "settings", hint: "Open settings", run: () => setSettings(true) },
    {
      name: "help",
      hint: "Commands and shortcuts",
      run: () =>
        setNotice(
          "Commands: /new · /slides <topic> · /compact · /model fast|medium|smart · /reasoning low|medium|high|extra · /search <query> · /branch · /usage · /settings\n" +
            "Shortcuts: Ctrl+N new chat · Ctrl+K search chats · Ctrl+B sidebar · Ctrl+, settings · Esc stop\n" +
            "Type / then a skill or saved prompt name to use it.",
        ),
    },
  ];

  const usageText = () => {
    const msgs = active?.messages ?? [];
    const answers = msgs.filter((m) => m.role === "assistant" && m.stats?.tokens);
    const tokens = answers.reduce((n, m) => n + (m.stats?.tokens ?? 0), 0);
    const speeds = answers.map((m) => m.stats!.tokensPerSecond ?? 0).filter(Boolean);
    const chars = msgs.reduce((n, m) => n + m.content.length + (m.attachments ?? []).reduce((k, a) => k + a.text.length, 0), 0);
    const ctx = Math.round(chars / 4);
    return [
      `This chat: ${msgs.length} messages · ${tokens.toLocaleString()} tokens written · about ${ctx.toLocaleString()} tokens of context (limit 16k)`,
      speeds.length ? `Speed: ${Math.round(speeds.reduce((a, b) => a + b, 0) / speeds.length)} tok/s on average` : "",
      `Mode: ${modeLabel[mode] ?? mode} · ${setup ? `${setup.hardware.ram_gb.toFixed(0)} GB RAM, engine on ${setup.backend.toUpperCase()}` : ""}`,
      "Everything runs on this computer: no usage limits, no cost.",
    ]
      .filter(Boolean)
      .join("\n");
  };

  const composerEl = status && (
    <>
    {notice && (
      <div className="mb-2 flex items-start gap-2 rounded-xl border border-line bg-panel px-3.5 py-2.5 text-[12.5px] whitespace-pre-line text-muted">
        <span className="flex-1">{notice}</span>
        <button onClick={() => setNotice(null)} className="text-faint hover:text-fg">
          ✕
        </button>
      </div>
    )}
    <Composer
      ref={composer}
      modes={status.modes}
      mode={mode}
      onMode={setMode}
      reasoning={reasoning}
      onReasoning={setReasoning}
      quote={quote}
      onClearQuote={() => setQuote(null)}
      busy={busy}
      onSend={send}
      onDraft={onDraft}
      onStop={() => (abort.current ? abort.current.abort() : warming.current?.ctrl.abort())}
      modelState={states[mode]}
      setup={setup}
      commands={commands}
    />
    </>
  );

  if (settings && status) {
    return (
      <SettingsPage
        status={status}
        states={states}
        setup={setup}
        onClose={() => {
          setSettings(false);
          core.systemPrompt().then((p) => (systemPrompt.current = p)).catch(() => {});
        }}
        onStatus={setStatus}
      />
    );
  }

  return (
    <div className="flex h-full">
      {sidebar && (
        <Sidebar
          threads={threads}
          activeId={activeId}
          onSelect={(id) => {
            setActiveId(id);
            setQuote(null);
          }}
          onNew={newChat}
          onDelete={(id) => {
            setThreads((ts) => ts.filter((t) => t.id !== id));
            if (id === activeId) setActiveId(null);
          }}
          onTogglePin={(id) => patchThread(id, (t) => ({ ...t, pinned: !t.pinned }))}
          onRename={(id, title) => title.trim() && patchThread(id, (t) => ({ ...t, title: title.trim() }))}
          onCollapse={() => setSidebar(false)}
          onOpenSettings={() => setSettings(true)}
          statusDot={<StateDot state={status?.running ? states[mode] : undefined} />}
          extra={setup && <DownloadsPanel setup={setup} />}
          projects={projects}
          onProject={openProjectChat}
          onAddProject={pickProjectFolder}
          onRemoveProject={async (id) => setProjects(await core.deleteProject(id))}
        />
      )}

      <main
        className="relative flex min-w-0 flex-1 flex-col"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (e.dataTransfer.files.length) composer.current?.addFiles(e.dataTransfer.files);
        }}
      >
        {!sidebar && (
          <div className="absolute top-3 left-3 z-10 flex gap-1">
            <IconButton title="Show sidebar (Ctrl+B)" onClick={() => setSidebar(true)}>
              <PanelLeftOpen size={16} />
            </IconButton>
            <IconButton title="New chat (Ctrl+N)" onClick={newChat}>
              <SquarePen size={16} />
            </IconButton>
          </div>
        )}

        {dropping && (
          <div className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent bg-accent/5 text-[15px] text-accent">
            Drop files to attach them (PDF, Word, text, code…)
          </div>
        )}
        {setupError && (
          <div className="mx-auto mt-4 max-w-xl rounded-lg border border-err/30 bg-err/10 px-4 py-2.5 text-[13px] text-err">
            {setupError}
          </div>
        )}

        {activeProject && (
          <div className="flex items-center gap-2 border-b border-line px-6 py-2 pl-14 text-[12.5px] text-muted">
            <FolderOpen size={14} />
            <span className="font-medium text-fg">{activeProject.name}</span>
            <span className="truncate text-faint" title={activeProject.path}>{activeProject.path}</span>
            <span className="flex-1" />
            <label className="flex items-center gap-1.5" title="Auto: commands and file changes run without asking; the assistant asks first when it judges a command risky, and pushing, publishing, system changes or deleting the whole folder always ask. Ask: every command waits for your OK (unless you trusted it).">
              Commands
              <select
                value={activeProject.permission}
                onChange={(e) => saveProject({ ...activeProject, permission: e.target.value as Project["permission"] })}
                className="rounded-md border border-line bg-bg px-1.5 py-0.5 text-fg outline-none"
              >
                <option value="ask">Ask every time</option>
                <option value="auto">Auto (asks only when needed)</option>
              </select>
            </label>
            {activeProject.trusted.length > 0 && (
              <button
                className="rounded-md border border-line px-1.5 py-0.5 hover:bg-hover"
                title={`Always allowed: ${activeProject.trusted.join(", ")}. Click to clear.`}
                onClick={() => saveProject({ ...activeProject, trusted: [] })}
              >
                {activeProject.trusted.length} trusted
              </button>
            )}
          </div>
        )}
        {active ? (
          <>
            <div
              ref={scroller}
              onScroll={(e) => {
                const el = e.currentTarget;
                stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
              }}
              className="flex-1 overflow-y-auto"
            >
              <div className="mx-auto max-w-3xl space-y-7 px-6 pt-14 pb-10">
                {active.messages.map((m, i) => (
                  <MessageView
                    key={m.id}
                    msg={m}
                    isLast={i === active.messages.length - 1}
                    busy={busy}
                    onBranch={branch}
                    modes={status?.modes ?? []}
                    modeLabel={m.mode ? modeLabel[m.mode] : undefined}
                    onReply={setQuote}
                    onEdit={edit}
                    onRegenerate={regenerate}
                    waitingText={waitingText}
                    onApprove={(toolId, choice) => approvals.current.get(toolId)?.(choice)}
                    onOpenDeck={setViewDeck}
                  />
                ))}
              </div>
            </div>
            <div className="mx-auto w-full max-w-3xl px-6 pb-5">{composerEl}</div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center px-6 pb-[12vh]">
            <h1 className="mb-7 text-[26px] font-semibold tracking-tight">What can I help with?</h1>
            <div className="w-full max-w-2xl">{composerEl}</div>
            <div className="mt-5 flex max-w-2xl flex-wrap justify-center gap-2">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  onClick={() => composer.current?.setText(s)}
                  className="rounded-full border border-line px-3.5 py-1.5 text-[12.5px] text-muted hover:bg-raised hover:text-fg"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
      </main>
      {viewDeck && <DeckViewer deck={viewDeck} onClose={() => setViewDeck(null)} />}
    </div>
  );
}
