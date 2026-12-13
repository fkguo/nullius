# @nullius/orchestrator

Reloading an identical completed workflow plan returns the plan without changing its outputs. Use a new ID for different inputs or to replace a past run after switching. Rechecking the current completed workflow with `nullius run` can renew its acceptance without redispatching completed steps.

If authorization or inputs change after a computation step has run, preserve the attempt, reconcile effects and start a fresh run. `resume --force` cannot reopen a terminal computation. An eligible failed computation can retry through the execution entrance while selected. Returning to an earlier gated run after switching requires a new ID. New results record the A3 decision separately in `executor_provenance.approval`. A missing decision on a historical result remains unknown.

The workspace bin launcher is present before build. Run `pnpm -r build` to emit `dist/cli.js` before first use. A direct launcher pointing to the compiled entry remains valid. Idea handoff reads go through `@nullius/idea-engine/handoff`, which exposes identity, schema and committed-promotion checks without campaign write methods.

Generic lifecycle control plane and bounded workflow CLI for the nullius ecosystem. Exposes both:

- the **`nullius` CLI** — stateful front door for external project roots (init — including the `--mode=<engine|file>` execution-mode declaration —, status, workflow-plan, verify, final-conclusions, report-validate, integrity-record, approve, reject, pause, resume, abandon, decision, graph, trace, current, notebook, result, release);
- the **`orch_*` MCP/operator surface** — the canonical operator/tool counterpart of the same control plane, documented in [meta/docs/orchestrator-mcp-tools-spec.md](../../meta/docs/orchestrator-mcp-tools-spec.md).

The [`@nullius/project-mcp`](../project-mcp/README.md) leaf package provides a local
stdio transport bound by `NULLIUS_PROJECT_ROOT`. It delegates to this package's
canonical `handleToolCall` and `runCli`; it does not replace `nullius` or introduce
another lifecycle authority. Its background delivery reuses `RunManifestManager`:
stable `delivery_id` values recover responses, `outcome_unknown` stops for local
reconciliation, and `finalizing` waits for the project lock to be released.
`committed` records a response, including errors or approval requests, rather
than scientific success. Approval resolution remains on the local host; sampling
requires client support and a live foreground connection. See the
[personal-plugin guide](../skills-market/docs/PERSONAL_PLUGIN.md) for local composition.


When a manifest declares packages or external libraries, list the workspace-relative
lock files in `dependencies.lock_files`. Both a dry run and a live launch check
for whole declared names in those files before running any preflight command.
Keep declared inputs outside `logs/` and separate from `execution_status.json`.
Use distinct paths for inputs and outputs. In a single-step computation,
`outputs` and that step's `expected_outputs` both specify required files.
In a multi-step computation, name the producer of each top-level output
by listing the file in exactly one step's `expected_outputs`. Step names and
output paths must remain distinct on case-insensitive filesystems.
The runner checks the locks again against the workspace snapshot before dispatch.
A name in a lock file cannot establish which version was installed or loaded.

Native computation binds an enabled A3 approval to the current manifest, preflight executable and recognized file arguments, scripts, declared input and dependency files, resolved executable bytes, production environment and approval policy. Missing packets, unbound historical approvals and changed inputs require fresh root approval before dispatch; a step-only A3 mismatch fails closed without creating a root request. A requested pause lets the current direct child return, preserves its step evidence and stops the run as paused, including after the last step. Native continuation in place is unsupported: same-run execution and `resume --force` refuse without changing the paused attempt; once the child has returned, use the local command `nullius abandon --run-id <run_id>` to retain the paused evidence and free the project for a new ID. If the pause interrupted a pending approval, `nullius resume` returns to that request only. The original deadline still applies. `execution_status.json` persists one absolute deadline covering preflight, later direct children and local outcome publication; retries keep that deadline, and each child receives the smaller remaining or step limit. Hard CPU, memory and disk constraints are rejected during preparation. These limits do not supervise arbitrary descendants or remote jobs. Canonical state writes compare the caller's read snapshot under a short exclusive lock before appending combined events; stale snapshots refuse, and stale locks require quiescent manual repair. CLI and project transport share canonical external-root admission, including uncreated paths beneath existing symlink ancestors.

For idea-based computation, pass the absolute `handoff_path` to `orch_run_stage_idea`. Supply the matching `project://` reference as `handoff_uri` when available. The server verifies the committed promotion and returns `handoff_sha256`. For a separately reviewed external card without a revision, supply `external_handoff_sha256`, the 64 lower-case hex digits of the reviewed file's SHA-256. Such a card cannot trigger campaign feedback. A digest establishes identity only. Review the evidence and the proposed method before execution.

Supply a separate UTF-8 JSON file outside the run and inside the project. Copy `handoff_sha256` from staging. For example, to compute a second moment from three supplied values, replace the digest below with the staging result.

```json
{
  "handoff_sha256": "sha256:<canonical handoff digest>",
  "files": [{"path":"scripts/moment.py","content":"from pathlib import Path\nx = [1, 2, 3]\nPath('moment.txt').write_text(str(sum(v*v for v in x)/len(x)))\n"}],
  "run_card": {
    "schema_version": 2, "workflow_id": "computation", "title": "Second moment",
    "phases": [{"phase_id":"moment","backend":{"kind":"shell","argv":["python3","scripts/moment.py"],"cwd":".","timeout_seconds":10},"outputs":["moment.txt"]}]
  }
}
```

Give `orch_run_plan_computation` the absolute `method_path` and `method_sha256` (SHA-256 of the exact reviewed file bytes, 64 lower-case hex digits). Keep `idea_card` free of executable extensions. A dry run validates the plan and can write planning files without executing the method. Use `orch_run_execute_manifest` only after any required A3 approval. Changes to the staged inputs, plan, method or scripts invalidate the binding.

Computation completion records execution, not scientific acceptance. Follow-up requests require exactly one declared, produced output named `research_feedback.json`, with a top-level `feedback_signal` of `success`, `weak_signal` or `failure`, from a completed execution. Other JSON outputs do not authorize follow-ups. Without that declaration, `feedback_lowering` is `null`: no finding, evidence-support edge, priority change or writing follow-up is inferred. Current results record `feedback_lowering.basis` as `producer_declaration` and a `declaration_ref` bound to that produced artifact; follow-up execution verifies the binding and current bytes. Explicit producer declarations request work; they are not independently verified evidence. Historical results remain readable, but inferred historical feedback cannot authorize new follow-up execution. Compute memory records execution status without `validation_passed` or a scientific `quality_score`; skill reuse proposals based on repeated completed runs remain pending review and carry no inferred generalization confidence.

## Layer

Stateful control plane. One shared authority for lifecycle state, approvals, bounded execution, verification, proposal decisions, conversational-decision recording (`nullius decision record|pending` append to `.nullius/decisions.jsonl`; `decision list` reads it back; trunk-side `decision land` assigns durable ids), and read models. A new decision first carries a six-character random Crockford-base32 handle drawn from 30 unbiased random bits ($32^6 = 2^{30}$). Candidates that also spell durable `D<n>` ids or collide with local identities are redrawn, so the exact pair-collision probability is context-dependent; with no local reservations it is $1/(2^{30}-90{,}000)\approx 9.314\times 10^{-10}$, slightly above $2^{-30}$. The guarantee is probabilistic, not structural, so merged collisions fail closed. The handle is machine-facing branch identity for local relations, with chronological presentation taken from millisecond-precision `ts`. `--resolves` closes only an earlier open `pending` entry; `--relates` records non-closing context to an earlier readable `decided` or `pending` entry. On replay, an unrecognized persisted relation is ignored and reported under `decision_ledger.unrecognized_relations` while its containing record remains admitted; a legacy or unknown non-blank string `kind` is retained under current `decided` semantics, exposing the original `source_kind` and a `normalized_kinds` diagnostic. Only exact `pending` creates an open item, while an otherwise valid `resolves` on a normalized entry still closes its pending target. After branch tails reach the authoritative trunk, `decision land` atomically assigns the next permanent `D<n>` values in trunk file order, rewrites handle-valued relations, and retains the mapping in each landed entry as `provisional_id`. Existing `D<n>` ledgers remain valid, counted, and resolvable without migration. Duplicate detection stays form-agnostic and fail-closed: `decision list` exits non-zero with offending lines for a repeated current id or a retained provisional id that is not one-to-one, the status receipt carries `decision_ledger.duplicate_ids` and `decision_ledger.ambiguous_provisional_ids`, new relation writes refuse an ambiguous target, and landing changes no bytes until the collision is repaired; normal provisional entries remain visible under `decision_ledger.unlanded_count`. A non-no-op landing refuses a ledger with no write permission bit; its last-moment source check detects edits made while the replacement is prepared, while POSIX provides no portable compare-and-swap rename against a non-cooperating writer. If rename succeeds but parent-directory durability cannot be confirmed, the CLI reports commit status uncertain; inspect with `decision list` using the same project root and rerun `decision land` there. A canonical no-op retry fsyncs the parent directory to confirm the visible entry durably. `nullius report-validate` delegates to `packages/project-contracts` for immutable main-report registration, supersession, human-evidence, and structural validation; it does not decide scientific sufficiency.

Verification records adjacent production snapshots, absolute declared external refs, runtime/checker identity, process evidence, and checker self-reported matching output observations. A recorded pass does not prove that the checker actually read an output, executed a named negative control, or used an independent implementation. Dependency closure is literally incomplete: it is not syscall traced and does not bind installed bytes, dynamic imports, shared libraries, or an isolated image.

`nullius final-conclusions --run-id <id> --claim <path>` requests local A5 review
of one sentence in the current reviewed notebook. The project-relative JSON
file links its requirements to registered results, passing checks, original
references and the matching control logs. Omit `--claim` to inspect readiness.
The project MCP transport can request review. A local operator checks the
packet and records an integrity receipt before approval. `nullius reject <id>`
ends the review while keeping the computation completed. See [A5 review and
evidence retention](../../docs/RUN_STORAGE.md#requesting-a5-review).

The delegated runtime persists each tool attempt before dispatch and classifies it as `not_started`, `outcome_unknown`, or `committed`. Unknown side effects stop for operator reconciliation; committed MCP results replay exactly; permission checks cover the full assistant turn before any transport call; and run-gate approvals remain host/operator authority. Direct and team journals use separate `artifacts/delegated-runs/direct/` and `artifacts/delegated-runs/team/` roots, themselves structurally separate from caller-named root runs. Orchestrator-owned stdio servers use explicit cwd/config/credential inputs, an isolated `HOME`, required-credential preflight, and process-group cleanup on POSIX.

Persisted workflow-plan tool attempts use the same journal under `artifacts/runs/<run_id>/manifest.json`. A transport interruption stops uncertain replay; committed responses can recover state without another dispatch. Pause gates the next step, and canonical run-gate approval must precede retry of an approval-blocked step. Overflow compaction retains original user instructions verbatim and never separates a tool call from its results; older exchanges are dropped whole, and long results in the kept exchanges are cut to marked incomplete excerpts.

Completed workflow execution returns a separate `workflow_acceptance` view. Workflow packages select checks; the control plane executes them with bounded time and captures structured verdicts, exact input hashes and checker identities in immutable per-attempt receipts. Required nonpasses return a nonzero exit code and `ok: false`, while `run_status` continues to describe execution. Read-only status revalidates freshness, and rerunning a completed plan rechecks acceptance without tool redispatch. No declared checks means `not_required`, not scientific approval. See [the literature contract](../literature-workflows/README.md#workflow-evidence-acceptance).

Use `nullius run --retry-incomplete` only after a paper-connection step reports missing lookups with a recovery digest. The command makes one recovery attempt. Plain `run` never starts a new dispatch for that failure. Rechecking a completed workflow writes a new acceptance receipt. `status` shows the latest check, so after supplying a missing file run the check again.

## Binary

Build first, then point your `$PATH` at the workspace CLI:

```bash
pnpm -r build
mkdir -p "$HOME/.local/bin"
ln -sf "$(pwd)/packages/orchestrator/dist/cli.js" "$HOME/.local/bin/nullius"
chmod +x "$HOME/.local/bin/nullius"
export PATH="$HOME/.local/bin:$PATH"
nullius --help
nullius runtime path
```

`nullius runtime path` reports the running installation, and `nullius runtime mcp <server>` starts a registered stdio server. The package registry owns relative entrypoints; the generic CLI owns discovery and configuration validation. Host-private `servers.<server>.env` settings are read from `${XDG_CONFIG_HOME:-$HOME/.config}/nullius/runtime.json`, or an absolute `NULLIUS_RUNTIME_CONFIG`. They override ambient settings. Explicitly missing/invalid configuration fails closed. Project/data roots required by a server must be outside this installation. These installation commands add no research execution or approval authority. After moving a checkout, rebind the PATH entry above; copied skills and plugins need no source-path edits.

A project-local launcher (`./.nullius/bin/nullius`) is also written during `nullius init` so already-initialized research roots can reconnect without the global wrapper. `nullius init --refresh` generates missing support guidance (`AGENTS.md` and `research_guidance.md`) and preserves differing existing instructions byte-for-byte, without backups or scaffold replacement of user-owned seed content. The CLI may synchronize an existing machine-managed run index, without inserting a missing block; it preserves all research notebook bytes. To update existing guidance, render a current scaffold in a separate temporary external root and explicitly merge desired changes. For an existing project that predates the main-report registry, checkpoint it and render a current scaffold in a separate temporary external root; copy only a missing report template and manually merge the `project_index.md#Main research report` section. Refresh never performs that user-owned migration. `report-validate` returns `invalid_registry_markers` before the registry merge and `no_current_report` until a populated current report is registered.

## State and artifacts

`status` includes the same `task_brief` navigation in `resume_context` and
`recovery_context`. Select it with one plain inline `[Task brief](...)` link in the
opening `research_plan.md#Current Status` area, before the next heading. The target
must be Markdown under `artifacts/runs/<run-id>/` without symlink components.
Missing or ambiguous selections remain navigation diagnostics. `restore_argv`
invokes the existing Python helper to return authored scientific state and check
selected source bytes; status itself reports `freshness: unchecked`.
Restoration grants no verification, approval, result adoption or computation
resume authority. It can retain provisional reasoning and locate previously
accepted results that remain current.

Writes to **external project roots only**:

```text
<project_root>/
  .nullius/
    HARNESS              # machine-readable handshake
    state.json
    ledger.jsonl
    decisions.jsonl
    plan.md
    approval_policy.json
    fleet_queue.json     # if fleet features used
    fleet_workers.json   # if fleet features used
  artifacts/
    runs/<run_id>/
      approvals/<approval_id>/
        approval_packet_v1.json
```

Development repo paths are not real project roots — see [AGENTS.md](../../AGENTS.md) §Stable Public Invariants.

A completed computation keeps its ID even if the code is unchanged. Start a
new run for a new calculation. An eligible failed retry archives the earlier
attempt. Interrupted or unstarted steps do not own pre-existing files.
`derivation_warnings` describes incomplete work after a result was committed.
Inspect the named files before rebuilding a proposal. A damaged decision
store must be restored from evidence before recording or applying decisions.

### Execution history and local suggestions

For a managed computation, inspect `learning_summary.execution_history` in
`nullius status --json` or `current_run_learning_summary` in an artifact export.
Each included row identifies the run, attempt, manifest and receipt. A valid
terminal event and matching evidence are required. Two executions with the
same output count twice. Copies, ambiguous origins, withdrawn runs, unresolved
scoped rulings and changed outputs are listed separately. Failed observations
require a recorded process exit and matching step evidence. A timeout before
dispatch, a preflight refusal and a missing receipt are not failed method
trials. Read original files in place for older runs without these bindings.

A tool or package declaration does not establish actual use. A method
signature groups related executions for review. It does not establish
scientific equivalence, adoption or benefit. Suggestions about package
workflows require package declarations, which a generated method manifest
may lack. Two completed executions and a manifest provide three references
and two observations. A negative research signal can accompany successful
execution. A repair with zero uses has no observed success rate.

A decision applies to the exact suggestion reviewed. A different method can
produce a new suggestion. More repetitions alone do not reopen a dismissed
one. If its sources later become invalid, inspect `suppressed_proposals` for
`manual_review_required` and the old proposal ID before reconsidering the
method. An unbound note is retained for manual review only. No proposal
automatically modifies code, applies a repair or changes ranking.

For a native idea campaign, `idea_engine_feedback` reports `queued_local`,
`undeliverable`, `historical_read_only` or `manually_disposed`. No automatic
consumer is active. To record manual handling, leave the original event
intact and write a separate JSON object at its project-relative
`disposition_path`. Copy `event_id`, choose `acknowledged` or `dismissed`
for `disposition`, and include `reviewer`, `note` and the actual `decided_at`
timestamp with a time zone. This receipt records a local action only.

### Verification history

Use `computation_result_v1.verification_refs` to read the current checks.
Compare the index with the latest publication in the project ledger.
`verification_index_error` indicates that the current checks cannot be
established. Preserve both records for inspection. Replacing an index with
an older, internally consistent pass cannot clear a more recent failure.
Each attempt preserves separate evidence. A new `status` applies to one
checker. `subject_status` accounts for all active checks, with failed checks
taking precedence over blocked and passing checks. Correct a check with
`--supersedes-check-run-uri` and `--supersession-reason` on the same surface.
Give revised checkers distinct paths to preserve old references.

`result set-current` verifies current bytes against native execution evidence.
A direct origin event can identify the producing attempt without Git. A manual
result records its file hash without claiming that the calculation was checked.
For native results the producing script and declared workspace inputs are
checked against the pre-spawn record. CLI `--run-dir` must identify the run's
own directory. A custom manifest may reside within that directory.
See [run storage and offline archive checks](../../docs/RUN_STORAGE.md).
For a file owned by another active run, supply `--source <run-id>@<sha256>`.
Both the source and the selected run must have unambiguous, active origins.
Use literal project-relative filenames with `--artifact`. The writer encodes
each filename segment in the Markdown link. A supplied description may
contain one visible link to that same file. Check historical links by opening
the decoded destination and comparing its SHA-256 before repairing a row.

## Build & test

```bash
pnpm -C packages/orchestrator build
pnpm -C packages/orchestrator test
pnpm -C packages/orchestrator test tests/nullius-cli.test.ts   # front-door drift lock
```

## See also

- Root [README.md](../../README.md) — full surface policy, layer model, and external project lifecycle smoke path
- [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) — control plane internals
- [meta/docs/orchestrator-mcp-tools-spec.md](../../meta/docs/orchestrator-mcp-tools-spec.md) — `orch_*` tool inventory (fail-closed drift-locked)

All newly generated managed project runs use `artifacts/runs/<run_id>/`; team and draft executor payloads live in `research_team/` beneath that run. Origin stamps bind the parent run. Historical `team/runs/<run_id>/` remains read-only evidence: status, run listing, index links and export retain its original location, stamps, validity rulings and result references. Reads do not migrate or rewrite it, and `init --runtime-only` reconnects without moving evidence. Unreadable historical locations are reported as unavailable without blocking unrelated readable runs. Duplicate IDs are reported as ambiguous; bare-ID reads refuse ambiguity, and new execution cannot reuse any historical ID. Stamping, backfill, staging, execution and resume cannot write historical run payloads. Use a distinct ID under `artifacts/runs/` for new work. The `inventory_run_relocation.py --fixture-root <anonymous-fixture> --source-manifest <hash-manifest>` helper only inventories pinned fixture bytes, references, collisions and unresolved bindings; it has no apply mode. Independent reviewer snapshots omit every run's executor payload and all workspace trees, retain production artifacts, and allow only each member's own declared output prefix. Historical reports/adjudications remain coordinator evidence. `team/LATEST*.md` and `artifacts/LATEST.md` are navigation pointers.

The generic scaffold creates `project_index.md`; the team helper updates only executor-local latest pointers and requires `nullius init` when the root index is missing. Selected-result and derived-block writers share a short path lock, reread their inputs, and make at most three attempts when edits are detected while preserving human bytes, mode and EOL outside their marked region. Arbitrary writers that ignore the lock remain outside its guarantee. Generic run counts do not interpret execution round limits; the Python executor resolver and suffix gate own those settings.

Existing `PROJECT_INDEX_AUTO` blocks are historical, unmaintained observations; the team helper neither parses nor updates them. Current `RUN_INDEX` navigation and curated result/report registries have separate owners. Do not silently rewrite or delete an old block.

### Human notebook integration

`research_notebook.md` is the user's scientific research notebook. Its structure
serves the reasoning: derivations, observations, useful failed approaches and
open questions belong there, including dated observations when useful. Agent
instructions, operational state and tool logs live in the existing guidance,
plan, index and run artifacts. Ordinary lifecycle commands preserve notebook
bytes. `notebook sync` has been retired; old machine blocks remain readable and
are never refreshed automatically. Optional historical section stamps are
informational, not an acceptance requirement.

`nullius current` and `nullius status --json` expose `notebook.result_links`
(under `traceability` in status): current result artifacts without a direct link
in a human `##` section are reported as `missing_links`; an unreadable notebook
is `unavailable`. Inline and explicit reference links are recognized; recursive
notes, HTML, shortcut references and indented link lines are not scanned. Automatic tables, comments
and code examples cannot supply the link. `linked` establishes navigation only,
not explanation quality, derivation completeness or scientific correctness.
CommonMark parsing excludes raw HTML and code even inside quotes or lists.
Markdown destinations are decoded as URIs; registered artifact filenames remain
literal paths, including any `%` or `?` characters.

At a scientific result fold, rewrite the relevant sections with assumptions,
reasoning, interpretation and limitations, and cite the registered artifact.
This applies in file mode as well as engine mode. The team convergence gate
requires the declared headline in a declared rewritten section. Retired history
remains readable; all current results participate in the final unscoped check.
Run citations report their actual ledger status; no English acknowledgment word
or section-role marker substitutes for scientific review.

Notebook closeout has two separate requirements: structural navigation and a
current full-text content review. Run the review after finishing the notebook:

```bash
nullius notebook review --model <SPEC> [--dependency <project-relative-path> ...] [--timeout-secs <N>] [--json]
nullius notebook check [--result <id>] [--structure-only] [--json]
```

`notebook review` executes a real reviewer through the existing `review-swarm`
launcher. Its default hard timeout is 1200 seconds across at most 64 bounded
calls, with one attempt per call and no automatic reviewer retry. The reviewed input freezes the
complete UTF-8 notebook and required declared
dependencies with SHA-256 digests of their actual bytes. Uncommitted edits are
included; a commit or section version stamp alone cannot establish identity.

The review also freezes the relevant runs' ledger states from its actual source
closure. Reviewers see validity, replacements and recorded reasons. A change to a
referenced run's state makes the earlier review stale; unrelated run events do not.
A failed historical approach may still be discussed and reviewed with its current
state. Reviews without this binding remain readable history and require a fresh
review before current acceptance. Single-call, batched and resumed reviews use
the same requirement.

In the default recursive profile: Valid UTF-8 text remains text regardless of size; ordinary Markdown evidence links are discovered
recursively; explicit `"nullius-navigation"` link titles declare navigation only. Binary or invalid UTF-8 linked files are immutable `opaque_links`
snapshots and hash locators, not read evidence. Every opaque path/hash needs a
specific `opaque_sources` assessment; a required unread source prevents acceptance.
Notebook and explicit dependencies require strict UTF-8 and LF or CRLF endings. Linked text with unsupported bare-CR endings remains pending and prevents acceptance until a supported original is provided.

The complete material is frozen before review. Storage (`--snapshot-bytes`,
default 512 MiB; `--max-files`, default 256) is separate from each request's
`--context-bytes` and configured backend `--context-tokens` window (default
200,000 tokens, with instruction/output reserves). Default request bytes use a
conservative token upper bound. A larger explicit byte packet requires captured
backend token usage when that bound exceeds the window; missing capacity evidence,
observed backend compaction or delivery failure supplies no acceptance.

In that recursive profile, larger materials use original UTF-8 intervals with adjacent original context,
followed by a joint audit receiving the COMPLETE original notebook and text
dependencies. All intervals and the joint audit must be complete and fresh;
selected quotations or summaries cannot replace this original input. The default
execution budget is 1200 seconds and 64 calls (`--timeout-secs`, `--max-batches`),
with one attempt per call and no automatic retry. Shortfalls expose total frozen
material, pending intervals and joint scope, the reason and a resumable command.
An unfinished intake reports discovered material and incomplete dependency
enumeration. `--resume <run-id>` creates a new run, revalidates original receipts
and material identity, retains explicit dependencies and storage budgets, and
never rewrites old evidence. If the full joint input does not fit the backend,
raise an available backend's request budget or leave the review incomplete.
Compaction detection currently uses captured Claude system events; other routes have no equivalent event witness and use the conservative configured byte bound when token usage is absent. The configured token window is a caller constraint, not automatic backend-capability discovery. Only tool mode `none` is accepted. Multiple batches are one semantic review;
they do not establish independent confirmations or a cross-family quorum.

With `--evidence-manifest <project-relative JSON>`, declared evidence uses a different material organization: the complete notebook and every declared primary text original are read, reference candidates remain explicit unread provenance until adjudicated, and the final integration receives the complete notebook plus canonical source-review evidence and byte-checked original excerpts. Every notebook section and primary interval must be covered. Every discovered reference is re-adjudicated; a necessary unread source or additional-context request prevents acceptance. This profile never claims the entire recursive history was read. Real tool-mode-none execution, capacity evidence, freshness and immutable history requirements still apply.


Any change to those bytes makes the previous review stale. Historical reports
remain readable and retain their original input identity.

Canonical verification records reflect the admissibility of the executed review,
including its trace, tool mode and pre/post freshness, rather than PASS alone.
Later edits can make a historically verified review stale. Moving a project leaves
its frozen evidence readable but current execution freshness unavailable; review
again in its new location. A setup failure records the failed attempt and its prior
run, withdraws current acceptance, and reports unavailable. Reviewed text requires
LF or CRLF line endings; bare CR is refused.
A review is admitted when its immutable start record is durably stored. That
record blocks reuse of the prior review even if control-pointer writes fail.
Failure before durable admission produces no new review verdict.
Start records are published atomically; a malformed managed start makes current
admission unavailable. Concurrent writers preserve their separate execution
histories and clear only their own pending marker under the shared control lock.
Admission order is recorded under that lock. Only the latest admitted review
can publish current acceptance or failure; an older execution finishing later
cannot replace a newer rejection or bypass an unavailable later attempt.

The reviewer reads the entire notebook and records coverage for every section,
with source anchors and reasons addressing derivation completeness, logical
consistency, notation, definitions, assumptions, and conventions. Partial
reading, unavailable dependencies, failed execution, invalid output, or stale
inputs cannot satisfy this requirement. Links, automatic tables, formula counts,
completed checklists, and the writer's own assessment cannot supply a content
verdict. The reviewer receives the frozen material and review question without
an expected verdict or the writer's initial judgment.

`notebook check` is read-only and returns `structure` (the `result_links` report)
and `content_review` separately. Default unscoped exit 0 requires both structural
success and an accepted full-text review of the current notebook and dependencies. Exit 1
means acceptance is incomplete, including invalid review evidence; exit 2 means
invalid command/setup input or unavailable execution/runtime.
`--result` narrows only the structural result-link scope: content review always
covers the entire notebook, and scoped success reports `diagnostic_passed`.
Diagnostic success can return exit 0; it does not establish whole-project closeout.
Default structural acceptance requires a present, valid result registry. Registry
validation covers every row, including superseded rows; only current rows create
the human-link obligation. An absent or defective registry is unavailable and
must be repaired before closeout. Ordinary state and history remain readable.
`--structure-only` checks navigation alone, so its
exit 0 does not establish notebook closeout, even when there are no adopted
results. The same current-version contract applies in file and engine mode.

Converged folds invoke the same unscoped `nullius notebook check --json` required
for final file closeout. `none` declarations and a missing launcher grant no
exception. `--result` is a scoped structural diagnostic; it cannot substitute for
the full default check, whose structural scope includes every current result.

`nullius current` and `nullius status --json` expose `notebook.content_review`
without launching a reviewer or blocking ordinary state and historical reads.
Review evidence uses the existing verification subject, check-run, verdict,
coverage, and `ArtifactRef` contracts. This is a supporting semantic check, not
decisive computation validation or proof of scientific truth. A single reviewer
also leaves explicit limits on model, method, and input independence; load-bearing
claims still need their applicable derivation, numerical, and source checks.

Capacity evidence requires an adjacent runtime observation of the actual successful invocation, including requests that fit the conservative byte bound. The local runtime binds the complete original request, actual report locator, working directory and captured bytes using its host authority; recalculating project artifact hashes cannot create that observation. Verification trusts the runtime and owning OS account, and does not authenticate provider truth or scientific correctness. Historical unsigned records remain readable, but cannot supply new capacity acceptance; they are never retrospectively signed.

Interrupted notebook reviews resume in a fresh run from immutable intake and batch checkpoints, retaining original bytes and rechecking current material. Only completed, fresh, runtime-observed primary interval receipts can be reused; the selected profile’s final audit is always executed again. Missing closure, stale sources or incomplete operations remain unavailable or incomplete. Member reproduction evidence requires an authenticated actual producer episode and the complete source/data inputs bound to the executed command; declared inputs and bounded static discovery do not prove arbitrary filesystem activity.

Runtime observations bind the actual report location, so copying signed capture bytes cannot authenticate a new invocation elsewhere. Member episodes freeze every observed file into durable original storage before publication; successful workspace cleanup preserves subsequent verification. Records lacking these bindings remain readable and unavailable for new acceptance.

Member origin trusts the configured runner and owning host runtime: the complete runner bytes are recorded, but no runner allowlist or provider attestation is claimed. Offline or injected host execution establishes a local process/callable observation; actual provider capacity evidence requires the corresponding CLI capture. For an eligible full-access candidate, the canonical team cycle performs one fresh source assessment at final convergence with the configured assessor request/execution budgets. Postflight retains structural and isolation checks. The final consumer accepts only its current checker subprocess stdout and exit status, never a stored diagnostic verdict; each later eligible convergence check executes a fresh assessor again.

The owning account can read the authority key, including code executed by a member under that account; this authenticates against non-executing artifact tampering, not hostile same-account code. No OS sandbox or provider attestation is supplied.

The configured token window is frozen before the original reviewer subprocess starts and bound into its authenticated runtime observation. Changing historical window metadata cannot admit that receipt. Older observations without this policy remain readable and require a fresh execution for capacity acceptance.

Unmarked local directory links leave notebook dependency closure pending and prevent acceptance. A pure navigation link may use the Markdown title `"nullius-navigation"`: its local target must exist, but its content is not frozen or followed unless also linked as evidence or explicitly supplied with `--dependency`. The declaration stays visible in the complete original text and review inventory; a required unread source still prevents acceptance. The complete-original joint audit requires exact substantive original-byte anchors for every interval; a reasoning checkbox alone cannot supply coverage.

Research output preservation, path classification, read-only inventory, commit checks and automatic origin-snapshot admission are described in [Research output storage](../../docs/RUN_STORAGE.md). Project evidence and recovery history stay in place. Optional scratch cleanup applies to finished directories outside repositories.

`status.resume_context.read_order` gives `AGENTS.md`, `research_plan.md` and
`project_index.md` first. `context_selection` preserves applicable constraints
and complete-original verification; `recommended_files` lists source candidates.

Project instructions guide the primary host agent through the current question,
original sources, derivation or computation, useful bounded delegation,
result-specific checks, an answer within scope and continuation. Use the formal
`research-team` cycle when the project adopts it. A scoped answer grants no
project adoption, result registration, notebook fold, report promotion or
milestone closeout; those operations retain their full existing gates. Host tools
and compaction retain execution control. The
optional [task brief](../../skills/research-harness/references/task-context.md)
only binds authored context to selected bytes, without changing lifecycle,
approval or notebook-review acceptance semantics.
