from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/run_dsh.py"
SPEC = importlib.util.spec_from_file_location("dsh_runner", SCRIPT)
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)
processes = sys.modules["dsh_runtime"]


def events(text="complete result"):
    config = {"provider": "chosen-route", "model": "chosen-model", "maxTokens": 2048, "reasoningEffort": "low"}
    replay = {"response": {"kind": "pi-ai", "version": 2, "api": "openai-completions", "provider": "chosen-route", "model": "chosen-model", "stopReason": "stop", "responseId": "fake-response"}}
    return [
        {"type": "session", "version": 4, "id": "session-fake", "createdAt": 1792563270076, "cwd": "/fixture/workspace", "isSeeded": False, "delegationDepth": 0},
        {"type": "turn/start", "seq": 0, "data": {"turn": 1}},
        {"type": "request/header", "seq": 1, "data": {"header": {"config": config, "tools": []}}},
        {"type": "assistant/message", "seq": 2, "data": {"turn": 1, "step": 1, "message": {
            "role": "assistant", "source": {"kind": "model", "provider": "chosen-route", "model": "chosen-model", "replayState": replay},
            "content": [{"type": "text", "text": text}]},
            "stream": [
                {"type": "chunk", "time": 1792563270187, "chunk": {"type": "block-start", "index": 0, "blockType": "text"}},
                {"type": "text-chunks", "time0": 1792563270188, "index": 0, "dt": [], "texts": [text]},
                {"type": "chunk", "time": 1792563270195, "chunk": {"type": "block-end", "index": 0, "block": {"type": "text", "text": text}}},
                {"type": "chunk", "time": 1792563270195, "chunk": {"type": "finish", "reason": {"kind": "stop"}, "replayState": replay}}]}},
        {"type": "turn/end", "seq": 3, "data": {"turn": 1, "reason": {"kind": "completed"}}},
    ]


def check(rows):
    return runner.check_events(rows, "chosen-route", "chosen-model", 2048, "low")


def test_complete_message_and_full_unicode():
    text = "Result α\n" + "x" * 150000
    actual, evidence = check(events(text))
    assert actual == text
    assert evidence["provider_attestation"] == "unknown"


def test_canonical_header_omits_empty_tool_catalog():
    rows = events()
    del rows[2]["data"]["header"]["tools"]
    assert check(rows)[0] == "complete result"


def test_final_reasoning_only_message_cannot_reuse_earlier_text():
    rows = events()
    last = json.loads(json.dumps(rows[3]))
    last["seq"] = 3
    last["data"]["message"]["content"] = [{"type": "reasoning", "text": "unfinished"}]
    rows.insert(4, last)
    rows[-1]["seq"] = 4
    with pytest.raises(runner.RunError):
        check(rows)


@pytest.mark.parametrize("change", [
    "length", "error", "wrong-route", "tools", "wrong-cap", "wrong-effort", "missing-stop", "bad-sequence", "blank", "no-header", "no-terminal", "future-version",
])
def test_reject_misleading_success(change):
    rows = events()
    if change in ("length", "error"):
        rows[-1]["data"]["reason"]["kind"] = "max-tokens" if change == "length" else "error"
    elif change == "wrong-route":
        rows[2]["data"]["header"]["config"]["model"] = "other-model"
    elif change == "tools":
        rows[2]["data"]["header"]["tools"] = [{"name": "exit_plan_mode"}]
    elif change == "wrong-cap":
        rows[2]["data"]["header"]["config"]["maxTokens"] = 1024
    elif change == "wrong-effort":
        rows[2]["data"]["header"]["config"]["reasoningEffort"] = "high"
    elif change == "missing-stop":
        del rows[3]["data"]["message"]["source"]["replayState"]
    elif change == "bad-sequence":
        rows[3]["seq"] = 1
    elif change == "blank":
        rows[3]["data"]["message"]["content"] = [{"type": "reasoning", "text": "not final text"}]
    elif change == "no-header":
        del rows[2]
    elif change == "no-terminal":
        rows.pop()
    else:
        rows[0]["version"] = 99
    with pytest.raises(runner.RunError):
        check(rows)


@pytest.fixture
def dispatch(tmp_path):
    resources = tmp_path / "Harness.app/Contents/Resources"
    launcher = resources / "runtime/cli/bin/dsh"
    launcher.parent.mkdir(parents=True)
    launcher.write_text("""#!/bin/sh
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
ELECTRON_RUN_AS_NODE=1 exec "$resources/../MacOS/DeepSeek Harness" --expose-internals "$resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js" "$@"
""")
    launcher.chmod(0o755)
    (resources / "app.asar").write_text("synthetic test archive")
    (resources / "runtime/versions.json").write_text(json.dumps({"schemaVersion": 1, "node": "24.21.0", "pnpm": "11.28.5"}))
    executable = resources.parent / "MacOS/DeepSeek Harness"
    executable.parent.mkdir()
    executable.write_text("#!" + sys.executable + "\n" + r'''
import json,os,sys,time,signal
from pathlib import Path
mode=os.environ.get("FAKE_DSH_CASE","complete")
assert sys.argv[1] == "--expose-internals"
assert sys.argv[2].endswith("app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js")
assert os.environ["ELECTRON_RUN_AS_NODE"] == "1"
args=sys.argv[3:]
if args == ["--version"]:
    if mode == "slow-preflight": time.sleep(.6)
    if mode == "probe-child":
        import subprocess
        subprocess.Popen([sys.executable, "-c",
            "import time; from pathlib import Path; time.sleep(1.8); Path("+repr(os.environ["FAKE_MARKER"])+").touch()"])
        Path(os.environ["FAKE_PID_FILE"]).touch()
        time.sleep(4)
    print(os.environ.get("FAKE_DSH_VERSION", "0.2.1-rc.2"))
    raise SystemExit(0)
if "--dump-config-schema" in args:
    ids=os.environ["FAKE_DSH_IDS"].split()
    if mode == "missing-isolation": ids.remove("agent-instructions")
    if mode == "unknown-plugin": ids.append("future-executable-extension")
    aliases = {"timer":"@deepseek-ai/cordis-plugin-timer","subprocess":"@deepseek-ai/dsh-subprocess-local",
               "headless-startup":"@deepseek-ai/dsh-headless/startup","headless-runner":"@deepseek-ai/dsh-headless"}
    fields = {"agent-default-model":["provider","model"],"session-persistence-jsonl":["root","compression"],
              "llm-pi-ai":["providers"],"system-prompt":["includeHarnessIdentity","includeRuntimeContext","personaPrefix","personaSuffix"]}
    defs = {key:{"properties":dict.fromkeys(names,{})} for key,names in fields.items()}
    tools_mode = {"default":"native","anyOf":[{"const":"native"}]}
    if mode == "separate-executor":
        ids.extend(["tool-executor-native","tool-executor-ptc"])
        tools_mode = {"anyOf":[{"type":"null"},{"$ref":"#/$defs/loaderExpression"}]}
    elif mode == "unknown-tools":
        tools_mode = {"type":"boolean"}
    defs["tools"] = {"properties":{"mode":tools_mode}}
    if mode == "missing-config-field":
        del defs["system-prompt"]["properties"]["includeRuntimeContext"]
    entries = [{"id":i,"name":aliases.get(i,"@deepseek-ai/dsh-"+i),"configRef":"#/$defs/"+i} for i in ids]
    print(json.dumps({"$defs":defs, "x-cordis":{"profile":"headless","complete":True,"entries":entries}}))
    raise SystemExit(0)
if "--dump-default-config" in args:
    print("\n".join("- id: "+i+"\n  name: '@deepseek-ai/dsh-"+i+"'" for i in os.environ["FAKE_DSH_IDS"].split()))
    raise SystemExit(0)
if mode in ("timeout", "cancel"):
    print("usable partial output", flush=True)
    if mode == "cancel":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        Path(os.environ["FAKE_PID_FILE"]).write_text(str(os.getpid()))
    time.sleep(15)
patch=json.loads(Path(args[args.index("--patch")+1]).read_text())
def row(i):
    return next(r for r in reversed(patch) if r["id"] == i)
assert row("plan-mode")["disabled"]
assert row("session-title-llm")["disabled"]
assert row("credentials")["disabled"]
assert row("agent-instructions")["disabled"]
assert row("skill-filesystem")["disabled"]
assert row("llm-deepseek")["disabled"]
assert row("llm-deepseek-account")["disabled"]
assert all(r["disabled"] for r in patch if r["id"].startswith("tool-") and r["id"] != "tool-executor-native")
if mode == "separate-executor":
    assert not row("tool-executor-native")["disabled"] and "config" not in row("tools")
else:
    assert row("tools")["config"] == {"mode":"native"}
if mode == "unknown-plugin":
    assert row("future-executable-extension")["disabled"]
assert row("system-prompt")["config"] == {"personaPrefix":"", "personaSuffix":"", "includeHarnessIdentity":False, "includeRuntimeContext":False}
assert "packChunks" not in row("session-persistence-jsonl")["config"]
assert Path.cwd().name == "workspace"
assert os.environ["DSH_TELEMETRY_DISABLED"] == "1"
assert "DSH_TOOLS_MODE" not in os.environ
assert args[-1].startswith("Task:\n")
rows=json.loads(os.environ["FAKE_EVENTS"])
rows[0]["cwd"] = str(Path.cwd())
if mode == "wrong-cwd": rows[0]["cwd"] = "/unrelated/workspace"
if mode == "length": rows[-1]["data"]["reason"]["kind"]="max-tokens"
if mode == "route": rows[2]["data"]["header"]["config"]["model"]="other-model"
if mode == "old-session": rows[0]["version"] = 0
root=Path(os.environ["DSH_HOME"])/"sessions/ws/session-fake"
root.mkdir(parents=True)
(root/("session.jsonl" if mode=="old-filename" else "session.v4.jsonl")).write_text("".join(json.dumps(r)+"\n" for r in rows))
if mode in ("mutate-launcher", "mutate-archive"):
    resources=Path(sys.argv[2].split("/app.asar/")[0])
    changed=resources / ("runtime/cli/bin/dsh" if mode=="mutate-launcher" else "app.asar")
    changed.write_text(changed.read_text()+"\nmutation")
if mode == "mutate-provider-config":
    Path(os.environ["FAKE_PROVIDER_FILE"]).write_text(json.dumps({"apiKeyEnv":"CHANGED_CONFIG_KEY", "models":[{"id":"unselected-model"}]}))
if mode == "lingering-child":
    import subprocess
    subprocess.Popen([sys.executable, "-c",
        "import time; from pathlib import Path; time.sleep(4.1); Path("+repr(os.environ["FAKE_MARKER"])+").touch()"])
print("wrong stdout" if mode == "mismatch" else "complete result")
sys.exit(1 if mode == "exit-failure" else 0)
''')
    executable.chmod(0o755)
    # Literal current profile inventory: fixture must not inherit implementation allowlists.
    ids = "tool-plugin-manager plugin-manager timer hmr llm deepseek-llm-api-extensions session session-log-deepseek typert typert-loader typert-gateway remote-access session-title session-title-llm user-questions agent plugin-package-inventory-deepseek agent-default-model jobs llm-retry config-editor settings authorization deepseek-account credentials llm-pi-ai session-persistence-jsonl attachment-local session-query-sqlite working-directory tool-working-directory session-projection storage storage-json storage-domain session-projection-cache otel session-telemetry-otel subprocess sandbox sandbox-policy bash-sandbox pwsh-sandbox approval permission shell-env tool-bash tool-pwsh tool-jobs fs-observation-policy tool-fs tool-fs-search agent-instructions skill skill-filesystem tool-skill commands command-feedback goal goal-round-driver command-goal plan-mode token-meter compaction-basic command-compact subagent subagent-spawn-in-process subagent-fork-in-process tool-subagent-control tool-subagent-list-agents tool-subagent tool-subagent-fork ptc-runtime workflow-ptc tool-workflow timeout-policy spill-local spill-policy session-checkpoint-policy tool-result-pruner image-offload tool-todo tool-goal repeat-tool-reminder web web-search-deepseek web-deepseek-api web-fetch-http tool-web mcp-resources tools system-prompt agent-loop fs-sandbox llm-deepseek llm-deepseek-account headless-startup headless-runner"
    prompt = tmp_path / "prompt with spaces.txt"
    prompt.write_text("Inspect literal $(touch BAD) and `echo unsafe` inputs.")
    profile = tmp_path / "provider.json"
    profile.write_text(json.dumps({"apiKeyEnv": "TEST_MODEL_KEY", "models": [{"id": "chosen-model", "reasoningEfforts": {"low": "low"}}]}))
    out = tmp_path / "result.txt"
    env = os.environ | {"TEST_MODEL_KEY": "do-not-record-this-secret", "FAKE_EVENTS": json.dumps(events()), "FAKE_DSH_IDS": ids, "DSH_TOOLS_MODE": "code", "DSH_HOME": str(tmp_path / "user-home")}
    cmd = [sys.executable, str(SCRIPT), "--cli-entry", str(launcher), "--provider", "chosen-route", "--model", "chosen-model", "--provider-config-file", str(profile), "--prompt-file", str(prompt), "--out", str(out), "--max-tokens", "2048", "--reasoning", "low", "--timeout-secs", "4"]
    return cmd, env, out, tmp_path


def test_dispatch_capture_and_user_home_isolation(dispatch):
    cmd, env, out, root = dispatch
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 0, result.stderr
    assert out.read_text() == "complete result\n"
    receipt = json.loads(next(Path(str(out) + ".attempts").glob("run.*/receipt.json")).read_text())
    assert receipt["status"] == "completed"
    assert receipt["evidence"]["requests"][0]["maxTokens"] == 2048
    assert not (root / "BAD").exists()
    assert not (root / "user-home").exists()
    assert "do-not-record-this-secret" not in result.stdout + result.stderr + json.dumps(receipt)


@pytest.mark.parametrize("mode", ["length", "route", "mismatch", "exit-failure", "timeout", "old-session", "old-filename", "wrong-cwd", "mutate-launcher", "mutate-archive"])
def test_failed_dispatch_never_delivers(dispatch, mode):
    cmd, env, out, root = dispatch
    env["FAKE_DSH_CASE"] = mode
    if mode == "timeout":
        cmd[-1] = "0.4"
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 1
    assert not out.exists()
    run = next(Path(str(out) + ".attempts").glob("run.*"))
    receipt = json.loads((run / "receipt.json").read_text())
    assert receipt["status"] in ("failed", "interrupted")
    if mode == "timeout":
        assert receipt["timeout_secs"] == .4
        assert "deadline" in receipt["error"]
        # Preflight and CLI startup share the same local deadline. A timeout
        # before the first byte must not manufacture a partial delivery.
        raw = run / "stdout.txt"
        if not raw.exists() or not raw.stat().st_size:
            assert not (run / "output.partial").exists()
            return
        assert receipt["status"] == "interrupted"
        assert (run / "output.partial").read_bytes() == raw.read_bytes() == b"usable partial output\n"
    else:
        assert (run / "output.partial").exists()


def test_timeout_during_preflight_does_not_launch(dispatch):
    cmd, env, out, _ = dispatch
    env["FAKE_DSH_CASE"] = "slow-preflight"
    cmd[-1] = "0.4"
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 1
    run = next(Path(str(out) + ".attempts").glob("run.*"))
    receipt = json.loads((run / "receipt.json").read_text())
    assert receipt["status"] == "failed"
    assert "deadline exhausted during DSH runtime preflight" in receipt["error"]
    assert not (run / "stdout.txt").exists()
    assert not (run / "output.partial").exists()
    assert not out.exists()


@pytest.mark.parametrize("launch_secs, expected_wait", [(.3, .1), (.35, .05), (.5, 0.)])
def test_dispatch_wait_charges_launch_time_and_retains_partial(dispatch, monkeypatch, launch_secs, expected_wait):
    cmd, env, out, _ = dispatch
    cmd[-1] = "0.4"
    monkeypatch.setenv("TEST_MODEL_KEY", env["TEST_MODEL_KEY"])
    now = 0.
    waits, stopped = [], []
    def launch(*args, **kwargs):
        nonlocal now
        now += launch_secs
        kwargs["stdout"].write(b"usable partial output\n")
        kwargs["stdout"].flush()
        return SimpleNamespace(pid=42)

    def observe(_pid, timeout):
        nonlocal now
        waits.append(timeout)
        now += timeout
        return False

    monkeypatch.setattr(runner, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(runner, "runtime", lambda *args: (["fake-cli"], [], {"tool_profile":"fake"}))
    monkeypatch.setattr(runner, "overlay", lambda *args: [])
    monkeypatch.setattr(processes, "time", runner.time)
    monkeypatch.setattr(processes, "subprocess", SimpleNamespace(Popen=launch))
    monkeypatch.setattr(processes, "child_exited", observe)
    monkeypatch.setattr(processes, "terminate", lambda proc, exited: stopped.append(exited))
    assert runner.main(cmd[2:]) == 1
    assert waits == ([pytest.approx(expected_wait)] if expected_wait else [])
    assert stopped == [False]
    run = next(Path(str(out) + ".attempts").glob("run.*"))
    assert json.loads((run / "receipt.json").read_text())["status"] == "interrupted"
    assert (run / "output.partial").read_bytes() == b"usable partial output\n"
    assert not out.exists()


@pytest.mark.parametrize("second_signal", [signal.SIGTERM, signal.SIGINT])
def test_repeated_cancellation_cannot_interrupt_group_cleanup(dispatch, second_signal):
    cmd, env, out, root = dispatch
    pid_file = root / "child.pid"
    env.update(FAKE_DSH_CASE="cancel", FAKE_PID_FILE=str(pid_file))
    proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    child = None
    try:
        deadline = time.monotonic() + 3
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        assert pid_file.exists(), "mock child did not launch"
        child = int(pid_file.read_text())
        proc.send_signal(signal.SIGTERM)
        time.sleep(0.2)
        proc.send_signal(second_signal)
        proc.communicate(timeout=4)
        assert proc.returncode == 1
        assert not out.exists()
        with pytest.raises(ProcessLookupError):
            os.kill(child, 0)
        run = next(Path(str(out) + ".attempts").glob("run.*"))
        assert (run / "output.partial").read_text() == "usable partial output\n"
        assert json.loads((run / "receipt.json").read_text())["status"] == "interrupted"
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        if child is not None:
            try:
                os.killpg(child, signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_dry_run_without_credentials_does_not_launch(dispatch):
    cmd, env, out, root = dispatch
    del env["TEST_MODEL_KEY"]
    env["FAKE_DSH_CASE"] = "timeout"
    result = subprocess.run(cmd + ["--dry-run"], env=env, capture_output=True, text=True, timeout=4)
    assert result.returncode == 0
    assert not out.exists()
    run = next(Path(str(out) + ".attempts").glob("run.*"))
    assert not (run / "stdout.txt").exists()


def test_existing_delivery_not_overwritten(dispatch):
    cmd, env, out, root = dispatch
    out.write_text("old delivery")
    result = subprocess.run(cmd, env=env, capture_output=True, timeout=4)
    assert result.returncode == 1
    assert out.read_text() == "old delivery"


def test_atomic_publication_never_leaves_partial_delivery(tmp_path, monkeypatch):
    out = tmp_path / "result"
    def disk_failure(_fd):
        raise OSError("simulated storage failure")
    monkeypatch.setattr(runner.os, "fsync", disk_failure)
    with pytest.raises(OSError):
        runner.publish_output(out, b"complete result")
    assert not out.exists()
    assert list(tmp_path.iterdir()) == []


def test_atomic_publication_refuses_existing_file(tmp_path):
    out = tmp_path / "result"
    out.write_text("previous result")
    with pytest.raises(FileExistsError):
        runner.publish_output(out, b"complete result")
    assert out.read_text() == "previous result"
    assert list(tmp_path.iterdir()) == [out]


def test_oversized_prompt_refused_before_launch(dispatch):
    cmd, env, out, root = dispatch
    (root / "prompt with spaces.txt").write_text("x" * (os.sysconf("SC_ARG_MAX") + 1))
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=4)
    assert result.returncode == 1
    assert "argument budget" in result.stderr
    assert not out.exists()


@pytest.mark.parametrize("bad", [{"headers": {"Authorization": "secret"}}, {"apiKey": "secret"}])
def test_inline_credentials_refused(dispatch, bad):
    cmd, env, out, root = dispatch
    p = root / "provider.json"
    profile = json.loads(p.read_text()) | bad
    p.write_text(json.dumps(profile))
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=4)
    assert result.returncode == 1
    assert "secret" not in result.stdout + result.stderr


@pytest.mark.parametrize("version,mode", [("0.2.1-rc.3", "complete"), ("0.2.2-rc.3", "separate-executor"),
                                           ("5.0.0", "separate-executor")])
def test_version_with_supported_profile(dispatch, version, mode):
    cmd, env, out, _ = dispatch
    env.update(FAKE_DSH_VERSION=version, FAKE_DSH_CASE=mode)
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=5)
    assert result.returncode == 0, result.stderr
    receipt = json.loads(next(Path(str(out) + ".attempts").glob("run.*/receipt.json")).read_text())
    assert receipt["runtime"]["version"] == version


@pytest.mark.parametrize("version,mode,hint", [
    ("0.1.0-rc.7", "missing-isolation", "update the DSH client"),
    ("1.0.0", "unknown-tools", "update Nullius"),
    ("0.2.2-rc.3", "missing-config-field", "system-prompt"),
])
def test_refusal_names_observed_contract(dispatch, version, mode, hint):
    cmd, env, out, _ = dispatch
    env.update(FAKE_DSH_VERSION=version, FAKE_DSH_CASE=mode)
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=5)
    assert result.returncode == 1 and not out.exists()
    assert version in result.stderr and hint in result.stderr


def test_offline_client_check(dispatch):
    cmd, env, out, _ = dispatch
    entry = cmd[cmd.index("--cli-entry")+1]
    env.pop("TEST_MODEL_KEY")
    result = subprocess.run([*cmd[:2], "--cli-entry", entry, "--check-client"], env=env,
                            capture_output=True, text=True, timeout=5)
    assert result.returncode == 0 and entry in result.stdout and "0.2.1-rc.2" in result.stdout
    assert not out.exists()


def test_missing_isolation_row_refused(dispatch):
    cmd, env, out, _ = dispatch
    env["FAKE_DSH_CASE"] = "missing-isolation"
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=4)
    assert result.returncode == 1
    assert not out.exists()
    assert "isolation contract" in result.stderr


def test_unknown_profile_plugin_is_explicitly_disabled(dispatch):
    cmd, env, out, _ = dispatch
    env["FAKE_DSH_CASE"] = "unknown-plugin"
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=4)
    assert result.returncode == 0, result.stderr
    assert out.read_text() == "complete result\n"


@pytest.mark.parametrize("mutation", ["old-version", "null-id", "seeded", "delegated", "sequence-gap", "dropped-prefix", "old-replay", "wrong-role", "retry", "attempt", "wrong-stream-stop", "missing-stream"])
def test_current_session_integrity_refusals(mutation):
    rows = events()
    if mutation == "old-version":
        rows[0]["version"] = 0
    elif mutation == "null-id":
        rows[0]["id"] = None
    elif mutation == "seeded":
        rows[0]["isSeeded"] = True
    elif mutation == "delegated":
        rows[0]["delegationDepth"] = 1
    elif mutation in ("sequence-gap", "dropped-prefix"):
        for row in rows[1 if mutation == "dropped-prefix" else 3:]:
            row["seq"] += 1
    elif mutation == "old-replay":
        rows[3]["data"]["message"]["source"]["replayState"]["response"]["version"] = 1
    elif mutation == "wrong-role":
        rows[3]["data"]["message"]["role"] = "user"
    elif mutation in ("retry", "attempt"):
        rows.insert(3, {"type": "llm/retry" if mutation == "retry" else "assistant/attempt", "seq": 2, "data": {}})
        for index, row in enumerate(rows[1:]):
            row["seq"] = index
    elif mutation == "wrong-stream-stop":
        rows[3]["data"]["stream"][-1]["chunk"]["reason"]["kind"] = "length"
    else:
        del rows[3]["data"]["stream"]
    with pytest.raises(runner.RunError):
        check(rows)


def test_caller_cwd_must_match_fresh_session():
    with pytest.raises(runner.RunError):
        runner.check_events(events(), "chosen-route", "chosen-model", 2048, "low", expected_cwd="/different/workspace")


def test_resume_is_not_silently_accepted(dispatch):
    cmd, env, out, _ = dispatch
    result = subprocess.run(cmd + ["--resume", "old-session"], env=env, capture_output=True, text=True, timeout=4)
    assert result.returncode != 0
    assert not out.exists()


def test_missing_credentials_refused_before_dispatch(dispatch):
    cmd, env, out, _ = dispatch
    del env["TEST_MODEL_KEY"]
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=4)
    assert result.returncode == 1
    assert "apiKeyEnv" in result.stderr
    assert not out.exists()
    assert not list(Path(str(out) + ".attempts").glob("run.*/stdout.txt"))


@pytest.mark.parametrize("nested", [{"apiKey": "do-not-record-nested-secret"}, {"transport": {"headers": {"Authorization": "do-not-record-nested-secret"}}}])
def test_nested_selected_model_credentials_refused(dispatch, nested):
    cmd, env, out, root = dispatch
    profile_file = root / "provider.json"
    profile = json.loads(profile_file.read_text())
    profile["models"][0].update(nested)
    profile_file.write_text(json.dumps(profile))
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=4)
    assert result.returncode == 1
    assert not out.exists()
    assert "do-not-record-nested-secret" not in result.stdout + result.stderr
    for receipt_file in Path(str(out) + ".attempts").glob("run.*/receipt.json"):
        assert "do-not-record-nested-secret" not in receipt_file.read_text()


def test_atomic_publication_deadline_covers_fsync(tmp_path, monkeypatch):
    out = tmp_path / "result"
    clock = [1.0]
    real_fsync = runner.os.fsync
    def slow_storage(fd):
        real_fsync(fd)
        clock[0] = 3.0
    monkeypatch.setattr(runner.os, "fsync", slow_storage)
    monkeypatch.setattr(runner.time, "monotonic", lambda: clock[0])
    with pytest.raises(runner.RunError, match="deadline"):
        runner.publish_output(out, b"complete result", deadline=2.0)
    assert not out.exists()
    assert list(tmp_path.iterdir()) == []


def test_provider_receipt_hash_binds_dispatched_config_bytes(dispatch):
    cmd, env, out, root = dispatch
    profile_file = root / "provider.json"
    original = profile_file.read_bytes()
    env.update(FAKE_DSH_CASE="mutate-provider-config", FAKE_PROVIDER_FILE=str(profile_file))
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=4)
    assert result.returncode == 0, result.stderr
    assert out.read_text() == "complete result\n"
    assert profile_file.read_bytes() != original
    receipt = json.loads(next(Path(str(out) + ".attempts").glob("run.*/receipt.json")).read_text())
    assert receipt["provider_config_sha256"] == runner.digest(original)
    assert receipt["provider_config_sha256"] != runner.digest(profile_file.read_bytes())


def test_trace_alias_binds_the_physical_isolated_working_directory(dispatch):
    cmd, env, out, root = dispatch
    physical = root / "physical-traces"
    physical.mkdir()
    alias = root / "trace-alias"
    alias.symlink_to(physical, target_is_directory=True)
    result = subprocess.run(cmd + ["--trace-dir", str(alias)], env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 0, result.stderr
    receipt = json.loads(next(physical.glob("run.*/receipt.json")).read_text())
    assert str(Path(receipt["isolated_cwd"]).resolve(strict=True)) == receipt["isolated_cwd"]
    assert out.read_text() == "complete result\n"


@pytest.mark.parametrize("mutation", ["created_at", "stream_delta", "stream_end", "stream_both"])
def test_current_stream_and_timestamp_cannot_contradict_committed_message(mutation):
    rows = events()
    if mutation == "created_at":
        del rows[0]["createdAt"]
    else:
        stream = rows[3]["data"]["stream"]
        if mutation in {"stream_delta", "stream_both"}:
            stream[1]["texts"] = ["contradictory stream"]
        if mutation in {"stream_end", "stream_both"}:
            stream[2]["chunk"]["block"]["text"] = "contradictory stream"
    with pytest.raises(runner.RunError):
        check(rows)


@pytest.mark.parametrize("reaped", [False, True])
def test_terminate_signals_group_only_before_reaping(monkeypatch, reaped):
    events_seen = []
    def wait(timeout=None):
        events_seen.append("wait")
        proc.returncode = 0
        return 0
    proc = SimpleNamespace(pid=123, returncode=0 if reaped else None, wait=wait)
    monkeypatch.setattr(runner.os, "killpg", lambda _, sig: events_seen.append(sig))
    monkeypatch.setattr(processes, "time", SimpleNamespace(sleep=lambda _: None))
    processes.terminate(proc)
    assert events_seen == ([] if reaped else [signal.SIGTERM, signal.SIGKILL, "wait"])


def test_normal_exit_stops_lingering_group_before_return(dispatch):
    cmd, env, out, root = dispatch
    marker = root/"after-deadline"
    env.update(FAKE_DSH_CASE="lingering-child", FAKE_MARKER=str(marker))
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 0, result.stderr
    assert out.read_text() == "complete result\n"
    time.sleep(4.5)
    assert not marker.exists()


@pytest.mark.parametrize("bad", ["null-event", "null-message", "null-source"])
def test_invalid_session_after_launch_is_recorded_as_failed(dispatch, bad):
    cmd, env, out, _ = dispatch
    rows = events()
    if bad == "null-event":
        rows[2] = None
    elif bad == "null-message":
        rows[3]["data"]["message"] = None
    else:
        rows[3]["data"]["message"]["source"] = None
    env["FAKE_EVENTS"] = json.dumps(rows)
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 1
    run = next(Path(str(out) + ".attempts").glob("run.*"))
    receipt = json.loads((run / "receipt.json").read_text())
    assert receipt["status"] == "failed", result.stderr
    assert receipt["exit_code"] == 0
    assert "Traceback" not in result.stderr
    assert not out.exists()
    assert (run / "output.partial").read_bytes() == b"complete result\n"


@pytest.mark.parametrize("fail", [None, "link", "receipt"])
def test_completion_follows_publication_or_rolls_back(dispatch, monkeypatch, fail):
    cmd, env, out, _ = dispatch
    for key in ("FAKE_DSH_IDS", "FAKE_EVENTS", "TEST_MODEL_KEY", "DSH_HOME", "DSH_TOOLS_MODE"):
        monkeypatch.setenv(key, env[key])
    original_link, original_write = runner.os.link, runner.write_json
    observations = []

    def observe_link(source, dest):
        record = next(Path(str(out)+".attempts").glob("run.*/receipt.json"), None)
        status = json.loads(record.read_text())["status"] if record else None
        observations.append(("link", status == "completed", out.exists()))
        if fail == "link":
            raise OSError("publication failed")
        original_link(source, dest)

    def observe_write(path, data):
        if isinstance(data, dict) and data.get("status") == "completed":
            observations.append(("complete", out.is_file()))
            if fail == "receipt":
                raise OSError("receipt failed")
        original_write(path, data)

    monkeypatch.setattr(runner.os, "link", observe_link)
    monkeypatch.setattr(runner, "write_json", observe_write)
    rc = runner.main(cmd[2:])
    assert observations == [("link", False, False)] + ([] if fail == "link" else [("complete", True)])
    receipt = json.loads(next(Path(str(out)+".attempts").glob("run.*/receipt.json")).read_text())
    if fail:
        assert rc == 1 and receipt["status"] == "failed"
        assert not out.exists()
    else:
        assert rc == 0 and receipt["status"] == "completed"
        assert receipt["output_sha256"] == runner.digest(out.read_bytes())


def test_version_probe_timeout_stops_its_entire_group(dispatch):
    cmd, env, out, root = dispatch
    marker, started = root/"probe-orphan", root/"probe-started"
    env.update(FAKE_DSH_CASE="probe-child", FAKE_MARKER=str(marker), FAKE_PID_FILE=str(started))
    cmd[-1] = "1.3"
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert started.exists()
    assert result.returncode == 1 and "deadline" in result.stderr
    assert not out.exists()
    time.sleep(2.2)
    assert not marker.exists()


def test_receipt_failure_cannot_erase_someone_elses_replacement(tmp_path, monkeypatch):
    out = tmp_path/"result"
    def replace_during_receipt(_path, _data):
        out.unlink()
        out.write_bytes(b"separate writer")
        raise OSError("receipt failed")
    monkeypatch.setattr(runner, "write_json", replace_during_receipt)
    with pytest.raises(OSError, match="receipt failed"):
        runner.publish_output(out, b"candidate", completion=(tmp_path/"receipt.json", {"status":"completed"}))
    assert out.read_bytes() == b"separate writer"
    assert list(tmp_path.iterdir()) == [out]
