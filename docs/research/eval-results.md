# Small-model eval results — experiment log

How the suite works (tasks, metrics, setups): [evals.md](evals.md). Raw results: `evals/results/*.jsonl` (one line per task run) with full transcripts next to them; `python evals/run.py report` rebuilds the tables, `python evals/chart.py <files>` the charts.

All runs: this PC (Snapdragon X Elite, CPU backend, 4 threads), llama.cpp b12633, 16k context, temperature 0, thinking off, 20 tasks, 1 run per task unless noted. With one run per task, a difference of 1–2 tasks (5–10 points) is within noise.

## Summary so far

| Round | Model | Setup | Pass | Median time | Tokens per pass |
|---|---|---|---|---|---|
| 1 smoke (5 tasks) | Gemma 4 E2B | agent with file tools | 1/5 | 4 s | 54.7k |
| 2 | Gemma 4 E2B | no tools (files pasted) | 55% | 7.1 s | 7.1k |
| 2 | Gemma 4 E2B | agent, file tools, first tool call forced | 50% | 4.6 s | 8.3k |
| 2 | Gemma 4 E2B | agent, code tool only | 25% | 4.7 s | 7.8k |
| 3 | Gemma 4 E2B | `rag` pipeline | 70% | 5.7 s | 3.0k |
| 3 | Gemma 4 E2B | **`route` pipeline** | **80%** | 4.2 s | 2.6k |
| 4 | Gemma 4 E2B | `route` + scaffolded code step + spec review | 80% | 7.5 s | 2.5k |
| 5 | Gemma 4 E2B | `route` + column profile (3 runs) | 87% | 4.9 s | 2.3k |
| 5 | Gemma 4 E2B | **`route` + thinking on lookups + keep-best code loop (2 runs)** | **95%** | 14.1 s | 2.2k |

## Round 1 — smoke test (Gemma 4 E2B, 5 tasks)

- Agent setups did worse than pasting the files: the model **answered without calling any tool** ("I do not have the information"), or once asked the *user* to call `read_file`.
- With only a code tool it printed a whole 40k-character file and the needle was cut from the output.
- Harness bug found and fixed: `run_python` read UTF-8 files as cp1252 on Windows.

## Round 2 — agent setups, first tool call forced (all 20 tasks)

Change: `tool_choice: required` on the first turn; prompt says "standard library only" for code.

- Agent setups went from 20% to 50%. File tools solve the 340k-character manual (no-tools can't: it doesn't fit).
- New failure pattern: **one search, "No matches", give up.** An English grep in an Italian contract → "not in the files"; grep "FAIL" in a report without that word → "No tests failed"; a policy question → invents "4.3 days".
- `tools+code` still imported pandas (the stdlib note was missing from that prompt; fixed).
- Takeaway: the model can call tools, but it can't *plan* a search or recover from a miss.

## Round 3 — harness-driven pipelines (no agent loop)

The harness runs a fixed workflow; the model does one small, well-defined thing per call.

| Pipeline | What the model does | Pass |
|---|---|---|
| `rag` | writes 10 search keywords; harness ranks passages (BM25) and asks once | 70% |
| `schema` | files pasted, JSON answers grammar-constrained | 60% |
| `testloop` | rewrites the file; harness runs tests and feeds failures back (3 tries) | 60% |
| `pal` | writes one Python program; harness runs it, 1–2 repair tries | 20% |
| **`route`** | one grammar-constrained label (find / compute / write / code), then the matching pipeline | **80%** |

- The router picked the right workflow for 18 of 20 tasks.
- `pal` failed because the model **wrote pandas code three times in a row**, even after the "No module named pandas" error and explicit instructions. It also guessed column names.
- `route` is also the cheapest: 2.6k tokens per passed task vs 7–8k for the agents.

## Round 4 — fixing the pipeline steps

| Change | Effect |
|---|---|
| **Scaffolded code step:** the harness loads every CSV and markdown table into `tables` (dates ISO, numbers as floats); the model writes only the logic; pandas imports are blocked with a message | Ledger sum solved for the first time in any setup |
| Router: "compute" also covers checking many values against limits | Test report now routed to compute (still fails, see below) |
| `testloop`: one spec review pass after the visible tests pass | Hidden spec tests still fail |
| Quote-then-answer for lookups | No gain on the multi-hop question; broke one "not found" case. **Dropped** |
| Agent hints: empty grep → retry advice, short files shown in full | Results in round 4b below |

Still failing with `route`: test report (the code preview showed 3 rows that all had "≤" limits, so the model assumed every limit is "≤" and flagged 88 tests), the multi-hop vacation question (applies the 60% rule, misses the age supplement), the hidden spec cases, and `fix_bug` flips between runs.

## Round 5 — noise, cheap levers, other models (2026-11-23)

Harness fix first: `run.py` now puts llama-server in a Windows job object with `KILL_ON_JOB_CLOSE`, so the server dies with the Python process even on a crash or hard kill (tested by hard-killing the parent). Every run below was checked afterwards: no llama-server left.

**Noise.** E2B `route`, 3 runs at temperature 0: 18/20, 17/20, 17/20 (87%). Runs at temperature 0 are not identical (the first run differs from the next two; llama-server's prompt cache changes the numerics), so ±1 task is noise. Only `code.fix_bug` flipped.

**Column profile (round 4 change), now measured:** `eng.test_report` passes in all 3 runs (it failed every earlier `route` run).

| Lever (cheapest first) | Task it targets | Result | Kept? |
|---|---|---|---|
| Column profile in the code step | test report | 3/3 pass | Yes |
| Code loop keeps the best version: shows the failing tests before the first try, undoes a version that makes more tests fail (and says so), re-samples a repeated edit; then up to 4 samples at temperature 0.8 (best-of-N, tests as verifier) | `fix_bug` flips | 4/4 pass (was 1/3) | Yes |
| Question decomposition: split the question into facts, one call per fact ("which rule applies?"), then combine | multi-hop | 0/2: the per-fact notes mix up the rules | No |
| **Thinking mode, only for the final answer of a lookup** | multi-hop | 2/2 ("18 days") | Yes, costs ~10 s per lookup |
| Router decides when to think ("must combine several rules?") | cost of thinking | The router says yes for every lookup: no saving | No |
| Per-rule spec checks written by the model (CodeT-style), used to choose between versions | `implement_spec` hidden cases | 0/2: the model's checks swallow failures in try/except or contradict the spec | No |

**Full suite with the kept levers** (`--opt think-find --opt bon`, 2 runs): **38/40 (95%)**. Median time 14.1 s (thinking on every lookup), 2.2k tokens per pass. Only `code.implement_spec` still fails: the model rejects 4-field lines, which rule 4 of the spec allows, and nothing it can check catches that.

**Other models, same round-5 harness** (1 run each; E2B plain/tools from the round-5 baseline run):

| Model | No tools | Agent + file tools | Router |
|---|---|---|---|
| Gemma 4 E2B | 56% | 48% | **95%** (2 runs) |
| Gemma 4 E4B | 70% | 65% | 85% |
| Qwen3.5 0.8B | 25% | 15% | 25% (without thinking); 10% with thinking |

- **The harness is tuned to the model it was built on.** E4B is better than E2B without help (70% vs 56%) but worse with the router (85% vs 95%): its code step finds no failed tests in the test report, and it fails the redline and the spec task. Each model needs its own pass over the failing transcripts.
- **Qwen3.5 0.8B is below the floor.** With thinking it never stops (every lookup hit the 2,048-token cap with no answer); without thinking its router mislabels about 6 of 20 requests and the router ties with pasting the files in (25%). The harness doesn't rescue a model this small.
- **E4B also fails `code.implement_spec`** in every setup, so a bigger small model doesn't fix that one. It stays the only fine-tuning candidate, with uncertain payoff.
- Anomaly: one E4B lookup took 508 s for 532 output tokens (not runaway thinking). The machine was probably throttling; times from that run are less reliable.

Not measured, on purpose: hybrid retrieval (BM25 + embeddings, contextual chunk headers), map-reduce over chunks, GraphRAG. In every `route` transcript the needed passage was retrieved (needle tasks pass, the multi-hop task had the whole handbook), so better retrieval can't move these tasks. They become worth testing with real customer documents, where retrieval misses do happen.

## Lessons so far

1. **Don't ask a tiny model to be an agent; make the harness the agent.** The same model goes from 50–55% to 80% when the workflow is fixed and each call has one job.
2. **Tiny models follow the last instruction near the data, not the system prompt.** Fixes that worked were in tool outputs and code scaffolds, not in prompts.
3. **Show the model what the data looks like, not the first rows.** It generalises from the 3 rows it sees.
4. **Grammar constraints are free accuracy** for labels and JSON.
5. **Run each task several times** before trusting a 1–2 task difference.
6. **Verify with programs, never with the model.** Tests made best-of-N work for code; the model's own checks and its own "should I think?" judgement were useless.
7. **Spend thinking where facts combine**, per workflow and per model: it fixed multi-rule answers on E2B (+10 s), and broke Qwen 0.8B completely.
8. **Re-tune per model.** The same harness gave E2B 95% and E4B 85%.
