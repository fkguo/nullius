#!/usr/bin/env python3
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path


TESTS_DIR = Path(__file__).resolve().parent
SKILL_ROOT = TESTS_DIR.parent
CONFIG_TEMPLATE = SKILL_ROOT / "assets" / "research_team_config_template.json"
RUN_TEAM_CYCLE = SKILL_ROOT / "scripts" / "bin" / "run_team_cycle.sh"

sys.path.insert(0, str(SKILL_ROOT / "scripts" / "lib"))

from team_config import DEFAULT_CONFIG


def test_template_and_library_defaults_keep_sidecar_opt_in() -> None:
    cfg = json.loads(CONFIG_TEMPLATE.read_text(encoding="utf-8"))

    assert cfg["sidecar_review"]["enabled"] is False
    assert DEFAULT_CONFIG["sidecar_review"]["enabled"] is False
    assert cfg["sidecar_reviews"] == []
    assert cfg["sidecar_review"]["system_prompt"] == "prompts/_system_member_c_numerics.txt"
    assert DEFAULT_CONFIG["sidecar_review"]["model"] == ""


def test_template_and_library_defaults_use_host_native_subagent_members() -> None:
    cfg = json.loads(CONFIG_TEMPLATE.read_text(encoding="utf-8"))

    assert cfg["member_a"]["runner_kind"] == "host_native"
    assert cfg["member_b"]["runner_kind"] == "host_native"
    assert cfg["member_a"]["reasoning_effort"] == "auto"
    assert cfg["member_b"]["reasoning_effort"] == "auto"
    assert DEFAULT_CONFIG["member_a"]["runner_kind"] == "host_native"
    assert DEFAULT_CONFIG["member_b"]["runner_kind"] == "host_native"


def test_full_scaffold_config_keeps_sidecar_disabled_by_default(tmp_path: Path) -> None:
    root = tmp_path / "proj"
    result = subprocess.run(
        [
            "bash",
            str(SKILL_ROOT / "scripts/bin/scaffold_research_workflow.sh"),
            "--root",
            str(root),
            "--project",
            "Sidecar Opt-in Demo",
            "--full",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stdout

    cfg = json.loads((root / "research_team_config.json").read_text(encoding="utf-8"))

    assert cfg["sidecar_review"]["enabled"] is False
    assert cfg["sidecar_reviews"] == []
    assert cfg["member_a"]["runner_kind"] == "host_native"
    assert cfg["member_b"]["runner_kind"] == "host_native"
    assert (root / "scripts" / "run_codex.sh").is_file()
    assert (root / "prompts" / "_system_member_c_numerics.txt").is_file()


def test_team_cycle_does_not_switch_member_providers_automatically() -> None:
    script = RUN_TEAM_CYCLE.read_text(encoding="utf-8")

    assert "member-b-fallback" not in script
    assert "choose_member_b_fallback" not in script
    assert "auto-falling back" not in script
    assert "falling back to" not in script
    assert "runner-kind=host_native requires" in script


def test_repeated_scaffolding_preserves_project_choices(tmp_path: Path) -> None:
    root = tmp_path / "proj"
    argv = ["bash", str(SKILL_ROOT / "scripts/bin/scaffold_research_workflow.sh"),
            "--root", str(root), "--project", "Reentry"]
    subprocess.run([*argv, "--full", "--with-hep-provider"], check=True, capture_output=True)
    path = root / "research_team_config.json"
    config = json.loads(path.read_bytes())
    assert config["features"]["hep_workspace_gate"] is True
    config["member_a"]["model"] = "local-choice"
    original = json.dumps(config, indent=4).encode()
    path.write_bytes(original)
    for options in (["--full"], ["--with-hep-provider"]):
        subprocess.run([*argv, *options], check=True, capture_output=True)
        assert path.read_bytes() == original


def test_draft_route_must_agree_with_argv_and_symlink(tmp_path):
    route = SKILL_ROOT / "scripts/bin/authorize_review_routes.py"
    real = tmp_path / "run_codex.sh"
    real.touch()
    alias = tmp_path / "run_gemini.sh"
    alias.symlink_to(real)
    for filename, explicit, ok in [(alias, "", False), (real, "gemini", False),
                                    (real, "", True), (tmp_path / "wrapper", "codex", True)]:
        result = subprocess.run([sys.executable, str(route), "--root", str(tmp_path),
                                 "--draft", str(filename), "test", explicit], input="",
                                capture_output=True, text=True)
        assert (result.returncode == 0) == ok, result.stderr
        if ok:
            assert result.stdout.strip() == "codex"


def test_macro_defaults_and_existing_bad_config(tmp_path: Path) -> None:
    config = json.loads(CONFIG_TEMPLATE.read_bytes())
    expansions = config["latex_macro_hygiene"]["expansions"]
    assert expansions == DEFAULT_CONFIG["latex_macro_hygiene"]["expansions"]
    assert expansions["Rc"] == r"{\mathcal{R}}"
    assert config["markdown_math_portability"]["_note2"] == DEFAULT_CONFIG["markdown_math_portability"]["_note2"]
    cfg_path = tmp_path / "research_team_config.json"
    cfg_path.write_bytes(CONFIG_TEMPLATE.read_bytes())
    notebook = tmp_path / "math.md"
    source = "$" + ", ".join("\\" + key for key in expansions) + "$\n"
    notebook.write_text(source)
    argv = [sys.executable, str(SKILL_ROOT / "scripts/bin/fix_markdown_latex_macros.py"),
            "--in-place", "--root", str(notebook)]
    subprocess.run(argv, check=True)
    assert notebook.read_text() == "$" + ", ".join(expansions.values()) + "$\n"
    notebook.write_text(source)
    expansions["Rc"] = r"{\\mathcal{R}}"
    cfg_path.write_text(json.dumps(config))
    bad = subprocess.run(argv, capture_output=True, text=True)
    assert bad.returncode != 0 and "doubled backslash" in bad.stderr
    assert notebook.read_text() == source


def test_membrane_route_requires_exact_approved_url(tmp_path, monkeypatch):
    monkeypatch.setenv("MEMBRANE_API_KEY_ENV", "OFFLINE_TEST_KEY")
    monkeypatch.setenv("OFFLINE_TEST_KEY", "dummy")
    monkeypatch.setenv("MEMBRANE_MODEL", "fixture")
    route = SKILL_ROOT / "scripts/bin/authorize_review_routes.py"
    approved = "https://example.invalid/approved"
    for url, allowed, ok in [(approved, approved, True), (approved, "", False),
                             (approved + "/other", approved, False),
                             ("https://user@example.invalid", "https://user@example.invalid", False),
                             ("http://example.invalid", "http://example.invalid", False),
                             ("http://localhost:8000", "http://localhost:8000", True)]:
        monkeypatch.setenv("MEMBRANE_API_BASE_URL", url)
        result = subprocess.run([sys.executable, str(route), "--root", str(tmp_path),
                                 "--membrane", "fixture", "--allow-membrane-url", allowed],
                                input="", capture_output=True, text=True)
        assert (result.returncode == 0) == ok, (url, allowed, result.stderr)
        assert "dummy" not in result.stderr


def test_wrapper_refuses_missing_skill_and_gate_hints_own_installation(tmp_path, monkeypatch):
    import shlex
    monkeypatch.setenv("SKILL_DIR", str(tmp_path / "missing"))
    for name in ["run_autopilot.sh", "export_paper_bundle.sh", "run_full_cycle.sh"]:
        result = subprocess.run(["bash", str(SKILL_ROOT / "assets" / name)], cwd=tmp_path,
                                capture_output=True, text=True)
        assert result.returncode == 2 and "set SKILL_DIR" in result.stderr
    root = tmp_path / "with space"
    root.mkdir()
    notes = root / "research_contract.md"
    notes.write_text("Contract")
    (root / "research_team_config.json").write_text('{"features":{"agents_anchor_gate":true}}')
    failed = subprocess.run([sys.executable, str(SKILL_ROOT / "scripts/gates/check_agents_anchor.py"),
                            "--notes", str(notes)], capture_output=True, text=True)
    assert failed.returncode == 1
    argv = shlex.split(failed.stdout.split("scaffold: ", 1)[1])
    assert argv[:4] == ["bash", str(SKILL_ROOT / "scripts/bin/scaffold_research_workflow.sh"),
                        "--root", str(root.resolve())]


def test_sidecar_cannot_write_a_member_report(tmp_path):
    notes = tmp_path / "research_contract.md"
    notes.write_text("Fixture")
    config = tmp_path / "research_team_config.json"
    for suffixes in [("member_a",), ("Member_B",), ("consult", "CONSULT")]:
        config.write_text(json.dumps({"sidecar_reviews": [
            {"enabled": True, "runner": "codex", "tag_suffix": suffix} for suffix in suffixes
        ]}))
        result = subprocess.run([sys.executable, str(SKILL_ROOT / "scripts/bin/team_cycle_sidecar_probe.py"),
                                 "--notes", str(notes)], capture_output=True, text=True)
        assert result.returncode and "conflicts with another report" in result.stderr
