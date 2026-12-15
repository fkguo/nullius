#!/usr/bin/env python3
"""Capture a native command, selected TestRunner tests or a Julia call probe."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import tomllib


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--out", required=True, type=Path, help="new evidence directory")
    common.add_argument("--timeout", type=float, default=180, help="wall seconds (default 180)")
    modes = parser.add_subparsers(dest="mode", required=True)
    run = modes.add_parser("run", parents=[common], help="original command after --")
    run.add_argument("command", nargs=argparse.REMAINDER)
    target = argparse.ArgumentParser(parents=[common], add_help=False)
    target.add_argument("--project", type=Path, required=True, help="target environment directory")
    target.add_argument("--julia", default="julia")
    target.add_argument("--tools", type=Path, help="Julia tool environment or package directory")
    target.add_argument("--file", type=Path, required=True)
    test = modes.add_parser("test", parents=[target], help="observe exact TestRunner testset names")
    test.add_argument("--name", action="append", required=True)
    probe = modes.add_parser("probe", parents=[target], help="load a file defining debug_target()")
    probe.add_argument("--inspect", choices=("call", "jet", "frame"), default="call")
    args = parser.parse_args()
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("--timeout must be finite and positive")
    if args.mode == "run":
        if args.command[:1] == ["--"]:
            args.command = args.command[1:]
        if not args.command:
            parser.error("supply the original command after --")
    else:
        args.file = args.file.resolve()
        args.project = args.project.resolve()
        if not args.file.is_file() or not any((args.project / n).is_file() for n in ("JuliaProject.toml", "Project.toml")):
            parser.error("expected a file and a Julia project directory")
        if args.tools:
            args.tools = args.tools.resolve()
            if not args.tools.is_dir() or os.pathsep in str(args.tools):
                parser.error("invalid tools directory")
    if args.mode == "test":
        for name in args.name:
            if not name.strip() or name.startswith(("-", 'r"', ":(")) or re.fullmatch(r"L\d+(:\d+)?", name):
                parser.error("use literal names rather than flags, line or expression patterns")
        if len(set(args.name)) != len(args.name):
            parser.error("use distinct testset names")
    args.out = args.out.absolute()
    try:
        args.out.mkdir(mode=0o700, parents=True)
    except OSError as exc:
        parser.error(str(exc))
    return args


def invocation(args, env):
    if args.mode == "run":
        return args.command
    julia = [args.julia, "--startup-file=no", "--history-file=no", f"--project={args.project}"]
    env["NULLIUS_DEBUG_MODULE_REPORT"] = str(args.out / "modules.toml")
    julia += ["-L", str(Path(__file__).with_name("check_modules.jl").resolve())]
    if args.mode == "probe":
        probe = Path(__file__).with_name("probe.jl").resolve()
        return julia + [str(probe), args.inspect, str(args.file), str(args.out / "probe.toml"),
                        str(args.tools or "")]
    targets = [f"--json-file={args.out / 'tests.json'}", str(args.file), *args.name]
    if args.tools:
        env["JULIA_LOAD_PATH"] = os.pathsep.join([str(args.tools), "@stdlib"])
    return julia + ["-m", "TestRunner", *targets]


def execute(command, env, out, timeout):
    with (out / "stdout.log").open("wb") as stdout, (out / "stderr.log").open("wb") as stderr:
        with subprocess.Popen(command, env=env, stdout=stdout, stderr=stderr,
                              stdin=subprocess.DEVNULL, start_new_session=os.name == "posix") as process:
            try:
                return process.wait(timeout=timeout)
            except (subprocess.TimeoutExpired, KeyboardInterrupt):
                # The group leader is still our unreaped child on timeout.
                try:
                    if os.name == "posix" and process.returncode is None:
                        os.killpg(process.pid, signal.SIGKILL)
                    else:
                        process.kill()
                except ProcessLookupError:
                    pass
                process.wait()
                raise


def counts(stats):
    fields = ("n_passed", "n_failed", "n_errored", "n_broken")
    values = [stats[key] for key in fields]
    if any(type(value) is not int or value < 0 for value in values):
        raise ValueError("invalid TestRunner counts")
    return dict(zip(fields, values))


def testsets(nodes, path=()):
    if not isinstance(nodes, list):
        raise ValueError("missing TestRunner testsets")
    for node in nodes:
        name = node["description"]
        if not isinstance(name, str):
            raise ValueError("invalid testset description")
        names = (*path, name)
        yield {"path": names, "line": node.get("line"), "counts": counts(node["stats"])}
        yield from testsets(node["children"], names)


def selection(args):
    data = json.loads((args.out / "tests.json").read_bytes())
    if Path(data["filename"]).resolve() != args.file or data["patterns"] != args.name:
        raise ValueError("result does not match requested file and literal names")
    total = counts(data["stats"])
    observed = list(testsets(data["testsets"]))
    targets = {}
    for name in args.name:
        hits = [node for node in observed if node["path"][-1] == name]
        if not hits:
            targets[name] = "missing"
        elif len(hits) > 1:
            targets[name] = "ambiguous"
        else:
            stats = hits[0]["counts"]
            if stats["n_failed"] or stats["n_errored"]:
                targets[name] = "failed"
            elif stats["n_broken"] or not stats["n_passed"]:
                targets[name] = "incomplete"
            else:
                targets[name] = "observed"
    return {"targets": targets, "counts": total, "matches": [
        node for node in observed if node["path"][-1] in targets
    ]}


def check_modules(modules, project):
    checked = modules["checked"]
    conflicts = modules["conflicts"]
    if (type(checked) is not int or checked <= 0 or not isinstance(conflicts, list)
            or len(conflicts) > checked):
        raise ValueError("invalid module check counts")
    if conflicts:
        raise ValueError("loaded module differs from target source, rerun the native command")
    expected = next((project / n for n in ("JuliaProject.toml", "Project.toml")
                     if (project / n).is_file()), None)
    if (expected is None or modules["observed_project"] != modules["project"]
            or not Path(modules["project"]).samefile(expected)):
        raise ValueError("active project changed during inspection")


def read_evidence(args, report):
    if args.mode == "probe":
        with (args.out / "probe.toml").open("rb") as stream:
            result = tomllib.load(stream)
        valid = {"call": ("returned", "exception"), "jet": ("reports", "analyzed"), "frame": ("stopped",)}
        if result["mode"] != args.inspect or result["status"] not in (*valid[args.inspect], "unavailable"):
            raise ValueError("invalid probe result")
        report["probe"] = result
    if args.mode in ("test", "probe"):
        with (args.out / "modules.toml").open("rb") as stream:
            modules = tomllib.load(stream)
        report["modules"] = modules
        check_modules(modules, args.project)
    if args.mode == "test":
        if not (args.out / "tests.json").is_file():
            raise ValueError("TestRunner produced no tests.json. Check stderr.log for a missing tool or test failure.")
        result = selection(args)
        report["selection"] = result
        if result["counts"]["n_failed"] or result["counts"]["n_errored"] or "failed" in result["targets"].values():
            return "failed"
        if set(result["targets"].values()) != {"observed"} or not result["counts"]["n_passed"]:
            return "incomplete"
        return "observed"
    if args.mode == "probe":
        return report["probe"]["status"]
    return "exited"


def main():
    args = parse_args()
    env = os.environ.copy()
    command = invocation(args, env)
    report = {"mode": args.mode, "cwd": os.getcwd(), "argv": command, "timeout": args.timeout,
              "out": str(args.out), "exit_code": None, "status": "unavailable"}
    if args.mode != "run":
        report["file_sha256"] = hashlib.sha256(args.file.read_bytes()).hexdigest()
    start = time.monotonic()
    try:
        code = execute(command, env, args.out, args.timeout)
        report["exit_code"] = code
        if code < 0:
            report.update(status="signal", signal=-code)
        else:
            status = read_evidence(args, report)
            report["status"] = "failed" if code and status not in ("exception", "unavailable") else status
    except subprocess.TimeoutExpired:
        report["status"] = "timeout"
    except KeyboardInterrupt:
        report["status"] = "interrupted"
    except (OSError, ValueError, KeyError, TypeError, RecursionError) as exc:
        report["error"] = str(exc)
    if report["status"] == "unavailable":
        if args.mode == "test" and not (args.out / "tests.json").is_file():
            report["next_action"] = ("Check TestRunner with julia-runtime doctor. Use an isolated --tools "
                                     "directory or the native test entry. Check for partial execution before retrying.")
        elif args.mode == "probe" and report.get("probe", {}).get("phase") == "tool":
            name = "JET" if args.inspect == "jet" else "JuliaInterpreter"
            report["next_action"] = (f"Check {name} and its source with julia-runtime doctor. Use an isolated "
                                     "--tools directory or a call probe if safe to execute the target.")
    report["elapsed_seconds"] = time.monotonic() - start
    summary = json.dumps(report, ensure_ascii=True, indent=2, default=str)
    (args.out / "report.json").write_text(summary + "\n", encoding="utf-8")
    # Keep the tool reply bounded, including for large arguments and many frames.
    reply = {key: value for key, value in report.items() if key != "argv"}
    compact = json.dumps(reply, ensure_ascii=False, default=str)
    if len(compact) > 4096:
        compact = json.dumps({"status": report["status"], "out": report["out"],
                              "preview": compact[:3000]}, ensure_ascii=False)
    print(compact)
    if report["status"] in ("timeout", "interrupted"):
        return 124 if report["status"] == "timeout" else 130
    if report["status"] in ("unavailable", "incomplete"):
        return 2
    return int(report["status"] not in ("exited", "observed", "returned", "analyzed"))


if __name__ == "__main__":
    sys.exit(main())
