// Slide decks: the model fills small JSON schemas, code writes the Quarkdown.
//
// Small models can't write valid Quarkdown by hand (tested 2026-12-07: Gemma E2B and Qwen4 both broke
// `--strict` compiles), but they fill a constrained schema reliably. So, like mind.ts:
// 1. one outline call (title + slide kinds), 2. one call per slide with that kind's schema,
// 3. code checks, trims and renders. The deck JSON is the source of truth; `notes` feed presentation mode.
// Pure TypeScript with an injected model call, so it also runs under Node for tests.

export type SlideKind = "bullets" | "table" | "cards" | "steps" | "quote" | "flow" | "example";

export interface Slide {
  kind: SlideKind;
  title: string;
  bullets?: string[];
  table?: { columns: string[]; rows: string[][] };
  cards?: { title: string; text: string }[];
  steps?: string[];
  quote?: { text: string; source: string };
  /** 3-5 stages drawn as a left-to-right diagram. */
  flow?: string[];
  /** `fromSource`: true when the scenario is told in the document's own terms; false = an illustration. */
  example?: { title: string; situation: string; lesson: string; fromSource?: boolean };
  /** What the presenter says on this slide (1–3 sentences). */
  notes: string;
}

export interface Deck {
  title: string;
  subtitle: string;
  /** Spoken on the title slide. */
  intro: string;
  lang: string;
  slides: Slide[];
}

/** A grammar-constrained chat call: returns JSON matching `schema`. */
export type JsonCall = <T>(system: string, user: string, schema: object, maxTokens: number) => Promise<T>;

const KINDS: SlideKind[] = ["bullets", "table", "cards", "steps", "flow", "example", "quote"];
const str = (max: number) => ({ type: "string", minLength: 1, maxLength: max });
const list = (items: object, min: number, max: number) => ({ type: "array", items, minItems: min, maxItems: max });
const obj = (properties: Record<string, object>) => ({ type: "object", properties, required: Object.keys(properties) });
const NOTES = str(400);

const outlineSchema = (kinds: SlideKind[], min: number, max: number) =>
  obj({
    title: str(70),
    subtitle: str(110),
    intro: str(300),
    slides: list(obj({ kind: { type: "string", enum: kinds }, title: str(60) }), min, max),
  });

const SLIDE_SCHEMAS: Record<SlideKind, object> = {
  bullets: obj({ bullets: list(str(150), 2, 5), notes: NOTES }),
  // "Things compared" + "criteria" is easier for a small model than a free grid (it mixed the two up).
  table: obj({ items: list(str(24), 2, 3), rows: list(obj({ criterion: str(28), values: list(str(36), 2, 3) }), 2, 5), notes: NOTES }),
  cards: obj({ cards: list(obj({ title: str(28), text: str(120) }), 2, 4), notes: NOTES }),
  steps: obj({ steps: list(str(150), 2, 5), notes: NOTES }),
  quote: obj({ text: str(200), source: str(60), notes: NOTES }),
  flow: obj({ stages: list(str(40), 3, 5), notes: NOTES }),
  example: obj({ title: str(40), situation: str(220), lesson: str(140), notes: NOTES }),
};

const KIND_HELP: Record<SlideKind, string> = {
  bullets: "2-5 short bullet points",
  table: "a comparison: 2-3 things compared, and 2-5 criteria with one short value per thing",
  cards: "2-4 side-by-side cards, each a short title and one sentence",
  steps: "2-5 points revealed one at a time (a sequence, a process, or a closing list)",
  quote: "one memorable quote or key statement and its source",
  flow: "a diagram of a process or chain of cause and effect whose stages really happen one after another (not a list of parts): 3-5 stages",
  example: "one concrete, realistic example or scenario that makes an idea easy to remember, and its takeaway",
};

/** The model sees the grammar, not the schema: say what each field means, next to the task. */
const FIELD_HELP: Record<SlideKind, string> = {
  bullets: 'Fields: "bullets" = the points.',
  table:
    'Fields: "items" = the short names of the 2-3 things being compared (for example "Cloud" and "Local"); ' +
    '"rows" = one per criterion: "criterion" names it, "values" gives one short value per item, in the same order as "items", ' +
    "without repeating the item's name.",
  cards: 'Fields: "cards" = each with a 1-3 word "title" and one sentence "text".',
  steps: 'Fields: "steps" = the points, in order.',
  quote: 'Fields: "text" = a sentence quoted word for word from the material; "source" = where in the material it comes from.',
  flow: 'Fields: "stages" = the 3-5 stages in order, 2-5 words each (they become boxes joined by arrows).',
  example:
    'Fields: "title" = a short name for the example; "situation" = what happens, concretely (who, what, numbers if any), ' +
    'in 1-2 sentences; "lesson" = the one idea the example shows.',
};

const SYSTEM =
  "You plan clear, factual presentation slides. " +
  "Short phrases, no filler, no emojis, no Markdown symbols.";

type Planned = { kind: SlideKind; title: string };
type Outline = { title: string; subtitle: string; intro: string; slides: Planned[] };

/** Builds a deck in 1 + N small calls. `onProgress` gets (done, total). */
export async function generateDeck(
  call: JsonCall,
  request: string,
  opts: { source?: string; onProgress?: (done: number, total: number) => void } = {},
): Promise<Deck> {
  // The source text (a document's relevant passages) sits next to the request, where small models look.
  const ctx = opts.source ? `\n\nUse only facts from this material:\n${opts.source}` : "";
  // A quote needs material to quote from: without it, small models invent quotes and sources.
  const kinds = opts.source ? KINDS : KINDS.filter((k) => k !== "quote");
  const outline = await call<Outline>(
    SYSTEM,
    `Plan a presentation for this request: ${request}${ctx}\n\n` +
      `Give the deck title, a one-line subtitle, the sentence the presenter says on the title slide (intro), ` +
      `and 4-8 content slides. Slide kinds: ${kinds.map((k) => `${k} = ${KIND_HELP[k]}`).join("; ")}. ` +
      `Each slide covers a different point: no two slides about the same thing. ` +
      `Mix kinds (at most 3 bullets slides): use a table or cards where they fit, and end with steps.`,
    outlineSchema(kinds, 3, 10),
    700,
  );
  const slides = await writeSlides(call, request, outline, () => ctx, opts.onProgress);
  return { title: outline.title, subtitle: outline.subtitle, intro: outline.intro, lang: guessLang(request), slides };
}

/**
 * A study deck from document notes (see digestDocument). Code decides the structure, one slide per section of the
 * document, and each slide sees only its own section's notes: given all notes at once, the Fast model repeated a
 * slide word for word, skipped the document's main framework and invented a Cloud/On-premise table (2026-12-07).
 */
export async function generateStudyDeck(
  call: JsonCall,
  request: string,
  notes: DocNote[],
  opts: { maxSlides?: number; text?: string; onProgress?: (done: number, total: number) => void } = {},
): Promise<Deck> {
  // Style asks a small model doesn't follow from the prompt alone (tested 2026-12-07: "20/80" became "(20%)" in every
  // title, "with examples" gave no example), so code turns them into structure.
  const pareto = /20\s*\/\s*80|80\s*\/\s*20|pareto/i.test(request);
  const wantsExamples = /\bexamples?\b|\besemp/i.test(request);
  let sections = groupNotes(notes, opts.maxSlides ?? 8);
  const listOf = (secs: DocNote[]) => secs.map((g, i) => `${i + 1}. ${g.topic}: ${g.points.slice(0, 2).join(" ")}`).join("\n");
  let order = sections.map((_, i) => i); // most important first, when known
  if (pareto && sections.length > 4) {
    // Importance by code, not by the model: asked to pick, the Fast model took the first sections and dropped the
    // document's main framework (SAM, "the main analytical lens", 31 mentions) for BMC (12). See centrality().
    const k = Math.max(3, Math.round(sections.length * 0.6));
    const score = centrality(sections, opts.text ?? notesText(notes));
    const chosen = score.map((v, i) => [v, i] as const).sort((x, y) => y[0] - x[0]).slice(0, k).map(([, i]) => i);
    const keep = [...chosen].sort((x, y) => x - y); // slides stay in the document's order
    order = chosen.map((i) => keep.indexOf(i)); // most important first, for placing examples
    sections = keep.map((i) => sections[i]);
  }
  const outline = await call<Outline>(
    SYSTEM,
    `Request: ${request}\nWrite in ${guessLang(request)}.\n\nThe document's sections, in order:\n${listOf(sections)}\n\n` +
      `Give the deck title, a one-line subtitle, the sentence the presenter says on the title slide (intro), and ` +
      `exactly one slide per section, in the same order: a short title (no numbers) and a kind. Slide kinds: ` +
      `${KINDS.filter((k) => k !== "example").map((k) => `${k} = ${KIND_HELP[k]}`).join("; ")}. ` +
      `Use table only when a section compares named things.`,
    outlineSchema(KINDS.filter((k) => k !== "example"), sections.length, sections.length),
    900,
  );
  const clean = (t: string) => t.replace(/^\s*\d+[.)]\s*/, "").replace(/\s*\(\s*\d+\s*%\s*\)/g, "").trim();
  let planned: Planned[] = outline.slides.slice(0, sections.length).map((s) => ({
    title: clean(s.title),
    // A table needs things to compare; without a pair in the title, cards fit the same material without inventing one.
    kind: s.kind === "table" && !comparedInTitle(s.title) ? "cards" : s.kind,
  }));
  // A diagram only for real sequences: the model drew SAM's four domains as a process.
  planned = planned.map((s, i) => (s.kind === "flow" && !SEQUENCE.test(sections[i].points.join(" ")) ? { ...s, kind: "cards" } : s));
  // Variety: the Fast model picked "cards" for 5 of 6 slides. No kind three times in a row (cards ↔ bullets swap).
  planned.forEach((s, i, all) => {
    if (i >= 2 && all[i - 1].kind === s.kind && all[i - 2].kind === s.kind && (s.kind === "cards" || s.kind === "bullets")) {
      all[i] = { ...s, kind: s.kind === "cards" ? "bullets" : "cards" };
    }
  });
  const sectionNotes = (i: number) =>
    `\n\nUse only these notes from the document (section "${sections[i].topic}"):\n- ${sections[i].points.join("\n- ")}`;
  let materials = planned.map((_, i) => sectionNotes(i));
  if (wantsExamples) {
    // An example right after each of the (up to) 3 most important sections.
    const top = new Set(order.slice(0, 3));
    const withEx: Planned[] = [];
    const mats: string[] = [];
    planned.forEach((s, i) => {
      withEx.push(s);
      mats.push(materials[i]);
      if (top.has(i)) {
        withEx.push({ kind: "example", title: `Example: ${s.title}` });
        mats.push(sectionNotes(i) + "\nThe example may be an everyday situation that illustrates these notes; keep the facts right.");
      }
    });
    planned = withEx;
    materials = mats;
  }
  // The recap restates what the slides said. As "steps" fed one line per section it invented an action plan
  // ("rapid prototyping", "quick wins"): now bullets, built from the slides already written, checked like the others.
  const recap = pareto ? planned.length : -1;
  if (pareto) planned.push({ kind: "bullets", title: "The 20% to remember" });
  const material = (i: number, written: Slide[]) =>
    i === recap
      ? `\n\nRestate the 3-5 most important ideas from these slides, adding nothing new:\n${written
          .filter((x) => x.kind !== "example")
          .map((x) => `- ${x.title}: ${slideText(x)}`)
          .join("\n")}`
      : (materials[i] ?? "");
  const full: Outline = { ...outline, slides: planned };
  const slides = await writeSlides(call, request, full, material, opts.onProgress, true);
  return { title: clean(outline.title), subtitle: outline.subtitle, intro: outline.intro, lang: guessLang(request), slides };
}

/** Merges adjacent notes into at most `max` sections of similar size. */
export function groupNotes(notes: DocNote[], max: number): DocNote[] {
  const kept = notes.filter((n) => n.points.length);
  const per = Math.ceil(kept.length / Math.max(1, max));
  const out: DocNote[] = [];
  for (let i = 0; i < kept.length; i += per) {
    const g = kept.slice(i, i + per);
    out.push({ topic: g[0].topic, points: g.flatMap((n) => n.points).slice(0, 8) });
  }
  return out;
}

/** Writes each planned slide with its kind's schema. Earlier slides' text is shown, and a slide that still
 *  repeats one (>= 70% shared words) is written once more, then dropped. */
async function writeSlides(
  call: JsonCall,
  request: string,
  outline: Outline,
  material: (i: number, written: Slide[]) => string,
  onProgress?: (done: number, total: number) => void,
  grounded = false,
): Promise<Slide[]> {
  const total = outline.slides.length;
  const lang = guessLang(request);
  onProgress?.(0, total);
  const plan = outline.slides.map((s, i) => `${i + 1}. ${s.title} (${s.kind})`).join("\n");
  const slides: Slide[] = [];
  for (const [i, s] of outline.slides.entries()) {
    let problem = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      // What earlier slides already said sits right above the task, so the model doesn't say it again.
      const said = slides.map((x) => `- ${x.title}: ${slideText(x)}`).join("\n");
      const task = (help: string) =>
        `Presentation: "${outline.title}". Request: ${request}\nAll slides:\n${plan}\n` +
        (said ? `\nAlready said on earlier slides (don't repeat any of it${attempt ? ", not even in other words" : ""}):\n${said}\n` : "") +
        `\nWrite slide ${i + 1}, "${s.title}", as ${KIND_HELP[s.kind]}. ` +
        `${help} Each point says something different, in at most 15 words; vary the wording. ` +
        `Notes: what the presenter says aloud on this slide, 1-3 sentences. Write everything in ${lang}, even if the notes below are in another language.` +
        (problem ? ` Your last try was rejected: ${problem}.` : "") +
        material(i, slides);
      let slide = fitSlide(toSlide(s.kind, s.title, await writeBody(call, s, task)));
      if (slide.example?.title) {
        // The model often writes "SAM Example: DSP" itself; keep one "Example:".
        const name = slide.example.title.replace(/\bexample\b:?\s*/gi, "").replace(/^[\s:–-]+|[\s:–-]+$/g, "");
        slide.title = name ? `Example: ${name}` : s.title;
        slide.example = { ...slide.example, title: name || slide.example.title };
      }
      if (grounded) {
        const g = ground(slide, material(i, slides));
        if (!g.slide) {
          problem = g.why;
          continue;
        }
        slide = g.slide;
      }
      const text = slideText(slide);
      // Examples are short and alike ("a trucking company…"): a lower bar catches a repeated scenario.
      const bar = slide.kind === "example" ? 0.5 : 0.7;
      if (slides.some((x) => (slide.kind !== "example" || x.kind === "example") && overlap(slideText(x), text) >= bar)) {
        problem = "it repeats an earlier slide";
        continue;
      }
      slides.push(slide);
      break;
    }
    onProgress?.(i + 1, total);
  }
  return slides;
}

// ---------- faithfulness (document decks) ----------

const content = (x: string) =>
  x
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4)
    .map((w) => w.slice(0, 6));
const numbersIn = (x: string) => x.match(/\d+(?:[.,]\d+)?/g) ?? [];

/** Share of a point's content words found in the material (6-letter stems, so "digitizes"/"digital" match). */
function support(point: string, vocab: Set<string>): number {
  const ws = content(point);
  return ws.length ? ws.filter((w) => vocab.has(w)).length / ws.length : 1;
}

/**
 * Keeps a document slide to what the notes say: numbers must appear in the notes (small models made up "1000 fleets
 * with 500 service providers"), and a point whose words are mostly not in the notes is dropped. Examples may tell an
 * everyday story, so only their numbers are checked. Returns why, when nothing usable is left.
 */
export function ground(s: Slide, material: string): { slide: Slide | null; why: string } {
  const nums = new Set(numbersIn(material));
  const badNum = numbersIn(slideText(s)).find((n) => !nums.has(n));
  if (badNum) return { slide: null, why: `the number ${badNum} is not in the notes; use only numbers from the notes, or none` };
  if (s.kind === "example" && s.example) {
    // Scenarios may be made up to teach an idea; the slide says which kind it is, so an illustration
    // ("Michelin launches an AI maintenance feature") isn't read as a fact from the case.
    const fromSource = support(s.example.situation, new Set(content(material))) >= 0.6;
    return { slide: { ...s, example: { ...s.example, fromSource } }, why: "" };
  }
  const vocab = new Set(content(material));
  const ok = (x: string) => support(x, vocab) >= 0.4;
  const out: Slide = { ...s };
  if (s.bullets) out.bullets = s.bullets.filter(ok);
  if (s.steps) out.steps = s.steps.filter(ok);
  if (s.flow) out.flow = s.flow.filter(ok);
  if (s.cards) out.cards = s.cards.filter((c) => ok(`${c.title} ${c.text}`));
  const left = (out.bullets ?? out.steps ?? out.flow ?? out.cards ?? [1]).length;
  const min = s.kind === "flow" ? 3 : 1;
  return left >= min ? { slide: out, why: "" } : { slide: null, why: "its points are not in the notes; say only what the notes say" };
}

/** Sequence cues: a section only gets a flow diagram when its notes describe things happening in order. */
const SEQUENCE = /\b(then|after|before|first|next|finally|steps?|stages?|phases?|process|workflow|value stream|sequence|leads? to)\b|→/i;

/**
 * Importance of each section in the whole document, by code: its distinctive terms (acronyms such as SAM, BMM, and
 * capitalised names), counted in the full text and weighted down when every section uses them (DSP).
 */
export function centrality(sections: DocNote[], fullText: string): number[] {
  const terms = sections.map((g) => {
    const txt = `${g.topic} ${g.points.join(" ")}`;
    return new Set([...(txt.match(/\b[A-Z][A-Z0-9&]{1,6}\b/g) ?? []), ...(g.topic.match(/\b[A-Z][a-z]{3,}(?:\s+[A-Z][a-z]{3,})+/g) ?? [])]);
  });
  const docFreq = new Map<string, number>();
  terms.forEach((ts) => ts.forEach((t) => docFreq.set(t, (docFreq.get(t) ?? 0) + 1)));
  const count = (t: string) => fullText.split(t).length - 1;
  return terms.map((ts) => {
    let score = 0;
    ts.forEach((t) => (score += Math.log(1 + count(t)) * Math.log(1 + sections.length / (docFreq.get(t) ?? 1))));
    return score;
  });
}

async function writeBody(call: JsonCall, s: Planned, task: (help: string) => string): Promise<Record<string, any>> {
  if (s.kind !== "table") {
    // Divide and conquer: think in free text first, then format. A schema while the model decides what to say makes
    // small models worse at the deciding (Tam et al. 2024, "Let Me Speak Freely?"); formatting a finished draft is a
    // near-copy task they do well. The format step sees only the draft, so it can't add facts the draft didn't have.
    // What to draft depends on the kind: as "a teacher's points", examples came out as summaries, not scenarios.
    const how =
      s.kind === "example"
        ? `First draft it in plain sentences: one concrete situation (who does what, step by step) that shows the idea ` +
          `in action, then the one lesson it teaches. Not a summary of the notes.`
        : `First draft it in plain sentences, one line per point, as a teacher would: what a student must get from this ` +
          `slide, in simple words, naming the concepts (not generic advice).`;
    const { draft } = await call<{ draft: string }>(
      SYSTEM,
      task(`${how} Then one line starting "Say:" with what the presenter says aloud.`),
      obj({ draft: str(900) }),
      450,
    );
    return call<Record<string, any>>(
      SYSTEM,
      `Turn this slide draft into the slide's fields. Copy its wording; shorten if needed; add nothing that is not in it. ` +
        `${FIELD_HELP[s.kind]} "notes" = the "Say:" line.\n\nSlide "${s.title}" (${KIND_HELP[s.kind]}).\nDraft:\n${draft}`,
      SLIDE_SCHEMAS[s.kind],
      600,
    );
  }
  // Two steps: name the things compared, then fill rows whose fields ARE those names. With a values array the
  // Fast model put Local's value under Cloud (tested 2026-12-07); a field named "Cloud" keeps each value in place.
  // The names usually sit in the title ("Cloud vs. Local"); a short, separate prompt otherwise (the full task
  // made the Fast model echo "Slide 2: Confronto…" as a name).
  const items =
    comparedInTitle(s.title) ??
    (
      await call<{ items: string[] }>(
        SYSTEM,
        `Slide title: "${s.title}". Name the 2-3 things this slide compares, 1-3 words each (for example "Cloud" and "Local").`,
        obj({ items: list(str(24), 2, 3) }),
        60,
      )
    ).items;
  const names = [...new Set(items.map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean))];
  const row = obj({ criterion: str(28), ...Object.fromEntries(names.map((n) => [n, str(40)])) });
  const filled = await call<{ rows: Record<string, string>[]; notes: string }>(
    SYSTEM,
    task(
      `The things compared are: ${names.map((n) => `"${n}"`).join(", ")}. Give 2-5 rows: each names a criterion ` +
        `(a property, not one of the things), then the short value for each thing under its own name.`,
    ),
    obj({ rows: list(row, 2, 5), notes: NOTES }),
    600,
  );
  // A row whose criterion is one of the compared things is the model mixing up rows and columns.
  const rows = filled.rows.filter((r) => !names.some((n) => n.toLowerCase() === String(r.criterion).trim().toLowerCase()));
  return { items: names, rows: rows.map((r) => ({ criterion: r.criterion, values: names.map((n) => r[n] ?? "") })), notes: filled.notes };
}

// ---------- learning from a long document ----------

export interface DocNote {
  topic: string;
  points: string[];
}

/** Splits a document into ~`size`-character blocks on paragraph breaks, dropping table-of-contents dot leaders. */
export function chunkDocument(text: string, size = 6000): string[] {
  const paras = text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p && !/(\.\s){4,}/.test(p));
  const out: string[] = [];
  let cur = "";
  for (const p of paras) {
    if (cur && cur.length + p.length > size) {
      out.push(cur);
      cur = "";
    }
    cur += (cur ? "\n" : "") + p;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/**
 * Map step for documents longer than the context: one constrained call per block turns it into a topic and its key
 * points, in the document's own words where possible. The notes (a few % of the text) then feed generateDeck.
 */
export async function digestDocument(
  call: JsonCall,
  text: string,
  opts: { onProgress?: (done: number, total: number) => void } = {},
): Promise<DocNote[]> {
  const blocks = chunkDocument(text);
  const notes: DocNote[] = [];
  for (const [i, b] of blocks.entries()) {
    const n = await call<DocNote>(
      "You take study notes. Keep names, numbers and terms exactly as written. No opinions, nothing not in the text.",
      `Part ${i + 1} of ${blocks.length} of a document:\n${b}\n\n` +
        `Write the topic of this part (a few words) and its 2-5 most important points, each one short sentence. ` +
        `Skip front matter (title page, authors, contents, references).`,
      obj({ topic: str(60), points: list(str(160), 1, 5) }),
      400,
    );
    notes.push({ topic: n.topic.trim(), points: n.points.map((p) => p.trim()).filter(Boolean) });
    opts.onProgress?.(i + 1, blocks.length);
  }
  return notes;
}

/** Notes as compact source material for generateDeck. */
export const notesText = (notes: DocNote[]) => notes.map((n) => `${n.topic}: ${n.points.join(" ")}`).join("\n");

/** "Confronto: AI Cloud vs. AI Locale" → ["AI Cloud", "AI Locale"]; null when the title names no pair. */
export function comparedInTitle(title: string): string[] | null {
  const body = title.includes(":") ? title.slice(title.lastIndexOf(":") + 1) : title;
  const parts = body.split(/\s+(?:vs\.?|versus|contro|o|or)\s+|\s*\/\s*/i).map((x) => x.trim()).filter(Boolean);
  return parts.length >= 2 && parts.length <= 3 && parts.every((p) => p.split(/\s+/).length <= 4) ? parts : null;
}

/** Maps one schema answer onto a Slide (each kind's schema has its own field names). */
export function toSlide(kind: SlideKind, title: string, b: Record<string, any>): Slide {
  const slide: Slide = { kind, title, notes: String(b.notes ?? "") };
  if (kind === "bullets") slide.bullets = b.bullets;
  if (kind === "steps") slide.steps = b.steps;
  if (kind === "cards") slide.cards = b.cards;
  if (kind === "quote") slide.quote = { text: b.text, source: b.source };
  if (kind === "flow") slide.flow = b.stages;
  if (kind === "example") slide.example = { title: b.title, situation: b.situation, lesson: b.lesson };
  if (kind === "table") {
    const items: string[] = b.items ?? [];
    slide.table = {
      columns: ["", ...items],
      rows: (b.rows ?? []).map((r: { criterion: string; values: string[] }) => [r.criterion, ...items.map((_, j) => r.values?.[j] ?? "")]),
    };
  }
  return slide;
}

/** The visible text of a slide, one line (for "already said" and for checks). */
export function slideText(s: Slide): string {
  const parts = [
    ...(s.bullets ?? []),
    ...(s.steps ?? []),
    ...(s.cards ?? []).map((c) => `${c.title}: ${c.text}`),
    ...(s.table ? s.table.rows.map((r) => r.join(" ")) : []),
    ...(s.quote ? [s.quote.text] : []),
    ...(s.flow ?? []),
    ...(s.example ? [s.example.title, s.example.situation, s.example.lesson] : []),
  ];
  return parts.join("; ").slice(0, 300);
}

const wordSet = (x: string) => new Set(x.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
/** Share of the shorter text's words found in the other: 1 = same words. */
function overlap(a: string, b: string): number {
  const [x, y] = [wordSet(a), wordSet(b)];
  const small = x.size <= y.size ? x : y;
  const big = small === x ? y : x;
  if (!small.size) return 0;
  let hit = 0;
  small.forEach((w) => big.has(w) && hit++);
  return hit / small.size;
}
/** Drops points that repeat an earlier one (>= 70% shared words, like memory de-duplication), keeping `min`. */
function dedupe(items: string[], min: number): string[] {
  const kept: string[] = [];
  for (const it of items) if (!kept.some((k) => overlap(k, it) >= 0.7)) kept.push(it);
  return kept.length >= min ? kept : items.slice(0, Math.max(min, kept.length));
}

/** Small quantized models sometimes drop a stray character from another script into Latin text ("per딜"). */
const STRAY = /[Ѐ-ӿ֐-ۿऀ-෿぀-ヿ㐀-鿿가-힯]/gu;
/** A point needs a few real words; "," or "-" is a failed fill. */
const isPoint = (x: string) => (x.match(/\p{L}/gu) ?? []).length >= 8;

/** Makes the model's slide safe to render: whitespace, stray characters, table shape, empty and repeated points.
 *  Decks are Latin-script (Italian/English) for now; widen STRAY's use if other scripts are added. */
export function fitSlide(s: Slide): Slide {
  const t = (x: string) => String(x ?? "").replace(STRAY, "").replace(/\s+/g, " ").trim();
  const out: Slide = { ...s, title: t(s.title), notes: t(s.notes).replace(/^say:\s*/i, "") };
  if (s.bullets) out.bullets = dedupe(s.bullets.map(t).filter(isPoint), 1);
  if (s.steps) out.steps = dedupe(s.steps.map(t).filter(isPoint), 1);
  if (s.cards) {
    // Two cards with the same title ("Customer Segments" twice) become one card with both texts.
    const byTitle = new Map<string, { title: string; text: string }>();
    for (const c of s.cards.map((c) => ({ title: t(c.title), text: t(c.text) }))) {
      const k = c.title.toLowerCase();
      const prev = byTitle.get(k);
      byTitle.set(k, prev ? { ...prev, text: `${prev.text} ${c.text}` } : c);
    }
    out.cards = [...byTitle.values()];
  }
  if (s.quote) out.quote = { text: t(s.quote.text), source: t(s.quote.source) };
  if (s.flow) out.flow = s.flow.map(t).filter(Boolean).slice(0, 5);
  if (s.example) out.example = { title: t(s.example.title), situation: t(s.example.situation), lesson: t(s.example.lesson) };
  if (s.table) {
    const width = s.table.columns.length;
    out.table = {
      columns: s.table.columns.map(t),
      rows: s.table.rows.map((r) => Array.from({ length: width }, (_, j) => t(r[j] ?? ""))),
    };
  }
  return out;
}

const NAMED_LANGS: [RegExp, string][] = [
  [/\b(italian|italiano)\b/i, "Italian"],
  [/\b(german|deutsch|tedesco)\b/i, "German"],
  [/\b(french|français|francese)\b/i, "French"],
  [/\b(spanish|español|spagnolo)\b/i, "Spanish"],
];
/** Decks are in English unless the request names another language ("…in Italian"). */
function guessLang(text: string): string {
  return NAMED_LANGS.find(([re]) => re.test(text))?.[1] ?? "English";
}

// ---------- Quarkdown ----------

/** Escapes text for a Markdown line: Quarkdown would read a leading "." as a function call. */
function md(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/([*_`|<>#[\]])/g, "\\$1")
    .replace(/^\./, "\\.")
    .replace(/^(\d+)\. /, "$1\\. ");
}

/** Text inside a function argument `{...}`: no braces allowed. */
const arg = (text: string) => text.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();

const indent = (n: number, text: string) => " ".repeat(n) + text;

export function renderQuarkdown(deck: Deck, theme = { color: "paperwhite", layout: "minimal" }): string {
  const out: string[] = [
    `.docname {${arg(deck.title)}}`,
    ".doctype {slides}",
    `.doclang {${arg(deck.lang)}}`,
    `.theme {${theme.color}} layout:{${theme.layout}}`,
    "",
    `# ${md(deck.title)}`,
    "",
    md(deck.subtitle),
  ];
  for (const s of deck.slides) {
    out.push("", "<<<", "", `## ${md(s.title)}`, "");
    if (s.kind === "bullets" && s.bullets) out.push(...s.bullets.map((b) => `- ${md(b)}`));
    if (s.kind === "steps" && s.steps) {
      for (const step of s.steps) out.push(".fragment", indent(4, `- ${md(step)}`));
    }
    if (s.kind === "table" && s.table) {
      const row = (cells: string[]) => `| ${cells.map(md).join(" | ")} |`;
      out.push(row(s.table.columns), `|${s.table.columns.map(() => "---").join("|")}|`, ...s.table.rows.map(row));
    }
    if (s.kind === "cards" && s.cards) {
      out.push(".row alignment:{spacebetween}");
      for (const c of s.cards) out.push(indent(4, `.box {${arg(c.title)}}`), indent(8, md(c.text)));
    }
    if (s.kind === "quote" && s.quote) out.push(`> ${md(s.quote.text)}`, ">", `> — ${md(s.quote.source)}`);
    if (s.kind === "flow" && s.flow?.length) {
      // Mermaid labels: quotes and brackets would end the label early.
      const label = (x: string) => x.replace(/["[\]{}()<>|]/g, " ").replace(/\s+/g, " ").trim();
      out.push(".mermaid", indent(4, "flowchart LR"));
      s.flow.forEach((st, i) => out.push(indent(8, i ? `N${i - 1} --> N${i}["${label(st)}"]` : `N0["${label(st)}"]`)));
    }
    if (s.kind === "example" && s.example) {
      out.push(`.box {${s.example.fromSource === false ? "Illustration" : "From the case"}: ${arg(s.example.title)}}`, indent(4, md(s.example.situation)), "", `> **Takeaway:** ${md(s.example.lesson)}`);
    }
  }
  return out.join("\n") + "\n";
}
