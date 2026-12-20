"""Current desktop CLI discovery and explicit tool-free profile composition."""
from __future__ import annotations
from contextlib import closing
import hashlib
import json
import math
import os
import re
from pathlib import Path
import select
import shutil
import signal
import subprocess
import time

from dsh_profile import RunError, incompatible, profile_entries, verify_composed


def hash_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as stream:
        before = os.fstat(stream.fileno())
        if not path.is_file():
            raise RunError('runtime identity requires regular files')
        while chunk := stream.read(1024 * 1024):
            h.update(chunk)
        after = os.fstat(stream.fileno())
    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns):
        raise RunError('runtime changed while hashing')
    return h.hexdigest()

def check_runtime_identity(identity: dict) -> None:
    for item in identity['files']:
        if hash_file(Path(item['path'])) != item['sha256']:
            raise RunError('DSH runtime changed during the bounded call')

class ProcessInterrupted(RunError):
    pass


def child_exited(pid: int, timeout: float) -> bool:
    """Observe exit without reaping. The leader reserves the process group ID."""
    if hasattr(select, "kqueue"):  # macOS Python does not expose waitid.
        with closing(select.kqueue()) as queue:
            try:
                queue.control([select.kevent(pid, select.KQ_FILTER_PROC,
                               select.KQ_EV_ADD | select.KQ_EV_ONESHOT, select.KQ_NOTE_EXIT)], 0, 0)
                return bool(queue.control(None, 1, timeout))
            except ProcessLookupError:
                return True  # The kernel refuses to watch a zombie.
    if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT | os.WNOHANG) is not None:
        return True
    time.sleep(min(timeout, .01))
    return False


def terminate(proc: subprocess.Popen, *, exited: bool = False) -> None:
    """Signal before reaping, including descendants left by a successful CLI."""
    if proc.returncode is not None:
        return
    try:
        if not exited:
            os.killpg(proc.pid, signal.SIGTERM)
            time.sleep(1)  # preserve the TERM grace without consuming the PID
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        # macOS also returns EPERM for a group with only a zombie leader.
        pass
    finally:
        proc.wait()


def run_bounded(cmd, cwd, env, stdout, stderr, deadline: float) -> int:
    """Run one local probe or dispatch within the common absolute deadline."""
    cancelled = False

    def cancel(_signum, _frame):
        nonlocal cancelled
        cancelled = True  # repeated cancellation cannot interrupt cleanup

    handlers = {sig: signal.signal(sig, cancel) for sig in (signal.SIGTERM, signal.SIGINT)}
    # An inherited SIG_IGN would let the kernel reap the group leader.
    handlers[signal.SIGCHLD] = signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    try:
        if cancelled or time.monotonic() >= deadline:
            raise ProcessInterrupted("deadline exhausted or cancelled before launch")
        proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr, start_new_session=True)
        exited = reaped_elsewhere = False
        try:
            while not cancelled and (left := deadline - time.monotonic()) > 0:
                if child_exited(proc.pid, min(.1, left)):
                    exited = True
                    break
        except ChildProcessError as exc:
            reaped_elsewhere = True
            raise RunError("local CLI reaped outside the supervisor") from exc
        finally:
            if not reaped_elsewhere:
                terminate(proc, exited=exited)
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)
    if cancelled or not exited or time.monotonic() >= deadline:
        raise ProcessInterrupted("deadline or cancellation interrupted the local process group")
    return proc.returncode


def runtime(entry: str | None, run: Path, env: dict, deadline: float) -> tuple[list[str], list[dict], dict]:
    binary = entry or shutil.which('dsh')
    if not binary:
        raise RunError('dsh not found; select the installed desktop dsh launcher with --cli-entry')
    launcher = Path(binary).expanduser().resolve(strict=True)
    if not os.access(launcher, os.X_OK) or len(launcher.parents) < 4:
        raise RunError('DSH launcher must be an installed executable')
    resources = launcher.parents[3]
    executable = launcher_executable(launcher, resources)
    files = [launcher, resources / 'app.asar', executable, resources / 'runtime/versions.json']
    identity = {'installation': 'desktop', 'entry': str(launcher),
                'files': [{'path': str(p), 'sha256': hash_file(p)} for p in files]}
    command = [str(launcher)]
    _, version, _ = probe(command + ['--version'], 'runtime-version', run, env, deadline)
    version = version.strip()
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.+-]+)?", version):
        raise incompatible(repr(version)[:100], "unrecognized client version output")
    identity['version'] = version
    try:
        code, schema_text, stderr = probe(command + ['--profile', 'headless', '--dump-config-schema'],
                                          'runtime-schema', run, env, deadline)
        schema = strict_json(schema_text)
    except (ValueError, RunError) as exc:
        raise incompatible(version, f"cannot read headless --dump-config-schema ({exc})") from exc
    entries, tools_profile = profile_entries(schema, version, code, stderr)
    identity["schema_exit_code"] = code
    identity["schema_diagnostics"] = schema["x-cordis"].get("diagnostics", [])
    identity["tool_profile"] = tools_profile
    identity['profile_schema_sha256'] = hashlib.sha256(schema_text.encode()).hexdigest()
    return command, entries, identity

def strict_json(raw):
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise RunError("duplicate JSON keys in input or runtime evidence")
        return obj

    def invalid(_):
        raise RunError("nonfinite JSON number")

    def finite(raw_number):
        value = float(raw_number)
        if not math.isfinite(value):
            raise RunError("nonfinite JSON number")
        return value

    return json.loads(raw, object_pairs_hook=unique, parse_constant=invalid, parse_float=finite)


def launcher_executable(launcher, resources):
    # Match the whole launcher, including the executable selection. The child
    # uses only the system PATH for uname, dirname and readlink.
    prefix = '''#!/bin/sh
set -e
launcher=$0
while [ -L "$launcher" ]; do
  directory=$(CDPATH= cd -- "$(dirname -- "$launcher")" && pwd -P)
  target=$(readlink "$launcher")
  case "$target" in
    /*) launcher=$target ;;
    *) launcher=$directory/$target ;;
  esac
done
resources=$(CDPATH= cd -- "$(dirname -- "$launcher")/../../.." && pwd -P)
'''
    selection = '''case "$(uname -s)" in
  Linux) executable="$resources/../deepseek-harness" ;;
  *) executable="$resources/../MacOS/DeepSeek Harness" ;;
esac
'''
    suffix = ' --expose-internals "$resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js" "$@"\n'
    direct = 'ELECTRON_RUN_AS_NODE=1 exec "$resources/../MacOS/DeepSeek Harness"'
    selected = 'ELECTRON_RUN_AS_NODE=1 exec "$executable"'
    comment = '# Run the installed CLI without changing the invoking shell or working directory.\n'
    body = launcher.read_bytes().decode("utf-8")
    if body.startswith("#!/bin/sh\n" + comment):
        body = body.replace(comment, "", 1)
    if launcher.relative_to(resources).as_posix() == 'runtime/cli/bin/dsh':
        if body == prefix + direct + suffix:
            return resources.parent / 'MacOS/DeepSeek Harness'
        if body == prefix + selection + selected + suffix:
            if os.uname().sysname == "Linux":
                return resources.parent / 'deepseek-harness'
            if os.uname().sysname == "Darwin":
                return resources.parent / 'MacOS/DeepSeek Harness'
    raise RunError('unsupported DSH installation layout; this runner requires the current desktop launcher')


def isolated_env(run):
    home = str(run / "home")
    return {"HOME": home, "DSH_HOME": home, "PATH": "/usr/bin:/bin", "DSH_TELEMETRY_DISABLED": "1"}


def probe(command, name, run, env, deadline):
    stdout = run / f'{name}.txt'
    stderr = run / f'{name}.stderr'
    try:
        with stdout.open("wb") as sout, stderr.open("wb") as serr:
            code = run_bounded(command, run / 'workspace', env, sout, serr, deadline)
    except ProcessInterrupted as exc:
        raise RunError('deadline exhausted during DSH runtime preflight or probe cancelled') from exc
    if (stdout.stat().st_size > 8_000_000 or stderr.stat().st_size > 16_384
            or (name != "runtime-schema" and (code or stderr.stat().st_size))):
        raise RunError('DSH runtime metadata probe failed; inspect retained probe diagnostics')
    return code, stdout.read_bytes().decode('utf-8'), stderr.read_bytes().decode('utf-8')


def verify_patch(command, entries, identity, patch, rows, run, env, deadline):
    if identity["tool_profile"] == "native_registry":
        _, composed, _ = probe(command + ["--profile", "headless", "--patch", str(patch), "--dump-config"],
                               "runtime-composed", run, env, deadline)
        verify_composed(composed, entries, rows)
        identity["composed_profile_sha256"] = hashlib.sha256(composed.encode()).hexdigest()
        if strict_json(patch.read_bytes()) != rows:
            raise RunError("DSH patch changed during preflight")
        check_runtime_identity(identity)
    if (run / "home/sessions").exists() or any((run / "workspace").iterdir()):
        raise RunError("preflight did not leave a fresh isolated workspace and session root")
