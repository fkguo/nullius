"""Offline launch boundary: real review-swarm launcher, synthetic text-only client."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/run_multi_backend.py"
spec = importlib.util.spec_from_file_location("blind_executor", SCRIPT)
mb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mb)

ROSTER = {"version": 1, "families": {
    "a": {"runner": "opencode", "models": {"default": "shared/first"}},
    "b": {"runner": "opencode", "models": {"default": "shared/second"}},
    "text": {"runner": "kimi", "models": {"default": "example"}},
}}


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("REVIEW_SWARM_NO_AUTO_CONFIG", "1")
    (tmp_path / ".nullius").mkdir()
    (tmp_path / ".nullius/agents.json").write_text(json.dumps(ROSTER))
    monkeypatch.setattr(mb, "_AGENTS_ROSTER", ROSTER)


def adapter(root, **kwargs):
    return mb.MultiTaskRunner(runner_path=kwargs.pop("runner_path", mb._DEFAULT_RUNNER),
                              work_dir=root / "runs", timeout=20, tools=kwargs.get("tools", False),
                              config=kwargs.get("config"))


@pytest.mark.parametrize("model,options", [
    ("codex/example", {}), ("gemini/example", {}), ("shared/first", {"tools": True}),
    ("shared/first", {"config": "unsafe.json"}),
])
def test_browsing_mode_never_receives_the_prompt(tmp_path, monkeypatch, model, options):
    monkeypatch.setattr(subprocess, "run", lambda *a, **kw: pytest.fail("unsafe dispatch"))
    runner = adapter(tmp_path, **options)
    assert runner.run(model, mb._DERIVE_SYSTEM, "sensitive request", "blind") is None
    assert "non-browsing" in runner.invocations["blind"]["unavailable"]


@pytest.mark.parametrize("args", [[], ["--tools"], ["--config", "extra.json"], ["--backends", "codex/example"]])
def test_cli_rejects_unsafe_or_implicit_routing_before_dispatch(tmp_path, monkeypatch, args):
    monkeypatch.setattr(subprocess, "run", lambda *a, **kw: pytest.fail("unsafe dispatch"))
    claims = tmp_path / "claims.json"
    claims.write_text('{"claims":[]}')
    assert mb.main(["--claims", str(claims), *args]) == 2


@pytest.mark.parametrize("overrides", [
    {"execution_tool_mode": "workspace"}, {"execution_tool_mode": "review"}, {"execution_tool_mode": None},
    {"variant": "fallback"}, {"input_truncated": True}, {"capture_receipt": None}, {"success": False},
    {"resolved": {"backend": "opencode", "model": "shared/second"}},
])
def test_untrusted_mode_or_route_earns_no_lane(tmp_path, monkeypatch, overrides):
    def invoke(cmd, **kwargs):
        directory = Path(cmd[cmd.index("--out-dir") + 1])
        assert cmd[cmd.index("--backend-tool-mode") + 1] == "opencode=none"
        agent = {"execution_tool_mode": "none", "success": True, "variant": "canonical", "backend": "opencode",
                 "resolved": {"backend": "opencode", "model": "shared/first"}, "input_truncated": False,
                 "capture_receipt": "fixture", **overrides}
        (directory / "meta.json").write_text(json.dumps({"agents": [agent]}))
        (directory / "out.txt").write_text('{"canonical_answer":"42","derivation":"17 plus 25."}')
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
    monkeypatch.setattr(subprocess, "run", invoke)
    monkeypatch.setattr(mb, "validate_request_capacity", lambda *a, **kw: pytest.fail("mode gate bypassed"))
    runner = adapter(tmp_path)
    assert mb._execute_derivation(runner.run, "shared/first", mb._DERIVE_SYSTEM, "raw", "blind") is None
    assert "no-tool" in runner.invocations["blind"]["unavailable"]


@pytest.mark.parametrize("reported,expected", [("shared/second", "b"), ("shared/other", "unknown"), (None, "a")])
def test_reported_model_wins_over_requested_model(tmp_path, reported, expected):
    def run(*args):
        return '{"canonical_answer":"42","derivation":"17 plus 25."}'
    run.invocations = {"lane": {"exit_code": 0, "reported_model": reported}}
    d = mb._execute_derivation(run, "shared/first", mb._DERIVE_SYSTEM, "raw", "lane")
    assert d["transport"]["family_evidence"]["family"] == expected
    assert mb.cross_family_confirmations({"accepted_indices": [0, 1, 2]}, ["unknown", "a", "unknown"]) == 1


@pytest.fixture
def synthetic_launcher(tmp_path, monkeypatch):
    if not mb.launcher._kimi_runner().is_file():
        pytest.skip("requires the sibling text runner")
    fake = tmp_path / "kimi"
    fake.write_text("""#!/usr/bin/env python3
import json, sys
from pathlib import Path
args = sys.argv
if '--version' in args:
    print('2.6.0')
    raise SystemExit()
assert 'tools: []' in Path(args[args.index('--agent-file')+1]).read_text()
assert args[args.index('-m')+1] == 'example'
assert not (Path.cwd() / 'candidate-answer').exists()
print(json.dumps({'role': 'meta','type':'system.version','version':'2.6.0'}))
body = '17 plus 25 gives 42.'
prompt = args[args.index('-p')+1]
if 'FULL_DERIVATION_RECORDS_JSON:' in prompt:
    assessments = [{'index':i, 'observed_method':'integer sum', 'method_applicable': True, 'diagnostic':True,
        'input_independent':True, 'execution_independent':True, 'construction_independent':True,
        'unresolved_defects':[], 'evidence': {key: {'source_span':body, 'reason':'Offline protocol witness for ' + key}
            for key in ['input','execution','construction','applicability','diagnostic']}} for i in range(2)]
    reply = {'majority_answer':'42', 'majority_size':2, 'majority_indices':[0,1], 'adjudicated_matches_majority':True,
        'correct_answer_adjudicated':'42', 'adjudication_reason':'Exact sum.', 'independence_assessments':assessments}
else:
    reply = {'canonical_answer':'42', 'confidence':'high', 'derivation':body}
print(json.dumps({'role': 'assistant', 'content': json.dumps(reply)}))
print(json.dumps({'role': 'meta', 'type':'session.resume_hint','session_id':__import__('uuid').uuid4().hex,'command':'resume example','content':'resume'}))
""")
    fake.chmod(0o700)
    monkeypatch.setenv("KIMI_BIN", str(fake))
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    (tmp_path / "candidate-answer").write_text("hidden")
    # Share only an ephemeral observation authority between the test and launcher.
    authority = tmp_path / "observation"
    monkeypatch.setattr(mb.launcher.runtime_capture_observation, "_authority_dir", lambda: authority)
    script = tmp_path / "launch.py"
    script.write_text(f"""import sys
from pathlib import Path
sys.path.insert(0, {str(mb._REVIEW_BIN)!r})
import run_multi_task as launcher
launcher.runtime_capture_observation._authority_dir = lambda: Path({str(authority)!r})
raise SystemExit(launcher.main())
""")
    return script


def test_real_launcher_records_no_tools_and_correct_family_with_review_settings_off(tmp_path, synthetic_launcher):
    runner = adapter(tmp_path, runner_path=synthetic_launcher)
    assert runner.run("family:text", "inspect sources", "raw", "assessor"), runner.invocations
    assert runner.invocations["assessor"]["model"] == "kimi/example"
    lane = mb._execute_derivation(runner.run, "kimi/example", mb._DERIVE_SYSTEM, "raw", "blind")
    assert lane, runner.invocations["blind"]
    assert mb.valid_derivation_transport(lane)
    assert lane["transport"]["tool_exposure"] == "none"
    assert lane["transport"]["family_evidence"]["family"] == "text"

    invocation = lane["transport"]["invocation"]
    trace = Path(invocation["trace"])
    trace.write_text(trace.read_text().replace('"none"', '"workspace"'))
    with pytest.raises(ValueError, match="observed command"):
        mb._check_blind_command(trace.parent, Path(invocation["output"]), "example")
    assert not mb.valid_derivation_transport(lane)


def test_offline_cli_two_executions_and_one_family(tmp_path, synthetic_launcher):
    claims = tmp_path / "claims.json"
    out = tmp_path / "matrix.json"
    claims.write_text(json.dumps({"claims": [{"id": "sum", "statement": "Add 17 and 25.", "report_format": "integer"}]}))
    assert mb.main(["--claims", str(claims), "--backends", "family:text", "--runner", str(synthetic_launcher),
                    "--max-iter", "0", "--out", str(out)]) == 0
    [row] = json.loads(out.read_text())["matrix"]
    assert row["converged"], row.get("comparator_diagnostics")
    assert row["independent_confirmations"] == 2 and row["cross_family_confirmations"] == 1
    assert all(d["transport"]["tool_exposure"] == "none" for d in row["derivation_records"])
    assert len({d["transport"]["invocation"]["work_dir"] for d in row["derivation_records"]}) == 2
    claim = json.loads(claims.read_text())["claims"][0]
    judge = row["comparator_diagnostics"]["request_capacity"]["judges"][0]
    for refs in (row["derivation_records"][0]["transport"]["artifact_refs"], judge["requests"][0]["artifact_refs"]):
        files = [Path(ref["path"]) for ref in refs]
        assert {"out.txt", "system.txt", "prompt.txt", "meta.json", "out.txt.runtime-observation.json",
                "budget.json", "attempt_1.stdout", "trace.jsonl"} <= {p.name for p in files}
        for path in files:
            original = path.read_bytes()
            try:
                path.write_bytes(original + b" ")
                with pytest.raises(ValueError, match="stale"):
                    mb._check_row_sources(row, claim, "", tmp_path)
            finally:
                path.write_bytes(original)


@pytest.mark.parametrize("target", ["claims", "deriver", "comparator"])
def test_publication_rechecks_earlier_claims(tmp_path, synthetic_launcher, monkeypatch, target):
    claims = tmp_path / "claims.json"
    out = tmp_path / "matrix.json"
    original = json.dumps({"claims": [{"id": name, "statement": "Add 17 and 25.", "report_format": "integer"}
                                      for name in ("sum", "second")]}).encode()
    claims.write_bytes(original)
    invoke = mb.MultiTaskRunner._invoke

    def change_earlier_record(runner, spec, system, prompt, tag, **kwargs):
        result = invoke(runner, spec, system, prompt, tag, **kwargs)
        if tag.startswith("second/compare"):
            files = {"claims": claims, "deriver": Path(runner.invocations["sum/derive0_kimi"]["output"]),
                     "comparator": Path(runner.invocations["sum/compare0_j0_kimi"]["output"])}
            path = files[target]
            path.write_bytes(path.read_bytes() + b" ")
        return result

    monkeypatch.setattr(mb.MultiTaskRunner, "_invoke", change_earlier_record)
    assert mb.main(["--claims", str(claims), "--backends", "family:text", "--runner", str(synthetic_launcher),
                    "--max-iter", "0", "--out", str(out)]) == 0
    result = json.loads(out.read_text())
    assert result["claims_file"]["sha256"] == hashlib.sha256(original).hexdigest()
    assert result["converged"] == (0 if target == "claims" else 1)
    assert result["independence"]["participating_families"] == ([] if target == "claims" else ["text"])
    assert result["unconverged"] == (["sum", "second"] if target == "claims" else ["sum"])
    for row in result["matrix"]:
        if row["claim"] not in result["unconverged"]:
            assert row["independent_confirmations"] == 2
            continue
        assert row["status"] == "unavailable" and "stale" in row["failure_reason"]
        assert row["agreed_answer"] is None and row["independent_confirmations"] == row["cross_family_confirmations"] == 0
        assert not row["independence_evidence"]["accepted_evidence_indices"]
        assert len(row["derivation_records"]) == 2


@pytest.mark.parametrize("link", ["hardlink_to", "symlink_to"])
@pytest.mark.parametrize("target", ["claims", "report", "observation"])
def test_output_alias_appearing_during_comparison_refuses_publication(
        tmp_path, synthetic_launcher, monkeypatch, link, target, capsys):
    claims = tmp_path / "claims.json"
    out = tmp_path / "matrix.json"
    claims.write_text(json.dumps({"claims": [{"id": "sum", "statement": "Add 17 and 25.", "report_format": "integer"}]}))
    invoke = mb.MultiTaskRunner._invoke
    original = {}

    def alias_output(runner, spec, system, prompt, tag, **kwargs):
        result = invoke(runner, spec, system, prompt, tag, **kwargs)
        if tag.startswith("sum/compare"):
            report = Path(runner.invocations[tag]["output"])
            files = {"claims": claims, "report": report, "observation": Path(str(report) + ".runtime-observation.json")}
            original.update({p: p.read_bytes() for p in files.values()})
            getattr(out, link)(files[target])
        return result

    monkeypatch.setattr(mb.MultiTaskRunner, "_invoke", alias_output)
    assert mb.main(["--claims", str(claims), "--backends", "family:text", "--runner", str(synthetic_launcher),
                    "--max-iter", "0", "--out", str(out)]) == 2
    assert "cannot publish matrix" in capsys.readouterr().err
    assert len(original) == 3 and all(p.read_bytes() == data for p, data in original.items())
    assert not list(tmp_path.glob(".derivation-matrix-*"))


def test_same_observed_session_cannot_supply_two_blind_lanes(tmp_path, synthetic_launcher):
    fake = tmp_path / "kimi"
    fake.write_text(fake.read_text().replace("__import__('uuid').uuid4().hex", "'shared'"))
    runner = adapter(tmp_path, runner_path=synthetic_launcher)
    assert runner.run_blind("family:text", mb._DERIVE_SYSTEM, "first", "one")
    assert runner.run_blind("family:text", mb._DERIVE_SYSTEM, "second", "two") is None
    assert "reused reviewer session" in runner.invocations["two"]["unavailable"]


@pytest.mark.parametrize("backend", ["claude", "opencode", "kimi"])
def test_blind_checks_real_launcher_command_shape(tmp_path, backend):
    model = "shared/first" if backend == "opencode" else "example"
    plan = mb.launcher.AgentPlan(index=0, backend=backend, requested_model=model, runner_model=model,
                                 runner_path=tmp_path / "fake")
    output = tmp_path / "output"
    cmd = mb.launcher._build_cmd(plan=plan, system=tmp_path / "system", prompt=tmp_path / "request",
        out=output, opencode_agent=None, opencode_variant=None, backend_tool_modes={backend: "none"},
        review_workspace_dir=tmp_path, gemini_cli_home=None, progress_policy={"live_capture": True})

    def check(args):
        digest = hashlib.sha256(json.dumps(args, separators=(",", ":")).encode()).hexdigest()
        Path(str(output) + ".runtime-observation.json").write_text(json.dumps({"payload": {"command_sha256": digest}}))
        (tmp_path / "trace.jsonl").write_text(json.dumps({"cmd": args}))
        return mb._check_blind_command(tmp_path, output, model)

    assert check(cmd) == str(tmp_path / "trace.jsonl")
    for flag in ["--load-operator-context", "--add-dir", "--workspace-dir"]:
        with pytest.raises(ValueError, match="blind delivery"):
            check([*cmd, flag])


@pytest.mark.parametrize("mode", ["nonzero", "oserror", "missing"])
def test_failed_blind_invocations_keep_lane_identity_and_use_fresh_directories(tmp_path, monkeypatch, mode):
    # Reach the simulated invocation failure even on hosts without a text client.
    monkeypatch.setattr(mb.launcher, "_agents_runner_available", lambda runner: runner == "kimi")
    directories = []

    def invoke(cmd, *, cwd, **kwargs):
        assert Path(cwd) != tmp_path and not list(Path(cwd).iterdir())
        assert cmd[cmd.index("--agents-file") + 1] == str(tmp_path / ".nullius/agents.json")
        directories.append(cwd)
        if mode == "oserror":
            raise OSError("fixture unavailable")
        return subprocess.CompletedProcess(cmd, int(mode == "nonzero"), "", "")

    monkeypatch.setattr(subprocess, "run", invoke)
    runner = adapter(tmp_path)
    failures = []
    for tag in ["first", "second"]:
        assert mb._execute_derivation(runner.run, "family:text", mb._DERIVE_SYSTEM, "raw", tag, failures=failures) is None
    assert len(set(directories)) == 2 and all(not path.exists() for path in directories)
    assert [r["execution_id"] for r in failures] == ["first", "second"]
    assert all(r["reason"] and r["receipt"] and r["model"] == "family:text" for r in failures)
