# review-swarm (agent skill)

Runs multi-backend review loops with report validation, input freshness checks
and explicit verdict aggregation. Choose reviewers with evidenced model-family diversity and
separately verify method and input independence. Same-family reviews normally
run natively in-host; the launcher aggregates only the reviewers it executes
(see the host-aware execution notes in `SKILL.md`).

Designed to be driven by a tool-using agent; the commands below are what the agent
runs, and you can run them yourself for reproducibility and debugging.

## Requirements

- `python3` — the launcher; Claude and Kimi process supervision requires Python 3.10 or newer
- Runner skills for whichever backends you use, with their CLIs on `PATH`:
  - `claude-cli-runner` (for `claude/...` models)
  - `gemini-cli-runner` (for `gemini/...` models)
  - `codex-cli-runner` (for `codex/...` models)
  - `kimi-cli-runner` (for `kimi/...` models)
  - `opencode-cli-runner` (for the OpenCode backend)

## Quick start

Check the user and project rosters and [model selection](references/model-selection.md)
before dispatch. Set `REVIEW_FAMILY` to a permitted family name. Project settings
cannot override a user-disabled family. Pass `--host-family FAMILY` to exclude a
matching host route.

One reviewer can assess an internal change alongside local tests. Result-bearing,
public-facing and irreversible artifacts warrant a second seat. Prefer another
family where available. Follow [review scope](references/review-scope.md) when a
degraded single-family panel is permitted. For a blind recomputation, enforce
[isolation](references/reviewer-isolation.md) around the raw inputs and previously
verified upstream dependencies, withholding the answer until comparison.

```bash
python3 scripts/bin/review_one.py \
  --model "family:${REVIEW_FAMILY:?}" --use-project-config \
  --artifact /path/to/notes.md \
  --role correctness
```

For source-fidelity work, supply the primary source and explicitly declare the
correction-chain status. If a correction exists, include its exact text as a
separate input:

```bash
python3 scripts/bin/review_one.py \
  --model "family:${REVIEW_FAMILY:?}" --use-project-config \
  --artifact /path/to/extraction_note.md \
  --source /path/to/primary_source.tex \
  --source-text-origin direct-original-text \
  --correction-status checked-corrections-included \
  --correction-source /path/to/erratum.tex \
  --correction-search-evidence /path/to/correction_search_record.md \
  --role source-fidelity
```

Before that candidate-visible comparison, create a structurally
candidate-withheld extraction:

```bash
python3 scripts/bin/review_one.py \
  --model "family:${REVIEW_FAMILY:?}" --use-project-config \
  --extraction-request /path/to/neutral_questions.md \
  --source /path/to/visually_transcribed_source.txt \
  --source-text-origin visually-verified-transcription \
  --source-provenance-evidence /path/to/page_crop_check.md \
  --correction-status checked-none-found \
  --correction-search-evidence /path/to/correction_search_record.md \
  --role source-extraction
```

`source-extraction` rejects candidate artifacts, diffs, and additional context.
The reviewer must still reject a request that itself leaks an expected answer.
Both source roles also require `--source-text-origin`. A visual transcription of
a PDF or scan requires a separate `--source-provenance-evidence` record; its
presence and hash are enforced, while its scientific accuracy remains a reviewer
responsibility.

For a panel, set `REVIEW_MODELS` to a comma-separated list of authorized
`family:<name>` selectors from the active roster. Provide the actual evidence in
the review packet or through authorized access. Repeat `--review-target` to
track the current bytes of each source file without adding it to the prompt.

```bash
python3 scripts/bin/run_multi_task.py \
  --out-dir /path/to/review \
  --system /path/to/reviewer_system.md \
  --prompt /path/to/packet.md \
  --review-target /path/to/artifact \
  --models "${REVIEW_MODELS:?}" \
  --check-review-contract --check-convergence
```

Use a fresh `--out-dir`. In `meta.json`, `converged` requires an eligible report
from every requested seat, at least two seats, the configured family quorum and
unanimous positive verdicts. Unanimous rejection records agreement without
convergence. Word overlap is diagnostic. Review approval leaves scientific
acceptance to the evidence checks in [SKILL.md](SKILL.md).

Before relying on a verdict, rerun the [freshness check](references/gate-loop-and-freshness.md).
A panel without declared target files reports `target_status: UNTRACKED`, even
if its prompts are unchanged. Stale or unverifiable inputs invalidate current
review credit while preserving the original reports.

There is no implicit hard review deadline. `--expected-secs` is a soft estimate;
`--timeout-secs` retains its explicit hard-cap meaning across phases/retries/fallback.
`--claude-live-capture` enables durable Claude events and partial text. Inactivity
termination is opt-in, requires observable advancing content plus a further grace
check, and cannot be inferred from silent buffered output. Partial text never supplies
a completed review seat.

Model route, requested/resolved arguments and reported identity are separate.
Unmatched family evidence stays unknown. Completed contract-valid eligible families
supply quorum; roster availability does not. Method and input independence require
separate evidence even when model-family evidence is present.

## Docs

- `SKILL.md` — canonical entrypoint, host-aware execution, the single-reviewer
  entry, backend/model selection, fallback, verdicts, and the opt-in
  two-phase review protocol.

## Repository layout

- `scripts/bin/run_multi_task.py` — canonical multi-reviewer entrypoint
- `scripts/bin/review_one.py` — one-command single-reviewer entry (advisory)
- `templates/` — reviewer role system prompts + the user-packet skeleton
- `scripts/bin/review_contract.py`, `scripts/bin/check_review_output_contract.py` — review-contract checks
- `scripts/bin/smoke_run_multi_task_real.py` — real-backend smoke runner
- `tests/` — runner and contract tests
