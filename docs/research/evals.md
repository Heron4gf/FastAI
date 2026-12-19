# Small-model evals (2026-11-23)

**Goal:** find out how close tiny local models (Gemma 4 E2B/E4B, Qwen3.5 0.8B/4B) get to a Cowork-style assistant on the work our target users would actually hand to a local model, and which lever fixes each failure: prompt, tools, harness, or fine-tuning.

**Code:** [evals/run.py](../../evals/run.py) (harness) and [evals/tasks.py](../../evals/tasks.py) (tasks and graders). Python standard library only.

## What we measure

For every task × model × tool setup:

| Metric | Why |
|---|---|
| **Pass / score** | Deterministic checks on the answer or on the files left behind (tests pass). No LLM judge. |
| **Wall time** | Time to finish the task, tool runs included. What the user waits. |
| **Tokens in / out** | Summed over all model turns. "In" grows with every tool round, so it shows the cost of agent loops. |
| **Processed prompt tokens** | Tokens llama-server actually had to compute (the rest came from its prompt cache). This drives time on CPU. |
| **Tokens per pass** | Token efficiency: total tokens / passed tasks. |
| **Passes per hour** | Correct answers per hour of compute: the number to compare setups by (same as PLAN's "correct answers per minute"). |
| **Tool calls / tool errors / rounds** | How the model uses tools: bad JSON, unknown tools, loops that hit the round limit. |

Full transcripts are saved for every run, so a failure can be read turn by turn.

## Tool setups (the main experiment)

| Setup | What the model gets | Question it answers |
|---|---|---|
| `plain` | Files pasted into the message (cut at 40k characters) | Can the model do it from raw context alone? |
| `tools` | `list_files`, `grep`, `read_file` (+ `write_file`, `edit_file`, `run_tests` for code) | Does agent-style search fix long documents? |
| `code` | Only `run_python`, running in the task folder | Does "code as the tool" work for tiny models? (Anthropic's code-execution approach: the model writes a script instead of many tool calls, so fewer tokens go through the context.) |
| `tools+code` | Both | Is the combination better than either? |

```mermaid
flowchart LR
    T[Task + files] --> S{Setup}
    S -->|plain| P[Files pasted in prompt]
    S -->|tools| A[Agent loop: grep, read, edit, run tests]
    S -->|code| C[Agent loop: run_python only]
    P --> G[Deterministic grader]
    A --> G
    C --> G
    G --> R[JSONL: pass, time, tokens, tool calls + transcript]
```

## Tasks by segment

The segments come from the buyer analysis. Each task is the kind of work that segment would want kept on the machine. All inputs are **synthetic** (generated from a fixed seed), so they can also be sent to a cloud model for a reference score without leaking anything.

| Segment | Task id | What it tests | Why it matters for small models |
|---|---|---|---|
| Industrial field teams | `field.manual_needle` | Fault code → part number and torque in a 40k-character manual, with near-miss codes (E-47 vs E-74, E-147) | Classic needle in a haystack, with distractors |
| | `field.manual_needle_xl` | Same in a 340k-character manual | Cannot fit in context: only search tools can solve it |
| | `field.maintenance_aggregate` | Count and sum hours over 400 maintenance log rows | Arithmetic over many rows: tiny models can't count reliably in their head |
| | `field.abstain` | Fault code that isn't in the manual | Says "not found" instead of inventing a part |
| Engineering & software | `code.fix_bug` | Two bugs, failing tests, don't touch tests | Agentic edit-test loop |
| | `code.implement_spec` | Implement a parser from a spec; hidden tests check cases not in the visible tests | Reads the spec, not just the tests |
| | `code.locate` | Find the function and constant in a 13-file codebase, with a distracting `warranty_label()` | Code navigation |
| | `eng.test_report` | Which of 240 test rows are outside their limits (no PASS/FAIL column) | Many numeric comparisons |
| Legal | `legal.clause_extract` | 5 terms to JSON, with traps (insurance CHF 2M vs liability cap CHF 250k, Irish law in an annex) | Precise extraction under distraction |
| | `legal.redline` | All substantive changes between two NDA versions | Comparison; `difflib` makes it trivial with code |
| | `legal.abstain` | Asks about a non-compete clause that doesn't exist | Hallucination resistance |
| | `legal.italian` | Italian contract, Italian question | Multilingual (Swiss market) |
| Fiduciary & accounting | `fin.invoice_extract` | 3 OCR-like invoices (DE/IT/EN, CHF/EUR, `1'240.00`) to JSON | Document extraction, the recommended first deployment |
| | `fin.ledger_sum` | Filter by category and quarter, convert EUR with a per-row rate, sum | Exact numbers |
| | `fin.client_email` | German client e-mail from case notes | Drafting with all facts and **no invented numbers** |
| Healthcare admin | `health.deidentify` | Remove 7 kinds of identifiers, keep the medical content | Redaction quality |
| | `health.med_list` | Current medication to JSON; one drug was stopped | Reading comprehension trap |
| Bank, insurer & HR | `ops.email_triage` | 12 e-mails in 4 languages into 5 categories | Classification (pass at 11/12) |
| | `ops.policy_multihop` | Vacation days from rules in two chapters of a handbook | Multi-hop reasoning |
| Freelancers (translation) | `translate.glossary` | DE→IT with a client glossary | Terminology adherence |

## Running it

Graders are checked first: every oracle answer must pass and "I don't know" must fail.

```powershell
python evals/run.py selftest
```

One model, all tasks, all four setups (starts a private llama-server on port 18190 and stops only that process):

```powershell
python evals/run.py run --gguf "$env:LOCALAPPDATA\FastAI\models\gemma-4-E2B_q4_0-it.gguf" --label gemma4-e2b
```

Useful options: `--tasks "field.*,legal.redline"`, `--conditions plain,code`, `--think`, `--repeats 3 --temp 0.7` (variance), `--system my_prompt.md` (prompt experiments: the file keeps the `{{tools}}` placeholder).

A reference model through any OpenAI-compatible API (data is synthetic, so this is safe):

```powershell
python evals/run.py run --url https://openrouter.ai/api/v1 --model <provider model id> --api-key $env:OPENROUTER_API_KEY --label sonnet-ref
```

Report over all result files (also written to `evals/results/report.md`):

```powershell
python evals/run.py report
```

## Reading a failure: which lever?

Open the transcript and place the failure in the first row that fits.

| What the transcript shows | Lever |
|---|---|
| Fails `plain`, passes `tools` or `code` | Product: give the app that tool |
| Bad tool-call JSON, unknown tools, wrong argument names | Harness: fewer and simpler tools, grammar-constrained calls |
| Answers without searching, or stops after one empty grep | Prompt: "search before answering", synonyms; or force the first tool call |
| Invalid JSON output | Harness: llama-server `json_schema` / `response_format`, not fine-tuning |
| Arithmetic or counting wrong | Tool: route to `run_python` |
| Reads the right passage and still answers wrong, or invents values | Model capacity: try thinking mode or the next size up |
| The same failure in every prompt variant, the information was in context, and a bigger model passes on the same input | **Fine-tuning candidate**, with these transcripts as the seed data |

## Models

| Model | File | Status on this PC |
|---|---|---|
| Gemma 4 E2B | `gemma-4-E2B_q4_0-it.gguf` | Installed (Fast mode) |
| Gemma 4 E4B | `gemma-4-E4B_q4_0-it.gguf` | Installed (Medium mode) |
| Qwen3.5 0.8B | `Qwen3.5-0.8B-Q8_0.gguf` in the LM Studio folder | Installed (Q8_0, not Q4_0) |
| Qwen3.5 4B | — | Not on disk; needs a download (~2.7 GB at Q4_0) |
| Qwen3.5 9B | `Qwen3.5-9B-Q4_K_M.gguf` in the LM Studio folder | Installed; a useful bigger local reference |

## Next experiments (Cowork-style techniques to test)

1. **Thinking on vs off** with `--reasoning-budget` 256 / 1024: does it buy accuracy worth its tokens?
2. **Prompt variants** via `--system`: a "plan, act, verify" loop and a final self-check before answering.
3. **Map-reduce over big files:** split a long document, let the model scan each chunk in a fresh short context (sub-agents), then merge. Tiny models degrade with long context; short contexts may beat one long one.
4. **Constrained outputs:** JSON schema on extraction tasks, to separate "can't format" from "can't read".
