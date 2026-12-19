# Memory, Sleep & dreams, Projects (2026-11-23)

Three features built the way the evals said tiny models work best ([eval-results.md](eval-results.md)): one constrained call per job, context placed next to the question, and code (not the model) doing every check. Everything is stored in the data folder (`%LOCALAPPDATA%\FastAI`) as JSON. Nothing is sent anywhere.

Code: [mind.rs](../../app/src-tauri/src/mind.rs) (storage, folder scan, terminal), [mind.ts](../../app/src/lib/mind.ts) (model calls, gates, permissions), wiring in [App.tsx](../../app/src/App.tsx), pages in Settings → Memory and Settings → Sleep & dreams.

## Memory (like Claude Code's)

| Step | How |
|---|---|
| Save | After each answer, one JSON-schema call lists up to 3 lasting facts from the user's own message ("The user …"), or none. Near-duplicates (≥70% shared words) are skipped. Toggle: Settings → Memory. |
| Recall | All memories if there are ≤4, otherwise the 4 best keyword (BM25) matches, appended to the user's message, not the system prompt. |
| Manage | Settings → Memory: list, add, edit (click), delete, delete all. File: `memory.json`. |

## Sleep & dreams

```mermaid
flowchart LR
    I[App idle N min, on AC power] --> P[Pick a chat not dreamed yet]
    P --> M[Model fills a fixed JSON: work type, 1-4 skill phrases, scale, tools, outcome, difficulty]
    M --> G{Code gate}
    G -->|number, address, acronym, or a name or word from the chat| R[Retry once, then drop]
    G -->|clean| S[Save locally: dreams.json]
    U[User touches the app] -->|abort| M
```

- Off by default. Settings → Sleep & dreams: toggle, idle time (5–60 min), "only when plugged in" (default on).
- The only free text is the skill phrases. The gate rejects digits, `@ / \` and quotes, acronyms, and any word that appears in the chat as a proper noun, e-mail, URL, domain or attachment name. GLiNER (`urchade/gliner_multi_pii-v1`) is the planned second gate before dreams ever leave the machine.
- A chat is dreamed once per change (`done` map in `dreams.json`; dreams themselves carry no chat id).

## Projects

- Drop a folder on the window (or Projects → +). Rust walks it (skips `.git`, `node_modules`, `target`, build and cache folders; never follows links), detects the type from marker files (`package.json`, `Cargo.toml`, `pyproject.toml`, `.git`, …), and lists **every** file with a kind: code, text, document, spreadsheet, image, audio, video, archive, binary.
- A project chat gets three tools: `list_files`, `read_file`, `run_command` (PowerShell in the project folder, 120 s timeout, in a job object so it dies on timeout or app exit, output cut in the middle at 12k characters).
- Harness lessons applied: the first turn must call a tool (`tool_choice: required`); a project overview (type, counts per kind, first 150 files) is pre-loaded into the first message; tool outputs carry the next step ("the command failed: fix it and try once more", "did you mean …").

### Command permissions (like Claude Code)

| Mode | Read-only command (`dir`, `Get-Content`, `Select-String`, `git status/log/diff`, read-only pipes) | Trusted prefix | Anything else | Dangerous (delete, move, write, redirect, network, install, `git push`, paths outside the project) |
|---|---|---|---|---|
| **Ask** (default) | asks | runs | asks | asks |
| **Auto** | runs | runs | the model decides; if it says "may change something" or is unsure, asks | always asks |

The approval card shows the command with **Run**, **Always allow "<first two words>"** (saved per project; `python -c …`-style commands are trusted only as the exact command) and **Skip**. In Auto the model can only add a confirmation, never skip a rule: the evals showed a 2B model can't judge itself reliably.

## Not done yet

- Not tried in the running app with a model yet: TypeScript and `cargo check` pass, and the anonymity gate and command rules were tested on sample inputs.
- GLiNER gate, sending dreams to the distillation server (out of scope).
- Projects: no file watching (the folder is rescanned at each answer).
