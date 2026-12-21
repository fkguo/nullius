#!/usr/bin/env python3
"""Runner-level integration tests for the converged-branch fold guard.

The unit tests prove check_adjudication_completeness.py's verdicts; these
prove the runner actually consumes them: a converged cycle with recorded
Minor Issues keeps its convergence record but withholds the automatic
plan/claim fold and writes the pending marker; a converged cycle with zero
minors folds only once the result registration gate passes — on a project
without a nullius launcher current whole-notebook acceptance is unavailable, so
the gate reports `error` and the fold is withheld rather than exempted.
Deterministic stub runners only.
"""

from __future__ import annotations

import json
import os
import subprocess
from datetime import date
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
BIN = ROOT / "scripts" / "bin"
SCAFFOLD = BIN / "scaffold_research_workflow.sh"
DEMO = BIN / "generate_demo_milestone.sh"
RUN_TEAM = BIN / "run_team_cycle.sh"

DEMO_TAG = "20260731T000000Z-m0-fg-demo-r1"

STUB_TEMPLATE = """#!/usr/bin/env bash
set -euo pipefail
out=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[[ -n "${out}" ]] || {{ echo "stub: missing --out" >&2; exit 2; }}
mkdir -p "$(dirname "${out}")"
cat >"${out}" <<'MD'
# Member Report

| Check | Result |
|---|---|
| Derivation replication | pass |
| Computation replication | pass |

## Derivation Replication
Comparison: match

## Computation Replication
Comparison: match

## Sweep Semantics / Parameter Dependence
Consistency verdict: pass
__MINOR_SECTION__
## Verdict

Verdict: ready for next milestone
- Blocking issues: none
MD
exit 0
"""

MINOR_SECTION = """
## Minor Issues
- fixture hardening idea beyond declared scope
"""


def _write(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


@pytest.fixture()
def project(tmp_path: Path) -> Path:
    root = tmp_path / "proj"
    subprocess.run(
        ["bash", str(SCAFFOLD), "--root", str(root), "--project", "FoldGuardIT",
         "--profile", "exploratory", "--full"],
        check=True, capture_output=True, text=True,
    )
    _write(
        root / "project_brief.md",
        "# Deterministic fold-guard brief\n\nGoal:\n- Validate the converged-branch fold guard with stub runners.\n",
    )
    subprocess.run(
        ["bash", str(DEMO), "--root", str(root), "--tag", DEMO_TAG],
        check=True, capture_output=True, text=True,
    )
    today = date.today().isoformat()
    _write(
        root / "project_charter.md",
        f"""# project_charter.md

Status: APPROVED
Project: FoldGuardIT
Root: {root}
Created: {today}
Last updated: {today}

## 0. Purpose

One-sentence project purpose: deterministic validation of the fold guard.

## 1. Goals

Primary goal: deterministic fold-guard validation
Validation goal(s): converged-with-minors withholds the automatic fold

Anti-goals / non-goals:
- Do not validate a domain-specific scientific claim.
- Do not call external LLMs or network services.
""",
    )
    cfg_path = root / "research_team_config.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    cfg.setdefault("features", {})["independent_reproduction_gate"] = False
    cfg["project_stage"] = "exploration"
    # packet_only keeps the stub single-phase: it writes the final report
    # directly instead of answering the full_access REQUESTS_ONLY handshake.
    cfg["review_access_mode"] = "packet_only"
    cfg_path.write_text(json.dumps(cfg, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return root


def _make_stub(tmp_path: Path, name: str, *, minors: bool) -> Path:
    body = STUB_TEMPLATE.replace("{{", "{").replace("}}", "}").replace(
        "__MINOR_SECTION__", MINOR_SECTION if minors else ""
    )
    stub = tmp_path / name
    _write(stub, body)
    stub.chmod(0o755)
    return stub


def _run_full_cycle(root: Path, tag: str, stub: Path) -> subprocess.CompletedProcess:
    argv = [
        "bash", str(RUN_TEAM),
        "--tag", tag,
        "--notes", "research_contract.md",
        "--out-dir", "artifacts",
        "--member-a-system", "prompts/_system_member_a.txt",
        "--member-b-system", "prompts/_system_member_b.txt",
        "--member-a-runner-kind", "codex",
        "--member-b-runner-kind", "codex",
        "--member-a-runner", str(stub),
        "--member-b-runner", str(stub),
        "--no-sidecar",
    ]
    return subprocess.run(argv, cwd=root, capture_output=True, text=True)


def test_scaffold_cycle_checks_paths_and_uses_one_id_for_local_work_and_review(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SKILL_DIR", str(ROOT))
    monkeypatch.delenv("LOCAL_RUNNER", raising=False)
    config_path = project / "research_team_config.json"
    config = json.loads(config_path.read_text(encoding="utf-8"))
    for member in ("member_a", "member_b"):
        config.setdefault(member, {})["runner_kind"] = "codex"
    config_path.write_text(json.dumps(config), encoding="utf-8")
    _make_stub(project / "scripts", "run_codex.sh", minors=False)
    launcher = _write(project / ".nullius/bin/nullius", """#!/usr/bin/env bash
if [[ "$3" == trace && "$4" == stamp ]]; then
  [[ ! -f deny-stamp ]] || exit 1
  echo "stamp ${5##*/}" >> calls
fi
echo '{}'
""")
    launcher.chmod(0o755)
    local = _write(project / "scripts/run_local.sh", """#!/usr/bin/env bash
set -eu
echo "local $1" >> calls
mv saved.json "artifacts/runs/$1/analysis.json"
""")
    local.chmod(0o755)
    calls = project / "calls"
    base = DEMO_TAG.removesuffix("-r1")

    def cycle(*args: str):
        return subprocess.run(
            ["bash", "scripts/run_full_cycle.sh", *args], cwd=project,
            capture_output=True, text=True, timeout=90,
        )

    # The optional local computation must not run for a bad destination,
    # an invalid id, a historical id, or a refused origin.
    (project / "team/runs/archived-r1").mkdir(parents=True)
    for args in [(base, "research_contract.md", "team"), ("bad/id",), ("archived",)]:
        assert cycle(*args).returncode != 0
        assert not calls.exists(), args
    deny = _write(project / "deny-stamp", "")
    assert cycle(base).returncode != 0
    assert not calls.exists()
    deny.unlink()

    run = project / "artifacts/runs" / DEMO_TAG
    (run / "analysis.json").rename(project / "saved.json")
    # No --out-dir override. The capsule needs the local output, and both
    # member scripts must use exactly the id already stamped and passed to it.
    result = cycle(base)
    assert result.returncode == 0, result.stderr[-3000:]
    assert calls.read_text().splitlines() == [f"stamp {DEMO_TAG}", f"local {DEMO_TAG}"]
    for member in ("member_a", "member_b"):
        assert (run / "research_team" / f"{DEMO_TAG}_{member}.md").is_file()
    assert not (project / "artifacts/runs" / base).exists()
    assert not (project / "team/runs" / DEMO_TAG).exists()


def test_converged_with_minors_withholds_fold_and_writes_marker(
    project: Path, tmp_path: Path
) -> None:
    stub = _make_stub(tmp_path, "stub_minors.sh", minors=True)
    tag = "20260731T000000Z-m0-fg-minors-r1"
    proc = _run_full_cycle(project, tag, stub)
    assert proc.returncode == 0, f"cycle should converge; log:\n{proc.stderr[-3000:]}"

    run_dir = project / "artifacts" / "runs" / tag / "research_team"
    gate_verdict = json.loads(
        (run_dir / f"{tag}_dispositions_gate.json").read_text(encoding="utf-8")
    )
    assert gate_verdict["status"] == "fail"
    marker = run_dir / f"{tag}_dispositions_pending.md"
    assert marker.is_file(), "pending marker must name the withheld fold"
    marker_text = marker.read_text(encoding="utf-8")
    assert "withheld" in marker_text
    assert "written-against" not in marker_text
    assert "notebook sync" not in marker_text
    assert "updated user notebook sections" in marker_text
    assert "unscoped `nullius notebook check --json`" in marker_text
    assert "fold pending" in proc.stderr
    # The automatic plan fold was withheld: no converged progress entry for
    # this tag in the research plan.
    plan_text = (project / "research_plan.md").read_text(encoding="utf-8")
    assert tag not in plan_text


def test_converged_without_launcher_withholds_fold_as_unavailable(
    project: Path, tmp_path: Path
) -> None:
    stub = _make_stub(tmp_path, "stub_clean.sh", minors=False)
    tag = "20260731T000000Z-m0-fg-clean-r1"
    proc = _run_full_cycle(project, tag, stub)
    assert proc.returncode == 0, f"cycle should converge; log:\n{proc.stderr[-3000:]}"

    run_dir = project / "artifacts" / "runs" / tag / "research_team"
    gate_verdict = json.loads(
        (run_dir / f"{tag}_dispositions_gate.json").read_text(encoding="utf-8")
    )
    assert gate_verdict["status"] == "pass"
    # No launcher in this fixture: current whole-notebook acceptance cannot be
    # read, so the registration gate reports the input as unavailable (error,
    # not skip) and the automatic fold is withheld — a missing launcher never
    # grants an exemption.
    registration_verdict = json.loads(
        (run_dir / f"{tag}_registration_gate.json").read_text(encoding="utf-8")
    )
    assert registration_verdict["status"] == "error"
    assert "launcher" in registration_verdict["reason"]
    marker = run_dir / f"{tag}_dispositions_pending.md"
    assert marker.is_file(), "unavailable registration input must withhold the fold"
    assert "result registration gate: PENDING" in marker.read_text(encoding="utf-8")
    assert "fold pending" in proc.stderr
    plan_text = (project / "research_plan.md").read_text(encoding="utf-8")
    assert tag not in plan_text


def test_launcher_project_zero_minors_withholds_fold_until_registration(
    project: Path, tmp_path: Path
) -> None:
    # On a project WITH a nullius launcher, the registration gate is live:
    # a zero-minors converged cycle whose adjudication (and its Result
    # registration declaration) does not exist yet withholds the automatic
    # fold — writing the declaration is part of the convergence deliverable.
    launcher = project / ".nullius" / "bin" / "nullius"
    launcher.parent.mkdir(parents=True, exist_ok=True)
    launcher.write_text(
        "#!/usr/bin/env bash\n"
        'for a in "$@"; do\n'
        '  if [[ "$a" == "current" ]]; then echo "{}"; exit 0; fi\n'
        "done\n"
        "exit 0\n",
        encoding="utf-8",
    )
    launcher.chmod(0o755)

    stub = _make_stub(tmp_path, "stub_clean_launcher.sh", minors=False)
    tag = "20260731T000000Z-m0-fg-launcher-r1"
    proc = _run_full_cycle(project, tag, stub)
    assert proc.returncode == 0, f"cycle should converge; log:\n{proc.stderr[-3000:]}"

    run_dir = project / "artifacts" / "runs" / tag / "research_team"
    registration_verdict = json.loads(
        (run_dir / f"{tag}_registration_gate.json").read_text(encoding="utf-8")
    )
    assert registration_verdict["status"] == "fail"
    marker = run_dir / f"{tag}_dispositions_pending.md"
    assert marker.is_file(), "registration gate refusal must withhold the fold"
    marker_text = marker.read_text(encoding="utf-8")
    assert "result registration gate: PENDING" in marker_text
    assert "check_convergence_registration.py" in marker_text
    assert "fold pending" in proc.stderr
    plan_text = (project / "research_plan.md").read_text(encoding="utf-8")
    assert tag not in plan_text


@pytest.mark.parametrize("case", ["blocked-member", "blocked-sidecar", "missing-blind-input", "broken-config"])
def test_refusal_precedes_even_the_first_dispatch(project, case, monkeypatch):
    config_path = project / "research_team_config.json"
    config = json.loads(config_path.read_bytes())
    monkeypatch.delenv("INDEPENDENCE_ASSESSOR_SPEC", raising=False)
    monkeypatch.setenv("HOME", str(project.parent / "home"))
    _write(project.parent / "home/.nullius/agents.json", json.dumps({"version": 1, "families": {
        "disabled": {"runner": "opencode", "available": False, "models": {"default": "test/forbidden"}}
    }}))
    marker = project / "started"
    stub = _write(project / "scripts/run_codex.sh", '#!/bin/bash\ntouch started\nexit 9\n')
    stub.chmod(0o755)
    monkeypatch.setenv("PATH", str(project / "scripts") + ":" + os.environ["PATH"])
    (project / "scripts/codex").symlink_to(stub)
    if case == "broken-config":
        config_path.rename(project / "backup.json")
        config_path.symlink_to("missing")
    else:
        config.pop("workflow_mode", None)
        config["sidecar_review"] = {
            "enabled": True, "runner": "codex", "model": "forbidden" if case == "blocked-sidecar" else "test",
            "system_prompt": "prompts/_system_member_c_numerics.txt", "kinds_exclude": [],
        }
        if case == "missing-blind-input":
            config["review_access_mode"] = "full_access"
            config["features"]["independent_reproduction_gate"] = True
        config_path.write_text(json.dumps(config))
    result = subprocess.run([
        "bash", str(RUN_TEAM), "--tag", DEMO_TAG, "--notes", "research_contract.md",
        "--member-a-system", "prompts/_system_member_a.txt", "--member-b-system", "prompts/_system_member_b.txt",
        "--out-dir", "artifacts", "--member-a-runner-kind", "codex", "--member-b-runner-kind", "codex",
        "--member-a-runner", str(stub), "--member-b-runner", str(stub),
        "--member-a-model", "offline", "--member-b-model", "forbidden" if case == "blocked-member" else "test",
        "--sidecar",
    ], cwd=project, capture_output=True, text=True, timeout=60)
    assert result.returncode != 0 and not marker.exists(), result.stderr
    assert "unavailable" in result.stderr, result.stderr


def test_sealed_candidate_reentry_only_preserves_generated_header_date(tmp_path):
    original = tmp_path / "packet"
    draft = tmp_path / "draft"
    argv = ["python3", str(BIN / "team_cycle_patch_packet.py"), "--src", str(draft),
            "--dst", str(original), "--tag", "t", "--freeze", "--pointer-lint-report", str(tmp_path / "lint")]
    body = "Research Team Packet\n\nTag: t\nDate: 2026-01-01 00:00:00\nDate: source record\n"
    draft.write_text(body)
    subprocess.run([*argv, "--generated"], check=True)
    updated = body.replace("00:00:00", "00:00:30")
    draft.write_text(updated)
    subprocess.run([*argv, "--generated"], check=True)
    assert original.read_text() == body
    assert subprocess.run(argv).returncode != 0
    draft.write_text(updated.replace("source record", "changed"))
    assert subprocess.run([*argv, "--generated"]).returncode != 0
    assert original.read_text() == body


def test_notes_in_subdirectory_discover_managed_root_without_git(tmp_path):
    (tmp_path / ".nullius").mkdir()
    notes = _write(tmp_path / "notes/research_contract.md", "Original")
    root_config = _write(tmp_path / "research_team_config.json", '{"review_access_mode":"full_access"}')
    argv = ["python3", str(BIN / "team_cycle_find_config_path.py"), "--notes", str(notes)]
    found = subprocess.run(argv, check=True, capture_output=True, text=True)
    assert Path(found.stdout.strip()) == root_config.resolve()
    (notes.parent / root_config.name).symlink_to("missing")
    assert subprocess.run(argv).returncode != 0


def test_packet_resume_preserves_successful_seat_and_rejects_changed_inputs(project, tmp_path, monkeypatch):
    stub = _make_stub(tmp_path, "offline.sh", minors=False)
    stub.write_text(stub.read_text().replace('mkdir -p "$(dirname "${out}")"', '''
echo "${out##*/}" >> calls
if [[ "${out}" == *_member_b.md && ! -e retry ]]; then exit 9; fi
'''))
    # Phase 1 does not use the membrane. An unused route must never block this cycle.
    monkeypatch.setenv("MEMBRANE_MODEL", "family:unconfigured")
    tag = "packet-retry-r1"
    first = _run_full_cycle(project, tag, stub)
    assert first.returncode == 2 and "member-b=9" in first.stderr, first.stderr
    calls = project / "calls"
    folder = project / "artifacts/runs" / tag / "research_team"
    packet = folder / f"team_packet_{tag}.txt"
    origin = packet.read_bytes()
    saved = (folder / f"{tag}_member_a.md").read_bytes()
    assert len(calls.read_text().splitlines()) == 2
    (project / "retry").touch()
    system = project / "prompts/_system_member_a.txt"
    original_system = system.read_bytes()
    system.write_bytes(original_system + b"\nChanged instructions.\n")
    retry = [*first.args, "--resume"]
    changed = subprocess.run(retry, cwd=project, capture_output=True, text=True)
    assert changed.returncode != 0 and "inputs differ" in changed.stderr, changed.stderr
    system.write_bytes(original_system)
    alternate = _write(tmp_path / "alternate.txt", packet.read_text() + "\nChanged material.\n")
    changed = subprocess.run([*retry, "--packet", str(alternate)], cwd=project, capture_output=True, text=True)
    assert changed.returncode != 0 and "packet history differs" in changed.stderr, changed.stderr
    assert len(calls.read_text().splitlines()) == 2
    assert packet.read_bytes() == origin
    recovered = subprocess.run(retry, cwd=project, capture_output=True, text=True)
    assert recovered.returncode == 0 and "[resume] member-a: using existing" in recovered.stdout, recovered.stderr
    assert len(calls.read_text().splitlines()) == 3
    assert calls.read_text().splitlines()[-1] == f"{tag}_member_b.md"
    assert packet.read_bytes() == origin and (folder / f"{tag}_member_a.md").read_bytes() == saved
    gate = json.loads((folder / "convergence_gate_result_v1.json").read_bytes())
    assert gate["meta"]["independent_confirmations"] == 0
    assert gate["meta"]["confirmation_refs"] == []
    # A healthy-looking replacement cannot borrow the prior completion record.
    (folder / f"{tag}_member_a.md").write_bytes(saved + b"\nDifferent report.\n")
    changed = subprocess.run(retry, cwd=project, capture_output=True, text=True)
    assert changed.returncode != 0 and "report differs" in changed.stderr, changed.stderr
    assert len(calls.read_text().splitlines()) == 3


def test_preflight_unavailable_is_distinct_from_dispatch_ready(project, monkeypatch):
    monkeypatch.delenv("INDEPENDENCE_ASSESSOR_SPEC", raising=False)
    result = subprocess.run([
        "bash", str(RUN_TEAM), "--tag", DEMO_TAG, "--notes", "research_contract.md",
        "--member-a-system", "prompts/_system_member_a.txt", "--member-b-system", "prompts/_system_member_b.txt",
        "--preflight-only",
    ], cwd=project, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0 and "[unavailable]" in result.stderr, result.stderr
    assert "dispatch unavailable" in result.stdout and "[ok] preflight-only" not in result.stdout
    state = json.loads((project / "artifacts/runs" / DEMO_TAG / "research_team/cycle_state.json").read_bytes())
    assert state["status"] == "preflight_only_dispatch_unavailable"
    assert state["stages"]["dispatch"] == "unavailable"


@pytest.mark.parametrize("mode,count,process_code", [
    ("packet_only", 1, 0), ("packet_only", False, 0), ("packet_only", 0, 2),
    ("full_access", 0, 0), ("full_access", 2, 0),
])
def test_cycle_replaces_rejected_gate_with_explicit_failure(tmp_path, mode, count, process_code):
    body = STUB_TEMPLATE.split("<<'MD'\n")[1].split("\nMD")[0].replace("__MINOR_SECTION__", "")
    a = _write(tmp_path / "a.md", body)
    b = _write(tmp_path / "b.md", body)
    raw = tmp_path / "raw"
    accepted = tmp_path / "accepted.json"
    subprocess.run(["python3", str(ROOT / "scripts/gates/check_team_convergence.py"),
                    "--member-a", str(a), "--member-b", str(b), "--out-json", str(raw)],
                   check=True, capture_output=True)
    data = json.loads(raw.read_bytes())
    data["meta"]["independent_confirmations"] = count
    if mode == "full_access":
        data["meta"]["verification_scope"] = "independent_reproduction"
    raw.write_text(json.dumps(data))
    accepted.write_bytes(raw.read_bytes())
    result = subprocess.run(["python3", str(BIN / "team_cycle_publish_verdict.py"),
                             str(raw), str(accepted), mode, str(process_code)], capture_output=True, text=True)
    assert result.stdout.strip() == "parse_error"
    refusal = json.loads(accepted.read_bytes())
    assert refusal["status"] == "parse_error" and refusal["exit_code"] == 2
    assert refusal["meta"]["independent_confirmations"] == 0 and refusal["meta"]["confirmation_refs"] == []
    assert json.loads(raw.read_bytes()) == data


@pytest.mark.parametrize("bad_input", ["raw", "lint"])
def test_packet_patching_does_not_substitute_invalid_utf8(tmp_path, bad_input):
    source = _write(tmp_path / "raw", "Question")
    lint = _write(tmp_path / "lint", "Check")
    (tmp_path / bad_input).write_bytes(b"invalid\xff")
    destination = _write(tmp_path / "existing", "Original")
    result = subprocess.run(["python3", str(BIN / "team_cycle_patch_packet.py"), "--src", str(source),
                             "--dst", str(destination), "--tag", "fixture", "--pointer-lint-report", str(lint)],
                            capture_output=True, text=True)
    assert result.returncode != 0 and "UTF-8" in result.stderr
    assert destination.read_text() == "Original"


def test_phase_zero_packet_reused_verbatim(tmp_path):
    candidate = _write(tmp_path / "base", "Source")
    systems = [_write(tmp_path / s, s) for s in ("a", "b")]
    landscape = _write(tmp_path / "phase_0/method_landscape.md", "Methods")
    reports = [tmp_path / "a.md", tmp_path / "b.md"]
    argv = ["python3", str(BIN / "team_cycle_packet_review.py"), "--packet", str(candidate),
            "--system", *map(str, systems), "--report", *map(str, reports), "--landscape", str(landscape)]
    actual = Path(subprocess.check_output([*argv, "prepare"], text=True).strip())
    assert actual.read_text() == "Source\nMethods" and candidate.read_text() == "Source"
    reports[0].write_text("Report")
    reports[1].write_text("Failed report")
    subprocess.run([*argv, "record", "--exits", "0", "1"], check=True)
    assert not reports[1].exists()
    assert next(tmp_path.glob("b.md.failed.*")).read_text() == "Failed report"
    assert Path(subprocess.check_output([*argv, "prepare"], text=True).strip()) == actual
    landscape.write_text("Different")
    assert subprocess.run([*argv, "prepare"]).returncode != 0
    assert actual.read_text() == "Source\nMethods"


def test_verdict_publisher_refuses_symlink_to_valid_gate_output(tmp_path):
    body = STUB_TEMPLATE.split("<<'MD'\n")[1].split("\nMD")[0].replace("__MINOR_SECTION__", "")
    a = _write(tmp_path / "a.md", body)
    b = _write(tmp_path / "b.md", body)
    source = tmp_path / "original.json"
    subprocess.run(["python3", str(ROOT / "scripts/gates/check_team_convergence.py"),
                    "--member-a", str(a), "--member-b", str(b), "--out-json", str(source)],
                   check=True, capture_output=True)
    original = source.read_bytes()
    assert json.loads(original)["status"] == "converged"
    raw, out = tmp_path / "raw", tmp_path / "published.json"
    raw.symlink_to(source)
    out.write_bytes(original)
    result = subprocess.run(["python3", str(BIN / "team_cycle_publish_verdict.py"),
                             str(raw), str(out), "packet_only", "0"], capture_output=True, text=True, check=True)
    assert result.stdout.strip() == "parse_error" and "symlink" in result.stderr
    refusal = json.loads(out.read_bytes())
    assert refusal["status"] == "parse_error" and refusal["exit_code"] == 2
    assert refusal["meta"]["independent_confirmations"] == 0 and refusal["meta"]["confirmation_refs"] == []
    assert raw.is_symlink() and source.read_bytes() == original
