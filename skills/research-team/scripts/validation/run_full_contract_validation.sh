#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
BIN_DIR="${SKILL_ROOT}/scripts/bin"

SCAFFOLD="${BIN_DIR}/scaffold_research_workflow.sh"
DEMO="${BIN_DIR}/generate_demo_milestone.sh"
RUN_TEAM="${BIN_DIR}/run_team_cycle.sh"
RUN_DRAFT="${BIN_DIR}/run_draft_cycle.sh"
SMOKE_ALL="${SKILL_ROOT}/scripts/dev/run_all_smoke_tests.sh"

KEEP_TMP=0
SKIP_SMOKE=0
REPORT_PATH=""

usage() {
  cat <<'EOF'
run_full_contract_validation.sh

Runs a deterministic, one-shot validation harness for the research-team skill:
- smoke suite (optional)
- three-profile preflight-only + full-cycle runs (stub runners)
- brake checks:
  - forced not_converged propagates exit + trajectory stage
  - sidecar failure is warn-only (does not block convergence)
  - failing preflight fails fast without calling runners
  - plan_tracking sentinel preserved verbatim

Usage:
  bash scripts/validation/run_full_contract_validation.sh [--skip-smoke] [--keep-tmp] [--report PATH]

Options:
  --skip-smoke     Skip scripts/dev/run_all_smoke_tests.sh
  --keep-tmp       Keep the temporary scaffolded projects (prints path)
  --report PATH    Write a markdown summary to PATH (optional)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-smoke) SKIP_SMOKE=1; shift ;;
    --keep-tmp) KEEP_TMP=1; shift ;;
    --report) REPORT_PATH="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

if [[ ! -f "${SCAFFOLD}" || ! -f "${DEMO}" || ! -f "${RUN_TEAM}" || ! -f "${RUN_DRAFT}" ]]; then
  echo "ERROR: missing expected skill scripts under ${BIN_DIR}" >&2
  exit 2
fi

tmp_root="$(mktemp -d)"
# The fixture runs only local stubs and must not load a personal roster.
export HOME="${tmp_root}/home"
mkdir -p "${HOME}"
cleanup() {
  local code=$?
  if [[ "${code}" -ne 0 ]]; then
    echo "[fail] contract validation exited ${code}" >&2
    if [[ -n "${active_log:-}" && -f "${active_log}" ]]; then
      echo "[fail] last cycle log: ${active_log}" >&2
      tail -n 80 "${active_log}" >&2
    fi
  fi
  if [[ "${KEEP_TMP}" -eq 1 ]]; then
    echo "[info] keeping tmp_root=${tmp_root}"
    return 0
  fi
  rm -rf "${tmp_root}"
}
trap cleanup EXIT

report_tmp="${tmp_root}/validation_summary.md"
report_append() { printf '%s\n' "$*" >>"${report_tmp}"; }

report_append "# research-team deterministic contract validation"
report_append ""
report_append "- skill_root: ${SKILL_ROOT}"
report_append "- tmp_root: ${tmp_root}"
report_append ""

if [[ "${SKIP_SMOKE}" -ne 1 ]]; then
  report_append "## Smoke suite"
  report_append ""
  smoke_log="${tmp_root}/smoke_suite.log"
  if bash "${SMOKE_ALL}" >"${smoke_log}" 2>&1; then
    report_append "- status: PASS"
  else
    report_append "- status: FAIL"
    report_append "- log: ${smoke_log}"
    active_log="${smoke_log}"
    echo "[fail] smoke suite failed; see ${smoke_log}" >&2
    exit 1
  fi
  report_append ""
fi

cat >"${tmp_root}/stub_codex_member_a.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

out=""
marker="${RESEARCH_TEAM_STUB_MARKER:-}"
prompt=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --prompt-file) prompt="$2"; shift 2 ;;
    --model|--system-prompt-file|--tools|--max-retries|--sleep-secs) shift 2 ;;
    *) shift ;;
  esac
done

if [[ -z "${out}" ]]; then
  echo "stub_codex_member_a: missing --out" >&2
  exit 2
fi

if [[ -n "${marker}" ]]; then
  echo "invoked" >>"${marker}"
fi

if [[ "${RESEARCH_TEAM_STUB_FAIL_SIDECAR:-0}" == "1" && "${out}" == *"_member_c.md" ]]; then
  echo "stub_codex_member_a: intentional sidecar failure (${out})" >&2
  exit 7
fi

mkdir -p "$(dirname "${out}")"

if [[ -n "${prompt}" && -f "${prompt}" ]] && grep -Eq '^MODE: REQUESTS_ONLY$' "${prompt}"; then
  tag="$(python3 - "${prompt}" <<'PY'
from pathlib import Path
import re
import sys

text = Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")
m = re.search(r"^Tag:\s*(.+)$", text, re.MULTILINE)
print((m.group(1).strip() if m else "stub-tag").replace("\\", "/"))
PY
)"
  python3 - "${out}" "${tag}" <<'PY'
from pathlib import Path
import json
import sys

out_path = Path(sys.argv[1])
tag = sys.argv[2].strip() or "stub-tag"
artifact = f"artifacts/runs/{tag}/research_team/member_a/independent/member_a_stub.txt"
command = (
    "python3 -c \"from pathlib import Path; "
    f"p = Path({artifact!r}); "
    "p.parent.mkdir(parents=True, exist_ok=True); "
    "p.write_text('member_a stub\\n', encoding='utf-8')\""
)
payload = {
    "files_read": [
        {
            "path": "research_contract.md",
            "anchor_or_line": "1",
            "purpose": "inspect the primary notebook context",
        }
    ],
    "commands_run": [
        {
            "command": command,
            "cwd": ".",
            "purpose": "create an auditable independent reproduction artifact for member_a",
            "timeout_secs": 60,
            "expected_outputs": [artifact],
        }
    ],
    "network_queries": [],
}
out_path.write_text(json.dumps(payload), encoding="utf-8")
PY
  exit 0
fi

cat >"${out}" <<'MD'
# Member A Report

| Check | Result |
|---|---|
| Derivation replication | pass |
| Computation replication | pass |

## Derivation Replication
Comparison: match

## Computation Replication
Comparison: match

## Sweep Semantics / Parameter Dependence
Consistency verdict: pass

## Verdict

Verdict: ready for next milestone
- Blocking issues: none
MD
exit 0
SH
chmod +x "${tmp_root}/stub_codex_member_a.sh"

cat >"${tmp_root}/stub_codex_member_b.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

out=""
marker="${RESEARCH_TEAM_STUB_MARKER:-}"
prompt=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --prompt-file) prompt="$2"; shift 2 ;;
    --model|--output-format|--system-prompt-file) shift 2 ;;
    *) shift ;;
  esac
done

if [[ -z "${out}" ]]; then
  echo "stub_codex_member_b: missing --out" >&2
  exit 2
fi

if [[ -n "${marker}" ]]; then
  echo "invoked" >>"${marker}"
fi

mkdir -p "$(dirname "${out}")"

if [[ -n "${prompt}" && -f "${prompt}" ]] && grep -Eq '^MODE: REQUESTS_ONLY$' "${prompt}"; then
  tag="$(python3 - "${prompt}" <<'PY'
from pathlib import Path
import re
import sys

text = Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")
m = re.search(r"^Tag:\s*(.+)$", text, re.MULTILINE)
print((m.group(1).strip() if m else "stub-tag").replace("\\", "/"))
PY
)"
  python3 - "${out}" "${tag}" <<'PY'
from pathlib import Path
import json
import sys

out_path = Path(sys.argv[1])
tag = sys.argv[2].strip() or "stub-tag"
artifact = f"artifacts/runs/{tag}/research_team/member_b/independent/member_b_stub.txt"
command = (
    "python3 -c \"from pathlib import Path; "
    f"p = Path({artifact!r}); "
    "p.parent.mkdir(parents=True, exist_ok=True); "
    "p.write_text('member_b stub\\n', encoding='utf-8')\""
)
payload = {
    "files_read": [
        {
            "path": "project_charter.md",
            "anchor_or_line": "1",
            "purpose": "verify the declared validation scope and profile",
        }
    ],
    "commands_run": [
        {
            "command": command,
            "cwd": ".",
            "purpose": "create an auditable independent reproduction artifact for member_b",
            "timeout_secs": 60,
            "expected_outputs": [artifact],
        }
    ],
    "network_queries": [],
}
out_path.write_text(json.dumps(payload), encoding="utf-8")
PY
  exit 0
fi

if [[ "${RESEARCH_TEAM_STUB_FORCE_NOT_CONVERGED:-0}" == "1" ]]; then
  cat >"${out}" <<'MD'
# Member B Report

| Check | Result |
|---|---|
| Derivation replication | fail |
| Computation replication | pass |

## Derivation Replication
Comparison: mismatch

## Computation Replication
Comparison: match

## Sweep Semantics / Parameter Dependence
Consistency verdict: pass

## Verdict

Verdict: needs revision
MD
  exit 0
fi

cat >"${out}" <<'MD'
# Member B Report

| Check | Result |
|---|---|
| Derivation replication | pass |
| Computation replication | pass |

## Derivation Replication
Comparison: match

## Computation Replication
Comparison: match

## Sweep Semantics / Parameter Dependence
Consistency verdict: pass

## Verdict

Verdict: ready for next milestone
- Blocking issues: none
MD
exit 0
SH
chmod +x "${tmp_root}/stub_codex_member_b.sh"

cat >"${tmp_root}/stub_draft_claude.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

out=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --model|--system-prompt-file|--prompt-file|--tools|--max-retries|--sleep-secs) shift 2 ;;
    *) shift ;;
  esac
done

if [[ -z "${out}" ]]; then
  echo "stub_draft_claude: missing --out" >&2
  exit 2
fi

mkdir -p "$(dirname "${out}")"

if [[ "${RESEARCH_TEAM_STUB_DRAFT_NEEDS_REVISION:-0}" == "1" ]]; then
  cat >"${out}" <<'MD'
## Blocking Issues (Must Fix)
- (Sec. 2, Eq. (1)): sign error; fix normalization and update downstream text (Correctness-Blocking)

## Minimal Fix List
1. (Sec. 2, Eq. (1)): flip the sign and propagate to Eq. (3).

## Verdict
Verdict: needs revision
Blocking issues count: 1
Rationale: correctness-blocking issue present
MD
  exit 0
fi

cat >"${out}" <<'MD'
## Blocking Issues (Must Fix)
(none)

## Minimal Fix List
1. (Sec. 1): tighten definitions (non-blocking).

## Verdict
Verdict: ready for review cycle
Blocking issues count: 0
Rationale: no correctness-blocking issues found in the packet excerpts
MD
exit 0
SH
chmod +x "${tmp_root}/stub_draft_claude.sh"

cat >"${tmp_root}/stub_draft_gemini.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

out=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --model|--output-format|--prompt-file) shift 2 ;;
    *) shift ;;
  esac
done

if [[ -z "${out}" ]]; then
  echo "stub_draft_gemini: missing --out" >&2
  exit 2
fi

mkdir -p "$(dirname "${out}")"

if [[ "${RESEARCH_TEAM_STUB_DRAFT_NEEDS_REVISION:-0}" == "1" ]]; then
  cat >"${out}" <<'MD'
## Blocking Evidence Gaps
- (Fig. 1): referenced but missing file; results interpretation not verifiable

## Minimal Fix List
1. (Fig. 1): add the figure source and ensure it is included via \includegraphics.

## Verdict
Verdict: needs revision
Blocking issues count: 1
Rationale: blocking evidence gap
MD
  exit 0
fi

cat >"${out}" <<'MD'
## Blocking Evidence Gaps
(none)

## Minimal Fix List
1. (Intro): add one paragraph to scope the novelty (non-blocking).

## Verdict
Verdict: ready for review cycle
Blocking issues count: 0
Rationale: evidence sufficient for this review slice
MD
exit 0
SH
chmod +x "${tmp_root}/stub_draft_gemini.sh"

approve_project_charter() {
  local root="$1"
  local profile="$2"
  python3 - "${root}/project_charter.md" "${profile}" <<'PY'
from __future__ import annotations

import re
import sys
from datetime import date
from pathlib import Path

path = Path(sys.argv[1])
profile = sys.argv[2].strip()
text = path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
today = date.today().isoformat()
project = path.parent.name
m = re.search(r"^Project:\s*(.+?)\s*$", text, flags=re.MULTILINE)
if m:
    project = m.group(1).strip() or project

path.write_text(f"""# project_charter.md

Status: APPROVED
Project: {project}
Root: {path.parent}
Created: {today}
Last updated: {today}

## 0. Purpose

One-sentence project purpose: deterministic validation harness for research-team workflow contracts.

## 1. Goals

Primary goal: deterministic validation harness for research-team workflow
Validation goal(s): exercise preflight gates, trajectory logging, and convergence gate semantics under stub runners

Anti-goals / non-goals:
- Do not validate a domain-specific scientific claim in this deterministic harness.
- Do not call external LLMs or network services.

## 2. Scope And Constraints

Declared profile: {profile}

Constraints:
- Required approvals before changing scope: none for this temporary validation project.
- Data, compute, privacy, or external access limits: local stub runners only.
- Decisions that must be recorded project-locally: gate status and trajectory stages.

Project-specific commitments:
- KB: [Bezanson2017](knowledge_base/literature/bezanson2017_julia.md) — demo literature note
- Method: [demo_trace](knowledge_base/methodology_traces/demo_trace.md) — demo methodology trace
- Artifacts: canonical outputs stay under `artifacts/runs/<run_id>/`.

## 3. Evidence And Validation

- Stable sources should be cited when they are used.
- Validation-only work must be labeled as validation and must not be confused with the project's primary goal.
- Claims need evidence pointers in [research_contract.md](research_contract.md) and supporting artifacts under `artifacts/runs/<run_id>/`.
- Discovery and method-selection decisions should be recorded in a project-local place chosen for this project.
""", encoding="utf-8")
print("patched:", path)
PY
}

configure_validation_features() {
  local root="$1"
  python3 - "${root}/research_team_config.json" <<'PY'
from __future__ import annotations

import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
cfg = json.loads(path.read_text(encoding="utf-8"))
features = cfg.get("features")
if not isinstance(features, dict):
    features = {}
cfg["features"] = features
# This harness validates preflight/full-cycle/control-flow contracts, not the separate
# independent-reproduction artifact lane.
features["independent_reproduction_gate"] = False
cfg["review_access_mode"] = "packet_only"
plan = path.with_name("research_plan.md")
plan.write_text(plan.read_text().replace("## Task Board", """### M0 — Offline review
- Deliverables:
  - [research_contract.md](research_contract.md) with the declared checks
- Acceptance:
  - Validate [research_contract.md](research_contract.md) against the packet gate with zero missing entries.
- Toolkit delta:
  - API specification [TOOLKIT_API.md](TOOLKIT_API.md)
  - Code snippet index for `bash scripts/run_codex.sh` in [scripts/run_codex.sh](scripts/run_codex.sh)
  - [Validation trace](knowledge_base/methodology_traces/demo_trace.md)

## Task Board\n\n- [ ] Validate the fixture packet against the declared checks."""))
cfg["sidecar_review"]["runner"] = "codex"
path.with_name("research_preflight.md").write_text("""# Offline validation

## Problem Framing Snapshot

- Problem sentence: Does the cycle distinguish compatible and conflicting reports?
- Inputs: Two local runner scripts, project contract and fixed reports.
- Outputs: A trajectory and a convergence decision.
- Scope: Routing and report compatibility in packet-only mode.
- Anti-scope: Any scientific claim or live reviewer judgment.
- Falsification / kill criteria: Reject a pass for contradictory reports.
- P1: The two required reports must agree. | Source: project_brief.md
- D1: Run the positive fixture and then change one report to a dissenting verdict. Inspect the two trajectory outcomes.
""")
path.write_text(json.dumps(cfg, indent=2, sort_keys=True) + "\n", encoding="utf-8")
PY
}

write_validation_brief() {
  local root="$1"
  local profile="$2"
  cat >"${root}/project_brief.md" <<EOF
# Deterministic validation brief

Project profile: ${profile}

Goal:
- Validate the research-team scaffold, gates, and cycle control flow with stub runners only.

Constraints:
- Keep all generated artifacts under the project-local canonical root \`artifacts/runs/<run_id>/\`.
- Treat \`artifacts/runs/<tag>/research_team/\` as reviewer packet/log provenance for this validation.
- Do not call external services during this deterministic harness.

Acceptance:
- Preflight reaches the expected stage without invoking member runners.
- Full cycle reaches convergence with stubbed member reports.
- Brake checks preserve fail-fast and warn-only behavior.
EOF
}

assert_traj_stage() {
  local traj="$1"
  local tag="$2"
  local stage="$3"
  python3 - "${traj}" "${tag}" "${stage}" <<'PY'
from __future__ import annotations

import json
import sys
from pathlib import Path

traj = Path(sys.argv[1])
tag = sys.argv[2]
stage = sys.argv[3]

obj = json.loads(traj.read_text(encoding="utf-8", errors="replace"))
runs = obj.get("runs", [])
ok = any(r.get("tag") == tag and r.get("stage") == stage for r in runs if isinstance(r, dict))
if not ok:
    raise SystemExit(f"missing stage={stage} for tag={tag} in {traj}")
PY
}

run_profile() {
  local profile="$1"
  local root="${tmp_root}/proj_${profile}"
  local out_dir="team"
  local tag_preflight="20260502T000000Z-m0-${profile}-preflight-r1"
  local tag_full="20260502T000000Z-m0-${profile}-full-r1"
  local log_pre="${tmp_root}/${profile}_preflight.log"
  local log_full="${tmp_root}/${profile}_full.log"

  report_append "## Profile: ${profile}"
  report_append ""

  bash "${SCAFFOLD}" --root "${root}" --project "ContractValidation-${profile}" --profile "${profile}" --full >/dev/null 2>&1
  write_validation_brief "${root}" "${profile}"
  bash "${DEMO}" --root "${root}" --tag "${tag_full}" >/dev/null 2>&1
  approve_project_charter "${root}" "${profile}" >/dev/null 2>&1
  configure_validation_features "${root}"

  active_log="${log_pre}"
  (
    cd "${root}"
    bash "${RUN_TEAM}" \
      --tag "${tag_preflight}" \
      --notes research_contract.md \
      --out-dir artifacts \
      --member-a-system prompts/_system_member_a.txt \
      --member-b-system prompts/_system_member_b.txt \
      --member-a-runner-kind codex \
      --member-b-runner-kind codex \
      --member-a-runner "${tmp_root}/stub_codex_member_a.sh" \
      --member-b-runner "${tmp_root}/stub_codex_member_b.sh" \
      --no-sidecar \
      --preflight-only
  ) >"${log_pre}" 2>&1
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag_preflight}" "preflight_ok"
  report_append "- preflight-only: PASS (${tag_preflight})"

  active_log="${log_full}"
  (
    cd "${root}"
    bash "${RUN_TEAM}" \
      --tag "${tag_full}" \
      --notes research_contract.md \
      --out-dir artifacts \
      --member-a-system prompts/_system_member_a.txt \
      --member-b-system prompts/_system_member_b.txt \
      --member-a-runner-kind codex \
      --member-b-runner-kind codex \
      --member-a-runner "${tmp_root}/stub_codex_member_a.sh" \
      --member-b-runner "${tmp_root}/stub_codex_member_b.sh" \
      --no-sidecar
  ) >"${log_full}" 2>&1
  if ! grep -nF "[gate] running convergence gate" "${log_full}" >/dev/null 2>&1; then
    echo "[fail] missing convergence gate log for profile=${profile}; see ${log_full}" >&2
    exit 1
  fi
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag_full}" "member_reports"
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag_full}" "converged"
  python3 - "${root}/artifacts/runs/${tag_full}/research_team/convergence_gate_result_v1.json" <<'PYTEST'
import json
from pathlib import Path
import sys

receipt = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
meta = receipt["meta"]
count = meta.get("independent_confirmations")
if (receipt["status"] != "converged" or meta.get("verification_scope") != "report_consistency_only"
        or type(count) is not int or count != 0 or meta.get("confirmation_refs") != []):
    raise SystemExit(f"[fail] expected packet_only consistency and zero confirmations in {sys.argv[1]}")
PYTEST
  report_append "- full cycle: PASS (${tag_full}, report consistency only, zero confirmations)"
  report_append ""
}

run_brake_not_converged() {
  local root="${tmp_root}/proj_brake_not_converged"
  local out_dir="team"
  local tag="20260502T000000Z-m0-brake-not-converged-r1"
  local log="${tmp_root}/brake_not_converged.log"

  report_append "## Brake check: not_converged propagation"
  report_append ""

  bash "${SCAFFOLD}" --root "${root}" --project "ContractValidation-BrakeNotConverged" --profile "mixed" --full >/dev/null 2>&1
  write_validation_brief "${root}" "mixed"
  bash "${DEMO}" --root "${root}" --tag "${tag}" >/dev/null 2>&1
  approve_project_charter "${root}" "mixed" >/dev/null 2>&1
  configure_validation_features "${root}"

  set +e
  active_log="${log}"
  (
    cd "${root}"
    RESEARCH_TEAM_STUB_FORCE_NOT_CONVERGED=1 bash "${RUN_TEAM}" \
      --tag "${tag}" \
      --notes research_contract.md \
      --out-dir artifacts \
      --member-a-system prompts/_system_member_a.txt \
      --member-b-system prompts/_system_member_b.txt \
      --member-a-runner-kind codex \
      --member-b-runner-kind codex \
      --member-a-runner "${tmp_root}/stub_codex_member_a.sh" \
      --member-b-runner "${tmp_root}/stub_codex_member_b.sh" \
      --no-sidecar
  ) >"${log}" 2>&1
  code=$?
  set -e

  if [[ ${code} -eq 0 ]]; then
    echo "[fail] expected not_converged to exit non-zero; got exit=0 (log=${log})" >&2
    exit 1
  fi
  if ! grep -nF "[gate] running convergence gate" "${log}" >/dev/null 2>&1; then
    echo "[fail] missing convergence gate log for not_converged brake check; see ${log}" >&2
    exit 1
  fi
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag}" "member_reports"
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag}" "not_converged"

  report_append "- status: PASS (exit=${code}; stage=not_converged recorded)"
  report_append ""
}

run_brake_sidecar_warn_only() {
  local root="${tmp_root}/proj_brake_sidecar_warn_only"
  local out_dir="team"
  local tag="20260502T000000Z-m0-brake-sidecar-warn-only-r1"
  local log="${tmp_root}/brake_sidecar_warn_only.log"

  report_append "## Brake check: sidecar warn-only (failure does not block convergence)"
  report_append ""

  bash "${SCAFFOLD}" --root "${root}" --project "ContractValidation-BrakeSidecarWarnOnly" --profile "mixed" --full >/dev/null 2>&1
  write_validation_brief "${root}" "mixed"
  bash "${DEMO}" --root "${root}" --tag "${tag}" >/dev/null 2>&1
  approve_project_charter "${root}" "mixed" >/dev/null 2>&1
  configure_validation_features "${root}"
  cp "${tmp_root}/stub_codex_member_a.sh" "${root}/scripts/run_codex.sh"

  active_log="${log}"
  (
    cd "${root}"
    RESEARCH_TEAM_STUB_FAIL_SIDECAR=1 bash "${RUN_TEAM}" \
      --tag "${tag}" \
      --notes research_contract.md \
      --out-dir artifacts \
      --member-a-system prompts/_system_member_a.txt \
      --member-b-system prompts/_system_member_b.txt \
      --member-a-runner-kind codex \
      --member-b-runner-kind codex \
      --member-a-runner "${tmp_root}/stub_codex_member_a.sh" \
      --member-b-runner "${tmp_root}/stub_codex_member_b.sh" \
      --sidecar
  ) >"${log}" 2>&1

  if ! grep -nF "[member-c] tag=${tag}" "${log}" >/dev/null 2>&1; then
    echo "[fail] expected sidecar to start for warn-only brake check; see ${log}" >&2
    exit 1
  fi
  if ! grep -nF "intentional sidecar failure" "${log}" >/dev/null 2>&1; then
    echo "[fail] expected sidecar failure message missing for warn-only brake check; see ${log}" >&2
    exit 1
  fi
  if ! grep -nF "[gate] running convergence gate" "${log}" >/dev/null 2>&1; then
    echo "[fail] missing convergence gate log for warn-only brake check; see ${log}" >&2
    exit 1
  fi

  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag}" "converged"
  report_append "- status: PASS (sidecar failed; convergence still recorded)"
  report_append ""
}

run_brake_preflight_fail_fast() {
  local root="${tmp_root}/proj_brake_preflight_fail"
  local out_dir="team"
  local tag="20260502T000000Z-m0-brake-preflight-fail-r1"
  local log="${tmp_root}/brake_preflight_fail.log"
  local marker="${tmp_root}/brake_preflight_fail_marker.txt"

  report_append "## Brake check: preflight fail-fast (no runner calls)"
  report_append ""

  bash "${SCAFFOLD}" --root "${root}" --project "ContractValidation-BrakePreflightFail" --profile "mixed" --full >/dev/null 2>&1
  rm -f "${marker}"

  set +e
  active_log="${log}"
  (
    cd "${root}"
    RESEARCH_TEAM_STUB_MARKER="${marker}" bash "${RUN_TEAM}" \
      --tag "${tag}" \
      --notes research_contract.md \
      --out-dir artifacts \
      --member-a-system prompts/_system_member_a.txt \
      --member-b-system prompts/_system_member_b.txt \
      --member-a-runner-kind codex \
      --member-b-runner-kind codex \
      --member-a-runner "${tmp_root}/stub_codex_member_a.sh" \
      --member-b-runner "${tmp_root}/stub_codex_member_b.sh" \
      --no-sidecar
  ) >"${log}" 2>&1
  code=$?
  set -e

  if [[ ${code} -eq 0 ]]; then
    echo "[fail] expected preflight failure; got exit=0 (log=${log})" >&2
    exit 1
  fi
  if [[ -f "${marker}" ]]; then
    echo "[fail] stub runners were invoked during preflight failure (marker exists: ${marker})" >&2
    exit 1
  fi
  if ! grep -nF "[gate] Fail-fast:" "${log}" >/dev/null 2>&1; then
    echo "[fail] expected a fail-fast gate marker missing; see ${log}" >&2
    exit 1
  fi

  report_append "- status: PASS (exit=${code}; runners not invoked)"
  report_append ""
}

run_brake_plan_tracking_sentinel() {
  local root="${tmp_root}/proj_brake_plan_sentinel"
  local out_dir="team"
  local tag_pre="20260502T000000Z-m0-brake-plan-preflight-r1"
  local tag_full="20260502T000000Z-m0-brake-plan-full-r1"
  local log_pre="${tmp_root}/brake_plan_preflight.log"
  local log_full="${tmp_root}/brake_plan_full.log"
  local plan_path="${root}/research_plan.md"
  local sentinel="SENTINEL__research_team_plan_tracking__DO_NOT_DELETE"

  report_append "## Brake check: plan_tracking sentinel preservation"
  report_append ""

  bash "${SCAFFOLD}" --root "${root}" --project "ContractValidation-BrakePlanSentinel" --profile "mixed" --full >/dev/null 2>&1
  write_validation_brief "${root}" "mixed"
  bash "${DEMO}" --root "${root}" --tag "${tag_full}" >/dev/null 2>&1
  approve_project_charter "${root}" "mixed" >/dev/null 2>&1
  configure_validation_features "${root}"

  active_log="${log_pre}"
  (
    cd "${root}"
    bash "${RUN_TEAM}" \
      --tag "${tag_pre}" \
      --notes research_contract.md \
      --out-dir artifacts \
      --member-a-system prompts/_system_member_a.txt \
      --member-b-system prompts/_system_member_b.txt \
      --member-a-runner-kind codex \
      --member-b-runner-kind codex \
      --member-a-runner "${tmp_root}/stub_codex_member_a.sh" \
      --member-b-runner "${tmp_root}/stub_codex_member_b.sh" \
      --no-sidecar \
      --preflight-only
  ) >"${log_pre}" 2>&1

  if [[ ! -f "${plan_path}" ]]; then
    echo "[fail] expected research plan to exist: ${plan_path}" >&2
    exit 1
  fi
  printf '\n%s\n' "${sentinel}" >>"${plan_path}"

  active_log="${log_full}"
  (
    cd "${root}"
    bash "${RUN_TEAM}" \
      --tag "${tag_full}" \
      --notes research_contract.md \
      --out-dir artifacts \
      --member-a-system prompts/_system_member_a.txt \
      --member-b-system prompts/_system_member_b.txt \
      --member-a-runner-kind codex \
      --member-b-runner-kind codex \
      --member-a-runner "${tmp_root}/stub_codex_member_a.sh" \
      --member-b-runner "${tmp_root}/stub_codex_member_b.sh" \
      --no-sidecar
  ) >"${log_full}" 2>&1

  if ! grep -nF "${sentinel}" "${plan_path}" >/dev/null 2>&1; then
    echo "[fail] plan_tracking sentinel missing after full cycle: ${plan_path}" >&2
    exit 1
  fi
  if grep -qF "tag=${tag_full} status=converged" "${plan_path}" ||
     ! grep -qF "fold pending" "${log_full}"; then
    echo "[fail] unreviewed notebook must withhold automatic plan update for tag=${tag_full}: ${plan_path}" >&2
    exit 1
  fi

  report_append "- status: PASS (sentinel preserved, unreviewed adoption withheld)"
  report_append ""
}

run_draft_cycle_contract() {
  local root="${tmp_root}/proj_draft_cycle"
  local out_dir="team"
  local tag_pre="20260502T000000Z-d0-draft-preflight-r1"
  local tag_ok="20260502T000000Z-d0-draft-full-r1"
  local tag_fail="20260502T000000Z-d0-draft-full-fail-r1"
  local log_pre="${tmp_root}/draft_preflight.log"
  local log_ok="${tmp_root}/draft_full_ok.log"
  local log_fail="${tmp_root}/draft_full_fail.log"

  report_append "## Draft cycle contract"
  report_append ""

  bash "${SCAFFOLD}" --root "${root}" --project "ContractValidation-Draft" --profile "mixed" --full >/dev/null 2>&1

  mkdir -p "${root}/knowledge_base/literature"
  cat >"${root}/main.tex" <<'EOF'
\documentclass{article}
\begin{document}
\section{Alpha}
We describe our method. \cite{Key1}
\section{Beta}
Results include a figure: \includegraphics{figs/plot}
\cite{Key2}
\end{document}
EOF

  cat >"${root}/references.bib" <<'EOF'
@article{Key1,
  title = {K1},
  author = {A},
  year = {2024}
}
@article{Key2,
  title = {K2},
  author = {B},
  year = {2024}
}
EOF

  cat >"${root}/knowledge_base/literature/Key1.md" <<'EOF'
# Key1
- Source: (stub)
EOF

  mkdir -p "${root}/figs"
  : > "${root}/figs/plot.png"

  active_log="${log_pre}"
  (
    cd "${root}"
    bash "${RUN_DRAFT}" \
      --tag "${tag_pre}" \
      --tex main.tex \
      --bib references.bib \
      --out-dir artifacts \
      --preflight-only
  ) >"${log_pre}" 2>&1
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag_pre}" "draft_preflight_ok"
  report_append "- preflight-only: PASS (${tag_pre})"

  active_log="${log_ok}"
  (
    cd "${root}"
    bash "${RUN_DRAFT}" \
      --tag "${tag_ok}" \
      --tex main.tex \
      --bib references.bib \
      --out-dir artifacts \
      --member-a-system prompts/_system_draft_member_a.txt \
      --member-b-system prompts/_system_draft_member_b.txt \
      --member-c-system prompts/_system_draft_member_c_leader.txt \
      --member-a-runner "${tmp_root}/stub_draft_claude.sh" \
      --member-b-runner "${tmp_root}/stub_draft_gemini.sh" \
      --member-c-runner "${tmp_root}/stub_draft_claude.sh"
  ) >"${log_ok}" 2>&1
  if ! grep -nF "[gate] running draft convergence gate" "${log_ok}" >/dev/null 2>&1; then
    echo "[fail] missing draft convergence gate log; see ${log_ok}" >&2
    exit 1
  fi
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag_ok}" "draft_member_reports"
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag_ok}" "draft_converged"
  report_append "- full cycle (config-driven require_convergence): PASS (${tag_ok})"

  set +e
  active_log="${log_fail}"
  (
    cd "${root}"
    RESEARCH_TEAM_STUB_DRAFT_NEEDS_REVISION=1 bash "${RUN_DRAFT}" \
      --tag "${tag_fail}" \
      --tex main.tex \
      --bib references.bib \
      --out-dir artifacts \
      --member-a-system prompts/_system_draft_member_a.txt \
      --member-b-system prompts/_system_draft_member_b.txt \
      --member-c-system prompts/_system_draft_member_c_leader.txt \
      --member-a-runner "${tmp_root}/stub_draft_claude.sh" \
      --member-b-runner "${tmp_root}/stub_draft_gemini.sh" \
      --member-c-runner "${tmp_root}/stub_draft_claude.sh"
  ) >"${log_fail}" 2>&1
  code=$?
  set -e

  if [[ ${code} -eq 0 ]]; then
    echo "[fail] expected draft not_converged to exit non-zero; got exit=0 (log=${log_fail})" >&2
    exit 1
  fi
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag_fail}" "draft_not_converged"
  report_append "- brake check (not_converged): PASS (exit=${code}; stage=draft_not_converged recorded)"

  # A fails before B and C have read their temporary prompts. Both readers
  # must still finish and the leader's exit status must remain visible.
  local tag_error="20260502T000000Z-d0-draft-runner-error-r1"
  local prompt
  cat >"${tmp_root}/draft_failure.sh" <<'SH'
set -eu
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prompt-file) prompt="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ "${out}" == *_member_a.md ]]; then exit 9; fi
sleep 0.25
grep -q 'USER PACKET:' "${prompt}" || exit 6
printf '%s\n' "${prompt}" > "${out}.read"
if [[ "${out}" == *_member_c_leader.md ]]; then exit 8; fi
SH
  active_log="${tmp_root}/draft_runner_error.log"
  code=0
  (
    cd "${root}" || exit 1
    bash "${RUN_DRAFT}" --tag "${tag_error}" --tex main.tex --bib references.bib --out-dir artifacts \
      --member-a-system prompts/_system_draft_member_a.txt --member-b-system prompts/_system_draft_member_b.txt \
      --member-c-system prompts/_system_draft_member_c_leader.txt \
      --member-a-runner-kind codex --member-a-runner "${tmp_root}/draft_failure.sh" \
      --member-b-runner-kind gemini --member-b-runner "${tmp_root}/draft_failure.sh" \
      --member-c-runner-kind gemini --member-c-runner "${tmp_root}/draft_failure.sh"
  ) >"${active_log}" 2>&1 || code=$?
  if [[ "${code}" -ne 2 ]] || ! grep -qF 'member-a=9, member-b=0, member-c=8' "${active_log}" ||
      grep -qF '[gate] running draft convergence gate' "${active_log}"; then
    echo "[fail] expected draft member failures before convergence" >&2
    exit 1
  fi
  for role in b c_leader; do
    prompt="$(cat "${root}/artifacts/runs/${tag_error}/research_team/${tag_error}_draft_member_${role}.md.read")"
    if [[ -z "${prompt}" || -e "${prompt}" ]]; then
      echo "[fail] draft member temporary prompt cleanup" >&2
      exit 1
    fi
  done
  assert_traj_stage "${root}/${out_dir}/trajectory_index.json" "${tag_error}" "draft_member_failed"
  report_append "- runner failure: PASS (all exits recorded before cleanup)"
  report_append ""
}

run_profile "mixed"
run_profile "methodology_dev"
run_profile "toolkit_extraction"

run_brake_not_converged
run_brake_sidecar_warn_only
run_brake_preflight_fail_fast
run_brake_plan_tracking_sentinel
run_draft_cycle_contract

report_append "## Summary"
report_append ""
report_append "- status: PASS"
report_append ""

cat "${report_tmp}"
if [[ -n "${REPORT_PATH}" ]]; then
  mkdir -p "$(dirname "${REPORT_PATH}")"
  cp -f "${report_tmp}" "${REPORT_PATH}"
  echo "[ok] wrote report: ${REPORT_PATH}"
fi

echo "[ok] deterministic contract validation passed"
