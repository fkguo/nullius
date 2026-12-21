"""Exercise the copied panel with local, prompt-bound test replies only."""
import json
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

from test_agent_roster import native_vote_args, write_native_votes
from test_run_panel_mock import (
    ROSTER, SKILL_DIR, build_materials, runner_script_stub, write_roster,
)

BACKENDS = {"codex": "codex", "claude-cli": "claude", "kimi": "kimi",
            "opencode": "opencode", "gemini": "gemini"}

# Replace the launcher too. No host configuration, signing or CLI is used.
LAUNCHER = """
import subprocess, sys
from pathlib import Path
def arg(name):
    return sys.argv[sys.argv.index(name) + 1]
backend = arg('--models').split('/')[0]
target = Path(arg('--out-dir')) / arg('--backend-output').split('=')[1]
subprocess.run(['bash', arg('--' + backend + '-runner'),
                '--out', str(target), '--prompt-file', arg('--prompt')], check=True)
"""


@pytest.fixture
def panel(tmp_path):
    root = tmp_path / "skills"
    for folder in ("scripts", "prompts"):
        shutil.copytree(SKILL_DIR / folder, root / SKILL_DIR.name / folder)
    materials, _ = build_materials(tmp_path)
    scripts = root / SKILL_DIR.name / "scripts"
    fake = tmp_path / "bin"
    fake.mkdir()
    output = tmp_path / "panel"
    roster = write_roster(tmp_path, {
        "version": 1,
        "families": {key: {"runner": key, "models": {"default": "test-" + key}}
                     for key in BACKENDS},
        "policy": ROSTER["policy"],
    })
    for backend in BACKENDS.values():
        exe = fake / backend
        exe.write_text('#!/bin/sh\necho ' + backend + ' >> "$HOME/calls"\n' +
                       runner_script_stub("a"), encoding="utf-8")
        exe.chmod(0o755)

    def run(*args, native=False, **env):
        return subprocess.run(
            [sys.executable, "-B", str(scripts / "run_panel.py"),
             "--materials-dir", str(materials), "--out-dir", str(output),
             *([] if native else ["--roster", str(roster)]), *args],
            env={"PATH": str(fake) + ":/usr/bin:/bin", "HOME": str(tmp_path), "TMPDIR": str(tmp_path), **env},
            cwd=tmp_path, text=True, capture_output=True, timeout=20,
        )

    return run


def add_fake_routes(tmp_path):
    root = tmp_path / "skills"
    for package in ["review-swarm", *(name + "-cli-runner" for name in BACKENDS.values())]:
        scripts = root / package / "scripts"
        shutil.copytree(SKILL_DIR.parent / package / "scripts", scripts)
        if package == "review-swarm":
            (scripts / "bin/run_multi_task.py").write_text(LAUNCHER)
        else:
            backend = package.split("-")[0]
            (scripts / f"run_{backend}.sh").write_text(f'exec {backend} "$@"\n')


def test_single_install_lists_missing_siblings_and_collects_native(panel, tmp_path):
    result = panel("--check-runners")
    assert result.returncode == 1
    for label, backend in BACKENDS.items():
        assert f"({label})" in result.stderr
        assert f"{backend}-cli-runner/scripts/run_{backend}.sh" in result.stderr
    assert "review-swarm/scripts/bin/run_multi_task.py" in result.stderr
    assert not (tmp_path / "panel").exists()
    assert panel("--check-runners", native=True).returncode == 0
    votes = write_native_votes(tmp_path, ["a", "tie", "b"], tmp_path / "materials")
    collected = panel(*native_vote_args(votes), native=True)
    assert collected.returncode == 0, collected.stderr
    report = json.loads((tmp_path / "panel/panel_run_report.json").read_text())
    assert report["independence"] == "single_family" and not report["independent_runners"]
    assert not (tmp_path / "calls").exists()


@pytest.mark.parametrize("missing", [
    "review-swarm/scripts/bin/verify_review_freshness.py",
    "review-swarm/scripts/bin/opencode_capture.py",
    "codex-cli-runner/scripts/client_compat.py",
    "claude-cli-runner/scripts/complete_assistant_text.py",
    "kimi-cli-runner/scripts/process_budget.py",
    "opencode-cli-runner/scripts/process_budget.py",
    "gemini-cli-runner/scripts/client_compat.py",
    "gemini-cli-runner/scripts/run_gemini.sh",
])
def test_missing_helper_stops_every_dispatch(panel, tmp_path, missing):
    add_fake_routes(tmp_path)
    (tmp_path / "skills" / missing).unlink()
    for result in (panel("--check-runners"), panel()):
        assert result.returncode == 1
        assert missing in result.stderr
    assert not (tmp_path / "panel/raw").exists()
    assert not (tmp_path / "calls").exists()


def test_preflight_uses_only_selected_routes(panel, tmp_path):
    add_fake_routes(tmp_path)
    (tmp_path / "bin/claude").unlink()
    result = panel("--check-runners")
    assert result.returncode == 1 and "executable claude" in result.stderr
    assert panel("--check-runners", "--families", "gemini").returncode == 0
    assert not (tmp_path / "calls").exists()


def test_complete_routes_dispatch_once_and_bind_each_reply(panel, tmp_path):
    add_fake_routes(tmp_path)
    result = panel("--check-runners")
    assert result.returncode == 0, result.stderr
    assert not (tmp_path / "panel").exists()
    assert not (tmp_path / "calls").exists()
    result = panel()
    assert result.returncode == 0, result.stderr
    report = json.loads((tmp_path / "panel/panel_run_report.json").read_text())
    assert set(report["families_present"]) == set(BACKENDS)
    assert sorted((tmp_path / "calls").read_text().splitlines()) == sorted(BACKENDS.values())
    for key in BACKENDS:
        raw = tmp_path / f"panel/raw/{key}/attempt1/vote_raw.txt"
        assert report["judge_prompt_sha256"] in raw.read_text()


def test_kimi_preflight_uses_configured_executable(panel, tmp_path):
    add_fake_routes(tmp_path)
    custom = tmp_path / "custom kimi"
    result = panel("--check-runners", KIMI_BIN=str(custom))
    assert result.returncode == 1 and str(custom) in result.stderr
    (tmp_path / "bin/kimi").rename(custom)
    assert panel("--check-runners", KIMI_BIN=str(custom)).returncode == 0
    assert not (tmp_path / "calls").exists()


def test_runner_cwd_and_opencode_allowance(panel, tmp_path):
    add_fake_routes(tmp_path)
    for backend, line in [("opencode", 'echo "$@" > "$HOME/args"'),
                          ("gemini", 'pwd -P > "$HOME/gemini-dir"')]:
        script = tmp_path / "skills" / (backend + "-cli-runner") / "scripts" / f"run_{backend}.sh"
        script.write_text(line + "\n" + script.read_text())
    assert panel("--timeout-secs", "0").returncode != 0
    assert not (tmp_path / "calls").exists()
    result = panel("--timeout-secs", "10")
    assert result.returncode == 0, result.stderr
    assert "--timeout-secs 10" in (tmp_path / "args").read_text()
    workdir = Path((tmp_path / "gemini-dir").read_text().strip())
    assert workdir != tmp_path.resolve() and not workdir.exists()


def test_gemini_stops_late_replies_and_ordinary_child_processes(tmp_path):
    import time
    import run_panel

    ready = tmp_path / "ready"
    late = tmp_path / "late"
    command = ["bash", "-c", 'touch "$1"; (sleep 1; touch "$2") & wait', "probe", str(ready), str(late)]
    with pytest.raises(subprocess.TimeoutExpired):
        run_panel.run_gemini(command, 0.6)
    assert ready.is_file()
    time.sleep(0.2)
    assert not late.exists()
