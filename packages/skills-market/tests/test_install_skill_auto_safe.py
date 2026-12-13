from __future__ import annotations

import hashlib
import json
import pathlib
import subprocess
import sys
import zlib

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from install_skill_runtime.cli import main as install_main

IMMUTABLE_REF = "0123456789abcdef0123456789abcdef01234567"


def _skill_package(
    package_id: str,
    *,
    install_policy: dict[str, object] | None,
    ref: str,
    depends_on: dict[str, str] | None = None,
    runtime: dict[str, object] | None = None,
) -> dict[str, object]:
    package: dict[str, object] = {
        "package_id": package_id,
        "package_type": "skill-pack",
        "repo": "nullius/skills-market",
        "channel": "dev",
        "version": "0.1.0",
        "summary": f"Skill {package_id}",
        "platforms": ["codex"],
        "source_path": f"skills/{package_id}/SKILL.md",
        "source": {
            "repo": "nullius/skills",
            "ref": ref,
            "subpath": f"skills/{package_id}",
            "include": ["SKILL.md", "run.py"],
            "exclude": [],
        },
    }
    if install_policy is not None:
        package["install_policy"] = install_policy
    if depends_on is not None:
        package["depends_on"] = depends_on
    if runtime is not None:
        package["runtime"] = runtime
    return package


def _write_market(tmp_path: pathlib.Path, packages: list[dict[str, object]]) -> tuple[pathlib.Path, pathlib.Path]:
    market_root = tmp_path / "market"
    source_root = tmp_path / "source"
    package_dir = market_root / "packages"
    package_dir.mkdir(parents=True)
    listed: list[str] = []
    for package in packages:
        package_id = str(package["package_id"])
        listed.append(f"{package_id}.json")
        (package_dir / f"{package_id}.json").write_text(json.dumps(package, indent=2) + "\n", encoding="utf-8")
        if package.get("package_type") == "skill-pack":
            skill_dir = source_root / "skills" / package_id
            skill_dir.mkdir(parents=True)
            (skill_dir / "SKILL.md").write_text("---\nname: sample\n---\n\n# Sample Skill\n", encoding="utf-8")
            (skill_dir / "run.py").write_text("print('ok')\n", encoding="utf-8")
    (package_dir / "index.json").write_text(
        json.dumps({"index_version": "1.0.0", "updated_at": "2026-03-25T00:00:00Z", "packages": listed}, indent=2) + "\n",
        encoding="utf-8",
    )
    return market_root, source_root


def _read_audit(target_root: pathlib.Path) -> dict[str, object]:
    return json.loads((target_root / ".auto_safe_install_audit.json").read_text(encoding="utf-8"))


def test_auto_safe_rejects_missing_install_policy(capsys, tmp_path: pathlib.Path) -> None:
    market_root, source_root = _write_market(tmp_path, [_skill_package("missing-policy", install_policy=None, ref=IMMUTABLE_REF)])
    target_root = tmp_path / "target"
    rc = install_main(["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root), "--target-root", str(target_root), "--package", "missing-policy", "--auto-safe"])
    assert rc == 1
    assert "human_pre_approved" in capsys.readouterr().err
    assert not target_root.exists()


def test_auto_safe_rejects_mutable_source_ref(capsys, tmp_path: pathlib.Path) -> None:
    market_root, source_root = _write_market(
        tmp_path,
        [_skill_package("mutable-ref", install_policy={"auto_safe": {"human_pre_approved": True}}, ref="main")],
    )
    target_root = tmp_path / "target"
    rc = install_main(["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root), "--target-root", str(target_root), "--package", "mutable-ref", "--auto-safe"])
    assert rc == 1
    assert "immutable 40-character git SHA" in capsys.readouterr().err
    assert not target_root.exists()


def test_auto_safe_rejects_non_skill_dependencies(capsys, tmp_path: pathlib.Path) -> None:
    workflow_pack = {
        "package_id": "tooling-bundle",
        "package_type": "workflow-pack",
        "repo": "nullius/skills-market",
        "channel": "dev",
        "version": "0.1.0",
        "summary": "Workflow dependency",
        "platforms": ["codex"],
    }
    skill_pack = _skill_package(
        "needs-workflow",
        install_policy={"auto_safe": {"human_pre_approved": True}},
        ref=IMMUTABLE_REF,
        depends_on={"tooling-bundle": ">=0.1.0 <0.2.0"},
    )
    market_root, source_root = _write_market(tmp_path, [skill_pack, workflow_pack])
    target_root = tmp_path / "target"
    rc = install_main(["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root), "--target-root", str(target_root), "--package", "needs-workflow", "--auto-safe"])
    assert rc == 1
    assert "non-skill dependencies are not allowed" in capsys.readouterr().err
    assert not target_root.exists()


def test_auto_safe_rejects_ineligible_dependency_closure_atomically(capsys, tmp_path: pathlib.Path) -> None:
    root_skill = _skill_package(
        "root-skill",
        install_policy={"auto_safe": {"human_pre_approved": True}},
        ref=IMMUTABLE_REF,
        depends_on={"child-skill": ">=0.1.0 <0.2.0"},
    )
    child_skill = _skill_package("child-skill", install_policy=None, ref=IMMUTABLE_REF)
    market_root, source_root = _write_market(tmp_path, [root_skill, child_skill])
    target_root = tmp_path / "target"
    rc = install_main(["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root), "--target-root", str(target_root), "--package", "root-skill", "--auto-safe"])
    assert rc == 1
    assert "child-skill" in capsys.readouterr().err
    assert not (target_root / "root-skill").exists()
    assert not (target_root / "child-skill").exists()
    assert not target_root.exists()


def test_auto_safe_install_writes_receipt_and_audit(tmp_path: pathlib.Path) -> None:
    market_root, source_root = _write_market(
        tmp_path,
        [
            _skill_package(
                "safe-skill",
                install_policy={"auto_safe": {"human_pre_approved": True}},
                ref=IMMUTABLE_REF,
                runtime={"python": {"mode": "isolated-venv", "packages": []}},
            )
        ],
    )
    pin = _pin_fixture(market_root, source_root)
    target_root = tmp_path / "target"
    args = ["--platform", "codex", "--market-root", str(market_root), "--source-root", str(source_root),
            "--target-root", str(target_root), "--package", "safe-skill", "--auto-safe"]
    assert install_main([*args, "--dry-run"]) == 0
    assert not target_root.exists()
    rc = install_main(args)
    assert rc == 0
    install_record = json.loads((target_root / "safe-skill" / ".market_install.json").read_text(encoding="utf-8"))
    assert install_record["install_mode"] == "auto_safe"
    assert install_record["source_commit"] == install_record["source_ref"] == pin
    expected = install_record["auto_safe_evaluation"]["source_files_sha256"]
    assert expected == {
        name: hashlib.sha256((source_root / "skills/safe-skill" / name).read_bytes()).hexdigest()
        for name in ("SKILL.md", "run.py")
    }
    assert hashlib.sha256((target_root / "safe-skill/SKILL.md").read_bytes()).hexdigest() == (
        install_record["files_sha256"]["SKILL.md"]
    )
    assert install_record["auto_safe_evaluation"]["eligible"] is True
    audit = _read_audit(target_root)
    assert audit["result"] == "installed"
    assert audit["eligible"] is True
    assert audit["evaluated_packages"] == [install_record["auto_safe_evaluation"]]


def _pin_fixture(market, source):
    """Give only this temporary checkout a synthetic, detached Git snapshot."""
    git = ["git", "-C", str(source)]
    subprocess.run([*git, "init", "--object-format=sha1", "-q"], check=True)
    subprocess.run([*git, "add", "--all"], check=True)
    tree = subprocess.check_output([*git, "write-tree"], text=True).strip()
    identity = "Fixture <fixture@example.invalid> 1000000000 +0000"
    data = f"tree {tree}\nauthor {identity}\ncommitter {identity}\n\nfixture\n".encode()
    raw = f"commit {len(data)}\0".encode() + data
    pin = hashlib.sha1(raw).hexdigest()
    obj = source / ".git/objects" / pin[:2] / pin[2:]
    obj.parent.mkdir(exist_ok=True)
    obj.write_bytes(zlib.compress(raw))
    (source / ".git/HEAD").write_text(pin + "\n")
    for config in (market / "packages").glob("*.json"):
        if config.name != "index.json":
            value = json.loads(config.read_text())
            value["source"]["ref"] = pin
            config.write_text(json.dumps(value))
    return pin


@pytest.mark.parametrize("failure", [
    "no-repo", "wrong-sha", "dirty", "ignored-addition", "before-copy", "after-copy", "copied-bytes",
])
def test_auto_safe_rejects_changed_source_before_any_target_write(tmp_path, monkeypatch, capsys, failure):
    from install_skill_runtime import cli
    policy = {"auto_safe": {"human_pre_approved": True}}
    market, source = _write_market(tmp_path, [
        _skill_package("root-skill", ref=IMMUTABLE_REF, install_policy=policy,
                       depends_on={"child-skill": ">=0.1.0 <0.2.0"}),
        _skill_package("child-skill", ref=IMMUTABLE_REF, install_policy=policy),
    ])
    root = source / "skills/root-skill"
    config = market / "packages/root-skill.json"
    target = tmp_path / "target"
    args = ["--platform", "codex", "--market-root", str(market), "--source-root", str(source),
            "--target-root", str(target), "--package", "root-skill", "--auto-safe"]
    if failure == "ignored-addition":
        (source / ".gitignore").write_text("extra.py\n")
        spec = json.loads(config.read_text())
        spec["source"]["include"].append("extra.py")
        config.write_text(json.dumps(spec))
    if failure != "no-repo":
        _pin_fixture(market, source)
    if failure == "wrong-sha":
        spec = json.loads(config.read_text())
        spec["source"]["ref"] = IMMUTABLE_REF
        config.write_text(json.dumps(spec))
    elif failure == "dirty":
        (root / "run.py").write_text("print('changed')\n")
    elif failure == "ignored-addition":
        (root / "extra.py").write_text("print('ignored')\n")
    swapping = failure in {"before-copy", "after-copy", "copied-bytes"}
    assert install_main([*args, "--dry-run"]) == (0 if swapping else 1)
    assert not target.exists()
    if swapping:
        copy_payload = cli.copy_payload

        def copy(stage, directory, files):
            if directory == root and failure == "before-copy":
                (directory / "run.py").write_text("print('changed')\n")
            copy_payload(stage, directory, files)
            if directory == root and failure == "after-copy":
                (directory / "run.py").write_text("print('changed')\n")
            if directory == root and failure == "copied-bytes":
                (stage / "run.py").write_text("print('changed')\n")

        monkeypatch.setattr(cli, "copy_payload", copy)
    capsys.readouterr()
    assert install_main(args) == 1
    error = capsys.readouterr().err
    assert "HEAD" in error or "auto-safe" in error or "checksum" in error or "rev-parse" in error
    assert not target.exists()


def test_real_catalog_has_no_preapproved_skill(tmp_path, capsys):
    from install_skill_runtime.market_index import load_packages
    from market_install_policy import has_auto_safe_opt_in

    packages = load_packages(ROOT)
    assert packages and not any(has_auto_safe_opt_in(package) for package in packages.values())
    target = tmp_path / "target"
    target.mkdir()
    past = target / ".auto_safe_install_audit.json"
    past.write_bytes(b"historical receipt")
    assert install_main(["--platform", "codex", "--market-root", str(ROOT),
                         "--source-root", str(tmp_path / "unused"), "--target-root", str(target),
                         "--package", "julia-perf", "--auto-safe"]) == 1
    assert "human_pre_approved" in capsys.readouterr().err
    assert list(target.iterdir()) == [past]
    assert past.read_bytes() == b"historical receipt"


@pytest.mark.parametrize("case", ["occupied", "non-skill", "audit-dir", "late-failure", "clean"])
def test_approved_closure_target_preflight(tmp_path, monkeypatch, capsys, case):
    from install_skill_runtime import cli

    policy = {"auto_safe": {"human_pre_approved": True}}
    market, source = _write_market(tmp_path, [
        _skill_package("root-skill", ref=IMMUTABLE_REF, install_policy=policy,
                       depends_on={"child-skill": ">=0.1.0 <0.2.0"}),
        _skill_package("child-skill", ref=IMMUTABLE_REF, install_policy=policy),
    ])
    _pin_fixture(market, source)
    target = tmp_path / "target"
    audit = target / ".auto_safe_install_audit.json"
    root = target / "root-skill"
    child = target / "child-skill"
    args = ["--platform", "codex", "--market-root", str(market), "--source-root", str(source),
            "--target-root", str(target), "--package", "root-skill", "--auto-safe"]
    if case in {"occupied", "non-skill"}:
        root.mkdir(parents=True)
        (root / "local").write_bytes(b"original")
        if case == "non-skill":
            args.append("--force")
        else:
            (root / "SKILL.md").write_bytes(b"original skill")
    if case == "audit-dir":
        audit.mkdir(parents=True)
        (audit / "keep").write_text("keep")
    if case == "late-failure":
        install = cli.install_payload

        def inject(**payload):
            if payload["package_id"] == "root-skill":
                raise OSError("unexpected I/O failure")
            return install(**payload)

        monkeypatch.setattr(cli, "install_payload", inject)

    if case in {"occupied", "non-skill", "audit-dir"}:
        assert install_main([*args, "--dry-run"]) == 1
        assert not child.exists()
    result = install_main(args)
    if case == "clean":
        assert result == 0
        assert _read_audit(target)["resolved_packages"] == ["child-skill", "root-skill"]
        assert _read_audit(target)["result"] == "installed"
        for directory in (child, root):
            assert (directory / ".market_install.json").is_file()
        return
    assert result == 1
    if case == "late-failure":
        assert not audit.exists()
        assert (child / ".market_install.json").is_file()
        assert not root.exists()
        assert "installed before failure: child-skill" in capsys.readouterr().err
    else:
        assert not child.exists()
        if case == "audit-dir":
            assert (audit / "keep").read_text() == "keep"
            assert not root.exists()
        else:
            assert (root / "local").read_bytes() == b"original"
            assert not audit.exists()
