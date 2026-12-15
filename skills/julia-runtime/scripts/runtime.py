#!/usr/bin/env python3
"""Run trusted Julia drivers in fresh processes or exclusively owned jld sessions."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys
import time
import tomllib

HERE = Path(__file__).resolve().parent
LOCAL = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "nullius/julia-runtime"


class Refusal(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Refusal(reason)


def save(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    tmp.replace(path)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fingerprint(files):
    h = hashlib.sha256()
    for p in sorted(set(files)):
        target = p.resolve(strict=True)
        h.update(os.fsencode(p) + b"\0" + os.fsencode(target) + b"\0")
        h.update(b"dir" if target.is_dir() else digest(target).encode())
    return h.hexdigest()


def tree(path, root, ancestors=()):
    """Keep logical paths to catch retargeted links. Refuse loops and self-observation."""
    target = path.resolve(strict=True)
    if target.is_dir():
        require(target not in ancestors, f"cyclic input {path}")
        require(not root.is_relative_to(target), "session inside watched tree")
        yield path
        for child in path.iterdir():
            yield from tree(child, root, (*ancestors, target))
    else:
        require(target.is_file(), f"expected regular input {path}")
        yield path


def julia_path(base, relative):
    # Julia normalizes ".." lexically before looking up linked directories.
    require(isinstance(relative, str), "invalid dependency path")
    return Path(os.path.normpath(base / relative))


def inputs(state):
    """Separate revisable package code from resolution, external code and data."""
    project = Path(state["project"])
    root = Path(state["root"])
    code = [f for sub in ("src", "ext") if (project / sub).is_dir()
            for f in tree(project / sub, root) if f.suffix == ".jl" or f.is_dir()]
    config = list(project.glob("*.toml")) + list((project / "test").glob("*.toml"))
    watched = [Path(p) for p in state["watch"]]
    # A workspace member can inherit an ancestor's manifest. Include workspace
    # roots even when the selected file does not live in the member directory.
    project_names = ("JuliaProject.toml", "Project.toml")
    member = project
    for parent in project.parents:
        for name in project_names:
            candidate = parent / name
            if not candidate.is_file():
                continue
            projects = tomllib.loads(candidate.read_text()).get("workspace", {}).get("projects", [])
            if isinstance(projects, list) and any(
                    (parent / p).is_dir() and (parent / p).samefile(member) for p in projects):
                config.extend(parent.glob("*.toml"))
                member = parent
            break
    explicit = set()
    for path in config:
        if path.name in project_names:
            project_doc = tomllib.loads(path.read_text())
            entry = project_doc.get("path", project_doc.get("entryfile"))
            if entry is not None:
                watched.append(julia_path(path.parent, entry))
            name = project_doc.get("manifest")
            if name is not None:
                target = julia_path(path.parent, name)
                if target.is_file():
                    explicit.add(target)
    config.extend(explicit.difference(config))
    for path in config:
        if path in explicit or path.name in project_names or path.name.startswith(("Manifest", "JuliaManifest")):
            doc = tomllib.loads(path.read_text())
            entries = list(doc.get("sources", {}).values())
            # Older manifests list [[Package]] at the root. Current ones use [[deps.Package]].
            deps = doc.get("deps", {}) if "manifest_format" in doc or path.name in project_names else doc
            for value in deps.values():
                if isinstance(value, list):
                    entries.extend(value)
            for entry in entries:
                if isinstance(entry, dict) and "path" in entry:
                    dep = julia_path(path.parent, entry["path"])
                    if dep.is_file():
                        watched.append(dep)
                        continue
                    if "entryfile" in entry:
                        watched.append(julia_path(dep, entry["entryfile"]))
                    if dep.resolve(strict=True) != project:
                        require(dep.is_dir(), f"missing dependency {dep}")
                        watched.extend(dep / part for part in ("src", "ext") if (dep / part).is_dir())
                        watched.extend(dep.glob("*.toml"))
    for path in watched:
        config.extend(tree(path, root))
    config.extend((Path(state["root"]) / "depot/environments").glob("jld-v*/*.toml"))
    return {"config": fingerprint(config), "source": fingerprint(code)}


def tool(binary):
    path = shutil.which(binary)
    require(path, f"executable unavailable: {binary}")
    return str(Path(path).absolute())


def environment(state):
    root = Path(state["root"])
    env = os.environ.copy()
    for name in list(env):
        if name.startswith("JLD_") or name in ("JULIA_PROJECT", "JULIA_LOAD_PATH"):
            del env[name]
    env.update(XDG_CACHE_HOME=str(root / "cache"), JULIA_LOAD_PATH="@:@stdlib",
               JULIA_DEPOT_PATH=state["depots"], JULIA_PKG_OFFLINE="true",
               JULIA_NUM_PRECOMPILE_TASKS="1", JULIA_NUM_THREADS=str(state["threads"]),
               OPENBLAS_NUM_THREADS="1", MKL_NUM_THREADS="1", OMP_NUM_THREADS="1",
               JLD_CLIENT_JULIA=state["julia"])
    return env


def execute(command, state, out, label, timeout):
    with (out / (label + ".out")).open("wb") as stdout, (out / (label + ".err")).open("wb") as stderr:
        with subprocess.Popen(command, cwd=state["project"], env=environment(state),
                              stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
                              start_new_session=True) as proc:
            try:
                return proc.wait(timeout)
            except (subprocess.TimeoutExpired, KeyboardInterrupt):
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
                raise


def jld(state, *args):
    return [state["jld"], "--project=" + state["project"], "--name=" + state["name"],
            "--julia=" + state["julia"], *args]


def status(state, out, label="status"):
    code = execute(jld(state, "status"), state, out, label, 15)
    require(code == 0, "cannot query daemon")
    fields = dict(re.findall(r"^(\w+):[ \t]+([^\n]+)", (out / (label + ".out")).read_text(), re.M))
    require(fields.get("project") == state["project"] and state["name"] in fields.get("id", ""),
            "daemon identity mismatch")
    if fields.get("state") == "not running":
        return None
    require(fields.get("state") == "idle", "daemon busy or unresponsive")
    pid = int(fields["pid"])
    require(state.get("pid", pid) == pid, "daemon PID changed")
    if label != "stopping":
        require("startup" not in fields and "revise" not in fields, "daemon initialization failed")
    return pid


def daemon_paths(args):
    base = args.tool_depot or (LOCAL / "depot" if (LOCAL / "depot").is_dir() else Path.home() / ".julia")
    binary = args.jld or shutil.which("jld") or str(LOCAL / "bin/jld")
    return base.resolve(), binary


def create(args, root):
    project = args.project.resolve(strict=True)
    require(any((project / name).is_file() for name in ("Project.toml", "JuliaProject.toml")),
            "expected a Julia project directory")
    require(not root.is_relative_to(project), "put the session outside the project")
    require(os.pathsep not in str(root), "invalid depot path")
    warm = args.action == "start"
    julia = tool(args.julia)
    depots = [str(root / "depot")]
    if warm:
        base, binary = daemon_paths(args)
        depots.append(str(base))
    depots.append(os.environ.get("JULIA_DEPOT_PATH") or str(Path.home() / ".julia") + os.pathsep)
    state = dict(root=str(root), project=str(project), owner=args.owner, julia=julia,
                 threads=args.threads, name="nl" + secrets.token_hex(10),
                 depots=os.pathsep.join(depots), watch=[str(p.absolute()) for p in args.watch],
                 phase="pending", mode="warm" if warm else "fresh")
    if warm:
        state["jld"] = tool(binary)
        version = subprocess.run([julia, "--startup-file=no", "--history-file=no",
                                  "--project=" + str(project), "-e",
                                  'print(VERSION.major, ".", VERSION.minor)'],
                                 capture_output=True, text=True, cwd=project, timeout=30, check=True).stdout
        require(re.fullmatch(r"\d+\.\d+", version), "cannot resolve Julia version")
        name = "jld-v" + version
        src = base / "environments" / name
        require((src / "Manifest.toml").is_file() and (src / "Project.toml").is_file(),
                f"prepare jld with setup in {base} for Julia {version}, or use fresh")
        dest = root / "depot/environments" / name
        dest.mkdir(parents=True)
        for filename in ("Project.toml", "Manifest.toml"):
            shutil.copyfile(src / filename, dest / filename)
        state["client_hash"] = digest(Path(state["jld"]))
    return state


def invoke(args, state, out, result):
    action = args.action
    root = Path(state["root"])
    record = root / "session.json"
    if action in ("status", "stop"):
        require(state["mode"] == "warm", "not a managed daemon")
        if state["phase"] == "closed":
            return "closed"
        require(state.get("pid"), "no confirmed daemon identity")
        pid = status(state, out, "stopping" if action == "stop" else "status")
        if action == "status":
            return state["phase"] if pid else "expired"
        if pid:
            require(execute(jld(state, "stop"), state, out, "stop", 20) == 0, "stop failed")
            require(status(state, out, "confirm") is None, "stop not confirmed")
        state["phase"] = "closed"
        save(record, state)
        return "closed"

    if action == "run":
        require(state["mode"] == "warm" and state["phase"] == "ready",
                "session not reusable, stop it and start a new one")
        require(digest(Path(state["jld"])) == state["client_hash"], "client changed")
        require(status(state, out), "session expired, no automatic replacement")
    state["phase"] = "pending"
    save(record, state)  # a killed client must not leave a reusable lease
    if action == "start":
        cmd = jld(state, f"--threads={state['threads']}", f"--idle-timeout={args.idle}", "start")
        code = execute(cmd, state, out, "start", args.timeout)
        require(code == 0, "daemon start failed")
        state["pid"] = status(state, out)
        require(state["pid"], "no live daemon")
        save(record, state)
    before = result["inputs"] = inputs(state)
    if action == "run":
        require(state["inputs"]["config"] == before["config"], "environment or watched inputs changed")
        if state["inputs"]["source"] != before["source"]:
            require(args.revise, "source changed, inspect edits before opting into --revise")
            result["revised"] = True
    driver = args.file.resolve(strict=True) if action != "start" else None
    driver_hash = digest(driver) if driver else None
    result.update(driver=str(driver) if driver else None, sha256=driver_hash)
    request = out / "request.jl"
    params = [state["project"], str(driver or ""), str(out / "observed.toml"),
              str(state.get("pid", 0)), str(state["threads"]), state.get("identity", "")]
    def quote(x):
        return json.dumps(str(x), ensure_ascii=False).replace("$", "\\$")
    request.write_text("include(" + quote(HERE / "observe.jl") + ")\n" +
                       "RuntimeObservation.run_driver(@__MODULE__, " +
                       ", ".join(map(quote, params)) + ")\n")
    if action == "fresh":
        cmd = [state["julia"], "--startup-file=no", "--history-file=no",
               f"--threads={state['threads']}", "--project=" + state["project"], str(request)]
    else:
        cmd = jld(state, "--no-autostart", "--scratch", f"--timeout={args.timeout}", "run", str(request))
    # jld itself interrupts at the deadline. Only its control client needs grace.
    deadline = args.timeout if action == "fresh" else args.timeout + 10
    code = result["exit_code"] = execute(cmd, state, out, "driver", deadline)
    if code:
        return {124: "timeout", 130: "interrupted"}.get(code, "failed")
    if action != "fresh":
        warnings = ("jld: Revise failed to apply", "jld: Revise.revise() threw",
                    "jld: the daemon may be running STALE")
        with (out / "driver.err").open(errors="replace") as stream:
            require(not any(line.startswith(warnings) for line in stream), "stale Revise state")
    with (out / "observed.toml").open("rb") as stream:
        observed = result["observed"] = tomllib.load(stream)
    require(observed["complete"] is True, "driver did not finish normally")
    require(before == inputs(state) and (not driver or digest(driver) == driver_hash),
            "inputs changed during execution")
    state.update(inputs=before, identity=observed["identity"], pid=observed["pid"],
                 phase="closed" if action == "fresh" else "ready")
    save(record, state)
    return {"start": "ready", "run": "exploratory", "fresh": "completed"}[action]


def positive(value):
    n = int(value)
    if n < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return n


def dispatch(args, result):
    if args.action in ("doctor", "prepare"):
        sys.dont_write_bytecode = True
        from capabilities import inspect
        inspect(args, LOCAL, tool(args.julia), *daemon_paths(args), result)
        return
    import fcntl
    root = args.session.resolve()
    require(args.owner.strip(), "missing owner")
    if args.action in ("start", "fresh"):
        require(not root.is_relative_to(args.project.resolve()), "session inside project")
        root.mkdir(mode=0o700, parents=True)
    with (root / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.action in ("start", "fresh"):
            state = create(args, root)
        else:
            state = json.loads((root / "session.json").read_text())
            require(state["root"] == str(root) and state["owner"] == args.owner, "wrong session or owner")
        out = root / secrets.token_hex(8)
        out.mkdir(mode=0o700)
        result.update(out=str(out), mode=state["mode"], project=state["project"])
        result["status"] = invoke(args, state, out, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    actions = parser.add_subparsers(dest="action", required=True)
    for action in ("doctor", "prepare"):
        sub = actions.add_parser(action, allow_abbrev=False)
        sub.add_argument("--project", type=Path, required=True)
        sub.add_argument("--julia", default="julia")
        sub.add_argument("--jld")
        sub.add_argument("--tool-depot", type=Path)
        if action == "doctor":
            sub.add_argument("--tools", type=Path)
        else:
            source = sub.add_mutually_exclusive_group(required=True)
            source.add_argument("--archive", type=Path)
            source.add_argument("--download", action="store_true")
    for action in ("start", "run", "fresh", "status", "stop"):
        sub = actions.add_parser(action, allow_abbrev=False)
        sub.add_argument("--session", type=Path, required=True)
        sub.add_argument("--owner", required=True)
        if action in ("start", "fresh"):
            sub.add_argument("--project", type=Path, required=True)
            sub.add_argument("--julia", default="julia")
            sub.add_argument("--threads", type=positive, default=1)
            sub.add_argument("--watch", action="append", type=Path, default=[])
        if action == "start":
            sub.add_argument("--jld")
            sub.add_argument("--tool-depot", type=Path)
            sub.add_argument("--idle", type=positive, default=1200)
        if action in ("run", "fresh"):
            sub.add_argument("--file", required=True, type=Path)
        if action == "run":
            sub.add_argument("--revise", action="store_true")
        if action in ("run", "fresh", "start"):
            sub.add_argument("--timeout", type=positive, default=180)
    args = parser.parse_args()
    result = {"action": args.action, "status": "unavailable"}
    start = time.monotonic()
    try:
        require(os.name == "posix", "local sessions require POSIX process groups and flock")
        dispatch(args, result)
    except subprocess.TimeoutExpired:
        result["status"] = "timeout"
    except KeyboardInterrupt:
        result["status"] = "interrupted"
    except (Refusal, OSError, ValueError, KeyError, TypeError, RuntimeError,
            subprocess.CalledProcessError) as exc:
        result["error"] = str(exc)[:500]
    result["elapsed"] = time.monotonic() - start
    if "out" in result:
        save(Path(result["out"]) / "report.json", result)
    print(json.dumps(result))
    return {"failed": 1, "unavailable": 2, "timeout": 124, "interrupted": 130,
            "expired": 2, "pending": 2}.get(result["status"], 0)


if __name__ == "__main__":
    sys.exit(main())
