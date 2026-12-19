import { memo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { AlertCircle, Brain, Presentation, Check, ChevronRight, Copy, CornerUpLeft, FileText, Globe, Link2, Loader2, GitBranch, Pencil, RotateCcw, Shuffle, Sparkles, Wrench } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { ToolActivity } from "../lib/agent";
import type { Msg } from "../lib/threads";
import type { DeckRef } from "../lib/slides";

interface Props {
  msg: Msg;
  isLast: boolean;
  busy: boolean;
  modeLabel?: string;
  onReply: (text: string) => void;
  onEdit: (msg: Msg) => void;
  /** Re-answers this message; optionally with another mode (fast/medium/smart). */
  onRegenerate: (msg: Msg, modeId?: string) => void;
  /** Continues the conversation up to this message in a new chat. */
  onBranch: (msg: Msg) => void;
  modes: { id: string; label: string; available: boolean }[];
  waitingText?: string;
  /** Answer to a terminal command waiting for approval (project chats). */
  onApprove?: (toolId: string, choice: "run" | "always" | "skip") => void;
  /** Opens a /slides presentation in the viewer. */
  onOpenDeck?: (deck: DeckRef) => void;
}

export const MessageView = memo(function MessageView({ msg, busy, modeLabel, onReply, onEdit, onRegenerate, onBranch, modes, waitingText, onApprove, onOpenDeck }: Props) {
  if (msg.role === "user") {
    return (
      <div className="group flex flex-col items-end gap-1.5">
        {msg.quote && (
          <div className="flex max-w-[80%] items-start gap-1.5 text-xs text-muted">
            <CornerUpLeft size={12} className="mt-0.5 shrink-0" />
            <span className="line-clamp-2">{msg.quote}</span>
          </div>
        )}
        {msg.skill && (
          <div className="flex items-center gap-1.5 text-[12px] text-accent">
            <Sparkles size={12} /> {msg.skill.name}
          </div>
        )}
        {msg.attachments?.length ? (
          <div className="flex max-w-[80%] flex-wrap justify-end gap-1.5">
            {msg.attachments.map((a, i) => (
              <span
                key={i}
                title={a.error ?? a.name}
                className={`flex max-w-64 items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px] ${a.error ? "border-err/40 text-err" : "border-line text-muted"}`}
              >
                {a.kind === "link" ? <Link2 size={12} className="shrink-0" /> : <FileText size={12} className="shrink-0" />}
                <span className="truncate">{a.kind === "link" ? a.name.replace(/^https?:\/\//, "") : a.name}</span>
                {a.error && <span>· couldn't open</span>}
              </span>
            ))}
          </div>
        ) : null}
        <div className="max-w-[80%] rounded-2xl rounded-br-md bg-raised px-4 py-2.5 whitespace-pre-wrap">
          {msg.content}
        </div>
        <Actions>
          <CopyButton text={msg.content} />
          {!busy && (
            <Action title="Edit and resend" onClick={() => onEdit(msg)}>
              <Pencil size={13} />
            </Action>
          )}
          <Action title="Continue from here in a new chat" onClick={() => onBranch(msg)}>
            <GitBranch size={13} />
          </Action>
        </Actions>
      </div>
    );
  }

  const waiting = msg.streaming && !msg.content && !msg.reasoning;
  return (
    <div className="group">
      {msg.tools?.length ? <Tools items={msg.tools} onApprove={onApprove} /> : null}
      {msg.reasoning && <Reasoning text={msg.reasoning} live={!!msg.streaming && !msg.content} />}
      {waiting && <WakingIndicator text={msg.waiting ? waitingText : undefined} />}
      {msg.error ? (
        <div className="rounded-lg border border-err/30 bg-err/10 px-3 py-2 text-[13px] text-err">{msg.error}</div>
      ) : (
        <div className={`prose-chat ${msg.streaming && msg.content ? "caret" : ""}`}>
          <Markdown text={msg.content} />
        </div>
      )}
      {msg.deck && (
        <button
          onClick={() => onOpenDeck?.(msg.deck!)}
          className="mt-3 flex w-full max-w-md items-center gap-3 rounded-xl border border-line bg-raised px-4 py-3 text-left hover:border-accent/50"
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent/15 text-accent">
            <Presentation size={17} />
          </span>
          <span className="min-w-0">
            <span className="block truncate text-[13.5px] font-medium text-fg">{msg.deck.title}</span>
            <span className="block text-[12px] text-muted">{msg.deck.slides} slides · Open presentation</span>
          </span>
        </button>
      )}
      {msg.note && (
        <div className="mt-2 flex items-center gap-1.5 text-[12px] text-faint italic">
          {msg.streaming && <Loader2 size={12} className="animate-spin" />}
          {msg.note}
        </div>
      )}
      {!msg.streaming && (
        <Actions align="start">
          <CopyButton text={msg.content} />
          <Action title="Reply to this" onClick={() => onReply(msg.content)}>
            <CornerUpLeft size={13} />
          </Action>
          {!busy && (
            <Action title="Regenerate" onClick={() => onRegenerate(msg)}>
              <RotateCcw size={13} />
            </Action>
          )}
          {!busy && <RegenerateWith modes={modes} onPick={(id) => onRegenerate(msg, id)} />}
          <Action title="Continue from here in a new chat" onClick={() => onBranch(msg)}>
            <GitBranch size={13} />
          </Action>
          <span className="ml-1 text-[11px] text-faint">
            {[
              modeLabel,
              msg.stats?.tokensPerSecond ? `${msg.stats.tokensPerSecond.toFixed(0)} tok/s` : null,
              msg.stats?.firstTokenSeconds && msg.stats.firstTokenSeconds > 1.5
                ? `first token ${msg.stats.firstTokenSeconds.toFixed(1)}s`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </Actions>
      )}
    </div>
  );
});

const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[[rehypeHighlight, { detect: true, ignoreMissing: true }]]}
      components={{ pre: CodeBlock, a: ExternalLink }}
    >
      {text}
    </ReactMarkdown>
  );
});

function CodeBlock({ children }: React.HTMLAttributes<HTMLPreElement>) {
  const child = Array.isArray(children) ? children[0] : children;
  const className: string = (child as any)?.props?.className ?? "";
  const lang = /language-(\w+)/.exec(className)?.[1] ?? "";
  const text = extractText(child);
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-[#16161a]">
      <div className="flex items-center justify-between border-b border-line/70 px-3 py-1.5 text-[11px] text-muted">
        <span className="font-mono">{lang || "code"}</span>
        <CopyButton text={text} label />
      </div>
      <pre className="overflow-x-auto px-4 py-3 font-mono text-[12.5px] leading-relaxed text-[#e6e6ea]">{children}</pre>
    </div>
  );
}

/** "Regenerate with…" menu: answer again with a different mode. */
function RegenerateWith({ modes, onPick }: { modes: Props["modes"]; onPick: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="relative">
      <Action title="Regenerate with another model" onClick={() => setOpen(!open)}>
        <Shuffle size={13} />
      </Action>
      {open && (
        <div className="absolute bottom-8 left-0 z-30 w-44 rounded-xl border border-line bg-raised p-1 shadow-2xl" onMouseLeave={() => setOpen(false)}>
          <div className="px-2.5 py-1 text-[11px] text-faint">Regenerate with</div>
          {modes.map((m) => (
            <button
              key={m.id}
              disabled={!m.available}
              onClick={() => {
                setOpen(false);
                onPick(m.id);
              }}
              className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[12.5px] hover:bg-hover disabled:opacity-40"
            >
              {m.label}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/** Links open in the user's browser, never inside the app window. */
function ExternalLink({ href, children }: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        if (href && /^(https?:|mailto:)/.test(href)) openExternal(href);
      }}
      title={href}
    >
      {children}
    </a>
  );
}

function openExternal(url: string) {
  if ("__TAURI_INTERNALS__" in window) openUrl(url).catch(() => {});
  else window.open(url, "_blank");
}

/** What the model did before answering: searches, skills, connectors. */
function Tools({ items, onApprove }: { items: ToolActivity[]; onApprove?: (toolId: string, choice: "run" | "always" | "skip") => void }) {
  return (
    <div className="mb-3 space-y-1.5">
      {items.map((t) => (
        <div key={t.id} className="text-[12.5px] text-muted">
          <div className="flex items-center gap-1.5">
            {t.status === "running" || t.status === "waiting" ? (
              <Loader2 size={13} className={`animate-spin ${t.status === "waiting" ? "text-warn" : "text-accent"}`} />
            ) : t.status === "error" ? (
              <AlertCircle size={13} className="text-err" />
            ) : t.name === "web_search" || t.name === "open_url" ? (
              <Globe size={13} />
            ) : (
              <Wrench size={13} />
            )}
            <span>{t.label}</span>
          </div>
          {t.status === "error" && t.output && <div className="mt-0.5 pl-5 text-[11.5px] text-err">{t.output}</div>}
          {t.status === "waiting" && t.approval && (
            <div className="mt-1.5 ml-5 rounded-lg border border-line bg-raised p-2.5">
              <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-bg px-2 py-1.5 font-mono text-[12px] text-fg">{t.approval.command}</pre>
              <div className="mt-1 text-[11.5px] text-faint">{t.approval.reason}</div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <button onClick={() => onApprove?.(t.id, "run")} className="rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-white hover:opacity-90">
                  Run
                </button>
                <button
                  onClick={() => onApprove?.(t.id, "always")}
                  className="rounded-md border border-line px-2.5 py-1 text-[12px] text-fg hover:bg-hover"
                  title="Run it, and run commands starting the same way in this project without asking"
                >
                  Always allow "{t.approval.command.trim().split(/\s+/).slice(0, 2).join(" ")}"
                </button>
                <button onClick={() => onApprove?.(t.id, "skip")} className="rounded-md border border-line px-2.5 py-1 text-[12px] text-muted hover:bg-hover">
                  Skip
                </button>
              </div>
            </div>
          )}
          {t.links?.length ? (
            <div className="mt-1 flex flex-wrap gap-1 pl-5">
              {t.links.slice(0, 6).map((l, i) => (
                <button
                  key={i}
                  onClick={() => openExternal(l.url)}
                  title={`${l.title}
${l.url}`}
                  className="max-w-48 truncate rounded-md border border-line px-1.5 py-0.5 text-[11px] text-faint hover:bg-hover hover:text-fg"
                >
                  [{i + 1}] {hostOf(l.url)}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
};

function extractText(node: any): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  return extractText(node.props?.children);
}

function Reasoning({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const words = text.trim().split(/\s+/).length;
  return (
    <div className="mb-3">
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 text-[12.5px] text-muted hover:text-fg"
      >
        <Brain size={13} className={live ? "pulse text-accent" : ""} />
        {live ? "Thinking…" : `Thought for ${words} words`}
        <ChevronRight size={13} className={`transition-transform ${open || live ? "rotate-90" : ""}`} />
      </button>
      {(open || live) && (
        <div className="mt-2 max-h-64 overflow-y-auto border-l-2 border-line pl-3 text-[12.5px] leading-relaxed whitespace-pre-wrap text-muted">
          {text}
        </div>
      )}
    </div>
  );
}

function WakingIndicator({ text }: { text?: string }) {
  return (
    <div className="flex items-center gap-2.5 py-1 text-[13px] text-muted">
      <span className="flex gap-1">
        <span className="pulse size-1.5 rounded-full bg-muted" />
        <span className="pulse size-1.5 rounded-full bg-muted [animation-delay:150ms]" />
        <span className="pulse size-1.5 rounded-full bg-muted [animation-delay:300ms]" />
      </span>
      {text && <span>{text}. Your answer will start automatically.</span>}
    </div>
  );
}

function Actions({ children, align = "end" }: { children: React.ReactNode; align?: "start" | "end" }) {
  return (
    <div
      className={`mt-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 ${
        align === "end" ? "justify-end" : ""
      }`}
    >
      {children}
    </div>
  );
}

function Action(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...props} className="rounded-md p-1.5 text-faint hover:bg-hover hover:text-fg" />;
}

function CopyButton({ text, label }: { text: string; label?: boolean }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(text);
    setDone(true);
    setTimeout(() => setDone(false), 1200);
  };
  if (label) {
    return (
      <button onClick={copy} className="flex items-center gap-1 hover:text-fg">
        {done ? <Check size={12} /> : <Copy size={12} />}
        {done ? "Copied" : "Copy"}
      </button>
    );
  }
  return (
    <Action title="Copy" onClick={copy}>
      {done ? <Check size={13} /> : <Copy size={13} />}
    </Action>
  );
}
