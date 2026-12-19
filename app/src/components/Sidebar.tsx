import { useMemo, useState } from "react";
import { FolderOpen, FolderPlus, MoreHorizontal, PanelLeftClose, Pin, PinOff, Search, Settings, SquarePen, Trash2, X } from "lucide-react";
import { groupByDate, type Thread } from "../lib/threads";
import { searchThreads } from "../lib/search";
import type { Project } from "../lib/api";

interface Props {
  threads: Thread[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onTogglePin: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onCollapse: () => void;
  onOpenSettings: () => void;
  statusDot: React.ReactNode;
  extra?: React.ReactNode;
  projects: Project[];
  /** New chat in this project. */
  onProject: (p: Project) => void;
  onAddProject: () => void;
  onRemoveProject: (id: string) => void;
}

export function Sidebar(p: Props) {
  const [query, setQuery] = useState("");
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);

  const hits = useMemo(() => (query.trim() ? searchThreads(p.threads, query) : null), [p.threads, query]);
  const groups = useMemo(
    () => (hits ? [{ label: `${hits.length} result${hits.length === 1 ? "" : "s"}`, items: hits.map((h) => h.thread) }] : groupByDate(p.threads)),
    [p.threads, hits],
  );
  const snippetOf = (id: string) => hits?.find((h) => h.thread.id === id)?.snippet;

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-line bg-panel">
      <div className="flex items-center gap-1 px-3 pt-3 pb-2">
        <span className="flex flex-1 items-center gap-1.5 pl-1 text-[13px] font-semibold tracking-tight">
          <img src="/icon.svg" alt="" className="size-4 rounded" />
          FastAI
        </span>
        <IconButton title="New chat (Ctrl+N)" onClick={p.onNew}>
          <SquarePen size={16} />
        </IconButton>
        <IconButton title="Hide sidebar (Ctrl+B)" onClick={p.onCollapse}>
          <PanelLeftClose size={16} />
        </IconButton>
      </div>

      <div className="px-3 pb-2">
        <label className="flex items-center gap-2 rounded-lg border border-line bg-bg px-2.5 py-1.5 text-muted focus-within:border-faint">
          <Search size={14} />
          <input
            id="chat-search"
            value={query}
            onKeyDown={(e) => e.key === "Escape" && setQuery("")}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats (Ctrl+K)"
            className="w-full bg-transparent text-[13px] text-fg outline-none placeholder:text-faint"
          />
        </label>
      </div>

      <div className="px-2 pb-1">
        <div className="flex items-center px-2 pt-1 pb-1">
          <span className="flex-1 text-[11px] font-medium uppercase tracking-wider text-faint">Projects</span>
          <button onClick={p.onAddProject} className="rounded p-0.5 text-faint hover:text-fg" title="Add a project folder (or drop a folder on the window)">
            <FolderPlus size={14} />
          </button>
        </div>
        {p.projects.length === 0 && <p className="px-2.5 pb-1 text-[11.5px] text-faint">Drop a folder here to work on its files.</p>}
        {p.projects.map((pr) => (
          <div key={pr.id} className="group flex items-center rounded-lg text-muted hover:bg-raised hover:text-fg">
            <button onClick={() => p.onProject(pr)} className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left text-[13px]" title={`New chat in ${pr.path}`}>
              <FolderOpen size={14} className="shrink-0" />
              <span className="truncate">{pr.name}</span>
            </button>
            <button
              onClick={() => confirm(`Remove "${pr.name}" from projects? The folder and its files stay untouched.`) && p.onRemoveProject(pr.id)}
              className="mr-1 rounded p-1 text-faint opacity-0 hover:text-fg group-hover:opacity-100"
              title="Remove from projects (files are not touched)"
            >
              <X size={13} />
            </button>
          </div>
        ))}
      </div>

      <nav className="flex-1 overflow-y-auto px-2 pb-2">
        {groups.length === 0 && (
          <p className="px-3 py-6 text-center text-xs text-faint">{query ? "No matches" : "No chats yet"}</p>
        )}
        {groups.map((g) => (
          <div key={g.label} className="mt-2">
            <div className="px-2 pb-1 text-[11px] font-medium uppercase tracking-wider text-faint">{g.label}</div>
            {g.items.map((t) => (
              <div
                key={t.id}
                className={`group relative flex items-center rounded-lg ${
                  t.id === p.activeId ? "bg-hover text-fg" : "text-muted hover:bg-raised hover:text-fg"
                }`}
              >
                {renaming === t.id ? (
                  <input
                    autoFocus
                    defaultValue={t.title}
                    onBlur={(e) => {
                      p.onRename(t.id, e.target.value);
                      setRenaming(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      if (e.key === "Escape") setRenaming(null);
                    }}
                    className="m-1 w-full rounded bg-bg px-2 py-1 text-[13px] text-fg outline-none ring-1 ring-accent"
                  />
                ) : (
                  <button
                    onClick={() => p.onSelect(t.id)}
                    onDoubleClick={() => setRenaming(t.id)}
                    className="min-w-0 flex-1 px-2.5 py-1.5 text-left text-[13px]"
                  >
                    <span className="flex items-center gap-1.5 truncate">
                      {t.projectId && <FolderOpen size={12} className="shrink-0 text-faint" />}
                      <span className="truncate">{t.title}</span>
                    </span>
                    {snippetOf(t.id) && (
                      <span className="mt-0.5 line-clamp-2 block text-[11.5px] leading-snug text-faint">{snippetOf(t.id)}</span>
                    )}
                  </button>
                )}
                <button
                  onClick={() => setMenuFor(menuFor === t.id ? null : t.id)}
                  className={`mr-1 rounded p-1 text-faint hover:text-fg ${
                    menuFor === t.id ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                  }`}
                  title="More"
                >
                  <MoreHorizontal size={14} />
                </button>
                {menuFor === t.id && (
                  <div
                    className="absolute top-8 right-1 z-20 w-36 overflow-hidden rounded-lg border border-line bg-raised py-1 shadow-xl"
                    onMouseLeave={() => setMenuFor(null)}
                  >
                    <MenuItem
                      onClick={() => {
                        setRenaming(t.id);
                        setMenuFor(null);
                      }}
                    >
                      <SquarePen size={13} /> Rename
                    </MenuItem>
                    <MenuItem
                      onClick={() => {
                        p.onTogglePin(t.id);
                        setMenuFor(null);
                      }}
                    >
                      {t.pinned ? <PinOff size={13} /> : <Pin size={13} />} {t.pinned ? "Unpin" : "Pin"}
                    </MenuItem>
                    <MenuItem
                      danger
                      onClick={() => {
                        p.onDelete(t.id);
                        setMenuFor(null);
                      }}
                    >
                      <Trash2 size={13} /> Delete
                    </MenuItem>
                  </div>
                )}
              </div>
            ))}
          </div>
        ))}
      </nav>

      {p.extra}
      <button
        onClick={p.onOpenSettings}
        className="m-2 flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-muted hover:bg-raised hover:text-fg"
        title="Settings (Ctrl+,)"
      >
        <Settings size={15} />
        <span className="flex-1 text-left">Settings</span>
        {p.statusDot}
      </button>
    </aside>
  );
}

export function IconButton(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      className={`rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40 ${props.className ?? ""}`}
    />
  );
}

function MenuItem({ danger, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { danger?: boolean }) {
  return (
    <button
      {...props}
      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-hover ${
        danger ? "text-err" : "text-fg"
      }`}
    />
  );
}
