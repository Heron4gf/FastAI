import type { Thread } from "./threads";

/** Lowercase and strip accents, so "perche" finds "perché". */
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export interface Hit {
  thread: Thread;
  score: number;
  /** Short text around the first match, for the result list. */
  snippet: string;
}

/**
 * Keyword search over chats: every word must appear (title or messages, any order).
 * "quoted phrases" must appear as written. Ranked by matches (title counts more) and recency.
 */
export function searchThreads(threads: Thread[], query: string): Hit[] {
  const phrases = [...query.matchAll(/"([^"]+)"/g)].map((m) => norm(m[1]));
  const words = norm(query.replace(/"[^"]*"/g, " ")).split(/\s+/).filter(Boolean);
  const terms = [...phrases, ...words];
  if (!terms.length) return [];
  const now = Date.now();
  const hits: Hit[] = [];
  for (const t of threads) {
    const title = norm(t.title);
    const body = t.messages.map((m) => m.content).join("\n");
    const nbody = norm(body);
    let score = 0;
    let ok = true;
    for (const term of terms) {
      const inTitle = title.includes(term);
      const count = nbody.split(term).length - 1;
      if (!inTitle && !count) {
        ok = false;
        break;
      }
      score += (inTitle ? 5 : 0) + Math.min(count, 10);
    }
    if (!ok) continue;
    const days = (now - t.updatedAt) / 864e5;
    score += Math.max(0, 3 - days / 7); // a small boost for recent chats
    // Snippet around the first match in the messages (normalising keeps length per char for Latin text).
    const at = nbody.indexOf(terms[0]);
    let snippet = "";
    if (at >= 0) {
      const start = Math.max(0, at - 30);
      snippet = (start > 0 ? "…" : "") + body.slice(start, at + 70).replace(/\s+/g, " ").trim() + "…";
    }
    hits.push({ thread: t, score, snippet });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, 50);
}
