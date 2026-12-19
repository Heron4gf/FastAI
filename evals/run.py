"""Small-model eval harness: accuracy, time and tokens per task, per tool setup.

Runs the tasks in tasks.py against any OpenAI-compatible endpoint (normally our own llama-server)
under one or more *conditions*:

  plain       no tools; the files are pasted into the message (cut at --inline-chars)
  tools       file tools like an agent in a folder: list_files, read_file, grep (+ edit/run_tests for code)
  code        a single run_python tool that runs in the task folder (files are reached from Python)
  tools+code  both

Usage
  python evals/run.py selftest
  python evals/run.py run --gguf <model.gguf> --label gemma4-e2b [--conditions plain,tools] [--tasks field.*]
  python evals/run.py run --url http://127.0.0.1:8080/v1 --model fast --label app-fast
  python evals/run.py report [results/*.jsonl]

`run --gguf` starts a private llama-server on --port and stops exactly that process at the end.
Results: one JSON line per (task, condition, repeat) in evals/results/<label>-<time>.jsonl,
plus full transcripts next to it, so failures can be read turn by turn.
"""
from __future__ import annotations

import argparse
import datetime as dt
import fnmatch
import glob
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from tasks import Task, all_tasks  # noqa: E402
import pipelines  # noqa: E402
from pipelines import PIPELINES, Meter, run_pipeline  # noqa: E402

HERE = Path(__file__).parent
RESULTS = HERE / "results"
DATA = Path(os.environ.get("LOCALAPPDATA", "")) / "FastAI"
CONDITIONS = ["plain", "tools", "code", "tools+code"] + PIPELINES
FORCE_FIRST_TOOL = True
AGENT_HINTS = False  # set by --agent-hints

# ---------------------------------------------------------------- tools


def fn(name, desc, props, req=()):
    return {"type": "function", "function": {"name": name, "description": desc,
            "parameters": {"type": "object", "properties": props, "required": list(req)}}}


FILE_TOOLS = [
    fn("list_files", "List the files in the working folder with their size.", {}),
    fn("grep", "Search the files for a regular expression (case-insensitive). Returns matching lines as file:line: text. "
               "Use it before reading big files.",
       {"pattern": {"type": "string", "description": "Regex or plain keywords"},
        "path": {"type": "string", "description": "Optional: only this file"}}, ["pattern"]),
    fn("read_file", "Read part of a file, with line numbers.",
       {"path": {"type": "string"}, "start_line": {"type": "integer", "description": "First line, default 1"},
        "num_lines": {"type": "integer", "description": "How many lines, default 200"}}, ["path"]),
]
EDIT_TOOLS = [
    fn("write_file", "Create or overwrite a file with the given content.",
       {"path": {"type": "string"}, "content": {"type": "string"}}, ["path", "content"]),
    fn("edit_file", "Replace one exact occurrence of old_text with new_text in a file.",
       {"path": {"type": "string"}, "old_text": {"type": "string"}, "new_text": {"type": "string"}},
       ["path", "old_text", "new_text"]),
    fn("run_tests", "Run the Python unit tests in the folder and return the output.", {}),
]
CODE_TOOL = fn("run_python", "Run a Python 3 script in the working folder (the user's files are there) and return what it "
                             "prints. Use it to search, filter, count, sum, compare and edit files. Print only what you need.",
               {"code": {"type": "string"}}, ["code"])

GUIDE = {
    "plain": "The user's files are included in the message between <<< and >>>.",
    "tools": ("The user's files are in your working folder. You cannot see them until you use tools:\n"
              "1. list_files to see what is there.\n2. grep for keywords (try synonyms) to find the right place.\n"
              "3. read_file around the hits; never read a big file from start to end.\n"
              "4. Answer only from what you read."),
    "code": ("The user's files are in your working folder. You cannot see them until you run code: use run_python "
             "(open(), glob, re, csv, json, difflib...) to look at them. Only the Python standard library is installed (no pandas). "
             "First print the first lines of a file to learn its exact format and column names, then process it. "
             "Print only the lines you need, never whole big files. "
             "Do every count, sum, comparison and date check with code, not in your head."),
}
for _p in PIPELINES:
    GUIDE[_p] = ("The relevant parts of the user's files are included in the message, between <<< and >>> or as passages "
                 "labelled file:lines.")
GUIDE["tools+code"] = GUIDE["tools"] + ("\nFor counting, sums, comparisons or many rows, use run_python instead of reading "
                                        "rows yourself. Only the Python standard library is installed (no pandas); print a "
                                        "file's first lines before processing it.")
CODE_TASK_GUIDE = {
    "tools": "For code tasks: read the code and tests, fix with edit_file or write_file, then run_tests until they pass. "
             "When they pass, stop and reply with a one-line summary.",
    "code": "For code tasks: read the files with run_python, write the fix into the source file (never the tests) with "
            "run_python, and run the tests (subprocess: python -m unittest) until they pass. When they pass, stop and reply "
            "with a one-line summary.",
}


class Workspace:
    def __init__(self, task: Task):
        self.root = Path(tempfile.mkdtemp(prefix="fastai-eval-"))
        for name, text in task.files.items():
            p = self.root / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")

    def path(self, rel: str) -> Path:
        p = (self.root / rel.strip().lstrip("/\\")).resolve()
        if self.root.resolve() not in p.parents and p != self.root.resolve():
            raise ValueError("path outside the working folder")
        return p

    def files(self) -> list[Path]:
        return sorted(p for p in self.root.rglob("*") if p.is_file() and "__pycache__" not in p.parts and not p.name.startswith("_run"))

    def rel(self, p: Path) -> str:
        return p.relative_to(self.root).as_posix()

    def listing(self) -> str:
        return "\n".join(f"{self.rel(p)}  ({p.stat().st_size:,} bytes, {p.read_text(encoding='utf-8', errors='replace').count(chr(10))} lines)"
                         for p in self.files())

    def run(self, name: str, args: dict) -> str:
        if name == "list_files":
            return self.listing()
        if name == "grep":
            pat = str(args.get("pattern", ""))
            try:
                rx = re.compile(pat, re.I)
            except re.error:
                rx = re.compile(re.escape(pat), re.I)
            targets = [self.path(args["path"])] if args.get("path") else self.files()
            hits = []
            for p in targets:
                for i, line in enumerate(p.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
                    if rx.search(line):
                        hits.append(f"{self.rel(p)}:{i}: {line[:300]}")
            if not hits:
                if not AGENT_HINTS:
                    return f"No matches for {pat!r}."
                # Small models take "no matches" as "not in the files". Short files: just show them.
                if sum(p.stat().st_size for p in targets) <= 15000:
                    return (f"No exact matches for {pat!r}, but the files are short, so here they are in full:\n\n"
                            + "\n\n".join(f"{self.rel(p)}:\n" + "\n".join(f"{i}: {l}" for i, l in enumerate(
                                p.read_text(encoding="utf-8", errors="replace").splitlines(), 1)) for p in targets))
                return (f"No matches for {pat!r}. That does not mean the answer is missing. Try again: other keywords, "
                        f"synonyms, the document's own language (read its first 30 lines to see it), or a shorter pattern.")
            more = f"\n[{len(hits) - 40} more matches not shown: use a narrower pattern]" if len(hits) > 40 else ""
            return "\n".join(hits[:40]) + more
        if name == "read_file":
            lines = self.path(args["path"]).read_text(encoding="utf-8", errors="replace").splitlines()
            start = max(1, int(args.get("start_line") or 1))
            n = min(400, max(1, int(args.get("num_lines") or 200)))
            chunk = lines[start - 1:start - 1 + n]
            out = "\n".join(f"{start + i}: {l}" for i, l in enumerate(chunk))
            if len(out) > 12000:
                out = out[:12000] + "\n[…cut at 12,000 characters: read fewer lines]"
            end = start - 1 + len(chunk)
            return out + (f"\n[lines {start}-{end} of {len(lines)}]" if end < len(lines) or start > 1 else "")
        if name == "write_file":
            p = self.path(args["path"])
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(str(args.get("content", "")), encoding="utf-8")
            return f"Wrote {self.rel(p)}."
        if name == "edit_file":
            p = self.path(args["path"])
            text, old = p.read_text(encoding="utf-8"), str(args.get("old_text", ""))
            if not old or text.count(old) != 1:
                return f"old_text found {text.count(old) if old else 0} times in {self.rel(p)}; it must match exactly once."
            p.write_text(text.replace(old, str(args.get("new_text", ""))), encoding="utf-8")
            return f"Edited {self.rel(p)}."
        if name == "run_tests":
            return self._proc([sys.executable, "-m", "unittest", "-v"], 60)
        if name == "run_python":
            script = self.root / "_run.py"
            script.write_text(str(args.get("code", "")), encoding="utf-8")
            try:
                return self._proc([sys.executable, str(script)], 30)
            finally:
                script.unlink(missing_ok=True)
        return f"Unknown tool {name}."

    def _proc(self, cmd: list[str], timeout: int) -> str:
        try:
            # UTF-8 mode: on Windows the child would otherwise read and print files as cp1252.
            r = subprocess.run(cmd, cwd=self.root, capture_output=True, text=True, encoding="utf-8",
                               errors="replace", timeout=timeout, env={**os.environ, "PYTHONUTF8": "1"})
        except subprocess.TimeoutExpired:
            return f"Timed out after {timeout} s."
        out = (r.stdout + ("\n" + r.stderr if r.stderr else "")).strip() or "(no output)"
        if len(out) > 6000:
            out = (out[:3000] + f"\n[…{len(out) - 5500:,} characters cut: print only the lines you need, e.g. with re.search]\n"
                   + out[-2500:])
        return out + ("" if r.returncode == 0 else f"\n(exit code {r.returncode})")

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


def tools_for(task: Task, cond: str) -> list:
    out = []
    if "tools" in cond:
        out += FILE_TOOLS + (EDIT_TOOLS if task.kind == "workspace" else [])
    if "code" in cond:
        out.append(CODE_TOOL)
    return out


def system_prompt(base: str, task: Task, cond: str) -> str:
    guide = GUIDE[cond]
    if task.kind == "workspace" and cond in ("tools", "code", "tools+code"):
        guide += "\n" + CODE_TASK_GUIDE["code" if cond == "code" else "tools"]
    return base.replace("{{date}}", dt.date.today().strftime("%A %d %B %Y")).replace("{{tools}}", guide)


def msgs_system(base: str, task: Task, cond: str) -> str:
    return system_prompt(base, task, cond)


def user_message(task: Task, cond: str, ws: Workspace, inline_chars: int) -> str:
    if cond != "plain":
        return f"{task.prompt}\n\nFiles in the working folder:\n{ws.listing()}"
    parts, budget = [], inline_chars
    for name, text in task.files.items():
        shown = text[:max(0, budget)]
        budget -= len(shown)
        cut = f"\n[…file cut here: {len(text) - len(shown):,} more characters not shown]" if len(shown) < len(text) else ""
        parts.append(f"{name}:\n<<<\n{shown}{cut}\n>>>")
    msg = task.prompt + "\n\n" + "\n\n".join(parts)
    if task.kind == "workspace":
        msg += f"\n\nReply with the complete new content of {task.plain_target} in one ```python code block."
    return msg


# ---------------------------------------------------------------- model client


class Client:
    def __init__(self, url: str, model: str, key: str | None, llama: bool, think: bool, temp: float, max_tokens: int):
        self.url, self.model, self.key, self.llama = url.rstrip("/"), model, key, llama
        self.think, self.temp, self.max_tokens = think, temp, max_tokens

    def chat(self, messages: list, tools: list, force_tool: bool = False, extra: dict | None = None) -> dict:
        body = {"model": self.model, "messages": messages, "temperature": self.temp, "max_tokens": self.max_tokens}
        if tools:
            body["tools"] = tools
            if force_tool:
                body["tool_choice"] = "required"
        body.update(extra or {})
        if self.llama:
            body.setdefault("chat_template_kwargs", {"enable_thinking": self.think})
            body.setdefault("seed", 7)
        headers = {"Content-Type": "application/json"}
        if self.key:
            headers["Authorization"] = f"Bearer {self.key}"
        req = urllib.request.Request(f"{self.url}/chat/completions", json.dumps(body).encode(), headers)
        try:
            return json.load(urllib.request.urlopen(req, timeout=900))
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:300]}") from None


def run_one(client: Client, task: Task, cond: str, base_prompt: str, max_rounds: int, inline_chars: int) -> tuple[dict, list]:
    ws = Workspace(task)
    tools = tools_for(task, cond) if cond not in PIPELINES else []
    msgs = [{"role": "system", "content": system_prompt(base_prompt, task, cond)},
            {"role": "user", "content": user_message(task, cond, ws, inline_chars)}]
    m = {"rounds": 0, "tool_calls": [], "tool_errors": 0, "prompt_tokens": 0, "completion_tokens": 0,
         "processed_prompt_tokens": 0, "prompt_ms": 0.0, "gen_ms": 0.0, "reasoning_chars": 0,
         "finish": None, "error": None}
    answer = ""
    t0 = time.perf_counter()
    try:
        if cond in PIPELINES:
            msgs = []
            answer = run_pipeline(cond, Meter(client, m, msgs), task, ws, msgs_system(base_prompt, task, cond), inline_chars)
        for rnd in range(max_rounds if cond not in PIPELINES else 0):
            # Small models often answer without looking: the first turn must be a tool call.
            r = client.chat(msgs, tools, force_tool=FORCE_FIRST_TOOL and rnd == 0)
            m["rounds"] += 1
            u, t = r.get("usage") or {}, r.get("timings") or {}
            m["prompt_tokens"] += u.get("prompt_tokens", 0)
            m["completion_tokens"] += u.get("completion_tokens", 0)
            m["processed_prompt_tokens"] += t.get("prompt_n", u.get("prompt_tokens", 0))
            m["prompt_ms"] += t.get("prompt_ms", 0.0)
            m["gen_ms"] += t.get("predicted_ms", 0.0)
            ch = r["choices"][0]
            msg, m["finish"] = ch["message"], ch.get("finish_reason")
            m["reasoning_chars"] += len(msg.get("reasoning_content") or "")
            calls = msg.get("tool_calls") or []
            if not calls:
                answer = msg.get("content") or ""
                msgs.append({"role": "assistant", "content": answer})
                break
            msgs.append({"role": "assistant", "content": msg.get("content") or "", "tool_calls": calls})
            for c in calls:
                name = c["function"]["name"]
                m["tool_calls"].append(name)
                try:
                    args = json.loads(c["function"].get("arguments") or "{}")
                    if name not in {x["function"]["name"] for x in tools}:
                        raise ValueError(f"unknown tool {name}")
                    out = ws.run(name, args)
                except Exception as e:  # bad JSON, bad path, missing argument...
                    m["tool_errors"] += 1
                    out = f"Tool error: {e}"
                msgs.append({"role": "tool", "tool_call_id": c.get("id", ""), "content": out})
        else:
            if cond not in PIPELINES:
                m["error"] = "max_rounds"
        if task.kind == "workspace" and cond in ("plain", "schema", "rag"):
            blocks = re.findall(r"```(?:python|py)?\s*\n(.*?)```", answer, re.S)
            if blocks:
                ws.path(task.plain_target).write_text(blocks[-1], encoding="utf-8")
    except Exception as e:
        m["error"] = str(e)[:300]
    m["wall_s"] = round(time.perf_counter() - t0, 2)
    try:
        checks = task.check(answer, ws.root)
    except Exception as e:
        checks = [(f"grader error: {e}", False)]
    ws.close()
    score = sum(ok for _, ok in checks) / max(1, len(checks))
    m.update(score=round(score, 3), passed=score >= task.pass_at - 1e-9, checks=[[n, ok] for n, ok in checks],
             answer=answer[:3000])
    return m, msgs


# ---------------------------------------------------------------- llama-server lifecycle


_JOB = None  # kept open for the life of this process; Windows closes it on any exit, killing the server


def _kill_with_me(proc: subprocess.Popen) -> bool:
    """Windows: put the server in a job object with KILL_ON_JOB_CLOSE, so it dies with this Python
    process even on a crash or a hard kill (killing a parent on Windows leaves its children alive).
    Same approach as the Tauri app (app/src-tauri/src/lib.rs)."""
    global _JOB
    if os.name != "nt":
        return False
    import ctypes
    from ctypes import wintypes as w

    class Basic(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", w.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", w.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", w.DWORD), ("SchedulingClass", w.DWORD)]

    class Extended(ctypes.Structure):
        _fields_ = [("Basic", Basic), ("Io", ctypes.c_uint64 * 6), ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                    ("PeakJobMemoryUsed", ctypes.c_size_t)]

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateJobObjectW.restype = w.HANDLE
    k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, w.LPCWSTR]
    k32.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD]
    k32.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
    job = k32.CreateJobObjectW(None, None)
    if not job:
        return False
    info = Extended()
    info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):  # 9 = ExtendedLimitInformation
        return False
    if not k32.AssignProcessToJobObject(job, int(proc._handle)):
        return False
    _JOB = job  # never closed explicitly: the OS closes it when this process ends
    return True


def start_server(args) -> subprocess.Popen:
    exe = Path(args.llama_dir) / "llama-server.exe"
    if not exe.exists():
        exe = Path(args.llama_dir) / "llama-server"
    cmd = [str(exe), "-m", args.gguf, "--port", str(args.port), "--host", "127.0.0.1", "-c", str(args.ctx),
           "-np", "1", "-t", str(args.threads), "-tb", str(os.cpu_count() or 8), "--jinja"]
    if args.reasoning_budget is not None:
        cmd += ["--reasoning-budget", str(args.reasoning_budget)]
    if args.draft:
        cmd += ["--model-draft", args.draft, "--spec-type", "draft-mtp"]
    cmd += args.server_arg
    RESULTS.mkdir(parents=True, exist_ok=True)
    log = open(RESULTS / f"{args.label}-server.log", "w", encoding="utf-8")
    proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
    if not _kill_with_me(proc) and os.name == "nt":
        proc.kill()
        sys.exit("could not tie llama-server to this process (job object); refusing to run unguarded")
    print(f"llama-server pid {proc.pid} (dies with this process)", flush=True)
    t0 = time.perf_counter()
    while True:
        if proc.poll() is not None:
            sys.exit(f"llama-server exited, see {log.name}")
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{args.port}/health", timeout=1)
            break
        except OSError:
            time.sleep(0.5)
        if time.perf_counter() - t0 > 600:
            proc.terminate()
            sys.exit("llama-server did not become healthy in 10 min")
    args.load_s = round(time.perf_counter() - t0, 1)
    return proc


def cmd_run(args):
    tasks = [t for t in all_tasks(args.seed) if any(fnmatch.fnmatch(t.id, p) for p in args.tasks.split(","))]
    conds = args.conditions.split(",")
    assert all(c in CONDITIONS for c in conds), f"conditions must be among {CONDITIONS}"
    base = Path(args.system).read_text(encoding="utf-8")
    args.load_s = None
    url = f"http://127.0.0.1:{args.port}/v1" if args.gguf else args.url
    proc = start_server(args) if args.gguf else None
    try:
        _run_all(args, tasks, conds, base, url)
    finally:
        if proc:
            proc.terminate()
            try:
                proc.wait(15)
            except subprocess.TimeoutExpired:
                proc.kill()


def _run_all(args, tasks, conds, base, url):
    llama = args.gguf is not None or bool(re.match(r"https?://(127\.0\.0\.1|localhost)", url or ""))
    client = Client(url, args.model, args.api_key or os.environ.get("EVAL_API_KEY"), llama, args.think, args.temp,
                    args.max_tokens)
    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    RESULTS.mkdir(parents=True, exist_ok=True)
    out = RESULTS / f"{args.label}-{stamp}.jsonl"
    tdir = RESULTS / f"{args.label}-{stamp}-transcripts"
    tdir.mkdir()
    meta = {"label": args.label, "gguf": args.gguf, "url": url, "model": args.model, "think": args.think,
            "temp": args.temp, "ctx": args.ctx, "opts": sorted(pipelines.OPTS), "agent_hints": AGENT_HINTS, "load_s": args.load_s, "system": args.system, "seed": args.seed}
    print(f"{len(tasks)} tasks × {len(conds)} conditions × {args.repeats} → {out.name}" +
          (f"  (server load {args.load_s}s)" if args.load_s else ""), flush=True)
    with open(out, "a", encoding="utf-8") as f:
        for rep in range(args.repeats):
            for task in tasks:
                for cond in conds:
                    m, msgs = run_one(client, task, cond, base, args.max_rounds, args.inline_chars)
                    row = {**meta, "task": task.id, "segment": task.segment, "skill": task.skill,
                           "condition": cond, "repeat": rep, **m}
                    f.write(json.dumps(row, ensure_ascii=False) + "\n")
                    f.flush()
                    (tdir / f"{task.id}-{cond.replace('+', '_')}-{rep}.json").write_text(
                        json.dumps(msgs, ensure_ascii=False, indent=1), encoding="utf-8")
                    tools = ",".join(sorted(set(m["tool_calls"]))) or "-"
                    print(f"{'PASS' if m['passed'] else 'FAIL'} {m['score']:.2f}  {task.id:<28} {cond:<10} "
                          f"{m['wall_s']:6.1f}s  in {m['prompt_tokens']:>6} out {m['completion_tokens']:>5}  "
                          f"rounds {m['rounds']:>2}  tools {tools}" + (f"  ERR {m['error']}" if m["error"] else ""),
                          flush=True)
    report([str(out)])


# ---------------------------------------------------------------- report


def report(paths: list[str]):
    rows = []
    for p in paths:
        with open(p, encoding="utf-8") as f:
            rows += [json.loads(l) for l in f if l.strip()]
    if not rows:
        print("no results")
        return
    groups: dict[tuple, list] = {}
    for r in rows:
        groups.setdefault((r["label"], r["condition"]), []).append(r)
    lines = ["| Model | Setup | Pass | Score | Median s | Mean in tok | Mean out tok | Tokens per pass | Passes per hour | Tool errors |",
             "|---|---|---|---|---|---|---|---|---|---|"]
    for (label, cond), rs in sorted(groups.items()):
        n, p = len(rs), sum(r["passed"] for r in rs)
        tok = sum(r["prompt_tokens"] + r["completion_tokens"] for r in rs)
        hours = sum(r["wall_s"] for r in rs) / 3600
        lines.append(f"| {label} | {cond} | {p}/{n} ({100 * p / n:.0f}%) | {statistics.mean(r['score'] for r in rs):.2f} | "
                     f"{statistics.median(r['wall_s'] for r in rs):.1f} | {statistics.mean(r['prompt_tokens'] for r in rs):,.0f} | "
                     f"{statistics.mean(r['completion_tokens'] for r in rs):,.0f} | {(tok / p if p else float('nan')):,.0f} | "
                     f"{(p / hours if hours else 0):.0f} | {sum(r['tool_errors'] for r in rs)} |")
    segs = sorted({r["segment"] for r in rows})
    keys = sorted(groups)
    lines += ["", "Pass rate by segment", "", "| Segment | " + " | ".join(f"{l} / {c}" for l, c in keys) + " |",
              "|---|" + "---|" * len(keys)]
    for s in segs:
        cells = []
        for k in keys:
            rs = [r for r in groups[k] if r["segment"] == s]
            cells.append(f"{sum(r['passed'] for r in rs)}/{len(rs)}" if rs else "–")
        lines.append(f"| {s} | " + " | ".join(cells) + " |")
    tasks = sorted({r["task"] for r in rows})
    lines += ["", "Score by task (mean over repeats)", "", "| Task | " + " | ".join(f"{l} / {c}" for l, c in keys) + " |",
              "|---|" + "---|" * len(keys)]
    for t in tasks:
        cells = []
        for k in keys:
            rs = [r for r in groups[k] if r["task"] == t]
            cells.append(f"{statistics.mean(r['score'] for r in rs):.2f}" if rs else "–")
        lines.append(f"| {t} | " + " | ".join(cells) + " |")
    text = "\n".join(lines)
    print("\n" + text)
    (RESULTS / "report.md").write_text(text + "\n", encoding="utf-8")


# ---------------------------------------------------------------- selftest


def selftest(args):
    """Graders must accept the oracle answer and reject an empty or 'I don't know' one."""
    bad = 0
    for t in all_tasks(args.seed):
        ws = Workspace(t)
        if isinstance(t.oracle, dict):
            for name, text in t.oracle.items():
                ws.path(name).write_text(text, encoding="utf-8")
            good = t.check("", ws.root)
        else:
            good = t.check(t.oracle, ws.root)
        ws.close()
        ws = Workspace(t)
        idk = t.check("I don't know.", ws.root) if t.kind == "answer" else t.check("", ws.root)
        ws.close()
        ok_good = sum(o for _, o in good) / len(good) >= t.pass_at - 1e-9
        ok_bad = sum(o for _, o in idk) / len(idk) < t.pass_at - 1e-9 or "abstain" in t.tags
        size = sum(len(x) for x in t.files.values())
        flag = "ok " if ok_good and ok_bad else "BAD"
        bad += flag == "BAD"
        print(f"{flag} {t.id:<28} {size:>8,} chars  oracle {'pass' if ok_good else 'FAIL ' + str([n for n, o in good if not o])}"
              f"  idk {'rejected' if ok_bad else 'ACCEPTED'}")
    print("all graders ok" if not bad else f"{bad} grader problem(s)")
    sys.exit(1 if bad else 0)


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--label", required=True, help="Name for this model/config in reports")
    r.add_argument("--gguf", help="Start a private llama-server with this model")
    r.add_argument("--url", help="Or use an existing OpenAI-compatible endpoint, e.g. http://127.0.0.1:8080/v1")
    r.add_argument("--model", default="local", help="Model name sent in requests (router alias, or e.g. anthropic/claude-sonnet-5.5)")
    r.add_argument("--api-key", help="Bearer key (or set EVAL_API_KEY)")
    r.add_argument("--conditions", default="plain,tools,code,tools+code")
    r.add_argument("--tasks", default="*", help="Comma-separated globs over task ids, e.g. field.*,legal.redline")
    r.add_argument("--repeats", type=int, default=1)
    r.add_argument("--think", action="store_true", help="Enable the model's thinking mode")
    r.add_argument("--reasoning-budget", type=int, help="llama-server --reasoning-budget (only with --gguf)")
    r.add_argument("--temp", type=float, default=0.0)
    r.add_argument("--max-tokens", type=int, default=2048, help="Per model turn")
    r.add_argument("--max-rounds", type=int, default=14, help="Model turns per task")
    r.add_argument("--inline-chars", type=int, default=40000, help="plain: characters of files pasted before cutting")
    r.add_argument("--system", default=str(HERE / "prompts" / "system.md"))
    r.add_argument("--seed", type=int, default=7)
    r.add_argument("--opt", action="append", default=[], help="Pipeline experiment switch: quotes, no-review")
    r.add_argument("--agent-hints", action="store_true", help="Helpful tool feedback: empty grep gives retry advice or shows short files")
    r.add_argument("--port", type=int, default=18190)
    r.add_argument("--ctx", type=int, default=16384)
    r.add_argument("--threads", type=int, default=4)
    r.add_argument("--draft", help="MTP draft model (llama-server --spec-type draft-mtp)")
    r.add_argument("--llama-dir", default=str(DATA / "bin" / "win-arm64-cpu"))
    r.add_argument("--server-arg", action="append", default=[], help="Extra llama-server argument (repeatable)")
    rp = sub.add_parser("report")
    rp.add_argument("paths", nargs="*")
    st = sub.add_parser("selftest")
    st.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()
    if args.cmd == "run":
        global AGENT_HINTS
        AGENT_HINTS = args.agent_hints
        pipelines.OPTS.update(args.opt)
        if not (args.gguf or args.url):
            ap.error("run needs --gguf or --url")
        cmd_run(args)
    elif args.cmd == "report":
        report(args.paths or sorted(glob.glob(str(RESULTS / "*.jsonl"))))
    else:
        selftest(args)


if __name__ == "__main__":
    main()
