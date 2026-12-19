"""Builds the research page (one self-contained HTML file) from evals/results/*.jsonl.

python evals/site.py -o <out.html>

The experiment list below is the curated story; any run listed whose results are missing shows as "running".
"""
from __future__ import annotations

import argparse
import glob
import json
import statistics
from pathlib import Path

HERE = Path(__file__).parent
RESULTS = HERE / "results"

# (round, label prefix, condition, short name, what changed)
EXPERIMENTS = [
    (1, "gemma4-e2b-smoke", "plain", "No tools", "Files pasted into the message. 5 tasks only."),
    (1, "gemma4-e2b-smoke", "tools", "Agent + file tools", "list_files / grep / read_file. 5 tasks only."),
    (1, "gemma4-e2b-smoke", "code", "Agent + code tool", "Only run_python. 5 tasks only."),
    (2, "e2b-v2-forced", "plain", "No tools", "Baseline on all 20 tasks."),
    (2, "e2b-v2-forced", "tools", "Agent + file tools", "First turn must be a tool call (tool_choice: required)."),
    (2, "e2b-v2-forced", "code", "Agent + code tool", "Forced first call; 'standard library only' in the prompt."),
    (2, "e2b-v2-forced", "tools+code", "Agent + both", "Forced first call."),
    (3, "e2b-v3-pipelines", "schema", "Pasted + JSON grammar", "Files pasted; JSON answers constrained by a schema."),
    (3, "e2b-v3-pipelines", "testloop", "Test loop", "Code tasks: harness runs the tests, model only rewrites the file."),
    (3, "e2b-v3-pipelines", "pal", "Write one program", "Model writes one Python program; harness runs it."),
    (3, "e2b-v3-pipelines", "rag", "Keywords + passages", "Model writes keywords; harness picks passages (BM25); one answer call."),
    (3, "e2b-v3-pipelines", "route", "Router", "One constrained label picks find / compute / write / code."),
    (4, "e2b-v4", "pal", "Write one program, scaffolded", "Harness pre-loads tables; pandas blocked; model writes only the logic."),
    (4, "e2b-v4", "testloop", "Test loop + spec review", "One rule-by-rule review of the spec after the tests pass."),
    (4, "e2b-v4", "route", "Router v2", "Scaffolded program step, spec review, clearer 'compute' label."),
    (4, "e2b-v4-quotes", "route", "Router v2 + quote first", "Answer must quote the rules before answering."),
    (4, "e2b-v4-hints", "tools", "Agent + file tools + hints", "Empty grep returns retry advice, or the whole file if short."),
    (4, "e2b-v4-hints", "tools+code", "Agent + both + hints", "Same hints."),
    (5, "e2b-r5-route3", "route", "Router v3 (3 runs)", "Code step sees a profile of every column, not just the first rows."),
    (5, "e2b-r5-route-v6", "route", "Router v4 (2 runs)", "Thinking only for the final answer of lookups; code fixes keep the best version, undo regressions, then try 4 samples."),
]
# Model comparison: per setup, the run label (the router row uses the round-5 harness for every model).
MODELS = [
    ("Gemma 4 E2B", {"plain": "e2b-v5", "tools": "e2b-v5", "route": "e2b-r5-route-v6"}),
    ("Gemma 4 E4B", {"plain": "e4b-v6", "tools": "e4b-v6", "route": "e4b-v6"}),
    ("Qwen3.5 0.8B", {"plain": "qwen08-v6", "tools": "qwen08-v6", "route": "qwen08-v6-nothink"}),
]
MODEL_SETUPS = [("plain", "No tools"), ("tools", "Agent + file tools"), ("route", "Router")]


def load() -> list[dict]:
    rows = []
    for p in sorted(glob.glob(str(RESULTS / "*.jsonl"))):
        rows += [json.loads(l) for l in open(p, encoding="utf-8") if l.strip()]
    return rows


def stats(rs: list[dict]) -> dict | None:
    if not rs:
        return None
    p = sum(r["passed"] for r in rs)
    tok = sum(r["prompt_tokens"] + r["completion_tokens"] for r in rs)
    return {"n": len(rs), "pass": p, "rate": round(100 * p / len(rs), 1), "score": round(statistics.mean(r["score"] for r in rs), 3),
            "sec": round(statistics.median(r["wall_s"] for r in rs), 1), "tpp": round(tok / p) if p else None,
            "tasks": len({r["task"] for r in rs}), "repeats": max(r.get("repeat", 0) for r in rs) + 1}


def build() -> dict:
    rows = load()
    exps = []
    for rnd, label, cond, name, what in EXPERIMENTS:
        rs = [r for r in rows if r["label"] == label and r["condition"] == cond]
        exps.append({"round": rnd, "name": name, "what": what, "stats": stats(rs),
                     "tasks": {t: round(statistics.mean(r["score"] for r in rs if r["task"] == t), 2)
                               for t in sorted({r["task"] for r in rs})}})
    models = []
    for mname, labels in MODELS:
        cells = []
        for cond, cname in MODEL_SETUPS:
            rs = [r for r in rows if r["label"] == labels[cond] and r["condition"] == cond]
            cells.append({"setup": cname, "stats": stats(rs)})
        models.append({"model": mname, "cells": cells})
    segs = {}
    for r in rows:
        segs.setdefault(r["task"], (r["segment"], r["skill"]))
    return {"experiments": exps, "models": models, "tasks": {t: {"segment": s, "skill": k} for t, (s, k) in sorted(segs.items())},
            "runs": len(rows)}


TEMPLATE = (HERE / "site_template.html")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-o", default=str(RESULTS / "research.html"))
    a = ap.parse_args()
    data = build()
    html = TEMPLATE.read_text(encoding="utf-8").replace("/*DATA*/null", json.dumps(data, ensure_ascii=False))
    Path(a.o).write_text(html, encoding="utf-8")
    print(a.o, data["runs"], "runs")


if __name__ == "__main__":
    main()
