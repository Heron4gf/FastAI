<p align="center">
  <img src="assets/icon.png" width="96" alt="FastAI icon" />
</p>

<h1 align="center">FastAI</h1>

<p align="center">
  <b>A private AI assistant that runs on your own laptop.</b><br/>
  One installer. No account, no cloud, no GPU required.
</p>

<p align="center">
  <a href="https://github.com/Heron4gf/FastAI/releases/latest"><img src="https://img.shields.io/github/v/release/Heron4gf/FastAI?label=download" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/Windows-x64%20%7C%20ARM64-0b0b0c" alt="Windows x64 and ARM64" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-7c9cff" alt="Apache-2.0" /></a>
</p>

<p align="center">
  <img src="assets/screenshots/chat.png" width="820" alt="FastAI chat window" />
</p>

I just wanted an **normal chatbot** that can do **normal tasks** of tasks for my **normal laptop** and this is what I came up to.

FastAI picks models that fit your RAM, downloads them, measures what is fastest on your machine and keeps everything on your disk. 

Under the hood it runs [llama.cpp](https://github.com/ggml-org/llama.cpp)'s `llama-server`, wrapped in a small Tauri app.

## Download

Get the installer for your laptop from the [latest release](https://github.com/Heron4gf/FastAI/releases/latest):

| Your laptop | File |
|---|---|
| Intel or AMD (most laptops) | `FastAI_<version>_x64-setup.exe` |
| Snapdragon (Copilot+ PCs, Surface Pro 11, Lenovo Yoga Slim 7x, ...) | `FastAI_<version>_arm64-setup.exe` |

Not sure? Open **Settings → System → About**. "x64-based processor" means x64, "ARM-based processor" means ARM64.

The installer is not code-signed yet, so Windows SmartScreen may warn you. Click **More info → Run anyway**.

On first launch FastAI downloads the llama.cpp engine and a first model (a few GB), checks each download with SHA-256 and runs a short quality check. You can chat as soon as the first model is ready.

## Why FastAI

- **Zero setup.** One 3 MB installer. FastAI picks the models that fit your RAM, downloads them and tunes itself to your laptop. No API keys, no terminal.
- **Light on your laptop.** A model loads when you hit send and unloads after 3 idle minutes, so your RAM is yours again.
- **Does the everyday stuff.** Free web search with sources, chat with PDFs and Office files, memory, skills and MCP connectors.

| | **FastAI** | LM Studio | Hermes Agent |
|---|:---:|:---:|:---:|
| Works with zero setup | ✅ | ❌ | ❌ |
| Picks models for your RAM | ✅ | ❌ | ❌ |
| No API keys or accounts | ✅ | ✅ | ❌ |
| Tunes CPU vs GPU for you | ✅ | ❌ | ❌ |
| Free web search | ✅ | ❌ | ❌ |
| Frees RAM when idle | ✅ | ✅ | ❌ |
| Memory and skills | ✅ | ❌ | ✅ |
| Open source | ✅ | ❌ | ✅ |

<sub>Built-in features per each product's docs, December 2026. Want any model on Hugging Face or a Mac? Use LM Studio. Something out of date? <a href="https://github.com/Heron4gf/FastAI/issues">Open an issue</a>.</sub>

<p align="center">
  <img src="assets/screenshots/settings.png" width="820" alt="FastAI picks and benchmarks a model for each mode on your laptop" />
</p>

### Not for serious coding

The built-in models are small. For real coding work, use a coding agent such as [Claude Code](https://claude.com/claude-code) (`claude "..."`) or [Codex](https://github.com/openai/codex) (`codex exec "..."`). FastAI's assistant suggests them itself, and says so when you ask it to code anyway.

## How it works

```mermaid
flowchart LR
    UI[FastAI window<br/>React + Tauri] --> Core[Rust core<br/>setup, downloads, tools]
    Core --> Server[llama-server<br/>router mode]
    Server --> M1[(Fast model)]
    Server --> M2[(Medium model)]
    Server --> M3[(Smart model)]
    Apps[Other apps and agents] -->|OpenAI API + key| Server
    Core --> MCP[MCP connectors<br/>Files, GitHub, ...]
```

Everything lives in `%LOCALAPPDATA%\FastAI`: models, chats, memory, keys and logs. The program installs to `%LOCALAPPDATA%\Programs\FastAI`, and uninstalling it never touches your data.

## Build from source

Requirements: [Node.js](https://nodejs.org) 20+, [Rust](https://rustup.rs) (stable) and the Visual Studio C++ build tools.

```powershell
cd app
npm install
npm run tauri dev      # run the app
npm run tauri build    # build the installer into app/src-tauri/target/release/bundle/nsis
```

## Repository

- `app/`: the desktop app (React UI in `src/`, Rust core in `src-tauri/`).
- `evals/`: the small-model eval harness used to choose models and settings (Python, standard library only).
- `docs/research/`: experiment notes and eval results behind the design.
- `assets/`: icon and screenshots.

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE). Models are downloaded from their publishers on Hugging Face and keep their own licenses.
