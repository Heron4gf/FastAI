// Research helper: when the chat runs on a slow model (Smart), web research is done by the Fast model, which reads
// pages ~36x faster (~900 vs ~25 tokens/s on a Snapdragon X Elite), and only its short notes reach the slow model.
// Same idea as delegating search to a cheap model, but local: the helper and the chat's model share one engine.
import { core, loadedModels, streamChat, type ChatMessage, type Status } from "./api";
import { fitToolResult, runTool, toolDefinitions, type ToolActivity, type ToolContext } from "./agent";

export interface Helper {
  status: Status;
  /** Mode id of the helper model ("fast"). */
  model: string;
}

/** Modes slow enough at reading that handing research to Fast pays off. */
const SLOW_MODES = new Set(["smart"]);
// Measured on a 32 GB Snapdragon X Elite (2026-12-02), as drops in available RAM with the app's presets at 16k context:
// Smart (Caveling IQ3_S) 14 GB, Fast (Gemma 4 E2B) 2.4 GB. Both loaded with 0.7 GB left: Smart still wrote at 13.2 tok/s
// (12.6 alone), so a small reserve is enough.
const HELPER_GB = 2.5;
const MARGIN_GB = 0.5;
const MAIN_GB: Record<string, number> = { smart: 14 };

/**
 * Whether this answer uses the helper. Only when both models fit in RAM together: swapping the chat's model out for
 * the helper would make it re-read its whole prompt afterwards (~35 s on Smart), which costs more than it saves.
 * Without the helper, the slow model searches itself and long results are trimmed (TOOL_RESULT_BUDGET).
 */
export async function pickHelper(s: Status, mode: string, webEnabled: boolean): Promise<Helper | undefined> {
  if (!webEnabled || !SLOW_MODES.has(mode)) return undefined;
  const fast = s.modes.find((m) => m.id === "fast" && m.available);
  if (!fast) return undefined;
  const [loaded, free] = await Promise.all([loadedModels(s), core.availableRamGb().catch(() => 0)]);
  const need = (loaded.includes(fast.id) ? 0 : HELPER_GB) + (loaded.includes(mode) ? 0 : MAIN_GB[mode] ?? 14) + MARGIN_GB;
  return free >= need ? { status: s, model: fast.id } : undefined;
}

const RESEARCH_TOOLS = new Set(["web_search", "open_url"]);

/**
 * The helper's own loop: search, open the best page or two, then write notes with numbered sources.
 * Returns the notes for the chat's model, at most ~2,500 characters.
 */
export async function runResearch(
  h: Helper,
  question: string,
  ctx: ToolContext,
  signal: AbortSignal | undefined,
  onUpdate: (a: ToolActivity) => void,
): Promise<string> {
  // The helper uses the plain tools (no helper inside the helper) and its own searchable store.
  const sub: ToolContext = { ...ctx, helper: undefined, docs: [], active: new Set(), signal };
  const tools = toolDefinitions(sub).filter((t: any) => RESEARCH_TOOLS.has(t.function.name));
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You find facts on the web for another assistant. Use web_search, then open_url on the one or two most promising " +
        "results if the snippets are not enough. Today is " + new Date().toDateString() + ".",
    },
    {
      role: "user",
      content:
        `Question: ${question}\n\n` +
        "Search, read, then reply with notes only: at most 8 bullet points with the facts that answer the question, each " +
        "ending with its source number like [1]; then a line 'Sources:' and one line per source: [n] title - link. " +
        "Only facts from what you read. If it does not answer the question, say what is missing.",
    },
  ];
  let notes = "";
  for (let round = 0; round < 4; round++) {
    let text = "";
    const res = await streamChat(
      h.status,
      { model: h.model, messages, reasoning: false, signal: signal ?? new AbortController().signal, tools: round < 3 ? tools : undefined },
      { onContent: (d) => (text += d), onReasoning: () => {}, onDone: () => {} },
    );
    if (res.finishReason !== "tool_calls" || !res.toolCalls.length) {
      notes = text.trim();
      break;
    }
    messages.push({ role: "assistant", content: text, tool_calls: res.toolCalls });
    for (const call of res.toolCalls) {
      const out = await runTool(call, sub, (a) => onUpdate({ ...a, label: `Helper: ${a.label}` }));
      // Fast reads quickly, but its context is 16k tokens: up to 8,000 characters per result.
      messages.push({ role: "tool", tool_call_id: call.id, content: fitToolResult(question, call.function.name, out, 8_000, sub) });
    }
  }
  if (!notes) return "The research helper found nothing usable. Answer from what you know and say that you could not check it online.";
  return `Notes from the research helper (it searched and read the pages; cite its sources):\n${notes.slice(0, 2_500)}`;
}
