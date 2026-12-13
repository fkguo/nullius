#!/usr/bin/env python3
"""
Deterministic convergence gate for the LaTeX draft cycle (A/B/Leader).

Convergence criterion (strict):
- Every report declares:
  - Verdict: ready for review cycle
  - No blocking issues. A supplied count must agree with the evidence.

Exit codes:
  0  converged
  1  not converged (needs revision / blocking issues present)
  2  input/parse error (missing files or contract violations)
"""

from __future__ import annotations

import argparse
import datetime as _dt
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))

from md_utils import (
    BLOCKING_HEADINGS, VERDICT_HEADINGS, field_parts, no_blockers, report_field_values, report_sections,
    report_verdict, reviewer_text,
)
from convergence_schema import (
    build_gate_meta,
    default_member_status,
    emit_convergence_result,
    validate_convergence_result,
)
from team_config import get_language_tokens, load_team_config  # type: ignore


def _utc_now() -> str:
    return _dt.datetime.utcnow().replace(microsecond=0).isoformat() + "Z"


def _one_section(text: str, *names: str) -> str:
    matches = report_sections(text, *names)
    return matches[0].strip("\r\n") if len(matches) == 1 else ""


def _count_list_items(section: str) -> int | None:
    lines = [line.expandtabs(4) for line in section.splitlines() if line.strip()]
    if len(lines) == 1 and no_blockers(re.sub(r"^([-*+]|\d+[.)])\s+", "", lines[0].strip())):
        return 0
    items = [re.match(r"^( *)(?:[-*+]|\d+[.)])\s+(\S.*)", line) for line in lines]
    # Prose or unfilled text cannot silently count as zero blockers.
    if not items or not items[0] or len(items[0][1]) > 3:
        return None
    indent = len(items[0][1])
    if any(not m and len(line) - len(line.lstrip()) <= indent for line, m in zip(lines, items)):
        return None
    return sum(1 for m in items if m and len(m[1]) <= indent)


def _extract_list_like(section_text: str) -> str:
    lines: list[str] = []
    for ln in (section_text or "").splitlines():
        s = ln.rstrip()
        if s.strip().startswith(("-", "*")) or re.match(r"^\s*\d+\.\s+", s):
            lines.append(s)
    return "\n".join(lines).strip() if lines else section_text.strip()


def _rel_link(from_dir: Path, target: Path) -> str:
    rel = os.path.relpath(target.resolve(), start=from_dir.resolve()).replace(os.sep, "/")
    if not rel.startswith("."):
        rel = "./" + rel
    return rel


@dataclass(frozen=True)
class DraftReportStatus:
    name: str
    path: Path
    verdict: str  # ready | needs_revision | unknown
    blocking_declared: int | None
    blocking_count: int | None
    errors: tuple[str, ...]
    blocking_section: str
    minimal_fix_list: str


def _parse_report(name: str, path: Path) -> DraftReportStatus:
    text = reviewer_text(path.read_text(encoding="utf-8", errors="replace"))
    cfg = load_team_config(path)
    _pass_tokens, _fail_tokens, ready_tokens, needs_tokens = get_language_tokens(cfg)

    verdict_sec = _one_section(text, *VERDICT_HEADINGS)
    if not verdict_sec:
        return DraftReportStatus(
            name=name,
            path=path,
            verdict="unknown",
            blocking_declared=None,
            blocking_count=None,
            errors=("missing section: ## Verdict",),
            blocking_section="",
            minimal_fix_list="",
        )

    fields = [field_parts(line) for line in verdict_sec.splitlines()]
    verdict = report_verdict(verdict_sec, (*ready_tokens, "ready for review cycle", "ready for next milestone"), needs_tokens)
    counts = [v.strip(" *_`.。") for k, v in fields if k in {"blocking count", "blocking issues count"}]
    blocking_declared = int(counts[0]) if len(counts) == 1 and counts[0].isdecimal() else None

    blocks = report_sections(text, *BLOCKING_HEADINGS)
    inline = report_field_values(text, *BLOCKING_HEADINGS)
    if not blocks:
        blocks = inline
    blocking_sec = blocks[0].strip("\r\n") if len(blocks) == 1 else ""
    minimal_sec = _one_section(text, "Minimal Fix List", "Minimal Fix List (Author Actions)")

    errors: list[str] = []
    if verdict == "unknown":
        errors.append("missing or conflicting verdict")
    if counts and blocking_declared is None:
        errors.append("missing or conflicting blocking count")
    if not blocking_sec:
        errors.append("missing section: ## Blocking ...")

    blocking_count = _count_list_items(blocking_sec) if blocking_sec else None
    if verdict == "ready" and (blocking_count or any(_count_list_items(v) != 0 for v in inline)):
        errors.append("ready verdict conflicts with stated blocking issues")
    if not counts:
        blocking_declared = blocking_count
    if blocking_sec and blocking_count is None:
        errors.append("unclear blocking issues: list the issues or state none")
    if blocking_declared is not None and blocking_count is not None and blocking_declared != blocking_count:
        errors.append(f"blocking count mismatch: declared={blocking_declared} vs bullets={blocking_count}")

    return DraftReportStatus(
        name=name,
        path=path,
        verdict=verdict,
        blocking_declared=blocking_declared,
        blocking_count=blocking_count,
        errors=tuple(errors),
        blocking_section=_extract_list_like(blocking_sec) if blocking_sec else "",
        minimal_fix_list=_extract_list_like(minimal_sec) if minimal_sec else "",
    )


def _write_log(
    out_path: Path,
    tag: str,
    statuses: tuple[DraftReportStatus, ...],
    converged: bool,
) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    base = out_path.parent
    lines: list[str] = []
    lines.append(f"# Draft Convergence Log — {tag or '(tag)'}")
    lines.append("")
    lines.append(f"Generated at (UTC): {_utc_now()}")
    lines.append("")
    lines.append(f"- Status: {'converged' if converged else 'not_converged'}")
    lines.append("")
    lines.append("## Parsed Status")
    lines.append("")
    lines.append("| Member | Verdict | Blocking issues | Report |")
    lines.append("|---|---|---:|---|")
    for st in statuses:
        v = st.verdict
        bc = st.blocking_declared if st.blocking_declared is not None else "?"
        href = _rel_link(base, st.path)
        lines.append(f"| {st.name} | {v} | {bc} | [{st.path.name}]({href}) |")
    lines.append("")

    for st in statuses:
        lines.append(f"## {st.name} — Blocking Issues")
        lines.append("")
        lines.append(st.blocking_section.strip() or "(none)")
        lines.append("")
        lines.append(f"## {st.name} — Minimal Fix List")
        lines.append("")
        lines.append(st.minimal_fix_list.strip() or "(none)")
        lines.append("")

    lines.append("## Author Response / Adjudication (fill)")
    lines.append("")
    lines.append("- Decision: revision_required | proceed")
    lines.append("- Rationale:")
    lines.append("- Minimal evidence to add (if any):")
    lines.append("- Next tag:")
    lines.append("")
    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _write_summary(
    out_path: Path,
    tag: str,
    statuses: tuple[DraftReportStatus, ...],
    converged: bool,
) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    base = out_path.parent
    lines: list[str] = []
    lines.append(f"# Draft Converged Summary — {tag or '(tag)'}")
    lines.append("")
    lines.append(f"Generated at (UTC): {_utc_now()}")
    lines.append("")
    lines.append(f"- Status: {'converged' if converged else 'not_converged'}")
    lines.append("")
    if not converged:
        lines.append("## Next Action")
        lines.append("")
        lines.append("This draft cycle is not converged. Apply the blocking fixes and rerun with a new tag (e.g., `D0-r2`).")
        lines.append("")

    lines.append("## Consolidated Minimal Fix List")
    lines.append("")
    for st in statuses:
        href = _rel_link(base, st.path)
        lines.append(f"### {st.name} ({st.path.name})")
        lines.append(f"- Report: [{st.path.name}]({href})")
        lines.append("")
        lines.append(st.minimal_fix_list.strip() or "(none)")
        lines.append("")

    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _member_key(name: str) -> str:
    lowered = name.lower()
    if lowered.startswith("member a"):
        return "member_a"
    if lowered.startswith("member b"):
        return "member_b"
    if lowered.startswith("member c"):
        return "member_c"
    return re.sub(r"[^a-z0-9]+", "_", lowered).strip("_")


def _summarize_member(st: DraftReportStatus) -> dict[str, Any]:
    return {
        "verdict": st.verdict if st.verdict in {"ready", "needs_revision"} else "unknown",
        "blocking_count": st.blocking_declared,
        "parse_ok": len(st.errors) == 0,
        "source_path": str(st.path),
        "errors": list(st.errors),
    }


def _collect_not_converged_reasons(statuses: tuple[DraftReportStatus, ...]) -> list[str]:
    reasons: list[str] = []
    for st in statuses:
        key = _member_key(st.name)
        if st.verdict != "ready":
            reasons.append(f"{key}: verdict={st.verdict}")
        declared = st.blocking_declared if st.blocking_declared is not None else -1
        if declared != 0:
            reasons.append(f"{key}: blocking_count={declared}")
    if not reasons:
        reasons.append("convergence criteria not satisfied")
    return reasons


def _emit_result_or_fallback(
    *,
    status: str,
    exit_code: int,
    reasons: list[str],
    report_status: dict[str, Any],
    meta: dict[str, Any],
    out_json: Path | None,
) -> int:
    result: dict[str, Any] = {
        "status": status,
        "exit_code": exit_code,
        "reasons": reasons,
        "report_status": report_status,
        "meta": meta,
    }
    schema_errors = validate_convergence_result(result)
    if schema_errors:
        result = {
            "status": "parse_error",
            "exit_code": 2,
            "reasons": ["schema validation failed", *schema_errors],
            "report_status": {
                k: {**v, "parse_ok": False}
                for k, v in report_status.items()
            },
            "meta": meta,
        }
        exit_code = 2
    emit_convergence_result(result, out_json=out_json)
    return exit_code


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--tag", default="", help="Draft round tag (optional, for logs).")
    p.add_argument("--member-a", type=Path, required=True, help="Draft Member A report path.")
    p.add_argument("--member-b", type=Path, required=True, help="Draft Member B report path.")
    p.add_argument("--member-c", type=Path, required=True, help="Draft Member C (leader audit) report path.")
    p.add_argument("--out-log", type=Path, default=None, help="Write a Markdown convergence log (optional).")
    p.add_argument("--out-summary", type=Path, default=None, help="Write a Markdown converged summary (optional).")
    p.add_argument("--out-json", type=Path, default=None, help="Write structured convergence JSON (optional).")
    args = p.parse_args()

    meta = build_gate_meta("draft_convergence")
    meta["tag"] = args.tag

    missing_reasons: list[str] = []
    for name, path in (("Member A", args.member_a), ("Member B", args.member_b), ("Member C", args.member_c)):
        if not path.is_file():
            missing_reasons.append(f"{name} report not found: {path}")
    if missing_reasons:
        return _emit_result_or_fallback(
            status="parse_error",
            exit_code=2,
            reasons=missing_reasons,
            report_status={
                "member_a": default_member_status(args.member_a),
                "member_b": default_member_status(args.member_b),
                "member_c": default_member_status(args.member_c),
            },
            meta=meta,
            out_json=args.out_json,
        )

    statuses = (
        _parse_report("Member A", args.member_a),
        _parse_report("Member B", args.member_b),
        _parse_report("Member C (Leader)", args.member_c),
    )

    parse_errors: list[str] = []
    for st in statuses:
        for e in st.errors:
            parse_errors.append(f"{st.name}: {e} ({st.path})")

    report_status: dict[str, Any] = {
        _member_key(st.name): _summarize_member(st)
        for st in statuses
    }

    if parse_errors:
        if args.out_log is not None:
            _write_log(args.out_log, args.tag, statuses, converged=False)
        if args.out_summary is not None:
            _write_summary(args.out_summary, args.tag, statuses, converged=False)
        return _emit_result_or_fallback(
            status="parse_error",
            exit_code=2,
            reasons=parse_errors,
            report_status=report_status,
            meta=meta,
            out_json=args.out_json,
        )

    converged = all(st.verdict == "ready" and (st.blocking_declared or 0) == 0 for st in statuses)

    if args.out_log is not None:
        _write_log(args.out_log, args.tag, statuses, converged=converged)
    if args.out_summary is not None:
        _write_summary(args.out_summary, args.tag, statuses, converged=converged)

    if converged:
        return _emit_result_or_fallback(
            status="converged",
            exit_code=0,
            reasons=[],
            report_status=report_status,
            meta=meta,
            out_json=args.out_json,
        )
    return _emit_result_or_fallback(
        status="not_converged",
        exit_code=1,
        reasons=_collect_not_converged_reasons(statuses),
        report_status=report_status,
        meta=meta,
        out_json=args.out_json,
    )


if __name__ == "__main__":
    raise SystemExit(main())
