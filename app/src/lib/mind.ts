// Memory, dreams and projects: the parts that run around the chat.
//
// Built on what the evals showed works for tiny models (docs/eval-results.md):
// - one small, grammar-constrained call per job instead of a free agent loop;
// - guidance sits next to the data (in the user message and in tool outputs), not in the system prompt;
// - programs check the model, never the model itself (the anonymisation gate and the command rules are code).
import { core, thinkingFields, type CommandOutput, type Memory, type Project, type ProjectScan, type Status } from "./api";
import { SAVED_STUB, words } from "./agent";
import { compactOutput, fillFile, FILL_LINE, hasFill } from "./fill";
import type { Thread } from "./threads";

// ---------- one constrained call ----------

/** A non-streamed call whose answer must match `schema` (llama-server turns it into a grammar). */
export async function jsonCall<T>(
  s: Status,
  model: string,
  system: string,
  user: string,
  schema: object,
  opts: { maxTokens?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const r = await fetch(`${s.base_url}/v1/chat/completions`, {
    method: "POST",
    signal: opts.signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.api_key}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: opts.maxTokens ?? 300,
      temperature: 0,
      ...thinkingFields(s, model, false),
      response_format: { type: "json_schema", json_schema: { name: "answer", schema } },
    }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  return JSON.parse(j.choices?.[0]?.message?.content ?? "null") as T;
}

// ---------- ranking ----------

/** BM25-style scores of `docs` for `query` (same stemming as document search). */
export function rank(query: string, docs: string[]): number[] {
  const q = new Set(words(query));
  const toks = docs.map((d) => words(d));
  const df = new Map<string, number>();
  toks.forEach((ts) => new Set(ts).forEach((w) => df.set(w, (df.get(w) ?? 0) + 1)));
  return toks.map((ts) => {
    let s = 0;
    const tf = new Map<string, number>();
    ts.forEach((w) => tf.set(w, (tf.get(w) ?? 0) + 1));
    q.forEach((w) => {
      const f = tf.get(w) ?? 0;
      if (f) s += (f / (f + 1.2)) * Math.log(1 + docs.length / (df.get(w) ?? 1));
    });
    return s;
  });
}

// ---------- memory ----------

/**
 * The memories that matter for this message: the best keyword matches, plus (when there are only a few
 * memories) all of them, since short lists are cheap and a tiny model misses indirect relevance.
 */
export function recallMemories(question: string, memories: Memory[], k = 4): Memory[] {
  if (memories.length <= k) return memories;
  const scores = rank(question, memories.map((m) => m.text));
  return memories
    .map((m, i) => [scores[i], m] as const)
    .filter(([s]) => s > 0)
    .sort((a, b) => b[0] - a[0])
    .slice(0, k)
    .map(([, m]) => m);
}

/** Text added at the end of the user's message (next to the question, where a small model looks). */
export function memoryNote(mems: Memory[]): string {
  if (!mems.length) return "";
  return (
    "\n\n(From your memory of this user. Use only what helps with this message; don't mention it otherwise:\n" +
    mems.map((m) => `- ${m.text}`).join("\n") +
    ")"
  );
}

const MEMORY_SCHEMA = {
  type: "object",
  properties: { facts: { type: "array", maxItems: 3, items: { type: "string", maxLength: 160 } } },
  required: ["facts"],
};

/**
 * After an answer: durable facts about the user from their own message (role, preferences, recurring
 * context), not details of the task. Returns the new facts that were saved.
 */
export async function extractMemories(s: Status, model: string, userText: string, existing: Memory[]): Promise<string[]> {
  if (userText.trim().length < 12) return [];
  const out = await jsonCall<{ facts: string[] }>(
    s,
    model,
    "You decide what an assistant should remember about its user for future chats.",
    `The user wrote:\n<<<\n${userText.slice(0, 3000)}\n>>>\n\n` +
      "List facts about the user that will still be true and useful in other chats: their job or role, the languages " +
      "they work in, how they like answers, tools and software they use, recurring projects. Write each as one short " +
      'sentence starting with "The user". Do NOT list anything about this one task, its numbers, files or results. ' +
      "Most messages contain no such fact: then reply with an empty list. Reply as JSON.",
    MEMORY_SCHEMA,
    { maxTokens: 200 },
  );
  const saved: string[] = [];
  for (const f of out?.facts ?? []) {
    const fact = f.trim();
    if (!/^the user\b/i.test(fact) || fact.length < 15) continue;
    // Skip near-duplicates: most of the fact's words already in one memory.
    const w = new Set(words(fact));
    const dup = existing.some((m) => {
      const mw = new Set(words(m.text));
      let common = 0;
      w.forEach((x) => mw.has(x) && common++);
      return common / Math.max(1, w.size) >= 0.7;
    });
    if (dup) continue;
    await core.addMemory(fact, "auto");
    saved.push(fact);
  }
  return saved;
}

// ---------- dreams ----------

/** Fixed fields only: the model picks from lists, so there is little room for private details. */
export const DREAM_SCHEMA = {
  type: "object",
  properties: {
    work: {
      enum: [
        "coding", "debugging", "code navigation", "data analysis", "document lookup", "document comparison", "extraction to structured data",
        "writing or drafting", "translation", "summarising", "classification", "planning", "research", "general question", "other",
      ],
    },
    skills: { type: "array", minItems: 1, maxItems: 4, items: { type: "string", maxLength: 70 } },
    scale: { enum: ["one short text", "one long document", "a few files", "tens of files", "hundreds of files or rows", "a conversation only"] },
    tools: { type: "array", maxItems: 4, items: { enum: ["web search", "attached documents", "terminal", "code execution", "connectors", "memory", "none"] } },
    outcome: { enum: ["solved", "partly solved", "not solved", "unclear"] },
    difficulty: { enum: ["easy", "medium", "hard"] },
  },
  required: ["work", "skills", "scale", "tools", "outcome", "difficulty"],
};

export interface DreamSummary {
  work: string;
  skills: string[];
  scale: string;
  tools: string[];
  outcome: string;
  difficulty: string;
}

const COMMON = new Set(
  ("I The A An And Or But If When What How Why Who Which Where Please Thanks Thank Hi Hello Ok Yes No Can Could Would Should " +
    "This That These Those It In On For With From To Of Is Are Was Were Be My Your Our We You He She They Me Not Also Here There " +
    "Il La Lo Le Gli Un Una Che Per Con Come Cosa Quando Dove Sono Ciao Grazie Si Der Die Das Und Ich Sie Bitte Danke Ja Nein " +
    "Le Les Des Une Est Merci Oui Non Python JavaScript TypeScript Rust Java Excel Word PDF JSON CSV SQL HTML CSS API Windows Linux " +
    "Mac Git GitHub Markdown Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April May June July " +
    "August September October November December").split(" ").map((w) => w.toLowerCase()),
);

/**
 * Words in the chat that may identify someone or something: names (capitalised words that are not sentence
 * starts or common words), e-mails, URLs, numbers and codes, file names. A dream may contain none of them.
 */
export function sensitiveTerms(thread: Thread): Set<string> {
  const out = new Set<string>();
  const texts = thread.messages.flatMap((m) => [m.content, ...(m.attachments ?? []).map((a) => `${a.name}\n${a.text.slice(0, 20000)}`)]);
  for (const t of texts) {
    for (const m of t.matchAll(/(?<![.!?\n:]\s|^)\b([A-ZÀ-Ý][\p{L}'-]{2,})/gmu)) {
      const w = m[1].toLowerCase();
      if (!COMMON.has(w)) out.add(w);
    }
    for (const m of t.matchAll(/\b[\p{Lu}]{2,}[\p{L}]*\b/gu)) if (!COMMON.has(m[0].toLowerCase())) out.add(m[0].toLowerCase()); // ACME, IBM
    for (const m of t.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+|https?:\/\/\S+|\b[\w-]+\.(?:com|ch|it|de|org|net|io)\b/gi)) out.add(m[0].toLowerCase());
  }
  for (const m of thread.messages.flatMap((x) => x.attachments ?? [])) out.add(m.name.toLowerCase().replace(/\.[^.]+$/, ""));
  return out;
}

/** Why a dream is not anonymous enough, or null if it passes. Code, not the model, decides. */
export function anonymityProblem(d: DreamSummary, sensitive: Set<string>): string | null {
  const free = d.skills.join(" ; ");
  if (/\d/.test(free)) return "contains a number";
  if (/[@/\\"“”«»]|https?:|www\./i.test(free)) return "contains an address, path or quote";
  if (/\b[\p{Lu}]{2,}\b/u.test(free)) return "contains an acronym or code";
  const toks = free.toLowerCase().match(/[\p{L}'-]{3,}/gu) ?? [];
  const hit = toks.find((t) => sensitive.has(t));
  if (hit) return `uses a word from the chat that may identify someone: "${hit}"`;
  for (const s of sensitive) if (s.length > 4 && s.includes(" ") && free.toLowerCase().includes(s)) return "repeats a name from the chat";
  return null;
}

export function dreamText(d: DreamSummary): string {
  const tools = d.tools.filter((t) => t !== "none");
  return `${d.work[0].toUpperCase()}${d.work.slice(1)} (${d.difficulty}, ${d.scale}): ${d.skills.join("; ")}.` +
    (tools.length ? ` Used ${tools.join(", ")}.` : "") + ` Outcome: ${d.outcome}.`;
}

/** Transcript for the dream call: short pieces of each turn and which tools ran, never whole files. */
function digest(thread: Thread): string {
  const parts: string[] = [];
  let budget = 6000;
  for (const m of thread.messages) {
    const tools = m.tools?.map((t) => t.name).filter(Boolean) ?? [];
    const files = m.attachments?.length ? ` [${m.attachments.length} file(s) attached]` : "";
    const line = `${m.role === "user" ? "User" : "Assistant"}${files}${tools.length ? ` [tools: ${[...new Set(tools)].join(", ")}]` : ""}: ${m.content.slice(0, 600)}`;
    if (line.length > budget) break;
    budget -= line.length;
    parts.push(line);
  }
  return parts.join("\n\n");
}

/**
 * Writes one dream about `thread`, or returns null if no draft passes the anonymity gate (two tries).
 * Runs only on this computer; the dream is saved locally by the caller.
 */
export async function dreamAbout(s: Status, model: string, thread: Thread, signal: AbortSignal): Promise<DreamSummary | null> {
  const sensitive = sensitiveTerms(thread);
  let note = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const d = await jsonCall<DreamSummary>(
      s,
      model,
      "You describe past chats as anonymous training notes about an assistant's skills.",
      `A chat between a user and an assistant:\n<<<\n${digest(thread)}\n>>>\n\n` +
        "Describe the work in terms of capabilities only, like \"searched a long manual for one value\" or " +
        "\"found the right functions in a large codebase\". In `skills`, write 1-4 short generic phrases. Never write " +
        "names of people, companies, products, places, projects or files, and no numbers, amounts, dates or quotes. " +
        `Someone reading it must not be able to tell who the user is or what the documents were about.${note} Reply as JSON.`,
      DREAM_SCHEMA,
      { maxTokens: 250, signal },
    );
    if (!d?.skills?.length) return null;
    const problem = anonymityProblem(d, sensitive);
    if (!problem) return d;
    note = ` Your previous draft was rejected because it ${problem}: use only generic words.`;
  }
  return null;
}

// ---------- terminal permissions ----------

export type Verdict = { action: "run" | "ask"; reason: string };

// Read-only commands (PowerShell and common Unix names). Anything with redirection or chaining is not "safe".
const SAFE = /^(dir|ls|gci|get-childitem|tree|type|cat|gc|get-content|more|head|tail|select-string|sls|findstr|rg|grep|wc|measure-object|where(\.exe)?|which|get-command|pwd|get-location|echo|write-output|get-item|test-path|get-filehash|resolve-path|git (status|log|diff|show|branch|ls-files|blame|rev-parse|remote -v)|python(3)? --version|node --version|npm (ls|list|--version)|cargo --version|pip (list|show|--version))\b/i;
// Always asks, whatever the mode, the trusted list or the model says.
const DANGER = /\b(rm|del|erase|rmdir|rd|remove-item|ri|format|mkfs|move-item|mv|move|ren|rename-item|copy-item|cp|xcopy|robocopy|set-content|add-content|out-file|new-item|ni|clear-content|set-itemproperty|reg|regedit|sc|net|netsh|shutdown|restart-computer|stop-process|kill|taskkill|start-process|invoke-webrequest|iwr|invoke-restmethod|irm|curl|wget|ssh|scp|ftp|bitsadmin|certutil|powershell|pwsh|cmd|bash|sh|wsl|sudo|runas|chmod|chown|icacls|takeown|setx|git (push|reset|clean|checkout|rebase|commit|merge|pull|fetch|clone)|npm (install|i|uninstall|publish|run)|npx|yarn|pnpm|pip (install|uninstall)|winget|choco|scoop|cargo (install|publish))\b|[>;&`]|\$\(|\.\.[\\/]|(^|\s|['"])([a-z]:[\\/]|~[\\/]|\/)/i;
// Read-only cmdlets that may follow a pipe.
const PIPE_SAFE = /^(select-object|select|sort-object|sort|where-object|where|\?|measure-object|measure|group-object|format-table|ft|format-list|fl|out-string|select-string|sls|findstr|get-unique|head|tail|wc)\b/i;

/** Same first word(s) as a trusted prefix, e.g. trusting "python scripts/stats.py" covers that script with any arguments. */
export const commandPrefix = (cmd: string) => {
  const t = cmd.trim().split(/\s+/);
  // "python -c ...", "node -e ...": the code is in the arguments, so only this exact command is trusted.
  return t.length > 1 && t[1].startsWith("-") ? cmd.trim() : t.slice(0, 2).join(" ");
};

/**
 * Asked even in Auto mode, whatever the model says: things that can't be undone or that leave this computer.
 * Everything else runs; the model asks first (run_command's ask_user) when it judges a command risky.
 */
const ALWAYS_ASK: [RegExp, string][] = [
  [/\bgit\s+push\b|\b(npm|yarn|pnpm|cargo)\s+publish\b|\btwine\s+upload\b/i, "Publishes or pushes outside this computer."],
  [/\b(format|mkfs|diskpart|bcdedit|shutdown|restart-computer|stop-computer|regedit|set-executionpolicy)\b|\breg\s+(add|delete|import)\b/i, "Changes the system."],
  [/\b(rm|rmdir|rd|del|erase|remove-item|ri)\b[^|;&]*?(\s|^)(\.|\*|\.[\/]\*|[\/]|[a-z]:[\/]?)(\s|$)/i, "Deletes the whole folder or a drive."],
];

/** Why a command must be confirmed in Auto mode even if the model didn't ask, or null. */
export function alwaysAsk(cmd: string): string | null {
  for (const [re, why] of ALWAYS_ASK) if (re.test(cmd.trim())) return why;
  return null;
}

/** Read-only: a safe command, optionally piped into read-only filters. */
const isReadOnly = (c: string) => {
  const parts = c.split("|").map((x) => x.trim());
  return SAFE.test(parts[0]) && parts.slice(1).every((x) => PIPE_SAFE.test(x));
};

export function ruleVerdict(cmd: string, project: Project): Verdict | null {
  const c = cmd.trim();
  if (DANGER.test(c)) return { action: "ask", reason: "Can change or delete files, install software or reach the network." };
  if (project.trusted.some((t) => c === t || c.startsWith(t + " "))) return { action: "run", reason: "You trusted this command in this project." };
  if (isReadOnly(c)) return project.permission === "auto" ? { action: "run", reason: "Read-only command." } : null;
  return null;
}

/**
 * Permission for one command. Auto (the default): everything runs, except what alwaysAsk lists and what the model
 * itself asks about (run_command's ask_user). Ask: every command waits for the user unless trusted.
 * `askUser`: the model's reason to ask first, or "" when it chose to just run.
 */
export async function permission(_s: Status, _model: string, cmd: string, project: Project, askUser = ""): Promise<Verdict> {
  const c = cmd.trim();
  if (project.trusted.some((t) => c === t || c.startsWith(t + " "))) return { action: "run", reason: "You trusted this command in this project." };
  if (project.permission === "auto") {
    // Asking for each command (or asking the model first, ~6 s per command on Smart) made Auto ask for nearly everything.
    const risk = alwaysAsk(c) ?? (askUser || null);
    return risk ? { action: "ask", reason: risk } : { action: "run", reason: "Auto: the assistant runs commands in this project." };
  }
  return ruleVerdict(c, project) ?? { action: "ask", reason: "Ask mode: every command needs your OK." };
}

// ---------- project tools ----------

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

function writeFileTool(fill: boolean) {
  return fn(
    "write_file",
    "Create a new file, or replace a whole file, with the given content. For a change to an existing file use edit_file." +
      (fill
        ? " Write the tricky logic yourself; for routine parts (argument parsing, printing and formatting, test boilerplate, " +
          "docs) put one line `# fill: <exactly what this part must do>` (`// fill:` in JS/TS) in place of the code: a fast " +
          "helper writes it."
        : ""),
    { path: { type: "string" }, content: { type: "string", description: fill ? "The file content; may contain `# fill:` lines" : "The complete file content" } },
    ["path", "content"],
  );
}

/** Project tools; `fill`: the Fast helper is loaded and can write the `# fill:` parts of files. */
export const projectTools = (fill: boolean) => (fill ? PROJECT_TOOLS.map((t) => (t.function.name === "write_file" ? writeFileTool(true) : t)) : PROJECT_TOOLS);

export const PROJECT_TOOLS = [
  fn(
    "list_files",
    "List files in the project. Optional filter: part of a path or a file kind (code, text, document, spreadsheet, image, audio, video, archive, binary).",
    { filter: { type: "string" } },
  ),
  fn("read_file", "Read a text or code file in the project (path as listed).", { path: { type: "string" } }, ["path"]),
  writeFileTool(false),
  fn(
    "edit_file",
    "Change an existing file: replace one exact piece of text. `search` must be copied exactly from the file (same " +
      "indentation) and appear only once: include 2-3 surrounding lines to make it unique.",
    { path: { type: "string" }, search: { type: "string" }, replace: { type: "string" } },
    ["path", "search", "replace"],
  ),
  fn(
    "run_command",
    "Run one PowerShell command in the project folder and get its output: search text (Select-String), count, run scripts " +
      "and tests, inspect files that aren't text (e.g. python -c with a library), git status/log/diff. Commands run without " +
      "asking. Set ask_user only for a command that could harm the user's data or system outside this task (installing " +
      "software, deleting things you did not create, using the network): the user then approves it first.",
    {
      command: { type: "string" },
      ask_user: { type: "string", description: "Only when the user should approve first: why, in a few words" },
    },
    ["command"],
  ),
];

const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** What the model sees first in a project chat: what the folder is and what is in it (pre-loaded, like the evals' column profile). */
export function projectOverview(p: Project, scan: ProjectScan): string {
  const byKind = new Map<string, number>();
  scan.files.forEach((f) => byKind.set(f.kind, (byKind.get(f.kind) ?? 0) + 1));
  const kinds = [...byKind.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(", ");
  const head = scan.files.slice(0, 150).map((f) => `${f.path} (${kb(f.size)})`).join("\n");
  return (
    `(Project "${p.name}": ${scan.is_project ? `a ${scan.kinds.join(" + ") || "code"} project` : "a folder of files"}, ` +
    `${scan.total_files} files, ${kb(scan.total_bytes)}: ${kinds}.` +
    (scan.skipped_dirs.length ? ` Not listed: ${scan.skipped_dirs.slice(0, 8).join(", ")}.` : "") +
    `\nFiles${scan.files.length > 150 ? " (first 150; use list_files with a filter for the rest)" : ""}:\n${head}\n` +
    "Use the tools to look at the files before answering: read_file for text and code, run_command to search, count, or open other kinds.\n" +
    "When asked to build or change something: plan the files first, then write each file once with write_file (it creates " +
    "folders and replaces an existing file: never delete a file to rewrite it), run it or its tests with run_command, and " +
    "fix what fails with edit_file.)"
  );
}

/**
 * [start, end) of the only run of lines in `text` equal to `search`'s lines once each is trimmed; null if none or
 * several. The range covers whole lines, without the final newline.
 */
export function looseMatch(text: string, search: string): [number, number] | null {
  const want = search.replace(/\r/g, "").split("\n").map((l) => l.trim());
  while (want.length && !want[0]) want.shift();
  while (want.length && !want[want.length - 1]) want.pop();
  if (!want.length) return null;
  const lines = text.split("\n");
  const starts: number[] = [];
  let off = 0;
  for (const l of lines) {
    starts.push(off);
    off += l.length + 1;
  }
  const hits: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i++) {
    if (want.every((w, j) => lines[i + j].replace(/\r$/, "").trim() === w)) hits.push(i);
  }
  if (hits.length !== 1) return null;
  const i = hits[0];
  const last = i + want.length - 1;
  return [starts[i], starts[last] + lines[last].replace(/\r$/, "").length];
}

/** After writing a Python file, a syntax error is reported at once instead of three tool calls later. "" when fine. */
async function compileCheck(root: string, path: string): Promise<string> {
  if (!/\.py$/i.test(path)) return "";
  const r = await core.runCommand(root, `python -m py_compile "${path.replace(/"/g, "")}"`, 30).catch(() => null);
  if (!r || r.exit_code === 0) return "";
  return `\nBut it does not compile:\n${r.output.trim().split("\n").slice(-6).join("\n")}`;
}


export interface ApprovalRequest {
  command: string;
  reason: string;
}

/** Runs a project tool. `approve` resolves to "run" | "always" | "skip" after the user clicks (or at once). */
export async function runProjectTool(
  name: string,
  args: any,
  ctx: { project: Project; scan: ProjectScan; status: Status; model: string; helper?: string; task?: string; signal?: AbortSignal },
  approve: (req: ApprovalRequest) => Promise<"run" | "always" | "skip">,
  onTrust: (prefix: string) => void,
): Promise<{ label: string; text: string; error?: boolean }> {
  const { project, scan } = ctx;
  if (name === "list_files") {
    const f = String(args.filter ?? "").toLowerCase();
    const hits = scan.files.filter((x) => !f || x.path.toLowerCase().includes(f) || x.kind === f);
    return {
      label: f ? `Listed files matching "${f}"` : "Listed the project files",
      text: hits.length
        ? hits.slice(0, 300).map((x) => `${x.path} (${x.kind}, ${kb(x.size)})`).join("\n") + (hits.length > 300 ? `\n[…${hits.length - 300} more: use a narrower filter]` : "")
        : `No file matches "${f}". Try part of a name or a kind (code, document, spreadsheet, image).`,
    };
  }
  if (name === "read_file") {
    const path = String(args.path ?? "");
    try {
      return { label: `Read ${path}`, text: await core.readProjectFile(project.path, path) };
    } catch (e: any) {
      const near = scan.files.filter((x) => x.path.toLowerCase().includes(path.split(/[\\/]/).pop()!.toLowerCase().replace(/\.[^.]+$/, ""))).slice(0, 5);
      return { label: `Couldn't read ${path}`, error: true, text: `${e?.message ?? e}${near.length ? `\nDid you mean: ${near.map((x) => x.path).join(", ")}?` : ""}` };
    }
  }
  if (name === "run_command") {
    const command = String(args.command ?? "").trim();
    if (!command) return { label: "Empty command", error: true, text: "Give the command to run." };
    // Models write bash; the shell is PowerShell. A heredoc fails with a parser error in the system's language.
    if (/<<-?\s*['"]?\w+/.test(command))
      return {
        label: "Heredoc not run",
        error: true,
        text: "This shell is PowerShell: heredocs (<<) don't exist. Put the script in a file with write_file and run it " +
          "(e.g. python check.py), or use one line: python -c \"...\".",
      };
    const verdict = await permission(ctx.status, ctx.model, command, project, String(args.ask_user ?? "").trim());
    let choice: "run" | "always" | "skip" = "run";
    if (verdict.action === "ask") choice = await approve({ command, reason: verdict.reason });
    if (choice === "skip") return { label: `Skipped: ${command}`, text: "The user chose not to run this command. Don't run it again; continue without it or ask the user." };
    if (choice === "always") onTrust(commandPrefix(command));
    const r: CommandOutput = await core.runCommand(project.path, command, 120);
    const head = r.timed_out ? "(stopped after 120 s)" : `(exit code ${r.exit_code ?? "?"}, ${r.seconds.toFixed(1)} s)`;
    // Guidance next to the output, where a small model reads it.
    const hint =
      r.exit_code && r.exit_code !== 0
        ? "\nThe command failed: read the error above, fix the command and try once more, or explain the problem to the user."
        : !r.output.trim()
          ? "\nNo output. If you expected results, try a broader search or check the path with list_files."
          : "";
    return { label: `Ran ${command}`, error: !!r.exit_code, text: `${head}\n${compactOutput(r.output) || "(no output)"}${hint}` };
  }
  if (name === "write_file" || name === "edit_file") {
    const path = String(args.path ?? "").trim();
    if (!path) return { label: "No path", error: true, text: "Give the file path." };
    // No approval: adding the folder as a project is the consent; writes can't leave it (write_project_file checks).
    try {
      if (name === "write_file") {
        const content = String(args.content ?? "");
        if (SAVED_STUB.test(content.trim()))
          return { label: `Couldn't write ${path}`, error: true, text: "Write the complete file content, not a placeholder." };
        let body = content;
        let filled = "";
        if (hasFill(content)) {
          const full = ctx.helper ? await fillFile(ctx.status, ctx.helper, path, content, ctx.task ?? "", ctx.signal).catch(() => null) : null;
          const n = content.split("\n").filter((l) => FILL_LINE.test(l)).length;
          if (full) {
            body = full;
            filled = ` The fast helper wrote the ${n} fill part${n > 1 ? "s" : ""}.`;
          } else filled = ` The helper could not write the ${n} fill line${n > 1 ? "s" : ""}: they are still in the file; replace each one with edit_file.`;
        }
        const text = (await core.writeProjectFile(project.path, path, body)) + filled + (await compileCheck(project.path, path));
        // list_files works from the scan taken when the answer started: add the new file to it.
        const rel = path.replace(/\\/g, "/").replace(/^\.?\//, "");
        if (!scan.files.some((f) => f.path === rel)) scan.files.push({ path: rel, size: body.length, kind: "code" });
        return { label: `Wrote ${path}`, text };
      }
      const search = String(args.search ?? "");
      const old = await core.readProjectFile(project.path, path, 2_000_000);
      const n = search ? old.split(search).length - 1 : 0;
      // Small models often get indentation or trailing spaces wrong: accept a match that differs only in whitespace
      // at the start and end of lines, when exactly one place matches.
      const loose = n === 0 ? looseMatch(old, search) : null;
      if (loose) {
        await core.writeProjectFile(project.path, path, old.slice(0, loose[0]) + String(args.replace ?? "") + old.slice(loose[1]));
        return { label: `Edited ${path}`, text: `Edited ${path} (matched ignoring indentation; check the indentation of the new lines).${await compileCheck(project.path, path)}` };
      }
      if (n !== 1) {
        // Point the model at the closest line, so the retry copies the real text.
        const first = search.split("\n").find((l) => l.trim())?.trim() ?? "";
        const near = old.split("\n").map((l, i) => [i + 1, l] as const).filter(([, l]) => first && l.includes(first.slice(0, 40)));
        return {
          label: `Couldn't edit ${path}`,
          error: true,
          text: n > 1
            ? `The search text appears ${n} times in ${path}. Include more surrounding lines so it appears once.`
            : `The search text was not found in ${path}.` +
              (near.length ? ` Closest lines: ${near.slice(0, 3).map(([i, l]) => `line ${i}: ${l.trim()}`).join(" | ")}.` : "") +
              " Read the file again and copy the text exactly.",
        };
      }
      await core.writeProjectFile(project.path, path, old.replace(search, () => String(args.replace ?? "")));
      return { label: `Edited ${path}`, text: `Edited ${path}.${await compileCheck(project.path, path)}` };
    } catch (e: any) {
      return { label: `Couldn't change ${path}`, error: true, text: String(e?.message ?? e) };
    }
  }
  return { label: `Unknown tool ${name}`, error: true, text: `Unknown tool ${name}. Use list_files, read_file, write_file, edit_file or run_command.` };
}
