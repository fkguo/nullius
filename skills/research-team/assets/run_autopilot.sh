#!/usr/bin/env bash
set -euo pipefail

# Thin wrapper: delegate argument parsing to the skill implementation so that calls like
# `bash scripts/run_autopilot.sh . --once --mode assist` work as expected.
SKILL_DIR="${SKILL_DIR:-$(for r in "${CLAUDE_PLUGIN_ROOT:-}" "${CODEX_PLUGIN_ROOT:-}" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${CODEX_HOME:-$HOME/.codex}" "$HOME/.config/opencode" "$HOME/.kimi-code"; do if [ -n "$r" ] && [ -f "$r/skills/research-team/SKILL.md" ]; then echo "$r/skills/research-team"; exit 0; fi; done; root="$(nullius runtime path 2>/dev/null)" && echo "$root/skills/research-team" || true)}"
if [[ -z "${SKILL_DIR}" || ! -f "${SKILL_DIR}/scripts/bin/run_autopilot.sh" ]]; then
  echo "ERROR: set SKILL_DIR to the research-team skill directory." >&2
  exit 2
fi
exec bash "${SKILL_DIR}/scripts/bin/run_autopilot.sh" "$@"
