#!/usr/bin/env bash
set -euo pipefail

# Claude CLI runner: one-shot (--print) with retries and file-based prompts.
#
# Why a script?
# - Avoids copy/paste errors with long prompts
# - Adds exponential backoff for transient overload/5xx
# - Keeps tool access disabled by default
# - Keeps the operator's own context (user/project CLAUDE.md, auto memory, plugins, hooks) out of
#   the lane by default (--safe-mode), recording what was allowed in context_sources.json

MODEL=""
SYSTEM_PROMPT_FILE=""
PROMPT_FILE=""
OUT=""
MAX_RETRIES=6
SLEEP_SECS=10
TOOL_MODE="none"
TOOLS=""
TOOLS_EXPLICIT=0
STRICT_MCP_CONFIG=1
DRY_RUN=0
PERSIST_SESSION=0
SESSION_ID_FILE=""
RESUME_SESSION=""
LIVE_CAPTURE=0
TIMEOUT_SECS=0
EXPECTED_SECS=1200
INACTIVITY_SECS=0
INACTIVITY_GRACE_SECS=30
TRACE_DIR=""
ACTIVE_PID=""
HERMETIC=1
PROCESS_BUDGET="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/process_budget.py"
CONTEXT_SOURCES="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/context_sources.py"

usage() {
  cat <<'EOF'
run_claude.sh

Usage:
  run_claude.sh --system-prompt-file SYS.txt --prompt-file PROMPT.txt --out OUT.txt

Options:
  --model MODEL            Optional. If omitted, uses Claude CLI configured default model.
  --tool-mode MODE         Default: "none". Choices: none, review. "review" maps to Read,Glob,Grep.
  --tools TOOLS            Explicit tool list override. Use "" to disable all tools.
  --strict-mcp-config      Default: enabled (skip MCP tool loading)
  --no-strict-mcp-config   Disable --strict-mcp-config
  --load-operator-context  Let the CLI load the operator's own context (user and project CLAUDE.md,
                           AGENTS.md, auto memory, plugins, hooks, skills). Default: excluded with
                           --safe-mode, which keeps the login; the lane is then recorded as not hermetic.
  --system-prompt-file F   Required
  --prompt-file F          Required
  --out PATH               Required (stdout+stderr captured)
  --dry-run                Print invocation details and exit 0 (no Claude call)
  --check-client           Show the selected client version and check the baseline CLI flags offline.
  --max-retries N          Default: 6
  --sleep-secs SECONDS     Default: 10 (base; exponential backoff)
  --timeout-secs SECONDS   Explicit hard cap across calls/backoff; default: no hard budget (0).
  --expected-secs SECONDS  Soft expected duration only (default: 1200); never kills generation.
  --live-capture           Opt into durable stream-json events, partial answer and terminal result.
  --inactivity-secs S      Opt-in diagnostic threshold (default: disabled); unknown capture never kills.
  --inactivity-grace-secs S  Further observable inactivity check before termination (default: 30).
  --trace-dir DIR          Durable per-invocation raw events/diagnostics (default: OUT.attempts).

Session continuation (OPT-IN; the default stays a clean-room one-shot with --no-session-persistence):
  --persist-session        Record this conversation so a later invocation can resume it.
  --session-id-file FILE   Also capture the new session id to FILE (implies --persist-session).
                           Internally switches to --output-format json; OUT then receives ONLY the
                           final result text (parsed from the JSON envelope), not raw stdout+stderr.
  --resume-session ID      Send this prompt as the NEXT turn of a previously persisted session
                           (claude --resume ID; implies --persist-session). Chain multi-turn
                           workflows: run 1 with --session-id-file, run 2 with --resume-session.
EOF
}

CHECK_CLIENT=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-client) CHECK_CLIENT=1; shift;;
    --model) MODEL="$2"; shift 2;;
    --tool-mode) TOOL_MODE="$2"; shift 2;;
    --tools) TOOLS="$2"; TOOLS_EXPLICIT=1; shift 2;;
    --strict-mcp-config) STRICT_MCP_CONFIG=1; shift 1;;
    --no-strict-mcp-config) STRICT_MCP_CONFIG=0; shift 1;;
    --load-operator-context) HERMETIC=0; shift 1;;
    --system-prompt-file) SYSTEM_PROMPT_FILE="$2"; shift 2;;
    --prompt-file) PROMPT_FILE="$2"; shift 2;;
    --out) OUT="$2"; shift 2;;
    --dry-run) DRY_RUN=1; shift 1;;
    --max-retries) MAX_RETRIES="$2"; shift 2;;
    --sleep-secs) SLEEP_SECS="$2"; shift 2;;
    --timeout-secs) TIMEOUT_SECS="$2"; shift 2;;
    --expected-secs) EXPECTED_SECS="$2"; shift 2;;
    --live-capture) LIVE_CAPTURE=1; shift 1;;
    --inactivity-secs) INACTIVITY_SECS="$2"; shift 2;;
    --inactivity-grace-secs) INACTIVITY_GRACE_SECS="$2"; shift 2;;
    --trace-dir) TRACE_DIR="$2"; shift 2;;
    --persist-session) PERSIST_SESSION=1; shift 1;;
    --session-id-file) SESSION_ID_FILE="$2"; shift 2;;
    --resume-session) RESUME_SESSION="$2"; shift 2;;
    -h|--help) usage; exit 0;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2;;
  esac
done

if [[ "$CHECK_CLIENT" == 1 ]]; then
  exec python3 "$(dirname "${BASH_SOURCE[0]}")/client_compat.py" check claude "" --print --tools --output-format --strict-mcp-config
fi

if [[ -z "${SYSTEM_PROMPT_FILE}" || -z "${PROMPT_FILE}" || -z "${OUT}" ]]; then
  echo "Missing required args." >&2
  usage
  exit 2
fi
if [[ ! -f "${SYSTEM_PROMPT_FILE}" ]]; then
  echo "System prompt file not found: ${SYSTEM_PROMPT_FILE}" >&2
  exit 2
fi
if [[ ! -f "${PROMPT_FILE}" ]]; then
  echo "Prompt file not found: ${PROMPT_FILE}" >&2
  exit 2
fi

case "${TOOL_MODE}" in
  none)
    if [[ "${TOOLS_EXPLICIT}" -ne 1 ]]; then
      TOOLS=""
    fi
    ;;
  review)
    if [[ "${TOOLS_EXPLICIT}" -ne 1 ]]; then
      TOOLS='Read,Glob,Grep'
    fi
    ;;
  *)
    echo "Invalid --tool-mode: ${TOOL_MODE}. Expected one of: none, review" >&2
    exit 2
    ;;
esac

STRICT_ARG=()
if [[ "${STRICT_MCP_CONFIG}" -eq 1 ]]; then
  STRICT_ARG=(--strict-mcp-config)
fi

# Context sources: by default a lane carries only its own request. --safe-mode keeps the operator's
# login but loads no user/project CLAUDE.md or AGENTS.md, no auto memory, no plugins, hooks or skills
# (--bare would also drop them but refuses the login; --setting-sources "" still loads auto memory).
CONTEXT_ARGS=()
CONTEXT_MODE="operator"
if [[ "${HERMETIC}" -eq 1 ]]; then
  CONTEXT_ARGS=(--safe-mode)
  CONTEXT_MODE="hermetic"
  # The git status snapshot can carry commit subjects of the operator's checkout.
  export CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1
fi

# Session semantics: the runner's default contract is a CLEAN-ROOM one-shot (claude
# --no-session-persistence — nothing recorded, nothing resumable). Session features are opt-in and
# any of them implies persistence; --session-id-file additionally switches the claude output to the
# JSON envelope so the new session id can be extracted programmatically.
if [[ -n "${SESSION_ID_FILE}" || -n "${RESUME_SESSION}" ]]; then
  PERSIST_SESSION=1
fi
SESSION_ARGS=()
if [[ "${PERSIST_SESSION}" -ne 1 ]]; then
  SESSION_ARGS+=(--no-session-persistence)
fi
if [[ -n "${RESUME_SESSION}" ]]; then
  SESSION_ARGS+=(--resume "${RESUME_SESSION}")
fi
FORMAT_ARGS=()
if [[ "${LIVE_CAPTURE}" -eq 1 ]]; then
  FORMAT_ARGS=(--output-format stream-json --include-partial-messages --verbose)
elif [[ -n "${SESSION_ID_FILE}" ]]; then
  FORMAT_ARGS=(--output-format json)
fi

file_sha256() {
  local f="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${f}" | awk '{print $1}'
    return 0
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${f}" | awk '{print $1}'
    return 0
  fi
  if command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "${f}" | awk '{print $2}'
    return 0
  fi
  python3 - "${f}" <<'PY'
import hashlib
import sys
from pathlib import Path
p=Path(sys.argv[1])
h=hashlib.sha256()
with p.open("rb") as fp:
  for chunk in iter(lambda: fp.read(1024*1024), b""):
    h.update(chunk)
print(h.hexdigest())
PY
}

file_size_bytes() {
  local f="$1"
  if stat -f %z "${f}" >/dev/null 2>&1; then
    stat -f %z "${f}"
    return 0
  fi
  if stat -c %s "${f}" >/dev/null 2>&1; then
    stat -c %s "${f}"
    return 0
  fi
  wc -c <"${f}" | tr -d ' '
}

if [[ "${DRY_RUN}" -eq 1 ]]; then
  sys_size="$(file_size_bytes "${SYSTEM_PROMPT_FILE}")"
  sys_sha="$(file_sha256 "${SYSTEM_PROMPT_FILE}")"
  prompt_size="$(file_size_bytes "${PROMPT_FILE}")"
  prompt_sha="$(file_sha256 "${PROMPT_FILE}")"

  echo "DRY RUN (no Claude call)"
  if [[ -n "${MODEL}" ]]; then
    echo "Model: ${MODEL}"
  else
    echo "Model: (Claude CLI default)"
  fi
  echo "Tool mode: ${TOOL_MODE}"
  echo "Tools: ${TOOLS}"
  if [[ "${STRICT_MCP_CONFIG}" -eq 1 ]]; then
    echo "Strict MCP config: enabled (--strict-mcp-config)"
  else
    echo "Strict MCP config: disabled (--no-strict-mcp-config)"
  fi
  if [[ "${HERMETIC}" -eq 1 ]]; then
    echo "Operator context: excluded (--safe-mode, CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1: no user/project CLAUDE.md, AGENTS.md, auto memory, plugins, hooks, skills, git status snapshot)"
  else
    echo "Operator context: loaded (--load-operator-context; lane is not hermetic)"
  fi
  echo "System prompt file: ${SYSTEM_PROMPT_FILE} (bytes=${sys_size}, sha256=${sys_sha})"
  echo "Prompt file (stdin): ${PROMPT_FILE} (bytes=${prompt_size}, sha256=${prompt_sha})"
  echo "Output: ${OUT} (buffered bytes preserved unless live capture is enabled)"
  echo "Hard budget: ${TIMEOUT_SECS}s (0 = none); expected duration: ${EXPECTED_SECS}s (soft only)"
  echo "Live capture: ${LIVE_CAPTURE}; inactivity: ${INACTIVITY_SECS}s; grace: ${INACTIVITY_GRACE_SECS}s"
  if [[ "${PERSIST_SESSION}" -eq 1 ]]; then
    echo -n "Session: persisted"
    [[ -n "${RESUME_SESSION}" ]] && echo -n ", resuming ${RESUME_SESSION}"
    [[ -n "${SESSION_ID_FILE}" ]] && echo -n ", id -> ${SESSION_ID_FILE}"
    echo ""
  fi
  echo "Invocation:"
  # NOTE: this display is built SEPARATELY from the real invocation in the retry loop below — when
  # adding flags, update BOTH (a display-only edit silently diverges from what actually runs).
  echo -n "  claude --print"
  if [[ "${PERSIST_SESSION}" -ne 1 ]]; then
    echo -n " --no-session-persistence"
  fi
  if [[ -n "${RESUME_SESSION}" ]]; then
    echo -n " --resume ${RESUME_SESSION}"
  fi
  if [[ "${LIVE_CAPTURE}" -eq 1 ]]; then
    echo -n " --output-format stream-json --include-partial-messages --verbose"
  elif [[ -n "${SESSION_ID_FILE}" ]]; then
    echo -n " --output-format json"
  fi
  if [[ "${STRICT_MCP_CONFIG}" -eq 1 ]]; then
    echo -n " --strict-mcp-config"
  fi
  if [[ "${HERMETIC}" -eq 1 ]]; then
    echo -n " --safe-mode"
  fi
  if [[ -n "${MODEL}" ]]; then
    echo -n " --model ${MODEL}"
  fi
  printf ' --tools %q --input-format text --system-prompt <omitted> < %q > %q\n' "${TOOLS}" "${PROMPT_FILE}" "${OUT}"
  exit 0
fi

if ! command -v claude >/dev/null 2>&1; then
  echo "claude CLI not found in PATH" >&2
  exit 2
fi

# A sentinel preserves terminal newlines through command substitution. NUL
# cannot be represented in argv and must not silently change request identity.
SYSTEM_PROMPT="$(python3 - "${SYSTEM_PROMPT_FILE}" <<'PY'
from pathlib import Path
import sys
text = Path(sys.argv[1]).read_bytes().decode('utf-8')
if '\0' in text:
    print('System prompt contains NUL, which cannot be passed unchanged to Claude.', file=sys.stderr)
    raise SystemExit(2)
sys.stdout.write(text + '.')
PY
)"
SYSTEM_PROMPT="${SYSTEM_PROMPT%.}"
declare -a MODEL_ARG=()
if [[ -n "${MODEL}" ]]; then
  MODEL_ARG=(--model "${MODEL}")
fi

mkdir -p "$(dirname "${OUT}")" "${TRACE_DIR:-${OUT}.attempts}"
TRACE_RUN_DIR="$(mktemp -d "${TRACE_DIR:-${OUT}.attempts}/run.XXXXXX")"
BUDGET_STATE="${TRACE_RUN_DIR}/budget.json"
policy_args=(--timeout-secs "${TIMEOUT_SECS}" --expected-secs "${EXPECTED_SECS}"
             --inactivity-secs "${INACTIVITY_SECS}" --inactivity-grace-secs "${INACTIVITY_GRACE_SECS}")
if [[ "${LIVE_CAPTURE}" -eq 1 ]]; then policy_args+=(--capture); fi
if [[ -n "${SESSION_ID_FILE}" ]]; then policy_args+=(--session-id-file "${SESSION_ID_FILE}"); fi
python3 "${PROCESS_BUDGET}" init --state "${BUDGET_STATE}" --max-attempts "${MAX_RETRIES}" \
  "${policy_args[@]}" --prompt-file "${PROMPT_FILE}" --system-file "${SYSTEM_PROMPT_FILE}" --out "${OUT}"
# A rejected answer from an earlier run must not sit beside this run's result.
rm -f "${OUT}.not-hermetic" "${OUT}.not-hermetic.partial"
context_declare_args=(--mode "${CONTEXT_MODE}")
if [[ "${LIVE_CAPTURE}" -eq 1 ]]; then context_declare_args+=(--live-capture); fi
python3 "${CONTEXT_SOURCES}" declare "${context_declare_args[@]}" --out "${TRACE_RUN_DIR}/context_sources.json"
tmp_out="${TRACE_RUN_DIR}/buffered-output.txt"
tmp_stdout=""
tmp_stderr=""
cleanup() {
  local result="${1:-$?}"
  if [[ -n "${ACTIVE_PID}" ]]; then
    kill -TERM "${ACTIVE_PID}" 2>/dev/null || true
    wait "${ACTIVE_PID}" 2>/dev/null || true
    ACTIVE_PID=""
  fi
  python3 "${PROCESS_BUDGET}" finish --state "${BUDGET_STATE}" --exit-code "${result}" || true
}
cleanup_and_exit() {
  local code="$1"
  cleanup "${code}"
  trap - EXIT INT TERM
  exit "${code}"
}
trap cleanup EXIT
trap 'cleanup_and_exit 130' INT
trap 'cleanup_and_exit 143' TERM

ATTEMPT_LOG_DIR="${RESEARCH_TEAM_ATTEMPT_LOG_DIR:-}"
ATTEMPT_LOG_PREFIX="${RESEARCH_TEAM_ATTEMPT_LOG_PREFIX:-}"
ATTEMPT_EXCERPT_LINES="${RESEARCH_TEAM_ATTEMPT_EXCERPT_LINES:-20}"
ATTEMPT_LOG_ENABLED=0

if [[ -n "${ATTEMPT_LOG_DIR}" ]]; then
  if mkdir -p "${ATTEMPT_LOG_DIR}" >/dev/null 2>&1 && [[ -w "${ATTEMPT_LOG_DIR}" ]]; then
    ATTEMPT_LOG_ENABLED=1
  fi
fi

write_attempt_logs() {
  local attempt_no="$1"
  local exit_code="$2"
  local backoff_secs="$3"
  local stdout_file="$4"
  local stderr_file="$5"
  # Live raw capture belongs only to this seat's durable attempt directory.
  # Ambient legacy log destinations may be shared with peer workspaces.
  if [[ "${LIVE_CAPTURE}" -eq 1 || "${ATTEMPT_LOG_ENABLED}" -ne 1 ]]; then
    return 0
  fi

  local attempt_tag=""
  local base=""
  local stdout_log=""
  local stderr_log=""
  local meta_log=""
  local ts=""

  printf -v attempt_tag '%02d' "${attempt_no}"
  base="${ATTEMPT_LOG_DIR}/${ATTEMPT_LOG_PREFIX}attempt_${attempt_tag}"
  stdout_log="${base}.stdout.log"
  stderr_log="${base}.stderr.log"
  meta_log="${base}.meta.json"

  cp "${stdout_file}" "${stdout_log}" 2>/dev/null || true
  cp "${stderr_file}" "${stderr_log}" 2>/dev/null || true

  ts="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  python3 - "${attempt_no}" "${exit_code}" "${backoff_secs}" "${MODEL:-default}" "${stdout_log}" "${stderr_log}" "${ts}" >"${meta_log}" 2>/dev/null <<'PY' || true
import json
import sys

attempt_no = int(sys.argv[1])
exit_code = int(sys.argv[2])
backoff_secs = int(sys.argv[3])
model = sys.argv[4]
stdout_log = sys.argv[5]
stderr_log = sys.argv[6]
timestamp = sys.argv[7]

obj = {
    "attempt": attempt_no,
    "exit_code": exit_code,
    "backoff_secs": backoff_secs,
    "model": model,
    "timestamp_utc": timestamp,
    "stdout_log": stdout_log,
    "stderr_log": stderr_log,
}
print(json.dumps(obj, ensure_ascii=False))
PY
}

print_stderr_excerpt() {
  local stderr_file="$1"
  if [[ ! -s "${stderr_file}" ]]; then
    return 0
  fi
  echo "  stderr tail (last ${ATTEMPT_EXCERPT_LINES} lines):" >&2
  tail -n "${ATTEMPT_EXCERPT_LINES}" "${stderr_file}" >&2 || true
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

attempt=1
while true; do
  tmp_stdout="${TRACE_RUN_DIR}/attempt_${attempt}.events.jsonl"
  tmp_stderr="${TRACE_RUN_DIR}/attempt_${attempt}.stderr.log"
  python3 "${PROCESS_BUDGET}" run --state "${BUDGET_STATE}" "${policy_args[@]}" \
    --out "${OUT}" --stdin "${PROMPT_FILE}" \
    --stdout "${tmp_stdout}" --stderr "${tmp_stderr}" -- \
    claude --print "${SESSION_ARGS[@]+"${SESSION_ARGS[@]}"}" "${FORMAT_ARGS[@]+"${FORMAT_ARGS[@]}"}" \
    "${STRICT_ARG[@]+"${STRICT_ARG[@]}"}" "${CONTEXT_ARGS[@]+"${CONTEXT_ARGS[@]}"}" \
    "${MODEL_ARG[@]+"${MODEL_ARG[@]}"}" --tools "${TOOLS}" \
    --input-format text --system-prompt "${SYSTEM_PROMPT}" &
  ACTIVE_PID=$!
  code=0
  wait "${ACTIVE_PID}" || code=$?
  ACTIVE_PID=""

  if [[ "${code}" -ne 0 ]] && python3 "${PROCESS_BUDGET%/*}/client_compat.py" options claude "${tmp_stderr}"; then
    write_attempt_logs "${attempt}" "${code}" 0 "${tmp_stdout}" "${tmp_stderr}"
    det_reason="$(classify_deterministic_failure "${code}" "${tmp_stderr}" || printf 'unsupported CLI option')"
    echo "Claude failed with a deterministic error (${det_reason}); not retrying." >&2
    exit "${code}"
  fi

  if [[ "${LIVE_CAPTURE}" -eq 1 ]]; then
    sleep_for=0
    write_attempt_logs "${attempt}" "${code}" "${sleep_for}" "${tmp_stdout}" "${tmp_stderr}"
    # The stream's init event names the auto-memory location when memory was loaded. A lane
    # declared hermetic that shows one (or succeeds without any init event) is rejected, not retried:
    # the same configuration would load the same context again.
    observe_code=0
    python3 "${CONTEXT_SOURCES}" observe --mode "${CONTEXT_MODE}" --events "${tmp_stdout}" \
      --exit-code "${code}" --out "${TRACE_RUN_DIR}/attempt_${attempt}.context_observed.json" || observe_code=$?
    if [[ "${observe_code}" -ne 0 ]]; then
      # Keep the evidence, but never leave a rejected lane's answer where a result is read.
      if [[ -e "${OUT}" ]]; then mv -f "${OUT}" "${OUT}.not-hermetic"; fi
      if [[ -e "${OUT}.partial" ]]; then mv -f "${OUT}.partial" "${OUT}.not-hermetic.partial"; fi
      exit "${observe_code}"
    fi
    if [[ "${code}" -eq 0 ]]; then exit 0; fi
    if det_reason="$(classify_deterministic_failure "${code}" "${tmp_stderr}" "${tmp_stdout%.jsonl}.error.log")"; then
      echo "Claude failed with a deterministic error (${det_reason}); not retrying." >&2
      exit "${code}"
    fi
    # Never print raw event payloads: they may contain private reasoning.
    if [[ "${code}" -eq 65 || "${code}" -eq 69 || "${code}" -eq 70 || "${code}" -eq 124 || "${code}" -eq 125 || "${code}" -ge 128 ]]; then
      echo "Claude did not deliver a successful complete result (exit ${code}); durable evidence retained." >&2
      exit "${code}"
    fi
  elif [[ "${code}" -eq 70 || "${code}" -eq 124 || "${code}" -eq 125 || "${code}" -ge 128 ]]; then
    if [[ -s "${tmp_stdout}" ]]; then cp "${tmp_stdout}" "${OUT}.partial"; fi
    echo "Claude invocation failed, was interrupted or exhausted its budget (exit ${code}); durable evidence retained." >&2
    exit "${code}"
  fi

  if [[ "${LIVE_CAPTURE}" -eq 1 ]]; then
    cp "${tmp_stderr}" "${tmp_out}"
  elif [[ $code -eq 0 && -n "${SESSION_ID_FILE}" ]]; then
    # JSON-envelope mode: OUT receives only the final result text; the new session id goes to its
    # own file so a later invocation can chain with --resume-session.
    if python3 - "${tmp_stdout}" "${tmp_out}" "${SESSION_ID_FILE}" <<'PY'
import json
import sys
from pathlib import Path

try:
    obj = json.loads(Path(sys.argv[1]).read_bytes())
except (UnicodeError, ValueError):
    raise SystemExit(65)
if not isinstance(obj, dict):
    raise SystemExit(65)
if obj.get("is_error") or str(obj.get("subtype", "")).startswith("error"):
    sys.exit("Claude reported an unsuccessful terminal result.")
result, sid = obj.get("result"), obj.get("session_id")
if not isinstance(result, str) or not isinstance(sid, str) or not sid.strip():
    raise SystemExit(65)
if not result.strip():
    sys.exit("Claude returned an empty result.")
open(sys.argv[2], "w", encoding="utf-8").write(result)
open(sys.argv[3], "w", encoding="utf-8").write(sid + "\n")
PY
    then
      :
    else
      parse_code=$?
      if [[ "${parse_code}" -eq 65 ]]; then
        python3 "${PROCESS_BUDGET%/*}/client_compat.py" output claude 'result JSON with result and session_id'
      fi
      write_attempt_logs "${attempt}" "${parse_code}" 0 "${tmp_stdout}" "${tmp_stderr}"
      exit "${parse_code}"
    fi
  else
    if [[ "${code}" -eq 0 ]] && ! LC_ALL=C grep -q '[^[:space:]]' "${tmp_stdout}"; then
      write_attempt_logs "${attempt}" 1 0 "${tmp_stdout}" "${tmp_stderr}"
      echo "Claude returned no assistant output. See the recorded diagnostics." >&2
      exit 1
    fi
    cat "${tmp_stdout}" "${tmp_stderr}" >"${tmp_out}"
  fi

  sleep_for=0
  if [[ $attempt -lt $MAX_RETRIES ]]; then
    sleep_for=$(( SLEEP_SECS * (2 ** (attempt - 1)) ))
  fi
  write_attempt_logs "${attempt}" "${code}" "${sleep_for}" "${tmp_stdout}" "${tmp_stderr}"

  if [[ $code -eq 0 ]]; then
    mkdir -p "$(dirname "${OUT}")"
    mv "${tmp_out}" "${OUT}"
    exit 0
  fi

  # Deterministic failures reproduce identically on every retry: fail
  # immediately with the diagnostic instead of burning the backoff budget.
  if det_reason="$(classify_deterministic_failure "${code}" "${tmp_stderr}")"; then
    echo "Claude failed with a deterministic error (${det_reason}); not retrying." >&2
    cat "${tmp_out}" >&2
    exit $code
  fi

  if [[ $attempt -ge $MAX_RETRIES ]]; then
    echo "Claude failed after ${MAX_RETRIES} attempts (last exit ${code})." >&2
    cat "${tmp_out}" >&2
    exit $code
  fi

  echo "Attempt ${attempt} failed (exit ${code}); retrying in ${sleep_for}s..." >&2
  print_stderr_excerpt "${tmp_stderr}"
  python3 "${PROCESS_BUDGET}" sleep --state "${BUDGET_STATE}" --seconds "${sleep_for}" &
  ACTIVE_PID=$!
  sleep_code=0
  wait "${ACTIVE_PID}" || sleep_code=$?
  ACTIVE_PID=""
  if [[ "${sleep_code}" -ne 0 ]]; then exit "${sleep_code}"; fi
  attempt=$(( attempt + 1 ))
done
