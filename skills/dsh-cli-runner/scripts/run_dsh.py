#!/usr/bin/env python3
"""Bounded, tool-free file-prompt execution through the installed DSH CLI."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import time
from urllib.parse import urlsplit


sys.path.insert(0, str(Path(__file__).resolve().parent))
from dsh_profile import overlay
from dsh_runtime import (check_runtime_identity, incompatible, ProcessInterrupted,
                         isolated_env, run_bounded, RunError, runtime, strict_json, verify_patch)
from dsh_session import check_events


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_json(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def publish_output(path: Path, raw: bytes, deadline: float | None = None, *,
                   completion: tuple[Path, dict] | None = None) -> None:
    """Publish complete bytes atomically without replacing an existing delivery."""
    fd, name = tempfile.mkstemp(prefix=".dsh-output-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        if deadline is not None and time.monotonic() >= deadline:
            raise RunError("deadline exhausted before atomic output publication")
        os.link(temporary, path)
        if completion is not None:
            receipt_path, completed = completion
            pending = receipt_path.with_suffix(".tmp")
            try:
                write_json(pending, completed)
                if deadline is not None and time.monotonic() >= deadline:
                    raise RunError("deadline exhausted before recording completion")
                os.replace(pending, receipt_path)
            except BaseException:
                # Undo only the link we published, never another writer's file.
                if os.path.samestat(path.lstat(), temporary.lstat()):
                    path.unlink()
                pending.unlink(missing_ok=True)
                raise
    finally:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass


def provider_profile(raw: bytes, model: str, cap: int | None, effort: str | None) -> dict:
    profile = strict_json(raw)
    if not isinstance(profile, dict):
        raise RunError("provider config must be a JSON object")
    key_ref = profile.get("apiKeyEnv")
    if not isinstance(key_ref, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key_ref):
        raise RunError("provider config requires an apiKeyEnv environment-variable reference")
    if key_ref in {"HOME", "PATH", "ENV", "BASH_ENV", "SHELLOPTS", "CDPATH", "IFS", "TMPDIR"} or key_ref.startswith(
            ("DSH_", "ELECTRON_", "NODE_", "DYLD_", "LD_", "BASH_FUNC_", "PYTHON")):
        raise RunError("apiKeyEnv cannot control the execution environment")
    if "baseURL" in profile:
        endpoint = urlsplit(profile["baseURL"] if isinstance(profile["baseURL"], str) else "")
        if (endpoint.scheme not in ("http", "https") or not endpoint.hostname or endpoint.username is not None
                or endpoint.query or endpoint.fragment):
            raise RunError("baseURL must be a plain endpoint without credentials, query or fragment")
    # Headers and inline credentials can leak through configuration receipts.
    forbidden = {"apikey", "api_key", "headers", "authorization", "__jsexpr", "__proto__", "constructor",
                 "prototype", "token", "accesstoken", "access_token", "password", "secret", "bearer"}
    def has_inline_credentials(value: object) -> bool:
        if isinstance(value, dict):
            return any(key.lower() in forbidden or has_inline_credentials(item) for key, item in value.items())
        return isinstance(value, list) and any(has_inline_credentials(item) for item in value)
    forbidden.add("apikeyenv")
    if has_inline_credentials({k:v for k,v in profile.items() if k != "apiKeyEnv"}):
        raise RunError("inline credentials, headers and loader expressions are unsupported; use apiKeyEnv")
    models = profile.get("models")
    if not isinstance(models, list) or not models or not all(isinstance(m, dict) for m in models):
        raise RunError("provider config requires an explicit nonempty models list")
    selected = [m for m in models if m.get("id") == model]
    if len(selected) != 1:
        raise RunError("requested model must occur exactly once in provider config")
    selected = selected[0]
    if profile.keys() & {"modelOverrides", "maxRetries", "maxRetryDelayMs"}:
        raise RunError("ambiguous model overrides or retry settings")
    for item in (profile, selected):
        compat = item.get("compat", {})
        if not isinstance(compat, dict) or compat.get("supportsFinishReason", True) is not True:
            raise RunError("the provider must report an explicit finish reason")
        if compat.keys() & {"chatTemplateArgs", "chatTemplateKwargs"}:
            raise RunError("custom template arguments are unsupported")
    # Register only the selected model; do not discover or silently switch routes.
    profile["models"] = [selected]
    if cap is not None:
        selected["maxTokens"] = cap
    if effort is not None:
        levels = selected.get("reasoningEfforts")
        if not isinstance(levels, dict) or effort not in levels:
            raise RunError("reasoning level must be explicitly declared in selected model reasoningEfforts")
        profile["reasoning"] = effort
    profile["retryPolicy"] = {"mode": "normal", "maxRetries": 0}
    return profile


def main(argv: list[str] | None = None) -> int:
    if sys.version_info < (3, 10):
        print("dsh-cli-runner requires Python 3.10+", file=sys.stderr)
        return 1
    argv = list(sys.argv[1:] if argv is None else argv)
    if "--check-client" in argv:
        probe = argparse.ArgumentParser(description="Check the installed DSH launcher and headless profile offline")
        probe.add_argument("--check-client", action="store_true", required=True)
        probe.add_argument("--cli-entry")
        selection = probe.parse_args(argv)
        try:
            with tempfile.TemporaryDirectory(prefix="nullius-dsh-client-") as tmp:
                scratch = Path(tmp).resolve()
                (scratch / "home").mkdir()
                (scratch / "workspace").mkdir()
                env = isolated_env(scratch)
                deadline = time.monotonic() + 30
                command, entries, identity = runtime(selection.cli_entry, scratch, env, deadline)
                if identity["tool_profile"] == "native_registry":
                    profile = {"apiKeyEnv": "PROBE_KEY", "models": [{"id": "probe", "maxTokens": 1}],
                               "retryPolicy": {"mode": "normal", "maxRetries": 0}}
                    rows = overlay(entries, scratch, profile, "probe", "probe", "", identity["tool_profile"])
                    patch = scratch / "dispatch.patch.json"
                    write_json(patch, rows)
                    verify_patch(command, entries, identity, patch, rows, scratch, env, deadline)
                check_runtime_identity(identity)
                print(f"DSH {identity['version']} at {identity['entry']}")
                if identity["schema_diagnostics"]:
                    print("Verified isolated configuration with the unprojected upstream-skills row disabled.")
                print(f"Headless profile verified ({identity['tool_profile']}); session.v4.jsonl is verified on dispatch.")
            return 0
        except (RunError, OSError, ValueError, TypeError, RecursionError) as exc:
            print(f"dsh-cli-runner: {exc}", file=sys.stderr)
            return 1
    parser = argparse.ArgumentParser(description=__doc__,
        epilog="Use --check-client [--cli-entry PATH] to check the installed desktop profile without dispatch.")
    parser.add_argument("--cli-entry", help="Installed desktop dsh launcher (otherwise resolve dsh on PATH)")
    parser.add_argument("--provider", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--provider-config-file", type=Path, required=True)
    parser.add_argument("--prompt-file", type=Path, required=True)
    parser.add_argument("--system-prompt-file", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--trace-dir", type=Path)
    parser.add_argument("--timeout-secs", type=float, required=True, help="Total local deadline; strictly positive")
    parser.add_argument("--max-tokens", type=int)
    parser.add_argument("--reasoning")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    started = time.monotonic()
    run = None
    receipt = {"status": "preflight_failed", "provider": args.provider, "model": args.model, "attempt_limit": 1, "timeout_secs": args.timeout_secs}
    try:
        if not math.isfinite(args.timeout_secs) or args.timeout_secs <= 0:
            raise RunError("timeout-secs must be finite and strictly positive")
        if args.max_tokens is not None and args.max_tokens <= 0:
            raise RunError("max-tokens must be strictly positive")
        if args.provider.lower() in {"__jsexpr", "__proto__", "constructor", "prototype"}:
            raise RunError("unsupported provider identifier")
        if not args.provider.strip() or not args.model.strip():
            raise RunError("provider and model must be nonblank")
        out = args.out.expanduser().absolute()
        if out.exists() or out.is_symlink():
            raise RunError("output path already exists; choose a fresh output path")
        prompt = args.prompt_file.read_text(encoding="utf-8")
        if not prompt.strip() or "\0" in prompt:
            raise RunError("prompt must be nonblank UTF-8 without NUL")
        persona = args.system_prompt_file.read_text(encoding="utf-8") if args.system_prompt_file else ""
        if "{{" in persona and "}}" in persona.split("{{", 1)[1]:
            raise RunError("the system prompt must not include DSH template expressions")
        profile_bytes = args.provider_config_file.read_bytes()
        profile = provider_profile(profile_bytes, args.model, args.max_tokens, args.reasoning)
        cap = profile["models"][0].get("maxTokens")
        if cap is not None and (type(cap) is not int or not 0 < cap <= 2**53 - 1):
            raise RunError("maxTokens must be a positive safe integer")
        if not args.dry_run and not os.environ.get(profile["apiKeyEnv"]):
            raise RunError("selected apiKeyEnv is not exported; no credential stores are copied or read")
        trace = (args.trace_dir or Path(str(out) + ".attempts")).expanduser().absolute()
        trace.mkdir(parents=True, exist_ok=True)
        run = Path(tempfile.mkdtemp(prefix="run.", dir=trace)).resolve(strict=True)
        run.chmod(0o700)
        (run / "workspace").mkdir()
        (run / "home").mkdir()
        env = isolated_env(run)
        deadline = started + args.timeout_secs
        command, entries, identity = runtime(args.cli_entry, run, env, deadline)
        patch = run / "dispatch.patch.json"
        rows = overlay(entries, run, profile, args.provider, args.model, persona, identity["tool_profile"])
        write_json(patch, rows)
        verify_patch(command, entries, identity, patch, rows, run, env, deadline)
        if not args.dry_run:
            key = profile["apiKeyEnv"]
            env[key] = os.environ[key]
        task = "Task:\n" + prompt
        cmd = command + ["--profile", "headless", "--patch", str(patch), task]
        # execve limits include argv, environment and pointers; Linux also has
        # a per-string 32-page cap. Oversized input is refused, never truncated.
        arg_max = os.sysconf("SC_ARG_MAX")
        size = sum(len(os.fsencode(s)) + 1 for s in cmd) + sum(len(os.fsencode(k + "=" + v)) + 1 for k, v in env.items())
        size += (len(cmd) + len(env) + 2) * 8
        if size + 16384 >= arg_max or (sys.platform.startswith("linux") and len(task.encode()) + 1 > 32 * os.sysconf("SC_PAGE_SIZE")):
            raise RunError("prompt exceeds exec argument budget; partition the task before dispatch")
        receipt.update(runtime=identity, prompt_sha256=digest(prompt.encode()), system_sha256=digest(persona.encode()),
                       provider_config_sha256=digest(profile_bytes), argv_bytes=size,
                       isolated_cwd=str(run / "workspace"), trace=str(run), tool_mode="none")
        if args.dry_run:
            receipt["status"] = "dry_run"
            return 0
        stdout = run / "stdout.txt"
        stderr = run / "stderr.txt"
        with stdout.open("wb") as sout, stderr.open("wb") as serr:
            dispatched_ms = time.time_ns() // 1_000_000
            try:
                exit_code = run_bounded(cmd, run / "workspace", env, sout, serr, deadline)
            except ProcessInterrupted:
                partial = stdout.read_bytes()
                if partial.strip():
                    (run / "output.partial").write_bytes(partial)
                receipt["status"] = "interrupted"
                raise
        receipt.update(status="failed", exit_code=exit_code)  # a dispatch occurred
        raw = stdout.read_bytes()
        if raw.strip():
            (run / "output.partial").write_bytes(raw)
        if exit_code != 0:
            raise RunError("DSH exited unsuccessfully; retain stderr and session log as failure evidence")
        logs = list((run / "home/sessions").rglob("session*.jsonl*"))
        if len(logs) != 1:
            raise RunError(f"DSH {identity['version']}: expected exactly one durable plaintext session log; found {len(logs)}")
        if logs[0].name != "session.v4.jsonl":
            raise incompatible(identity["version"], f"unsupported session log {logs[0].name}; expected session.v4.jsonl")
        if logs[0].resolve(strict=True) != logs[0]:
            raise RunError("session log must be inside the isolated root")
        log_text = logs[0].read_bytes().decode("utf-8")
        if not log_text.endswith("\n"):
            raise RunError("incomplete final session record")
        events = [strict_json(line) for line in log_text[:-1].split("\n")]
        if not events or not isinstance(events[0], dict) or events[0].get("version") != 4:
            observed = events[0].get("version") if events and isinstance(events[0], dict) else None
            raise incompatible(identity["version"], f"unsupported session header version {observed!r}; expected 4")
        if events[0].get("id") != logs[0].parent.name:
            raise RunError("session directory identity differs from header")
        registry = identity["tool_profile"] == "native_registry"
        if registry and not dispatched_ms <= events[0].get("createdAt", -1) <= time.time_ns() // 1_000_000:
            raise RunError("session timestamp outside dispatch interval")
        try:
            final, evidence = check_events(events, args.provider, args.model, cap, profile.get("reasoning"), str(run / "workspace"),
                                           task=task if registry else None, persona=persona,
                                           api=profile.get("api"))
        except AttributeError as exc:
            raise RunError("malformed nested session event") from exc
        if raw.decode("utf-8") != final + "\n":
            raise RunError("stdout differs from the complete committed final assistant text")
        if time.monotonic() - started >= args.timeout_secs:
            raise RunError("deadline exhausted before output delivery")
        check_runtime_identity(identity)
        if time.monotonic() >= started + args.timeout_secs:
            raise RunError("deadline exhausted during runtime identity verification")
        out.parent.mkdir(parents=True, exist_ok=True)
        receipt.update(evidence=evidence, output_sha256=digest(raw), session_log=str(logs[0]))
        receipt["elapsed_secs"] = time.monotonic() - started
        publish_output(out, raw, deadline,
                       completion=(run / "receipt.json", {**receipt, "status": "completed"}))
        receipt["status"] = "completed"
        return 0
    except (RunError, OSError, ValueError, KeyError, TypeError, RecursionError) as exc:
        receipt["error"] = str(exc) if isinstance(exc, RunError) else f"invalid input or runtime evidence ({type(exc).__name__})"
        if receipt["status"] != "interrupted":
            receipt["status"] = "failed"
        print("dsh-cli-runner: " + receipt["error"], file=sys.stderr)
        return 1
    finally:
        if run is not None:
            if receipt["status"] != "completed":
                receipt["elapsed_secs"] = time.monotonic() - started
                write_json(run / "receipt.json", receipt)
            print(f"dsh-cli-runner: receipt {run / 'receipt.json'}", file=sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
