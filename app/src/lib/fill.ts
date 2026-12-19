// "Fill" writing: the slow, smart model writes a file's structure and the tricky logic, and marks routine parts with
// `# fill: <what it does>` lines; the Fast model writes those parts. Writing is the bottleneck of agent work on a slow
// model (measured: 21.5 of 25 minutes; Smart writes ~8 tokens/s at agent context lengths, Fast ~44), so every line
// Fast writes instead of Smart is ~5x cheaper. Deterministic checks keep it honest: Smart's own lines must survive
// unchanged, and the file must compile.
import { complete, type Status } from "./api";

/** A line that asks the helper to write code: `# fill: parse the arguments` (Python) or `// fill: ...` (JS/TS/C-like). */
export const FILL_LINE = /^(\s*)(?:#|\/\/)\s*fill:\s*(.+)$/;

export const hasFill = (content: string) => content.split("\n").some((l) => FILL_LINE.test(l));
const countFill = (content: string) => content.split("\n").filter((l) => FILL_LINE.test(l)).length;

/** True if every line of `skeleton` except the fill lines appears in `full`, in the same order (whitespace-trimmed). */
export function keepsSkeleton(skeleton: string, full: string): boolean {
  const want = skeleton.split("\n").filter((l) => l.trim() && !FILL_LINE.test(l)).map((l) => l.trim());
  const have = full.split("\n").map((l) => l.trim());
  let j = 0;
  for (const w of want) {
    while (j < have.length && have[j] !== w) j++;
    if (j === have.length) return false;
    j++;
  }
  return true;
}

const LANG: Record<string, string> = { py: "python", ts: "typescript", tsx: "tsx", js: "javascript", rs: "rust", go: "go", java: "java", cs: "csharp" };

/**
 * Asks the helper model to replace the fill lines. Returns the full file, or null if the helper changed other lines
 * or produced nothing (the caller then writes the skeleton and tells the smart model to write those parts itself).
 */
export async function fillFile(s: Status, helperModel: string, path: string, skeleton: string, task: string, signal?: AbortSignal): Promise<string | null> {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const lang = LANG[ext] ?? ext;
  const prompt =
    `Project task, for context:\n<task>\n${task.slice(0, 3000)}\n</task>\n\n` +
    `File ${path}:\n\`\`\`${lang}\n${skeleton}\n\`\`\`\n\n` +
    "Replace every line that starts with `# fill:` or `// fill:` with working code that does what the line says, at the " +
    "same indentation. Keep every other line exactly as it is. Output the complete file in one code block, nothing else.";
  const out = await complete(s, helperModel, prompt, signal, 4000, { dry_multiplier: 0 });
  if ((globalThis as any).FILL_DEBUG) console.log(`RAW HELPER OUTPUT:\n${out}`);
  const m = out.match(/```[\w+-]*\n([\s\S]*?)```/);
  // Small models keep the `# fill:` line as a comment and write the code under it (measured on Gemma 4 E2B): drop it.
  const full = (m ? m[1] : out).split("\n").filter((l) => !FILL_LINE.test(l)).join("\n").replace(/\s+$/, "") + "\n";
  if (!full.trim() || !keepsSkeleton(skeleton, full) || full.split("\n").length <= skeleton.split("\n").length - countFill(skeleton)) return null;
  return full;
}

/**
 * Long command output, cut to what the model needs: for test runs and tracebacks, the failures and the summary;
 * otherwise the start and the end. Reading costs ~40 ms per token on Smart.
 */
export function compactOutput(out: string, max = 3000): string {
  if (out.length <= max) return out;
  const lines = out.split("\n");
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (/^(FAIL|ERROR|FAILED|Traceback|=+\s*$|-+\s*$|Ran \d+ test|OK\b|AssertionError|\w*Error\b|E\s{3})/.test(l.trim()) || /\b(failed|passed|error)\b/i.test(l)) {
      for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 6); k++) keep.add(k);
    }
  });
  let picked = [...keep].sort((a, b) => a - b).map((i) => lines[i]).join("\n");
  if (!picked.trim() || picked.length > max) picked = `${out.slice(0, max / 2)}\n[…]\n${out.slice(-max / 2)}`;
  return `${picked}\n[output shortened from ${out.length} characters: failures, errors and the summary kept]`;
}
