// Tools the model can call, how they run, and how long documents are fitted into context.
import { core, type AppSettings, type ChatMessage, type McpTools, type Skill, type ToolCall } from "./api";
import type { Attachment } from "./threads";
import { BUILTIN_CONNECTORS, MCP_MARKETPLACE } from "./marketplace";
import { runResearch, type Helper } from "./research";

/** What the chat shows while/after a tool runs. */
export interface ToolActivity {
  id: string;
  name: string;
  /** Short human label, e.g. `Searched the web for "weather Olten"`. */
  label: string;
  status: "running" | "done" | "error" | "waiting";
  /** A terminal command waiting for the user's OK (project chats). */
  approval?: { command: string; reason: string };
  /** Links found (web search), shown as small chips. */
  links?: { title: string; url: string }[];
  output?: string;
}

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

/** MCP tool names must be unique and simple: server id + "__" + tool. */
const mcpName = (serverId: string, tool: string) => `${serverId}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

export interface ToolContext {
  settings: AppSettings;
  skills: Skill[];
  mcp: McpTools;
  /** Connectors the model opened with use_connector during this answer. */
  active: Set<string>;
  /** Full text of long attached documents, searchable with search_document. */
  docs?: Attachment[];
  /** Set when web research is handed to the Fast model (see research.ts pickHelper). */
  helper?: Helper;
  signal?: AbortSignal;
}

/** A small model handles a handful of tools well and dozens badly: each opened connector shows at most this many. */
const MAX_TOOLS_PER_CONNECTOR = 10;

export async function loadToolContext(): Promise<ToolContext> {
  const [settings, skills] = await Promise.all([core.settings(), core.skills()]);
  // Always asked: built-in connectors (Files) run even when the user has added none.
  const mcp: McpTools = await core.mcpTools().catch(() => ({ tools: [], errors: {} }));
  return { settings, skills, mcp, active: new Set() };
}

/** OpenAI-style tool definitions for this request. */
export function toolDefinitions(ctx: ToolContext): unknown[] {
  const tools: unknown[] = [];
  // Always listed: the tool list is the very start of the prompt, so it must not change during an answer
  // (any change makes the engine re-read everything after it, and the read-ahead could not prepare it).
  tools.push(
    fn(
      "search_document",
      "Search the full text of an attached document or of a long tool result (web page, search results) again. Use it when the passages you were given do not contain the answer. Try different keywords, in the document's language and in English.",
      { query: { type: "string", description: "Keywords to look for" } },
      ["query"],
    ),
  );
  if (ctx.settings.web.enabled) {
    tools.push(
      ctx.helper
        ? fn(
            "web_search",
            "Research the internet: a fast helper searches, reads the best pages and returns short notes with numbered sources. Use for current events, prices, opening hours, people, places, anything recent or that you are not sure about.",
            { query: { type: "string", description: "One clear, complete question (the helper does not see this chat)" } },
            ["query"],
          )
        : fn(
            "web_search",
            "Search the internet. Use for current events, prices, opening hours, people, places, anything recent or that you are not sure about.",
            { query: { type: "string", description: "Short search query, in the language most likely to find good results" } },
            ["query"],
          ),
      fn("open_url", "Open a web page and read its text.", { url: { type: "string" } }, ["url"]),
    );
  }
  const enabled = ctx.skills.filter((s) => s.enabled);
  if (enabled.length) {
    tools.push(
      fn(
        "use_skill",
        "Load the full instructions of one of the user's skills before doing that kind of task. Available skills: " +
          enabled.map((s) => `"${s.name}" (${s.description})`).join("; "),
        { name: { type: "string", enum: enabled.map((s) => s.name) } },
        ["name"],
      ),
    );
  }
  // Connectors are progressive: the model first picks one with use_connector, and only
  // then sees that connector's tools (capped). Keeps the tool list short for small models.
  const servers = [...new Map(ctx.mcp.tools.map((t) => [t.server_id, t.server_name])).entries()];
  if (servers.length) {
    tools.push(
      fn(
        "use_connector",
        "Open one of the user's connected apps to get its tools. Connected: " +
          servers.map(([id, name]) => `"${name}" (${connectorPurpose(id, ctx)})`).join("; "),
        { name: { type: "string", enum: servers.map(([, name]) => name) } },
        ["name"],
      ),
    );
  }
  for (const t of connectorTools(ctx)) {
    tools.push({
      type: "function",
      function: {
        name: mcpName(t.server_id, t.name),
        description: t.description.slice(0, 300),
        parameters: t.input_schema ?? { type: "object", properties: {} },
      },
    });
  }
  return tools;
}

const entryOf = (serverId: string, ctx: ToolContext) =>
  BUILTIN_CONNECTORS[serverId] ?? MCP_MARKETPLACE.find((e) => e.id === ctx.settings.mcp.find((s) => s.id === serverId)?.source);

function connectorPurpose(serverId: string, ctx: ToolContext): string {
  return entryOf(serverId, ctx)?.description ?? ctx.mcp.tools.filter((t) => t.server_id === serverId).map((t) => t.name).slice(0, 5).join(", ");
}

/** Tools of the connectors opened so far: the marketplace's core set first, capped. */
function connectorTools(ctx: ToolContext) {
  const out: McpTools["tools"] = [];
  for (const id of ctx.active) {
    const all = ctx.mcp.tools.filter((t) => t.server_id === id);
    const core = entryOf(id, ctx)?.coreTools ?? [];
    const preferred = core.length ? all.filter((t) => core.includes(t.name)) : [];
    out.push(...(preferred.length ? preferred : all).slice(0, MAX_TOOLS_PER_CONNECTOR));
  }
  return out;
}

/** Runs one tool call. Returns the text for the model and updates the visible activity. */
export async function runTool(call: ToolCall, ctx: ToolContext, onUpdate: (a: ToolActivity) => void): Promise<string> {
  let args: any = {};
  try {
    args = JSON.parse(call.function.arguments || "{}");
  } catch {}
  const name = call.function.name;
  const act: ToolActivity = { id: call.id, name, label: name, status: "running" };
  const emit = (patch: Partial<ToolActivity>) => onUpdate(Object.assign(act, patch));

  try {
    if (name === "web_search" && ctx.helper) {
      emit({ label: `Fast helper researching "${args.query}"` });
      const notes = await runResearch(ctx.helper, String(args.query ?? ""), ctx, ctx.signal, onUpdate);
      emit({ status: "done", label: `Fast helper researched "${args.query}"` });
      return notes;
    }
    if (name === "web_search") {
      emit({ label: `Searching the web for "${args.query}"` });
      const out = await core.webSearch(String(args.query ?? ""));
      emit({
        status: out.error ? "error" : "done",
        label: `Searched the web for "${args.query}"`,
        links: out.results.map((r) => ({ title: r.title, url: r.url })),
        output: out.error ?? undefined,
      });
      return out.text;
    }
    if (name === "search_document") {
      if (!ctx.docs?.length) {
        emit({ status: "done", label: "Nothing to search" });
        return "There is no attached document or long tool result to search in this chat.";
      }
      emit({ label: `Searching the document for "${args.query}"` });
      const found = fitAttachments(String(args.query ?? ""), ctx.docs ?? [], 8000);
      emit({ status: "done", label: `Searched the document for "${args.query}"` });
      return found.map((a) => `From ${a.name}:\n${a.text}`).join("\n\n");
    }
    if (name === "open_url") {
      emit({ label: `Opening ${args.url}` });
      const a = await core.fetchUrl(String(args.url ?? ""));
      emit({ status: a.error ? "error" : "done", label: `Read ${String(args.url).replace(/^https?:\/\//, "").slice(0, 60)}`, output: a.error ?? undefined });
      return a.error ? `Could not open the page: ${a.error}` : a.text;
    }
    if (name === "use_skill") {
      const s = ctx.skills.find((x) => x.name === args.name || x.slug === args.name);
      emit({ status: s ? "done" : "error", label: s ? `Using skill "${s.name}"` : `Unknown skill ${args.name}` });
      return s ? s.body : "No such skill.";
    }
    if (name === "use_connector") {
      const id = ctx.mcp.tools.find((t) => t.server_name === args.name)?.server_id;
      if (!id) {
        emit({ status: "error", label: `Unknown connector ${args.name}` });
        return "No such connector.";
      }
      ctx.active.add(id);
      const list = connectorTools(ctx).filter((t) => t.server_id === id);
      emit({ status: "done", label: `Opened ${args.name}` });
      return `${args.name} is open. Its tools are now available: ${list.map((t) => `${t.name} (${t.description.slice(0, 80)})`).join("; ")}. Call the one you need.`;
    }
    const t = ctx.mcp.tools.find((x) => mcpName(x.server_id, x.name) === name);
    if (t) {
      emit({ label: `${t.server_name}: ${t.name}` });
      const r = await core.mcpCall(t.server_id, t.name, args);
      emit({ status: r.is_error ? "error" : "done", output: r.text.slice(0, 2000) });
      // Long tool output fills a small model's context and buries the answer.
      return r.text.length > 8000 ? r.text.slice(0, 8000) + "\n[…output cut: ask for a narrower request if you need more]" : r.text;
    }
    emit({ status: "error", label: `Unknown tool ${name}` });
    return `Unknown tool ${name}.`;
  } catch (e: any) {
    emit({ status: "error", output: String(e?.message ?? e) });
    return `The tool failed: ${e?.message ?? e}`;
  }
}

// ---------- context inside one answer ----------

/** Tool rounds one answer may take in a project chat (an agent building something: read, write, run tests, fix). */
export const AGENT_ROUNDS = 40;
/** Reasoning effort for agent work in project chats (when Think is on). "medium" spent 7 minutes planning one file. */
export const AGENT_EFFORT = "low";
/** ~9k tokens of the 16k context: leaves room for thinking and for writing a whole file in one call. */
export const CONTEXT_BUDGET_CHARS = 30_000;

const sizeOf = (m: ChatMessage) => (m.content?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);

/**
 * Inside one long answer (an agent run), tool results and written files pile up in the prompt. When it grows past
 * `budget` characters, everything but the last `keep` tool rounds is replaced by one-line stubs: tool output, and the
 * file contents inside old write_file/edit_file calls. Done in one go when the budget is crossed, not a little every
 * round: any change makes the engine re-read the prompt from that point (tool-result clearing kept ~all of the
 * success at 0.57x tokens in arXiv 2609.32961). Returns how many messages were cleared.
 */
export function clearOldToolResults(convo: ChatMessage[], budget: number, keep = 3): number {
  if (convo.reduce((n, m) => n + sizeOf(m), 0) <= budget) return 0;
  const rounds = convo.map((m, i) => (m.role === "assistant" && m.tool_calls?.length ? i : -1)).filter((i) => i >= 0);
  const stop = rounds.length > keep ? rounds[rounds.length - keep] : 0;
  let cleared = 0;
  for (let i = 0; i < stop; i++) {
    const m = convo[i];
    if (m.role === "tool" && !m.content.startsWith("[cleared")) {
      convo[i] = { ...m, content: `[cleared to save context: ${m.content.length} characters of tool output. Call the tool again if you need it.]` };
      cleared++;
    } else if (m.role === "assistant" && m.tool_calls?.some((c) => /^(write_file|edit_file)$/.test(c.function.name) && c.function.arguments.length > 300)) {
      convo[i] = {
        ...m,
        tool_calls: m.tool_calls.map((c) => {
          if (!/^(write_file|edit_file)$/.test(c.function.name) || c.function.arguments.length <= 300) return c;
          let path = "";
          try {
            path = JSON.parse(c.function.arguments).path ?? "";
          } catch {}
          return { ...c, function: { ...c.function, arguments: JSON.stringify({ path, note: "content cleared to save context; read_file to see the file" }) } };
        }),
      };
      cleared++;
    }
  }
  return cleared;
}

/** What a written file's content becomes in the prompt once it is on disk (write_file refuses it as content). */
export const SAVED_STUB = /^\[\d+ lines written to disk; read_file shows them\]$/;

/**
 * NOT USED by the app: in runs 2 and 3 the model read the stub of its own call as what it had written ("that's what
 * I wrote as content? That's wrong!"), then deleted and rewrote the file, 6 times. Kept for the runner's --stub on.
 *
 * Right after write_file succeeds, the file's content leaves the prompt: it is on disk, and keeping it costs twice.
 * The engine re-reads a tool call anyway after the template re-renders it (measured: ~1,000 tokens re-read, ~40 s on
 * Smart, after every whole-file write), and the content then sits in the context for the rest of the run. The change
 * is at the end of the prompt, so it costs only the stub. `ok`: ids of calls that succeeded.
 */
export function stubWrittenFiles(calls: ToolCall[], ok: Set<string>): ToolCall[] {
  return calls.map((c) => {
    if (c.function.name !== "write_file" || !ok.has(c.id) || c.function.arguments.length <= 300) return c;
    try {
      const a = JSON.parse(c.function.arguments);
      const lines = String(a.content ?? "").split("\n").length;
      return { ...c, function: { ...c.function, arguments: JSON.stringify({ path: a.path, content: `[${lines} lines written to disk; read_file shows them]` }) } };
    } catch {
      return c;
    }
  });
}

// ---------- long tool results ----------

/**
 * Characters of one tool result the model reads, by mode. Reading dominates on a slow model: Smart reads ~25 tokens/s,
 * so a 12,000-character web page (~3,000 tokens) costs ~2 minutes before the first word of the answer; Fast reads it
 * in ~4 s. Studies of agent context policies found that cutting tool output keeps most of the accuracy, while
 * summarising it with another model call adds 28–46% wall-clock time (arXiv 2609.32961).
 */
export const TOOL_RESULT_BUDGET: Record<string, number> = { smart: 4_000, medium: 10_000, fast: 16_000 };

/**
 * Fits a long tool result to the mode's budget: the start plus the passages that best match the question, with a note
 * telling the model it can search the rest. The full text is kept in ctx.docs for search_document.
 */
export function fitToolResult(question: string, toolName: string, text: string, budget: number, ctx: ToolContext | null): string {
  if (text.length <= budget || !ctx) return text.slice(0, budget);
  const full: Attachment = { name: `result of ${toolName}`, kind: "file", text };
  ctx.docs = [...(ctx.docs ?? []), full];
  return fitAttachments(question, [full], budget)[0].text;
}

// ---------- long documents ----------

const STOP = new Set(
  "the a an and or of to in on for with is are was be this that it as at by from what how why when which who can you please di il lo la le gli i un una e o per con che come cosa quando dove sono del della dei delle nel nella".split(" "),
);
export const words = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOP.has(w))
    // Light stemming: "costruisce"/"costruzione", "configure"/"configuration" match on their first 6 letters.
    .map((w) => (w.length > 6 ? w.slice(0, 6) : w));

const LANG_HINTS: [string, string[]][] = [
  ["Italian", ["il", "della", "che", "per", "sono", "una", "nel", "questo", "anche", "come"]],
  ["English", ["the", "and", "that", "with", "this", "from", "which", "are", "for", "have"]],
  ["German", ["der", "die", "und", "das", "nicht", "mit", "ist", "auf", "für", "sich"]],
  ["French", ["les", "des", "est", "une", "dans", "pour", "que", "qui", "pas", "sur"]],
  ["Spanish", ["los", "las", "que", "una", "para", "con", "por", "del", "como", "más"]],
];

/** Main language of a document, from common words in a sample of it. */
export function docLanguage(text: string): string {
  const sample = text.slice(0, 20000).toLowerCase().split(/[^a-zà-ÿ]+/);
  const counts = new Map(sample.map((w) => [w, 0]));
  sample.forEach((w) => counts.set(w, (counts.get(w) ?? 0) + 1));
  let best = "", top = 0;
  for (const [lang, ws] of LANG_HINTS) {
    const n = ws.reduce((a, w) => a + (counts.get(w) ?? 0), 0);
    if (n > top) [best, top] = [lang, n];
  }
  return best;
}

/**
 * For long documents only: asks the model for search keywords in the document's
 * language (plus synonyms), so a question in one language finds passages in another
 * and different wording still matches. One short call, about 40 tokens.
 */
export async function searchTerms(question: string, atts: Attachment[], complete: (prompt: string) => Promise<string>): Promise<string> {
  const long = atts.filter((a) => !a.error && a.text.length > ATTACHMENT_BUDGET_CHARS / Math.max(1, atts.length));
  if (!long.length) return "";
  const langs = [...new Set(long.map((a) => docLanguage(a.text)).filter(Boolean))];
  const lang = langs.join(" and ") || "the question's language";
  const prompt =
    `Question: ${question}

` +
    `I will search a document written in ${lang} for the answer. Give me search keywords: ` +
    `first 6 single words in ${lang} (how the document would phrase it, with synonyms), then 6 in English. ` +
    `Output only the 12 words separated by spaces.`;
  try {
    return (await complete(prompt)).replace(/[^\p{L}\p{N}_\- ]+/gu, " ").slice(0, 300);
  } catch {
    return "";
  }
}

/** About 4 characters per token; the rest of the context stays free for the chat and the answer. */
// Measured on real documents (scripts/doc_eval.mjs): 12k gave the same accuracy as 24k, ~40% faster.
export const ATTACHMENT_BUDGET_CHARS = 12_000;

/**
 * Fits attachments into the budget. Short files go in whole. Long ones are cut into
 * ~1,200-character passages; the start of the document plus the passages that best match
 * the question (keyword ranking, BM25-style) are kept, in their original order.
 */
export function fitAttachments(question: string, atts: Attachment[], budget = ATTACHMENT_BUDGET_CHARS): Attachment[] {
  const ok = atts.filter((a) => !a.error);
  const total = ok.reduce((n, a) => n + a.text.length, 0);
  if (total <= budget) return atts;
  const share = Math.floor(budget / Math.max(1, ok.length));
  const q = new Set(words(question));
  return atts.map((a) => {
    if (a.error || a.text.length <= share) return a;
    const chunks: string[] = [];
    let cur = "";
    for (const para of a.text.split(/\n+/)) {
      if (cur.length + para.length > 1200 && cur) {
        chunks.push(cur);
        cur = "";
      }
      cur += (cur ? "\n" : "") + para;
    }
    if (cur) chunks.push(cur);
    // Document frequency for idf.
    const df = new Map<string, number>();
    const toks = chunks.map((c) => words(c));
    toks.forEach((ts) => new Set(ts).forEach((w) => df.set(w, (df.get(w) ?? 0) + 1)));
    const scores = toks.map((ts, i) => {
      let s = i === 0 ? 1e9 : 0; // always keep the beginning (title, intro)
      const tf = new Map<string, number>();
      ts.forEach((w) => tf.set(w, (tf.get(w) ?? 0) + 1));
      let hit = 0;
      q.forEach((w) => {
        const f = tf.get(w) ?? 0;
        if (f) {
          hit++;
          s += (f / (f + 1.2)) * Math.log(1 + chunks.length / (df.get(w) ?? 1));
        }
      });
      // Coverage: a passage matching many different words of the question beats one repeating a single word.
      return s * (1 + hit / Math.max(1, q.size));
    });
    const order = scores.map((s, i) => [s, i] as const).sort((x, y) => y[0] - x[0] || x[1] - y[1]);
    const keep = new Set<number>();
    let used = 0;
    for (const [, i] of order) {
      if (used + chunks[i].length > share) continue;
      keep.add(i);
      used += chunks[i].length;
    }
    const parts: string[] = [];
    let last = -1;
    [...keep].sort((x, y) => x - y).forEach((i) => {
      if (i !== last + 1) parts.push("[…]");
      parts.push(chunks[i]);
      last = i;
    });
    if (last < chunks.length - 1) parts.push("[…]");
    const pct = Math.round((used / a.text.length) * 100);
    return {
      ...a,
      truncated: true,
      // The hint sits next to the text on purpose: small models follow nearby instructions far better.
      text:
        `(Long document: only the beginning and the passages most relevant to the question are included, about ${pct}% of it. ` +
        `If the exact answer is not in these passages, call search_document with other keywords instead of guessing.)\n${parts.join("\n")}`,
    };
  });
}
