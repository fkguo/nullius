"""Exercise the installed entry contract using disposable projects."""
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys

import pytest

HERE = Path(__file__).resolve().parent
CLI = HERE.parent / "scripts" / "run_debug.py"
TOOLS = os.environ.get("JULIA_DEBUG_TEST_TOOLS")
julia = pytest.mark.skipif(not shutil.which("julia"), reason="needs Julia")
advanced = pytest.mark.skipif(not TOOLS, reason="set JULIA_DEBUG_TEST_TOOLS")


def capture(folder, mode, *args, code=0):
    cmd = [sys.executable, str(CLI), mode, "--out", str(folder), *args]
    result = subprocess.run(cmd, cwd=folder.parent, capture_output=True, timeout=210)
    report = json.loads((folder / "report.json").read_text())
    assert result.returncode == code, (report, (folder / "stderr.log").read_text()[-1000:])
    assert json.loads(result.stdout)["status"] == report["status"]
    return report


def driver(folder, text):
    (folder / "Project.toml").write_text('[deps]\nTest = "8dfed614-e22c-5e08-85e1-65c5234f0b40"\n')
    (folder / "driver.jl").write_text(text)
    return ["--project", ".", "--file", "driver.jl"]


def test_module_report_contract(tmp_path):
    check = runpy.run_path(str(CLI))["check_modules"]
    project = tmp_path / "Project.toml"
    project.touch()
    valid = dict(project=str(project), observed_project=str(project), checked=1, conflicts=[])
    check(valid, tmp_path)
    for invalid in (dict(checked=-1), dict(checked=True), dict(checked=0),
                    dict(conflicts=False), dict(conflicts=["mismatch"])):
        with pytest.raises(ValueError):
            check({**valid, **invalid}, tmp_path)


def test_original(tmp_path):
    out = tmp_path / "run"
    raw = [sys.executable, "-c", "import sys; print(sys.argv[1]); sys.exit(7)", "a *"]
    report = capture(out, "run", "--", *raw, code=1)
    assert report["argv"] == raw and report["exit_code"] == 7
    assert (out / "stdout.log").read_text().strip() == "a *"
    assert subprocess.call([sys.executable, CLI, "run", "--out", out, "--", sys.executable, "-V"]) == 2
    assert json.loads((out / "report.json").read_text()) == report
    report = capture(tmp_path / "deadline", "run", "--timeout", "0.1", "--",
                     sys.executable, "-c", "import time;time.sleep(20)", code=124)
    assert report["status"] == "timeout" and report["exit_code"] is None


@julia
def test_state(tmp_path):
    subprocess.run(["julia", "--startup-file=no", HERE / "state.jl"],
                   cwd=tmp_path, check=True, timeout=90)


@julia
def test_native(tmp_path):
    args = driver(tmp_path, "twice(x) = x + x\ndebug_target() = (twice, (3,))")
    result = capture(tmp_path / "ok", "probe", *args)["probe"]
    assert result["method"]["line"] == 1 and result["return_type"].startswith("Int")
    tools = tmp_path / "empty"
    tools.mkdir()
    result = capture(tmp_path / "absent", "probe", *args, "--inspect", "jet", "--tools", tools, code=2)
    assert result["probe"]["phase"] == "tool" and result["status"] == "unavailable"
    assert "JET" in result["next_action"] and "doctor" in result["next_action"]
    test = capture(tmp_path / "missing-runner", "test", *args, "--name", "control", "--tools", tools, code=2)
    assert "TestRunner" in test["next_action"] and "native test" in test["next_action"]
    assert not (tmp_path / "missing-runner/tests.json").exists()


@julia
def test_call_checks_source(tmp_path, monkeypatch):
    uid = "5731f413-93b6-4600-aa97-a647d9c4133c"
    for name in ("target", "shadow"):
        pkg = tmp_path / name
        (pkg / "src").mkdir(parents=True)
        (pkg / "Project.toml").write_text(f'name="ExampleProbe"\nuuid="{uid}"\n')
        (pkg / "src/ExampleProbe.jl").write_text(
            f'module ExampleProbe\nwhich_copy() = "{name}"\nend\n')
    (tmp_path / "driver.jl").write_text(
        "using ExampleProbe\ndebug_target() = (ExampleProbe.which_copy, ())\n")
    args = ["probe", "--project", "target", "--file", "driver.jl"]
    monkeypatch.setenv("JULIA_LOAD_PATH", os.pathsep.join(["@", "@stdlib"]))
    good = capture(tmp_path / "ok", *args)
    assert good["status"] == "returned" and not good["modules"]["conflicts"]
    monkeypatch.setenv("JULIA_LOAD_PATH", os.pathsep.join([str(tmp_path / "shadow"), "@", "@stdlib"]))
    bad = capture(tmp_path / "bad", *args, code=2)
    assert bad["status"] == "unavailable"
    assert any(c["name"] == "ExampleProbe" for c in bad["modules"]["conflicts"])


@julia
@pytest.mark.parametrize("where", ["include", "target", "body"])
def test_changed_project(tmp_path, where):
    other = tmp_path / "other"
    other.mkdir()
    (other / "Project.toml").write_text("[deps]\n")
    setup = 'switch() = Base.set_active_project(joinpath(@__DIR__, "other", "Project.toml"))\n'
    args = driver(tmp_path, setup + {
        "include": "switch()\ndebug_target() = (identity, (1,))",
        "target": "debug_target() = (switch(); (identity, (1,)))",
        "body": "debug_target() = (switch, ())",
    }[where])
    report = capture(tmp_path / "changed", "probe", *args, code=2)["probe"]
    assert report["status"] == "unavailable"
    assert Path(report["observed_project"]).parent.samefile(other)


@julia
def test_task_failures(tmp_path):
    args = driver(tmp_path, """
function trigger(d)
    @sync begin
        @async fetch(@async d[:inner])
        @async d[:outer]
    end
end
debug_target() = (trigger, (Dict(:ok=>1),))
""")
    report = capture(tmp_path / "tasks", "probe", *args, code=1)
    assert report["status"] == "exception"
    tree = report["probe"]["exceptions"]
    assert tree[0]["type"] == "CompositeException"

    def leaves(nodes):
        for node in nodes:
            if node["type"] == "KeyError":
                assert node["frames"]
                yield node["key"]
            yield from leaves(node.get("children", []))
            yield from leaves(node.get("task", []))

    assert set(leaves(tree)) == {"inner", "outer"}


@advanced
def test_selection_loads_active_package(tmp_path):
    # TestRunner starts on the tools path and rebuilds LOAD_PATH for the test file.
    args = driver(tmp_path, """
using Test
import LocalDebugTarget
@testset "local source" begin
    @test realpath(pkgdir(LocalDebugTarget)) == realpath(@__DIR__)
    @test LocalDebugTarget.twice(4) == 8
end
""")
    project = tmp_path / "Project.toml"
    project.write_text('name = "LocalDebugTarget"\nuuid = "3fef861a-dcbf-4dd5-9d55-5da228db8e3f"\n'
                       + project.read_text())
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "LocalDebugTarget.jl").write_text(
        "module LocalDebugTarget\ntwice(x) = x + x\nend\n")
    result = capture(tmp_path / "local", "test", *args, "--tools", TOOLS, "--name", "local source")
    assert result["selection"]["targets"] == {"local source": "observed"}
    assert result["selection"]["counts"]["n_passed"] == 2


@advanced
def test_selection(tmp_path):
    args = driver(tmp_path, """
using Test
function hidden()
    @testset "wanted" begin
        @test false
    end
end
@testset "wrapper" begin
    hidden()
end
@testset "control" begin
    @test true
end
@testset "known" begin
    @test_broken false
end
""") + ["--tools", TOOLS]
    for name, status, code in [("control", "observed", 0), ("wrapper", "failed", 1),
                               ("known", "incomplete", 2), ("wanted", "missing", 2)]:
        extra = ["--name", "control"] if name == "wanted" else []
        result = capture(tmp_path / name, "test", *args, "--name", name, *extra, code=code)
        assert result["selection"]["targets"][name] == status
        if extra:
            assert result["selection"]["targets"]["control"] == "observed"


@advanced
def test_analysis(tmp_path):
    args = driver(tmp_path, """
onlyfloat(x::Float64) = x
caller(x) = onlyfloat(x)
debug_target() = (caller, ("wrong",))
""")
    result = capture(tmp_path / "static", "probe", *args, "--inspect", "jet", "--tools", TOOLS, code=1)
    assert result["probe"]["reports"] > 0
    args = driver(tmp_path, 'entry(x) = error("stop")\ndebug_target() = (entry, (7,))')
    result = capture(tmp_path / "stop", "probe", *args, "--inspect", "frame", "--tools", TOOLS, code=1)
    assert result["status"] == "stopped" and result["probe"]["frames"]



@advanced
def test_selection_rejects_preloaded_tool_source(tmp_path):
    # An actual TestRunner dependency also exists in a local development checkout.
    args = driver(tmp_path, """
using Test
import MacroTools
@testset "overlap" begin
    @test !isdefined(MacroTools, :local_marker)
end
""")
    identity = '"73a1cfca-4736-53e3-b924-35a7291c571e"'
    project = tmp_path / "Project.toml"
    project.write_text(project.read_text() + f'MacroTools = {identity}\n')
    local = tmp_path / "local"
    (local / "src").mkdir(parents=True)
    (local / "Project.toml").write_text(f'name = "MacroTools"\nuuid = {identity}\n')
    source = local / "src" / "MacroTools.jl"
    source.write_text("module MacroTools\nconst local_marker = true\nend\n")
    (tmp_path / "Manifest.toml").write_text(
        f'manifest_format = "2.0"\n[[deps.MacroTools]]\npath = "local"\nuuid = {identity}\n')
    raw = capture(tmp_path / "native", "run", "--", "julia", "--startup-file=no",
                  "--project=.", "driver.jl", code=1)
    assert raw["exit_code"] == 1
    assert "overlap: Test Failed" in (tmp_path / "native" / "stdout.log").read_text()
    result = capture(tmp_path / "guarded", "test", *args, "--tools", TOOLS, "--name", "overlap", code=2)
    assert result["status"] == "unavailable" and result["exit_code"] == 0
    assert any(Path(c["expected"]).samefile(source) and not Path(c["loaded"]).samefile(source)
               for c in result["modules"]["conflicts"])


@julia
@pytest.mark.parametrize("name,mode", [("JET", "jet"), ("JuliaInterpreter", "frame")])
def test_explicit_tools_reject_preloaded_copy(tmp_path, name, mode):
    for location in ("target", "tools"):
        pkg = tmp_path / location
        (pkg / "src").mkdir(parents=True)
        (pkg / "Project.toml").write_text(
            f'name="{name}"\nuuid="5731f413-93b6-4600-aa97-a647d9c4133c"\nversion="0.1.0"\n')
        (pkg / "src" / f"{name}.jl").write_text(
            f'module {name}\nreport_call(f,t) = "unused"\nget_reports(r) = Any[]\nend\n')
    (tmp_path / "driver.jl").write_text(f"import {name}\ndebug_target()=(identity, (1,))\n")
    result = capture(tmp_path / "observed", "probe", "--project", "target", "--file", "driver.jl",
                     "--tools", "tools", "--inspect", mode, code=2)
    assert result["status"] == "unavailable"
    assert "differs" in result["probe"]["reason"]
    for key, location in (("expected_tool_path", "tools"), ("tool_path", "target")):
        assert Path(result["probe"][key]).samefile(tmp_path / location / "src" / f"{name}.jl")
