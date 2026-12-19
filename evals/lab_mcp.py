"""Tiny Model Lab: an MCP server (stdio, standard library only) for quick experiments with small local models.

Lets an assistant (Claude Code, the FastAI app, anything that speaks MCP) load a GGUF in a private llama-server,
ask it things, run one eval task, or measure speed, without writing a script each time.

Safety (the PC overheated once):
- one model at a time; loading another stops the first;
- the server is in a Windows job object: it dies with this process, even on a crash;
- it is stopped after IDLE_S seconds without a call (default 120), and lab_unload stops it at once;
- 4 CPU threads by default.

Run as an MCP server:  python evals/lab_mcp.py
Quick use from a shell: python evals/lab_mcp.py call lab_ask '{"model": "e2b", "prompt": "Hi"}' ['<tool> <json>' ...]
"""
from __future__ import annotations

import glob
import json
import os
import sys
import threading
import time
import types
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import pipelines  # noqa: E402
import run  # noqa: E402
from tasks import all_tasks  # noqa: E402

DATA = Path(os.environ.get("LOCALAPPDATA", "")) / "FastAI"
MODEL_DIRS = [DATA / "models", Path.home() / ".lmstudio" / "models"]
IDLE_S = int(os.environ.get("LAB_IDLE_S", "120"))
PORT = int(os.environ.get("LAB_PORT", "18191"))
# Short names for the models the evals use. Anything else: a file name (or part of one) found in MODEL_DIRS, or a path.
ALIASES = {
    "e2b": "gemma-4-E2B_q4_0-it.gguf",
    "e4b": "gemma-4-E4B_q4_0-it.gguf",
    "e2b-draft": "gemma-4-E2B-it-assistant.Q8_0.gguf",
    "e4b-draft": "gemma-4-E4B-it-assistant.Q8_0.gguf",
    "qwen08": "Qwen3.5-0.8B-Q8_0.gguf",
}
# Too big for this PC's thermal budget: refused unless LAB_ALLOW_BIG=1.
MAX_GB = float(os.environ.get("LAB_MAX_GB", "6"))


def all_ggufs() -> list[Path]:
    out = []
    for d in MODEL_DIRS:
        out += [Path(p) for p in glob.glob(str(d / "**" / "*.gguf"), recursive=True)]
    return sorted(set(out))


def find_model(name: str) -> Path:
    name = ALIASES.get(name, name)
    if Path(name).is_file():
        return Path(name)
    hits = [p for p in all_ggufs() if p.name == name] or [p for p in all_ggufs() if name.lower() in p.name.lower()]
    if not hits:
        raise ValueError(f"No model matches {name!r}. Call lab_models to see what is on disk.")
    return hits[0]


class Lab:
    def __init__(self):
        self.proc = None
        self.key = None  # (path, backend, draft, ctx, threads)
        self.last = time.time()
        self.lock = threading.RLock()
        threading.Thread(target=self._reaper, daemon=True).start()

    def _reaper(self):
        while True:
            time.sleep(5)
            with self.lock:
                if self.proc and time.time() - self.last > IDLE_S:
                    self.unload()

    def unload(self) -> str:
        with self.lock:
            if not self.proc:
                return "No model loaded."
            pid = self.proc.pid
            self.proc.terminate()
            try:
                self.proc.wait(15)
            except Exception:
                self.proc.kill()
            self.proc, self.key = None, None
            return f"Stopped llama-server (pid {pid})."

    def load(self, model: str, backend: str = "cpu", draft: str | None = None, ctx: int = 8192, threads: int = 4) -> dict:
        path = find_model(model)
        gb = path.stat().st_size / 1e9
        if gb > MAX_GB and os.environ.get("LAB_ALLOW_BIG") != "1":
            raise ValueError(f"{path.name} is {gb:.1f} GB: too big for quick tests on this PC (limit {MAX_GB} GB).")
        dpath = find_model(draft) if draft else None
        key = (str(path), backend, str(dpath), ctx, threads)
        with self.lock:
            self.last = time.time()
            if self.proc and self.key == key and self.proc.poll() is None:
                return {"model": path.name, "reused": True}
            self.unload()
            args = types.SimpleNamespace(
                gguf=str(path), port=PORT, ctx=ctx, threads=threads, reasoning_budget=None, draft=str(dpath) if dpath else None,
                server_arg=["-ngl", "99"] if backend == "vulkan" else [], label="lab",
                llama_dir=str(DATA / "bin" / ("win-arm64-vulkan" if backend == "vulkan" else "win-arm64-cpu")),
            )
            # start_server prints a line; keep stdout clean for the MCP protocol.
            stdout, sys.stdout = sys.stdout, sys.stderr
            try:
                self.proc = run.start_server(args)
            except SystemExit as e:  # start_server exits on failure; an MCP server must not
                log = (run.RESULTS / "lab-server.log").read_text(encoding="utf-8", errors="replace")[-800:]
                raise ValueError(f"llama-server did not start: {e}\n{log}") from None
            finally:
                sys.stdout = stdout
            self.key = key
            return {"model": path.name, "backend": backend, "draft": dpath.name if dpath else None, "load_s": args.load_s, "pid": self.proc.pid}

    def chat(self, body: dict) -> dict:
        with self.lock:
            self.last = time.time()
        req = urllib.request.Request(f"http://127.0.0.1:{PORT}/v1/chat/completions", json.dumps(body).encode(),
                                     {"Content-Type": "application/json"})
        r = json.load(urllib.request.urlopen(req, timeout=900))
        with self.lock:
            self.last = time.time()
        return r


LAB = Lab()


def _timing(r: dict) -> dict:
    t, u = r.get("timings") or {}, r.get("usage") or {}
    return {"prompt_tokens": u.get("prompt_tokens"), "output_tokens": u.get("completion_tokens"),
            "prefill_tok_s": round(t.get("prompt_per_second", 0), 1), "decode_tok_s": round(t.get("predicted_per_second", 0), 1),
            "draft_accepted": t.get("draft_n_accepted"), "draft_total": t.get("draft_n")}


# ---------------------------------------------------------------- tools

def lab_models(**_) -> dict:
    return {"aliases": ALIASES, "models": [{"file": p.name, "gb": round(p.stat().st_size / 1e9, 2), "dir": str(p.parent)} for p in all_ggufs()]}


def lab_ask(model: str, prompt: str, system: str = "", json_schema: dict | None = None, think: bool = False,
            max_tokens: int = 512, temperature: float = 0.0, n: int = 1, backend: str = "cpu", draft: str | None = None) -> dict:
    """One prompt, optionally n samples (for voting / best-of-n experiments)."""
    info = LAB.load(model, backend, draft)
    msgs = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": prompt}]
    outs = []
    for i in range(max(1, min(n, 8))):
        body = {"messages": msgs, "max_tokens": max_tokens, "temperature": temperature, "seed": 7 + i,
                "chat_template_kwargs": {"enable_thinking": think}}
        if json_schema:
            body["response_format"] = {"type": "json_schema", "json_schema": {"name": "answer", "schema": json_schema}}
        t0 = time.perf_counter()
        r = LAB.chat(body)
        m = r["choices"][0]["message"]
        outs.append({"text": m.get("content") or "", "thinking_chars": len(m.get("reasoning_content") or ""),
                     "seconds": round(time.perf_counter() - t0, 2), "finish": r["choices"][0].get("finish_reason"), **_timing(r)})
    return {"server": info, "answers": outs}


def lab_task(model: str, task: str, setup: str = "route", opts: list[str] | None = None, think: bool = False,
             backend: str = "cpu", draft: str | None = None) -> dict:
    """Runs one eval task (see evals/tasks.py) in one setup and returns the graded result."""
    tasks = {t.id: t for t in all_tasks(7)}
    if task not in tasks:
        raise ValueError(f"Unknown task. Known: {', '.join(tasks)}")
    if setup not in run.CONDITIONS:
        raise ValueError(f"Unknown setup. Known: {', '.join(run.CONDITIONS)}")
    info = LAB.load(model, backend, draft)
    pipelines.OPTS.clear()
    pipelines.OPTS.update(opts or [])
    run.AGENT_HINTS = True
    client = run.Client(f"http://127.0.0.1:{PORT}/v1", "local", None, True, think, 0.0, 2048)
    base = (HERE / "prompts" / "system.md").read_text(encoding="utf-8")
    with LAB.lock:
        LAB.last = time.time()
    m, msgs = run.run_one(client, tasks[task], setup, base, 14, 40000)
    with LAB.lock:
        LAB.last = time.time()
    return {"server": info, "passed": m["passed"], "score": m["score"], "checks": m["checks"], "answer": (m["answer"] or "")[:1500],
            "seconds": m["wall_s"], "tokens_in": m["prompt_tokens"], "tokens_out": m["completion_tokens"], "steps": m["tool_calls"],
            "error": m["error"]}


def lab_bench(model: str, backend: str = "cpu", draft: str | None = None, gen_tokens: int = 128) -> dict:
    """Speed: prefill (~700-token prompt) and decode tokens/s on a fixed prompt, after one warm-up."""
    info = LAB.load(model, backend, draft)
    filler = " ".join(f"Line {i}: the pump P-{i:03d} was serviced and the filter was replaced." for i in range(60))
    body = {"messages": [{"role": "user", "content": filler + "\n\nWrite a long, detailed maintenance report about these pumps."}],
            "max_tokens": gen_tokens, "temperature": 0, "seed": 1, "chat_template_kwargs": {"enable_thinking": False},
            "cache_prompt": False}
    LAB.chat({**body, "max_tokens": 8})  # warm-up
    t0 = time.perf_counter()
    r = LAB.chat(body)
    return {"server": info, "seconds": round(time.perf_counter() - t0, 2), **_timing(r)}


def lab_status(**_) -> dict:
    with LAB.lock:
        alive = bool(LAB.proc and LAB.proc.poll() is None)
        return {"loaded": alive, "key": LAB.key if alive else None, "pid": LAB.proc.pid if alive else None,
                "idle_s": round(time.time() - LAB.last), "auto_unload_after_s": IDLE_S}


def lab_unload(**_) -> dict:
    return {"result": LAB.unload()}


S = lambda **p: {"type": "object", "properties": p}  # noqa: E731
STR, BOOL, INT, NUM = {"type": "string"}, {"type": "boolean"}, {"type": "integer"}, {"type": "number"}
BACKEND = {"type": "string", "enum": ["cpu", "vulkan"], "description": "cpu (default) or vulkan (Adreno GPU)"}
DRAFT = {"type": "string", "description": "Draft model for speculative decoding (MTP), e.g. e2b-draft"}
MODEL = {"type": "string", "description": "Alias (e2b, e4b, qwen08) or a GGUF file name on disk"}
TOOLS = {
    "lab_models": (lab_models, "List GGUF models on disk and the short aliases.", S()),
    "lab_ask": (lab_ask, "Ask a small local model one prompt (optionally n samples, a JSON schema, thinking). Returns the answers with tokens/s.",
                {**S(model=MODEL, prompt=STR, system=STR, json_schema={"type": "object"}, think=BOOL, max_tokens=INT, temperature=NUM,
                     n={"type": "integer", "description": "samples, 1-8"}, backend=BACKEND, draft=DRAFT), "required": ["model", "prompt"]}),
    "lab_task": (lab_task, "Run one graded eval task (evals/tasks.py) in one setup (plain, tools, route, rag, pal, testloop, schema) and return pass/score/checks.",
                 {**S(model=MODEL, task=STR, setup=STR, opts={"type": "array", "items": STR}, think=BOOL, backend=BACKEND, draft=DRAFT),
                  "required": ["model", "task"]}),
    "lab_bench": (lab_bench, "Measure prefill and decode tokens/s of a model (optionally on the GPU or with a draft model).",
                  {**S(model=MODEL, backend=BACKEND, draft=DRAFT, gen_tokens=INT), "required": ["model"]}),
    "lab_status": (lab_status, "Is a model loaded, which one, and how long until it is unloaded.", S()),
    "lab_unload": (lab_unload, "Stop the model server now.", S()),
}


def call(name: str, args: dict) -> dict:
    fn = TOOLS[name][0]
    return fn(**args)


# ---------------------------------------------------------------- MCP (JSON-RPC over stdio, one message per line)

def serve():
    def send(obj):
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    for line in sys.stdin:
        if not line.strip():
            continue
        msg = json.loads(line)
        mid, method = msg.get("id"), msg.get("method")
        if mid is None:
            continue  # notifications
        try:
            if method == "initialize":
                res = {"protocolVersion": msg.get("params", {}).get("protocolVersion", "2025-06-18"), "capabilities": {"tools": {}},
                       "serverInfo": {"name": "tiny-model-lab", "version": "0.1"}}
            elif method == "tools/list":
                res = {"tools": [{"name": n, "description": d, "inputSchema": s} for n, (_, d, s) in TOOLS.items()]}
            elif method == "tools/call":
                p = msg["params"]
                try:
                    out = call(p["name"], p.get("arguments") or {})
                    res = {"content": [{"type": "text", "text": json.dumps(out, ensure_ascii=False, indent=1)}]}
                except Exception as e:
                    res = {"content": [{"type": "text", "text": f"Error: {e}"}], "isError": True}
            elif method == "ping":
                res = {}
            else:
                send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"Unknown method {method}"}})
                continue
            send({"jsonrpc": "2.0", "id": mid, "result": res})
        except Exception as e:
            send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32603, "message": str(e)}})
    LAB.unload()


if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[1] == "call":
        # call <tool> <json> [<tool> <json> ...]: several calls share one loaded model, then it is stopped.
        rest = sys.argv[2:]
        try:
            for name, arg in zip(rest[::2], rest[1::2]):
                print(f"== {name} {arg}", flush=True)
                try:
                    print(json.dumps(call(name, json.loads(arg)), ensure_ascii=False, indent=1), flush=True)
                except Exception as e:
                    print(f"Error: {e}", flush=True)
        finally:
            print(LAB.unload(), flush=True)
    else:
        serve()
