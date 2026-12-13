#!/usr/bin/env bash
set -euo pipefail

# Codex CLI runner: one-shot (codex exec) with retries, file-based prompts,
# and exponential backoff.
#
# Analogous to run_claude.sh / run_gemini.sh but for the OpenAI Codex CLI.
# Uses `codex exec` in non-interactive mode. The sandbox is controlled SOLELY by
# --sandbox (default read-only). The runner intentionally never passes codex's
# deprecated --full-auto flag: in codex >=0.140 `--full-auto` silently implies
# `--sandbox workspace-write`, which would OVERRIDE the read-only default and
# hand a review / text-generation run write access. Non-interactivity is pinned
# via `-c approval_policy="never"` instead (codex exec has no approval prompts to
# skip). Request write access explicitly with `--sandbox workspace-write`.

MODEL=""
SYSTEM_PROMPT_FILE=""
PROMPT_FILE=""
OUT=""
SANDBOX="read-only"
PROFILE=""
SKIP_GIT_CHECK=1
MAX_RETRIES=6
SLEEP_SECS=10
DRY_RUN=0
EXTRA_CONFIGS=()
RESUME_SESSION=""
RESUME_LAST=0
RESUME_ON_RETRY=0

usage() {
  cat <<'EOF'
run_codex.sh — One-shot Codex CLI runner with retries

Usage:
  run_codex.sh --prompt-file PROMPT.txt --out OUT.txt [OPTIONS]

Required:
  --prompt-file FILE          User prompt file (fed via stdin)
  --out PATH                  Output file (agent's last message)

Optional:
  --model MODEL               Model override (e.g. o3, gpt-4.1)
  --system-prompt-file FILE   System instructions (prepended to prompt)
  --sandbox MODE              read-only | workspace-write | danger-full-access (default: read-only)
  --profile PROFILE           Config profile from config.toml
  --config KEY=VALUE          Repeatable config overrides (-c)
  --skip-git-repo-check       Run outside git repos (default: enabled)
  --no-skip-git-repo-check    Require git repo
  --max-retries N             Default: 6
  --sleep-secs SECONDS        Base sleep; exponential backoff (default: 10)
  --resume-session ID         Resume a recorded codex session (`codex exec resume ID`); the prompt
                              file is sent as the NEXT turn of that session. Enables explicit
                              multi-turn workflows across runner invocations (non-racy: you name
                              the session).
  --resume-last               Resume the most recent recorded session (resolved deterministically
                              from the newest rollout file under ~/.codex/sessions). RACY when
                              other codex runs happen concurrently — prefer --resume-session ID.
  --resume-on-retry           On a failed attempt, capture THIS run's session id from the codex
                              banner and make every subsequent retry RESUME that session with a
                              short auto-continue prompt, instead of restarting from scratch — a
                              long run keeps its partial progress across transient failures.
                              Falls back to the normal fresh restart when no id was captured.
  --dry-run                   Print planned command; exit 0 (no Codex call)
  --check-client           Show the selected client version and check the baseline CLI flags offline.
  -h, --help                  Show this help

Sandbox safety:
  Defaults to --sandbox read-only (no file writes), the safe policy for review
  and text-generation. Pass --sandbox workspace-write to allow writes in the
  working directory. The runner never sends codex's deprecated --full-auto flag,
  so the selected sandbox is never silently upgraded to workspace-write.
EOF
}

CHECK_CLIENT=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-client) CHECK_CLIENT=1; shift;;
    --model) MODEL="$2"; shift 2;;
    --system-prompt-file) SYSTEM_PROMPT_FILE="$2"; shift 2;;
    --prompt-file) PROMPT_FILE="$2"; shift 2;;
    --out) OUT="$2"; shift 2;;
    --sandbox) SANDBOX="$2"; shift 2;;
    --profile) PROFILE="$2"; shift 2;;
    --config) EXTRA_CONFIGS+=("$2"); shift 2;;
    --skip-git-repo-check) SKIP_GIT_CHECK=1; shift 1;;
    --no-skip-git-repo-check) SKIP_GIT_CHECK=0; shift 1;;
    --max-retries) MAX_RETRIES="$2"; shift 2;;
    --sleep-secs) SLEEP_SECS="$2"; shift 2;;
    --resume-session) RESUME_SESSION="$2"; shift 2;;
    --resume-last) RESUME_LAST=1; shift 1;;
    --resume-on-retry) RESUME_ON_RETRY=1; shift 1;;
    --dry-run) DRY_RUN=1; shift 1;;
    -h|--help) usage; exit 0;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2;;
  esac
done

if [[ "$CHECK_CLIENT" == 1 ]]; then
  exec python3 "$(dirname "${BASH_SOURCE[0]}")/client_compat.py" check codex "exec" --sandbox --skip-git-repo-check --output-last-message --config
fi

# --- Validation ---

if [[ -z "${PROMPT_FILE}" || -z "${OUT}" ]]; then
  echo "Missing required args: --prompt-file and --out are required." >&2
  usage
  exit 2
fi
if [[ ! -f "${PROMPT_FILE}" ]]; then
  echo "Prompt file not found: ${PROMPT_FILE}" >&2
  exit 2
fi
if [[ -n "${SYSTEM_PROMPT_FILE}" && ! -f "${SYSTEM_PROMPT_FILE}" ]]; then
  echo "System prompt file not found: ${SYSTEM_PROMPT_FILE}" >&2
  exit 2
fi
if [[ -d "${OUT}" || "${OUT}" -ef "${PROMPT_FILE}" || ( -n "${SYSTEM_PROMPT_FILE}" && "${OUT}" -ef "${SYSTEM_PROMPT_FILE}" ) ]]; then
  echo "Output must be a file path distinct from the prompt inputs." >&2
  exit 2
fi
case "${SANDBOX}" in
  read-only|workspace-write|danger-full-access) ;;
  *)
    echo "Invalid --sandbox: ${SANDBOX} (allowed: read-only, workspace-write, danger-full-access)" >&2
    exit 2
    ;;
esac

# --- Helpers ---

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
    openssl dgst -sha256 "${f}" | awk '{print $NF}'
    return 0
  fi
  python3 - "${f}" <<'PY'
import hashlib, sys
from pathlib import Path
h = hashlib.sha256()
with Path(sys.argv[1]).open("rb") as fp:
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

# --- Build merged prompt (system + user) ---

build_merged_prompt() {
  local tmp_merged
  tmp_merged="$(mktemp)"

  if [[ -n "${SYSTEM_PROMPT_FILE}" ]]; then
    {
      echo "=== System Instructions ==="
      cat "${SYSTEM_PROMPT_FILE}"
      echo ""
      echo "=== Task ==="
      cat "${PROMPT_FILE}"
    } >"${tmp_merged}"
  else
    cat "${PROMPT_FILE}" >"${tmp_merged}"
  fi

  echo "${tmp_merged}"
}

if [[ -n "${RESUME_SESSION}" && "${RESUME_LAST}" -eq 1 ]]; then
  echo "--resume-session and --resume-last are mutually exclusive." >&2
  exit 2
fi

# Resolve the most recent recorded codex session id DETERMINISTICALLY from the rollout files under
# ~/.codex/sessions. Ordering key = the session START TIMESTAMP embedded in the FILENAME
# (rollout-YYYY-MM-DDTHH-MM-SS-<uuid>.jsonl, zero-padded so lexicographic == chronological) — NOT the
# file mtime: mtimes get refreshed by unrelated touches (observed live: an old session's mtime beat a
# newer one and a resume appended to the WRONG session). This avoids the CLI's `resume --last`
# positional ambiguity with a stdin prompt and makes the choice inspectable. Still RACY if other codex
# runs START sessions concurrently — an explicit --resume-session ID is the safe form.
latest_codex_session_id() {
  python3 - <<'PY'
import glob
import os
import re
import sys

root = os.path.expanduser("~/.codex/sessions")
files = glob.glob(os.path.join(root, "**", "rollout-*.jsonl"), recursive=True)
best_key = ""
best_sid = ""
pat = re.compile(
    r"rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-"
    r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$"
)
for f in files:
    m = pat.search(os.path.basename(f))
    if not m:
        continue
    if m.group(1) > best_key:                    # zero-padded timestamp: lexicographic == chronological
        best_key, best_sid = m.group(1), m.group(2)
if not best_sid:
    sys.exit(1)
print(best_sid)
PY
}

RESUME_TARGET="${RESUME_SESSION}"
if [[ "${RESUME_LAST}" -eq 1 ]]; then
  if ! RESUME_TARGET="$(latest_codex_session_id)"; then
    echo "--resume-last: no recorded codex session found under ~/.codex/sessions" >&2
    exit 2
  fi
fi

# --- Build codex exec args (single source of truth for dry-run AND execution) ---
#
# Populates the global CMD_ARGS array. Sandbox is whatever --sandbox selected
# (default read-only); the --sandbox flag is authoritative in codex (it wins over
# a -c sandbox_mode override), so the runner's sandbox is unambiguous.
# approval_policy is pinned to "never" so the run stays unattended regardless of
# config.toml, WITHOUT upgrading the sandbox; a user --config approval_policy=...
# is appended afterward so it can still override.
# No --full-auto is ever emitted (it would force workspace-write).
CMD_ARGS=()
ATTEMPT_OUT=""
build_cmd_args() {
  # $1 = "exec" (default) or "resume". The `codex exec resume` subcommand does NOT accept --sandbox
  # or -p/--profile (verified against `codex exec resume --help`): the sandbox is preserved through
  # the equivalent config override `-c sandbox_mode="..."`, and a --profile is dropped with a warning
  # (resume has no profile mechanism).
  local mode="${1:-exec}"
  CMD_ARGS=()

  if [[ -n "${MODEL}" ]]; then
    CMD_ARGS+=(-m "${MODEL}")
  fi

  if [[ "${mode}" == "resume" ]]; then
    CMD_ARGS+=(-c "sandbox_mode=\"${SANDBOX}\"")
  else
    CMD_ARGS+=(--sandbox "${SANDBOX}")
  fi

  if [[ "${SKIP_GIT_CHECK}" -eq 1 ]]; then
    CMD_ARGS+=(--skip-git-repo-check)
  fi

  if [[ -n "${PROFILE}" ]]; then
    if [[ "${mode}" == "resume" ]]; then
      echo "Warning: codex exec resume does not accept --profile; dropping profile '${PROFILE}' for the resume invocation." >&2
    else
      CMD_ARGS+=(-p "${PROFILE}")
    fi
  fi

  CMD_ARGS+=(-c 'approval_policy="never"')

  for cfg in "${EXTRA_CONFIGS[@]+"${EXTRA_CONFIGS[@]}"}"; do
    CMD_ARGS+=(-c "${cfg}")
  done

  CMD_ARGS+=(-o "${ATTEMPT_OUT:-${OUT}}")

  # Read prompt from stdin
  CMD_ARGS+=(-)
}

# --- Dry run ---

if [[ "${DRY_RUN}" -eq 1 ]]; then
  if [[ -n "${RESUME_TARGET}" ]]; then
    build_cmd_args resume
  else
    build_cmd_args exec
  fi

  prompt_size="$(file_size_bytes "${PROMPT_FILE}")"
  prompt_sha="$(file_sha256 "${PROMPT_FILE}")"

  echo "DRY RUN (no Codex call)"
  echo "Model: ${MODEL:-"(from config.toml)"}"
  echo "Sandbox: ${SANDBOX}"
  echo "Approval policy: never (pinned)"
  echo "Skip git check: ${SKIP_GIT_CHECK}"
  if [[ -n "${RESUME_TARGET}" ]]; then
    echo "Resume session: ${RESUME_TARGET}$( [[ ${RESUME_LAST} -eq 1 ]] && echo ' (resolved via --resume-last)' )"
  fi
  echo "Resume on retry: ${RESUME_ON_RETRY}"

  if [[ -n "${SYSTEM_PROMPT_FILE}" ]]; then
    sys_size="$(file_size_bytes "${SYSTEM_PROMPT_FILE}")"
    sys_sha="$(file_sha256 "${SYSTEM_PROMPT_FILE}")"
    echo "System prompt file: ${SYSTEM_PROMPT_FILE} (bytes=${sys_size}, sha256=${sys_sha})"
  fi

  echo "Prompt file (stdin): ${PROMPT_FILE} (bytes=${prompt_size}, sha256=${prompt_sha})"
  echo "Output: ${OUT}"

  if [[ -n "${PROFILE}" ]]; then
    echo "Profile: ${PROFILE}"
  fi

  if [[ ${#EXTRA_CONFIGS[@]} -gt 0 ]]; then
    echo "Config overrides:"
    for cfg in "${EXTRA_CONFIGS[@]}"; do
      echo "  -c ${cfg}"
    done
  fi

  # Print the planned invocation as the exact TOKEN sequence from CMD_ARGS (the
  # same array execution passes to codex), so --dry-run reflects the real sandbox
  # and flags. This is a readable token list, not a shell-quoted copy-paste line:
  # a -c value containing spaces/quotes prints unquoted — the token sequence,
  # not re-shelling fidelity, is what the safety check relies on.
  echo ""
  echo "Invocation:"
  if [[ -n "${RESUME_TARGET}" ]]; then
    echo -n "  codex exec resume ${RESUME_TARGET}"
  else
    echo -n "  codex exec"
  fi
  for arg in "${CMD_ARGS[@]}"; do
    echo -n " ${arg}"
  done
  echo " < <merged_prompt>"
  exit 0
fi

# --- Preflight ---

if ! command -v codex >/dev/null 2>&1; then
  echo "codex CLI not found in PATH" >&2
  exit 2
fi

# --- Build merged prompt ---

MERGED_PROMPT="$(build_merged_prompt)"
ATTEMPT_LOG="$(mktemp)"
ATTEMPT_TAIL="$(mktemp)"
CONTINUE_PROMPT_FILE=""
trap 'rm -f "${MERGED_PROMPT}" "${ATTEMPT_LOG}" "${ATTEMPT_TAIL}" ${CONTINUE_PROMPT_FILE:+"${CONTINUE_PROMPT_FILE}"}' EXIT

# --- Execute with retries ---

mkdir -p "$(dirname "${OUT}")"

# PROMPT_SOURCE is what stdin feeds this attempt: the merged prompt normally; after --resume-on-retry
# captures a session id, subsequent attempts resume that session, so they get a short continue nudge
# instead (the original prompt already lives in the resumed session).
PROMPT_SOURCE="${MERGED_PROMPT}"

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
  # A prior output or a failed attempt must never stand in for a fresh completion.
  ATTEMPT_OUT="$(mktemp "${OUT}.attempt.XXXXXX")"
  # Rebuild the args each attempt: --resume-on-retry can switch the mode from a fresh `exec` to a
  # `resume` mid-loop, and the two modes take different sandbox/profile arguments.
  if [[ -n "${RESUME_TARGET}" ]]; then
    build_cmd_args resume
  else
    build_cmd_args exec
  fi
  # Capture the combined output per attempt (tee: still streams to stdout as before). The codex
  # banner prints `session id: <uuid>`, which --resume-on-retry extracts on failure.
  set +e
  if [[ -n "${RESUME_TARGET}" ]]; then
    # `codex exec resume <id> [flags] -` : positional 1 = session id, positional 2 = `-` (stdin
    # prompt, already the last CMD_ARGS token). The prompt becomes the session's next turn.
    codex exec resume "${RESUME_TARGET}" "${CMD_ARGS[@]}" <"${PROMPT_SOURCE}" 2>&1 | tee "${ATTEMPT_LOG}"
    code=${PIPESTATUS[0]}
  else
    codex exec "${CMD_ARGS[@]}" <"${PROMPT_SOURCE}" 2>&1 | tee "${ATTEMPT_LOG}"
    code=${PIPESTATUS[0]}
  fi
  set -e

  # After a FAILED fresh attempt, optionally lock onto this run's session so the retry resumes it
  # (keeping any partial progress) instead of restarting the whole task from scratch.
  if [[ $code -ne 0 && "${RESUME_ON_RETRY}" -eq 1 && -z "${RESUME_TARGET}" ]]; then
    sid="$(grep -oE 'session id: [0-9a-f-]{36}' "${ATTEMPT_LOG}" | head -n 1 | awk '{print $3}')" || true
    if [[ -n "${sid}" ]]; then
      RESUME_TARGET="${sid}"
      CONTINUE_PROMPT_FILE="$(mktemp)"
      printf 'Continue exactly where you left off and finish the task; produce the final answer as originally instructed.\n' >"${CONTINUE_PROMPT_FILE}"
      PROMPT_SOURCE="${CONTINUE_PROMPT_FILE}"
      echo "resume-on-retry: captured session id ${sid}; retries will resume it." >&2
    fi
  fi

  if [[ $code -eq 0 ]] && LC_ALL=C grep -q '[^[:space:]]' "${ATTEMPT_OUT}"; then
    mv -f "${ATTEMPT_OUT}" "${OUT}"
    exit 0
  fi
  if [[ -s "${ATTEMPT_OUT}" ]]; then
    echo "Incomplete Codex output retained at ${ATTEMPT_OUT}" >&2
  else
    rm -f "${ATTEMPT_OUT}"
  fi
  if [[ $code -eq 0 ]]; then
    echo "Codex exited without a fresh nonblank last message." >&2
    code=1
  else
    # The log also holds prompts and answers. Only the terminal diagnostic
    # can classify this failure, never a quote earlier in the transcript.
    awk 'NF { last=$0 } END { print last }' "${ATTEMPT_LOG}" >"${ATTEMPT_TAIL}"
    # Clap rejects an option before starting a session and prints its usage to the same log.
    if [[ "$code" -eq 2 ]] && grep -Eiq '^Usage: codex( exec)? ' "${ATTEMPT_LOG}" &&
        python3 "$(dirname "${BASH_SOURCE[0]}")/client_compat.py" options codex "${ATTEMPT_LOG}"; then
      exit "$code"
    fi
    if [[ $code -ge 128 ]]; then exit "$code"; fi
    if det_reason="$(classify_deterministic_failure "${code}" "${ATTEMPT_TAIL}")"; then
      echo "Codex failed with a deterministic error (${det_reason}); not retrying." >&2
      exit $code
    fi
  fi

  if [[ $attempt -ge $MAX_RETRIES ]]; then
    echo "Codex failed after ${MAX_RETRIES} attempts (last exit ${code})." >&2
    exit $code
  fi

  sleep_for=$(( SLEEP_SECS * (2 ** (attempt - 1)) ))
  echo "Attempt ${attempt} failed (exit ${code}); retrying in ${sleep_for}s..." >&2
  sleep "${sleep_for}"
  attempt=$(( attempt + 1 ))
done
