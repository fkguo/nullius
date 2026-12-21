#!/usr/bin/env bash
set -euo pipefail

# Project-local convenience wrapper (keeps commands short and shareable).
#
# Usage:
#   bash scripts/export_paper_bundle.sh --tag M3-r1 --out export [--tex paper/main.tex --bib references.bib]
#   bash scripts/export_paper_bundle.sh --tag M3-r1 --without-project-docs --writer-export paper/export_manifest.json
#   bash scripts/export_paper_bundle.sh --tag M3-r1 --without-project-docs --include reports/stage.md --include paper/main.pdf

SKILL_DIR="${SKILL_DIR:-$(for r in "${CLAUDE_PLUGIN_ROOT:-}" "${CODEX_PLUGIN_ROOT:-}" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${CODEX_HOME:-$HOME/.codex}" "$HOME/.config/opencode" "$HOME/.kimi-code"; do if [ -n "$r" ] && [ -f "$r/skills/research-team/SKILL.md" ]; then echo "$r/skills/research-team"; exit 0; fi; done; root="$(nullius runtime path 2>/dev/null)" && echo "$root/skills/research-team" || true)}"
if [[ -z "${SKILL_DIR}" || ! -f "${SKILL_DIR}/scripts/bin/export_paper_bundle.sh" ]]; then
  echo "ERROR: set SKILL_DIR to the research-team skill directory." >&2
  exit 2
fi
exec bash "${SKILL_DIR}/scripts/bin/export_paper_bundle.sh" "$@"
