#!/usr/bin/env bash
set -euo pipefail

TAG="${1:-$(date -u +%Y%m%d)-review}"
NOTES="${2:-research_contract.md}"

MEMBER_A_SYSTEM="${MEMBER_A_SYSTEM:-prompts/_system_member_a.txt}"
MEMBER_B_SYSTEM="${MEMBER_B_SYSTEM:-prompts/_system_member_b.txt}"

LOCAL_RUNNER="${LOCAL_RUNNER:-}"
SKILL_DIR="${SKILL_DIR:-$(for r in "${CLAUDE_PLUGIN_ROOT:-}" "${CODEX_PLUGIN_ROOT:-}" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${CODEX_HOME:-$HOME/.codex}" "$HOME/.config/opencode" "$HOME/.kimi-code"; do if [ -n "$r" ] && [ -f "$r/skills/research-team/SKILL.md" ]; then echo "$r/skills/research-team"; exit 0; fi; done; root="$(nullius runtime path 2>/dev/null)" && echo "$root/skills/research-team" || true)}"

if [[ -z "${SKILL_DIR}" || ! -f "${SKILL_DIR}/scripts/bin/run_team_cycle.sh" ]]; then
  echo "ERROR: set SKILL_DIR to the research-team skill directory." >&2
  exit 2
fi

# One invocation owns path admission, tag resolution, local work, all
# preflight checks and member dispatch. Let it derive the artifacts root.
args=(--tag "${TAG}" --auto-tag --notes "${NOTES}"
      --member-a-system "${MEMBER_A_SYSTEM}" --member-b-system "${MEMBER_B_SYSTEM}")
if [[ -n "${3:-}" ]]; then args+=(--out-dir "$3"); fi
if [[ -n "${LOCAL_RUNNER}" ]]; then
  args+=(--local-runner "${LOCAL_RUNNER}")
elif [[ -x "scripts/run_local.sh" ]]; then
  args+=(--local-runner scripts/run_local.sh)
fi
exec bash "${SKILL_DIR}/scripts/bin/run_team_cycle.sh" "${args[@]}"
