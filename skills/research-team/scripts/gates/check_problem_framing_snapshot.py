#!/usr/bin/env python3
"""
Problem Framing Snapshot gate (research_preflight.md).

Check for the information needed to review a research question:
- Problem Interpretation (P)
- Principle/Derivation separation (P/D)
- A traceable line of reasoning or proposed test

Controlled by `features.problem_framing_snapshot_gate` in research_team_config.json.

Exit codes:
  0  ok, or gate disabled / not applicable
  1  fail-fast (missing/incomplete Problem Framing Snapshot)
  2  input error
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))

from md_utils import field_parts, report_sections, without_examples

try:
    from team_config import load_team_config  # type: ignore
except Exception as exc:  # pragma: no cover - import-time failure
    print(f"ERROR: failed to import team_config: {exc}", file=sys.stderr)
    raise SystemExit(2)


_REQUIRED_FIELDS = (
    "Problem sentence",
    "Inputs",
    "Outputs",
    "Scope",
    "Anti-scope",
    "Falsification / kill criteria",
)

_BANNED_SOURCE_TOKENS = (
    "not supplied", "not provided", "unknown", "none", "n/a", "未提供", "无",
    "common sense",
    "obvious",
    "task description",
    "常识",
    "显然",
    "任务描述",
)


def _is_placeholder(val: str) -> bool:
    v = val.strip(" \t*_`|").casefold()
    return (not any(c.isalnum() for c in v)
            or v.startswith(("(fill", "<your_name>", "<yyyy-mm-dd>", "<statement>"))
            or bool(re.match(r"^(?:tbd|todo|placeholder)\b", v)))


def _extract_problem_framing_section(text: str) -> str:
    text = re.sub(r"(?im)^( *#+[ \t]+Problem[ \t]+Framing[ \t]+Snapshot)[ \t]+\(required[^\n]*\)[ \t]*$", r"\1", without_examples(text))
    sections = report_sections(text, "Problem Framing Snapshot")
    return sections[0].strip() if len(sections) == 1 else ""


def _framing_issues(section: str) -> list[str]:
    fields = {}
    field = ""
    for line in section.splitlines():
        label, value = field_parts(line)
        if label:
            field = label
            fields.setdefault(label, []).append(value)
        elif field and line.startswith((" ", "\t")) and line.strip() and not fields[field][-1]:
            fields[field][-1] = line.strip()
        else:
            field = ""
    issues = []
    for name in _REQUIRED_FIELDS:
        values = fields.get(name.lower(), [])
        if len(values) != 1 or _is_placeholder(values[0]):
            issues.append(f"Supply one concrete value for '{name}'.")
    principles = [v for k, values in fields.items() if re.fullmatch(r"p\d+", k) for v in values]
    if not principles:
        issues.append("State a principle and identify its source.")
    for value in principles:
        parts = re.split(r"(?i)(?:^|[\s|])[*_`]*(?:source|来源)[*_`]*\s*[:：][*_`]*", value, maxsplit=1)
        source = parts[1].split("|", 1)[0].strip() if len(parts) == 2 else ""
        if _is_placeholder(parts[0]) or _is_placeholder(source) or source.casefold() in _BANNED_SOURCE_TOKENS:
            issues.append("Each principle needs a statement and an identifiable source.")
    steps = [v for k, values in fields.items() if re.fullmatch(r"d\d+", k) for v in values if v]
    if not steps or any(_is_placeholder(step) for step in steps):
        issues.append("Give the actual reasoning or proposed test in D1 and any further steps needed.")
    return issues


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--notes", type=Path, required=True, help="Path to research_contract.md (used to locate project root).")
    args = ap.parse_args()

    if not args.notes.exists():
        print(f"ERROR: notes not found: {args.notes}")
        return 2

    try:
        cfg = load_team_config(args.notes if args.notes.is_file() else Path.cwd())
    except Exception as exc:
        print(f"ERROR: failed to load research_team_config: {exc}")
        return 2

    if not cfg.feature_enabled("problem_framing_snapshot_gate", default=False):
        print("[skip] problem framing snapshot gate disabled by research_team_config")
        return 0

    root = (cfg.path.parent if cfg.path is not None else (args.notes.parent if args.notes.is_file() else args.notes)).resolve()
    prework_cfg = cfg.data.get("prework", {}) if isinstance(cfg.data.get("prework", {}), dict) else {}
    prework_rel = str(prework_cfg.get("notes_path", "research_preflight.md")).strip() or "research_preflight.md"
    prework = (root / prework_rel).resolve()

    try:
        prework.relative_to(root)
    except Exception:
        print("[fail] problem framing snapshot gate failed")
        print(f"[error] prework.notes_path must be inside project root: {prework}")
        return 1

    if not prework.is_file():
        print("[fail] problem framing snapshot gate failed")
        print(f"[error] Missing prework file: {prework}")
        print("[fix] Create research_preflight.md (scaffold) and add '## Problem Framing Snapshot' section.")
        return 1

    text = prework.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    section = _extract_problem_framing_section(text)
    if not section:
        print("[fail] problem framing snapshot gate failed")
        print(f"[error] Missing, empty or repeated section in {prework}: '## Problem Framing Snapshot'")
        print("[fix] Add the Problem Framing Snapshot block to research_preflight.md (see template).")
        return 1

    issues = _framing_issues(section)
    if issues:
        print("[fail] problem framing snapshot gate failed")
        print(f"[error] {prework} is missing required Problem Framing Snapshot content:")
        for it in issues[:20]:
            print(f"- {it}")
        if len(issues) > 20:
            print(f"- ... ({len(issues)-20} more)")
        print("[fix] Fill research_preflight.md '## Problem Framing Snapshot' fields with concrete content or explicit pointers to research_plan.md sections.")
        return 1

    print("[ok] framing fields present. Review the cited principles, reasoning and falsification test in context.")
    print(f"- root: {root}")
    print(f"- research_preflight.md: {prework}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
