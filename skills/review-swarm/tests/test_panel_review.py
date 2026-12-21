"""End-to-end panel checks using inert local runners and a synthetic roster."""
import hashlib
import json
import os
from pathlib import Path
import shlex
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/bin"))
import run_multi_task as launcher
import verify_review_freshness as freshness


def runner(path, decision="PASS", explanation="No blocking issue.", after=""):
    report = {"verdict": decision, "blocking_issues": [], "summary": explanation}
    path.write_text("""#!/bin/bash
set -eu
while [ "$1" != --out ]; do shift; done
printf '%s\\n' '""" + json.dumps(report) + """' > "$2"
""" + after)
    return str(path)


@pytest.fixture(autouse=True)
def isolated_authority(tmp_path, monkeypatch):
    # The runtime resolves the OS account independently of HOME.
    monkeypatch.setattr(launcher.runtime_capture_observation, "_authority_dir", lambda: tmp_path / "authority")


@pytest.fixture
def panel(tmp_path, monkeypatch):
    monkeypatch.setenv("REVIEW_SWARM_NO_AUTO_CONFIG", "1")
    monkeypatch.setattr(launcher, "_agents_runner_available", lambda _: True)
    first = tmp_path / "first"
    second = tmp_path / "second"
    runner(first)
    runner(second)
    (tmp_path / "agents.json").write_text(json.dumps({
        "version": 1, "families": {
            "one": {"runner": "codex", "models": {"default": "named-one"}},
            "two": {"runner": "kimi", "models": {"default": "named-two"}},
            "three": {"runner": "opencode", "models": {"default": "provider/named-three"}},
        }, "policy": {"cross_family_minimum": 2},
    }))
    for name in ("system", "prompt", "target", "other"):
        (tmp_path / name).write_text(f"Contents of {name}.")
    out = tmp_path / "review"

    def run(*extra, third_exit=None, expected=0):
        argv = [
            "run_multi_task.py", "--out-dir", str(out), "--agents-file", str(tmp_path / "agents.json"),
            "--codex-runner", str(first), "--kimi-runner", str(second),
            "--prompt", str(tmp_path / "prompt"), "--system", str(tmp_path / "system"),
            "--check-convergence", "--check-review-contract", "--fallback-mode", "off",
            "--models", "codex/named-one,kimi/named-two" + (",provider/named-three" if third_exit is not None else ""),
            "--no-parallel", *map(str, extra),
        ]
        if third_exit is not None:
            argv += ["--opencode-runner", runner(tmp_path / "third", after=f"exit {third_exit}")]
        monkeypatch.setattr(sys, "argv", argv)
        assert launcher.main() == expected, (out / "meta.json").read_text()
        return json.loads((out / "meta.json").read_text())

    return run


def test_review_agreement_is_independent_of_low_word_overlap(panel, tmp_path):
    runner(tmp_path / "first", explanation="Inputs boundaries compatibility implementation")
    runner(tmp_path / "second", explanation="Execution evidence confirms requirements")
    meta = panel("--convergence-threshold", "1")
    info = meta["convergence"]
    assert info["converged"] and info["panel_complete"] and info["verdict_agreement"]
    assert info["review_consensus"] == "approved"
    assert info["lexical_threshold_met"] is False
    assert info["scientific_acceptance"] == "not_assessed"
    assert meta["review_input_freshness"]["target_status"] == "UNTRACKED"
    for seat in meta["agents"]:
        evidence = seat["independence_evidence"]
        assert evidence["input_framing"] == evidence["method"] == "not_machine_verified"


def test_identical_negative_verdicts_do_not_converge(panel, tmp_path):
    for name in ("first", "second"):
        runner(tmp_path / name, "FAIL", "Insufficient evidence.")
    info = panel()["convergence"]
    assert info["lexical_threshold_met"] and info["verdict_agreement"]
    assert info["review_consensus"] == "rejected"
    assert not info["converged"]


@pytest.mark.parametrize("code,reason", [(1, "exit_code_1"), (124, "hard_budget_exhausted"),
                                          (125, "attempt_budget_exhausted")])
def test_quorum_without_the_third_report_is_incomplete(panel, code, reason):
    meta = panel(third_exit=code, expected=1)
    third = meta["agents"][2]
    assert third["failure_reason"] == reason and third["failure_class"] == "infrastructure"
    assert third["timed_out"] == (code == 124)
    assert third["verdict"] is None and third["contract_ok"] is False
    info = meta["convergence"]
    assert info["quorum_satisfied"] and not info["panel_complete"]
    assert info["review_consensus"] == "incomplete"
    assert not info["converged"] and not info["verdict_agreement"]


def test_only_effective_inputs_and_declared_targets_are_bound(panel, tmp_path):
    target, other = tmp_path / "target", tmp_path / "other"
    meta = panel("--review-target", target, "--review-target", other,
                 "--backend-system", "codex=none", "--backend-system", f"kimi={other}",
                 "--backend-prompt", f"codex={other}")
    status = meta["review_input_freshness"]
    assert status["status"] == status["target_status"] == "FRESH"
    entries = json.loads(Path(status["manifest"]).read_text())["file_inputs"]
    assert {Path(item["path"]) for item in entries if item["kind"] == "declared_target"} == {target, other}
    assert {(item["backend"], item["kind"], Path(item["path"]).name) for item in entries
            if "backend" in item} == {("kimi", "system_prompt", "other"),
                                      ("codex", "user_prompt", "other"),
                                      ("kimi", "user_prompt", "prompt")}
    (tmp_path / "system").unlink()  # Neither seat saw the default.
    out = tmp_path / "review"
    assert freshness.verify_review_dir(out)[0]["status"] == "FRESH"
    target.write_text("Edited after review.")
    report, _ = freshness.verify_review_dir(out)
    assert report["target_status"] == report["status"] == "STALE"


def test_preflight_drift_returns_freshness_exit_without_dispatch(panel, tmp_path, monkeypatch):
    target = tmp_path / "target"
    check = launcher.PanelInputs.check

    def change_before_check(self, *, before):
        assert before
        target.write_text("Changed after input binding.")
        return check(self, before=before)

    monkeypatch.setattr(launcher.PanelInputs, "check", change_before_check)
    monkeypatch.setattr(launcher, "_run_one", lambda **kw: pytest.fail("unexpected dispatch"))
    meta = panel("--review-target", target, expected=86)
    assert meta["agents"] == [] and meta["review_input_freshness"]["status"] == "STALE"


@pytest.mark.parametrize("filename, status", [
    ("other", "STALE"), ("target", "STALE"), ("review/inputs/review_input_manifest.json", "UNVERIFIABLE"),
])
def test_drift_during_dispatch_disqualifies_all_current_credit(panel, tmp_path, filename, status):
    runner(tmp_path / "second", after=f"echo ' ' >> {shlex.quote(str(tmp_path / filename))}")
    meta = panel("--review-target", tmp_path / "target", "--backend-prompt", f"codex={tmp_path / 'other'}",
                 expected=86)
    assert meta["review_input_freshness"]["status"] == status
    assert all(seat["success"] and not seat["completed_eligible"] for seat in meta["agents"])
    assert meta["independence"]["completed_eligible_count"] == 0
    assert not meta["convergence"]["evaluated_outputs"] and not meta["convergence"]["converged"]
    assert "reviewer_a" not in meta
    assert json.loads((tmp_path / "review/pre_review_freshness.json").read_text())["status"] == "FRESH"


def test_output_alias_cannot_replace_a_target_or_duplicate_a_vote(panel, tmp_path):
    target = tmp_path / "target"
    before = target.read_bytes()
    meta = panel("--review-target", target, "--backend-output", f"codex={target}", expected=2)
    assert meta["status"] == "input_error" and target.read_bytes() == before
    meta = panel("--backend-output", "codex=report", "--backend-output", "kimi=report", expected=2)
    assert meta["status"] == "input_error" and "distinct" in meta["error"]


def test_assembled_review_refuses_project_packet_substitution(tmp_path, monkeypatch):
    import review_one
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".git").mkdir()
    (tmp_path / ".nullius").mkdir()
    override = tmp_path / "override"
    override.write_text("Other instructions")
    target = tmp_path / "target"
    target.write_text("Current source")
    (tmp_path / ".nullius/review-swarm.json").write_text(json.dumps({
        "backend_prompt": {"codex": str(override)},
    }))
    out = tmp_path / "review"
    rc = review_one.main(["--model", "codex/named-one", "--artifact", str(target),
                          "--codex-runner", runner(tmp_path / "first"), "--out-dir", str(out),
                          "--use-project-config"])
    assert rc == 2
    meta = json.loads((out / "meta.json").read_text())
    assert "assembled review cannot replace" in meta["error"]
    assert not list(out.glob("agent_*"))


@pytest.mark.parametrize("kind", ["prior", "hardlink", "symlink", "sidecar", "partial"])
def test_outputs_must_be_fresh_before_any_dispatch(panel, tmp_path, kind):
    dst = tmp_path / "old-output"
    original = tmp_path / "target"
    stale = json.dumps({"verdict": "PASS", "blocking_issues": [], "summary": "Previously reviewed."})
    if kind == "prior":
        dst.write_text(stale)
    elif kind == "hardlink":
        dst.hardlink_to(original)
    elif kind == "sidecar":
        Path(str(dst) + ".runtime-observation.json").hardlink_to(original)
    elif kind == "partial":
        Path(str(dst) + ".partial").hardlink_to(original)
    else:
        dst.symlink_to(tmp_path / "absent")
    marker = tmp_path / "started"
    for runner_path in ("first", "second"):
        (tmp_path / runner_path).write_text(f"touch {shlex.quote(str(marker))}\n")
    meta = panel("--review-target", original, "--backend-output", f"codex={dst}", expected=2)
    assert meta["status"] == "input_error" and not marker.exists()
    assert original.read_text() == "Contents of target."
    if kind == "prior":
        assert dst.read_text() == stale


@pytest.mark.parametrize("suffix", ["", ".partial", ".attempts", ".runtime-observation.json"])
def test_output_created_by_another_seat_cannot_supply_a_verdict(panel, tmp_path, suffix):
    dst = tmp_path / "second-report"
    collision = Path(str(dst) + suffix)
    runner(tmp_path / "first", after=f'cp "$2" {shlex.quote(str(collision))}\n')
    meta = panel("--backend-output", f"kimi={dst}", expected=1)
    first, second = meta["agents"]
    assert collision.read_bytes() == Path(first["out"]).read_bytes()
    assert second["failure_reason"] == "output_collision"
    assert second["failure_class"] == "configuration"
    assert second["verdict"] is None and second["contract_ok"] is False
    assert second["seat_budget"]["runner_invocations"] == 0
    assert not meta["convergence"]["converged"]
    assert meta["independence"]["completed_eligible_count"] == 1


def test_single_review_summary_never_reports_a_foreign_verdict(tmp_path, monkeypatch, capsys):
    import review_one
    artifact = tmp_path / "artifact"
    artifact.write_text("Source.")
    out = tmp_path / "review"
    launch = launcher._run_one

    def collide(**kwargs):
        kwargs["output_path"].write_text(json.dumps({
            "verdict": "PASS", "blocking_issues": [], "summary": "Previously reviewed.",
        }))
        return launch(**kwargs)

    monkeypatch.setattr(launcher, "_run_one", collide)
    assert review_one.main(["--model", "codex/named-one", "--artifact", str(artifact),
                            "--codex-runner", runner(tmp_path / "first"), "--out-dir", str(out)]) == 2
    summary = capsys.readouterr().out
    assert "verdict: NONE" in summary and "contract_ok: false" in summary


def test_reused_session_disqualifies_both_seats(panel, monkeypatch):
    run = launcher._run_with_timeout

    def share(*args, **kwargs):
        result = run(*args, **kwargs)
        result["observed_sessions"] = [("opencode", "shared")]
        return result

    monkeypatch.setattr(launcher, "_run_with_timeout", share)
    meta = panel()
    assert not meta["convergence"]["converged"]
    assert meta["independence"]["completed_eligible_count"] == 0
    assert all(seat["independence_evidence"]["session"] == "shared" for seat in meta["agents"])


def test_explicit_options_win_even_at_default_values(tmp_path, monkeypatch):
    cfg = tmp_path / "policy.json"
    cfg.write_text(json.dumps({"models": "codex/alternative", "max_attempts": 2,
                               "timeout_secs": 45, "convergence_threshold": 0.88}))
    argv = ["run_multi_task.py", "--config", str(cfg), "--out-dir", str(tmp_path),
            "--system", "system", "--prompt", "prompt", "--model", "provider/selected",
            "--timeout-secs=0"]
    monkeypatch.setattr(sys, "argv", argv)
    args = launcher._parse_args()
    assert args.timeout_secs == 0 and args.max_attempts == 2 and args.convergence_threshold == 0.88
    assert args.model == "provider/selected" and not args.models
    cfg.write_text(json.dumps({"max_attempts": True}))
    with pytest.raises(SystemExit):
        launcher._parse_args()


def test_assembled_output_cannot_be_redirected_and_symlink_tracks_changes(tmp_path, monkeypatch):
    import review_one
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("REVIEW_SWARM_NO_AUTO_CONFIG", raising=False)
    (tmp_path / ".git").mkdir()
    config = tmp_path / ".nullius/review-swarm.json"
    config.parent.mkdir()
    target = tmp_path / "target"
    target.write_text("Original.")
    alias = tmp_path / "current"
    alias.symlink_to(target)
    config.write_text(json.dumps({"backend_output": {"codex": str(target)}}))
    argv = ["--use-project-config", "--model", "codex/named-one", "--artifact", str(alias),
            "--codex-runner", runner(tmp_path / "runner"), "--out-dir"]
    assert review_one.main([*argv, str(tmp_path / "unsafe")]) == 2
    assert target.read_text() == "Original."
    config.unlink()
    out = tmp_path / "clean"
    assert review_one.main([*argv, str(out)]) == 0
    alias.unlink()
    alias.symlink_to(config)
    config.write_text("{}")
    assert freshness.verify_review_dir(out)[0]["status"] == "STALE"


@pytest.mark.parametrize("change", ["report", "delete", "modify"])
def test_other_seat_cannot_reverse_the_observed_decision(panel, tmp_path, change):
    runner(tmp_path / "first", decision="FAIL" if change == "report" else "PASS")
    # Discover the path from the receipt, independent of the file-name slug.
    directory = shlex.quote(str(tmp_path / "review"))
    command = 'set -- ' + directory + '/*.runtime-observation.json\n'
    command += {
        "report": 'cp "$saved" "${1%.runtime-observation.json}"',
        "delete": 'rm "$1"',
        "modify": 'echo "{}" > "$1"',
    }[change]
    runner(tmp_path / "second", after='saved="$2"\n' + command + '\n')
    meta = panel(expected=1)
    assert meta["agents"][0]["failure_reason"] == "output_changed"
    assert meta["agents"][0]["verdict"] is None
    assert not meta["convergence"]["converged"]
    assert meta["independence"]["completed_eligible_count"] == 1


@pytest.mark.parametrize("mode,credits", [("control", 2), ("reuse", 0), ("overwrite", 1)])
def test_prompt_only_capture_keeps_both_sessions_and_original_events(tmp_path, monkeypatch, mode, credits):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    monkeypatch.setenv("PANEL_MODE", mode)
    monkeypatch.setenv("PANEL_OUT", str(tmp_path / "review"))
    roster = {"version": 1, "policy": {"cross_family_minimum": 2}, "families": {
        label: {"runner": "opencode", "models": {"default": f"provider/{label}"}} for label in ("one", "two")}}
    (tmp_path / "agents.json").write_text(json.dumps(roster))
    for name in ("system", "prompt"):
        (tmp_path / name).write_text(name)
    fake = tmp_path / "opencode"
    fake.write_text("""#!/usr/bin/env python3
import json, os, sys, uuid
from pathlib import Path
sys.stdin.read()
mode = os.environ["PANEL_MODE"]
old = list(Path(os.environ["PANEL_OUT"]).glob("*.runtime-observation.json"))
if old and mode == "overwrite":
    next(old[0].parent.glob("*.attempts/run.*/attempt_1.stdout")).write_text("changed")
session = 'shared' if mode == 'reuse' else str(uuid.uuid4())
report = dict(verdict='PASS', blocking_issues=[], summary='No issues.')
print(json.dumps(dict(type='text',sessionID=session,part=dict(messageID='last',text=json.dumps(report)))))
print(json.dumps(dict(type='step_finish',sessionID=session,part=dict(messageID='last',reason='stop',
    tokens=dict(input=300,output=50,reasoning=0,cache=dict(read=0,write=0))))))
""")
    fake.chmod(0o700)
    monkeypatch.setattr(sys, "argv", [
        "run_multi_task.py", "--system", "system", "--prompt", "prompt", "--out-dir", "review",
        "--agents-file", "agents.json", "--models", "family:one,family:two", "--no-parallel",
        "--backend-system", "opencode=none", "--check-convergence", "--check-review-contract",
    ])
    code = launcher.main()
    meta = json.loads((tmp_path / "review/meta.json").read_text())
    assert code == (1 if mode == "overwrite" else 0), meta
    assert meta["independence"]["completed_eligible_count"] == credits
    assert meta["convergence"]["converged"] == (credits == 2)
    seat = meta["agents"][-1]
    args = Path(seat["capture_receipt"]), Path(seat["out"])
    prompt = hashlib.sha256(b"prompt").hexdigest()
    verify = launcher.runtime_capture_observation.verify_capture_observation
    assert set(verify(*args, [prompt])["request"]) == {"prompt"}
    with pytest.raises(ValueError, match="request mismatch"):
        verify(*args, [prompt, hashlib.sha256(b"system").hexdigest()])


@pytest.mark.parametrize("flag,value", [("--model", ""), ("--models", ""), ("--models", "one, ,two")])
@pytest.mark.parametrize("configured", [True, False])
def test_empty_selectors_never_start_a_default_panel(tmp_path, monkeypatch, flag, value, configured):
    monkeypatch.setattr(launcher, "_get_available_models", lambda: pytest.fail("unexpected model rotation"))
    for name in ("prompt", "system"):
        (tmp_path / name).write_text(name)
    opts = [flag, value]
    if configured:
        path = tmp_path / "config.json"
        path.write_text(json.dumps({flag[2:]: value}))
        opts = ["--config", str(path)]
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(sys, "argv", ["launcher", "--out-dir", "out", "--system", "system",
                                       "--prompt", "prompt", *opts])
    assert launcher.main() == 2
    assert json.loads((tmp_path / "out/meta.json").read_bytes())["status"] == "input_error"


@pytest.mark.parametrize("diff", ["", "   "])
def test_diff_needs_a_nonempty_revision_range(tmp_path, diff):
    import review_one
    out = tmp_path / "out"
    assert review_one.main(["--model", "codex/one", "--diff", diff, "--out-dir", str(out)]) == 2
    assert not out.exists()


@pytest.mark.parametrize("cfg", ['{"max_attempts":0, "max_attempts":1}',
                                  '{"max_prompt_bytes":10000,"max_prompt_chars":8}',
                                  '{"model":"a", "models":"b"}'])
def test_ambiguous_review_config_does_not_dispatch(tmp_path, monkeypatch, cfg):
    path = tmp_path / "config.json"
    path.write_text(cfg)
    monkeypatch.setattr(sys, "argv", ["launcher", "--config", str(path), "--out-dir", str(tmp_path),
                                      "--system", "system", "--prompt", "prompt"])
    with pytest.raises(SystemExit):
        launcher._parse_args()


def test_explicit_prompt_limit_replaces_configured_unit(panel, tmp_path):
    path = tmp_path / "config.json"
    path.write_text('{"max_prompt_bytes":99999}')
    meta = panel("--config", path, "--max-prompt-chars", "1", expected=2)
    assert meta["status"] == "prompt_guard_error"


@pytest.mark.parametrize("kind", ["system", "prompt", "artifact"])
def test_whitespace_only_review_inputs_fail_before_launch(panel, tmp_path, kind):
    import review_one
    source = tmp_path / kind
    source.write_text("  \n\t")
    if kind == "artifact":
        out = tmp_path / "out"
        assert review_one.main(["--model", "codex/test", "--artifact", str(source),
                                "--out-dir", str(out)]) == 2
        assert not out.exists()
    else:
        meta = panel(expected=2)
        assert meta["status"] == "input_error"


def test_single_seat_cli_limit_survives_project_settings(tmp_path, monkeypatch):
    import review_one
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    config = tmp_path / ".nullius/review-swarm.json"
    config.parent.mkdir()
    config.write_text('{"max_prompt_bytes":1}')
    (tmp_path / "source").write_text("Check this input.")
    out = tmp_path / "review"
    assert review_one.main(["--model", "codex/named-one", "--artifact", "source", "--out-dir", str(out),
                            "--use-project-config", "--max-prompt-chars", "100000",
                            "--codex-runner", runner(tmp_path / "runner")]) == 0
    assert json.loads((out / "meta.json").read_text())["config_path"] == str(config)
