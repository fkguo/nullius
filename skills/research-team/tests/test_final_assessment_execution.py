"""Fresh final-consumer execution counts; offline protocol witnesses, not science."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

from reproduction_assessment_fixture import create_assessment, blind_report, prepare_comparison
from test_convergence_gate_json import TEAM_GATE, _team_report
from test_independent_reproduction_gate import TAG, _make_project, _seed_member


@pytest.fixture
def candidate(tmp_path, monkeypatch, request):
    monkeypatch.delenv("RESEARCH_TEAM_CONFIG", raising=False)
    project = _make_project(tmp_path)
    prepare_comparison(project)
    evidence = [_seed_member(project, "member_a", report_text=blind_report()),
                _seed_member(project, "member_b", report_text=getattr(request, "param", blind_report()))]
    previous, historical = create_assessment(project, TAG, *evidence)
    assert previous.returncode == 0, previous.stderr
    reports = [project / json.loads(path.read_text())["original_transport"]["stages"]["final"]["output"]["path"]
               for path in evidence]
    # Count actual model-runner entries after seeding a historical assessment.
    # No gate verdict or observation authority is stubbed.
    calls = project / "assessor_calls.txt"
    backend = project / "fixture_assessor_backend.py"
    backend.write_text("from pathlib import Path\nwith Path(" + repr(str(calls))
                       + ").open('a') as log: log.write('invoked\\n')\n" + backend.read_text())
    command = [sys.executable, str(TEAM_GATE), "--workflow-mode", "peer",
               "--member-a", str(reports[0]), "--member-b", str(reports[1]),
               "--notes", str(project / "notes.md"), "--tag", TAG,
               "--project-root", str(project),
               "--member-a-evidence", str(evidence[0]), "--member-b-evidence", str(evidence[1]),
               "--assessor-model", "claude/fixture",
               "--assessor-runner", str(project / "fixture_assessor_launcher.py"),
               "--assessor-context-tokens", "1000000", "--assessor-context-bytes", "800000"]
    diagnostic = project / f"artifacts/runs/{TAG}/research_team/independent_reproduction_gate.json"
    return project, reports, command, calls, historical, diagnostic


def invoke(command):
    process = subprocess.run(command, capture_output=True, text=True, timeout=60)
    return process, json.loads(process.stdout)


def count_calls(path):
    return len(path.read_text().splitlines()) if path.is_file() else 0


def test_final_consumer_runs_once_per_acceptance_and_preserves_current_diagnostics(candidate):
    _, _, command, calls, historical, diagnostic = candidate
    previous_ref = str(historical)
    for attempt, timeout_args in enumerate(([], ["--assessor-timeout-secs", "7200"]), 1):
        process, result = invoke(command + timeout_args)
        assert process.returncode == 0, process.stderr
        assert count_calls(calls) == attempt
        assert result["meta"]["independent_confirmations"] == 2
        assert result["meta"]["verification_scope"] == "independent_reproduction"
        assert all(member["blind_completion"] == "complete" for member in result["report_status"].values())
        comparison = result["meta"]["candidate_comparison"]
        assert comparison["status"] == "match"
        assert comparison["fields"] == {name: {"aggregate": "match", "estimate": "match"}
                                         for name in ("member_a", "member_b")}
        assert {name: ref["sha256"] for name, ref in comparison["reports"].items()} == {
            name: status["source_sha256"] for name, status in result["report_status"].items()}
        receipt = json.loads(diagnostic.read_text())
        assert receipt["status"] == "converged"
        assert receipt["meta"]["confirmation_refs"] == result["meta"]["confirmation_refs"]
        ref = result["meta"]["confirmation_refs"][0]
        assert ref["path"] != previous_ref
        assert ref["sha256"] == hashlib.sha256(Path(ref["path"]).read_bytes()).hexdigest()
        assessor_dir = Path(ref["path"]).parent / "independence_assessor/source-assessment"
        launcher_meta, = assessor_dir.glob("invocation-*/meta.json")
        assert json.loads(launcher_meta.read_text())["hard_budget_secs"] == (7200 if timeout_args else None)
        assert "- Gate: PASS" in process.stderr
        previous_ref = ref["path"]


def test_previous_success_cannot_mask_a_failed_current_assessor(candidate):
    _, _, command, calls, _, diagnostic = candidate
    accepted, _ = invoke(command)
    assert accepted.returncode == 0
    command[command.index("--assessor-model") + 1] = "claude/failure"
    failed, result = invoke(command)
    assert failed.returncode == 1
    assert count_calls(calls) == 2
    assert result["meta"]["independent_confirmations"] == 0
    assert result["meta"]["confirmation_refs"] == []
    receipt = json.loads(diagnostic.read_text())
    assert receipt["status"] == "not_converged"
    assert any("actual source-assessor invocation failed" in reason for reason in result["reasons"])
    assert set(receipt["reasons"]) <= set(result["reasons"])


def test_standalone_gate_still_executes_fresh_for_each_admission(candidate):
    _, _, command, calls, _, _ = candidate
    command[1] = str(TEAM_GATE.with_name("check_independent_reproduction.py"))
    mode = command.index("--workflow-mode")
    del command[mode:mode + 2]
    for member in ("a", "b"):
        report = command.index(f"--member-{member}")
        evidence = command.index(f"--member-{member}-evidence")
        command[report + 1] = command[evidence + 1]
        del command[evidence:evidence + 2]
    references = []
    for attempt in (1, 2):
        process, result = invoke(command)
        assert process.returncode == 0, process.stderr
        assert count_calls(calls) == attempt
        assert result["meta"]["independent_confirmations"] == 2
        ref = result["meta"]["confirmation_refs"][0]["path"]
        assert ref not in references
        references.append(ref)


def test_project_authored_diagnostic_cannot_supply_current_execution(candidate):
    _, _, command, calls, historical, diagnostic = candidate
    diagnostic.write_text(json.dumps({"status": "converged", "exit_code": 0,
        "meta": {"independent_confirmations": 2, "confirmation_refs": [{"path": str(historical)}]}}))
    index = command.index("--assessor-model")
    del command[index:index + 2]
    process, result = invoke(command)
    assert process.returncode == 1
    assert count_calls(calls) == 0
    assert result["meta"]["independent_confirmations"] == 0
    assert result["meta"]["confirmation_refs"] == []
    assert any("fresh source-assessor invocation is required" in reason for reason in result["reasons"])
    assert json.loads(diagnostic.read_text())["status"] == "not_converged"


@pytest.mark.parametrize("surface", ["raw_inputs", "executed_report"])
def test_changed_originals_refuse_before_model_dispatch(candidate, surface):
    project, reports, command, calls, _, _ = candidate
    path = project / "raw_inputs.json" if surface == "raw_inputs" else reports[0]
    path.write_text(path.read_text() + "\nchanged original bytes\n")
    process, result = invoke(command)
    assert process.returncode == 1
    assert count_calls(calls) == 0
    assert result["meta"]["independent_confirmations"] == 0
    assert result["meta"]["confirmation_refs"] == []
    assert any("original member report binding unavailable" in reason for reason in result["reasons"])


@pytest.mark.parametrize("failure,code", [("needs_revision", 1), ("parse_error", 2), ("early_stop", 3)])
def test_report_failure_cannot_borrow_old_confirmation(candidate, failure, code):
    _, reports, command, calls, _, diagnostic = candidate
    if failure == "needs_revision":
        reports[1].write_text(_team_report(verdict="needs revision"))
    elif failure == "parse_error":
        reports[1].write_text("Incomplete report.\n")
    else:
        reports[1].write_text(_team_report(extra="## Step 1: First\nStep verdict: CHALLENGED\n"
                                         "## Step 2: Second\nStep verdict: CHALLENGED\n"))
        command[command.index("--workflow-mode") + 1] = "leader"
    diagnostic.write_text('{"status":"converged","meta":{"independent_confirmations":2}}')
    process, result = invoke(command)
    assert process.returncode == code
    assert count_calls(calls) == 0
    assert result["status"] != "converged"
    assert result["meta"].get("independent_confirmations", 0) == 0
    assert result["meta"].get("confirmation_refs", []) == []


@pytest.mark.parametrize("rejection", ["contaminated", "rerun", "method-defect", "non-diagnostic"])
def test_final_consumer_still_requires_accepted_independent_lanes(candidate, rejection):
    _, _, command, calls, _, diagnostic = candidate
    command[command.index("--assessor-model") + 1] = "claude/" + rejection
    process, result = invoke(command)
    assert process.returncode == 1
    assert count_calls(calls) == 1
    assert result["meta"]["independent_confirmations"] == 0
    assert result["meta"]["confirmation_refs"] == []
    receipt = json.loads(diagnostic.read_text())
    assert receipt["status"] == "not_converged"
    assert any("UNVERIFIABLE_INDEPENDENCE" in reason for reason in result["reasons"])
    assert set(receipt["reasons"]) <= set(result["reasons"])


@pytest.mark.parametrize("candidate", [
    blind_report('{"aggregate":"43","estimate":"42.0001"}'),
    blind_report('{"aggregate":"42","estimate":"42.0001000000000000000000000000000001"}'),
    blind_report('{"aggregate":"42"}'),
    blind_report('{"aggregate":"42","estimate":"unavailable"}'),
    blind_report('{"aggregate":"42","estimate":"42","estimate":"42"}'),
    blind_report('{"aggregate":"42","estimate":"NaN"}'),
    blind_report().replace("Blind results: ", ""),
    blind_report().replace("Comparison: unavailable", "", 1),
    blind_report().replace("Comparison: unavailable", "Comparison: match"),
    _team_report(),
], indirect=True)
def test_sealed_result_requires_complete_comparable_values_and_no_prior_comparison(candidate):
    _, _, command, calls, _, _ = candidate
    process, result = invoke(command)
    assert process.returncode == 1
    assert result["meta"]["candidate_comparison"]["status"] in {"unavailable", "mismatch"}
    assert result["meta"]["independent_confirmations"] == 0
    assert not count_calls(calls)


@pytest.mark.parametrize("change", ["criteria", "candidate", "omitted", "changed_evidence", "question", "missing_question"])
def test_plan_and_candidate_are_committed_by_both_originals(candidate, change):
    project, _, command, calls, _, _ = candidate
    if change == "omitted":
        config = project / "research_team_config.json"
        cfg = json.loads(config.read_text())
        del cfg["independent_reproduction"]["comparison"]
        config.write_text(json.dumps(cfg))
    elif change == "changed_evidence":
        path = project / "member_a_evidence.json"
        evidence = json.loads(path.read_text())
        evidence["original_transport"]["comparison"]["candidate"]["sha256"] = "0" * 64
        path.write_text(json.dumps(evidence))
    elif change in ("question", "missing_question"):
        path = project / "question.txt"
        if change == "question":
            path.write_text("A different question.\n")
        else:
            path.unlink()
    else:
        path = project / ("comparison.json" if change == "criteria" else "withheld.json")
        path.write_text(path.read_text() + "\n")
    process, result = invoke(command)
    assert process.returncode == 1
    assert result["meta"]["candidate_comparison"]["status"] == "unavailable"
    assert result["meta"]["independent_confirmations"] == 0
    assert not count_calls(calls)


def test_candidate_and_commitments_are_not_disclosed_to_either_member(candidate):
    project, _, _, _, _, _ = candidate
    for member in ("member_a", "member_b"):
        transport = json.loads((project / f"{member}_evidence.json").read_text())["original_transport"]
        for stage in transport["stages"].values():
            prompt, system = [(project / stage[key]["path"]).read_text() for key in ("prompt", "system")]
            assert '"aggregate": {"mode": "exact"}' in system
            for withheld in ("42.0000", "withheld.json", "comparison.json",
                             transport["comparison"]["candidate"]["sha256"]):
                assert withheld not in prompt and withheld not in system


@pytest.mark.parametrize("filename", ["withheld.json", "question.txt", "research_team_config.json"])
def test_assessor_cannot_change_bound_inputs_during_execution(candidate, filename):
    project, _, command, calls, _, _ = candidate
    backend = project / "fixture_assessor_backend.py"
    backend.write_text(backend.read_text() + f"\nwith Path({filename!r}).open('a') as f: f.write('  ')\n")
    process, result = invoke(command)
    assert count_calls(calls) == 1
    assert process.returncode == 1
    assert result["meta"]["candidate_comparison"]["status"] == "unavailable"
    assert result["meta"]["independent_confirmations"] == 0
    assert json.loads(candidate[-1].read_text())["meta"]["independent_confirmations"] == 0


@pytest.mark.parametrize("operation,private", [
    ("read", "withheld.json"), ("command", "withheld.json"), ("copy", "withheld.json"),
    ("read", "author-packet.txt"), ("copy", "author-packet.txt"),
    ("prefix", "author-packet.txt"), ("prefix", "withheld.json"), ("command_prefix", "comparison.json"),
    ("command_prefix", "author-packet.txt"),
])
def test_proxy_cannot_supply_withheld_candidate_as_a_dependency(candidate, operation, private):
    from test_original_member_transport import rerun
    project, _, _, calls, _, _ = candidate
    path = project / "member_a_fixture/requests.json"
    request = json.loads(path.read_text())
    name = private
    if operation in {"copy", "prefix", "command_prefix"}:
        name = "alternate.txt"
        prefix = b"Explanatory header.\n" if operation.endswith("prefix") else b""
        (project / name).write_bytes(prefix + (project / private).read_bytes())
    if operation.startswith("command"):
        request["commands_run"][0]["input_files"] = [name]
    else:
        request["files_read"].append({"path": name, "purpose": "requested input"})
    path.write_text(json.dumps(request))
    failed = rerun(project, "member_a")
    assert failed.returncode == 2, failed.stderr
    evidence = json.loads((project / "member_a_evidence.json").read_text())
    assert evidence["original_transport"]["pending_operations"]
    assert "final" not in evidence["original_transport"]["stages"]
    assert not count_calls(calls)


def test_model_and_proxy_workdirs_are_fresh_and_outside_project(candidate):
    project, _, command, _, _, _ = candidate
    observed = set()
    for member in ("member_a", "member_b"):
        transport = json.loads((project / f"{member}_evidence.json").read_text())["original_transport"]
        payload = json.loads((project / transport["runtime_observation"]["path"]).read_text())["payload"]
        for record in payload["models"].values():
            cwd = Path(record["cwd"])
            assert not cwd.exists() and not cwd.is_relative_to(project)
            observed.add(cwd)
        proxy, = [op for op in payload["operations"] if op.get("kind") == "command[0]"]
        cwd = Path(proxy["cwd"])
        assert not cwd.exists() and not cwd.is_relative_to(project)
        observed.add(cwd)
    assert len(observed) == 6
    process, result = invoke(command)
    assert process.returncode == 0
    assert result["meta"]["candidate_comparison"]["question"]["path"] == "question.txt"


def test_equal_question_bytes_from_two_different_sources_prevent_confirmation(candidate):
    from test_original_member_transport import rerun
    project, _, command, calls, _, _ = candidate
    duplicate = project / "same-content.txt"
    duplicate.write_bytes((project / "question.txt").read_bytes())
    origin = project / "member_b_fixture/packet.txt.origin.json"
    data = json.loads(origin.read_text())
    data["source_path"] = duplicate.name
    origin.write_text(json.dumps(data))
    second = rerun(project, "member_b")
    assert second.returncode == 0, second.stderr
    evidence = json.loads((project / "member_b_evidence.json").read_text())
    report = evidence["original_transport"]["stages"]["final"]["output"]["path"]
    command[command.index("--member-b") + 1] = str(project / report)
    process, result = invoke(command)
    assert process.returncode == 1
    assert result["meta"]["independent_confirmations"] == 0
    assert "different original questions" in " ".join(result["reasons"])
    assert not count_calls(calls)


def test_stale_original_question_blocks_a_subsequent_member_dispatch(candidate):
    from test_original_member_transport import rerun
    project, _, _, _, _, _ = candidate
    (project / "question.txt").write_text("Unrelated problem.\n")
    failed = rerun(project, "member_b")
    assert failed.returncode == 2
    assert "stale original question" in failed.stderr


@pytest.mark.parametrize("change", ["missing", "removed_commitment"])
def test_prepared_system_requires_the_original_receipt_before_dispatch(candidate, change):
    from test_original_member_transport import rerun
    project, _, _, _, _, _ = candidate
    origin = project / "member_a_fixture/packet.txt.origin.json"
    if change == "missing":
        origin.unlink()
    else:
        data = json.loads(origin.read_text())
        del data["comparison"]
        origin.write_text(json.dumps(data))
    failed = rerun(project, "member_a")
    assert failed.returncode == 2
    assert "missing its original receipt" in failed.stderr


def test_embedded_candidate_in_proxy_output_is_blocked_before_final_dispatch(candidate):
    from test_original_member_transport import rerun
    project, _, _, _, _, _ = candidate
    path = project / "member_a_fixture/requests.json"
    request = json.loads(path.read_text())
    script = f"artifacts/runs/{TAG}/research_team/member_a/independent/generated_output.py"
    body = (project / "author-packet.txt").read_text()
    request["files_written"].append({"path": script, "purpose": "Generate an output",
        "content": f"print('Heading')\nprint({body[:10]!r} + {body[10:]!r})\n"})
    request["commands_run"][0].update(command=f"python3 {script}", expected_outputs=[])
    path.write_text(json.dumps(request))
    failed = rerun(project, "member_a")
    assert failed.returncode == 2
    assert "unavailable final reproduction inputs" in failed.stderr
    evidence = json.loads((project / "member_a_evidence.json").read_text())
    assert "final" not in evidence["original_transport"]["stages"]


@pytest.mark.parametrize("change", [
    {"command": "grep -r estimate ."}, {"command": "git grep estimate"},
    {"command": "awk 'BEGIN{getline v < \"withheld.json\"}'"},
    {"timeout_secs": 0}, {"timeout_secs": -1}, {"timeout_secs": True}, {"timeout_secs": 1.5},
    {"expected_outputs": ["withheld.json"]},
])
def test_blind_proxy_refuses_indirect_discovery_and_invalid_commands(candidate, change):
    from test_original_member_transport import rerun
    project, _, _, _, _, _ = candidate
    path = project / "member_a_fixture/requests.json"
    request = json.loads(path.read_text())
    request["commands_run"][0].update(change)
    path.write_text(json.dumps(request))
    assert rerun(project, "member_a").returncode == 2
    transport = json.loads((project / "member_a_evidence.json").read_text())["original_transport"]
    assert transport["pending_operations"] and "final" not in transport["stages"]


def test_blind_proxy_refuses_extracted_value_in_raw_input(candidate):
    from test_original_member_transport import rerun
    project, _, _, _, _, _ = candidate
    (project / "raw_inputs.json").write_text('{"values":[17,25],"hint":"42"}')
    assert rerun(project, "member_a").returncode == 2
    transport = json.loads((project / "member_a_evidence.json").read_text())["original_transport"]
    assert "final" not in transport["stages"]


def test_blind_script_cannot_discover_project_files_in_its_cwd(candidate):
    from test_original_member_transport import rerun
    project, _, _, _, _, _ = candidate
    path = project / "member_a_fixture/requests.json"
    request = json.loads(path.read_text())
    script = f"artifacts/runs/{TAG}/research_team/member_a/independent/inspect.py"
    request["files_written"].append({"path": script, "purpose": "Check command input visibility",
        "content": "import os\nfrom pathlib import Path\nassert Path('raw_inputs.json').exists()\n"
                   "assert os.environ['PWD'] == str(Path.cwd())\n"
                   "assert not Path('unrequested.txt').exists()\nprint('scoped')\n"})
    (project / "unrequested.txt").write_text("unrequested")
    request["commands_run"][0].update(command=f"python3 {script}", expected_outputs=[])
    path.write_text(json.dumps(request))
    process = rerun(project, "member_a")
    assert process.returncode == 0, process.stderr


def test_publish_full_access_preserves_current_gate_confirmations(candidate):
    project, _, command, calls, _, _ = candidate
    raw, out = project / "raw.json", project / "published.json"
    process, result = invoke([*command, "--out-json", str(raw)])
    assert process.returncode == 0 and count_calls(calls) == 1
    assert result["meta"]["independent_confirmations"] == 2 and result["meta"]["confirmation_refs"]
    original = raw.read_bytes()
    publisher = TEAM_GATE.parents[1] / "bin/team_cycle_publish_verdict.py"
    published = subprocess.run([sys.executable, str(publisher), str(raw), str(out), "full_access",
                                str(process.returncode)], capture_output=True, text=True, check=True)
    assert published.stdout.strip() == "converged" and not published.stderr
    assert out.read_bytes() == original and json.loads(original) == result


def test_blind_timeout_cannot_reuse_a_previous_output(candidate):
    from test_original_member_transport import rerun
    project, _, _, _, _, _ = candidate
    path = project / "member_a_fixture/requests.json"
    request = json.loads(path.read_text())
    prior = request["commands_run"][0]["expected_outputs"][0]
    assert (project / prior).is_file()
    script = f"artifacts/runs/{TAG}/research_team/member_a/independent/slow.py"
    request["files_written"].append({"path": script, "purpose": "Timeout fixture", "content": "import time\ntime.sleep(20)\n"})
    request["commands_run"][0].update(command=f"python3 {script}", timeout_secs=1)
    path.write_text(json.dumps(request))
    failed = rerun(project, "member_a")
    assert failed.returncode == 2, failed.stderr
    ev = json.loads((project / "member_a_evidence.json").read_text())
    assert not any(item["path"] == prior for item in ev["outputs_produced"])
    assert ev["original_transport"]["pending_operations"] and "final" not in ev["original_transport"]["stages"]
    assert "timed out" in (project / ev["original_transport"]["proxy_input"]["path"]).read_text()
