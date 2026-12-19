# Contributing to FastAI

Thanks for helping. FastAI aims to be the easiest way to run local AI on an ordinary laptop, so every change is judged by one question: does it make that easier or faster?

## Ground rules

- **Least effort, best result.** If llama.cpp already does something, use it instead of writing code.
- **Small models first.** Features must work with a 2–4B model on a laptop CPU. Prefer one constrained call per job over open-ended agent loops, and let code do the checking.
- **Private by default.** Nothing leaves the machine unless the user turned that feature on (web search, connectors, LAN sharing).
- **Keep the prompt stable.** The engine reuses what it has already read, so don't add text to the system prompt or tool list that changes from turn to turn.

## Development setup

You need [Node.js](https://nodejs.org) 20+, [Rust](https://rustup.rs) stable and the Visual Studio C++ build tools (on ARM64, the ARM64 tools).

```powershell
cd app
npm install
npm run tauri dev
```

UI-only work can run in a normal browser with `npm run dev`. It talks to an engine that the desktop app has already started; see `app/src/lib/devCore.ts`.

Before opening a pull request:

```powershell
cd app
npx tsc --noEmit
cd src-tauri
cargo check
cargo test --lib
```

Some Rust tests need a downloaded model or Node.js. They are marked `#[ignore]`; run them with `cargo test --lib -- --ignored`.

## Changing models or prompts

Model choices come from measurements, not taste. If you propose a model or a setting in `app/src-tauri/catalog.json`, include numbers from `evals/` (pass rate, tokens per second, RAM) on the hardware you have, and say what that hardware is. See [docs/research/evals.md](docs/research/evals.md).

## Pull requests

- One topic per pull request, with a short description of what changes for the user.
- Screenshots for UI changes.
- Update [CHANGELOG.md](CHANGELOG.md) under "Unreleased".

## Reporting bugs

Use the bug report template. Include your laptop model, CPU, RAM, Windows version and the end of the log from **Settings → Storage & logs**.

By contributing you agree that your contributions are licensed under the [Apache-2.0 license](LICENSE).
