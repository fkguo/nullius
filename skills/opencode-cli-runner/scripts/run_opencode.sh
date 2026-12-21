#!/usr/bin/env bash
set -euo pipefail

# OpenCode CLI runner: one-shot mode with JSON event parsing, optional
# model fallback, and exponential-backoff retries.

SYSTEM_PROMPT_FILE=""
PROMPT_FILE=""
OUT=""
MODEL=""
AGENT=""
VARIANT=""
ATTACH_URL=""
TOOL_MODE="none"
WORKSPACE_DIR=""
SKIP_PERMS=0
CONTINUE_ON_LENGTH=2
THINKING=0
DRY_RUN=0
NO_FALLBACK=0
NO_RETRY=0
FINAL_RESPONSE_ONLY=0
RESPONSE_LIMIT_EXIT=15
START_SERVER=0
SERVER_HOSTNAME="127.0.0.1"
SERVER_PORT=""
MAX_ATTEMPTS=3
MAX_ATTEMPTS_HARD_MAX=20
SLEEP_SECS=5
MAX_BACKOFF_SECS=300
TIMEOUT_SECS=900
TRACE_DIR=""
ACTIVE_PID=""
PROCESS_BUDGET="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/process_budget.py"

usage() {
  cat <<'EOF'
run_opencode.sh

Usage:
  run_opencode.sh --prompt-file PROMPT.txt --out OUT.txt

Options:
  --model MODEL           Optional model in provider/model format (e.g. openai/gpt-5)
  --agent AGENT           Optional OpenCode agent name
  --variant VARIANT       Optional model variant (provider-specific)
  --attach URL            Optional OpenCode server URL passed to `opencode run --attach`
  --start-server          Start a local `opencode serve` process and attach the run to it
  --server-hostname HOST  Hostname for --start-server (default: 127.0.0.1)
  --server-port PORT      Port for --start-server (default: auto-selected free port)
  --tool-mode MODE        Default: none. Choices: none, workspace.
  --workspace-dir DIR     Optional workspace path used when --tool-mode workspace (default: current cwd).
  --skip-permissions      Pass current OpenCode --auto. Only use with explicitly authorized actions.
  --continue-on-length N  Auto-continue a response cut by the PER-RESPONSE output/reasoning token cap
                          (last step_finish reason "length"): resume the SAME opencode session with
                          -s <sessionID> up to N times (default: 2; 0 disables). Reasoning-heavy
                          models can burn the whole budget before emitting text or writing files;
                          the session carries the full state across the cut, so this is the headless
                          analog of an interactive "continue".
  --thinking              Show thinking blocks in OpenCode output events
  --system-prompt-file F  Optional. Prepended to stdin before prompt file.
  --prompt-file FILE      Required
  --out PATH              Required
  --max-attempts N        Total CLI calls, including continuation/retry/fallback (default: 3)
  --max-retries N         Deprecated alias of --max-attempts
  --sleep-secs SECONDS    Exponential backoff base seconds (default: 5)
  --timeout-secs SECONDS  Total invocation deadline (default: 900; 0 disables)
  --trace-dir DIR         Retain every call's raw events and budget receipt here
  --no-fallback           Do not retry without -m when a model run fails
  --no-retry              Disable fresh retries and keep same-session length continuations
  --final-response-only   Publish only the final response after same-session continuations
  --dry-run               Print invocation details and exit 0
  --check-client           Show the selected client version and check the baseline CLI flags offline.
EOF
}

require_value() {
  local opt="$1"
  local val="${2-}"
  if [[ -z "${val}" || "${val}" == --* ]]; then
    echo "Missing value for ${opt}" >&2
    exit 2
  fi
}

file_size_bytes() {
  wc -c <"$1" | tr -d '[:space:]'
}

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - <<'PY' "$1"
import hashlib
import sys

path = sys.argv[1]
h = hashlib.sha256()
with open(path, "rb") as f:
  for chunk in iter(lambda: f.read(1024 * 1024), b""):
    h.update(chunk)
print(h.hexdigest())
PY
    return 0
  fi
  echo "sha256_unavailable"
  return 0
}

print_shell_cmd() {
  while (($#)); do
    printf '%q ' "$1"
    shift
  done
}

parse_opencode_json() {
  local raw_file="$1"
  local text_file="$2"
  local err_file="$3"

  python3 - "$raw_file" "$text_file" "$err_file" "${4:-0}" "${5:-}" "${6:-0}" <<'PY'
import json
import sys
from pathlib import Path

raw_path = Path(sys.argv[1])
text_path = Path(sys.argv[2])
err_path = Path(sys.argv[3])
expected_session = sys.argv[5]
require_terminal = sys.argv[6] == "1"
offset = int(sys.argv[4])
previous_messages = set()

with raw_path.open("rb") as stream:
    if require_terminal and offset:
        for line in stream.read(offset).split(b"\n"):
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if isinstance(event, dict) and event.get("type") == "step_finish":
                part = event.get("part")
                if isinstance(part, dict) and isinstance(part.get("messageID"), str):
                    previous_messages.add(part["messageID"])
    stream.seek(offset)
    raw = stream.read().decode("utf-8", errors="replace")
lines = raw.split("\n")

text_chunks = []
error_msgs = []
non_json_lines = []
recognized_event = False
last_finish = None
unfinished = False
observed_sessions = set()

for line in lines:
    stripped = line.strip()
    if not stripped:
        continue
    try:
        obj = json.loads(stripped)
    except Exception:
        non_json_lines.append(line)
        continue

    if not isinstance(obj, dict):
        continue

    typ = obj.get("type")
    session = obj.get("sessionID")
    event_part = obj.get("part")
    part_session = event_part.get("sessionID") if isinstance(event_part, dict) else None
    observed_sessions.update(s for s in (session, part_session) if isinstance(s, str) and s)
    if typ == "step_finish" and isinstance(event_part, dict):
        last_finish = (session, event_part.get("reason"), event_part.get("messageID"))
        unfinished = False
    elif typ in ("step_start", "text", "reasoning", "tool_use"):
        unfinished = True
    if typ in ("step_start", "step_finish", "reasoning", "tool_use", "error"):
        recognized_event = True
    if typ == "error" or obj.get("error"):
        err = obj.get("error")
        msg = ""
        if isinstance(err, dict):
            data = err.get("data")
            if isinstance(data, dict) and isinstance(data.get("message"), str):
                msg = data["message"]
            elif isinstance(err.get("message"), str):
                msg = err["message"]
            elif isinstance(err.get("name"), str):
                msg = err["name"]
        elif err is not None:
            msg = str(err)
        if not msg:
            msg = "OpenCode returned an error event."
        error_msgs.append(msg)
    elif typ == "text":
        part = obj.get("part")
        if isinstance(part, dict):
            text = part.get("text")
            if isinstance(text, str):
                recognized_event = True
                text_chunks.append((part.get("messageID"), text))

if require_terminal:
    if non_json_lines or last_finish is None or last_finish[1] != "stop" or unfinished:
        error_msgs.append("OpenCode response lacks a complete successful terminal event.")
    elif (not isinstance(last_finish[0], str) or not last_finish[0]
          or observed_sessions != {last_finish[0]} or expected_session and expected_session != last_finish[0]):
        error_msgs.append("OpenCode response returned a missing or different session ID.")
    elif not isinstance(last_finish[2], str) or not last_finish[2]:
        error_msgs.append("OpenCode terminal event lacks a message ID.")
    elif last_finish[2] in previous_messages:
        error_msgs.append("OpenCode continuation replayed an earlier terminal message ID.")

if error_msgs:
    joined = " | ".join(error_msgs)
    err_path.write_text(joined + "\n", encoding="utf-8")
    lowered = joined.lower()
    if "model not found" in lowered or "providermodelnotfounderror" in lowered:
        raise SystemExit(10)
    raise SystemExit(11)

message_id = last_finish[2] if require_terminal else None
text_chunks = [text for identifier, text in text_chunks if message_id is None or identifier == message_id]
if not text_chunks or not any(chunk.strip() for chunk in text_chunks):
    msg = "No text events found in OpenCode JSON output."
    if non_json_lines:
        msg += " First raw line: " + non_json_lines[0][:240]
    err_path.write_text(msg + "\n", encoding="utf-8")
    raise SystemExit(13 if raw.strip() and not recognized_event else 12)

merged = "".join(text_chunks)
if not require_terminal and not merged.endswith("\n"):
    merged += "\n"
text_path.write_text(merged, encoding="utf-8")
err_path.write_text("", encoding="utf-8")
PY
}

pick_free_port() {
  local host="$1"
  python3 - "$host" <<'PY'
import socket
import sys

host = sys.argv[1]
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
    sock.bind((host, 0))
    print(sock.getsockname()[1])
PY
}

wait_for_tcp_port() {
  local host="$1"
  local port="$2"
  local timeout_secs="$3"
  local pid="$4"

  python3 - "$host" "$port" "$timeout_secs" "$pid" <<'PY'
import os
import socket
import sys
import time

host = sys.argv[1]
port = int(sys.argv[2])
timeout_secs = float(sys.argv[3])
pid = int(sys.argv[4])
deadline = time.time() + timeout_secs

while time.time() < deadline:
    try:
        os.kill(pid, 0)
    except OSError:
        raise SystemExit(2)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(0.2)
    try:
        sock.connect((host, port))
    except OSError:
        time.sleep(0.1)
    else:
        sock.close()
        raise SystemExit(0)
    finally:
        sock.close()

raise SystemExit(1)
PY
}

CHECK_CLIENT=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-client) CHECK_CLIENT=1; shift;;
    --model)
      require_value "$1" "${2-}"
      MODEL="$2"
      shift 2
      ;;
    --agent)
      require_value "$1" "${2-}"
      AGENT="$2"
      shift 2
      ;;
    --variant)
      require_value "$1" "${2-}"
      VARIANT="$2"
      shift 2
      ;;
    --attach)
      require_value "$1" "${2-}"
      ATTACH_URL="$2"
      shift 2
      ;;
    --start-server) START_SERVER=1; shift 1;;
    --server-hostname)
      require_value "$1" "${2-}"
      SERVER_HOSTNAME="$2"
      shift 2
      ;;
    --server-port)
      require_value "$1" "${2-}"
      SERVER_PORT="$2"
      shift 2
      ;;
    --tool-mode)
      require_value "$1" "${2-}"
      TOOL_MODE="$2"
      shift 2
      ;;
    --workspace-dir)
      require_value "$1" "${2-}"
      WORKSPACE_DIR="$2"
      shift 2
      ;;
    --skip-permissions)
      SKIP_PERMS=1
      shift
      ;;
    --continue-on-length)
      require_value "$1" "${2-}"
      if ! [[ "$2" =~ ^[0-9]+$ ]]; then
        echo "--continue-on-length must be a non-negative integer (got '$2')" >&2
        exit 2
      fi
      CONTINUE_ON_LENGTH="$2"
      shift 2
      ;;
    --thinking) THINKING=1; shift 1;;
    --system-prompt-file)
      require_value "$1" "${2-}"
      SYSTEM_PROMPT_FILE="$2"
      shift 2
      ;;
    --prompt-file)
      require_value "$1" "${2-}"
      PROMPT_FILE="$2"
      shift 2
      ;;
    --out)
      require_value "$1" "${2-}"
      OUT="$2"
      shift 2
      ;;
    --max-attempts)
      require_value "$1" "${2-}"
      MAX_ATTEMPTS="$2"
      shift 2
      ;;
    --max-retries)
      require_value "$1" "${2-}"
      MAX_ATTEMPTS="$2"
      shift 2
      ;;
    --sleep-secs)
      require_value "$1" "${2-}"
      SLEEP_SECS="$2"
      shift 2
      ;;
    --timeout-secs)
      require_value "$1" "${2-}"
      TIMEOUT_SECS="$2"
      shift 2
      ;;
    --trace-dir)
      require_value "$1" "${2-}"
      TRACE_DIR="$2"
      shift 2
      ;;
    --no-fallback) NO_FALLBACK=1; shift 1;;
    --no-retry) NO_RETRY=1; shift 1;;
    --final-response-only) FINAL_RESPONSE_ONLY=1; shift 1;;
    --dry-run) DRY_RUN=1; shift 1;;
    -h|--help) usage; exit 0;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2;;
  esac
done

if [[ "$CHECK_CLIENT" == 1 ]]; then
  check_client=(python3 "${PROCESS_BUDGET%/*}/client_compat.py" check opencode)
  "${check_client[@]}" run --format --dir --pure -s
  if [[ "${START_SERVER}" -eq 1 ]]; then
    server_flags=(--hostname --port)
    if [[ "${TOOL_MODE}" == "none" ]]; then server_flags+=(--pure); fi
    "${check_client[@]}" serve "${server_flags[@]}"
  fi
  exit 0
fi

if [[ -z "${PROMPT_FILE}" || -z "${OUT}" ]]; then
  echo "Missing required args." >&2
  usage
  exit 2
fi
if [[ -n "${SYSTEM_PROMPT_FILE}" && ! -f "${SYSTEM_PROMPT_FILE}" ]]; then
  echo "System prompt file not found: ${SYSTEM_PROMPT_FILE}" >&2
  exit 2
fi
if [[ ! -f "${PROMPT_FILE}" ]]; then
  echo "Prompt file not found: ${PROMPT_FILE}" >&2
  exit 2
fi
if [[ -d "${OUT}" ]]; then
  echo "Output path points to a directory: ${OUT}" >&2
  exit 2
fi
if ! [[ "${MAX_ATTEMPTS}" =~ ^[0-9]+$ ]] || [[ "${MAX_ATTEMPTS}" -lt 1 ]]; then
  echo "--max-attempts must be an integer >= 1" >&2
  exit 2
fi
if [[ "${MAX_ATTEMPTS}" -gt "${MAX_ATTEMPTS_HARD_MAX}" ]]; then
  echo "--max-attempts must be <= ${MAX_ATTEMPTS_HARD_MAX}" >&2
  exit 2
fi
if ! [[ "${TIMEOUT_SECS}" =~ ^[0-9]+$ ]]; then
  echo "--timeout-secs must be an integer >= 0" >&2
  exit 2
fi
if ! [[ "${SLEEP_SECS}" =~ ^[0-9]+$ ]] || [[ "${SLEEP_SECS}" -lt 1 ]]; then
  echo "--sleep-secs must be an integer >= 1" >&2
  exit 2
fi
if [[ "${SLEEP_SECS}" -gt "${MAX_BACKOFF_SECS}" ]]; then
  echo "--sleep-secs must be <= ${MAX_BACKOFF_SECS}" >&2
  exit 2
fi
case "${TOOL_MODE}" in
  none|workspace)
    ;;
  *)
    echo "Invalid --tool-mode: '${TOOL_MODE}'. Expected none or workspace." >&2
    exit 2
    ;;
esac
if [[ "${TOOL_MODE}" == "none" && -n "${WORKSPACE_DIR}" ]]; then
  echo "--workspace-dir requires --tool-mode workspace" >&2
  exit 2
fi
if [[ "${TOOL_MODE}" == "workspace" && -n "${WORKSPACE_DIR}" && ! -d "${WORKSPACE_DIR}" ]]; then
  echo "Workspace directory not found: ${WORKSPACE_DIR}" >&2
  exit 2
fi
if [[ -n "${ATTACH_URL}" && "${START_SERVER}" -eq 1 ]]; then
  echo "--attach and --start-server cannot be used together" >&2
  exit 2
fi
if [[ -z "${SERVER_HOSTNAME}" ]]; then
  echo "--server-hostname must be non-empty" >&2
  exit 2
fi
if [[ -n "${SERVER_PORT}" ]]; then
  if ! [[ "${SERVER_PORT}" =~ ^[0-9]+$ ]] || [[ "${SERVER_PORT}" -lt 1 ]] || [[ "${SERVER_PORT}" -gt 65535 ]]; then
    echo "--server-port must be an integer between 1 and 65535" >&2
    exit 2
  fi
fi
if [[ -n "${MODEL}" ]]; then
  if [[ ! "${MODEL}" =~ ^[^/]+/[^/]+$ ]]; then
    echo "Invalid --model format: '${MODEL}'. Expected provider/model." >&2
    exit 2
  fi
fi

prompt_bytes="$(file_size_bytes "${PROMPT_FILE}")"
prompt_sha256="$(file_sha256 "${PROMPT_FILE}")"

system_bytes=""
system_sha256=""
stdin_desc="$(printf '%q' "${PROMPT_FILE}")"
if [[ -n "${SYSTEM_PROMPT_FILE}" ]]; then
  system_bytes="$(file_size_bytes "${SYSTEM_PROMPT_FILE}")"
  system_sha256="$(file_sha256 "${SYSTEM_PROMPT_FILE}")"
  stdin_desc="concat($(printf '%q' "${SYSTEM_PROMPT_FILE}"), blank_line, $(printf '%q' "${PROMPT_FILE}"))"
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "dry_run: 1"
  if [[ -n "${SYSTEM_PROMPT_FILE}" ]]; then
    echo "system_prompt_file: ${SYSTEM_PROMPT_FILE}"
    echo "system_prompt_bytes: ${system_bytes}"
    echo "system_prompt_sha256: ${system_sha256}"
  else
    echo "system_prompt_file: (none)"
  fi
  echo "prompt_file: ${PROMPT_FILE}"
  echo "prompt_bytes: ${prompt_bytes}"
  echo "prompt_sha256: ${prompt_sha256}"
  echo "stdin: ${stdin_desc}"
  echo "out: ${OUT}"
  echo "max_attempts: ${MAX_ATTEMPTS}"
  echo "timeout_secs: ${TIMEOUT_SECS} (total invocation deadline)"
  echo "sleep_secs: ${SLEEP_SECS}"
  if [[ -n "${MODEL}" ]]; then
    echo "model: ${MODEL}"
  else
    echo "model: (default)"
  fi
  if [[ -n "${AGENT}" ]]; then
    echo "agent: ${AGENT}"
  fi
  if [[ -n "${VARIANT}" ]]; then
    echo "variant: ${VARIANT}"
  fi
  echo "tool_mode: ${TOOL_MODE}"
  echo "attach_url: ${ATTACH_URL:-(none)}"
  echo "start_server: ${START_SERVER}"
  if [[ "${START_SERVER}" -eq 1 ]]; then
    echo "server_hostname: ${SERVER_HOSTNAME}"
    if [[ -n "${SERVER_PORT}" ]]; then
      echo "server_port: ${SERVER_PORT}"
    else
      echo "server_port: (auto)"
    fi
  fi
  if [[ "${TOOL_MODE}" == "workspace" ]]; then
    if [[ -n "${WORKSPACE_DIR}" ]]; then
      echo "workspace_dir: ${WORKSPACE_DIR}"
    else
      echo "workspace_dir: ${PWD}"
    fi
  else
    echo "workspace_dir: (isolated temp dir at runtime)"
  fi
  echo "thinking: ${THINKING}"
  echo "no_fallback: ${NO_FALLBACK}"
  echo "skip_permissions: ${SKIP_PERMS}"
  echo "continue_on_length: ${CONTINUE_ON_LENGTH}"

  cmd=(opencode run --format json)
  if [[ "${TOOL_MODE}" == "none" ]]; then cmd+=(--pure); fi
  if [[ -n "${MODEL}" ]]; then
    cmd+=(-m "${MODEL}")
  fi
  if [[ -n "${AGENT}" ]]; then
    cmd+=(--agent "${AGENT}")
  fi
  if [[ -n "${VARIANT}" ]]; then
    cmd+=(--variant "${VARIANT}")
  fi
  if [[ -n "${ATTACH_URL}" ]]; then
    cmd+=(--attach "${ATTACH_URL}")
  elif [[ "${START_SERVER}" -eq 1 ]]; then
    cmd+=(--attach "http://${SERVER_HOSTNAME}:<server-port>")
  fi
  if [[ "${TOOL_MODE}" == "workspace" ]]; then
    if [[ -n "${WORKSPACE_DIR}" ]]; then
      cmd+=(--dir "${WORKSPACE_DIR}")
    else
      cmd+=(--dir "${PWD}")
    fi
  else
    cmd+=(--dir "<isolated-temp-dir>")
  fi
  if [[ "${SKIP_PERMS}" -eq 1 ]]; then
    cmd+=(--auto)
  fi
  if [[ "${THINKING}" -eq 1 ]]; then
    cmd+=(--thinking)
  fi
  echo -n "command: "; print_shell_cmd "${cmd[@]}"; echo
  if [[ -n "${MODEL}" && "${NO_FALLBACK}" -ne 1 ]]; then
    fallback_cmd=(opencode run --format json)
    if [[ "${TOOL_MODE}" == "none" ]]; then fallback_cmd+=(--pure); fi
    if [[ -n "${AGENT}" ]]; then
      fallback_cmd+=(--agent "${AGENT}")
    fi
    if [[ -n "${VARIANT}" ]]; then
      fallback_cmd+=(--variant "${VARIANT}")
    fi
    if [[ -n "${ATTACH_URL}" ]]; then
      fallback_cmd+=(--attach "${ATTACH_URL}")
    elif [[ "${START_SERVER}" -eq 1 ]]; then
      fallback_cmd+=(--attach "http://${SERVER_HOSTNAME}:<server-port>")
    fi
    if [[ "${TOOL_MODE}" == "workspace" ]]; then
      if [[ -n "${WORKSPACE_DIR}" ]]; then
        fallback_cmd+=(--dir "${WORKSPACE_DIR}")
      else
        fallback_cmd+=(--dir "${PWD}")
      fi
    else
      fallback_cmd+=(--dir "<isolated-temp-dir>")
    fi
    if [[ "${SKIP_PERMS}" -eq 1 ]]; then
      fallback_cmd+=(--auto)
    fi
    if [[ "${THINKING}" -eq 1 ]]; then
      fallback_cmd+=(--thinking)
    fi
    echo -n "fallback_command: "; print_shell_cmd "${fallback_cmd[@]}"; echo
  fi
  exit 0
fi

if ! command -v opencode >/dev/null 2>&1; then
  echo "opencode CLI not found in PATH" >&2
  exit 2
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 not found in PATH (required for JSON parsing)" >&2
  exit 2
fi

tmp_dir="$(mktemp -d)"
stdin_file="${PROMPT_FILE}"
combined_stdin=""
last_raw=""
last_err=""
last_stderr=""
run_dir=""
server_stdout=""
server_stderr=""
server_pid=""
mkdir -p "${TRACE_DIR:-${OUT}.attempts}"
TRACE_RUN_DIR="$(mktemp -d "${TRACE_DIR:-${OUT}.attempts}/run.XXXXXX")"
BUDGET_STATE="${TRACE_RUN_DIR}/budget.json"
budget_inputs=(--prompt-file "${PROMPT_FILE}" --out "${OUT}")
if [[ -n "${SYSTEM_PROMPT_FILE}" ]]; then budget_inputs+=(--system-file "${SYSTEM_PROMPT_FILE}"); fi
python3 "${PROCESS_BUDGET}" init --state "${BUDGET_STATE}" --max-attempts "${MAX_ATTEMPTS}" \
  --timeout-secs "${TIMEOUT_SECS}" "${budget_inputs[@]}"

cleanup() {
  local result="${1:-$?}"
  if [[ -n "${ACTIVE_PID}" ]]; then
    kill -TERM "${ACTIVE_PID}" 2>/dev/null || true
    wait "${ACTIVE_PID}" 2>/dev/null || true
    ACTIVE_PID=""
  fi
  if [[ -n "${server_pid}" ]] && kill -0 "${server_pid}" >/dev/null 2>&1; then
    kill "${server_pid}" >/dev/null 2>&1 || true
    wait "${server_pid}" >/dev/null 2>&1 || true
  fi
  python3 "${PROCESS_BUDGET}" finish --state "${BUDGET_STATE}" --exit-code "${result}" || true
  rm -rf "${tmp_dir}" || true
}
trap cleanup EXIT
trap 'cleanup 130; trap - EXIT; exit 130' INT
trap 'cleanup 143; trap - EXIT; exit 143' TERM

if [[ -n "${SYSTEM_PROMPT_FILE}" ]]; then
  combined_stdin="${tmp_dir}/combined_stdin.txt"
  python3 - "${SYSTEM_PROMPT_FILE}" "${PROMPT_FILE}" "${combined_stdin}" <<'PY'
import sys
from pathlib import Path

system = Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace").rstrip("\n")
prompt = Path(sys.argv[2]).read_text(encoding="utf-8", errors="replace")
Path(sys.argv[3]).write_text(system + "\n\n" + prompt, encoding="utf-8")
PY
  stdin_file="${combined_stdin}"
fi

if [[ "${TOOL_MODE}" == "workspace" ]]; then
  if [[ -n "${WORKSPACE_DIR}" ]]; then
    run_dir="$(cd "${WORKSPACE_DIR}" && pwd -P)"
  else
    run_dir="$(pwd -P)"
  fi
else
  run_dir="${tmp_dir}/isolated_workspace"
  mkdir -p "${run_dir}"
  # Deny tools on the actual client and its continuations. A remote server
  # would read its own policy, so it cannot attest to this local restriction.
  if [[ -n "${ATTACH_URL}" || -n "${AGENT}" || "${SKIP_PERMS}" -eq 1 ]]; then
    echo "External --attach, --agent and --skip-permissions require --tool-mode workspace" >&2
    exit 2
  fi
  unset OPENCODE_CONFIG OPENCODE_CONFIG_DIR
  export XDG_CONFIG_HOME="${tmp_dir}/isolated_config"
  mkdir -p "${XDG_CONFIG_HOME}"
  export OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_CLAUDE_CODE=1
  export OPENCODE_DISABLE_EXTERNAL_SKILLS=1 OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1
  export OPENCODE_CONFIG_CONTENT='{"permission":{"*":"deny"},"instructions":[],"share":"disabled"}'
  export OPENCODE_PERMISSION='{"*":"deny"}'
fi

if [[ "${START_SERVER}" -eq 1 ]]; then
  if [[ -z "${SERVER_PORT}" ]]; then
    SERVER_PORT="$(pick_free_port "${SERVER_HOSTNAME}")"
  fi
  server_stdout="${tmp_dir}/opencode_server.stdout.log"
  server_stderr="${tmp_dir}/opencode_server.stderr.log"
  server_cmd=(opencode serve --hostname "${SERVER_HOSTNAME}" --port "${SERVER_PORT}")
  if [[ "${TOOL_MODE}" == "none" ]]; then server_cmd+=(--pure); fi
  python3 "${PROCESS_BUDGET}" run --state "${BUDGET_STATE}" --unmetered --cwd "${run_dir}" \
    --stdout "${server_stdout}" --stderr "${server_stderr}" -- \
    "${server_cmd[@]}" &
  server_pid=$!
  set +e
  wait_for_tcp_port "${SERVER_HOSTNAME}" "${SERVER_PORT}" "30" "${server_pid}"
  server_wait_code=$?
  set -e
  if [[ "${server_wait_code}" -ne 0 ]]; then
    echo "Failed to start opencode serve on ${SERVER_HOSTNAME}:${SERVER_PORT}" >&2
    if [[ -s "${server_stderr}" ]]; then
      python3 "${PROCESS_BUDGET%/*}/client_compat.py" options opencode "${server_stderr}" || true
      echo "--- opencode serve stderr ---" >&2
      tail -n 40 "${server_stderr}" >&2 || true
      echo "--- end opencode serve stderr ---" >&2
    fi
    exit 1
  fi
  ATTACH_URL="http://${SERVER_HOSTNAME}:${SERVER_PORT}"
fi

# Detect a response cut by the PER-RESPONSE output/reasoning token cap: prints the sessionID when the
# LAST step_finish event in the raw JSON stream has part.reason == "length" (prints nothing otherwise).
# Reasoning-heavy models can burn the whole budget "thinking" before emitting text or writing files.
detect_length_cut() {
  python3 - "$1" "${2:-0}" "${FINAL_RESPONSE_ONLY}" <<'PY'
import json
import sys

sid = ""
last_reason = ""
strict = sys.argv[3] == "1"
sessions = set()
with open(sys.argv[1], "rb") as stream:
    stream.seek(int(sys.argv[2]))
    lines = stream.read().splitlines()
for line in lines:
    line = line.strip()
    if not line:
        continue
    try:
        obj = json.loads(line)
    except (ValueError, UnicodeError):
        obj = None
    if not isinstance(obj, dict):
        if strict:
            raise SystemExit("Invalid OpenCode response event.")
        continue
    if (strict and last_reason in ("stop", "length")
            and obj.get("type") in ("step_start", "step_finish", "text", "reasoning", "tool_use")):
        print("Unexpected OpenCode activity after a terminal event.", file=sys.stderr)
        raise SystemExit(11)
    part = obj.get("part")
    if strict:
        for source in (obj, part):
            if isinstance(source, dict) and source.get("sessionID") is not None:
                session = source["sessionID"]
                if not isinstance(session, str) or not session or sessions - {session}:
                    raise SystemExit("Inconsistent OpenCode session.")
                sessions.add(session)
    if obj.get("type") == "step_finish" and isinstance(part, dict):
        reason = part.get("reason")
        if isinstance(reason, str):
            last_reason = reason
            sid = obj.get("sessionID")
if last_reason == "length":
    print(sid if isinstance(sid, str) and sid else "__LENGTH_WITHOUT_SESSION__")
PY
}

run_process() {
  local raw_file="$1" stderr_file="$2" input_file="$3" append="$4"
  shift 4
  local -a options=()
  if [[ "${append}" -eq 1 ]]; then options+=(--append); fi
  python3 "${PROCESS_BUDGET}" run --state "${BUDGET_STATE}" --cwd "${run_dir}" \
    --stdin "${input_file}" --stdout "${raw_file}" --stderr "${stderr_file}" \
    "${options[@]+"${options[@]}"}" -- "$@" &
  ACTIVE_PID=$!
  local result=0
  wait "${ACTIVE_PID}" || result=$?
  ACTIVE_PID=""
  return "${result}"
}

run_once() {
  local use_model="$1"
  local raw_file="$2"
  local text_file="$3"
  local err_file="$4"
  local stderr_file="$5"
  local -a cmd
  local cmd_code=0
  local parse_code=0
  local response_offset=0
  local continued_session=""

  cmd=(opencode run --format json)
  if [[ "${TOOL_MODE}" == "none" ]]; then cmd+=(--pure); fi
  if [[ "${use_model}" -eq 1 && -n "${MODEL}" ]]; then
    cmd+=(-m "${MODEL}")
  fi
  if [[ -n "${AGENT}" ]]; then
    cmd+=(--agent "${AGENT}")
  fi
  if [[ -n "${VARIANT}" ]]; then
    cmd+=(--variant "${VARIANT}")
  fi
  if [[ -n "${ATTACH_URL}" ]]; then
    cmd+=(--attach "${ATTACH_URL}")
  fi
  cmd+=(--dir "${run_dir}")
  if [[ "${SKIP_PERMS}" -eq 1 ]]; then
    cmd+=(--auto)
  fi
  if [[ "${THINKING}" -eq 1 ]]; then
    cmd+=(--thinking)
  fi

  run_process "${raw_file}" "${stderr_file}" "${stdin_file}" 0 "${cmd[@]}" || cmd_code=$?
  if [[ ! -f "${raw_file}" ]]; then
    if [[ "${cmd_code}" -eq 0 ]]; then return 12; fi
    return "${cmd_code}"
  fi
  local initial_parse=0
  parse_opencode_json "${raw_file}" "${text_file}" "${err_file}" || initial_parse=$?

  # Auto-continue on a length-cut response: a reasoning-heavy model can exhaust the per-response
  # output/reasoning token budget (the last step_finish carries reason "length") BEFORE emitting its
  # text or writing its file deliverable. opencode sessions keep the full state, so resuming the same
  # session with `-s <sessionID>` continues exactly where the cut happened — the headless analog of an
  # interactive "continue". Bounded by --continue-on-length (0 disables).
  if [[ "${CONTINUE_ON_LENGTH}" -gt 0 && "${cmd_code}" -eq 0 && "${initial_parse}" -ne 10 && "${initial_parse}" -ne 11 ]]; then
    local cont=0 sid=""
    while (( cont < CONTINUE_ON_LENGTH )); do
      sid="$(detect_length_cut "${raw_file}" "${response_offset}")" || return 11
      [[ -n "${sid}" ]] || break
      [[ "${sid}" != "__LENGTH_WITHOUT_SESSION__" ]] || break
      if [[ -n "${continued_session}" && "${continued_session}" != "${sid}" ]]; then
        echo "OpenCode continuation returned a different session ID." >>"${err_file}"
        return 14
      fi
      continued_session="${sid}"
      local -a cont_cmd=(opencode run --format json -s "${sid}")
      if [[ "${TOOL_MODE}" == "none" ]]; then cont_cmd+=(--pure); fi
      if [[ "${use_model}" -eq 1 && -n "${MODEL}" ]]; then
        cont_cmd+=(-m "${MODEL}")
      fi
      if [[ -n "${VARIANT}" ]]; then
        cont_cmd+=(--variant "${VARIANT}")
      fi
      if [[ -n "${AGENT}" ]]; then cont_cmd+=(--agent "${AGENT}"); fi
      if [[ "${THINKING}" -eq 1 ]]; then cont_cmd+=(--thinking); fi
      if [[ -n "${ATTACH_URL}" ]]; then
        cont_cmd+=(--attach "${ATTACH_URL}")
      fi
      cont_cmd+=(--dir "${run_dir}")
      if [[ "${SKIP_PERMS}" -eq 1 ]]; then
        cont_cmd+=(--auto)
      fi
      local continuation_prompt="${TRACE_RUN_DIR}/continuation_prompt.log"
      if [[ "${FINAL_RESPONSE_ONLY}" -eq 1 ]]; then
        printf 'Continue the original task in this session. When finished, return the entire requested deliverable in your final response, following the original format.' >"${continuation_prompt}"
      else
        printf 'Continue exactly where you left off. If a file deliverable was requested, write/finish it now, then stop.' >"${continuation_prompt}"
      fi
      local next_offset
      next_offset="$(file_size_bytes "${raw_file}")"
      run_process "${raw_file}" "${stderr_file}" "${continuation_prompt}" 1 "${cont_cmd[@]}" || cmd_code=$?
      cont=$((cont + 1))
      response_offset="${next_offset}"
      [[ "${cmd_code}" -eq 0 ]] || break
      local continuation_parse=0
      parse_opencode_json "${raw_file}" "${text_file}" "${err_file}" || continuation_parse=$?
      [[ "${continuation_parse}" -ne 10 && "${continuation_parse}" -ne 11 ]] || break
    done
  fi

  parse_opencode_json "${raw_file}" "${text_file}" "${err_file}" || parse_code=$?

  if [[ "${cmd_code}" -ne 0 ]] && python3 "${PROCESS_BUDGET%/*}/client_compat.py" options opencode "${stderr_file}"; then
    return 13
  fi
  if [[ "${parse_code}" -eq 13 ]]; then
    if [[ "${cmd_code}" -eq 0 ]]; then
      python3 "${PROCESS_BUDGET%/*}/client_compat.py" output opencode 'run --format json events'
      return 13
    fi
    parse_code=12
  fi

  local length_cut
  length_cut="$(detect_length_cut "${raw_file}" "${response_offset}")" || return 11
  if [[ -n "${continued_session}" && -n "${length_cut}" && "${length_cut}" != "${continued_session}" ]]; then
    echo "OpenCode continuation length event does not identify the requested session." >>"${err_file}"
    return 14
  fi
  if [[ "${parse_code}" -eq 0 && ( "${cmd_code}" -ne 0 || -n "${length_cut}" ) ]]; then
    cp "${text_file}" "${OUT}.partial"
    printf 'Incomplete OpenCode execution (exit=%s, final length=%s); text retained as partial.\n' \
      "${cmd_code}" "${length_cut}" >>"${err_file}"
  fi
  if [[ "${cmd_code}" -eq 124 || "${cmd_code}" -eq 125 || "${cmd_code}" -ge 128 ]]; then return "${cmd_code}"; fi
  if [[ "${cmd_code}" -eq 0 && "${parse_code}" -ne 10 && "${parse_code}" -ne 11 && -n "${length_cut}" ]]; then
    echo "Response remains length-truncated; continuation budget exhausted or session unavailable." >>"${err_file}"
    return "${RESPONSE_LIMIT_EXIT}"
  fi

  if [[ "${parse_code}" -eq 0 ]]; then
    if [[ "${cmd_code}" -ne 0 ]]; then return 14; fi
    if [[ "${FINAL_RESPONSE_ONLY}" -eq 1 ]]; then
      parse_opencode_json "${raw_file}" "${text_file}" "${err_file}" "${response_offset}" "${continued_session}" 1 || return $?
    fi
    return 0
  fi

  {
    printf 'OpenCode exit code: %s\n' "${cmd_code}"
    if [[ -s "${stderr_file}" ]]; then
      echo "stderr tail:"
      tail -n 20 "${stderr_file}" || true
    fi
  } >>"${err_file}"
  return "${parse_code}"
}

# Deterministic-failure classifier — duplicated verbatim in every *-cli-runner
# script (cross-skill imports are forbidden: each skill must stay self-contained).
# Retry-with-backoff exists for TRANSIENT failures (rate limits, network blips,
# 5xx, timeouts). Deterministic failures — usage errors, unbound variables,
# missing commands/files, auth or region ineligibility — reproduce identically
# on every retry, so the runner fails immediately with the diagnostic instead
# of burning the backoff budget re-running them.
# Usage: classify_deterministic_failure EXIT_CODE [DIAG_FILE...]
# Prints a one-line classification and returns 0 when (exit code, diagnostics)
# look deterministic; prints nothing and returns 1 when the failure may be
# transient (callers then keep their existing retry/fallback behavior).
classify_deterministic_failure() {
  local code="$1"
  shift
  local reason=""
  case "${code}" in
    2) reason="exit code 2 (usage/argument error)";;
    126) reason="exit code 126 (command found but not executable)";;
    127) reason="exit code 127 (command not found)";;
  esac
  if [[ -z "${reason}" ]]; then
    local f pat
    for f in "$@"; do
      [[ -n "${f}" && -s "${f}" ]] || continue
      for pat in \
        'unbound variable' \
        'command not found' \
        'no such file or directory' \
        'usage:' \
        'unrecognized argument' \
        'unknown option' \
        'invalid value' \
        'not eligible' \
        'not currently available in your location' \
        'location is not supported' \
        'unauthorized' \
        'forbidden' \
        'quota exhausted' \
        'quota exceeded' \
        'insufficient quota' \
        'usage limit reached' \
        "reached your usage limit for this billing cycle" \
        'out of usage' \
        'auto-rejecting' \
        'permission denied' \
        'invalid api key'; do
        if grep -qiF -- "${pat}" "${f}" 2>/dev/null; then
          reason="diagnostic output matched '${pat}'"
          break 2
        fi
      done
    done
  fi
  if [[ -z "${reason}" ]]; then
    return 1
  fi
  printf '%s\n' "${reason}"
}

run_with_retries() {
  local use_model="$1"
  local label="$2"

  local attempt=1
  local raw_file
  local text_file
  local err_file
  local stderr_file
  local rc=0
  local sleep_for=0
  local det_reason

  while true; do
    raw_file="${tmp_dir}/raw_${label}_${attempt}.log"
    text_file="${tmp_dir}/text_${label}_${attempt}.txt"
    err_file="${tmp_dir}/err_${label}_${attempt}.txt"
    stderr_file="${tmp_dir}/stderr_${label}_${attempt}.log"

    rc=0
    run_once "${use_model}" "${raw_file}" "${text_file}" "${err_file}" "${stderr_file}" || rc=$?
    last_raw="${raw_file}"
    last_err="${err_file}"
    last_stderr="${stderr_file}"

    if [[ "${rc}" -eq 0 ]]; then
      mkdir -p "$(dirname "${OUT}")"
      mv "${text_file}" "${OUT}"
      return 0
    fi

    if [[ "${rc}" -eq 10 ]]; then
      return 10
    fi
    if [[ "${rc}" -eq 13 || "${rc}" -eq 14 || "${rc}" -eq "${RESPONSE_LIMIT_EXIT}" || "${rc}" -eq 124 || "${rc}" -eq 125 || "${rc}" -ge 128 ]]; then return "${rc}"; fi

    # Deterministic failures reproduce identically on every retry: fail
    # immediately with the diagnostic instead of burning the backoff budget.
    # rc 10 (model-not-found) stays above so the default-model fallback can
    # still rescue it; err_file/stderr_file are diagnostic-only surfaces
    # (assistant text goes to text_file), so a full grep is safe here.
    if det_reason="$(classify_deterministic_failure "${rc}" "${err_file}" "${stderr_file}")"; then
      echo "OpenCode attempt (${label}) failed with a deterministic error (${det_reason}); not retrying." >&2
      return "${rc}"
    fi
    if [[ "${rc}" -eq 12 ]]; then return "${rc}"; fi

    if [[ "${NO_RETRY}" -eq 1 || "${attempt}" -ge "${MAX_ATTEMPTS}" ]]; then
      return "${rc}"
    fi

    sleep_for=$(( SLEEP_SECS * (2 ** (attempt - 1)) ))
    if [[ "${sleep_for}" -gt "${MAX_BACKOFF_SECS}" ]]; then
      sleep_for="${MAX_BACKOFF_SECS}"
    fi
    echo "OpenCode attempt ${attempt} (${label}) failed; retrying in ${sleep_for}s..." >&2
    if [[ -s "${err_file}" ]]; then
      tail -n 5 "${err_file}" >&2 || true
    fi
    python3 "${PROCESS_BUDGET}" sleep --state "${BUDGET_STATE}" --seconds "${sleep_for}" || return $?
    attempt=$(( attempt + 1 ))
  done
}

print_failure() {
  local message="$1"
  echo "${message}" >&2
  if [[ -n "${last_err}" && -f "${last_err}" && -s "${last_err}" ]]; then
    echo "Failure detail:" >&2
    cat "${last_err}" >&2
  fi
  if [[ -n "${last_raw}" && -f "${last_raw}" ]]; then
    echo "Raw output tail:" >&2
    tail -n 40 "${last_raw}" >&2 || true
  fi
  if [[ -n "${last_stderr}" && -f "${last_stderr}" && -s "${last_stderr}" ]]; then
    echo "stderr tail:" >&2
    tail -n 40 "${last_stderr}" >&2 || true
  fi
}

if [[ -n "${MODEL}" ]]; then
  primary_rc=0
  run_with_retries 1 "model" || primary_rc=$?
  if [[ "${primary_rc}" -eq 0 ]]; then
    exit 0
  fi
  if [[ "${primary_rc}" -eq "${RESPONSE_LIMIT_EXIT}" ]]; then
    print_failure "OpenCode response token limit exhausted for model '${MODEL}'."
    exit "${RESPONSE_LIMIT_EXIT}"
  fi
  if [[ "${primary_rc}" -eq 124 || "${primary_rc}" -eq 125 ]]; then
    print_failure "OpenCode runner budget exhausted for model '${MODEL}'."
    exit "${primary_rc}"
  fi

  if [[ "${NO_FALLBACK}" -eq 1 ]]; then
    print_failure "OpenCode run failed with model '${MODEL}' and fallback is disabled."
    exit 1
  fi
  if [[ "${primary_rc}" -ne 10 ]]; then
    print_failure "OpenCode run failed with model '${MODEL}'. Not retrying with default model because failure is not model-not-found."
    exit 1
  fi

  echo "OpenCode run with model '${MODEL}' failed; retrying with CLI default model..." >&2
  fallback_rc=0
  run_with_retries 0 "default" || fallback_rc=$?
  if [[ "${fallback_rc}" -eq 0 ]]; then
    exit 0
  fi

  print_failure "OpenCode fallback run (default model) failed."
  case "${fallback_rc}" in
    "${RESPONSE_LIMIT_EXIT}"|124|125) exit "${fallback_rc}" ;;
  esac
  exit 1
fi

single_rc=0
run_with_retries 0 "default" || single_rc=$?
if [[ "${single_rc}" -eq 0 ]]; then
  exit 0
fi

print_failure "OpenCode run failed."
case "${single_rc}" in
  "${RESPONSE_LIMIT_EXIT}"|124|125) exit "${single_rc}" ;;
esac
exit 1
