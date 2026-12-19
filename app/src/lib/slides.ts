// /slides: turns a request (and optional attached documents) into a compiled presentation.
// The model work is deck.ts (grammar-constrained calls); compiling and theming is the Rust `compile_deck` command.
import { core, type Status } from "./api";
import { digestDocument, generateDeck, generateStudyDeck, renderQuarkdown, type Deck, type JsonCall } from "./deck";
import { jsonCall } from "./mind";
import type { Attachment } from "./threads";

/** Below this, a document goes into the prompt whole; above it, it is turned into notes first (deck.ts). */
const WHOLE_DOC_CHARS = 9000;

export interface DeckRef {
  id: string;
  title: string;
  slides: number;
}

export type SlidesProgress = { stage: "notes" | "slides" | "compile"; done: number; total: number };

export async function makePresentation(
  s: Status,
  model: string,
  request: string,
  files: Attachment[],
  onProgress: (p: SlidesProgress) => void,
  signal?: AbortSignal,
): Promise<{ ref: DeckRef; deck: Deck }> {
  const call: JsonCall = <T>(system: string, user: string, schema: object, maxTokens: number) => {
    if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
    return jsonCall<T>(s, model, system, user, schema, { maxTokens, signal });
  };
  const docs = files.filter((f) => !f.error && f.text.trim());
  const text = docs.map((d) => `# ${d.name}\n${d.text}`).join("\n\n");
  const ask = request.trim() || (docs.length ? `A presentation to study ${docs.map((d) => d.name).join(", ")}` : "");
  if (!ask) throw new Error("Say what the presentation is about, e.g. /slides why local AI matters, or attach a document.");

  let deck: Deck;
  if (text.length > WHOLE_DOC_CHARS) {
    const notes = await digestDocument(call, text, { onProgress: (done, total) => onProgress({ stage: "notes", done, total }) });
    deck = await generateStudyDeck(call, ask, notes, { text, onProgress: (done, total) => onProgress({ stage: "slides", done, total }) });
  } else {
    deck = await generateDeck(call, ask, {
      source: text || undefined,
      onProgress: (done, total) => onProgress({ stage: "slides", done, total }),
    });
  }
  onProgress({ stage: "compile", done: 0, total: 1 });
  const id = `deck-${Date.now().toString(36)}`;
  await core.compileDeck(id, renderQuarkdown(deck), JSON.stringify(deck, null, 1));
  return { ref: { id, title: deck.title, slides: deck.slides.length + 1 }, deck };
}

export const progressText = (p: SlidesProgress) =>
  p.stage === "notes"
    ? `Reading the document: part ${p.done} of ${p.total}`
    : p.stage === "slides"
      ? `Writing slides: ${p.done} of ${p.total}`
      : "Building the presentation";
