"""SVG charts of eval results (no dependencies).

python evals/chart.py results/a.jsonl [results/b.jsonl ...] [-o results/chart.svg] [--title "..."]

Top: three small-multiple bar panels per model/setup (pass rate, median seconds, mean tokens per task).
Bottom: heatmap of the mean score per task and setup.
"""
from __future__ import annotations

import argparse
import html
import json
import statistics
from pathlib import Path

BLUE = ["#cde2fb", "#b7d3f6", "#9ec5f4", "#86b6ef", "#6da7ec", "#5598e7", "#3987e5", "#2a78d6", "#256abf", "#1c5cab", "#184f95"]
CSS = """
.viz{--surface:#fcfcfb;--ink:#0b0b0b;--ink2:#52514e;--muted:#8a8984;--grid:#e6e5e1;--bar:#2a78d6;--zero:#f1f0ec;font-family:Inter,Segoe UI,system-ui,sans-serif}
@media (prefers-color-scheme: dark){.viz{--surface:#1a1a19;--ink:#f0efec;--ink2:#c3c2b7;--muted:#8f8e86;--grid:#2e2d2b;--bar:#3987e5;--zero:#242423}}
.viz text{fill:var(--ink2);font-size:12px}.viz .t{fill:var(--ink);font-size:16px;font-weight:600}
.viz .h{fill:var(--ink);font-size:13px;font-weight:600}.viz .v{fill:var(--ink);font-size:11px}.viz .m{fill:var(--muted);font-size:11px}
"""


def load(paths):
    rows = []
    for p in paths:
        rows += [json.loads(l) for l in open(p, encoding="utf-8") if l.strip()]
    return rows


def esc(s):
    return html.escape(str(s))


def chart(rows, title):
    groups = {}
    for r in rows:
        groups.setdefault(f"{r['label']} · {r['condition']}", []).append(r)
    stats = []
    for k, rs in groups.items():
        stats.append({"k": k, "pass": 100 * sum(r["passed"] for r in rs) / len(rs), "n": len(rs),
                      "p": sum(r["passed"] for r in rs), "sec": statistics.median(r["wall_s"] for r in rs),
                      "tok": statistics.mean(r["prompt_tokens"] + r["completion_tokens"] for r in rs)})
    stats.sort(key=lambda s: (-s["pass"], s["sec"]))
    keys = [s["k"] for s in stats]
    tasks = sorted({r["task"] for r in rows}, key=lambda t: (t.split(".")[0], t))

    label_w, panel_w, gap, row_h = 230, 230, 30, 26
    W = label_w + 3 * panel_w + 2 * gap + 30
    y0 = 78
    H_bars = y0 + len(keys) * row_h + 30
    cell_w = min(70, (W - 230 - 20) / max(1, len(keys)))
    hm_top = H_bars + 70
    H = hm_top + len(tasks) * 22 + 60
    o = [f'<svg xmlns="http://www.w3.org/2000/svg" class="viz" viewBox="0 0 {W:.0f} {H:.0f}" width="100%" preserveAspectRatio="xMinYMin meet">',
         f"<style>{CSS}</style>", f'<rect width="100%" height="100%" fill="var(--surface)"/>',
         f'<text class="t" x="20" y="30">{esc(title)}</text>',
         f'<text class="m" x="20" y="50">{len(tasks)} tasks · deterministic graders · sorted by pass rate</text>']
    panels = [("Pass rate", "pass", lambda v: f"{v:.0f}%", 100),
              ("Median time per task", "sec", lambda v: f"{v:.0f} s", max(s["sec"] for s in stats)),
              ("Mean tokens per task", "tok", lambda v: f"{v / 1000:.1f}k" if v >= 1000 else f"{v:.0f}", max(s["tok"] for s in stats))]
    for pi, (name, key, fmt, vmax) in enumerate(panels):
        x = label_w + pi * (panel_w + gap)
        o.append(f'<text class="h" x="{x}" y="{y0 - 12}">{name}</text>')
        o.append(f'<line x1="{x}" x2="{x}" y1="{y0 - 4}" y2="{y0 + len(keys) * row_h}" stroke="var(--grid)"/>')
        for i, s in enumerate(stats):
            y = y0 + i * row_h
            w = max(0, (panel_w - 50) * s[key] / vmax) if vmax else 0
            tip = f"{s['k']}: {fmt(s[key])}" + (f" ({s['p']}/{s['n']})" if key == "pass" else "")
            o.append(f'<g><title>{esc(tip)}</title><rect x="{x}" y="{y + 5}" width="{panel_w}" height="{row_h - 8}" fill="transparent"/>'
                     f'<rect x="{x}" y="{y + 6}" width="{w:.1f}" height="{row_h - 12}" rx="3" fill="var(--bar)"/></g>')
            o.append(f'<text class="v" x="{x + w + 6:.1f}" y="{y + row_h / 2 + 4}">{fmt(s[key])}</text>')
    for i, s in enumerate(stats):
        o.append(f'<text x="{label_w - 10}" y="{y0 + i * row_h + row_h / 2 + 4}" text-anchor="end">{esc(s["k"])}</text>')

    # Heatmap: score per task × setup.
    o.append(f'<text class="h" x="20" y="{hm_top - 40}">Score by task (share of checks passed; dark = all)</text>')
    for j, k in enumerate(keys):
        cx = 230 + j * cell_w + cell_w / 2
        o.append(f'<text class="m" transform="translate({cx:.1f},{hm_top - 6}) rotate(-35)">{esc(k.split(" · ")[1] if len(set(x.split(" · ")[0] for x in keys)) == 1 else k)}</text>')
    for i, t in enumerate(tasks):
        y = hm_top + i * 22
        o.append(f'<text x="220" y="{y + 15}" text-anchor="end">{esc(t)}</text>')
        for j, k in enumerate(keys):
            rs = [r for r in groups[k] if r["task"] == t]
            x = 230 + j * cell_w
            if not rs:
                continue
            sc = statistics.mean(r["score"] for r in rs)
            fill = "var(--zero)" if sc == 0 else BLUE[min(len(BLUE) - 1, int(sc * (len(BLUE) - 1)))]
            ink = "#ffffff" if sc >= 0.7 else "#0b0b0b"
            o.append(f'<g><title>{esc(t)} · {esc(k)}: {sc:.2f}</title><rect x="{x + 1}" y="{y + 1}" width="{cell_w - 2:.1f}" height="20" rx="3" fill="{fill}"/>'
                     f'<text x="{x + cell_w / 2:.1f}" y="{y + 15}" text-anchor="middle" style="fill:{ink};font-size:10px">{sc:.2f}</text></g>')
    o.append("</svg>")
    return "\n".join(o)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("paths", nargs="+")
    ap.add_argument("-o", default=str(Path(__file__).parent / "results" / "chart.svg"))
    ap.add_argument("--title", default="Small-model evals")
    a = ap.parse_args()
    Path(a.o).write_text(chart(load(a.paths), a.title), encoding="utf-8")
    print(a.o)
