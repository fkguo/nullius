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


class FixtureEnv(dict):
    """Keep synthetic client controls beside the fake executable, outside the child environment."""
    def __init__(self, path, values):
        self.path = path
        super().__init__()
        self.update(values)

    def __setitem__(self, key, value):
        super().__setitem__(key, value)
        if key.startswith("FAKE_"):
            self.path.write_text(json.dumps({k: v for k, v in self.items() if k.startswith("FAKE_")}))

    def update(self, values=None, **kwargs):
        for key, value in dict(values or {}, **kwargs).items():
            self[key] = value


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
fixture=json.loads(Path(sys.argv[0]).with_name("fixture.json").read_text())
mode=fixture.get("FAKE_DSH_CASE","complete")
assert sys.argv[1] == "--expose-internals"
assert sys.argv[2].endswith("app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js")
assert os.environ["ELECTRON_RUN_AS_NODE"] == "1"
args=sys.argv[3:]
assert "UNRELATED_SECRET" not in os.environ
assert Path(os.environ["HOME"]) == Path(os.environ["DSH_HOME"]) == Path.cwd().parent / "home"
if "--version" in args or any(a.startswith("--dump-") for a in args):
    assert "TEST_MODEL_KEY" not in os.environ
else:
    assert os.environ["TEST_MODEL_KEY"] == "do-not-record-this-secret"
if args == ["--version"]:
    if mode == "slow-preflight": time.sleep(.6)
    if mode == "probe-child":
        import subprocess
        subprocess.Popen([sys.executable, "-c",
            "import time; from pathlib import Path; time.sleep(1.8); Path("+repr(fixture["FAKE_MARKER"])+").touch()"])
        Path(fixture["FAKE_PID_FILE"]).touch()
        time.sleep(4)
    print(fixture.get("FAKE_DSH_VERSION", "0.2.1-rc.2"))
    raise SystemExit(0)
if "--dump-config-schema" in args:
    if "FAKE_SCHEMA" in fixture:
        print(fixture["FAKE_SCHEMA"])
        sys.stderr.write(fixture["FAKE_DIAGNOSTIC"])
        raise SystemExit(int(fixture["FAKE_CODE"]))
    ids=fixture["FAKE_DSH_IDS"].split()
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
    print("\n".join("- id: "+i+"\n  name: '@deepseek-ai/dsh-"+i+"'" for i in fixture["FAKE_DSH_IDS"].split()))
    raise SystemExit(0)
if mode in ("timeout", "cancel"):
    print("usable partial output", flush=True)
    if mode == "cancel":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        Path(fixture["FAKE_PID_FILE"]).write_text(str(os.getpid()))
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
if "FAKE_SCHEMA" in fixture:
    entries=json.loads(fixture["FAKE_SCHEMA"])["x-cordis"]["entries"]
    merged={e["id"]: {"name": e["name"]} for e in entries}
    for r in patch: merged[r["id"]].update(r)
    if mode=="ignored-disable": merged["upstream-skills"]["disabled"]=False
    if mode=="ignored-allow": merged["tool-registry-native"].pop("config",None)
    if mode=="injected-route": merged["llm-pi-ai"]["config"]["providers"]["other"]={}
    if "--dump-config" in args:
        merged["headless-runner"].update(inject=["headlessStartup"], config={
            k: "ctx.headlessStartup."+k for k in ("task","sessionId","json")})
        print(json.dumps(list(merged.values())).replace('"ctx.headlessStartup.', '!!js "ctx.headlessStartup.'))
        if mode=="config-noise": print("warning",file=sys.stderr)
        raise SystemExit(0)
    assert not merged["tool-registry-native"]["disabled"]
    assert merged["tool-registry-native"]["config"]=={"allow":[]}
    assert not merged["session-data-persisted"]["disabled"]
    assert all(merged[k]["disabled"] for k in ("llm-retry","tool-registry-ptc","upstream-skills","working-directory-context","deepseek-auth"))
    assert not (Path.cwd().parent/"home/sessions").exists()
    assert row("llm-pi-ai")["config"]["providers"]["chosen-route"]["retryPolicy"]=={"mode":"normal","maxRetries":0}
else:
    assert all(r["disabled"] for r in patch if r["id"].startswith("tool-") and r["id"] != "tool-executor-native")
if "FAKE_SCHEMA" in fixture:
    assert "config" not in row("tools")
elif mode == "separate-executor":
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
rows=json.loads(fixture["FAKE_EVENTS"])
rows[0]["cwd"] = str(Path.cwd())
if "FAKE_SCHEMA" in fixture:
    rows[0]["createdAt"]=int(time.time()*1000)
    for r in rows:
        if "seq" in r:r["time"]=rows[0]["createdAt"]
        if r["type"]=="user/message" and mode!="substitute":r["data"]["content"][0]["text"]=args[-1]
        if r["type"]=="agent/inbox/spliced" and r["data"]["inserted"]:
            r["data"]["inserted"][0]["content"][0]["text"]=args[-1]
if mode == "wrong-cwd": rows[0]["cwd"] = "/unrelated/workspace"
if mode == "length": rows[-1]["data"]["reason"]["kind"]="max-tokens"
if mode == "route": rows[2]["data"]["header"]["config"]["model"]="other-model"
if mode == "old-session": rows[0]["version"] = 0
root=Path(os.environ["DSH_HOME"])/"sessions/ws/session-fake"
root.mkdir(parents=True)
(root/("session.jsonl" if mode=="old-filename" else "session.v4.jsonl")).write_text("".join(json.dumps(r)+"\n" for r in rows))
if mode=="another-session":(root/"session.v4.jsonl.zst").touch()
if mode in ("mutate-launcher", "mutate-archive"):
    resources=Path(sys.argv[2].split("/app.asar/")[0])
    changed=resources / ("runtime/cli/bin/dsh" if mode=="mutate-launcher" else "app.asar")
    changed.write_text(changed.read_text()+"\nmutation")
if mode == "mutate-provider-config":
    Path(fixture["FAKE_PROVIDER_FILE"]).write_text(json.dumps({"apiKeyEnv":"CHANGED_CONFIG_KEY", "models":[{"id":"unselected-model"}]}))
if mode == "lingering-child":
    import subprocess
    subprocess.Popen([sys.executable, "-c",
        "import time; from pathlib import Path; time.sleep(4.1); Path("+repr(fixture["FAKE_MARKER"])+").touch()"])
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
    env = FixtureEnv(executable.with_name("fixture.json"), os.environ | {"UNRELATED_SECRET":"do-not-inherit", "TEST_MODEL_KEY": "do-not-record-this-secret", "FAKE_EVENTS": json.dumps(events()), "FAKE_DSH_IDS": ids, "DSH_TOOLS_MODE": "code", "DSH_HOME": str(tmp_path / "user-home")})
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

    monkeypatch.setattr(runner, "time", SimpleNamespace(monotonic=lambda: now, time_ns=time.time_ns))
    monkeypatch.setattr(runner, "runtime", lambda *args: (["fake-cli"], [], {"tool_profile":"fake"}))
    monkeypatch.setattr(runner, "overlay", lambda *args: [])
    monkeypatch.setattr(processes, "time", runner.time)
    monkeypatch.setattr(processes, "subprocess", SimpleNamespace(Popen=launch, DEVNULL=subprocess.DEVNULL))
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


WARNING = "config/skillsUrls/items: transform callback validation and normalization are not executed or projected"


def registry_schema(ids):
    names = {"timer": "@deepseek-ai/cordis-plugin-timer", "session": "@deepseek-ai/dsh-session-store",
             "subprocess": "@deepseek-ai/dsh-subprocess-local", "headless-startup": "@deepseek-ai/dsh-headless/startup",
             "headless-runner": "@deepseek-ai/dsh-headless"}
    string = {"type": "string"}
    boolean = {"type": "boolean"}
    provider = {"properties": {
        "baseURL": string, "api": {"const":"openai-completions"},
        "compat": {"properties":{"supportsFinishReason":boolean}},
        "apiKeyEnv": {"x-cordis": {"role": "credential-ref"}, **string},
        "models": {"type": "array", "items": {"properties": {"id": string, "maxTokens": {"type": "integer"},
                                                             "reasoningEfforts": {}}}},
        "reasoning": string,
        "retryPolicy": {"properties": {"mode": {"const": "normal"}, "maxRetries": {"type": "integer", "minimum": 0}}},
    }}
    props = {
        "tools": {"mode": {"anyOf": [{"type": "null"}, {"$ref": "#/$defs/loaderExpression"}]}},
        "system-prompt": {"includeHarnessIdentity": boolean, "includeRuntimeContext": boolean,
                          "personaPrefix": string, "personaSuffix": string},
        "agent-default-model": {"provider": string, "model": string},
        "session-persistence-jsonl": {"root": string, "compression": {"const": "none"}},
        "llm-pi-ai": {"providers": {"additionalProperties": provider}},
        "headless-runner": {"task":string, "sessionId":string, "json":boolean},
        "tool-registry-native": {"allow": {"type": "array", "items": string, "default": []}},
        "upstream-skills": {"skillsUrls": {"type": "array", "items": {
            "x-cordis": {"type": "transform", "limitations": [WARNING]}}}},
    }
    defs = {key: {"properties": values} for key, values in props.items()}
    defs["unknownConfig"] = {}
    entries = []
    for index, name in enumerate(ids.split() + ["session-data-persisted", "working-directory-context", "deepseek-auth",
                                               "tool-registry-native", "tool-registry-ptc", "upstream-skills"]):
        entries.append({"id": name, "path": f"/{index}", "name": names.get(name, "@deepseek-ai/dsh-" + name),
                        "configRef": "#/$defs/" + (name if name in props else "unknownConfig"),
                        "status": "schema" if name in props else "absent"})
    entries[-1]["status"] = "partial"
    diagnostic = {"level": "warning", "path": entries[-1]["path"], "message": WARNING}
    return {"$defs": defs, "x-cordis": {"profile": "headless", "complete": False, "entries": entries, "diagnostics": [diagnostic]}}


def registry_events():
    rows = events()
    route = {"provider": "chosen-route", "model": "chosen-model"}
    step = {"turn": 1, "step": 1}
    rows[2]["data"]["reason"] = "initial"
    rows[3]["data"]["message"]["source"]["replayState"]["blocks"]=[{"type":"text"}]
    rows[3]["data"]["message"]["source"]["replayState"]["response"]["responseModel"] = "chosen-model"
    usage = {"inputTokens": 5, "outputTokens": 7, "cacheReadTokens": 2, "totalTokens": 14}
    rows[3]["data"]["usage"] = usage
    rows[3]["data"]["stream"].insert(-1, {"type": "chunk", "time": 1792563270195, "chunk": {"type": "usage", "usage": usage}})
    def event(kind, data):
        return {"type": kind, "data": data}
    user = {"role": "user", "id": "user-id", "source": {"kind": "user"}, "content": [{"type": "text", "text": "other"}]}
    rows = [rows[0], event("agent/inbox/spliced", {"target":"next-turn","start":0,"inserted":[user]}),
            rows[1], event("agent/inbox/spliced", {"target":"next-turn","start":0,"inserted":[],"removedCount":1}),
            event("step/start", step),
            event("system/message", {**step, "message": {"role": "system", "content": [], "source": {"kind": "system-prompt"}}}),
            event("user/message", user),
            rows[2], event("request/context", route), rows[3], event("step/end", step), rows[4]]
    for index, row in enumerate(rows[1:]):
        row["seq"] = index
        row["time"] = rows[0]["createdAt"] + index
        if row["type"].endswith("/message"):
            row["surfaceOp"] = "append"
            row["data"].get("message",row["data"])["id"] = row["type"]+"-id"
    return json.loads(json.dumps(rows))


def use_registry(dispatch):
    cmd, env, _, _ = dispatch
    entry = Path(cmd[cmd.index("--cli-entry") + 1])
    original = entry.read_text()
    entry.write_text(original.replace('ELECTRON_RUN_AS_NODE=1 exec "$resources/../MacOS/DeepSeek Harness"', '''case "$(uname -s)" in
  Linux) executable="$resources/../deepseek-harness" ;;
  *) executable="$resources/../MacOS/DeepSeek Harness" ;;
esac
ELECTRON_RUN_AS_NODE=1 exec "$executable"'''))
    if sys.platform.startswith("linux"):
        contents = entry.parents[4]
        (contents / "deepseek-harness").symlink_to(contents / "MacOS/DeepSeek Harness")
        (contents / "fixture.json").symlink_to(env.path)
    schema = registry_schema(env["FAKE_DSH_IDS"])
    path = schema["x-cordis"]["diagnostics"][0]["path"]
    env.update(FAKE_DSH_VERSION="0.3.0-rc.4", FAKE_SCHEMA=json.dumps(schema), FAKE_CODE="1",
               FAKE_DIAGNOSTIC=f"dsh: warning: [{path}] {WARNING}\n", FAKE_EVENTS=json.dumps(registry_events()))
    return schema


def test_registry_dispatch(dispatch):
    cmd, env, out, _ = dispatch
    use_registry(dispatch)
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 0, result.stderr
    receipt = json.loads(next(Path(str(out)+".attempts").glob("run.*/receipt.json")).read_text())
    assert receipt["runtime"]["tool_profile"] == "native_registry"
    assert receipt["runtime"]["schema_diagnostics"][0]["message"] == WARNING
    assert receipt["runtime"]["composed_profile_sha256"]
    assert receipt["evidence"]["usage"]["cacheReadTokens"] == 2
    assert receipt["evidence"]["tools_exposed"] == []
    assert receipt["evidence"]["request_count"] == 1
    assert receipt["evidence"]["response_metadata"][0]["responseModel"] == "chosen-model"


@pytest.mark.parametrize("change", ["other-exit", "silent", "extra-warning", "extra-diagnostic", "different-path", "false-complete",
                                   "other-package", "ref", "missing-limit", "partial-active", "wrong-session", "unknown-registry",
                                   "allow", "missing-ptc", "retry", "key-ref", "max-tokens", "expression", "ignored-disable",
                                   "ignored-allow", "injected-route", "config-noise", "substitute", "another-session"])
def test_registry_refusals(dispatch, change):
    cmd, env, out, root = dispatch
    schema = use_registry(dispatch)
    catalog = schema["x-cordis"]
    entries = {e["id"]: e for e in catalog["entries"]}
    props = {k: d.get("properties") for k,d in schema["$defs"].items()}
    provider = props["llm-pi-ai"]["providers"]["additionalProperties"]["properties"]
    if change == "other-exit":
        env["FAKE_CODE"] = "2"
    elif change == "silent":
        env["FAKE_DIAGNOSTIC"] = ""
    elif change == "extra-warning":
        env["FAKE_DIAGNOSTIC"] += "dsh: warning: another issue\n"
    elif change == "extra-diagnostic":
        catalog["diagnostics"] *= 2
    elif change == "different-path":
        catalog["diagnostics"][0]["path"] = entries["llm-pi-ai"]["path"]
    elif change == "false-complete":
        catalog["complete"] = True
    elif change == "other-package":
        entries["upstream-skills"]["name"] += "-other"
    elif change == "ref":
        entries["tools"]["configRef"] = entries["upstream-skills"]["configRef"]
    elif change == "missing-limit":
        props["upstream-skills"]["skillsUrls"]["items"]["x-cordis"]["limitations"] = []
    elif change == "partial-active":
        entries["llm-pi-ai"]["status"] = "partial"
    elif change == "wrong-session":
        entries["session"]["name"] = "@deepseek-ai/dsh-session"
    elif change == "unknown-registry":
        entries["tool-registry-native"]["name"] += "-other"
    elif change == "allow":
        props["tool-registry-native"]["allow"] = {"type": "boolean"}
    elif change == "missing-ptc":
        entries["tool-registry-ptc"]["id"] = "other"
    elif change == "retry":
        del provider["retryPolicy"]["properties"]["maxRetries"]
    elif change == "key-ref":
        del provider["apiKeyEnv"]["x-cordis"]
    elif change == "max-tokens":
        del provider["models"]["items"]["properties"]["maxTokens"]
    elif change == "expression":
        f = root / "provider.json"
        f.write_text(json.dumps(json.loads(f.read_text()) | {"baseURL": {"__jsExpr": "process.env.TEST_MODEL_KEY"}}))
    else:
        env["FAKE_DSH_CASE"] = change
    env["FAKE_SCHEMA"] = json.dumps(schema)
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 1 and not out.exists(), result.stderr
    assert "Traceback" not in result.stderr
    if change not in ("substitute", "another-session"):
        assert not list(Path(str(out)+".attempts").glob("run.*/stdout.txt"))


@pytest.mark.parametrize("mutation", ["wrong-context", "wrong-response", "parent", "additional-step", "other-turn", "retry-started",
                                     "title", "tool-result", "finish-first", "usage", "cap", "delta-kind", "late-header", "unknown"])
def test_registry_integrity(mutation):
    rows = registry_events()
    message = rows[-3]["data"]
    if mutation == "wrong-context":
        rows[-4]["data"]["model"] = "other"
    elif mutation == "wrong-response":
        for replay in (message["message"]["source"], message["stream"][-1]["chunk"]):
            replay["replayState"]["response"]["responseModel"] = "other"
    elif mutation == "parent":
        rows[0]["parentSession"] = "old-session"
    elif mutation == "other-turn":
        message["turn"] += 1
    elif mutation == "finish-first":
        message["stream"].insert(0, message["stream"].pop())
    elif mutation == "usage":
        message["usage"]["outputTokens"] += 1
    elif mutation == "cap":
        for row in [message, message["stream"][-2]["chunk"]]:
            row["usage"].update(outputTokens=2049,totalTokens=2056)
    elif mutation == "delta-kind":
        message["stream"][1]["type"] = "reasoning-chunks"
    elif mutation == "late-header":
        rows.insert(-2,rows.pop(-5))
    else:
        kind = {"retry-started":"llm/retry-started","additional-step":"step/start","title":"session/title-llm-request",
                "tool-result":"tool/result","unknown":"unrecognized/event"}[mutation]
        rows.insert(-2,{"type":kind,"data":{"turn":1, "step":2}})
    for i,e in enumerate(rows[1:]):
        e["seq"] = i
    with pytest.raises(runner.RunError):
        runner.check_events(rows, "chosen-route", "chosen-model", 2048, "low", task="other")


def test_launcher_marker_cannot_hide_other_commands(dispatch):
    cmd, env, out, _ = dispatch
    launcher = Path(cmd[cmd.index("--cli-entry")+1])
    launcher.write_text(launcher.read_text().replace("set -e", "set -e\nexport INJECTED=yes"))
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 1 and "installation layout" in result.stderr
    assert not out.exists()


@pytest.mark.parametrize("override", [{"apiKeyEnv":"NODE_OPTIONS"}, {"apiKeyEnv":"PATH"}, {"apiKeyEnv":"DSH_HOME"},
                                      {"baseURL":"https://secret@host/v1"}, {"baseURL":"https://host/?token=secret"},
                                      {"transport":{"__jsExpr":"secret"}}, {"secret":"secret"}])
def test_unsafe_profile_never_written(dispatch, override):
    cmd, env, out, root = dispatch
    profile = root / "provider.json"
    profile.write_text(json.dumps(json.loads(profile.read_text()) | override))
    result = subprocess.run(cmd + ["--dry-run"], env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 1 and "secret" not in result.stderr
    assert not Path(str(out)+".attempts").exists()


@pytest.mark.parametrize("schema", [b'{"a": 1, "a": 2}', b'{"a": NaN}', b'{"a": 1e999}'])
def test_ambiguous_json_rejected(schema):
    with pytest.raises(runner.RunError):
        runner.strict_json(schema)


def test_registry_check_client_without_key(dispatch):
    cmd, env, out, _ = dispatch
    use_registry(dispatch)
    env.pop("TEST_MODEL_KEY")
    result = subprocess.run(cmd[:4]+["--check-client"], env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 0 and "native_registry" in result.stdout, result.stderr
    assert "upstream-skills" in result.stdout and not out.exists()


@pytest.mark.parametrize("target", ["route", "model", "overrides", "retry", "template", "nested-key"])
def test_unverifiable_transport_never_dispatched(dispatch, target):
    cmd, env, out, root = dispatch
    use_registry(dispatch)
    path = root / "provider.json"
    config = json.loads(path.read_text())
    if target == "overrides":
        config["modelOverrides"] = {"chosen-model": {"maxTokens": 4096}}
    elif target == "retry":
        config["maxRetries"] = 3
    elif target == "template":
        system = root / "system.txt"
        system.write_text("You are {{model}}")
        cmd.extend(["--system-prompt-file", str(system)])
    elif target == "nested-key":
        config["models"][0]["apiKeyEnv"] = "OTHER_API_KEY"
    else:
        item = config if target == "route" else config["models"][0]
        item["compat"] = {"supportsFinishReason": False}
    path.write_text(json.dumps(config))
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 1 and not out.exists()
    assert not list(Path(str(out)+".attempts").glob("run.*/stdout.txt"))


@pytest.mark.parametrize("field", ["task", "json", "sessionId", "supportsFinishReason"])
def test_registry_rejects_missing_task_and_transport_bindings(dispatch, field):
    cmd, env, out, _ = dispatch
    schema = use_registry(dispatch)
    defs = schema["$defs"]
    if field == "supportsFinishReason":
        fields = defs["llm-pi-ai"]["properties"]["providers"]["additionalProperties"]["properties"]
        del fields["compat"]["properties"][field]
    else:
        del defs["headless-runner"]["properties"][field]
    env["FAKE_SCHEMA"] = json.dumps(schema)
    result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert result.returncode == 1 and not list(Path(str(out)+".attempts").glob("run.*/stdout.txt"))


@pytest.mark.parametrize("mutation", ["missing-blocks", "tool-block", "redacted", "response-id", "override", "cancelled",
                                      "missing-input", "title", "other-stop", "altered-defaults", "wrong-splice"])
def test_registry_rejects_inconsistent_evidence(mutation):
    rows = registry_events()
    assistant = rows[-3]["data"]
    request = rows[-5]["data"]["header"]
    if mutation == "override":
        request["config"]["apiKey"] = "should not enter receipt"
    elif mutation == "other-stop":
        request["config"]["stop"] = ["x"]
    elif mutation == "altered-defaults":
        request["adapterDefaults"] = {"maxTokens": False}
    elif mutation == "cancelled":
        rows[3]["data"]["outcome"] = "canceled"
    elif mutation == "wrong-splice":
        rows[1]["data"]["target"] = "next-step"
    elif mutation == "missing-input":
        rows = [r for r in rows if r["type"] != "agent/inbox/spliced"]
    elif mutation == "title":
        rows.insert(-1, {"type": "session/title", "data": {}})
    else:
        for item in (assistant["message"]["source"], assistant["stream"][-1]["chunk"]):
            replay = item["replayState"]
            if mutation == "response-id":
                replay["response"]["responseId"] = {}
            elif mutation == "missing-blocks":
                replay.pop("blocks")
            elif mutation == "tool-block":
                replay["blocks"] = [{"type": "tool-call"}]
            else:
                replay["blocks"][0]["redacted"] = "yes"
    for i, event in enumerate(rows[1:]):
        event["seq"] = i
    with pytest.raises(runner.RunError):
        runner.check_events(rows, "chosen-route", "chosen-model", 2048, "low", task="other")


@pytest.mark.parametrize("change", ["seed", "missing-time", "missing-id", "replace", "false-error", "false-step"])
def test_registry_v4_envelopes(change):
    rows = registry_events()
    if change == "seed":
        rows[0]["seedLength"] = 1
    elif change == "missing-time":
        del rows[-5]["time"]
    elif change == "missing-id":
        del rows[-3]["data"]["message"]["id"]
    elif change == "replace":
        rows[-6]["surfaceOp"] = {"op":"replace","startSeq":3,"endSeq":3}
    elif change == "false-step":
        rows[-2]["data"]["reason"] = {"kind":"error"}
    else:
        assistant = rows[-3]["data"]
        for item in (assistant["message"]["source"], assistant["stream"][-1]["chunk"]):
            item["replayState"]["response"]["errorMessage"] = "inconsistent"
    with pytest.raises(runner.RunError):
        runner.check_events(rows, "chosen-route", "chosen-model", 2048, "low", task="other")


def test_registry_physical_log_binds_task_and_usage():
    text, evidence = runner.check_events(registry_events(), "chosen-route", "chosen-model", 2048, "low", task="other")
    assert text == "complete result" and evidence["usage"]["totalTokens"] == 14


@pytest.mark.parametrize("mutation", ["interrupted", "missing-time", "time-float", "extra-key", "timing-overflow"])
def test_interrupted_or_malformed_record_refused(mutation):
    rows = registry_events()
    data = rows[-3]["data"]
    stream = data["stream"]
    if mutation == "interrupted":
        data["interrupted"] = True
    elif mutation == "missing-time":
        stream[1].pop("time0")
    elif mutation == "time-float":
        stream[0]["time"] = 1.25
    elif mutation == "extra-key":
        stream[0]["ignored"] = True
    else:
        stream[1].update(time0=2**53-1, dt=[1], texts=["complete ", "result"])
    with pytest.raises(runner.RunError):
        runner.check_events(rows, "chosen-route", "chosen-model", 2048, "low", task="other")


@pytest.mark.parametrize("metered", [False, True])
def test_missing_or_zero_usage_is_not_a_zero_cost_report(metered):
    rows = registry_events()
    data = rows[-3]["data"]
    if metered:
        for u in (data["usage"],data["stream"][-2]["chunk"]["usage"]):
            u.update({key:0 for key in u})
    else:
        data.pop("usage")
        data["stream"].pop(-2)
    _, evidence = runner.check_events(rows, "chosen-route", "chosen-model", 2048, "low", task="other")
    assert evidence["usage"] is None


@pytest.mark.parametrize("api", ["openai-completions", "openai-responses", "anthropic-messages", None])
def test_finish_switch_matches_protocol(tmp_path, api):
    profile = {"apiKeyEnv":"PROVIDER_KEY", "models":[{"id":"model"}]}
    if api:
        profile["api"] = api
    rows = runner.overlay([], tmp_path, profile, "provider", "model", "", "native_registry")
    provider = next(row["config"] for row in rows if row["id"]=="llm-pi-ai")["providers"]["provider"]
    if api == "openai-completions":
        assert provider["compat"]["supportsFinishReason"] is True
    else:
        assert "compat" not in provider
