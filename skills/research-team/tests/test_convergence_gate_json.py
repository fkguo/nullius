#!/usr/bin/env python3
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parent.parent
TEAM_GATE = ROOT / "scripts" / "gates" / "check_team_convergence.py"
DRAFT_GATE = ROOT / "scripts" / "gates" / "check_draft_convergence.py"


def _run_gate(script: Path, args: list[str]) -> tuple[subprocess.CompletedProcess[str], dict]:
    proc = subprocess.run(
        [sys.executable, str(script), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    payload = json.loads(proc.stdout.strip())
    return proc, payload


def _write(path: Path, content: str) -> Path:
    path.write_text(content, encoding="utf-8")
    return path


def _team_report(
    *,
    verdict: str = "ready for next milestone",
    deriv_status: str = "pass",
    comp_status: str = "pass",
    deriv_comp: str = "match",
    comp_comp: str = "match within tolerance",
    sweep: str = "pass",
    extra: str = "",
    verdict_heading: str = "## Verdict",
) -> str:
    return f"""\
## Derivation Replication
Comparison: {deriv_comp}

## Computation Replication
Falsification pathway: independent algebraic route
Failure mode targeted: sign error in coupling
Triviality classification: NONTRIVIAL
Nontriviality reason: INDEPENDENT_PATH
Comparison: {comp_comp}

## Sweep Semantics / Parameter Dependence
Consistency verdict: {sweep}

## Reproduction Summary
| Check | Status | Notes |
|---|---|---|
| Derivation replication | {deriv_status} | ok |
| Computation replication | {comp_status} | ok |

{verdict_heading}
- {verdict}
- Blocking issues: none
{extra}
"""


def _draft_report(
    *,
    verdict: str = "ready for review cycle",
    blocking_declared_line: str = "Blocking issues count: 0",
    blocking_section: str = "(none)",
) -> str:
    return f"""\
## Verdict
Verdict: {verdict}
{blocking_declared_line}

## Blocking Issues
{blocking_section}

## Minimal Fix List
- none
"""


def test_team_gate_converged_outputs_structured_json(tmp_path: Path):
    member_a = _write(tmp_path / "a.md", _team_report())
    member_b = _write(tmp_path / "b.md", _team_report())

    proc, payload = _run_gate(
        TEAM_GATE,
        ["--member-a", str(member_a), "--member-b", str(member_b), "--workflow-mode", "leader"],
    )

    assert proc.returncode == 0
    assert payload["status"] == "converged"
    assert payload["exit_code"] == 0
    assert payload["report_status"]["member_a"]["parse_ok"] is True
    assert "Team convergence check" not in proc.stdout


@pytest.mark.parametrize("raw", [
    b'{', b'[]', b'{"review_access_mode":"full_access","review_access_mode":"packet_only"}',
    b'{"review_access_mode":NaN}', b'\xff', b'{"review_access_mode":"unknown"}',
    b'{"features":[]}', b'{"features":{"independent_reproduction_gate":"false"}}',
    b'{"independent_reproduction":[]}',
    b'{"independent_reproduction":{"kernel_modules":"kernel"}}',
    b'{"independent_reproduction":{"kernel_modules":[42]}}',
    b'{"independent_reproduction":{"requires_method_diversity":"true"}}',
    b'{"independent_reproduction":{"requires_method_diversity":1}}',
    b'{"independent_reproduction":{"method_diversity_risk":[]}}',
    b'{"independent_reproduction":{"requires_method_diversity":true}}',
    b'{"independent_reproduction":{"requires_method_diversity":true,"method_diversity_risk":"  "}}',
    b'{"logic_isolation":[]}',
    b'{"logic_isolation":{"allowed_local_import_roots":"shared_utils"}}',
    b'{"logic_isolation":{"allowed_local_import_roots":[false]}}',
])
def test_invalid_configuration_cannot_downgrade_final_confirmation(tmp_path: Path, raw: bytes):
    (tmp_path / "research_team_config.json").write_bytes(raw)
    a = _write(tmp_path / "a.md", _team_report())
    b = _write(tmp_path / "b.md", _team_report())
    proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b), "--project-root", str(tmp_path)])
    assert proc.returncode == 2
    assert payload["status"] == "parse_error"
    assert any("configuration unavailable" in reason for reason in payload["reasons"])


@pytest.mark.parametrize("slot", ["directory", "dangling", "explicit_missing"])
def test_missing_reserved_configuration_cannot_downgrade_confirmation(tmp_path: Path, monkeypatch, slot: str):
    cfg = tmp_path / "research_team_config.json"
    if slot == "directory":
        cfg.mkdir()
    elif slot == "dangling":
        cfg.symlink_to(tmp_path / "absent-config")
    else:
        monkeypatch.setenv("RESEARCH_TEAM_CONFIG", str(tmp_path / "absent-config"))
    a = _write(tmp_path / "a.md", _team_report())
    b = _write(tmp_path / "b.md", _team_report())
    proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b), "--project-root", str(tmp_path)])
    assert proc.returncode == 2
    assert payload["status"] == "parse_error"


def test_disabled_feature_does_not_waive_full_access_confirmation(tmp_path: Path):
    (tmp_path / "research_team_config.json").write_text(json.dumps({"review_access_mode": "full_access", "features": {"independent_reproduction_gate": False}}))
    a = _write(tmp_path / "a.md", _team_report())
    b = _write(tmp_path / "b.md", _team_report())
    proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b), "--project-root", str(tmp_path)])
    assert proc.returncode == 1
    assert payload["status"] == "not_converged"
    assert payload["meta"]["independent_confirmations"] == 0
    assert any("disabled" in reason and "requires" in reason for reason in payload["reasons"])


def test_notes_select_the_same_config_as_the_cycle_even_with_a_storage_root(tmp_path, monkeypatch):
    monkeypatch.delenv("RESEARCH_TEAM_CONFIG", raising=False)
    nested = tmp_path / "work"
    nested.mkdir()
    notes = _write(nested / "contract.md", "Nested contract")
    a, b = (_write(tmp_path / name, _team_report()) for name in ("a.md", "b.md"))
    args = ["--member-a", str(a), "--member-b", str(b), "--notes", str(notes)]
    full = json.dumps({"review_access_mode": "full_access", "features": {"independent_reproduction_gate": True}})
    outer = _write(tmp_path / "research_team_config.json", '{"review_access_mode":"packet_only"}')
    inner = _write(nested / "research_team_config.json", full)
    finder = ROOT / "scripts/bin/team_cycle_find_config_path.py"
    selected = subprocess.check_output([sys.executable, str(finder), "--notes", str(notes)], text=True).strip()
    assert Path(selected) == inner.resolve()
    with_root = [*args, "--project-root", str(tmp_path)]
    for argv in (args, with_root):
        proc, payload = _run_gate(TEAM_GATE, argv)
        assert proc.returncode == 1 and "independent reproduction evidence" in str(payload["reasons"])
    monkeypatch.setenv("RESEARCH_TEAM_CONFIG", str(outer))
    proc, payload = _run_gate(TEAM_GATE, with_root)
    assert proc.returncode == 0 and payload["meta"]["independent_confirmations"] == 0
    monkeypatch.delenv("RESEARCH_TEAM_CONFIG")
    inner.unlink()
    outer.write_text(full)
    proc, payload = _run_gate(TEAM_GATE, with_root)
    assert proc.returncode == 1 and "independent reproduction evidence" in str(payload["reasons"])


@pytest.mark.parametrize("report,code,reason", [
    (_team_report(deriv_comp="mismatch"), 1, "derivation=fail"),
    (_team_report(comp_comp="does not match"), 1, "computation=fail"),
    (_team_report(comp_status="fail"), 1, "computation=fail"),
    (_team_report(comp_comp="match\nComparison: mismatch"), 2, "computation"),
    (_team_report(extra="| Derivation replication | fail |"), 2, "derivation"),
    (_team_report(extra="| Computation replication | pass |"), 2, "computation"),
    (_team_report(extra="## Reproduction Summary\n| Derivation replication | pass |"), 2, "derivation"),
    (_team_report(extra="## Final Verdict\nneeds revision\nBlocking issues: unresolved"), 2, "verdict"),
    (_team_report(extra="## Verdict\nready for next milestone\nBlocking issues: none"), 2, "verdict"),
    (_team_report(verdict="not yet ready"), 2, "verdict"),
    (_team_report(verdict="未就绪"), 2, "verdict"),
    (_team_report(sweep="未通过"), 1, "sweep_semantics=fail"),
    (_team_report(sweep="not a pass"), 1, "sweep_semantics=fail"),
    (_team_report(extra="## Sweep Semantics / Parameter Dependence\nConsistency verdict: 不通过"),
     1, "sweep_semantics=fail"),
])
def test_team_reports_cannot_hide_failures_or_ambiguous_fields(tmp_path, report, code, reason):
    a = _write(tmp_path / "a.md", _team_report())
    b = _write(tmp_path / "b.md", report)
    proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b), "--no-require-sweep"])
    assert proc.returncode == code and reason in " ".join(payload["reasons"])
    assert not payload["meta"].get("confirmation_refs")


@pytest.mark.parametrize("answer,code", [
    ("match — all required checks passed", 0),
    ("match — no mismatch observed", 0),
    ("match — no failed checks", 0),
    ("No mismatch", 0),
    ("match — mismatch observed", 1),
    ("match — three of four required checks failed", 1),
    ("match\n  - Required check failed", 1),
])
def test_comparison_keeps_the_whole_answer(tmp_path, answer, code):
    a = _write(tmp_path / "a.md", _team_report(comp_comp=answer))
    b = _write(tmp_path / "b.md", _team_report())
    proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b)])
    assert proc.returncode == code
    assert payload["report_status"]["member_a"]["computation"] == ("pass" if code == 0 else "fail")


@pytest.mark.parametrize("heading,finding,code", [
    ("Reproduction Summary", "Finding: MISMATCH — input changed", 1),
    ("Reproduction Summary", "Finding: overall match; failed at one point\nComparison: match", 1),
    ("Reproduction Summary", "Comparison: match\nFinding: Tested original inputs.\nOne equation failed.", 1),
    ("Reproduction Summary", "Comparison: match\nFinding:\nOne equation failed.", 1),
    ("Reproduction Summary", "Comparison: match\nFinding:\nNo mismatch found.", 0),
    ("Reproduction Summary", "Finding: overall match; no mismatches\nComparison: match", 0),
    ("Reproduction Summary", "Finding: no discrepancy", 0),
    ("Earlier attempts", "Finding: no discrepancy", 2),
])
def test_replication_row_checks_location_and_contrary_findings(tmp_path, heading, finding, code):
    text = _team_report(deriv_status="✅ **PASS**").replace("Comparison: match\n", finding + "\n")
    a = _write(tmp_path / "a.md", text.replace("Reproduction Summary", heading))
    b = _write(tmp_path / "b.md", _team_report())
    proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b)])
    assert proc.returncode == code, payload


@pytest.mark.parametrize("heading", ["Blocking Issues (Must Fix)", "Blockers（Required）", "Blocking"])
def test_qualified_blocker_heading_does_not_hide_a_finding(tmp_path, heading):
    b = _write(tmp_path / "b.md", _team_report())
    for item in ("none", "Wrong sign in the result"):
        a = _write(tmp_path / "a.md", _team_report(extra=f"## {heading}\n- {item}"))
        proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b)])
        assert (proc.returncode == 0) == (item == "none"), payload


@pytest.mark.parametrize("sweep,optional,required", [
    ("", 0, 2),
    ("N/A", 0, 2),
    ("pass / fail", 2, 2),
    ("pass on both required points", 0, 0),
    ("PASS (0 checks failed)", 0, 0),
    ("PASS (one point fails)", 1, 1),
    ("PASS (failure on the last point)", 1, 1),
    ("pass on point 1, fail on required point 2", 1, 1),
    ("pass on point 1\n  - fail on point 2", 1, 1),
])
def test_optional_sweep_does_not_waive_supplied_failures(tmp_path, sweep, optional, required):
    a = _write(tmp_path / "a.md", _team_report(sweep=sweep))
    b = _write(tmp_path / "b.md", _team_report())
    for flag, code in [("--no-require-sweep", optional), ("--require-sweep", required)]:
        proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b), flag])
        assert proc.returncode == code, payload
        if code == 1:
            assert payload["report_status"]["member_a"]["sweep_semantics"] == "fail"


@pytest.mark.parametrize("script", [TEAM_GATE, DRAFT_GATE])
@pytest.mark.parametrize("details,code", [
    ("- Rationale: The earlier revision was not ready. It now passes.", 0),
    ("All checks pass. The manuscript is not ready for submission.", 0),
    ("  - **BLOCKING:** Wrong input. Repeat the comparison.", 2),
    ("\n   1) The required evidence is missing.", 2),
    ("- Decision: needs revision", 2),
    ("- **needs revision** — required evidence is missing", 2),
])
def test_verdict_distinguishes_details_from_adjacent_fields(tmp_path, script, details, code):
    base = (_team_report().split("## Verdict")[0] if script == TEAM_GATE else "")
    base += "## Verdict\n- **Verdict:** ready for next milestone ✅\n- **Blocking issues:** none.\n"
    a = _write(tmp_path / "a.md", base + details)
    b = _write(tmp_path / "b.md", base)
    args = ["--member-a", str(a), "--member-b", str(b)]
    if script == DRAFT_GATE:
        args.extend(["--member-c", str(_write(tmp_path / "c.md", base))])
    proc, payload = _run_gate(script, args)
    assert proc.returncode == code, payload
    assert payload["report_status"]["member_a"]["parse_ok"] == (code == 0)


@pytest.mark.parametrize("script", [TEAM_GATE, DRAFT_GATE])
def test_only_unqualified_nonblocking_notes_can_follow_none(tmp_path, script):
    text = (_team_report() if script == TEAM_GATE else "## Verdict\nVerdict: READY ✅\nBlocking issues: none")
    b = _write(tmp_path / "b.md", text)
    args = ["--member-a", str(tmp_path / "a.md"), "--member-b", str(b)]
    if script == DRAFT_GATE:
        args.extend(["--member-c", str(_write(tmp_path / "c.md", text))])
    for suffix, code in [("Non-blocking suggestions are in Minor Issues.", 0),
                         ("Non-blocking suggestions and BLOCKING errors remain.", 2)]:
        _write(tmp_path / "a.md", text.replace("issues: none", "issues: none. " + suffix))
        proc, payload = _run_gate(script, args)
        assert proc.returncode == code, payload


def test_consistent_repeated_sweep_and_standalone_comparisons_remain_usable(tmp_path):
    a = _write(tmp_path / "a.md", _team_report(
        extra="## Sweep Semantics / Parameter Dependence\nConsistency verdict: 通过"))
    b = _write(tmp_path / "b.md", _team_report().split("## Reproduction Summary")[0] +
               "## Final Verdict\nVerdict: ready for next milestone\nBlocking issues: none\n")
    proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b)])
    assert proc.returncode == 0 and payload["meta"]["verification_scope"] == "report_consistency_only"


def test_team_gate_surfaces_blocking_and_minor_counts(tmp_path: Path):
    # Severity-graded convergence: a ready report carrying Minor Issues still
    # converges, but the machine result surfaces the counts and stderr tells
    # the coordinator each finding owes an explicit disposition before fold.
    minor_section = (
        "## Minor Issues\n"
        "- fixture hardening idea beyond declared scope\n"
        "- prefer a named constant for the tolerance literal\n"
    )
    member_a = _write(tmp_path / "a.md", _team_report(extra=minor_section))
    member_b = _write(tmp_path / "b.md", _team_report())

    proc, payload = _run_gate(
        TEAM_GATE,
        ["--member-a", str(member_a), "--member-b", str(member_b), "--workflow-mode", "leader"],
    )

    assert proc.returncode == 0
    assert payload["status"] == "converged"
    a = payload["report_status"]["member_a"]
    b = payload["report_status"]["member_b"]
    assert a["blocking_count"] == 0  # "Blocking issues: none" in the fixture
    assert a["minor_issues_count"] == 2
    assert b["minor_issues_count"] == 0
    assert "explicit disposition" in proc.stderr


def test_team_gate_counts_asterisk_and_plus_bullets(tmp_path: Path):
    # Asterisk/plus bullets are counted — a false zero would suppress the
    # disposition obligation downstream.
    minor_section = "## Minor Issues\n* one finding as asterisk bullet\n+ another as plus bullet\n"
    member_a = _write(tmp_path / "a.md", _team_report(extra=minor_section))
    member_b = _write(tmp_path / "b.md", _team_report())

    proc, payload = _run_gate(
        TEAM_GATE,
        ["--member-a", str(member_a), "--member-b", str(member_b), "--workflow-mode", "leader"],
    )

    assert proc.returncode == 0
    a = payload["report_status"]["member_a"]
    assert a["minor_issues_count"] == 2  # * and + bullets both counted
    assert a["blocking_count"] == 0
    assert "explicit disposition" in proc.stderr


def test_team_gate_ready_with_unfilled_blocking_line_is_parse_error(tmp_path: Path):
    # A ready verdict whose Blocking issues line still carries the unfilled
    # template placeholder cannot converge: the unknown count is a parse
    # error, never laundered into zero.
    member_a = _write(tmp_path / "a.md", _team_report())
    report_b = _team_report().replace(
        "- Blocking issues: none", '- Blocking issues: [list or "none"]'
    )
    member_b = _write(tmp_path / "b.md", report_b)

    proc, payload = _run_gate(
        TEAM_GATE,
        ["--member-a", str(member_a), "--member-b", str(member_b), "--workflow-mode", "leader"],
    )

    assert proc.returncode == 2
    assert payload["status"] == "parse_error"
    assert payload["report_status"]["member_b"]["blocking_count"] is None
    assert any("Blocking issues" in r for r in payload["reasons"])


def test_team_gate_needs_revision_is_not_converged(tmp_path: Path):
    member_a = _write(tmp_path / "a.md", _team_report())
    member_b = _write(tmp_path / "b.md", _team_report(verdict="needs revision"))

    proc, payload = _run_gate(
        TEAM_GATE,
        ["--member-a", str(member_a), "--member-b", str(member_b), "--workflow-mode", "peer"],
    )

    assert proc.returncode == 1
    assert payload["status"] == "not_converged"
    assert payload["exit_code"] == 1


@pytest.mark.parametrize("heading", ["## Background", "## Decision\nneeds revision\n## Verdict"])
def test_team_gate_missing_or_ambiguous_decision_is_parse_error(tmp_path: Path, heading: str):
    member_a = _write(tmp_path / "a.md", _team_report())
    member_b = _write(tmp_path / "b.md", _team_report(verdict_heading=heading))

    proc, payload = _run_gate(
        TEAM_GATE,
        ["--member-a", str(member_a), "--member-b", str(member_b), "--workflow-mode", "peer"],
    )

    assert proc.returncode == 2
    assert payload["status"] == "parse_error"
    assert payload["exit_code"] == 2


@pytest.mark.parametrize("heading", ["## Verdict", "## Decision"])
def test_team_gate_markdown_decoration_still_parses(tmp_path: Path, heading: str):
    member_a = _write(
        tmp_path / "a.md",
        _team_report(verdict_heading=heading, deriv_status="**pass**", comp_status="`pass`", deriv_comp="**Comparison:** match", comp_comp="**Comparison:** match"),
    )
    member_b = _write(tmp_path / "b.md", _team_report())

    proc, payload = _run_gate(
        TEAM_GATE,
        ["--member-a", str(member_a), "--member-b", str(member_b), "--workflow-mode", "peer"],
    )

    assert proc.returncode == 0
    assert payload["status"] == "converged"


@pytest.mark.parametrize("heading", ["", "### Verification"])
def test_team_gate_leader_early_stop(tmp_path: Path, heading: str):
    member_a = _write(tmp_path / "a.md", _team_report())
    member_b = _write(
        tmp_path / "b.md",
        _team_report(
            extra=f"""\
## Step 1: Setup
{heading}
Step verdict: CHALLENGED

## Step 2: Integration
{heading}
Step verdict: CHALLENGED
""",
        ),
    )

    proc, payload = _run_gate(
        TEAM_GATE,
        ["--member-a", str(member_a), "--member-b", str(member_b), "--workflow-mode", "leader"],
    )

    assert proc.returncode == 3
    assert payload["status"] == "early_stop"
    assert payload["exit_code"] == 3


def test_draft_gate_converged_outputs_structured_json(tmp_path: Path):
    member_a = _write(tmp_path / "a.md", _draft_report())
    member_b = _write(tmp_path / "b.md", _draft_report())
    member_c = _write(tmp_path / "c.md", _draft_report())

    proc, payload = _run_gate(
        DRAFT_GATE,
        ["--tag", "D0-r1", "--member-a", str(member_a), "--member-b", str(member_b), "--member-c", str(member_c)],
    )

    assert proc.returncode == 0
    assert payload["status"] == "converged"
    assert payload["exit_code"] == 0
    assert "Draft convergence check" not in proc.stdout


def test_draft_gate_not_converged(tmp_path: Path):
    member_a = _write(tmp_path / "a.md", _draft_report())
    member_b = _write(tmp_path / "b.md", _draft_report(verdict="needs revision"))
    member_c = _write(tmp_path / "c.md", _draft_report())

    proc, payload = _run_gate(
        DRAFT_GATE,
        ["--tag", "D0-r2", "--member-a", str(member_a), "--member-b", str(member_b), "--member-c", str(member_c)],
    )

    assert proc.returncode == 1
    assert payload["status"] == "not_converged"


def test_draft_ready_with_a_blocking_section_is_a_conflicting_report(tmp_path):
    a = _write(tmp_path / "a.md", _draft_report(blocking_declared_line="", blocking_section="- Missing input"))
    b = _write(tmp_path / "b.md", _draft_report())
    c = _write(tmp_path / "c.md", _draft_report())
    proc, payload = _run_gate(DRAFT_GATE, ["--member-a", str(a), "--member-b", str(b), "--member-c", str(c)])
    assert proc.returncode == 2
    status = payload["report_status"]["member_a"]
    assert not status["parse_ok"] and status["blocking_count"] == 1


def test_draft_gate_count_label_does_not_override_actual_blockers(tmp_path: Path):
    member_a = _write(tmp_path / "a.md", _draft_report())
    member_b = _write(tmp_path / "b.md", _draft_report(blocking_declared_line="Blocking count: 0"))
    member_c = _write(tmp_path / "c.md", _draft_report())

    proc, payload = _run_gate(
        DRAFT_GATE,
        ["--tag", "D0-r3", "--member-a", str(member_a), "--member-b", str(member_b), "--member-c", str(member_c)],
    )

    assert proc.returncode == 0, payload
    member_b.write_text(_draft_report(blocking_declared_line="Blocking count: 1"))
    proc, payload = _run_gate(
        DRAFT_GATE,
        ["--tag", "D0-r3", "--member-a", str(member_a), "--member-b", str(member_b), "--member-c", str(member_c)],
    )
    assert proc.returncode == 2
    assert payload["status"] == "parse_error"
    assert payload["exit_code"] == 2


# ------------------------------------------- shared-validator strictness (SSOT)
# Direct contract tests for validate_convergence_result: booleans must not
# pass as integers (JSON Schema draft 2020-12 semantics) and report_status
# keys must satisfy the SSOT member-key pattern with ECMA-262 anchoring.

sys.path.insert(0, str(ROOT / "scripts" / "gates"))
from convergence_schema import build_gate_meta, validate_convergence_result  # noqa: E402


def _valid_meta() -> dict:
    return build_gate_meta("team_convergence")


def _member(verdict: str = "ready", blocking: object = 0) -> dict:
    return {"verdict": verdict, "blocking_count": blocking, "parse_ok": True}


def test_validator_rejects_boolean_exit_code() -> None:
    verdict = {
        "status": "converged",
        "exit_code": True,
        "reasons": [],
        "report_status": {"gate": _member()},
        "meta": _valid_meta(),
    }
    assert any("exit_code" in e for e in validate_convergence_result(verdict))


def test_validator_rejects_boolean_blocking_count() -> None:
    verdict = {
        "status": "converged",
        "exit_code": 0,
        "reasons": [],
        "report_status": {"gate": _member(blocking=True)},
        "meta": _valid_meta(),
    }
    assert any("blocking_count" in e for e in validate_convergence_result(verdict))


def test_validator_rejects_boolean_schema_version() -> None:
    meta = _valid_meta()
    meta["schema_version"] = True
    verdict = {
        "status": "converged",
        "exit_code": 0,
        "reasons": [],
        "report_status": {"gate": _member()},
        "meta": meta,
    }
    assert any("schema_version" in e for e in validate_convergence_result(verdict))


def test_validator_rejects_pattern_violating_key() -> None:
    verdict = {
        "status": "converged",
        "exit_code": 0,
        "reasons": [],
        "report_status": {"team/delegations/c.json": _member()},
        "meta": _valid_meta(),
    }
    assert any("does not match the shared schema" in e for e in validate_convergence_result(verdict))


def test_validator_rejects_trailing_newline_key() -> None:
    """ECMA-262 `$` does not match before a trailing newline; ours must not either."""
    verdict = {
        "status": "converged",
        "exit_code": 0,
        "reasons": [],
        "report_status": {"gate\n": _member()},
        "meta": _valid_meta(),
    }
    assert any("does not match the shared schema" in e for e in validate_convergence_result(verdict))


def test_closed_markdown_blocking_field_does_not_swallow_separate_nonblocking_prose(tmp_path):
    from check_team_convergence import _parse_blocking_count
    assert _parse_blocking_count('## Verdict\n**Blocking issues: none.** A separate non-blocking note is recorded.\n') == 0
    assert _parse_blocking_count('## Verdict\nBlocking issues: **none**, but the normalization is wrong.\n') == 1
    assert _parse_blocking_count('## Verdict\nBlocking issues: none; normalization error.\n') == 2


def test_leader_cannot_pick_first_verdict_or_count_a_step_twice(tmp_path: Path):
    a = _write(tmp_path / "a.md", _team_report(comp_comp="match — no mismatch found", sweep="pass — no checks failed"))
    for second, code in [("", 0), ("Step verdict: CHALLENGED", 2),
                         ("## Step 1: repeated\nStep verdict: CHALLENGED", 2)]:
        b = _write(tmp_path / "b.md", _team_report(extra="## Step 1: Setup\nStep verdict: CONFIRMED\n" + second))
        proc, payload = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b), "--workflow-mode", "leader"])
        assert proc.returncode == code, payload


@pytest.mark.parametrize("mutation", ["changed_bytes", "repointed", "downgrade", "removed", "appeared", "absent", "unchanged"])
def test_bound_review_identity_blocks_midcycle_route_changes(tmp_path, monkeypatch, mutation):
    monkeypatch.delenv("RESEARCH_TEAM_CONFIG", raising=False)
    root = tmp_path / "project with spaces"
    root.mkdir()
    notes = _write(root / "notes.md", "# Anonymous acceptance fixture\n")
    config = root / "research_team_config.json"
    if mutation not in {"appeared", "absent"}:
        mode = "full_access" if mutation == "downgrade" else "packet_only"
        config.write_text(json.dumps({"review_access_mode": mode}))
    settings = ROOT / "scripts/bin/team_cycle_get_review_settings.py"
    controls = subprocess.check_output([sys.executable, str(settings), "--notes", str(notes)], text=True).strip()
    identity = controls[controls.index("{"):]
    frozen = json.loads(identity)
    if mutation in {"absent", "appeared"}:
        assert frozen["path"] is None and frozen["sha256"] is None
    if mutation == "changed_bytes":
        config.write_text(config.read_text() + "\n")
    elif mutation == "repointed":
        other = _write(root / "different.json", config.read_text())
        monkeypatch.setenv("RESEARCH_TEAM_CONFIG", str(other))
    elif mutation == "removed":
        config.unlink()
    elif mutation in {"appeared", "downgrade"}:
        config.write_text('{"review_access_mode":"packet_only"}')
    a, b = (_write(root / name, _team_report()) for name in ("a.md", "b.md"))
    process, result = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b), "--notes", str(notes),
                                           "--project-root", str(root), "--expected-review-config", identity])
    assert result["meta"]["independent_confirmations"] == 0
    if mutation in {"absent", "unchanged"}:
        assert process.returncode == 0
    else:
        assert process.returncode == 2
        assert any("review configuration changed" in reason for reason in result["reasons"])


@pytest.mark.parametrize("expected,code", [("converged", 0), ("not_converged", 1), ("parse_error", 2), ("early_stop", 3)])
def test_publish_packet_only_preserves_actual_gate_outcome(tmp_path, expected, code):
    a = _write(tmp_path / "a.md", _team_report())
    reports = {
        "converged": _team_report(),
        "not_converged": _team_report(verdict="needs revision"),
        "parse_error": "No verdict here.",
        "early_stop": _team_report(extra="## Step 1: Setup\nStep verdict: CHALLENGED\n\n"
                                         "## Step 2: Integration\nStep verdict: CHALLENGED\n"),
    }
    b = _write(tmp_path / "b.md", reports[expected])
    raw, out = tmp_path / "raw", tmp_path / "published.json"
    gate, result = _run_gate(TEAM_GATE, ["--member-a", str(a), "--member-b", str(b), "--out-json", str(raw),
                                         "--workflow-mode", "leader" if expected == "early_stop" else "peer"])
    assert gate.returncode == code and result["status"] == expected
    assert result["meta"]["independent_confirmations"] == 0 and not result["meta"]["confirmation_refs"]
    original = raw.read_bytes()
    command = [sys.executable, str(ROOT / "scripts/bin/team_cycle_publish_verdict.py"),
               str(raw), str(out), "packet_only", str(gate.returncode)]
    published = subprocess.run(command, capture_output=True, text=True, check=True)
    assert published.stdout.strip() == expected and not published.stderr
    assert out.read_bytes() == original and json.loads(original) == result
