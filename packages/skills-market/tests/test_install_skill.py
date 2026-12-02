from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import pathlib
import shutil
import subprocess
import sys
import zipfile

import pytest
from types import ModuleType, SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from install_skill_runtime import python_runtime
from install_skill_runtime.cli import main as install_main
from install_skill_runtime.market_index import default_market_root, load_json
from install_skill_runtime.python_runtime import python_bin_relative_path
from install_skill_runtime.source_payload import collect_payload_files, sensitive_file_name
from install_skill_runtime.skill_note import NOTE_START, inject_python_runtime_note


def _write_nullius_workspace(root):
    root.mkdir(parents=True, exist_ok=True)
    (root / "pnpm-workspace.yaml").write_text("packages: []\n")
    (root / "package.json").write_text(json.dumps({"name": "nullius"}))
    package = root / "packages/orchestrator/package.json"
    package.parent.mkdir(parents=True, exist_ok=True)
    package.write_text(json.dumps({"name": "@nullius/orchestrator", "bin": {"nullius": "dist/cli.js"}}))
    for relative in ("packages/orchestrator/src/cli.ts", "packages/literature-workflows/src/index.ts",
                     "packages/project-contracts/src/project_contracts/research_contract.py"):
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("# unit fixture\n")


def _installed_venv_python(install_dir: pathlib.Path) -> pathlib.Path:
    return install_dir.joinpath(*python_bin_relative_path().parts)


def _write_dummy_wheel(dist_dir: pathlib.Path, distribution: str) -> pathlib.Path:
    version = "0.0.1"
    wheel_path = dist_dir / f"{distribution}-{version}-py3-none-any.whl"
    dist_info = f"{distribution}-{version}.dist-info"
    files = {
        f"{distribution}/__init__.py": b'VALUE = "ok"\n',
        f"{dist_info}/WHEEL": b"Wheel-Version: 1.0\nGenerator: tests\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        f"{dist_info}/METADATA": (
            "Metadata-Version: 2.1\n"
            f"Name: {distribution}\n"
            f"Version: {version}\n"
            "Summary: Dummy package\n"
        ).encode("utf-8"),
    }
    record_lines: list[str] = []
    for rel_path, payload in files.items():
        digest = hashlib.sha256(payload).digest()
        encoded = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
        record_lines.append(f"{rel_path},sha256={encoded},{len(payload)}")
    record_lines.append(f"{dist_info}/RECORD,,")
    files[f"{dist_info}/RECORD"] = ("\n".join(record_lines) + "\n").encode("utf-8")
    with zipfile.ZipFile(wheel_path, "w") as archive:
        for rel_path, payload in files.items():
            archive.writestr(rel_path, payload)
    return wheel_path


def _make_market(tmp_path: pathlib.Path, package_id: str, runtime_packages: list[str] | None) -> tuple[pathlib.Path, pathlib.Path]:
    market_root = tmp_path / "market"
    source_root = tmp_path / "source"
    package_dir = market_root / "packages"
    package_dir.mkdir(parents=True)
    skill_dir = source_root / "skills" / package_id
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: sample\n---\n\n# Sample Skill\n\nUse me.\n",
        encoding="utf-8",
    )
    (skill_dir / "run.py").write_text("print('hello')\n", encoding="utf-8")
    package = {
        "package_id": package_id,
        "package_type": "skill-pack",
        "repo": "nullius/skills-market",
        "channel": "dev",
        "version": "0.1.0",
        "summary": "Sample skill",
        "platforms": ["codex", "kimi_code"],
        "source_path": f"skills/{package_id}/SKILL.md",
        "source": {
            "repo": "nullius/skills",
            "ref": "main",
            "subpath": f"skills/{package_id}",
            "include": ["SKILL.md", "run.py"],
            "exclude": [],
        },
    }
    if runtime_packages is not None:
        package["runtime"] = {"python": {"mode": "isolated-venv", "packages": runtime_packages}}
    (package_dir / f"{package_id}.json").write_text(json.dumps(package, indent=2) + "\n", encoding="utf-8")
    (package_dir / "index.json").write_text(
        json.dumps({"index_version": "1.0.0", "updated_at": "2026-03-24T00:00:00Z", "packages": [f"{package_id}.json"]}, indent=2)
        + "\n",
        encoding="utf-8",
    )
    return market_root, source_root


def test_default_market_root_points_to_skills_market_root() -> None:
    script_file = ROOT / "scripts" / "install_skill_runtime" / "cli.py"
    assert default_market_root(script_file) == ROOT


def test_install_skill_dry_run_reports_isolated_runtime(capsys, tmp_path: pathlib.Path) -> None:
    wheel_path = _write_dummy_wheel(tmp_path, "market_dummy_dryrun")
    market_root, source_root = _make_market(tmp_path, "dryrun-skill", [str(wheel_path)])
    rc = install_main(
        ["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root), "--target-root", str(tmp_path / "target"), "--package", "dryrun-skill", "--dry-run"]
    )
    assert rc == 0
    assert "isolated Python runtime (1 package(s))" in capsys.readouterr().out


def test_real_install_uses_skill_local_venv_and_writes_runtime_record(tmp_path: pathlib.Path) -> None:
    distribution = "market_dummy_local_only"
    wheel_path = _write_dummy_wheel(tmp_path, distribution)
    market_root, source_root = _make_market(tmp_path, "runtime-skill", [str(wheel_path)])
    target_root = tmp_path / "target"
    assert install_main(["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root), "--target-root", str(target_root), "--package", "runtime-skill"]) == 0
    install_dir = target_root / "runtime-skill"
    expected_venv_python = python_bin_relative_path().as_posix()
    venv_python = _installed_venv_python(install_dir)
    assert venv_python.is_file()
    local_import = subprocess.run([str(venv_python), "-c", f"import {distribution}; print({distribution}.VALUE)"], text=True, capture_output=True, check=True)
    assert local_import.stdout.strip() == "ok"
    global_import = subprocess.run([sys.executable, "-c", f"import {distribution}"], text=True, capture_output=True)
    assert global_import.returncode != 0
    skill_text = (install_dir / "SKILL.md").read_text(encoding="utf-8")
    assert skill_text.startswith("---\nname: sample\n---\n\n")
    assert NOTE_START in skill_text
    inject_python_runtime_note(install_dir / "SKILL.md", expected_venv_python)
    assert (install_dir / "SKILL.md").read_text(encoding="utf-8").count(NOTE_START) == 1
    install_record = json.loads((install_dir / ".market_install.json").read_text(encoding="utf-8"))
    assert install_record["install_mode"] == "default"
    assert install_record["python_runtime"]["mode"] == "isolated-venv"
    assert install_record["python_runtime"]["venv_python"] == expected_venv_python
    assert "installer_python" not in install_record["python_runtime"]
    assert "packages" not in install_record["python_runtime"]
    assert install_record["python_runtime"]["requested_package_count"] == 1
    assert str(tmp_path) not in json.dumps(install_record)


def test_force_reinstall_replaces_existing_install_and_cleanup_is_fail_closed(tmp_path: pathlib.Path) -> None:
    wheel_path = _write_dummy_wheel(tmp_path, "market_dummy_force")
    market_root, source_root = _make_market(tmp_path, "force-skill", [str(wheel_path)])
    target_root = tmp_path / "target"
    assert install_main(["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root), "--target-root", str(target_root), "--package", "force-skill"]) == 0
    install_dir = target_root / "force-skill"
    (install_dir / "stale.txt").write_text("old\n", encoding="utf-8")
    assert install_main(["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root), "--target-root", str(target_root), "--package", "force-skill", "--force"]) == 0
    assert not (install_dir / "stale.txt").exists()

    failing_market, failing_source = _make_market(tmp_path / "fail", "broken-skill", [str(tmp_path / "missing.whl")])
    fail_target = tmp_path / "fail-target"
    assert install_main(["--platform", "codex", "--market-root", str(failing_market), "--source-root", str(failing_source), "--target-root", str(fail_target), "--package", "broken-skill"]) == 1
    assert not (fail_target / "broken-skill").exists()


def test_non_opt_in_skill_remains_copy_only(tmp_path: pathlib.Path) -> None:
    market_root, source_root = _make_market(tmp_path, "copy-only-skill", None)
    target_root = tmp_path / "target"
    assert install_main(["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root), "--target-root", str(target_root), "--package", "copy-only-skill"]) == 0
    install_dir = target_root / "copy-only-skill"
    assert install_dir.is_dir()
    assert not install_dir.is_symlink()
    assert not (install_dir / ".venv").exists()
    installed_skill = install_dir / "SKILL.md"
    source_skill = source_root / "skills" / "copy-only-skill" / "SKILL.md"
    original_text = installed_skill.read_text(encoding="utf-8")
    assert NOTE_START not in original_text

    source_skill.write_text("---\nname: sample\n---\n\n# Changed Source Skill\n", encoding="utf-8")
    assert installed_skill.read_text(encoding="utf-8") == original_text


def test_kimi_code_platform_installs_to_selected_target_root(tmp_path: pathlib.Path) -> None:
    market_root, source_root = _make_market(tmp_path, "kimi-skill", None)
    target_root = tmp_path / "kimi-target"
    assert (
        install_main(
            [
                "--platform",
                "kimi_code",
                "--market-root",
                str(market_root),
                "--source-root",
                str(source_root),
                "--target-root",
                str(target_root),
                "--package",
                "kimi-skill",
            ]
        )
        == 0
    )
    assert (target_root / "kimi-skill" / "SKILL.md").is_file()


def test_moved_research_team_copy_uses_current_runtime(monkeypatch, tmp_path: pathlib.Path) -> None:
    repo_root = ROOT.parents[1]
    target_root = tmp_path / "target"
    assert install_main(
        [
            "--platform",
            "codex",
            "--market-root",
            str(ROOT),
            "--source-root",
            str(repo_root),
            "--target-root",
            str(target_root),
            "--package",
            "research-team",
        ]
    ) == 0

    records = list(target_root.glob("*/.market_install.json"))
    assert records
    for record in records:
        assert "source_workspace_root" not in json.loads(record.read_text())
        assert str(repo_root) not in record.read_text()
    moved = tmp_path / "another-host" / "skills"
    shutil.copytree(target_root, moved)
    shutil.rmtree(target_root)
    destination_runtime = tmp_path / "another-checkout"
    _write_nullius_workspace(destination_runtime)
    monkeypatch.delenv("NULLIUS_WORKSPACE_ROOT", raising=False)
    module_path = moved / "research-team" / "scripts" / "lib" / "literature_workflow_plan.py"
    spec = importlib.util.spec_from_file_location("installed_literature_workflow_plan", module_path)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    assert isinstance(module, ModuleType)
    spec.loader.exec_module(module)

    captured: dict[str, object] = {}

    def fake_run(command, **kwargs):
        if command == ["nullius", "runtime", "path"]:
            captured["runtime_path_called"] = True
            assert kwargs["timeout"] == 10
            return SimpleNamespace(returncode=0, stdout=str(destination_runtime) + "\n", stderr="")
        cwd, input = kwargs["cwd"], kwargs["input"]
        capture_output, text, check = kwargs["capture_output"], kwargs["text"], kwargs["check"]
        captured["command"] = command
        captured["cwd"] = cwd
        captured["input"] = input
        captured["capture_output"] = capture_output
        captured["text"] = text
        captured["check"] = check
        return SimpleNamespace(returncode=0, stdout='{"entry_tool":"literature_workflows.resolve"}\n', stderr="")

    monkeypatch.setattr(module.subprocess, "run", fake_run)
    payload = module.resolve_workflow_plan(
        recipe_id="literature_landscape",
        phase="prework",
        inputs={"query": "test", "topic": "test"},
    )

    assert payload["entry_tool"] == "literature_workflows.resolve"
    assert captured["runtime_path_called"] is True
    assert captured["cwd"] == str(destination_runtime)
    assert captured["command"][:3] == ["pnpm", "--dir", str(destination_runtime)]
    assert (moved / "research-team" / "assets" / "research_team_config_template.json").is_file()
    assert (moved / "research-team" / "assets" / "knowledge_base_readme_template.md").is_file()


def test_research_team_package_payload_includes_template_assets() -> None:
    repo_root = ROOT.parents[1]
    package = load_json(ROOT / "packages" / "research-team.json")
    source = package["source"]
    assert source["subpath"] == "skills/research-team"

    files = collect_payload_files(
        repo_root / str(source["subpath"]),
        [str(item) for item in source["include"]],
        [str(item) for item in source.get("exclude", [])],
    )
    relative_files = {path.relative_to(repo_root / str(source["subpath"])).as_posix() for path in files}

    assert "assets/research_team_config_template.json" in relative_files
    assert "assets/knowledge_base_readme_template.md" in relative_files


def test_numerical_gate_copy_ships_and_executes_documented_checker(tmp_path):
    repo_root = ROOT.parents[1]
    target_root = tmp_path / "installed-skills"
    assert install_main(
        ["--platform", "codex", "--market-root", str(ROOT),
         "--source-root", str(repo_root), "--target-root", str(target_root),
         "--package", "numerical-reliability-gate"]
    ) == 0
    skill = target_root / "numerical-reliability-gate"
    checker = skill / "scripts/check_reliability_matrix.py"
    assert not checker.is_symlink()
    assert checker.read_bytes() == (repo_root / "skills/numerical-reliability-gate/scripts/check_reliability_matrix.py").read_bytes()
    assert "python3 $SKILL_DIR/scripts/check_reliability_matrix.py" in (skill / "references/contract.md").read_text()
    assert not (skill / "tests").exists()
    help_proc = subprocess.run(
        [sys.executable, str(checker), "--help"], cwd=tmp_path,
        capture_output=True, text=True, timeout=10,
    )
    assert help_proc.returncode == 0, help_proc.stdout + help_proc.stderr
    # Synthetic bookkeeping only; no physical reliability claim is made by
    # these exact software-contract acceptance and refusal fixtures.
    row = {
        "id": "fixture", "verdict": "reliable",
        "recorded_value": "1.0", "recorded_setting": "fixture setting",
        "boundary_checks": [],
        "reference_match": None,
        "required_accuracy": {
            "kind": "absolute", "value": 0.1,
            "uses": [{"source": "display", "value": 0.1, "basis": "fixture display precision"}],
        },
        "error_budget": [{"source": "fixture error", "estimate": 0.01, "dominant": True}],
        "total_error": {"rule": "linear_sum", "value": 0.01},
    }
    matrix = {"schema_version": 1, "total": 1, "reliable": 1, "not_reliable": [], "matrix": [row]}
    matrix_path = tmp_path / "numerical_reliability_matrix_v1.json"
    matrix_path.write_text(json.dumps(matrix), encoding="utf-8")
    passed = subprocess.run(
        [sys.executable, str(checker), str(matrix_path), "--json"], cwd=tmp_path,
        capture_output=True, text=True, timeout=10,
    )
    assert passed.returncode == 0, passed.stdout + passed.stderr
    assert json.loads(passed.stdout)["result"] == "pass"
    row["total_error"]["value"] = 0.001
    matrix_path.write_text(json.dumps(matrix), encoding="utf-8")
    refused = subprocess.run(
        [sys.executable, str(checker), str(matrix_path), "--json"], cwd=tmp_path,
        capture_output=True, text=True, timeout=10,
    )
    assert refused.returncode == 1, refused.stdout + refused.stderr
    assert "TOTAL_ERROR_BELOW_ITS_RULE" in {item["code"] for item in json.loads(refused.stdout)["findings"]}


@pytest.mark.parametrize("relative,payload,category", [
    ("scripts/.env", "DUMMY=redacted", "sensitive filename"),
    ("scripts/oauth_creds.json", '{}', "sensitive filename"),
    ("scripts/local.txt", "/home/" + "private-person/data", "concrete machine home path"),
    ("scripts/local.txt", "/Users/" + "研究员/data", "concrete machine home path"),
    ("scripts/local.txt", "C:" + chr(92) + "Users" + chr(92) + "private-person" + chr(92) + "data", "concrete machine home path"),
    ("scripts/key.txt", "-----BEGIN " + "PRIVATE KEY-----", "high-confidence credential"),
    ("scripts/token.txt", "ghp_" + "a" * 36, "high-confidence credential"),
])
def test_copy_installer_rejects_sensitive_selected_payload(tmp_path, capsys, relative, payload, category):
    market, source = _make_market(tmp_path, "unsafe-skill", None)
    catalog_file = market / "packages/unsafe-skill.json"
    catalog = json.loads(catalog_file.read_text())
    catalog["source"]["include"].append("scripts/**")
    catalog_file.write_text(json.dumps(catalog))
    target = source / "skills/unsafe-skill" / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(payload)
    (source / ".gitignore").write_text(str(target.relative_to(source)) + "\n")
    subprocess.run(["git", "init", "-q", str(source)], check=True)
    assert subprocess.run(["git", "-C", str(source), "check-ignore", "--quiet", str(target)]).returncode == 0
    output = tmp_path / "installed"
    assert install_main(["--platform", "codex", "--market-root", str(market), "--source-root", str(source),
                         "--target-root", str(output), "--package", "unsafe-skill"]) == 1
    error = capsys.readouterr().err
    assert category in error
    assert payload not in error
    assert not (output / "unsafe-skill").exists()


def test_payload_gate_respects_excludes_and_allows_generic_examples(tmp_path):
    source = tmp_path / "skill"
    source.mkdir()
    (source / "SKILL.md").write_text("Use $API_KEY and /Users/<user>/data or /home/username/data.\n")
    (source / "oauth_creds.json").write_text("excluded local content")
    assert collect_payload_files(source, ["**/*"], ["oauth_creds.json"]) == [source / "SKILL.md"]
    outside = tmp_path / "outside-directory"
    outside.mkdir()
    (source / "linked-directory").symlink_to(outside, target_is_directory=True)
    with pytest.raises(RuntimeError, match="outside source root"):
        collect_payload_files(source, ["**/*"], ["oauth_creds.json"])


def test_python_runtime_record_omits_private_interpreter_path(tmp_path, monkeypatch):
    interpreter = tmp_path / "private-person/pyenv/bin/python"
    monkeypatch.setattr(python_runtime, "resolve_base_python", lambda: interpreter)
    observed = []

    def fake_checked(command):
        observed.append(command)
        target = tmp_path / "skill" / python_bin_relative_path()
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("unit fixture")

    monkeypatch.setattr(python_runtime, "run_checked", fake_checked)
    packages = [str(tmp_path / "private-wheel.whl"), "https://example.invalid/package.whl?access=private-test-value"]
    record = python_runtime.create_isolated_venv(tmp_path / "skill", packages)
    assert observed[0][0] == str(interpreter)
    assert "installer_python" not in record
    assert str(tmp_path) not in json.dumps(record)
    assert "private-test-value" not in json.dumps(record)
    assert record["requested_package_count"] == 2


SENSITIVE_FILE_CASES = [
    ".env", ".envrc", ".env.local", "OAUTH_CREDS.JSON", "oauth_credentials.json", ".oauth.json",
    "credentials.yaml", "credential.yml", "secret.toml", "secrets.jsonl", "token.toml", "auth.json",
    "service-account.json", "google_accounts.json", "client_secret_example.json", "key.PEM", "key.p12",
    "key.pfx", "key.keystore", "key.jks", "id_ed25519", ".netrc", ".npmrc", ".pypirc",
    ".aws/credentials", ".docker/config.json", ".ssh/config", ".kube/config",
]


def test_payload_filename_policy_matches_source_guard():
    cases = SENSITIVE_FILE_CASES + [".env.example", "key.pem.sample", "credentials.template.json", "SKILL.md"]
    source_guard = ROOT.parents[1] / "scripts/check-portable-paths-anti-drift.mjs"
    code = "import { sensitiveFileName } from " + json.dumps(source_guard.as_uri()) + "; console.log(JSON.stringify(JSON.parse(process.argv[1]).map(sensitiveFileName)));"
    result = subprocess.run(["node", "--input-type=module", "--eval", code, json.dumps(cases)],
                            capture_output=True, text=True, check=True)
    expected = json.loads(result.stdout)
    assert expected == [True] * len(SENSITIVE_FILE_CASES) + [False] * 4
    assert [sensitive_file_name(pathlib.PurePosixPath(case)) for case in cases] == expected


@pytest.mark.parametrize("filename", SENSITIVE_FILE_CASES)
def test_copy_installer_rejects_entire_ignored_sensitive_filename_family(tmp_path, capsys, filename):
    test_copy_installer_rejects_sensitive_selected_payload(
        tmp_path, capsys, "scripts/" + filename, "fixture-content", "sensitive filename",
    )


def test_template_filename_does_not_exempt_secret_content(tmp_path):
    source = tmp_path / "skill"
    source.mkdir()
    (source / "SKILL.md").write_text("General instructions")
    (source / ".env.example").write_text("sk-" + "a" * 40)
    with pytest.raises(RuntimeError, match="high-confidence credential"):
        collect_payload_files(source, ["**/*"], [])
