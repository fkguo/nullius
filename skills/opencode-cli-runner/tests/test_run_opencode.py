from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest


SKILL_DIR = Path(__file__).resolve().parents[1]
RUNNER = SKILL_DIR / "scripts" / "run_opencode.sh"


def _write_fake_opencode(bin_dir: Path) -> Path:
    fake = bin_dir / "opencode"
    fake.write_text(
        """#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--version" ]]; then echo "1.19.5"; exit 0; fi
mode="${FAKE_MODE:-success}"
log_file="${FAKE_LOG:-}"
state_file="${FAKE_STATE:-}"
model=""
stdin_file="$(mktemp)"
trap 'rm -f "${stdin_file}"' EXIT

record_call() {
  if [[ -n "${log_file}" ]]; then
    printf '%s\\n' "$*" >>"${log_file}"
  fi
}

if [[ "${1:-}" == "serve" ]]; then
  record_call "$*"
  record_call "server_directory ${PWD}"
  shift
  port=""
  hostname="127.0.0.1"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --port)
        port="${2:-}"
        shift 2
        ;;
      --hostname)
        hostname="${2:-}"
        shift 2
        ;;
      --print-logs|--mdns)
        shift
        ;;
      --log-level|--mdns-domain|--cors)
        shift 2
        ;;
      *)
        shift
        ;;
    esac
  done
  exec python3 -m http.server "${port}" --bind "${hostname}" >/dev/null 2>&1
fi

if [[ "${1:-}" == "run" ]]; then
  record_call "run $*"
  shift
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    -m|--model)
      model="${2:-}"
      shift 2
      ;;
    --format|--agent|--variant|--attach|--dir|--session|--title)
      shift 2
      ;;
    --thinking|--continue|--fork|--share|--print-logs)
      shift
      ;;
    *)
      shift
      ;;
  esac
done

# Consume stdin to mimic real CLI behavior.
cat >"${stdin_file}" || true

case "${mode}" in
  unknown_option)
    echo "error: unexpected argument '--dir' found" >&2
    exit 1
    ;;
  unknown_output)
    echo '{"kind":"answer","payload":"new format"}'
    exit 0
    ;;
  echo_input)
    python3 - "${stdin_file}" <<'PY'
import json
import sys
from pathlib import Path

text = Path(sys.argv[1]).read_text(encoding="utf-8")
print(json.dumps({"type": "text", "part": {"text": text}}, ensure_ascii=False))
PY
    exit 0
    ;;
  multi_text)
    echo '{"type":"text","part":{"text":"A"}}'
    echo '{"type":"text","part":{"text":"B"}}'
    exit 0
    ;;
  nonzero_with_text)
    echo '{"type":"text","part":{"text":"OK_NONZERO"}}'
    exit 7
    ;;
  model_not_found_with_fallback)
    if [[ -n "${model}" ]]; then
      echo '{"type":"error","error":{"data":{"message":"Model not found: invalid/provider-model."}}}'
      exit 0
    fi
    echo '{"type":"text","part":{"text":"OK_FALLBACK"}}'
    exit 0
    ;;
  generic_error_with_model)
    if [[ -n "${model}" ]]; then
      echo '{"type":"error","error":{"data":{"message":"Rate limited by provider."}}}'
      exit 0
    fi
    echo '{"type":"text","part":{"text":"SHOULD_NOT_FALLBACK"}}'
    exit 0
    ;;
  stderr_noise)
    echo '{"type":"text","part":{"text":"OK_STDERR"}}'
    echo 'diagnostic noise on stderr' >&2
    exit 0
    ;;
  deterministic_stderr_diagnostic)
    echo 'opencode: line 1: OPENCODE_FAKE_VAR: unbound variable' >&2
    exit 1
    ;;
  transient_reset_then_success)
    if [[ -n "${state_file}" && ! -f "${state_file}" ]]; then
      printf 'failed\\n' >"${state_file}"
      echo '{"type":"error","error":{"data":{"message":"connection reset by peer"}}}'
      exit 0
    fi
    echo '{"type":"text","part":{"text":"OK_TRANSIENT_RETRY"}}'
    exit 0
    ;;
  *)
    echo '{"type":"text","part":{"text":"OK_DEFAULT"}}'
    exit 0
    ;;
esac
""",
        encoding="utf-8",
    )
    fake.chmod(0o755)
    return fake


def _run_runner(
    tmp_path: Path,
    *,
    args: list[str],
    fake_mode: str,
    prompt_text: str = "hello\n",
    system_text: str | None = None,
) -> tuple[subprocess.CompletedProcess[str], Path]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    _write_fake_opencode(bin_dir)

    prompt = tmp_path / "prompt.txt"
    prompt.write_text(prompt_text, encoding="utf-8")
    out = tmp_path / "out.txt"
    system = tmp_path / "system.txt"
    log = tmp_path / "fake_opencode.log"

    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
    env["FAKE_MODE"] = fake_mode
    env["FAKE_LOG"] = str(log)
    env["FAKE_STATE"] = str(tmp_path / "fake_state")

    cmd = [
        "bash",
        str(RUNNER),
        "--prompt-file",
        str(prompt),
        "--out",
        str(out),
    ]
    if system_text is not None:
        system.write_text(system_text, encoding="utf-8")
        cmd.extend(
            [
                "--system-prompt-file",
                str(system),
            ]
        )
    cmd.extend(
        [
        *args,
        ]
    )
    proc = subprocess.run(cmd, text=True, capture_output=True, env=env, check=False)
    return proc, out


def _out_text(out_path: Path) -> str:
    if not out_path.exists():
        return ""
    return out_path.read_text(encoding="utf-8")


@pytest.mark.parametrize("missing", [None, "--pure", "-s"])
def test_offline_check_requires_isolated_run_and_continuation_options(tmp_path, missing):
    client = tmp_path / "opencode"
    options = ["--dir", "--format", "--pure", "-s, --session"]
    help_text = "\n".join(option for option in options if not missing or not option.startswith(missing))
    client.write_text("#!/bin/sh\n"
                      'if [ "$1" = --version ]; then echo 1.0.0; exit; fi\n'
                      '[ "$*" = "run --help" ] || exit 9\n'
                      f"echo '{help_text}'\n")
    client.chmod(0o700)
    env = dict(os.environ, PATH=str(tmp_path) + os.pathsep + os.environ["PATH"])
    result = subprocess.run(["bash", RUNNER, "--check-client"], env=env, text=True, capture_output=True)
    if missing:
        assert result.returncode == 1 and missing in result.stderr
    else:
        assert result.returncode == 0 and "--pure" in result.stdout and "-s" in result.stdout


def test_nonzero_exit_retains_text_without_completed_output(tmp_path: Path) -> None:
    proc, out_path = _run_runner(tmp_path, args=[], fake_mode="nonzero_with_text")
    assert proc.returncode != 0
    assert not out_path.exists()
    assert Path(str(out_path)+".partial").read_text() == "OK_NONZERO\n"


def test_falls_back_to_default_model_on_model_not_found(tmp_path: Path) -> None:
    proc, out_path = _run_runner(
        tmp_path,
        args=["--model", "invalid/provider-model"],
        fake_mode="model_not_found_with_fallback",
    )
    assert proc.returncode == 0, proc.stderr
    assert _out_text(out_path) == "OK_FALLBACK\n"


def test_no_fallback_fails_on_model_not_found(tmp_path: Path) -> None:
    proc, out_path = _run_runner(
        tmp_path,
        args=["--model", "invalid/provider-model", "--no-fallback"],
        fake_mode="model_not_found_with_fallback",
    )
    assert proc.returncode != 0
    assert _out_text(out_path) == ""


def test_rejects_missing_option_value(tmp_path: Path) -> None:
    prompt = tmp_path / "prompt.txt"
    prompt.write_text("hello\n", encoding="utf-8")
    out = tmp_path / "out.txt"

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    _write_fake_opencode(bin_dir)

    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
    env["FAKE_MODE"] = "success"

    proc = subprocess.run(
        [
            "bash",
            str(RUNNER),
            "--prompt-file",
            str(prompt),
            "--out",
            str(out),
            "--agent",
        ],
        text=True,
        capture_output=True,
        env=env,
        check=False,
    )
    assert proc.returncode == 2
    assert "Missing value for --agent" in proc.stderr


def test_does_not_fallback_for_non_model_errors(tmp_path: Path) -> None:
    proc, out_path = _run_runner(
        tmp_path,
        args=["--model", "zhipuglm/glm-5"],
        fake_mode="generic_error_with_model",
    )
    assert proc.returncode != 0
    assert _out_text(out_path) == ""
    assert "retrying with CLI default model" not in proc.stderr


def test_rejects_invalid_model_format(tmp_path: Path) -> None:
    proc, _ = _run_runner(
        tmp_path,
        args=["--model", "invalid-format-without-slash"],
        fake_mode="success",
    )
    assert proc.returncode == 2
    assert "Invalid --model format" in proc.stderr


def test_rejects_excessive_max_attempts(tmp_path: Path) -> None:
    proc, _ = _run_runner(
        tmp_path,
        args=["--max-attempts", "99999"],
        fake_mode="success",
    )
    assert proc.returncode == 2
    assert "--max-attempts must be <= 20" in proc.stderr


def test_dry_run_outputs_key_fields(tmp_path: Path) -> None:
    proc, out_path = _run_runner(
        tmp_path,
        args=["--dry-run", "--model", "zhipuglm/glm-5"],
        fake_mode="success",
    )
    assert proc.returncode == 0
    assert "dry_run: 1" in proc.stdout
    assert "command: opencode run --format json --pure -m zhipuglm/glm-5" in proc.stdout
    assert _out_text(out_path) == ""


def test_system_prompt_prepended_with_single_blank_line(tmp_path: Path) -> None:
    proc, out_path = _run_runner(
        tmp_path,
        args=[],
        fake_mode="echo_input",
        prompt_text="PROMPT\n",
        system_text="SYSTEM\n",
    )
    assert proc.returncode == 0
    assert _out_text(out_path) == "SYSTEM\n\nPROMPT\n"


def test_max_retries_alias_still_works(tmp_path: Path) -> None:
    proc, out_path = _run_runner(
        tmp_path,
        args=["--max-retries", "1"],
        fake_mode="success",
    )
    assert proc.returncode == 0
    assert _out_text(out_path) == "OK_DEFAULT\n"


def test_merges_multiple_text_chunks(tmp_path: Path) -> None:
    proc, out_path = _run_runner(
        tmp_path,
        args=[],
        fake_mode="multi_text",
    )
    assert proc.returncode == 0
    assert _out_text(out_path) == "AB\n"


def test_rejects_excessive_sleep_secs(tmp_path: Path) -> None:
    proc, _ = _run_runner(
        tmp_path,
        args=["--sleep-secs", "301"],
        fake_mode="success",
    )
    assert proc.returncode == 2
    assert "--sleep-secs must be <= 300" in proc.stderr


def test_start_server_uses_official_attach_flow(tmp_path: Path) -> None:
    proc, out_path = _run_runner(
        tmp_path,
        args=[
            "--tool-mode",
            "workspace",
            "--workspace-dir",
            str(tmp_path),
            "--start-server",
        ],
        fake_mode="success",
    )
    assert proc.returncode == 0, proc.stderr
    assert _out_text(out_path) == "OK_DEFAULT\n"

    log_path = tmp_path / "fake_opencode.log"
    log_text = log_path.read_text(encoding="utf-8")
    assert "serve --hostname 127.0.0.1 --port " in log_text
    assert "run run --format json --attach http://127.0.0.1:" in log_text
    assert f"--dir {tmp_path}" in log_text
    assert "--pure" not in log_text


def test_prompt_only_local_server_shares_isolated_directory_and_plugin_policy(tmp_path):
    proc, out = _run_runner(tmp_path, args=["--start-server"], fake_mode="success")
    assert proc.returncode == 0 and out.exists(), proc.stderr
    serve, directory, run = (tmp_path / "fake_opencode.log").read_text().splitlines()
    assert serve.startswith("serve ") and "--pure" in serve and "--pure" in run
    path = Path(directory.removeprefix("server_directory "))
    assert path.name == "isolated_workspace" and path.resolve() == Path(run.split("--dir ")[1]).resolve()


def test_rejects_attach_plus_start_server(tmp_path: Path) -> None:
    proc, out_path = _run_runner(
        tmp_path,
        args=["--attach", "http://127.0.0.1:4096", "--start-server"],
        fake_mode="success",
    )
    assert proc.returncode == 2
    assert _out_text(out_path) == ""
    assert "--attach and --start-server cannot be used together" in proc.stderr


def _fake_run_call_count(tmp_path: Path) -> int:
    log_path = tmp_path / "fake_opencode.log"
    if not log_path.exists():
        return 0
    return sum(
        1
        for line in log_path.read_text(encoding="utf-8").splitlines()
        if line.startswith("run ")
    )


def test_deterministic_failure_is_not_retried(tmp_path: Path) -> None:
    # run_with_retries classifies (err_file, stderr_file) after the rc==10
    # model-not-found short-circuit: a deterministic diagnostic on stderr must
    # stop after ONE attempt even though the attempt budget allows more.
    proc, out_path = _run_runner(
        tmp_path,
        args=["--max-attempts", "2", "--sleep-secs", "1"],
        fake_mode="deterministic_stderr_diagnostic",
    )
    assert proc.returncode != 0
    assert _fake_run_call_count(tmp_path) == 1, "deterministic failure must fail on the first attempt"
    assert "failed with a deterministic error" in proc.stderr
    assert "unbound variable" in proc.stderr
    assert _out_text(out_path) == ""


def test_transient_failure_still_retries_then_succeeds(tmp_path: Path) -> None:
    # Negative control: a transient-looking error event (connection reset)
    # must NOT be classified as deterministic — the existing in-mode retry
    # still runs and recovers on the second attempt.
    proc, out_path = _run_runner(
        tmp_path,
        args=["--max-attempts", "2", "--sleep-secs", "1"],
        fake_mode="transient_reset_then_success",
    )
    assert proc.returncode == 0, proc.stderr
    assert _fake_run_call_count(tmp_path) == 2, "transient failure must keep the retry budget"
    assert "retrying in" in proc.stderr
    assert _out_text(out_path) == "OK_TRANSIENT_RETRY\n"


def test_rejected_option_stops_retries(tmp_path: Path) -> None:
    proc, out = _run_runner(tmp_path, args=["--max-attempts", "3"], fake_mode="unknown_option")
    assert proc.returncode != 0 and not out.exists()
    assert _fake_run_call_count(tmp_path) == 1
    assert "version 1.19.5" in proc.stderr and "--dir" in proc.stderr


def test_unknown_json_event_format_reports_client(tmp_path: Path) -> None:
    proc, out = _run_runner(tmp_path, args=["--max-attempts", "3"], fake_mode="unknown_output")
    assert proc.returncode != 0 and not out.exists()
    assert _fake_run_call_count(tmp_path) == 1
    assert "version 1.19.5" in proc.stderr and "Nullius" in proc.stderr
