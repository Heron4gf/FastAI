import { useState } from "react";
import { AlertCircle, ChevronDown, Download } from "lucide-react";
import { core } from "../lib/api";
import type { SetupItem, SetupState } from "../lib/api";

/** Compact download list in the sidebar. Only rendered while something is in progress. */
export function DownloadsPanel({ setup }: { setup: SetupState }) {
  const [open, setOpen] = useState(true);
  // Never-started optional models (e.g. Smart) live in the mode menu, not here.
  const active = setup.items.filter((i) => i.state !== "done" && !(i.state === "optional" && i.received === 0));
  if (active.length === 0) return null;
  const errors = active.filter((i) => i.state === "error").length;

  return (
    <div className="mx-2 mb-1 rounded-xl border border-line bg-bg">
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-3 py-2 text-left">
        {errors ? <AlertCircle size={13} className="text-err" /> : <Download size={13} className="text-accent" />}
        <span className="flex-1 text-[12.5px]">
          {errors ? "Download problem" : active.some((i) => i.state === "downloading" || i.state === "verifying" || i.state === "installing") ? "Downloading" : "Downloads paused"}
        </span>
        <ChevronDown size={13} className={`text-muted transition-transform ${open ? "" : "-rotate-90"}`} />
      </button>
      {open && (
        <div className="space-y-2.5 px-3 pb-3">
          {active.map((it) => (
            <Row key={it.id} it={it} />
          ))}
        </div>
      )}
    </div>
  );
}

function Row({ it }: { it: SetupItem }) {
  const pct = progress(it);
  return (
    <div>
      <div className="flex items-baseline gap-2 text-[11.5px]">
        <span className="flex-1 truncate" title={it.label}>
          {it.label}
        </span>
        <span className="shrink-0 text-faint">{detail(it)}</span>
        {it.kind === "model" && (it.state === "downloading" || it.state === "queued") && (
          <button onClick={() => core.cancelDownload(it.id)} className="shrink-0 rounded px-1 text-[11px] text-faint hover:bg-hover hover:text-fg" title="Pause">
            Pause
          </button>
        )}
        {it.kind === "model" && (it.state === "optional" || it.state === "error") && (
          <button onClick={() => core.resumeDownload(it.id)} className="shrink-0 rounded px-1 text-[11px] text-accent hover:bg-hover" title="Resume">
            {it.state === "error" ? "Retry" : "Resume"}
          </button>
        )}
      </div>
      {it.state !== "queued" && (
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-line">
        <div
          className={`h-full rounded-full transition-[width] duration-300 ${it.state === "error" ? "bg-err" : "bg-accent"}`}
          style={{ width: `${Math.max(2, pct * 100)}%` }}
        />
      </div>
      )}
      {it.error && <div className="mt-1 text-[11px] text-err">{it.error}</div>}
    </div>
  );
}

export function progress(it: SetupItem): number {
  if (it.state === "done") return 1;
  if (it.state === "verifying") return it.speed < 0 ? -it.speed : 1;
  return it.total ? Math.min(1, it.received / it.total) : 0;
}

export function detail(it: SetupItem): string {
  switch (it.state) {
    case "queued":
      return `queued · ${gb(it.total)}`;
    case "optional":
      return `paused · ${Math.round(progress(it) * 100)}%`;
    case "verifying":
      return `checking ${Math.round(progress(it) * 100)}%`;
    case "installing":
      return "installing";
    case "error":
      return "failed";
    case "done":
      return "ready";
    default: {
      const left = it.speed > 0 ? (it.total - it.received) / it.speed : 0;
      return `${Math.round(progress(it) * 100)}%${it.speed > 0 ? ` · ${eta(left)}` : ""}`;
    }
  }
}

const gb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

function eta(s: number): string {
  if (s < 60) return `${Math.max(1, Math.round(s))}s left`;
  if (s < 3600) return `${Math.round(s / 60)} min left`;
  return `${(s / 3600).toFixed(1)} h left`;
}
