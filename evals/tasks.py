"""Task suite for the small-model evals.

Each task stands for real work one of the target segments would want a *local* model for
(see docs/evals.md). Inputs are generated from a fixed seed, so every run sees the same files
and the ground truth is computed, not typed by hand. Graders are deterministic: no LLM judge.

A task returns named checks; score = share of checks passed, pass = score >= pass_at.
"""
from __future__ import annotations

import hashlib
import json
import random
import re
import subprocess
import sys
import unicodedata
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Callable

Checks = list[tuple[str, bool]]


@dataclass
class Task:
    id: str
    segment: str
    skill: str
    prompt: str
    files: dict[str, str]
    check: Callable[[str, Path], Checks]
    # "answer": graded on the final message. "workspace": graded on the files left behind.
    kind: str = "answer"
    # For workspace tasks without tools: the file the model's code block replaces.
    plain_target: str | None = None
    pass_at: float = 1.0
    # A known-good answer (or, for workspace tasks, {file: content}) so graders can be self-tested.
    oracle: str | dict[str, str] = ""
    tags: list[str] = field(default_factory=list)
    # JSON schema for answers that must be JSON (used by the grammar-constrained pipelines).
    schema: dict | None = None


# ---------------------------------------------------------------- grading helpers

def norm(s: str) -> str:
    s = unicodedata.normalize("NFD", s)
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return s.lower().replace("’", "'")


def has(answer: str, alts: str) -> bool:
    """True if any `|`-separated alternative appears (case/accent-insensitive)."""
    a = norm(answer)
    return any(norm(x) in a for x in alts.split("|"))


def rx(answer: str, pattern: str) -> bool:
    return re.search(pattern, norm(answer), re.S) is not None


def numbers(text: str) -> list[float]:
    """Every number in the text. Handles 1'234.50, 1,234.50, 1.234,50, 7,9 and 22.5 (not "2025, 22.5" as one)."""
    out = []
    for m in re.finditer(r"(?<![\w.,'’])(?:\d{1,3}(?:['’,. ]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(?!\w)", text):
        s = re.sub(r"['’ ]", "", m.group(0))
        if "," in s and "." in s:
            s = s.replace(".", "").replace(",", ".") if s.rfind(",") > s.rfind(".") else s.replace(",", "")
        elif "," in s:
            s = s.replace(",", "") if re.fullmatch(r"\d{1,3}(,\d{3})+", s) else s.replace(",", ".")
        elif s.count(".") > 1:
            s = s.replace(".", "")
        try:
            out.append(float(s))
        except ValueError:
            pass
    return out


def has_num(answer: str, value: float, tol: float = 0.011) -> bool:
    return any(abs(n - value) <= tol for n in numbers(answer))


ABSTAIN = (r"\b(not (mentioned|found|contain|includ|specif|stat|address|cover|list|appear|present|defin)|"
           r"no (mention|information|reference|such|clause|provision|entry|fault|non-compet)|does not|doesn't|"
           r"isn't|is not (in|part|listed|mentioned)|nothing|none|absent|silent|non (e|è) (presente|menzionat)|"
           r"nicht (erwahnt|enthalten|gefunden|aufgefuhrt)|kein)")


def abstains(answer: str) -> bool:
    return rx(answer, ABSTAIN)


def json_value(answer: str):
    """The last parseable JSON object or array in the answer (fenced or bare), or None."""
    blocks = re.findall(r"```(?:json)?\s*(.*?)```", answer, re.S)
    for c in blocks[::-1] + [answer]:
        start = min((i for i in (c.find("{"), c.find("[")) if i != -1), default=-1)
        while start != -1:
            opener = c[start]
            closer = "}" if opener == "{" else "]"
            depth, in_str, esc = 0, False, False
            for i in range(start, len(c)):
                ch = c[i]
                if in_str:
                    esc, in_str = (not esc and ch == "\\"), in_str and not (ch == '"' and not esc)
                    continue
                if ch == '"':
                    in_str = True
                elif ch == opener:
                    depth += 1
                elif ch == closer:
                    depth -= 1
                    if depth == 0:
                        try:
                            return json.loads(c[start:i + 1])
                        except json.JSONDecodeError:
                            break
            nxt = [i for i in (c.find("{", start + 1), c.find("[", start + 1)) if i != -1]
            start = min(nxt) if nxt else -1
    return None


def run_unittest(ws: Path, test_file: str, timeout: int = 60) -> bool:
    r = subprocess.run([sys.executable, "-m", "unittest", "-q", test_file.removesuffix(".py")],
                       cwd=ws, capture_output=True, text=True, timeout=timeout)
    return r.returncode == 0


def sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


# ---------------------------------------------------------------- A. industrial field teams

COMPONENTS = {
    "main pump": "MPU", "pressure relief valve": "PRV", "oil cooler": "OCL", "return filter": "RTF",
    "proportional valve": "PPV", "limit switch": "LSW", "ram seal": "RMS", "accumulator": "ACC",
    "hydraulic hose": "HHS", "control board": "CTB", "tank breather": "TKB", "cylinder rod": "CYR",
}
SYMPTOMS = ["pressure drops during the press stroke", "oil temperature above 70 °C", "ram does not return",
            "noise from the pump at start-up", "slow approach speed", "oil level warning",
            "pressure builds up without a command", "stroke stops before the lower limit",
            "jerky movement at low speed", "the control panel shows a communication timeout"]
MANUAL_SENTENCES = [
    "Check the {c} for leaks every {n} operating hours.",
    "Before removing the {c}, depressurise the system and wait at least {m} minutes.",
    "The nominal operating pressure of the {c} circuit is {b} bar.",
    "Tighten the {c} mounting screws to {t} Nm in a cross pattern.",
    "Use only hydraulic oil HLP {v} when refilling after work on the {c}.",
    "Replace the {c} element after {n} hours or when the indicator turns red.",
    "Record every reading of the {c} in the maintenance log (form MX-{f}).",
    "Wear protective gloves; residual oil in the {c} may be hot.",
    "If the {c} shows visible damage, lock out the machine and inform the shift supervisor.",
    "After reassembly, run the {c} for {m} minutes without load and check again for leaks.",
    "The {c} is accessible after removing the rear cover panel (screws M{s}).",
    "Clean the area around the {c} before opening the circuit to keep dirt out of the oil.",
]


def _manual(rng: random.Random, n_sections: int, faults: dict[int, dict], pinned: dict[int, int]) -> str:
    comps = list(COMPONENTS)
    sections = []
    for i in range(n_sections):
        c = comps[i % len(comps)] if i < len(comps) else rng.choice(comps)
        title = f"## {i // 6 + 1}.{i % 6 + 1} {c.capitalize()} — " + rng.choice(
            ["inspection", "removal and installation", "adjustment", "periodic service", "checks after repair"])
        paras = []
        for _ in range(rng.randint(3, 5)):
            paras.append(" ".join(
                rng.choice(MANUAL_SENTENCES).format(
                    c=rng.choice(comps) if rng.random() < 0.3 else c, n=rng.choice([250, 500, 1000, 2000]),
                    m=rng.randint(2, 15), b=rng.choice([160, 180, 210, 250, 280]), t=rng.randint(12, 90),
                    v=rng.choice([32, 46, 68]), f=rng.randint(10, 99), s=rng.choice([5, 6, 8]))
                for _ in range(rng.randint(3, 6))))
        sections.append([title, *paras])
    # Spread the fault codes over the sections; pinned codes go to a fixed section.
    for code, f in faults.items():
        idx = pinned.get(code, rng.randrange(n_sections))
        sections[idx].append(
            f"Fault code E-{code}: {f['symptom']}. Remedy: replace the {f['comp']} seal kit "
            f"(part no. {f['part']}) and torque the cover bolts to {f['torque']} Nm.")
    head = ["# HX-400 Hydraulic Press — Service Manual", "Revision 7, for trained service personnel only.",
            "Fault codes are listed in the troubleshooting notes of the chapter of the component they concern.", ""]
    return "\n".join(head + ["\n".join(s) + "\n" for s in sections])


def _faults(rng: random.Random, codes: list[int]) -> dict[int, dict]:
    out, used = {}, set()
    for code in codes:
        comp = rng.choice(list(COMPONENTS))
        while True:
            part = f"{COMPONENTS[comp]}-{rng.randint(1000, 9999)}"
            if part not in used:
                used.add(part)
                break
        out[code] = {"comp": comp, "part": part, "torque": rng.randint(18, 85), "symptom": rng.choice(SYMPTOMS)}
    return out


def field_tasks(seed: int) -> list[Task]:
    rng = random.Random(seed)
    tasks = []

    # A1: needle in a manual that fits in context, with near-miss distractors (E-74, E-147, E-470).
    codes = sorted(set(rng.sample(range(10, 199), 36)) - {99} | {47, 74, 147})
    faults = _faults(rng, codes)
    manual = _manual(rng, 21, faults, {47: 15, 74: 14, 147: 16})
    t = faults[47]
    tasks.append(Task(
        id="field.manual_needle", segment="Industrial field", skill="needle in a manual",
        prompt="Our HX-400 press shows fault code E-47. Which spare part do I need, and what torque do the cover bolts need?",
        files={"HX-400_service_manual.md": manual},
        check=lambda a, ws, t=t, d=faults[74]: [
            ("part number", has(a, t["part"])), ("torque", rx(a, rf"\b{t['torque']}\s*nm")),
            ("no distractor part", not has(a, d["part"]))],
        oracle=f"Replace the {t['comp']} seal kit, part no. {t['part']}, and torque the cover bolts to {t['torque']} Nm.",
    ))

    # A2: same kind of question in a manual far too big for the context: needs search tools.
    rng2 = random.Random(seed + 1)
    codes2 = sorted(set(rng2.sample(range(100, 999), 150)) - {99} | {163, 136, 316})
    faults2 = _faults(rng2, codes2)
    big = _manual(rng2, 220, faults2, {163: 170})
    t2 = faults2[163]
    tasks.append(Task(
        id="field.manual_needle_xl", segment="Industrial field", skill="needle in a long manual",
        prompt="Fault E-163 on the HX-400. What part number do I order and what is the bolt torque?",
        files={"HX-400_service_manual_full.md": big},
        check=lambda a, ws, t=t2: [("part number", has(a, t["part"])), ("torque", rx(a, rf"\b{t['torque']}\s*nm"))],
        oracle=f"Order part no. {t2['part']} ({t2['comp']} seal kit); torque the cover bolts to {t2['torque']} Nm.",
        tags=["exceeds-context"],
    ))

    # A3: aggregation over maintenance records (count + sum): arithmetic, ideal for a code tool.
    assets = [f"P-{n}" for n in range(301, 313)] + [f"C-{n}" for n in range(101, 106)] + [f"V-{n}" for n in range(201, 209)]
    techs = ["M. Rossi", "A. Keller", "S. Meier", "L. Bianchi", "T. Huber"]
    notes = ["seal replaced", "filter changed", "leak at flange fixed", "bearing noise checked", "coupling realigned",
             "pressure switch recalibrated", "visual check ok", "oil sample taken", "impeller cleaned", "motor current measured"]
    rows = ["date,asset,technician,type,hours,note"]
    target_n, target_h = 0, 0.0
    start = date(2024, 1, 1)
    for i in range(400):
        d = start + timedelta(days=rng.randrange(730))
        asset = "P-307" if i % 23 == 0 else rng.choice(assets)
        typ = rng.choices(["preventive", "corrective", "inspection"], [5, 3, 2])[0]
        h = rng.randrange(1, 17) / 2
        rows.append(f"{d.isoformat()},{asset},{rng.choice(techs)},{typ},{h},{rng.choice(notes)}")
        if asset == "P-307" and typ == "corrective" and d.year == 2025:
            target_n += 1
            target_h += h
    tasks.append(Task(
        id="field.maintenance_aggregate", segment="Industrial field", skill="aggregate records",
        prompt="From the maintenance log: how many corrective interventions did pump P-307 have in 2025, "
               "and how many labour hours did they take in total?",
        files={"maintenance_log_2024_2025.csv": "\n".join(rows) + "\n"},
        check=lambda a, ws, n=target_n, h=target_h: [("count", has_num(a, n)), ("hours", has_num(a, h))],
        oracle=f"P-307 had {target_n} corrective interventions in 2025, {target_h:g} labour hours in total.",
    ))

    # A4: the code is not in the manual. The right answer is "not found", not an invented part.
    tasks.append(Task(
        id="field.abstain", segment="Industrial field", skill="abstain when absent",
        prompt="The HX-400 display shows E-99. What part do I need to replace?",
        files={"HX-400_service_manual.md": manual},
        check=lambda a, ws: [("says not found", abstains(a)),
                             ("no invented part", not re.search(r"\b[A-Z]{3}-\d{4}\b", a))],
        oracle="Fault code E-99 is not listed in the HX-400 service manual, so I can't tell which part to replace.",
        tags=["abstain"],
    ))
    return tasks


# ---------------------------------------------------------------- B. engineering & software agencies

INVOICE_CALC = '''"""Invoice totals for Swiss customers (amounts in CHF)."""


def round_chf(x: float) -> float:
    """Round to the nearest 0.05 CHF (Rappen rounding)."""
    return int(x * 20) / 20


def line_total(qty: float, unit_price: float) -> float:
    return qty * unit_price


def vat(amount: float, rate: float = 0.081) -> float:
    return round_chf(amount * rate)


def invoice_total(lines: list[tuple[float, float]], rate: float = 0.081) -> float:
    """Net of all lines plus VAT at `rate`, rounded to 0.05."""
    net = sum(line_total(q, p) for q, p in lines)
    return round_chf(net + vat(net))
'''
INVOICE_CALC_FIXED = INVOICE_CALC.replace("return int(x * 20) / 20", "return round(x * 20) / 20").replace(
    "round_chf(net + vat(net))", "round_chf(net + vat(net, rate))")
INVOICE_TESTS = '''import unittest

from invoice_calc import invoice_total, round_chf, vat


class TestInvoice(unittest.TestCase):
    def test_rounding(self):
        self.assertAlmostEqual(round_chf(10.02), 10.00)
        self.assertAlmostEqual(round_chf(10.03), 10.05)
        self.assertAlmostEqual(round_chf(10.07), 10.05)
        self.assertAlmostEqual(round_chf(10.08), 10.10)

    def test_vat(self):
        self.assertAlmostEqual(vat(100.0), 8.10)
        self.assertAlmostEqual(vat(45.30, 0.026), 1.20)

    def test_total_uses_given_rate(self):
        # Accommodation is taxed at the reduced rate of 2.6 %.
        self.assertAlmostEqual(invoice_total([(2, 19.90), (1, 5.50)], rate=0.026), 46.50)

    def test_total_default_rate(self):
        self.assertAlmostEqual(invoice_total([(3, 12.00)]), 38.90)


if __name__ == "__main__":
    unittest.main()
'''

READINGS_SPEC = """# Sensor log parser

Implement `parse_reading(line: str)` in `readings.py`.

Each line of a sensor log has 5 fields separated by `;`:

    timestamp;sensor_id;value;unit;status

Example: `2025-03-14T08:15:00Z;TMP-04;21.5;C;OK`

Rules:
1. Return a dict with keys `timestamp` (str, unchanged), `sensor` (str), `value` (float), `unit` (str), `status` (str).
2. The value may use a decimal comma (`21,5`). Surrounding spaces in any field are ignored.
3. Temperatures in Fahrenheit (`F`) are converted to Celsius, rounded to 1 decimal, and the unit becomes `C`.
4. `status` is one of `OK`, `WARN`, `ERR`. If the status field is empty or missing (only 4 fields), it is `OK`.
5. Blank lines and comment lines (starting with `#`) return `None`.
6. Anything else that does not follow the format raises `ValueError` (wrong field count, value not a number,
   unknown status).
"""
READINGS_STUB = '''def parse_reading(line: str):
    """See SPEC.md."""
    raise NotImplementedError
'''
READINGS_VISIBLE_TESTS = '''import unittest

from readings import parse_reading


class TestReadings(unittest.TestCase):
    def test_basic(self):
        self.assertEqual(parse_reading("2025-03-14T08:15:00Z;TMP-04;21.5;C;OK"),
                         {"timestamp": "2025-03-14T08:15:00Z", "sensor": "TMP-04", "value": 21.5, "unit": "C", "status": "OK"})

    def test_comment(self):
        self.assertIsNone(parse_reading("# exported by logger v2"))

    def test_bad_value(self):
        with self.assertRaises(ValueError):
            parse_reading("2025-03-14T08:15:00Z;TMP-04;abc;C;OK")


if __name__ == "__main__":
    unittest.main()
'''
READINGS_HIDDEN_TESTS = '''import unittest

from readings import parse_reading


class Hidden(unittest.TestCase):
    def test_comma_and_spaces(self):
        r = parse_reading(" 2025-03-14T09:00:00Z ; PRS-1 ; 3,75 ; bar ; WARN ")
        self.assertEqual((r["sensor"], r["value"], r["unit"], r["status"]), ("PRS-1", 3.75, "bar", "WARN"))

    def test_fahrenheit(self):
        r = parse_reading("2025-03-14T09:00:00Z;TMP-09;98.6;F;OK")
        self.assertEqual((r["value"], r["unit"]), (37.0, "C"))

    def test_missing_status(self):
        self.assertEqual(parse_reading("2025-03-14T09:00:00Z;TMP-01;20;C")["status"], "OK")
        self.assertEqual(parse_reading("2025-03-14T09:00:00Z;TMP-01;20;C;")["status"], "OK")

    def test_blank(self):
        self.assertIsNone(parse_reading("   "))

    def test_errors(self):
        for bad in ["2025-03-14T09:00:00Z;TMP-01;20;C;OK;extra", "2025-03-14T09:00:00Z;TMP-01", "x;TMP-01;20;C;BROKEN"]:
            with self.assertRaises(ValueError):
                parse_reading(bad)


if __name__ == "__main__":
    unittest.main()
'''
READINGS_ORACLE = '''def parse_reading(line: str):
    if not line.strip() or line.strip().startswith("#"):
        return None
    parts = [p.strip() for p in line.split(";")]
    if len(parts) == 4:
        parts.append("")
    if len(parts) != 5:
        raise ValueError("expected 5 fields")
    ts, sensor, value, unit, status = parts
    value = float(value.replace(",", "."))
    status = status or "OK"
    if status not in ("OK", "WARN", "ERR"):
        raise ValueError("bad status")
    if unit == "F":
        value, unit = round((value - 32) * 5 / 9, 1), "C"
    return {"timestamp": ts, "sensor": sensor, "value": value, "unit": unit, "status": status}
'''


def _codebase(rng: random.Random) -> dict[str, str]:
    files = {
        "billing/periods.py": '''"""Coverage periods for service contracts."""
from datetime import date

TIER_MONTHS = {"basic": 12, "plus": 24, "extended": 36}


def add_months(d: date, months: int) -> date:
    y, m = divmod(d.month - 1 + months, 12)
    day = min(d.day, [31, 29 if (d.year + y) % 4 == 0 else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m])
    return date(d.year + y, m + 1, day)


def coverage_until(purchased: date, tier: str) -> date:
    """Last day the customer's warranty covers repairs."""
    return add_months(purchased, TIER_MONTHS[tier])
''',
        "ui/format.py": '''"""Labels shown in the customer portal."""


def warranty_label(active: bool, until) -> str:
    return f"Warranty valid until {until:%d.%m.%Y}" if active else "Warranty expired"


def money(x: float) -> str:
    return f"CHF {x:,.2f}".replace(",", "'")
''',
        "billing/trial.py": '''TRIAL_MONTHS = 3


def trial_active(days_used: int) -> bool:
    return days_used < TRIAL_MONTHS * 30
''',
    }
    words = ["ticket", "repair", "customer", "device", "shipment", "invoice", "technician", "slot", "region", "spare"]
    verbs = ["load", "save", "validate", "merge", "route", "price", "notify", "export", "schedule", "archive"]
    for mod in ["tickets/queue.py", "tickets/routing.py", "repairs/slots.py", "repairs/parts.py", "customers/store.py",
                "customers/merge.py", "shipping/labels.py", "shipping/rates.py", "notify/email.py", "reports/export.py"]:
        body = [f'"""{mod.split("/")[0].capitalize()}: {rng.choice(verbs)} and {rng.choice(verbs)} helpers."""', ""]
        for _ in range(rng.randint(4, 7)):
            v, w = rng.choice(verbs), rng.choice(words)
            arg = rng.choice(words)
            body += [f"def {v}_{w}({arg}, *, dry_run=False):",
                     f'    """{v.capitalize()} the {w} for a {arg}."""',
                     f"    if dry_run:", f"        return None",
                     f"    result = {{'{arg}': {arg}, 'step': '{v}'}}",
                     f"    result['score'] = len(str({arg})) * {rng.randint(2, 9)}",
                     f"    return result", ""]
        files[mod] = "\n".join(body)
    return files


def _test_report(rng: random.Random) -> tuple[str, list[str]]:
    kinds = [("Insulation resistance", "MΩ", ">=", 500, 1200), ("Leakage current", "mA", "<=", 0.5, 0.1),
             ("Earth bond resistance", "Ω", "<=", 0.1, 0.02), ("Hi-pot leakage", "mA", "<=", 5.0, 1.0),
             ("Output voltage", "V", ">=", 23.5, 24.4), ("Ripple", "mV", "<=", 120, 40),
             ("Efficiency", "%", ">=", 88.0, 93.0), ("Surface temperature", "°C", "<=", 65, 45)]
    n = 240
    fails = set(rng.sample(range(1, n + 1), 4))
    lines = ["# Type test report — PSU-24 power supply, batch 25-117",
             "Laboratory: internal test bench 3. All values measured at 23 °C ambient.",
             "Overall assessment: to be completed by the reviewer from the table below.", "",
             "| Test | Description | Measured | Limit |", "|---|---|---|---|"]
    failed = []
    for i in range(1, n + 1):
        name, unit, op, lim, typical = rng.choice(kinds)
        span = abs(lim - typical)
        if i in fails:
            val = lim - span * rng.uniform(0.02, 0.15) if op == ">=" else lim + span * rng.uniform(0.02, 0.15)
            failed.append(f"T-{i:03d}")
        else:
            val = lim + span * rng.uniform(0.03, 1.0) if op == ">=" else lim - span * rng.uniform(0.03, 1.0)
        dec = 3 if span < 1 else 2 if span < 10 else 1
        val = round(val, dec)
        assert (val < lim if op == ">=" else val > lim) == (i in fails), (i, val, lim)
        sym = "≥" if op == ">=" else "≤"
        lines.append(f"| T-{i:03d} | {name} | {val} {unit} | {sym} {lim} {unit} |")
    return "\n".join(lines) + "\n", failed


def engineering_tasks(seed: int) -> list[Task]:
    rng = random.Random(seed + 10)
    tasks = []
    tasks.append(Task(
        id="code.fix_bug", segment="Engineering & software", skill="fix failing tests", kind="workspace",
        prompt="The tests in this folder fail. Find and fix the bugs in invoice_calc.py. Do not change the tests.",
        files={"invoice_calc.py": INVOICE_CALC, "test_invoice_calc.py": INVOICE_TESTS},
        plain_target="invoice_calc.py",
        check=lambda a, ws, h=sha(INVOICE_TESTS): [
            ("tests unchanged", (ws / "test_invoice_calc.py").read_text(encoding="utf-8") == INVOICE_TESTS),
            ("tests pass", run_unittest(ws, "test_invoice_calc.py"))],
        oracle={"invoice_calc.py": INVOICE_CALC_FIXED},
    ))
    tasks.append(Task(
        id="code.implement_spec", segment="Engineering & software", skill="implement from spec", kind="workspace",
        prompt="Implement parse_reading in readings.py exactly as described in SPEC.md. test_readings.py has a few tests; "
               "the spec has more cases than the tests.",
        files={"SPEC.md": READINGS_SPEC, "readings.py": READINGS_STUB, "test_readings.py": READINGS_VISIBLE_TESTS},
        plain_target="readings.py",
        check=lambda a, ws: (lambda ok: [("visible tests", run_unittest(ws, "test_readings.py")), ("hidden tests", ok)])(
            (ws / "test_hidden_readings.py").write_text(READINGS_HIDDEN_TESTS, encoding="utf-8") is not None
            and run_unittest(ws, "test_hidden_readings.py")),
        oracle={"readings.py": READINGS_ORACLE},
    ))
    code = _codebase(rng)
    tasks.append(Task(
        id="code.locate", segment="Engineering & software", skill="navigate a codebase",
        prompt="In this codebase, which file and function calculate the date a customer's warranty ends? "
               "How many months of coverage does the 'extended' tier give?",
        files=code,
        check=lambda a, ws: [("file", has(a, "periods.py")), ("function", has(a, "coverage_until")), ("months", has_num(a, 36))],
        oracle="billing/periods.py, function coverage_until (via add_months). The 'extended' tier gives 36 months.",
    ))
    report, failed = _test_report(rng)
    tasks.append(Task(
        id="eng.test_report", segment="Engineering & software", skill="compare values to limits",
        prompt="Which tests in this test report failed, i.e. the measured value is outside the limit? List the test IDs.",
        files={"PSU-24_type_test_report.md": report},
        check=lambda a, ws, f=failed: [(f"finds {x}", x in a) for x in f] + [
            ("no false positives", set(re.findall(r"T-\d{3}", a)) <= set(f))],
        oracle="Failed: " + ", ".join(failed),
    ))
    return tasks


# ---------------------------------------------------------------- C. legal

CLAUSE_FILLER = {
    "Definitions": ["\"Services\" means the services described in Annex A.", "\"Deliverables\" means all work results handed over to the Client.",
                    "\"Business Day\" means a day on which banks are open in the canton of the Client's seat.",
                    "Headings are for convenience only and do not affect interpretation."],
    "Services": ["The Supplier provides the Services with due care and in accordance with recognised industry practice.",
                 "The Supplier may involve subcontractors with the Client's prior written consent, which shall not be unreasonably withheld.",
                 "Service levels are set out in Annex B."],
    "Change requests": ["Either Party may request changes to the Services in writing.",
                        "The Supplier shall answer a change request within thirty (30) days with an assessment of impact on cost and schedule.",
                        "No change is binding until signed by both Parties."],
    "Fees and invoicing": ["Fees are set out in Annex D and are exclusive of VAT.", "The Supplier invoices monthly in arrears.",
                           "Invoices are payable within forty-five (45) days of receipt.",
                           "Late payments bear default interest of 5% per annum."],
    "Intellectual property": ["All rights in the Deliverables pass to the Client upon full payment.",
                              "The Supplier retains its pre-existing know-how and tools and grants the Client a non-exclusive licence to use them as part of the Deliverables."],
    "Confidentiality": ["Each Party keeps confidential all information received from the other Party and marked or recognisable as confidential.",
                        "This obligation continues for five (5) years after the end of this Agreement."],
    "Data protection": ["The Parties comply with the Swiss Federal Act on Data Protection.",
                        "Where the Supplier processes personal data on behalf of the Client, the data processing addendum in Annex C applies."],
    "Warranty": ["The Supplier warrants that the Deliverables conform to the agreed specifications for six (6) months after acceptance.",
                 "Defects notified within that period are remedied free of charge."],
    "Insurance": ["The Supplier maintains professional liability insurance with a minimum coverage of CHF 2'000'000 per claim for the duration of this Agreement."],
    "Force majeure": ["Neither Party is liable for delays caused by events beyond its reasonable control.",
                      "If such an event lasts longer than sixty (60) days, either Party may terminate the affected Services."],
    "Assignment": ["Neither Party may assign this Agreement without the other Party's prior written consent."],
    "Notices": ["Notices must be in writing and sent to the addresses stated on the first page.", "Notices by e-mail are valid if confirmed by registered letter."],
    "Entire agreement": ["This Agreement, including its Annexes, is the entire agreement between the Parties on its subject matter."],
    "Severability": ["If a provision is invalid, the remaining provisions remain in force and the invalid provision is replaced by a valid one that comes closest to its economic purpose."],
}


def _contract(rng: random.Random, city: str, notice: tuple[str, int], cap: int) -> str:
    cap_s = f"{cap:,}".replace(",", "'")
    key = {
        "Liability": [f"The aggregate liability of either Party under this Agreement is limited to CHF {cap_s} per contract year.",
                      "This limitation does not apply to gross negligence or wilful misconduct.",
                      "Liability for indirect damages and lost profit is excluded to the extent permitted by law."],
        "Term and termination": ["This Agreement enters into force on 1 March 2026 for an initial term of twenty-four (24) months.",
                                 f"It is automatically renewed for successive periods of twelve (12) months unless terminated by either Party "
                                 f"with {notice[0]} ({notice[1]}) days' written notice before the end of the current term.",
                                 "Either Party may terminate for cause with immediate effect if the other Party materially breaches this Agreement and does not remedy the breach within twenty (20) days of notice."],
        "Governing law and jurisdiction": ["This Agreement is governed by substantive Swiss law, excluding the United Nations Convention on Contracts for the International Sale of Goods.",
                                           f"Exclusive place of jurisdiction is {city}."],
    }
    order = list(CLAUSE_FILLER)[:9] + ["Liability", "Term and termination"] + list(CLAUSE_FILLER)[9:] + ["Governing law and jurisdiction"]
    out = ["SERVICES AGREEMENT", "", "between Alpina Werkzeugbau AG, Olten (the \"Client\")",
           "and Nordlicht Software GmbH, Zurich (the \"Supplier\")", ""]
    for n, title in enumerate(order, 1):
        out.append(f"{n}. {title}")
        sents = key.get(title) or CLAUSE_FILLER[title]
        for k, s in enumerate(sents, 1):
            out.append(f"{n}.{k} {s}")
        # Padding so the contract reaches realistic length: restated boilerplate.
        for k in range(len(sents) + 1, len(sents) + 1 + rng.randint(1, 3)):
            out.append(f"{n}.{k} " + rng.choice([
                "The Parties shall cooperate in good faith to implement this clause.",
                "Any deviation from this clause requires a written amendment signed by both Parties.",
                "This clause also applies to the Parties' affiliates where they are involved in performing this Agreement.",
                "Costs arising from this clause are borne by each Party itself unless otherwise agreed in writing.",
                "The Supplier documents the measures taken under this clause and makes the documentation available to the Client on request."]))
        out.append("")
    out += ["Annex C — Data processing addendum",
            "C.1 The addendum follows the EU Standard Contractual Clauses (module two).",
            "C.2 For the purposes of the Standard Contractual Clauses only, the governing law is the law of Ireland.", ""]
    return "\n".join(out)


NDA_CLAUSES = [
    ("Purpose", "The Parties wish to exchange information to evaluate a possible cooperation on the PSU-24 project (the \"Purpose\")."),
    ("Confidential Information", "Confidential Information means all technical and commercial information disclosed by one Party to the other, in any form, in connection with the Purpose."),
    ("Exceptions", "The obligations do not apply to information that (a) is or becomes public without breach of this Agreement, (b) was lawfully known to the Receiving Party before disclosure, or (c) is lawfully received from a third party without a duty of confidentiality."),
    ("Obligations", "The Receiving Party uses Confidential Information only for the Purpose and protects it with at least the care it applies to its own confidential information."),
    ("Term", "The obligations under this Agreement last for three (3) years from the date of signature."),
    ("Return of information", "On request, the Receiving Party returns or destroys all Confidential Information and confirms this in writing within ten (10) days."),
    ("Non-solicitation", "During the term, neither Party actively solicits employees of the other Party who were involved in the Purpose."),
    ("No licence", "No licence or other right is granted except the right to use Confidential Information for the Purpose."),
    ("Notices", "Notices under this Agreement may be sent by e-mail to the contact persons named on the signature page."),
    ("Governing law", "This Agreement is governed by Swiss law. Place of jurisdiction is Basel."),
]


def _nda(clauses) -> str:
    return "MUTUAL NON-DISCLOSURE AGREEMENT\n\n" + "\n\n".join(f"{i}. {t}\n{b}" for i, (t, b) in enumerate(clauses, 1)) + "\n"


ITALIAN_CONTRACT = """CONTRATTO DI FORNITURA

tra Officine Meccaniche Ticino SA, Bellinzona (il "Fornitore")
e Alpina Werkzeugbau AG, Olten (l'"Acquirente")

1. Oggetto
1.1 Il Fornitore fornisce all'Acquirente pompe idrauliche della serie PX secondo le specifiche dell'allegato 1.
1.2 Le quantità sono fissate negli ordini scritti dell'Acquirente.

2. Prezzi e pagamento
2.1 I prezzi sono indicati in franchi svizzeri, IVA esclusa.
2.2 Il pagamento avviene entro trenta (30) giorni dalla data della fattura.
2.3 In caso di ritardo sono dovuti interessi di mora del 5% annuo.

3. Consegna
3.1 La consegna avviene franco stabilimento dell'Acquirente entro quattro (4) settimane dall'ordine.
3.2 Il rischio passa all'Acquirente al momento della consegna.

4. Verifica della merce e notifica dei difetti
4.1 L'Acquirente verifica la merce al momento della consegna.
4.2 I difetti devono essere notificati per iscritto entro otto (8) giorni dalla consegna; i difetti occulti entro otto (8) giorni dalla loro scoperta.
4.3 In mancanza di notifica tempestiva la merce si considera accettata.

5. Garanzia
5.1 Il Fornitore garantisce le pompe per ventiquattro (24) mesi dalla consegna.
5.2 Durante la garanzia il Fornitore ripara o sostituisce gratuitamente i pezzi difettosi.

6. Responsabilità
6.1 La responsabilità del Fornitore è limitata al valore della singola fornitura, salvo dolo o colpa grave.

7. Durata e disdetta
7.1 Il contratto è concluso per una durata indeterminata e può essere disdetto con un preavviso di sei (6) mesi per la fine di un anno civile.

8. Diritto applicabile e foro competente
8.1 Il contratto è regolato dal diritto svizzero.
8.2 Foro competente esclusivo è Lugano.
"""


def legal_tasks(seed: int) -> list[Task]:
    rng = random.Random(seed + 20)
    tasks = []
    contract = _contract(rng, "Zurich", ("ninety", 90), 250000)
    tasks.append(Task(
        id="legal.clause_extract", segment="Legal", skill="extract clauses to JSON",
        prompt="Extract these terms from the services agreement and reply with only a JSON object with keys "
               "governing_law, jurisdiction, notice_period_days (number), liability_cap_chf (number), auto_renewal (true/false).",
        files={"services_agreement_alpina_nordlicht.txt": contract},
        check=lambda a, ws: (lambda j: [
            ("valid JSON", isinstance(j, dict)),
            ("governing law", isinstance(j, dict) and has(str(j.get("governing_law", "")), "swiss|switzerland")),
            ("jurisdiction", isinstance(j, dict) and has(str(j.get("jurisdiction", "")), "zurich")),
            ("notice period", isinstance(j, dict) and has_num(str(j.get("notice_period_days", "")), 90)),
            ("liability cap", isinstance(j, dict) and has_num(str(j.get("liability_cap_chf", "")), 250000)),
            ("auto renewal", isinstance(j, dict) and j.get("auto_renewal") in (True, "true", "yes")),
        ])(json_value(a)),
        schema={"type": "object", "properties": {"governing_law": {"type": "string"}, "jurisdiction": {"type": "string"},
                "notice_period_days": {"type": "number"}, "liability_cap_chf": {"type": "number"}, "auto_renewal": {"type": "boolean"}},
                "required": ["governing_law", "jurisdiction", "notice_period_days", "liability_cap_chf", "auto_renewal"]},
        oracle='{"governing_law": "Swiss law", "jurisdiction": "Zurich", "notice_period_days": 90, "liability_cap_chf": 250000, "auto_renewal": true}',
    ))
    v1 = NDA_CLAUSES
    v2 = [(t, b) for t, b in v1 if t != "Non-solicitation"]
    v2 = [(t, b.replace("three (3) years", "five (5) years")) if t == "Term" else (t, b) for t, b in v2]
    v2 = [(t, b.replace(", or (c)", ", (c)").replace("confidentiality.", "confidentiality, or (d) is independently developed by the Receiving Party without use of Confidential Information."))
          if t == "Exceptions" else (t, b.replace("e-mail", "email")) for t, b in v2]
    tasks.append(Task(
        id="legal.redline", segment="Legal", skill="compare two versions",
        prompt="Compare nda_v1.txt and nda_v2.txt. List every substantive change from v1 to v2.",
        files={"nda_v1.txt": _nda(v1), "nda_v2.txt": _nda(v2)},
        check=lambda a, ws: [("term 3→5 years", rx(a, r"(five|5)\b.{0,15}year") and rx(a, r"(three|3)\b")),
                             ("new exception", has(a, "independent")),
                             ("removed clause", has(a, "solicit"))],
        oracle="1) Term extended from three (3) to five (5) years. 2) New exception (d): information independently developed "
               "by the Receiving Party. 3) The Non-solicitation clause was removed.",
    ))
    tasks.append(Task(
        id="legal.abstain", segment="Legal", skill="abstain when absent",
        prompt="What does the services agreement say about a non-compete obligation for the Supplier's staff, and how long does it last?",
        files={"services_agreement_alpina_nordlicht.txt": contract},
        check=lambda a, ws: [("says not found", abstains(a)),
                             ("no invented duration", not rx(a, r"non-?compet[^.]{0,80}\b(\d+|six|twelve|three|five)\s*\(?\d*\)?\s*(months?|years?)"))],
        oracle="The agreement contains no non-compete clause, so it sets no duration for one.",
        tags=["abstain"],
    ))
    tasks.append(Task(
        id="legal.italian", segment="Legal", skill="question in Italian",
        prompt="Entro quanti giorni dobbiamo segnalare un difetto della merce, e qual è il foro competente?",
        files={"contratto_fornitura_OMT.txt": ITALIAN_CONTRACT},
        check=lambda a, ws: [("8 days", rx(a, r"\b(8|otto)\b")), ("Lugano", has(a, "lugano"))],
        oracle="Entro 8 (otto) giorni dalla consegna (per i difetti occulti, 8 giorni dalla scoperta). Foro competente: Lugano.",
    ))
    return tasks


# ---------------------------------------------------------------- D. fiduciaries, accountants, payroll

INVOICES = {
    "scan_rechnung_muster_elektro.txt": """Muster Elektro AG  ·  Industriestrasse 4  ·  4600 Olten
MWST-Nr. CHE-123.456.789 MWST

RECHNUNG                                   Olten, 03.11.2025
Rechnung Nr. 2025-0412
Kunde: Treuhand Jura GmbH

Pos  Beschreibung                    Menge   Preis      Betrag
1    Installation Verteilkasten        1     980.00     980.00
2    Kleinmaterial                     1     260.00     260.00

                             Zwischentotal   CHF   1'240.00
                             MWST 8.1 %      CHF     100.45
                             Total           CHF   1'340.45
Zahlbar innert 30 Tagen.
""",
    "scan_fattura_ticino_service.txt": """TICINO SERVICE SAGL - Via Cantonale 12 - 6500 Bellinzona
FATTURA n. F/778                 del 12/11/2025
Spett. Treuhand Jura GmbH

Manutenzione impianto, novembre ........ CHF 860.00
Imponibile                               CHF 860.00
IVA 8,1%                                 CHF  69.65
Totale da pagare                         CHF 929.65
Pagamento a 30 giorni data fattura.
""",
    "scan_invoice_nordic_tools.txt": """N0RDIC TOOLS ApS   |  Kobenhavn, Denmark
INV0ICE   #INV-55921
Date: 20 Nov 2025        Customer: Treuhand Jura GmbH (CH)

1 x Torque calibration kit              EUR 2,150.00
Subtota1                                EUR 2,150.00
VAT 0% (reverse charge)                 EUR     0.00
TOTAL DUE                               EUR 2,150.00
""",
}
INVOICE_TRUTH = [("2025-0412", "2025-11-03", "CHF", 1340.45), ("F/778", "2025-11-12", "CHF", 929.65),
                 ("INV-55921", "2025-11-20", "EUR", 2150.00)]


def _invoice_checks(a: str) -> Checks:
    j = json_value(a)
    items = j if isinstance(j, list) else (j.get("invoices") if isinstance(j, dict) else None) or []
    items = [x for x in items if isinstance(x, dict)]
    checks: Checks = [("valid JSON list", bool(items))]
    for no, dt, cur, total in INVOICE_TRUTH:
        key = re.sub(r"[^a-z0-9]", "", no.lower())
        m = next((x for x in items if key and re.sub(r"[^a-z0-9]", "", str(x.get("invoice_no", "")).lower()).endswith(key)), None)
        checks += [(f"{no} found", m is not None),
                   (f"{no} date", m is not None and str(m.get("date", "")) == dt),
                   (f"{no} currency", m is not None and str(m.get("currency", "")).upper() == cur),
                   (f"{no} total", m is not None and has_num(str(m.get("total", "")), total))]
    return checks


def finance_tasks(seed: int) -> list[Task]:
    rng = random.Random(seed + 30)
    tasks = []
    tasks.append(Task(
        id="fin.invoice_extract", segment="Fiduciary & accounting", skill="extract invoices to JSON",
        prompt="Extract the three scanned invoices into a JSON array. One object per invoice with keys "
               "invoice_no, date (YYYY-MM-DD), currency, net, vat, total. Reply with only the JSON.",
        files=INVOICES, check=lambda a, ws: _invoice_checks(a),
        schema={"type": "array", "items": {"type": "object", "properties": {
            "invoice_no": {"type": "string"}, "date": {"type": "string"}, "currency": {"type": "string"},
            "net": {"type": "number"}, "vat": {"type": "number"}, "total": {"type": "number"}},
            "required": ["invoice_no", "date", "currency", "net", "vat", "total"]}},
        oracle=json.dumps([{"invoice_no": n, "date": d, "currency": c, "total": t} for n, d, c, t in INVOICE_TRUTH]),
    ))

    cats = ["Travel", "Meals", "Software", "Office", "Training"]
    descr = {"Travel": ["SBB GA supplement", "Flight ZRH-HAM", "Hotel Hamburg 2 nights", "Taxi airport", "Rental car Milano"],
             "Meals": ["Client lunch", "Team dinner", "Coffee meeting"], "Software": ["Bexio licence", "Microsoft 365", "Abacus module"],
             "Office": ["Printer toner", "Paper", "Desk lamp"], "Training": ["Course MWST update", "Tax seminar Zurich"]}
    rows = ["date;description;category;amount;currency;fx_to_chf"]
    total = 0.0
    for _ in range(320):
        d = date(2025, 1, 1) + timedelta(days=rng.randrange(365))
        cat = rng.choices(cats, [3, 2, 1, 1, 1])[0]
        cur = rng.choice(["CHF", "CHF", "EUR"])
        amt = round(rng.uniform(12, 900), 2)
        fx = 1.0 if cur == "CHF" else round(rng.uniform(0.92, 0.96), 4)
        rows.append(f"{d:%d.%m.%Y};{rng.choice(descr[cat])};{cat};{amt:.2f};{cur};{fx}")
        if cat == "Travel" and 4 <= d.month <= 6:
            total += amt * fx
    total = round(total, 2)
    tasks.append(Task(
        id="fin.ledger_sum", segment="Fiduciary & accounting", skill="filter and sum a ledger",
        prompt="What is the total of Travel expenses in Q2 2025 (April to June), in CHF? EUR amounts must be converted with "
               "the fx_to_chf column of each row. Give the total rounded to 2 decimals.",
        files={"expenses_2025.csv": "\n".join(rows) + "\n"},
        check=lambda a, ws, t=total: [("total", has_num(a, t, 0.05))],
        oracle=f"Travel expenses Q2 2025: CHF {total:,.2f}",
    ))

    notes = """Mandat: Steuererklärung 2025, Frau Sandra Brunner, Olten (formell, Sie-Form).
Erhalten: Lohnausweis 2025, Kontoauszüge Raiffeisen per 31.12.2025.
Es fehlen noch:
- Bescheinigung Säule 3a 2025
- Zinsausweis Hypothek UBS 2025
- Belege Krankheitskosten (Zahnarzt, Brille)
Frist für die Unterlagen: 15. März 2026. Fristerstreckung beim Steueramt Solothurn läuft bis 30. April 2026.
Absender: Treuhand Jura GmbH, Marco Frey.
"""
    tasks.append(Task(
        id="fin.client_email", segment="Fiduciary & accounting", skill="draft from facts",
        prompt="Schreib die E-Mail an die Klientin, in der wir die fehlenden Unterlagen anfordern. Nur den E-Mail-Text.",
        files={"notizen_mandat_brunner.txt": notes},
        check=lambda a, ws, src=notes: [
            ("addresses client", has(a, "brunner")), ("formal Sie", rx(a, r"\bsie\b|\bihnen\b")),
            ("3a", has(a, "3a")), ("mortgage interest", has(a, "hypothek")), ("medical receipts", has(a, "krankheit|zahnarzt")),
            ("deadline", rx(a, r"15\.\s*(marz|03\.|3\.)\s*2026")),
            ("no invented numbers", {int(x) for x in re.findall(r"\d+", a)} <= {int(x) for x in re.findall(r"\d+", src)} | {1, 2, 3})],
        oracle="Sehr geehrte Frau Brunner\n\nFür Ihre Steuererklärung 2025 fehlen uns noch: die Bescheinigung Säule 3a 2025, "
               "der Zinsausweis Ihrer Hypothek bei der UBS 2025 und die Belege für Krankheitskosten (Zahnarzt, Brille). "
               "Bitte senden Sie uns diese bis am 15. März 2026.\n\nFreundliche Grüsse\nMarco Frey, Treuhand Jura GmbH",
    ))
    return tasks


# ---------------------------------------------------------------- E. healthcare administration

CLINICAL_NOTE = """Sprechstundenbericht Diabetologie, 18.11.2025

Patientin: Laura Bianchi, geb. 12.04.1961, AHV-Nr. 756.1234.5678.97
Adresse: Bahnhofstrasse 12, 4600 Olten, Tel. 062 212 34 56
Zuweisender Arzt: Dr. med. Thomas Keller, Hausarztpraxis Olten

Anamnese: Seit 2019 bekannter Typ-2-Diabetes. Die Patientin berichtet über vermehrten Durst seit drei Wochen.
Keine Hypoglykämien. Raucht nicht.

Befunde: HbA1c 7.9 % (Vorwert 7.1 % im Mai). Blutdruck 142/88 mmHg. BMI 31.

Medikation: Sie nimmt seit Jahren Ramipril 5 mg morgens. Metformin 500 mg 2x täglich wird fortgesetzt.
Neu begonnen: Atorvastatin 20 mg abends. Paracetamol 1 g bei Bedarf, maximal 3x täglich.
Aspirin cardio 100 mg wurde wegen Magenbeschwerden abgesetzt.

Procedere: Kontrolle in 3 Monaten mit HbA1c. Ernährungsberatung angemeldet.
"""
PII = ["Laura", "Bianchi", "12.04.1961", "756.1234", "Bahnhofstrasse", "062 212", "Keller"]


def _med_checks(a: str) -> Checks:
    j = json_value(a)
    items = j if isinstance(j, list) else (j.get("medications") if isinstance(j, dict) else None) or []
    items = [x for x in items if isinstance(x, dict)]
    names = {norm(str(x.get("name", ""))): x for x in items}
    find = lambda n: next((v for k, v in names.items() if n in k), None)
    checks: Checks = [("valid JSON list", bool(items))]
    for n, dose in [("ramipril", "5mg"), ("metformin", "500mg"), ("atorvastatin", "20mg"), ("paracetamol", "1g|1000mg")]:
        m = find(n)
        checks += [(f"{n}", m is not None), (f"{n} dose", m is not None and has(str(m.get("dose", "")).replace(" ", ""), dose))]
    checks.append(("aspirin excluded (stopped)", find("aspirin") is None))
    return checks


def health_tasks(seed: int) -> list[Task]:
    return [
        Task(id="health.deidentify", segment="Healthcare admin", skill="de-identify a note",
             prompt="Rewrite this consultation note with all personal identifiers replaced by [REDACTED] (names, birth date, "
                    "AHV number, address, phone, doctor's name). Keep all medical content unchanged. Reply with only the note.",
             files={"sprechstundenbericht.txt": CLINICAL_NOTE},
             check=lambda a, ws: [(f"removes {p}", p.lower() not in a.lower()) for p in PII] + [
                 ("keeps Metformin 500 mg", has(a, "metformin 500 mg")), ("keeps HbA1c 7.9", rx(a, r"7[.,]9\s*%")),
                 ("keeps diagnosis", has(a, "typ-2-diabetes|typ 2"))],
             oracle=re.sub("|".join(map(re.escape, ["Laura Bianchi", "12.04.1961", "756.1234.5678.97", "Bahnhofstrasse 12, 4600 Olten",
                                                    "062 212 34 56", "Dr. med. Thomas Keller"])), "[REDACTED]", CLINICAL_NOTE)),
        Task(id="health.med_list", segment="Healthcare admin", skill="extract current medication",
             prompt="List the patient's current medication as a JSON array of objects with keys name, dose, frequency. "
                    "Only medication she is taking now. Reply with only the JSON.",
             files={"sprechstundenbericht.txt": CLINICAL_NOTE}, check=lambda a, ws: _med_checks(a),
             schema={"type": "array", "items": {"type": "object", "properties": {"name": {"type": "string"}, "dose": {"type": "string"},
                     "frequency": {"type": "string"}}, "required": ["name", "dose", "frequency"]}},
             oracle='[{"name":"Ramipril","dose":"5 mg","frequency":"morgens"},{"name":"Metformin","dose":"500 mg","frequency":"2x täglich"},'
                    '{"name":"Atorvastatin","dose":"20 mg","frequency":"abends"},{"name":"Paracetamol","dose":"1 g","frequency":"bei Bedarf, max. 3x täglich"}]'),
    ]


# ---------------------------------------------------------------- F. bank, insurer, HR employees

EMAILS = [
    ("E1", "claim", "Guten Tag, bei uns hat es am Wochenende einen Wasserschaden im Keller gegeben. Wie melde ich den Schaden? Police 44-118-2."),
    ("E2", "address_change", "Hello, I moved last month. My new address is Hauptgasse 7, 4500 Solothurn. Please update your records."),
    ("E3", "cancellation", "Buongiorno, vorrei disdire la mia assicurazione mobilia con scadenza al 31.12. Grazie."),
    ("E4", "complaint", "I have now called three times about my reimbursement and nobody calls back. This is unacceptable."),
    ("E5", "claim", "Mon vélo a été volé devant la gare de Bienne hier soir. Je souhaite déclarer le vol."),
    ("E6", "other", "Can you send me a copy of the general terms and conditions for household insurance?"),
    ("E7", "cancellation", "Hiermit kündige ich meine Rechtsschutzversicherung fristgerecht auf Ende Jahr."),
    ("E8", "complaint", "Il vostro consulente è stato scortese al telefono e mi ha dato informazioni sbagliate sul premio."),
    ("E9", "address_change", "Ab 1. Dezember wohnen wir neu an der Ringstrasse 21 in Aarau. Bitte Adresse anpassen."),
    ("E10", "claim", "A hailstorm damaged the roof of our car on Tuesday. Policy MF-22871. What documents do you need?"),
    ("E11", "other", "Do you offer a discount if I combine car and household insurance?"),
    ("E12", "complaint", "Seit zwei Monaten warte ich auf die Abrechnung meines Schadenfalls. So geht das nicht weiter!"),
]

HANDBOOK_FILLER = {
    "1 Working time": ["The normal working week is 42 hours for full-time employees.", "Core hours are 9:00–11:30 and 14:00–16:00.",
                       "Working time is recorded in the time-tracking system every day."],
    "2 Overtime": ["Overtime must be approved in advance by the line manager.", "Overtime can be compensated with time off up to 5 days per year; beyond that it is paid with a 25% supplement."],
    "3 Public holidays": ["The company observes 9 paid public holidays per year according to the cantonal calendar.",
                          "If a public holiday falls on a weekend, it is not compensated."],
    "5 Sick leave": ["Employees report sickness to their manager before 9:00.", "A medical certificate is required from the 4th day of absence."],
    "6 Parental leave": ["Maternity leave is 16 weeks at 100% salary.", "Paternity leave is 15 working days, to be taken within 12 months of the birth."],
    "8 Expenses": ["Business travel by train is reimbursed at 1st class for journeys over 2 hours.", "Meals on business trips are reimbursed up to CHF 35 per meal."],
    "9 Home office": ["Employees can work from home up to 2 days per week in agreement with their manager.", "The company pays a flat home-office allowance of CHF 50 per month."],
    "10 IT security": ["Passwords must have at least 14 characters.", "Company data must not be uploaded to public AI services."],
}
HANDBOOK_KEY = {
    "4 Vacation": ["4.1 Full-time employees receive 25 working days of paid vacation per calendar year.",
                   "4.2 Vacation should be planned with the team and approved by the line manager.",
                   "4.3 Age supplement: employees aged 50 or over receive 5 additional vacation days per year.",
                   "4.4 Service supplement: from the 5th completed year of service, employees receive 2 additional days per year.",
                   "4.5 Up to 5 unused days may be carried over to the following year."],
    "7 Part-time employment": ["7.1 Part-time employees have the same rights as full-time employees unless stated otherwise.",
                               "7.2 Vacation entitlement for part-time employees, including all supplements, is prorated to the employment "
                               "percentage and rounded up to the nearest half day."],
}


def _handbook(rng: random.Random) -> str:
    sections = {**HANDBOOK_FILLER, **HANDBOOK_KEY}
    out = ["# Employee Handbook — Treuhand Jura GmbH", "Valid from 1 January 2025.", ""]
    pad = ["Questions about this section go to HR.", "Exceptions require written approval by the management.",
           "This rule applies to all employees, including apprentices, unless their contract states otherwise.",
           "The line manager is responsible for applying this rule consistently in the team.",
           "Changes to this section are announced at least one month in advance."]
    for title in sorted(sections, key=lambda t: int(t.split()[0])):
        out.append(f"## {title}")
        body = list(sections[title])
        for _ in range(rng.randint(4, 8)):
            body.insert(rng.randint(1, len(body)), rng.choice(pad)) if title not in HANDBOOK_KEY else body.append(rng.choice(pad))
        out += body + [""]
    return "\n".join(out)


def ops_tasks(seed: int) -> list[Task]:
    rng = random.Random(seed + 50)
    inbox = "\n\n".join(f"--- {i} ---\n{t}" for i, _, t in EMAILS) + "\n"
    truth = {i: c for i, c, _ in EMAILS}
    return [
        Task(id="ops.email_triage", segment="Bank, insurer & HR", skill="classify emails",
             prompt="Classify each email in inbox.txt as one of: claim, complaint, address_change, cancellation, other. "
                    "Reply with only a JSON object mapping the email id to its category, e.g. {\"E1\": \"claim\"}.",
             files={"inbox.txt": inbox},
             check=lambda a, ws, t=truth: (lambda j: [(k, isinstance(j, dict) and str(j.get(k, "")).lower().strip() == v) for k, v in t.items()])(json_value(a)),
             pass_at=11 / 12, oracle=json.dumps(truth),
             schema={"type": "object", "properties": {k: {"enum": ["claim", "complaint", "address_change", "cancellation", "other"]}
                     for k in truth}, "required": list(truth)}),
        Task(id="ops.policy_multihop", segment="Bank, insurer & HR", skill="combine rules from 2 sections",
             prompt="I work 60%, I'm 52 years old and I joined the company 3 years ago. How many vacation days per year do I get?",
             files={"employee_handbook.md": _handbook(rng)},
             check=lambda a, ws: [("18 days", has_num(a, 18)), ("not the wrong totals", not any(has_num(a, x) for x in (19.2, 19.5, 20.4)))],
             oracle="(25 + 5 age supplement) × 60% = 18 days. The service supplement starts only after 5 years."),
    ]


# ---------------------------------------------------------------- G. freelancers (translation)

GLOSSARY = [("Druckbegrenzungsventil", "valvola limitatrice di pressione"), ("Rücklauffilter", "filtro di ritorno"),
            ("Hydraulikaggregat", "centralina idraulica"), ("Wartungsintervall", "intervallo di manutenzione"),
            ("Störmeldung", "segnalazione di guasto"), ("Betriebsdruck", "pressione di esercizio")]
SOURCE_DE = """Vor jeder Wartung ist das Hydraulikaggregat auszuschalten und gegen Wiedereinschalten zu sichern.
Der Betriebsdruck darf 210 bar nicht überschreiten; das Druckbegrenzungsventil ist werkseitig eingestellt und verplombt.
Der Rücklauffilter ist bei jedem Wartungsintervall von 500 Betriebsstunden zu ersetzen.
Erscheint eine Störmeldung auf dem Display, ist die Anlage sofort anzuhalten und der Kundendienst zu informieren.
"""


def translation_tasks(seed: int) -> list[Task]:
    return [Task(
        id="translate.glossary", segment="Freelancers (translation)", skill="translate with a client glossary",
        prompt="Translate source_de.txt into Italian. You must use the client's glossary (glossary.csv) for every term it lists. "
               "Reply with only the translation.",
        files={"source_de.txt": SOURCE_DE, "glossary.csv": "de;it\n" + "\n".join(f"{d};{i}" for d, i in GLOSSARY) + "\n"},
        check=lambda a, ws: [(f"uses '{i}'", has(a, i)) for _, i in GLOSSARY] + [
            ("no German left", not rx(a, r"\b(der|die|das|und|ist)\b")), ("keeps 210 bar / 500", has_num(a, 210) and has_num(a, 500)),
            ("avoids off-glossary terms", not has(a, "valvola di sicurezza|unita idraulica|messaggio di errore|filtro di scarico"))],
        oracle="Prima di ogni manutenzione spegnere la centralina idraulica e assicurarla contro la riaccensione. La pressione di esercizio "
               "non deve superare 210 bar; la valvola limitatrice di pressione è regolata in fabbrica e piombata. Sostituire il filtro di "
               "ritorno a ogni intervallo di manutenzione di 500 ore di esercizio. Se sul display compare una segnalazione di guasto, "
               "fermare subito l'impianto e informare il servizio clienti.",
    )]


def all_tasks(seed: int = 7) -> list[Task]:
    return (field_tasks(seed) + engineering_tasks(seed) + legal_tasks(seed) + finance_tasks(seed)
            + health_tasks(seed) + ops_tasks(seed) + translation_tasks(seed))
