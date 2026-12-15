"""Driver integration tests, including opt-in parallel JuliaDaemon checks."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys

import pytest

RT = Path(__file__).resolve().parents[1] / "scripts" / "runtime.py"
pytestmark = pytest.mark.skipif(os.name != "posix" or not shutil.which("julia"), reason="POSIX Julia")
warm = pytest.mark.skipif(os.environ.get("NULLIUS_TEST_JLD") != "1", reason="needs a prepared jld")


@pytest.fixture
def task(tmp_path):
    project = tmp_path / "target with space"
    project.mkdir()
    (project / "Project.toml").write_text(
        'name="ExampleTarget"\nuuid="eea47c4d-c079-40ac-8311-d2b17b62aa50"\n')
    (project / "src").mkdir()
    (project / "src/ExampleTarget.jl").write_text(
        "module ExampleTarget\nconst data=Int[]\nanswer()=1\nend\n")

    def execute(action, tag="a", *extra, owner=None, code=0):
        cmd = [sys.executable, str(RT), action, "--session", str(tmp_path / tag),
               "--owner", owner or tag]
        if action in ("start", "fresh"):
            cmd.extend(["--project", str(project)])
        proc = subprocess.run(cmd + list(extra), capture_output=True, text=True, timeout=240)
        assert proc.returncode == code, (proc.stdout, proc.stderr)
        report = json.loads(proc.stdout)
        if "out" in report:
            assert json.loads((Path(report["out"]) / "report.json").read_text()) == report
        return report

    return project, execute


def test_native(task, tmp_path):
    project, execute = task
    driver = tmp_path / "driver$.jl"
    driver.write_text("using ExampleTarget\n@assert isempty(ExampleTarget.data)\npush!(ExampleTarget.data, 1)")
    runs = [execute("fresh", name, "--file", driver) for name in ("one", "two")]
    assert all(r["status"] == "completed" for r in runs)
    assert runs[0]["observed"]["pid"] != runs[1]["observed"]["pid"]
    assert execute("fresh", "one", "--file", driver, code=2)["status"] == "unavailable"
    driver.write_text('error("expected")')
    assert execute("fresh", "bad", "--file", driver, code=1)["exit_code"] != 0
    driver.write_text('exit(0)')
    assert execute("fresh", "early", "--file", driver, code=2)["status"] == "unavailable"
    driver.write_text('println(stderr, "no stale entries")')
    assert execute("fresh", "log", "--file", driver)["status"] == "completed"
    driver.write_text('exit(130)')
    assert execute("fresh", "cancel", "--file", driver, code=130)["status"] == "interrupted"
    driver.write_text('sleep(2)')
    assert execute("fresh", "slow", "--file", driver, "--timeout", "1", code=124)["status"] == "timeout"


def test_input_identity(task, tmp_path):
    project, _ = task
    inputs = runpy.run_path(str(RT))["inputs"]
    link = tmp_path / "active"
    (tmp_path / "a").write_text("same")
    (tmp_path / "b").write_text("same")
    link.symlink_to("a")
    state = dict(root=str(tmp_path / "session"), project=str(project), watch=[str(link)])
    before = inputs(state)
    link.unlink()
    link.symlink_to("b")
    assert inputs(state)["config"] != before["config"]
    src = tmp_path / "dep/src"
    src.mkdir(parents=True)
    file = src / "LocalDep.jl"
    for header in ('[[LocalDep]]', 'manifest_format="2.0"\n[[deps.LocalDep]]'):
        (project / "Manifest.toml").write_text(header + '\npath = "../dep"\n')
        file.write_text("f()=1")
        before = inputs(state)
        file.write_text("f()=2")
        assert inputs(state)["config"] != before["config"]
    (project / "Manifest.toml").unlink()
    for base in (project, tmp_path):
        workspace = '[workspace]\nprojects=["target with space"]\n' if base == tmp_path else ""
        (base / "Project.toml").write_text('manifest="env/pinned.toml"\n' + workspace)
        env = base / "env"
        env.mkdir()
        pinned = env / "pinned.toml"
        pinned.write_text('manifest_format="2.0"\n[[deps.LocalDep]]\npath="' +
                          os.path.relpath(src.parent, env) + '"\n')
        before = inputs(state)
        file.write_text(file.read_text() + "\n")
        assert inputs(state)["config"] != before["config"]
        (base / "Project.toml").write_text("")
        pinned.unlink()


def test_manifest_entry_points(task, tmp_path):
    project, _ = task
    inputs = runpy.run_path(str(RT))["inputs"]
    state = dict(root=str(tmp_path / "session"), project=str(project), watch=[])
    (tmp_path / "Project.toml").write_text('[workspace]\nprojects=["other"]\n')
    (tmp_path / "Manifest.toml").write_text('[[Unrelated]]\npath = "missing"\n')
    for base in (project, project / "other"):
        (base / "nested").mkdir(parents=True)
        (base / "dep").mkdir()
        (base / "dep/entry.jl").write_text("f() = 1")
    (project / "link").symlink_to("other/nested")
    (project / "Manifest.toml").write_text(
        '[[LocalDep]]\npath="link/../dep"\nentryfile="entry.jl"\n')
    before = inputs(state)
    (project / "other/dep/entry.jl").write_text("f() = 2")
    assert inputs(state) == before
    (project / "dep/entry.jl").write_text("f() = 2")
    assert inputs(state)["config"] != before["config"]


@warm
def test_parallel(task, tmp_path):
    _, execute = task
    driver = tmp_path / "driver.jl"
    driver.write_text("""using ExampleTarget
@assert !isdefined(@__MODULE__, :previous)
previous = true
push!(ExampleTarget.data, 1)
println(length(ExampleTarget.data))
println(first(DEPOT_PATH))
""")
    with ThreadPoolExecutor(2) as pool:
        try:
            started = list(pool.map(lambda t: execute("start", t), ["a", "b"]))
            assert len({r["observed"]["pid"] for r in started}) == 2
            for action in ("status", "stop"):
                assert execute(action, "a", owner="b", code=2)["status"] == "unavailable"
            def call(tag):
                r = execute("run", tag, "--file", driver)
                assert r["status"] == "exploratory"
                return (Path(r["out"]) / "driver.out").read_text().splitlines()
            first, other = pool.map(call, ["a", "b"])
            assert first[0] == other[0] == "1" and first[1] != other[1]
            assert call("a")[0] == "2"
            assert execute("stop", "a")["status"] == "closed"
            assert call("b")[0] == "2"
        finally:
            for tag in ("a", "b"):
                if (tmp_path / tag / "session.json").exists():
                    execute("stop", tag)


@warm
def test_invalidation(task, tmp_path):
    project, execute = task
    watched = tmp_path / "input"
    watched.write_text("1")
    driver = tmp_path / "check.jl"
    driver.write_text("using ExampleTarget\n@assert ExampleTarget.answer()==1")
    execute("start", "a", "--watch", watched)
    try:
        execute("run", "a", "--file", driver)
        src = project / "src/ExampleTarget.jl"
        src.write_text(src.read_text().replace("answer()=1", "answer()=222"))
        driver.write_text("using ExampleTarget\n@assert ExampleTarget.answer()==222")
        assert execute("run", "a", "--file", driver, "--revise")["revised"]
        watched.write_text("2")
        assert "changed" in execute("run", "a", "--file", driver, "--revise", code=2)["error"]
        assert execute("status", "a", code=2)["status"] == "pending"
        watched.write_text("1")
        execute("run", "a", "--file", driver, code=2)
    finally:
        execute("stop", "a")


@warm
def test_failed_request(task, tmp_path):
    _, execute = task
    driver = tmp_path / "change.jl"
    driver.write_text('ENV["RUNTIME_TEST_SENTINEL"]="dirty"')
    execute("start", "a")
    try:
        assert execute("run", "a", "--file", driver, code=1)["status"] == "failed"
        execute("run", "a", "--file", driver, code=2)
    finally:
        execute("stop", "a")
