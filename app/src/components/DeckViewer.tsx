import { useEffect, useRef, useState } from "react";
import { Maximize2, MessageSquareText, Presentation, X } from "lucide-react";
import { core } from "../lib/api";
import type { Deck } from "../lib/deck";
import type { DeckRef } from "../lib/slides";

/** Shows a compiled presentation over the chat, with the current slide's speaker notes under it.
 *  Arrow keys move between slides (reveal.js inside the frame reports the slide it shows). */
export function DeckViewer({ deck, onClose }: { deck: DeckRef; onClose: () => void }) {
  const [html, setHtml] = useState<string | null>(null);
  const [data, setData] = useState<Partial<Deck>>({});
  const [error, setError] = useState<string | null>(null);
  const [slide, setSlide] = useState(0);
  const [showNotes, setShowNotes] = useState(true);
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    core.loadDeck(deck.id).then(
      (d) => {
        setHtml(d.html);
        try {
          setData(JSON.parse(d.deck));
        } catch {}
      },
      (e) => setError(String(e?.message ?? e)),
    );
  }, [deck.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !document.fullscreenElement && onClose();
    const onMsg = (e: MessageEvent) => {
      if (e.source === frame.current?.contentWindow && typeof e.data?.deckSlide === "number") setSlide(e.data.deckSlide);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("message", onMsg);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("message", onMsg);
    };
  }, [onClose]);

  // Slide 0 is the title slide (the deck's intro); slide i is content slide i - 1.
  const notes = slide === 0 ? data.intro : data.slides?.[slide - 1]?.notes;

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-bg/95 backdrop-blur-sm">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
        <Presentation size={15} className="text-accent" />
        <span className="truncate text-[13.5px] font-medium text-fg">{deck.title}</span>
        <span className="text-[12px] text-faint">
          Slide {slide + 1} of {deck.slides} · ← → to move
        </span>
        <div className="flex-1" />
        <button
          onClick={() => setShowNotes(!showNotes)}
          className={`rounded-lg p-1.5 hover:bg-hover ${showNotes ? "text-accent" : "text-muted hover:text-fg"}`}
          title={showNotes ? "Hide speaker notes" : "Show speaker notes"}
        >
          <MessageSquareText size={15} />
        </button>
        <button
          onClick={() => frame.current?.requestFullscreen?.()}
          className="rounded-lg p-1.5 text-muted hover:bg-hover hover:text-fg"
          title="Full screen"
        >
          <Maximize2 size={15} />
        </button>
        <button onClick={onClose} className="rounded-lg p-1.5 text-muted hover:bg-hover hover:text-fg" title="Close (Esc)">
          <X size={16} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4 sm:p-6">
        {error ? (
          <div className="rounded-lg border border-err/30 bg-err/10 px-3 py-2 text-[13px] text-err">{error}</div>
        ) : html === null ? (
          <div className="text-[13px] text-muted">Opening the presentation…</div>
        ) : (
          <>
            <iframe
              ref={frame}
              title={deck.title}
              srcDoc={html}
              onLoad={() => frame.current?.contentWindow?.focus()}
              allow="fullscreen"
              className="aspect-[16/10] min-h-0 w-full max-w-[1100px] flex-1 rounded-xl border border-line bg-white shadow-2xl"
            />
            {showNotes && notes && (
              <div className="w-full max-w-[1100px] rounded-xl border border-line bg-raised px-4 py-3">
                <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-faint">Speaker notes</div>
                <p className="text-[14px] leading-relaxed text-fg">{notes}</p>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
