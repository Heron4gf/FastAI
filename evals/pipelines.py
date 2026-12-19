"""Harness-driven pipelines for models too weak to run an agent loop.

Instead of letting the model decide what to do next (agentic), the harness runs a fixed workflow and asks
the model for one small, well-defined thing per call: search keywords, a program, a rewritten file, a label.

  rag        model writes keywords -> harness ranks passages (BM25) -> one answer call
  pal        model writes one Python program that prints the answer -> harness runs it (one repair try) -> answer call
  testloop   code tasks: harness runs the tests and shows failures, the model only rewrites the file (3 tries)
  schema     files pasted in, and JSON answers constrained by a JSON schema (llama-server grammar)
  route      one constrained call picks find / compute / write / code, then runs rag / pal / schema / testloop
"""
from __future__ import annotations

import json
import math
import re
from collections import Counter

PIPELINES = ["rag", "pal", "testloop", "schema", "route"]


class Meter:
    """Calls the model and adds up rounds, tokens and time into m (same keys as the agent loop)."""

    def __init__(self, client, m: dict, transcript: list):
        self.client, self.m, self.t = client, m, transcript

    def ask(self, system: str, user: str, max_tokens: int | None = None, schema: dict | None = None,
            sample: dict | None = None) -> str:
        msgs = [{"role": "system", "content": system}, {"role": "user", "content": user}]
        extra = dict(sample or {})
        if max_tokens:
            extra["max_tokens"] = max_tokens
        if schema:
            extra["response_format"] = {"type": "json_schema", "json_schema": {"name": "answer", "schema": schema}}
        r = self.client.chat(msgs, [], extra=extra)
        m = self.m
        m["rounds"] += 1
        u, t = r.get("usage") or {}, r.get("timings") or {}
        m["prompt_tokens"] += u.get("prompt_tokens", 0)
        m["completion_tokens"] += u.get("completion_tokens", 0)
        m["processed_prompt_tokens"] += t.get("prompt_n", u.get("prompt_tokens", 0))
        m["prompt_ms"] += t.get("prompt_ms", 0.0)
        m["gen_ms"] += t.get("predicted_ms", 0.0)
        msg = r["choices"][0]["message"]
        m["finish"] = r["choices"][0].get("finish_reason")
        m["reasoning_chars"] += len(msg.get("reasoning_content") or "")
        out = msg.get("content") or ""
        self.t += [{"role": "system", "content": system}, {"role": "user", "content": user}, {"role": "assistant", "content": out}]
        return out


# ---------------------------------------------------------------- retrieval

def tokens(s: str) -> list[str]:
    """Words for ranking. Keeps codes like e-47, p-307, t-017 whole, and stems long words to 6 letters."""
    s = s.lower()
    out = []
    for w in re.findall(r"[a-zà-ÿ0-9]+(?:[-/][a-z0-9]+)*", s):
        if any(c.isdigit() for c in w) or len(w) > 2:
            out.append(w if any(c.isdigit() for c in w) else w[:6])
        if "-" in w:
            out += [p[:6] for p in w.split("-") if len(p) > 2 and not p.isdigit()]
    return out


def chunks(ws, size: int = 900) -> list[tuple[str, str]]:
    """(label, text) passages of about `size` characters, labelled file:first-last line."""
    out = []
    for p in ws.files():
        lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
        start, buf = 1, []
        for i, line in enumerate(lines, 1):
            buf.append(line)
            if sum(len(x) + 1 for x in buf) >= size or i == len(lines):
                out.append((f"{ws.rel(p)}:{start}-{i}", "\n".join(buf)))
                start, buf = i + 1, []
    return out


def bm25(query: str, docs: list[tuple[str, str]]) -> list[float]:
    q = set(tokens(query))
    toks = [tokens(t) for _, t in docs]
    n, avg = len(docs), sum(map(len, toks)) / max(1, len(docs))
    df = Counter(w for ts in toks for w in set(ts))
    scores = []
    for ts in toks:
        tf = Counter(ts)
        s = 0.0
        for w in q:
            if tf[w]:
                idf = math.log(1 + (n - df[w] + 0.5) / (df[w] + 0.5))
                s += idf * tf[w] * 2.2 / (tf[w] + 1.2 * (0.25 + 0.75 * len(ts) / avg))
        scores.append(s)
    return scores


def retrieve(ws, query: str, budget: int) -> str:
    docs = chunks(ws)
    total = sum(len(t) for _, t in docs)
    if total <= budget:
        return "\n\n".join(f"{ws.rel(p)}:\n<<<\n{p.read_text(encoding='utf-8', errors='replace')}\n>>>" for p in ws.files())
    scores = bm25(query, docs)
    keep, used = set(), 0
    for i in sorted(range(len(docs)), key=lambda i: -scores[i]):
        if scores[i] <= 0 or used + len(docs[i][1]) > budget:
            continue
        keep.add(i)
        used += len(docs[i][1])
    return "\n\n".join(f"[{docs[i][0]}]\n{docs[i][1]}" for i in sorted(keep)) or "(no matching passages)"


KEYWORDS_PROMPT = ("Question: {q}\n\nThe answer is somewhere in these files: {files}.\n"
                   "Give 10 search keywords to find it: exact codes, numbers and names from the question first, then words the "
                   "document would use and synonyms, in the document's language and in English. Output only the words, separated by spaces.")


def run_rag(meter: Meter, task, ws, system: str, budget: int = 10000, think: bool = False) -> str:
    names = ", ".join(ws.rel(p) for p in ws.files())
    kw = meter.ask("You write search keywords.", KEYWORDS_PROMPT.format(q=task.prompt, files=names), max_tokens=60)
    ctx = retrieve(ws, task.prompt + " " + kw, budget)
    note = "" if ctx.startswith(tuple(names.split(", "))) else (
        "(Only the passages of the files that best match the question are shown, labelled file:lines. "
        "If the answer is not in them, say it is not in the files.)\n")
    ask = task.prompt
    if "quotes" in OPTS and not task.schema:
        ask += ("\n\nFirst quote, word for word, every sentence from the files that matters for the answer (all rules "
                "that apply, not just the first). Then give the answer, worked out from those quotes.")
    if "decompose" in OPTS and not task.schema:
        out = decompose(meter, task.prompt, f"{note}{ctx}", system)
        if out:
            return out
    # A tiny model applies the first rule that matches and stops; thinking lets it combine rules. Only the
    # final answer of a lookup pays for it (about 4x the output tokens of that one call).
    think = {"chat_template_kwargs": {"enable_thinking": True}} if (think or "think-find" in OPTS) and not task.schema else None
    if think:
        meter.m["tool_calls"].append("think")
    return meter.ask(system, f"{ask}\n\n{note}{ctx}", schema=task.schema, sample=think)


FACTS_SCHEMA = {"type": "object", "properties": {"facts": {"type": "array", "items": {"type": "string"}, "maxItems": 6}},
                "required": ["facts"]}


def decompose(meter: Meter, question: str, ctx: str, system: str) -> str | None:
    """Multi-hop questions: a tiny model applies the first matching rule and stops. The harness splits the
    question into the facts it states, asks one short question per fact (which rule applies to it, if any),
    then asks for the answer with those notes. Questions with fewer than 2 facts go the normal way (None)."""
    try:
        facts = json.loads(meter.ask("You split questions into facts.",
                                     f"Question: {question}\n\nList the separate facts the question states about the "
                                     f"person or the situation (each number with what it describes). Reply as JSON.",
                                     max_tokens=150, schema=FACTS_SCHEMA))["facts"]
    except Exception:
        return None
    facts = [f for f in facts if f.strip()][:6]
    if len(facts) < 2:
        return None
    notes = []
    for f in facts:
        a = meter.ask(system, f"{ctx}\n\nQuestion: {question}\nLook only at this fact: \"{f}\". Which rule in the "
                              f"files applies because of this fact, and what does it change for the answer? Quote the "
                              f"rule's number and its numbers. If no rule applies to this fact, say \"no rule\".",
                      max_tokens=120)
        notes.append(f"- {f}: {a.strip()}")
    meter.m["tool_calls"].append("decompose")
    return meter.ask(system, f"{ctx}\n\nQuestion: {question}\n\nNotes, one per fact in the question:\n" + "\n".join(notes) +
                     "\n\nCombine every rule from the notes that applies (not just the first), work the answer out step by "
                     "step in one or two lines, then give the final answer.")


# ---------------------------------------------------------------- program-aided

OPTS: set[str] = set()  # experiment switches from run.py --opt

# The harness loads the files so the model only writes the logic (a weak model can't be talked out of pandas).
PRELUDE = r"""
import csv, datetime, glob, io, json, math, os, re, statistics
from collections import Counter, defaultdict

def num(s):
    # First number in a value: num("≥ 500 MΩ") == 500.0, num("1'240.50") == 1240.5.
    if isinstance(s, (int, float)):
        return float(s)
    m = re.search(r"-?\d[\d']*(?:[.,]\d+)?", str(s))
    return float(m.group(0).replace("'", "").replace(",", ".")) if m else None

def _val(v):
    v = (v or "").strip()
    m = re.fullmatch(r"(\d{1,2})\.(\d{1,2})\.(\d{4})", v)
    if m:
        return f"{m.group(3)}-{int(m.group(2)):02d}-{int(m.group(1)):02d}"
    if re.fullmatch(r"-?\d[\d']*(\.\d+)?", v):
        return float(v.replace("'", ""))
    return v

tables, texts = {}, {}
for _p in sorted(glob.glob("**/*", recursive=True)):
    if not os.path.isfile(_p) or os.path.basename(_p).startswith("_run") or "__pycache__" in _p:
        continue
    _name = _p.replace(os.sep, "/")
    _t = open(_p, encoding="utf-8", errors="replace").read()
    texts[_name] = _t
    _first = _t.split("\n", 1)[0]
    if _name.endswith(".csv"):
        _d = ";" if _first.count(";") > _first.count(",") else ","
        tables[_name] = [{k.strip(): _val(v) for k, v in r.items()} for r in csv.DictReader(io.StringIO(_t), delimiter=_d)]
    else:
        _rows = [l for l in _t.splitlines() if l.strip().startswith("|") and not re.fullmatch(r"[|\s:-]+", l.strip())]
        if len(_rows) > 1:
            _cells = lambda l: [c.strip() for c in l.strip().strip("|").split("|")]
            _h = _cells(_rows[0])
            tables[_name] = [dict(zip(_h, map(_val, _cells(l)))) for l in _rows[1:]]
"""

PAL_SYSTEM = ("You write Python 3 code that answers a question about the user's files. These variables already exist, "
              "loaded from the files:\n"
              "- tables: dict file name -> list of rows, each row a dict column -> value. Dates are 'YYYY-MM-DD' strings, "
              "plain numbers are floats, other cells are strings.\n"
              "- texts: dict file name -> the full text of the file.\n"
              "- num(x): the first number in a value, e.g. num('≥ 500 MΩ') == 500.0.\n"
              "Do not open files. Do not import pandas (it is not installed): use loops, sum(), sorted(). "
              "Print the answer and the values it is based on, briefly. Reply with only one ```python block.")

PROBE = """
def _profile(rows):
    # Per column: the different value patterns (digits as 9) with an example, so the model sees every case,
    # not just the first rows. Numbers: range. Few distinct strings: all of them.
    for col in rows[0]:
        vals = [r.get(col) for r in rows]
        if all(isinstance(v, float) for v in vals):
            print(f"  {col!r}: number, {min(vals):g} to {max(vals):g}")
            continue
        distinct = sorted(set(map(str, vals)))
        if len(distinct) <= 10:
            print(f"  {col!r}: one of {distinct}")
            continue
        shapes = {}
        for v in vals:
            shapes.setdefault(re.sub(r"\\d+", "9", str(v)), v)
        if len(shapes) <= 10:
            print(f"  {col!r}: {len(distinct)} values, patterns: " + "; ".join(f"{k!r} e.g. {v!r}" for k, v in shapes.items()))
        else:
            print(f"  {col!r}: {len(distinct)} different values, e.g. {distinct[:4]}")

for n, t in texts.items():
    if n in tables:
        print(f"--- tables[{n!r}]: {len(tables[n])} rows. Columns:")
        _profile(tables[n])
        print("First 2 rows:")
        for r in tables[n][:2]:
            print(r)
    else:
        print(f"--- texts[{n!r}]: {t.count(chr(10))} lines. First lines:")
        print(chr(10).join(t.splitlines()[:6]))
"""


def file_preview(ws) -> str:
    """What the prelude loaded: columns and first rows of each table, first lines of each text."""
    return ws.run("run_python", {"code": PRELUDE + PROBE})


def code_block(s: str) -> str:
    blocks = re.findall(r"```(?:python|py)?\s*\n(.*?)```", s, re.S)
    return blocks[-1] if blocks else s.strip().strip("`")


def run_pal(meter: Meter, task, ws, system: str) -> str:
    user = f"Question: {task.prompt}\n\nLoaded data:\n{file_preview(ws)}\n\nWrite the code."
    code = code_block(meter.ask(PAL_SYSTEM, user))
    out = ""
    for attempt in range(3):
        if re.search(r"^\s*(import|from)\s+pandas", code, re.M):
            out = ("Not run: pandas is not installed. Rewrite with the `tables` list of dicts and plain Python "
                   "(for loops, sum(), sorted()), without importing pandas.")
        else:
            out = ws.run("run_python", {"code": PRELUDE + "\n" + code})
            if "(exit code" not in out and out.strip() and out != "(no output)":
                break
        if attempt == 2:
            break
        code = code_block(meter.ask(PAL_SYSTEM, f"{user}\n\nYour previous code:\n```python\n{code}\n```\n"
                                                f"Result:\n{out[-1500:]}\n\nWrite corrected code."))
    meter.m["tool_calls"].append("run_python")
    return meter.ask(system, f"Question: {task.prompt}\n\nA program read the files and printed:\n<<<\n{out[:6000]}\n>>>\n\n"
                             f"Answer the question from this output.", schema=task.schema)


# ---------------------------------------------------------------- code edits

CHECK_RUNNER = r"""
import sys, traceback
sys.path.insert(0, ".")
from {module} import *
for _name, _code in {checks!r}:
    try:
        exec(_code, globals())
        print("PASS", _name)
    except Exception as e:
        print("FAIL", _name, "-", type(e).__name__, str(e)[:200])
"""


def spec_checks(meter: Meter, task, ws, system: str, spec, check) -> None:
    """Visible tests rarely cover the spec. One short call per numbered rule writes a check for that rule
    alone (CodeT-style: model-written tests, used only to choose between versions). The harness runs them,
    feeds the failing rules back, and keeps a rewrite only if the visible tests still pass and more checks pass."""
    text = spec.read_text(encoding="utf-8")
    rules = re.findall(r"^\s*(\d+)\.\s+(.+(?:\n(?!\s*\d+\.)\s+\S.*)*)", text, re.M)
    if not rules:
        return
    target = task.plain_target
    module = target.rsplit(".", 1)[0]
    checks = []
    for num, rule in rules[:8]:
        ans = meter.ask(system, f"{spec.name}:\n<<<\n{text}\n>>>\n\nWrite Python that checks rule {num} only:\n"
                                f"\"{rule.strip()}\"\nCall the function from {target} on example inputs that exercise "
                                f"this rule (every case the rule mentions) and `assert` the result the spec requires. "
                                f"For errors use try/except and assert that the error was raised. The function is "
                                f"already imported: call it directly, do not define functions or classes. Reply with one "
                                f"short ```python block, no imports.",
                        max_tokens=500)
        checks.append((f"rule {num}", code_block(ans)))
    meter.m["tool_calls"].append("spec_checks")

    def failing(code):
        if check(code)[0]:
            return None  # breaks the visible tests: never keep
        out = ws.run("run_python", {"code": CHECK_RUNNER.format(module=module, checks=checks)})
        # A check that crashes for another reason than a failed assert or a missing error is a broken check: ignore it.
        return [l for l in out.splitlines() if l.startswith("FAIL") and (" - AssertionError" in l or " - ValueError" in l)]

    path = ws.path(target)
    best = path.read_text(encoding="utf-8")
    best_fails = failing(best) or []
    for _ in range(2):
        if not best_fails:
            break
        named = dict(checks)
        msgs = "\n\n".join(f"{l}\nThe check:\n{named.get(' '.join(l.split()[1:3]), '')}" for l in best_fails)
        ruletext = "\n".join(f"{n}. {r.strip()}" for n, r in rules if f"rule {n} " in msgs + " ")
        ans = meter.ask(system, f"{spec.name}:\n<<<\n{text}\n>>>\n\n{target}:\n<<<\n{best}\n>>>\n\nChecks of these spec "
                                f"rules failed:\n{msgs}\n\nRules:\n{ruletext}\n\nFix the code so that it follows these "
                                f"rules exactly. Reply with the complete new content of {target} in one ```python code block.")
        code = code_block(ans)
        fails = failing(code)
        if fails is not None and len(fails) < len(best_fails):
            best, best_fails = code, fails
    path.write_text(best, encoding="utf-8")


def n_failing(report: str) -> int:
    """Failing + erroring tests in a unittest report; 0 when it passed, 999 when it didn't even run."""
    if "(exit code" not in report:
        return 0
    m = re.search(r"FAILED \(([^)]*)\)", report)
    return sum(int(n) for n in re.findall(r"=(\d+)", m.group(1))) if m else 999


def run_testloop(meter: Meter, task, ws, system: str, tries: int = 3) -> str:
    """The harness runs the tests; the model only rewrites the file. A version that makes more tests fail is
    undone (and the model is told so), a repeated version is re-sampled, and with --opt bon a few sampled
    candidates are tried at the end: the tests are a free verifier, and samples from a tiny model are cheap."""
    target = task.plain_target
    path = ws.path(target)
    best_code = path.read_text(encoding="utf-8")
    meter.m["tool_calls"].append("run_tests")
    best_report = ws.run("run_tests", {})
    best_fail = n_failing(best_report)
    seen, note = {best_code}, ""

    def attempt(sample=None):
        others = "\n\n".join(f"{ws.rel(p)}:\n<<<\n{p.read_text(encoding='utf-8')}\n>>>" for p in ws.files() if p != path)
        user = (f"{task.prompt}\n\n{target}:\n<<<\n{best_code}\n>>>\n\n{others}\n\n"
                f"The tests were run on this {target} and failed:\n<<<\n{best_report[-2500:]}\n>>>\n\n{note}"
                f"Reply with the complete new content of {target} in one ```python code block.")
        return code_block(meter.ask(system, user, sample=sample))

    def check(code):
        path.write_text(code, encoding="utf-8")
        meter.m["tool_calls"].append("run_tests")
        rep = ws.run("run_tests", {})
        return n_failing(rep), rep

    for i in range(tries):
        if best_fail == 0:
            break
        code = attempt()
        if code in seen:  # the same edit again: ask for a different one
            code = attempt({"temperature": 0.8, "seed": 100 + i})
        seen.add(code)
        fail, rep = check(code)
        if fail < best_fail:
            best_code, best_report, best_fail, note = code, rep, fail, ""
        else:
            path.write_text(best_code, encoding="utf-8")
            note = (f"Your last version made {fail if fail < 999 else 'all'} tests fail (this one: {best_fail}), so it "
                    f"was undone. Try a different fix.\n\n")
    if best_fail and "bon" in OPTS:
        for k in range(4):
            code = attempt({"temperature": 0.8, "seed": 200 + k})
            if code in seen:
                continue
            seen.add(code)
            fail, rep = check(code)
            if fail == 0:
                best_code, best_report, best_fail = code, rep, 0
                break
        path.write_text(best_code, encoding="utf-8")
    if best_fail:
        return f"Tests still fail after {tries} tries."
    specs = [p for p in ws.files() if p.suffix == ".md"]
    if specs and "spectests" in OPTS:
        spec_checks(meter, task, ws, system, specs[0], check)
    elif specs and "no-review" not in OPTS:
        # Tests rarely cover the whole spec: one rule-by-rule review, kept only if the tests still pass.
        ans = meter.ask(system, f"{specs[0].name}:\n<<<\n{specs[0].read_text(encoding='utf-8')}\n>>>\n\n"
                                f"{target}:\n<<<\n{best_code}\n>>>\n\nCheck every numbered rule of the spec against "
                                f"the code, one by one, and fix any rule that is missing or wrong. Reply with the "
                                f"complete final content of {target} in one ```python code block.")
        if check(code_block(ans))[0]:
            path.write_text(best_code, encoding="utf-8")
    return f"Fixed {target}; tests pass."


# ---------------------------------------------------------------- schema + router

def run_schema(meter: Meter, task, ws, system: str, inline_chars: int) -> str:
    files = "\n\n".join(f"{name}:\n<<<\n{text[:inline_chars]}\n>>>" for name, text in task.files.items())
    return meter.ask(system, f"{task.prompt}\n\n{files}", schema=task.schema)


ROUTE_SCHEMA = {"type": "object", "properties": {"kind": {"enum": ["find", "compute", "write", "code"]}}, "required": ["kind"]}
ROUTE_PROMPT = ("Request: {q}\nFiles: {files}\n\nWhat kind of work is this?\n"
                "- find: look up a fact, value or clause in documents\n"
                "- compute: count, sum, filter or check many rows or values (tables, logs, lists of measurements "
                "against limits), or compare two files\n"
                "- write: rewrite, translate, classify, extract or draft text from short files\n"
                "- code: change source code so that tests pass\nReply as JSON.")


# Thinking costs ~10 s per answer on this CPU, so the router also says whether the answer must combine
# several rules or facts; only those lookups think.
GATE_SCHEMA = {"type": "object", "properties": {"kind": ROUTE_SCHEMA["properties"]["kind"], "combine": {"type": "boolean"}},
               "required": ["kind", "combine"]}
GATE_PROMPT = ("\ncombine: true if the answer must combine several rules, conditions or facts (for example a base rule "
               "plus supplements or exceptions that depend on details in the request); false if it is one value or passage.")


def run_route(meter: Meter, task, ws, system: str, inline_chars: int) -> str:
    names = ", ".join(f"{ws.rel(p)} ({p.stat().st_size:,} bytes)" for p in ws.files())
    gate = "think-gate" in OPTS
    schema, prompt = (GATE_SCHEMA, ROUTE_PROMPT + GATE_PROMPT) if gate else (ROUTE_SCHEMA, ROUTE_PROMPT)
    try:
        label = json.loads(meter.ask("You classify requests.", prompt.format(q=task.prompt, files=names),
                                     max_tokens=40, schema=schema))
        kind, combine = label["kind"], bool(label.get("combine"))
    except Exception:
        kind, combine = "find", False
    meter.m["tool_calls"].append(f"route:{kind}")
    if kind == "code" and task.plain_target:
        return run_testloop(meter, task, ws, system)
    if kind == "compute":
        return run_pal(meter, task, ws, system)
    if kind == "write" and sum(len(t) for t in task.files.values()) <= inline_chars:
        return run_schema(meter, task, ws, system, inline_chars)
    return run_rag(meter, task, ws, system, think=gate and combine)


def run_pipeline(name: str, meter: Meter, task, ws, system: str, inline_chars: int) -> str:
    if name == "rag":
        return run_rag(meter, task, ws, system)
    if name == "pal":
        return run_pal(meter, task, ws, system)
    if name == "testloop":
        return run_testloop(meter, task, ws, system) if task.plain_target else run_schema(meter, task, ws, system, inline_chars)
    if name == "schema":
        return run_schema(meter, task, ws, system, inline_chars)
    return run_route(meter, task, ws, system, inline_chars)
