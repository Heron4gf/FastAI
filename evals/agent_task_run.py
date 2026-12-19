"""Runs FastAI's project agent headless on a coding task, grades it with hidden tests, and splits the time.

  python -I evals/agent_task_run.py --repo <dir> --label <name> [--minutes 25] [--mode smart] [--llama-dir <dir>]

The engine runs in router mode with the app's presets (Smart = Caveling, Fast = Gemma 4 E2B); the agent loop is the
app's own code (app/scripts/agent_run.ts, bundled with esbuild). Results: evals/results/agent-<label>.*
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import run as harness  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--repo", required=True)
ap.add_argument("--label", required=True)
ap.add_argument("--minutes", type=float, default=25)
ap.add_argument("--mode", default="smart")
ap.add_argument("--think", default="true")
ap.add_argument("--fill", default="", help="helper mode id (fast) to write the # fill: parts of files")
ap.add_argument("--llama-dir", default=str(Path(os.environ["LOCALAPPDATA"]) / "FastAI/bin/win-arm64-cpu"))
ap.add_argument("--system", default="")
ap.add_argument("--acceptance", required=True, help="hidden acceptance tests (a unittest file) kept outside the task repo")
a = ap.parse_args()

OUT = HERE / "results"
OUT.mkdir(exist_ok=True)
models = (Path(os.environ["LOCALAPPDATA"]) / "FastAI/models").as_posix()
ini = OUT / f"agent-{a.label}.presets.ini"
ini.write_text(f"""version = 1

[*]
t = 4
tb = {os.cpu_count()}
dry-multiplier = 0.8

[fast]
model = {models}/gemma-4-E2B_q4_0-it.gguf
c = 16384
reasoning-budget = 256
min-p = 0.0
temp = 1.0
top-k = 64
top-p = 0.95
model-draft = {models}/gemma-4-E2B-it-assistant.Q8_0.gguf
spec-type = draft-mtp

[smart]
model = {models}/Inkling-2-Mini-Caveling-GSQ-RCO-IQ3_S-attnQ8_0.gguf
c = 16384
reasoning-budget = 4096
min-p = 0.0
temp = 0.6
top-k = 0
top-p = 1.0
cache-type-k = q8_0
cache-type-v = q8_0
chat-template-kwargs = {{"reasoning_effort":"low"}}
flash-attn = on
t = 8
""", "utf-8")

port = 18196
slog = OUT / f"agent-{a.label}.server.log"
srv = subprocess.Popen([str(Path(a.llama_dir) / "llama-server.exe"), "--models-preset", str(ini), "--models-max", "2",
                        "--models-memory-margin", "3072", "--host", "127.0.0.1", "--port", str(port), "--no-webui"],
                       stdout=open(slog, "w", encoding="utf-8"), stderr=subprocess.STDOUT)
if not harness._kill_with_me(srv):
    srv.kill()
    sys.exit("could not tie llama-server to this process")
try:
    for _ in range(120):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1)
            break
        except OSError:
            time.sleep(0.5)
    bundle = OUT / "agent_run.mjs"
    subprocess.run(["npx.cmd", "esbuild", "scripts/agent_run.ts", "--bundle", "--platform=node", "--format=esm",
                    f"--outfile={bundle}", "--log-level=warning", "--banner:js=globalThis.window ??= globalThis;"], cwd=HERE.parent / "app", check=True)
    log = OUT / f"agent-{a.label}.jsonl"
    log.unlink(missing_ok=True)
    t0 = time.perf_counter()
    subprocess.run(["node", str(bundle), "--project", a.repo, "--task", str(Path(a.repo) / "TASK.md"),
                    "--base", f"http://127.0.0.1:{port}", "--mode", a.mode, "--minutes", str(a.minutes), "--log", str(log),
                    "--think", a.think, "--system", a.system, "--fill", a.fill], check=False)
    wall = time.perf_counter() - t0
finally:
    srv.terminate()
    srv.wait(30)

# ---- grade: the repo's own tests, then the hidden ones ----
def run(cmd):
    p = subprocess.run(cmd, cwd=a.repo, capture_output=True, text=True, timeout=300)
    return p.returncode, (p.stdout + p.stderr)[-3000:]

own_rc, own_out = run([sys.executable, "-m", "unittest"])
shutil.copy(a.acceptance, Path(a.repo) / "_acceptance_hidden.py")
acc_rc, acc_out = run([sys.executable, "-m", "unittest", "_acceptance_hidden", "-v"])
(Path(a.repo) / "_acceptance_hidden.py").unlink()
# From unittest's own summary ("Ran 6 tests", then "OK" or "FAILED (failures=1, errors=1)"): per-test "... ok" lines
# can be split by warnings printed in between.
total = int((re.search(r"Ran (\d+) tests?", acc_out) or [0, 6])[1])
bad = sum(int(n) for n in re.findall(r"(?:failures|errors)=(\d+)", acc_out))
passed = total - bad if re.search(r"^(OK|FAILED)", acc_out, re.M) else 0

# ---- where the time went (engine log: one prompt/eval line pair per request) ----
reads = [(int(n), float(ms)) for ms, n in re.findall(r"prompt eval time =\s+([\d.]+) ms /\s+(\d+) tokens", slog.read_text("utf-8", "replace"))]
gens = [(int(n), float(ms)) for ms, n in re.findall(r"\s eval time =\s+([\d.]+) ms /\s+(\d+) tokens", slog.read_text("utf-8", "replace"))]
rows = [json.loads(l) for l in log.read_text("utf-8").splitlines()] if log.exists() else []
summary = {
    "label": a.label, "mode": a.mode, "minutes": round(wall / 60, 1),
    "rounds": sum(1 for r in rows if "round" in r and "calls" in r),
    "tool_calls": sum(1 for r in rows if "tool" in r), "tool_errors": sum(1 for r in rows if r.get("error") is True),
    "read_tokens": sum(n for n, _ in reads), "read_min": round(sum(ms for _, ms in reads) / 60000, 1),
    "written_tokens": sum(n for n, _ in gens), "write_min": round(sum(ms for _, ms in gens) / 60000, 1),
    "own_tests_pass": own_rc == 0, "hidden_tests": f"{passed}/{total}",
}
(OUT / f"agent-{a.label}.summary.json").write_text(json.dumps({**summary, "own_tests": own_out, "hidden": acc_out}, indent=1), "utf-8")
print(json.dumps(summary))
