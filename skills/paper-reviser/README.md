# paper-reviser (agent skill)

Content-first revision for LaTeX papers: a human-like read-through → line edit →
clean + `latexdiff` + tracked-delivery contract → audit + verification requests.
Missing or failed `latexdiff` prevents full-document tracked delivery. PDF compilation
requires separate verification and remains `not_run` until checked in the paper project.

Designed to be driven by a tool-using agent; the commands below are what the agent
runs, and you can run them yourself for reproducibility and debugging.

## Requirements

- `bash`, `python3`
- Install `latexdiff` for tracked changes. Run the TeX toolchain separately in the paper project to verify compilation.
- For `--run-models`, install `review-swarm`, the selected CLI runner skills, and the
  Codex CLI if deep verification is enabled. Stub mode needs no model runners.

## Quick start

Resolve the skills directory, then smoke-test with no model calls:

```bash
SKILLS_DIR="${SKILLS_DIR:-$(for r in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${CODEX_HOME:-$HOME/.codex}" "$HOME/.config/opencode" "$HOME/.kimi-code"; do [ -d "$r/skills" ] && echo "$r/skills" && break; done || true)}"
python3 "$SKILLS_DIR/paper-reviser/scripts/bin/paper_reviser_edit.py" \
  --in /path/to/draft.tex \
  --out-dir /tmp/paper_reviser_out \
  --stub-models
```

A successful smoke test records `simulation_passed=true`, `converged=false` and
`scientific_review_eligible=false`. For live work set the variables below to
explicitly authorized routes. Choose distinct writer and review models. The
project and user model policies apply to every selected destination.

```bash
python3 "$SKILLS_DIR/paper-reviser/scripts/bin/paper_reviser_edit.py" \
  --in /path/to/draft.tex --out-dir /tmp/paper_reviser_out --run-models \
  --writer-backend "$WRITER_BACKEND" --writer-model "$WRITER_MODEL" \
  --auditor-backend "$AUDITOR_BACKEND" --auditor-model "$AUDITOR_MODEL" \
  --codex-model "$DEEP_MODEL"
```

Then read `verification_requests.md` and the `audit.md` verdict.

## Docs

- `SKILL.md` — full workflow, full-document vs fragment input modes, the verification
  loop, the tracked-delivery contract, and safety/scope notes.

## Repository layout

- `scripts/bin/paper_reviser_edit.py` — main revision entrypoint
- `scripts/bin/build_verification_plan.py` — verification-plan builder
- `scripts/tests/` — unit tests
- `scripts/dev/run_smoke_tests.sh` — local smoke tests
