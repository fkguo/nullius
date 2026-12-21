#!/usr/bin/env python3
"""
Check whether two team-member reports (Member A + Member B) have converged.

Exit codes:
  0  Converged (both pass derivation+computation and verdict is ready)
  1  Not converged (any mismatch/fail/needs revision/unknown)
  3  Leader early stop (>=2 CHALLENGED step verdicts from verifier) [leader mode only]

This is intentionally heuristic but deterministic, based on the enforced
output contract in the system prompts:
- "Comparison: match/mismatch" in packet reviews
- "Comparison: unavailable" and "Blind results" in formal blind reports
- Reproduction Summary table rows: pass/fail
- Verdict: ready for next milestone / needs revision
- Step verdict: CONFIRMED/CHALLENGED/UNVERIFIABLE [leader/asymmetric modes]
"""

from __future__ import annotations

import argparse
import json
import os
import hashlib
import subprocess
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, List, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))

from md_utils import (
    BLOCKING_HEADINGS, VERDICT_HEADINGS as _VERDICT_HEADINGS, field_parts, finding_items, no_blockers,
    report_field_values, report_sections, report_verdict, reviewer_text, step_spans,
)
from convergence_schema import (
    build_gate_meta,
    default_member_status,
    emit_convergence_result,
    validate_convergence_result,
)
from team_config import get_language_tokens, load_strict_team_config, review_config_identity, TeamConfig  # type: ignore
from reproduction_comparison import current_inputs

# Controlled vocabulary for nontriviality reasons
NONTRIVIALITY_REASONS = frozenset({
    "INDEPENDENT_PATH",
    "STABILITY_CONVERGENCE",
    "ERROR_BUDGET",
    "INVARIANT_LIMIT",
    "SCHEME_CONVENTION",
    "STATISTICAL_STABILITY",
    "ALT_TOOLCHAIN",
})


@dataclass(frozen=True)
class ReportStatus:
    path: Path
    derivation: str  # pass/fail/unknown
    computation: str  # pass/fail/unknown
    verdict: str  # ready/needs_revision/unknown
    sweep_semantics: str  # pass/fail/unknown
    # --- RT-01 additions ---
    step_verdicts: List[Tuple[str, str]] = field(default_factory=list)
    has_independent_derivation: bool = False
    nontriviality_validated: bool = False  # True if NONTRIVIAL + all required fields present
    # Severity-graded convergence: counts surfaced for the coordinator.
    blocking_count: int | None = None  # parsed from the Verdict "Blocking issues" line
    minor_issues_count: int = 0  # list items under "## Minor Issues"
    source_sha256: str = ""
    sweep_declared: bool = False


def _normalize_pass_fail(token: str, pass_tokens: tuple[str, ...], fail_tokens: tuple[str, ...]) -> str:
    t = token.strip().lower()
    if t in pass_tokens:
        return "pass"
    if t in fail_tokens:
        return "fail"
    return "unknown"


def _sections(text: str, *headings: str) -> list[str]:
    """Collect every matching heading, including repeated or empty ones."""
    return report_sections(reviewer_text(text), *headings)


def _extract_section(text: str, heading: str) -> str:
    sections = _sections(text, heading)
    return sections[0] if sections else ""


def _field_values(section: str, label: str) -> list[str]:
    # Keep the answer on the same line. A missing value must not borrow the next field.
    values = [v for k, v in map(field_parts, section.splitlines()) if k == label.casefold()]
    return [v.strip(" \t*_`✓✔✅").lower() for v in values]


def _parse_pass_fail_from_table(text: str, row_name: str, pass_tokens: tuple[str, ...],
                                fail_tokens: tuple[str, ...]) -> str | None:
    """A missing row allows a standalone comparison. An ambiguous row never does."""
    cells = re.findall(rf"^[ \t]*\|?[ \t*_\x60]*{re.escape(row_name)}[ \t*_\x60]*\|([^|\n]*)",
                       text, re.IGNORECASE | re.MULTILINE)
    if not cells:
        return None
    if len(cells) != 1:
        return "unknown"
    return _normalize_pass_fail(cells[0].strip(" \t*_`✓✔✅"), pass_tokens, fail_tokens)


def _outcome_values(section: str, label: str) -> list[str]:
    return [" ".join(v.strip(" \t*_`✓✔✅").casefold().split())
            for v in report_field_values(section, label, paragraph=True)]


def _reports_failure(value: str) -> bool:
    # A qualified success can still say that a required check failed.
    value = re.sub(r"\b(?:no|zero|0) (?:required )?(?:(?:checks?|tests?|points?) failed|failed (?:checks?|tests?|points?)|failures?)\b"
                   r"|\b(?:did|does) not fail\b", "", value)
    return bool(re.search(r"\bfail(?:s|ed|ures?)?\b(?![ -]modes?\b)|\b(?:no|not)\s+(?:a\s+)?pass(?:ed)?\b"
                          r"|[未不]\s*(?:通过|合格)|失败", value))


def _contrary_result(value: str) -> bool:
    value = re.sub(r"\bno mismatch(?:es)?\b", "", value)
    return _reports_failure(value) or bool(re.search(r"\bmismatch(?:es)?\b|\b(?:no|not)\s+(?:a\s+)?match\b|不匹配", value))


def _parse_comparison(section_text: str) -> str | None:
    # An explicit contrary finding in this replication section vetoes a
    # positive summary. Other findings are not substitutes for a comparison.
    if any(_contrary_result(finding) for finding in _outcome_values(section_text, "finding")):
        return "fail"
    values = _outcome_values(section_text, "comparison")
    if not values:
        return None
    if len(values) != 1:
        return "unknown"
    if re.fullmatch(r"no mismatch(?:es)?(?: (?:found|observed|detected))?[.。]?", values[0]):
        return "pass"
    value = values[0]
    if _contrary_result(value):
        return "fail"
    # Some decorated reports repeat the label in the value.
    if re.match(r"^(?:comparison:\**\s*)?match\b", value):
        return "pass"
    return "unknown"


def _replication_status(text: str, heading: str, pass_tokens: tuple[str, ...], fail_tokens: tuple[str, ...],
                        *, blind: bool = False) -> str:
    sections = _sections(text, heading)
    summaries = _sections(text, "Reproduction Summary")
    if len(sections) > 1 or len(summaries) > 1:
        return "unknown"
    table = _parse_pass_fail_from_table(text, heading, pass_tokens, fail_tokens)
    # Preserve duplicate/failing rows anywhere, but only the summary can
    # supply a positive row when no standalone comparison is present.
    if table == "pass" and (not summaries or not _parse_pass_fail_from_table(summaries[0], heading, pass_tokens, fail_tokens)):
        table = None
    body = _parse_comparison(sections[0]) if sections else None
    # In blind reports the summary evaluates the member's own work. It can
    # never supply a candidate comparison. Keep negative findings binding.
    if (blind and body == "unknown"
            and _outcome_values(sections[0], "comparison") == ["unavailable"]):
        return table or "unknown"
    checks = [status for status in (table, body) if status is not None]
    if "fail" in checks:
        return "fail"
    return "pass" if checks and all(status == "pass" for status in checks) else "unknown"


def _parse_verdict(text: str, ready_tokens: tuple[str, ...], needs_tokens: tuple[str, ...]) -> str:
    """Read one explicit verdict, without matching mentions in explanations or blockers."""
    sections = _sections(text, *_VERDICT_HEADINGS)
    if len(sections) != 1:
        return "unknown"
    return report_verdict(sections[0], (*ready_tokens, "ready for next milestone"), needs_tokens)


def _parse_sweep_semantics(text: str) -> str | None:
    """None means no applicable answer. A failure in either template copy blocks."""
    outcomes = []
    for section in _sections(text, "Sweep Semantics / Parameter Dependence"):
        for value in _outcome_values(section, "consistency verdict"):
            if re.fullmatch(r"\{?pass\s*/\s*fail\}?", value):
                outcomes.append(False)
            elif _reports_failure(value):
                return "fail"
            elif value and not re.match(r"(?:n/a|not applicable|不适用)(?:$|[ .。:：—])", value):
                outcomes.append(bool(re.match(r"pass\b|通过|合格", value)))
    if not outcomes:
        return None
    return "pass" if all(outcomes) else "unknown"


# ---------------------------------------------------------------------------
# Step verdicts parsing (leader/asymmetric modes)
# ---------------------------------------------------------------------------

def _parse_step_verdicts(text: str) -> list[tuple[str, str]]:
    """One verdict per numbered step. A second answer cannot mask a challenge."""
    results = []
    seen = set()
    lines = text.splitlines(keepends=True)
    for index, name, start, end in step_spans(text):
        body = "".join(lines[start:end])
        values = _field_values(body, "Step verdict")
        if not values:
            continue
        verdicts = re.findall(r"\b(?:confirmed|challenged|unverifiable)\b", values[0])
        unique = index not in seen and len(values) == len(verdicts) == 1 and values[0].startswith(verdicts[0])
        results.append((f"Step {index}: {name.strip()}", verdicts[0].upper() if unique else "UNKNOWN"))
        seen.add(index)
    return results


def _has_independent_derivation(text: str) -> bool:
    """Check if report contains a non-empty ## Independent Derivation section."""
    sec = _extract_section(text, "Independent Derivation")
    return bool(sec.strip())


# ---------------------------------------------------------------------------
# Nontriviality validation
# ---------------------------------------------------------------------------

def _validate_nontriviality(text: str) -> bool:
    """Validate that a NONTRIVIAL classification has required supporting fields.

    Returns True if:
      - Triviality classification is NONTRIVIAL AND
      - Falsification pathway is present and non-empty AND
      - Failure mode targeted is present and non-empty AND
      - Nontriviality reason is present and matches the controlled vocabulary

    If classification is TRIVIAL or absent, returns False (no downgrade needed).
    """
    comp_sec = _extract_section(text, "Computation Replication")
    if not comp_sec:
        return False

    if _field_values(comp_sec, "Triviality classification") != ["nontrivial"]:
        return False
    for label in ("Falsification pathway", "Failure mode targeted", "Evidence pointer"):
        answers = _field_values(comp_sec, label)
        if len(answers) != 1 or _is_unfilled_placeholder(answers[0]) or not any(c.isalnum() for c in answers[0]):
            return False
    return _parse_nontriviality_reason(text) is not None


def _parse_nontriviality_reason(text: str) -> str | None:
    comp_sec = _extract_section(text, "Computation Replication")
    values = _field_values(comp_sec, "Nontriviality reason")
    if len(values) != 1:
        return None
    raw = values[0].upper()
    # Check controlled vocabulary
    if raw in NONTRIVIALITY_REASONS:
        return raw
    # Check OTHER:* pattern (require non-empty suffix)
    if raw.startswith("OTHER:") and raw[6:].strip():
        return raw
    return None


# ---------------------------------------------------------------------------
# Report parsing
# ---------------------------------------------------------------------------

def _is_unfilled_placeholder(value: str) -> bool:
    """A template hint like "[list or \"none\"]" or "<...>" left unfilled."""
    v = value.strip()
    return bool(re.fullmatch(r"<.*>", v)) or "list or" in v.lower()


def _parse_blocking_count(text: str) -> int | None:
    """Parse the Verdict section's "Blocking issues:" line.

    "none" (with or without emphasis) parses as 0. An unfilled template
    placeholder or a missing line yields None (unknown) — never a fabricated
    zero; the parse-error collector rejects a ready verdict whose blocking
    count is unknown.
    """
    if any(finding_items(text, name) for name in (*BLOCKING_HEADINGS, "Major Gaps")):
        return 1
    if len(_sections(text, *_VERDICT_HEADINGS)) != 1:
        return None
    # Do not discard a contradictory field elsewhere in the report.
    matches = report_field_values(reviewer_text(text), *BLOCKING_HEADINGS)
    if len(matches) != 1:
        return None
    raw_value = matches[0].strip()
    # An unfilled template placeholder is UNKNOWN, never zero — a zero
    # here would silently launder an unfilled report into "no blockers".
    if re.fullmatch(r"\[.*\]", raw_value) or _is_unfilled_placeholder(raw_value):
        return None
    value = re.sub(r"^(?:[-*+]|\d+[.)])\s+", "", raw_value).lower()
    # Styling never cancels a qualification. Only an explicitly separate
    # non-blocking annotation may follow a no-issues statement.
    value = re.sub(r"[*_`]+", "", value).strip()
    if no_blockers(value):
        return 0
    if not value:
        return None
    # A non-"none" value is one-or-more findings; count separators
    # conservatively (semicolons), floor 1.
    return max(1, value.count(";") + 1)


def _parse_report(path: Path, cfg: TeamConfig | None = None) -> ReportStatus:
    raw = path.read_bytes()
    text = reviewer_text(raw.decode("utf-8"))

    cfg = cfg if cfg is not None else load_strict_team_config(path)
    pass_tokens, fail_tokens, ready_tokens, needs_tokens = get_language_tokens(cfg)

    blind = cfg.data.get("review_access_mode") == "full_access"
    derivation = _replication_status(text, "Derivation Replication", pass_tokens, fail_tokens, blind=blind)
    computation = _replication_status(text, "Computation Replication", pass_tokens, fail_tokens, blind=blind)
    verdict = _parse_verdict(text, ready_tokens, needs_tokens)
    sweep_semantics = _parse_sweep_semantics(text)

    step_verdicts = _parse_step_verdicts(text)
    if len(_field_values(text, "Step verdict")) > len(step_verdicts):
        step_verdicts.append(("Unassigned step verdict", "UNKNOWN"))
    has_indep = _has_independent_derivation(text)
    nontriviality_ok = _validate_nontriviality(text)
    blocking_count = _parse_blocking_count(text)
    minor_issues_count = len(finding_items(text, "Minor Issues"))

    return ReportStatus(
        path=path,
        derivation=derivation,
        computation=computation,
        verdict=verdict,
        sweep_semantics=sweep_semantics or "unknown",
        sweep_declared=sweep_semantics is not None,
        step_verdicts=step_verdicts,
        has_independent_derivation=has_indep,
        nontriviality_validated=nontriviality_ok,
        blocking_count=blocking_count,
        minor_issues_count=minor_issues_count,
        source_sha256=hashlib.sha256(raw).hexdigest(),
    )


# ---------------------------------------------------------------------------
# Convergence checks (mode-dispatched)
# ---------------------------------------------------------------------------

def _is_converged(status: ReportStatus, *, require_sweep: bool = True) -> bool:
    """Check if a single report meets convergence criteria.

    Args:
        require_sweep: If True (default), sweep_semantics must be "pass".
            If False, an absent or inapplicable sweep is allowed. Supplied
            results must still be unambiguous and successful.
    """
    base = (
        status.derivation == "pass"
        and status.computation == "pass"
        and status.verdict == "ready"
        and status.blocking_count == 0
    )
    if require_sweep or status.sweep_declared:
        return base and status.sweep_semantics == "pass"
    # theory milestones: unknown sweep does not block, but explicit fail still blocks
    return base and status.sweep_semantics != "fail"


def _check_peer(a: ReportStatus, b: ReportStatus, require_sweep: bool) -> int:
    """Peer mode: both members must independently converge."""
    if _is_converged(a, require_sweep=require_sweep) and _is_converged(b, require_sweep=require_sweep):
        return 0
    return 1


def _check_leader(a: ReportStatus, b: ReportStatus, require_sweep: bool) -> int:
    """Leader mode: A is leader, B is verifier with step-level verdicts.

    Returns:
        0: converged
        1: not converged
        3: early stop (>=2 CHALLENGED from verifier)
    """
    # Check for early stop: >=2 CHALLENGED from verifier (member B)
    challenged_count = sum(1 for _, v in b.step_verdicts if v == "CHALLENGED")
    if challenged_count >= 2:
        return 3

    # Both must converge on standard criteria
    if _is_converged(a, require_sweep=require_sweep) and _is_converged(b, require_sweep=require_sweep):
        return 0
    return 1


def _check_asymmetric(a: ReportStatus, b: ReportStatus, require_sweep: bool) -> int:
    """Asymmetric mode: B must have ## Independent Derivation section.

    Returns:
        0: converged
        1: not converged
    """
    # Member B must have independent derivation section
    if not b.has_independent_derivation:
        return 1

    if _is_converged(a, require_sweep=require_sweep) and _is_converged(b, require_sweep=require_sweep):
        return 0
    return 1


def check_convergence(a: ReportStatus, b: ReportStatus, mode: str, require_sweep: bool) -> int:
    """Top-level dispatch by workflow mode."""
    if mode == "peer":
        return _check_peer(a, b, require_sweep)
    elif mode == "leader":
        return _check_leader(a, b, require_sweep)
    elif mode == "asymmetric":
        return _check_asymmetric(a, b, require_sweep)
    else:
        # Unknown mode: fallback to peer
        return _check_peer(a, b, require_sweep)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _collect_parse_errors(status: ReportStatus, member: str, require_sweep: bool) -> list[str]:
    errors: list[str] = []
    if any(v == "UNKNOWN" for _, v in status.step_verdicts):
        errors.append(f"{member}: duplicate or ambiguous step verdict")
    if status.derivation == "unknown":
        errors.append(f"{member}: failed to parse derivation replication status")
    if status.computation == "unknown":
        errors.append(f"{member}: failed to parse computation replication status")
    if status.verdict == "unknown":
        errors.append(f"{member}: failed to parse verdict section/value")
    if status.verdict == "ready" and status.blocking_count is None:
        errors.append(
            f"{member}: verdict is ready but the Blocking issues line is missing, "
            "duplicated, or still carries the unfilled template placeholder — an "
            "unknown blocking count cannot converge"
        )
    if status.verdict == "ready" and (status.blocking_count or 0) > 0:
        errors.append(
            f"{member}: verdict is ready but the Blocking issues line lists "
            f"{status.blocking_count} item(s) — a self-contradictory report cannot "
            "converge (blocking findings force needs revision)"
        )
    if (require_sweep or status.sweep_declared) and status.sweep_semantics == "unknown":
        errors.append(f"{member}: failed to parse sweep semantics consistency verdict")
    return errors


def _summarize_member(status: ReportStatus, parse_errors: list[str]) -> dict[str, Any]:
    challenged = sum(1 for _, verdict in status.step_verdicts if verdict == "CHALLENGED")
    confirmed = sum(1 for _, verdict in status.step_verdicts if verdict == "CONFIRMED")
    unverifiable = sum(1 for _, verdict in status.step_verdicts if verdict == "UNVERIFIABLE")
    return {
        "verdict": status.verdict if status.verdict in {"ready", "needs_revision"} else "unknown",
        "blocking_count": status.blocking_count,
        "minor_issues_count": status.minor_issues_count,
        "parse_ok": len(parse_errors) == 0,
        "derivation": status.derivation,
        "computation": status.computation,
        "sweep_semantics": status.sweep_semantics,
        "challenged_steps": challenged,
        "confirmed_steps": confirmed,
        "unverifiable_steps": unverifiable,
        "independent_derivation": status.has_independent_derivation,
        "nontriviality_validated": status.nontriviality_validated,
        "source_path": str(status.path),
        "source_sha256": status.source_sha256,
        "errors": parse_errors,
    }


def _collect_not_converged_reasons(a: ReportStatus, b: ReportStatus, mode: str, require_sweep: bool) -> list[str]:
    reasons: list[str] = []
    for member, status in (("member_a", a), ("member_b", b)):
        if status.derivation != "pass":
            reasons.append(f"{member}: derivation={status.derivation}")
        if status.computation != "pass":
            reasons.append(f"{member}: computation={status.computation}")
        if status.verdict != "ready":
            reasons.append(f"{member}: verdict={status.verdict}")
        if require_sweep and status.sweep_semantics != "pass":
            reasons.append(f"{member}: sweep_semantics={status.sweep_semantics}")
        if not require_sweep and status.sweep_semantics == "fail":
            reasons.append(f"{member}: sweep_semantics=fail")
    if mode == "asymmetric" and not b.has_independent_derivation:
        reasons.append("member_b: missing non-empty ## Independent Derivation section")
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


def _sealed_comparison(args, cfg, reports: dict[str, ReportStatus]) -> dict:
    """Open the candidate only after validating both actual producer reports."""
    from member_evidence import validate_original_transport

    root = args.project_root.resolve()
    materials, transports, report_refs = {}, [], {}
    for member, report in reports.items():
        path = getattr(args, f"{member}_evidence")
        evidence = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(evidence, dict):
            raise ValueError("missing original member evidence")
        original = validate_original_transport(evidence, root)
        transport = evidence["original_transport"]
        ref = transport["stages"]["final"]["output"]
        if (evidence.get("member_id") != member or evidence.get("mode") != "full_access"
                or report.path.resolve() not in {(root / relative).resolve() for relative in original["report_paths"]}
                or report.source_sha256 != ref["sha256"]
                or hashlib.sha256(report.path.read_bytes()).hexdigest() != ref["sha256"]):
            raise ValueError("consumer report is not the original executed member report")
        transports.append(transport)
        materials[member] = original["material"]
        report_refs[member] = ref
    plan, question = current_inputs(root, cfg.data.get("independent_reproduction", {}), transports)
    if any(not material["final.system"].endswith(plan.instructions()) for material in materials.values()):
        raise ValueError("member system lacks original frozen comparison criteria")
    result = plan.compare({member: material["final.output"] for member, material in materials.items()})
    return {**result, "question": question, "reports": report_refs}


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--member-a", type=Path, required=True, help="Member A report path (md/txt).")
    p.add_argument("--member-b", type=Path, required=True, help="Member B report path (md/txt).")
    p.add_argument(
        "--workflow-mode",
        choices=["peer", "leader", "asymmetric"],
        default="leader",
        help="Workflow mode (default: leader).",
    )
    p.add_argument(
        "--require-sweep",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Require sweep_semantics=pass for convergence (default: True). "
             "Use --no-require-sweep for theory milestones.",
    )
    # RT-05: optional context display (does NOT change convergence logic)
    p.add_argument(
        "--phase0-landscape",
        type=Path,
        default=None,
        help="Path to Phase 0 method_landscape.md (informational display only).",
    )
    p.add_argument(
        "--phase2-responses",
        type=Path,
        default=None,
        help="Path to Phase 2 consultation responses directory (informational display only).",
    )
    p.add_argument(
        "--out-json",
        type=Path,
        default=None,
        help="Optional file path to persist the structured convergence result JSON.",
    )
    p.add_argument("--notes", type=Path)
    p.add_argument("--tag")
    p.add_argument("--project-root", type=Path)
    p.add_argument("--expected-review-config", help="Strict review configuration identity captured before dispatch.")
    p.add_argument("--member-a-evidence", type=Path)
    p.add_argument("--member-b-evidence", type=Path)
    p.add_argument("--assessor-model", default=None)
    p.add_argument("--assessor-runner", type=Path, default=None)
    p.add_argument("--assessor-timeout-secs", type=int, default=0,
                   help="Hard source-assessor deadline in seconds (0: no hard deadline).")
    p.add_argument("--assessor-context-bytes", type=int, default=None)
    p.add_argument("--assessor-context-tokens", type=int, default=200000)
    args = p.parse_args()

    mode = args.workflow_mode
    require_sweep = args.require_sweep
    base_meta = build_gate_meta("team_convergence")
    base_meta["workflow_mode"] = mode
    base_meta["require_sweep"] = require_sweep
    base_meta.update(independent_confirmations=0, confirmation_refs=[], verification_scope="report_consistency_only")

    missing_reasons: list[str] = []
    if not args.member_a.is_file():
        missing_reasons.append(f"member_a report not found: {args.member_a}")
    if not args.member_b.is_file():
        missing_reasons.append(f"member_b report not found: {args.member_b}")
    if missing_reasons:
        return _emit_result_or_fallback(
            status="parse_error",
            exit_code=2,
            reasons=missing_reasons,
            report_status={
                "member_a": default_member_status(args.member_a),
                "member_b": default_member_status(args.member_b),
            },
            meta=base_meta,
            out_json=args.out_json,
        )

    try:
        cfg = load_strict_team_config(args.notes or args.project_root or args.member_a,
                                      project_root=args.project_root)
        identity = review_config_identity(cfg)
        if args.expected_review_config is not None and args.expected_review_config != identity:
            raise ValueError("review configuration changed after dispatch")
    except (ValueError, OSError, UnicodeError, RuntimeError) as error:
        return _emit_result_or_fallback(
            status="parse_error", exit_code=2,
            reasons=[f"review configuration unavailable: {error}"],
            report_status={"member_a": default_member_status(args.member_a), "member_b": default_member_status(args.member_b)},
            meta=base_meta, out_json=args.out_json,
        )
    full_access = cfg.data.get("review_access_mode") == "full_access"
    if full_access:
        base_meta["candidate_comparison"] = {"status": "unavailable"}
    member_a = _parse_report(args.member_a, cfg)
    member_b = _parse_report(args.member_b, cfg)

    parse_errors_a = _collect_parse_errors(member_a, "member_a", require_sweep=require_sweep)
    parse_errors_b = _collect_parse_errors(member_b, "member_b", require_sweep=require_sweep)

    report_status: dict[str, Any] = {
        "member_a": _summarize_member(member_a, parse_errors_a),
        "member_b": _summarize_member(member_b, parse_errors_b),
    }
    if full_access:
        for summary in report_status.values():
            summary["blind_completion"] = "unavailable"

    parse_errors = [*parse_errors_a, *parse_errors_b]
    if parse_errors:
        return _emit_result_or_fallback(
            status="parse_error",
            exit_code=2,
            reasons=parse_errors,
            report_status=report_status,
            meta=base_meta,
            out_json=args.out_json,
        )

    rc = check_convergence(member_a, member_b, mode, require_sweep)
    independence_errors = []
    if rc == 0 and full_access:
        if not cfg.feature_enabled("independent_reproduction_gate", default=False):
            independence_errors = ["independent_reproduction_gate disabled; full_access convergence requires current independent reproduction assessment"]
        elif not all((args.notes, args.tag, args.project_root, args.member_a_evidence, args.member_b_evidence)):
            independence_errors = ["independent reproduction evidence/assessment is required; nonempty derivation prose is not confirmation"]
        else:
            from check_independent_reproduction import _safe_tag
            reports = {"member_a": member_a, "member_b": member_b}
            try:
                reproduction_result = args.project_root.resolve() / (
                    f"artifacts/runs/{_safe_tag(args.tag)}/research_team/independent_reproduction_gate.json"
                )
                comparison = _sealed_comparison(args, cfg, reports)
                base_meta["candidate_comparison"] = comparison
                for summary in report_status.values():
                    summary["blind_completion"] = "complete"
                if comparison["status"] != "match":
                    independence_errors = ["sealed blind results mismatch the frozen candidate"]
            except (KeyError, TypeError, ValueError, OSError, UnicodeError, RuntimeError) as error:
                independence_errors = [f"original member report binding unavailable: {error}"]
            # This is the cycle's sole source-assessor invocation. Persist the
            # diagnostic verdict, but accept only this subprocess's current
            # stdout/exit; a previous or project-edited JSON grants no authority.
            checked = subprocess.run([sys.executable, str(Path(__file__).with_name("check_independent_reproduction.py")),
                "--notes", str(args.notes), "--tag", args.tag, "--project-root", str(args.project_root),
                "--member-a", str(args.member_a_evidence), "--member-b", str(args.member_b_evidence),
                "--out-json", str(reproduction_result),
                *(["--assessor-model", args.assessor_model] if args.assessor_model else []),
                *(["--assessor-runner", str(args.assessor_runner)] if args.assessor_runner else []),
                "--assessor-timeout-secs", str(args.assessor_timeout_secs),
                "--assessor-context-tokens", str(args.assessor_context_tokens),
                *(["--assessor-context-bytes", str(args.assessor_context_bytes)] if args.assessor_context_bytes is not None else [])],
                env={**os.environ, "RESEARCH_TEAM_CONFIG": str(cfg.path.resolve())} if cfg.path else None,
                capture_output=True, text=True, check=False) if not independence_errors else None
            if checked and checked.stderr:
                print(checked.stderr, end="", file=sys.stderr)
            try:
                receipt = json.loads(checked.stdout) if checked else {}
            except (ValueError, TypeError):
                receipt = {}
            receipt_errors = validate_convergence_result(receipt)
            meta = receipt.get("meta", {}) if not receipt_errors else {}
            if (checked is None or checked.returncode != 0 or receipt_errors or receipt.get("status") != "converged"
                    or type(meta.get("independent_confirmations")) is not int
                    or meta["independent_confirmations"] < 2 or not meta.get("confirmation_refs")):
                independence_errors = independence_errors or ["independent reproduction assessment unavailable/rejected/stale"]
                if checked:
                    independence_errors.extend(receipt_errors or receipt.get("reasons", []))
            if checked is not None:
                try:
                    current = load_strict_team_config(args.notes, project_root=args.project_root)
                    if review_config_identity(current) != identity or _sealed_comparison(args, current, reports) != comparison:
                        raise ValueError("configuration or original comparison changed during assessment")
                except (KeyError, TypeError, ValueError, OSError, UnicodeError, RuntimeError) as error:
                    base_meta["candidate_comparison"] = {"status": "unavailable"}
                    for summary in report_status.values():
                        summary["blind_completion"] = "unavailable"
                    independence_errors.append(f"stale comparison after assessment: {error}")
                if not independence_errors:
                    base_meta["independent_confirmations"] = meta["independent_confirmations"]
                    base_meta["confirmation_refs"] = meta["confirmation_refs"]
                    base_meta["verification_scope"] = "independent_reproduction"
        if independence_errors:
            rc = 1
    if rc == 0:
        status = "converged"
        reasons = []
        pending = member_a.minor_issues_count + member_b.minor_issues_count
        if pending:
            print(
                f"[note] converged with {pending} minor issue(s) recorded across member "
                "reports; each requires an explicit disposition (fix now / named "
                "acceptance point / discard with reason) in the adjudication before "
                "results are folded — see build_adjudication_response.py",
                file=sys.stderr,
            )
    elif rc == 3:
        status = "early_stop"
        challenged = [name for name, verdict in member_b.step_verdicts if verdict == "CHALLENGED"]
        reasons = [f"member_b challenged steps: {len(challenged)}", *challenged]
    else:
        status = "not_converged"
        reasons = [*_collect_not_converged_reasons(member_a, member_b, mode=mode, require_sweep=require_sweep), *independence_errors]

    return _emit_result_or_fallback(
        status=status,
        exit_code=rc,
        reasons=reasons,
        report_status=report_status,
        meta=base_meta,
        out_json=args.out_json,
    )


if __name__ == "__main__":
    raise SystemExit(main())
