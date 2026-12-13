# project-contracts

Generic scaffold/contracts package for nullius project scaffolds, contract refresh, and project-root/output policy checks.

This package is intentionally narrow:

- one source of truth for scaffold template inventory and rendering,
- one source of truth for `research_notebook.md` -> `research_contract.md` sync,
- one source of truth for immutable main-report registration and structural validation,
- one source of truth for `real_project` root/output policy plus the lower-level internal maintainer-fixture guardrail.

Refresh mode (`ensure_project_scaffold(..., refresh=True)`, surfaced as `nullius init --refresh`) generates missing support guidance and preserves differing existing `AGENTS.md` and `research_guidance.md` bytes and mode. Render a scaffold in a temporary external root and merge changes explicitly to update existing instructions. The scaffold helper never writes the user-owned seed files (`research_plan.md`, `research_notebook.md`, `research_contract.md`, `project_charter.md`, `project_index.md`, `reports/main_research_report_template.md`, `.gitignore`). The public CLI may separately synchronize an existing machine-managed run index without inserting a missing block. It preserves all research notebook bytes, including historical machine blocks.

For research-workflow and notebook-review guidance updates, follow [updating existing project guidance](../../docs/QUICKSTART.md#updating-existing-project-guidance). Render the current template separately, compare the relevant guidance, and merge only the intended changes; preserve existing project and host instructions.

`nullius report-validate` delegates to this package. It checks the current-report
entry, immutable registered hashes, supersession relations, report structure,
human-readable evidence links, authoring-process leakage, and validation
classification. Implementation, input, and environment relations remain separate
fields; same implementation plus same input is replay regardless of environment
and cannot count as independent validation. Scientific sufficiency remains a
reviewer judgment rather than a structural check.

Report metadata, section fields, validation records, current pointers, and
registry rows count only as visible Markdown. Fenced code and ordinary HTML
comments cannot satisfy the contract; standard standalone marker comments only
delimit the authoritative regions. Every required report field occurs exactly
once in its assigned section.

Use single-line Markdown links of the form `[label](target)`, optionally with a
title. Escaped brackets, images, code samples, and hidden text cannot supply
links. Write literal unmatched backticks with a backslash. Keep reference-style
links, raw HTML, and autolinks out of the link fields. Both the human evidence
chain and each validation record need a readable target. Local evidence links
resolve from the report directory to files inside the project. Encode spaces as
`%20` or use `[label](<a file.md>)`. HTTP(S) addresses receive a structural
check only. No network request is made.

Keep the registry inside the section reached by
`project_index.md#main-research-report`. An earlier heading with the same
anchor can send readers to a different section. Each report, including every
superseded one, links back to that section of the project root index. For a
report directly under `reports/`, use
`[Registry](../project_index.md#main-research-report)`. Adjust the relative
path for deeper report directories.

Separate the current pointer list from the registry table with a blank line.
Use the five template columns in order and keep the rows contiguous. Outer
pipes are optional. Write a literal pipe in a label as `\|`. Check the reported
source line for extra or missing columns, even when a renderer hides the extra
cells. Validation reads the index and reports without changing them.

For an existing project created before the main-report contract, `nullius init
--refresh` generates only missing support guidance and does not migrate the user-owned
`project_index.md` or report template. Checkpoint the project, render a current
scaffold in a separate temporary external root with `nullius init --project-root
<temporary-root>`, copy only a missing
`reports/main_research_report_template.md`, and manually merge the temporary
`project_index.md#Main research report` section and empty registry into the
existing index. Never overwrite an existing template or index. Before that merge,
`nullius report-validate` fails closed with `invalid_registry_markers`; after the
empty registry is present it continues to fail with `no_current_report` until a
complete report is registered and selected.

Implementation language is incidental here: scaffold authority lives on the checked-in contracts/templates this package ships, not on a separate Python-branded front door.

Retired provider packages should not regain project-scaffold authority.

All newly generated managed project runs use `artifacts/runs/<run_id>/`; team and draft executor payloads live in `research_team/` beneath that run. Origin stamps bind the parent run. Historical `team/runs/<run_id>/` remains read-only evidence: status, run listing, index links and export retain its original location, stamps, validity rulings and result references. Reads do not migrate or rewrite it, and `init --runtime-only` reconnects without moving evidence. Unreadable historical locations are reported as unavailable without blocking unrelated readable runs. Duplicate IDs are reported as ambiguous; bare-ID reads refuse ambiguity, and new execution cannot reuse any historical ID. Stamping, backfill, staging, execution and resume cannot write historical run payloads. Use a distinct ID under `artifacts/runs/` for new work. The `inventory_run_relocation.py --fixture-root <anonymous-fixture> --source-manifest <hash-manifest>` helper only inventories pinned fixture bytes, references, collisions and unresolved bindings; it has no apply mode. Independent reviewer snapshots omit every run's executor payload and all workspace trees, retain production artifacts, and allow only each member's own declared output prefix. Historical reports/adjudications remain coordinator evidence. `team/LATEST*.md` and `artifacts/LATEST.md` are navigation pointers.

The generic scaffold creates `project_index.md`; the team helper updates only executor-local latest pointers and requires `nullius init` when the root index is missing. Selected-result and derived-block writers share a short path lock, reread their inputs, and make at most three attempts when edits are detected while preserving human bytes, mode and EOL outside their marked region. Arbitrary writers that ignore the lock remain outside its guarantee. Generic run counts do not interpret execution round limits; the Python executor resolver and suffix gate own those settings.

The compact `AGENTS.md` keeps the host-agent research route, recovery and
verification boundaries visible and links to operation-specific sections in
`research_guidance.md`. A scoped answer follows its applicable scientific checks;
project adoption, result registration, accepted notebook folds, report promotion
and milestone closeout retain their full requirements. Both are support
files: missing files can be generated; existing custom content is preserved.
Seed files start with current status and task-specific source selection. Updating
an old project's read order or splitting its custom rules remains an explicit
merge from a separately rendered scaffold, never a blanket template replacement.

The canonical charter records the primary goal, validation goals and non-goals.
The team entry gate reads those fields and preserves the reviewed-status and
configured-profile checks. A KB or additional commitments form is optional.
