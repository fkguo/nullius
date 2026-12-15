"""Black-box discovery and installation tests. No implicit network or user tool setup."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

RT = Path(__file__).resolve().parents[1] / "scripts/runtime.py"
ARCHIVE = os.environ.get("NULLIUS_TEST_JETLS_ARCHIVE")
pytestmark = pytest.mark.skipif(os.name != "posix" or not shutil.which("julia"), reason="POSIX Julia")


@pytest.fixture
def inspect_cli(tmp_path):
    project = tmp_path / "test project"
    project.mkdir()
    (project / "Project.toml").write_text('[deps]\nUnresolved="5731f413-93b6-4600-aa97-a647d9c4133c"\n')
    env = dict(os.environ, XDG_DATA_HOME=str(tmp_path / "external"),
               JULIA_LOAD_PATH="@:@stdlib", JULIA_DEPOT_PATH=str(tmp_path / "depot") + ":",
               JULIA_NUM_THREADS="1")

    def invoke(action="doctor", *extra, code=0):
        proc = subprocess.run([sys.executable, RT, action, "--project", project, *extra],
                              env=env, capture_output=True, text=True, timeout=45)
        data = json.loads(proc.stdout)
        if code is not None:
            assert proc.returncode == code, (data, proc.stderr)
        return data

    return project, env, invoke


def test_read_only_and_no_import(inspect_cli, tmp_path):
    project, env, invoke = inspect_cli
    marker = tmp_path / "imported"
    package = tmp_path / "tools" / "JET"
    (package / "src").mkdir(parents=True)
    (package / "Project.toml").write_text(
        'name="JET"\nuuid="c3a54625-cd67-489e-a8e7-0a5a0ff4e31b"\nversion="0.1.0"\n')
    (package / "src/JET.jl").write_text(f'module JET\nwrite(raw"{marker}", "loaded")\nend')
    before = {p: p.stat().st_mtime_ns for p in tmp_path.rglob("*")}
    missing = invoke()
    assert missing["status"] == "inspected" and missing["tools"] is None
    assert missing["threads"] == 1 and missing["unresolved_direct"] == ["Unresolved"]
    assert missing["daemon"]["status"] == "use_fresh"
    assert missing["packages"]["JET"]["status"] == "missing"
    assert set(missing["host_checks"]) == {"Kaimon", "JuliaMCP"}
    env["JULIA_LOAD_PATH"] = str(package.parent) + ":@:@stdlib"
    ambient = invoke()
    assert ambient["origin"] == "ambient" and ambient["packages"]["JET"]["version"] == "0.1.0"
    explicit = invoke("doctor", "--tools", project)
    assert explicit["origin"] == "explicit" and explicit["packages"]["JET"]["status"] == "missing"
    assert {p: p.stat().st_mtime_ns for p in tmp_path.rglob("*")} == before


def test_missing_and_broken_input(inspect_cli, tmp_path):
    project, env, invoke = inspect_cli
    assert "executable unavailable" in invoke("doctor", "--julia", tmp_path / "absent", code=2)["error"]
    (project / "Manifest.toml").write_text("broken=[")
    assert "Manifest.toml" in invoke(code=2)["error"]
    (project / "Manifest.toml").unlink()
    archive = tmp_path / "invalid.tar.gz"
    archive.write_bytes(b"invalid")
    error = invoke("prepare", "--archive", archive, code=2)["error"]
    if "1.12.2" in error:
        assert not Path(env["XDG_DATA_HOME"]).exists()
        return
    assert "SHA-256" in error
    assert not list(tmp_path.rglob("vendor"))
    env["XDG_DATA_HOME"] = str(project / "inside")
    assert "outside" in invoke("prepare", "--archive", archive, code=2)["error"]
    assert not (project / "inside").exists()


@pytest.mark.skipif(not ARCHIVE, reason="set NULLIUS_TEST_JETLS_ARCHIVE for verified offline installation")
def test_atomic_install(inspect_cli, tmp_path):
    project, env, invoke = inspect_cli
    before = (project / "Project.toml").read_bytes()
    if not invoke()["bundle_supported"]:
        pytest.skip("pinned release unsupported by this Julia")
    with ThreadPoolExecutor(2) as pool:
        pair = list(pool.map(lambda _: invoke("prepare", "--archive", ARCHIVE, code=None), range(2)))
    assert sorted(p["status"] for p in pair) in (["installed", "reused"], ["installed", "unavailable"])
    assert invoke("prepare", "--archive", ARCHIVE)["status"] == "reused"
    found = invoke()
    assert found["origin"] == "pinned" and found["bundle"]["status"] == "verified"
    for name in ("JET", "JuliaInterpreter", "TestRunner"):
        assert found["packages"][name]["status"] == "located"
    source = Path(found["tools"]) / "JET/src/JET.jl"
    source.write_text("changed")
    assert invoke()["bundle"]["status"] == "invalid"
    assert "refusing replacement" in invoke("prepare", "--archive", ARCHIVE, code=2)["error"]
    assert source.read_text() == "changed"
    assert list(project.iterdir()) == [project / "Project.toml"]
    assert (project / "Project.toml").read_bytes() == before
