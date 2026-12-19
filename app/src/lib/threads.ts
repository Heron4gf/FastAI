import type { ChatMessage, StreamStats } from "./api";
import type { ToolActivity } from "./agent";

/** A dropped file or an opened link, sent to the model with the message. */
export interface Attachment {
  name: string;
  kind: "file" | "link";
  text: string;
  truncated?: boolean;
  error?: string;
}

export interface Msg {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  /** Text the user replied to (shown as a quote chip above their message). */
  quote?: string;
  mode?: string;
  stats?: StreamStats;
  error?: string;
  streaming?: boolean;
  /** Waiting for the engine or the model to finish downloading. */
  waiting?: boolean;
  attachments?: Attachment[];
  /** Tools the model used for this answer (web search, skills, MCP…). */
  tools?: ToolActivity[];
  /** A skill picked with / in the composer: its instructions go with the message. */
  skill?: { name: string; body: string };
  /** Small grey note under the answer (e.g. stopped because it was looping). */
  note?: string;
  /** A presentation made with /slides (opened in the viewer). */
  deck?: import("./slides").DeckRef;
}

export interface Thread {
  id: string;
  title: string;
  mode: string;
  /** Old chats saved a Think on/off switch; new ones save the reasoning level. */
  think?: boolean;
  reasoning?: import("./api").Reasoning;
  /** When the date and time in this chat's system prompt were taken (see chatStamp). */
  stampAt?: number;
  /** /compact: the model sees `summary` instead of the first `upTo` messages (the screen still shows them). */
  compact?: { upTo: number; summary: string };
  pinned?: boolean;
  /** Chat inside a project folder (gets the project tools). */
  projectId?: string;
  messages: Msg[];
  createdAt: number;
  updatedAt: number;
}

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

export function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 48 ? line.slice(0, 47) + "…" : line || "New chat";
}

/**
 * The time shown in a chat's system prompt. It stays fixed for 30 minutes: the engine re-reads everything after the
 * first changed token, so a clock that ticks every minute would make each turn re-read the whole chat (~35 s per
 * 1,000 tokens on a 26B model).
 */
export const chatStamp = (prev?: number, now = Date.now()) => (prev && now - prev < 30 * 60_000 && now >= prev ? prev : now);

/** Converts the UI thread into the messages sent to the model. */
export function toChatMessages(messages: Msg[], system = "", stamp = Date.now(), compact?: Thread["compact"]) {
  const out: ChatMessage[] = [];
  // A summary no longer applies if messages it covers were removed (regenerate, branch): send everything instead.
  if (compact && compact.upTo >= messages.length) compact = undefined;
  const recap = compact ? `\n\nSummary of the earlier part of this conversation (the messages themselves are no longer shown to you):\n${compact.summary}` : "";
  if (system.trim() || recap) {
    const date = new Date(stamp).toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
    const time = new Date(stamp).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
    out.push({ role: "system", content: system.split("{{date}}").join(date).split("{{time}}").join(time) + recap });
  }
  for (const m of compact ? messages.slice(compact.upTo) : messages) {
    if (m.error || (m.role === "assistant" && m.streaming)) continue;
    let content = m.quote ? `> ${m.quote.replace(/\n/g, "\n> ")}\n\n${m.content}` : m.content;
    if (m.skill) content = `Follow the instructions of the skill "${m.skill.name}":\n${m.skill.body}\n\n---\n\n${content}`;
    for (const a of m.attachments ?? []) {
      const what = a.kind === "link" ? `Content of the web page ${a.name}` : `Attached file "${a.name}"`;
      content += a.error
        ? `\n\n[${what}: could not be read: ${a.error}]`
        : `\n\n<<< ${what}${a.truncated ? " (truncated)" : ""}\n${a.text}\n>>>`;
    }
    out.push({ role: m.role, content });
  }
  return out;
}

const URL_RE = /\bhttps?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?]/g;

/** Links in a message, opened and given to the model (at most 3). */
export function findUrls(text: string): string[] {
  return [...new Set(text.match(URL_RE) ?? [])].slice(0, 3);
}

export function groupByDate(threads: Thread[]): { label: string; items: Thread[] }[] {
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const groups: Record<string, Thread[]> = { Pinned: [], Today: [], Yesterday: [], "Last 7 days": [], Older: [] };
  for (const t of [...threads].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (t.pinned) groups.Pinned.push(t);
    else if (t.updatedAt >= startOfDay) groups.Today.push(t);
    else if (t.updatedAt >= startOfDay - 864e5) groups.Yesterday.push(t);
    else if (t.updatedAt >= startOfDay - 7 * 864e5) groups["Last 7 days"].push(t);
    else groups.Older.push(t);
  }
  return Object.entries(groups)
    .filter(([, items]) => items.length)
    .map(([label, items]) => ({ label, items }));
}
