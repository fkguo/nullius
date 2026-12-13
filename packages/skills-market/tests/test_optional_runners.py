"""Selective installation reports optional packages without selecting them."""
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[3]
INSTALL = ROOT / "packages/skills-market/scripts/install_skill.py"


def test_optional_packages_are_visible_in_the_plan_and_preserve_native_closure(tmp_path):
    target = tmp_path / "copied skills"
    skill = "idea-pairwise-match"
    command = [sys.executable, "-B", str(INSTALL), "--platform", "codex", "--package", skill,
               "--source-root", str(ROOT), "--target-root", str(target), "--strict-deps"]

    def run(*extra):
        env = {"HOME": str(tmp_path), "TMPDIR": str(tmp_path), "PATH": "/usr/bin:/bin",
               "UV_OFFLINE": "1", "UV_NO_INDEX": "true", "PIP_NO_INDEX": "1"}
        proc = subprocess.run(command + list(extra), env=env, text=True, capture_output=True, timeout=30)
        assert proc.returncode == 0, proc.stderr
        return proc.stdout

    plan = run("--dry-run")
    assert not target.exists()
    run()
    assert [path.name for path in target.iterdir()] == [skill]
    requirements = json.loads((target / skill / "scripts/runner_requirements.json").read_text())
    assert set(requirements["runners"]) == {"codex", "claude-cli", "gemini", "kimi", "opencode"}
    assert set(requirements["packages"]) == {dep for names in requirements["runners"].values() for dep in names}
    for runner, names in requirements["runners"].items():
        assert f"optional {runner} requires {', '.join(names)} (not selected: {', '.join(names)})" in plan
    options = [arg for name in requirements["packages"] for arg in ("--package", name)]
    full_plan = run("--force", "--dry-run", *options)
    assert full_plan.count("(packages selected)") == len(requirements["runners"])
    run("--force", *options)
    for name, files in requirements["packages"].items():
        for relative in files:
            assert (target / name / relative).read_bytes() == (ROOT / "skills" / name / relative).read_bytes()
