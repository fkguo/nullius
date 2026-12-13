# Project MCP transport

`@nullius/project-mcp` connects an MCP client to one external Nullius project. It consumes the existing orchestrator tool dispatcher and CLI; lifecycle state, approvals, planning, execution and verification remain owned by `@nullius/orchestrator`. It does not aggregate provider servers or introduce a scheduler.

Build the workspace, then start the server with an explicit project:

```bash
pnpm -r build
NULLIUS_PROJECT_ROOT=/absolute/research/project node /absolute/nullius/packages/project-mcp/dist/index.js
```

The directory must exist, be outside the development checkout, and not be a parent of it. `NULLIUS_CONTROL_DIR` must be unset. The process uses the bound project as its working directory. The [personal plugin builder](../skills-market/docs/PERSONAL_PLUGIN.md) packages the existing skills and configures this server alongside HEP and idea MCP servers. Configure idea storage separately. Other clients may launch the same standard stdio server; their skill/plugin installation formats differ.

## Tools and project advancement

`project_capabilities` reports the connected runtime, limits, local Poppler availability and separate `sampling` / `sampling_tool_calls` support. The public inventory comes from `src/registry.ts` and a restricted view of the canonical orchestrator registry: eight project tools plus 16 selected `orch_*` operations, for 24 tools.

| Entry | Behavior |
| --- | --- |
| `project_capabilities` | Report all advertised tools, source-reading limits, PDF dependencies and host sampling availability. |
| `project_cli` | Typed init, status, current, notebook review/check, index sync, report validation, result registration, run stamping and decision recording through the canonical CLI. No caller-supplied argv. |
| `project_file_read` | Project-relative file bytes, base64 encoded in chunks up to 64 KiB; whole-file SHA-256, size and next offset. Regular files up to 64 MiB. |
| `project_file_search` | Bounded literal UTF-8 search with source hashes, line/column locations, surrounding lines and explicit scanned/skipped/unavailable coverage. |
| `project_text_read` | Read source lines and Unicode columns with source SHA-256 and hash-bound continuation, including continuation within a long line. |
| `project_document_read` | Extract selected PDF pages through local Poppler and optionally return actual PNG image content. Source hash, page coverage and truncation are explicit; no OCR. |
| `project_file_write` | UTF-8 source, user notebook, input or checker upload up to 1 MiB. `expected_sha256: null` creates a new file; replacing a file requires its current hash. |
| `project_delivery_read` | Read a persistent response for a submitted mutation. |
| Selected `orch_*` | Existing create/status/list, pause/resume/export, approval inspection, policy query, staging, computation, verification, final-conclusion evaluation and sampling-dependent delegation. |

Full `project_cli` initialization defaults to `file` on first use. Omitting the mode on an existing project preserves it. A runtime-only refresh leaves the declaration unchanged. Replaying a creation key returns the original run identity, workflow and status. A delivery ID separately binds the submitted request and its saved response. Reusing one with a different request fails. Inspect an unknown delivery before proceeding.

For direct computation upload, create the matching computation run and stage its inputs there. Preview before execution. A pending approval reserves that run. Local approval of the matching packet is required when A3 is enabled. Resuming a paused approval restores only the request. To leave a stopped native attempt after its child has returned, use the local CLI `nullius abandon --run-id <run_id>` and a fresh ID.

An MCP-only client can initialize a project, upload a method handoff, stage and plan it, execute its manifest, upload and execute a checker, read the actual output, register a result, and refresh project projections. A successful tool response is not proof that a scientific claim is correct. Dependency and import records remain incomplete.

When using `project_file_write`, stage reference data in `artifacts/runs/<run_id>/inputs/`
before execution. Use that run-relative reference path and the original file
digest in verification. After registering the result and obtaining a current
notebook review, upload [one supported notebook statement](../../docs/RUN_STORAGE.md#requesting-a5-review)
as `claim.json` at the project root. Call `orch_run_request_final_conclusions`
with `run_id`, the project-relative `claim` path and a stable `delivery_id`.
Omit `claim` to inspect readiness. Read the response with `project_delivery_read`.
The project transport can request A5 review and list the packet. Only a local operator can resolve it.
For `requires_approval` give the operator the recorded approval ID, packet
path and SHA-256. Check `orch_run_status` again after the decision.

For a recheck, use a fresh delivery ID. Reusing a delivery reads the same
receipt. Inspect both `status` and `subject_status` from
`orch_run_record_verification`. An expectation mismatch is an error.
A valid unexpected failure or block counts immediately. Inspect the error's
`recorded` and `check_run_uri` fields before retrying.
To correct an existing check, supply
`supersedes_check_run_uri` and `supersession_reason` for the same question.
For `project_cli` action `result_set_current`, set `source` to
`<owner-run-id>@<sha256>` when the artifact belongs to another run.

### Author and review the user notebook through MCP

Read `research_notebook.md`, then author its scientific content with
`project_file_write` and the current `expected_sha256`. Result registration and
index refresh leave the notebook unchanged. A stale hash refuses replacement;
managed indexes, generated run outputs and verification receipts remain protected.

Use `project_cli` with `action: "notebook_review"`, `model`, a stable `delivery_id`
and any required `dependencies`. The action invokes the existing full-text
reviewer on the server and returns a durable delivery handle. Poll
`project_delivery_read`; an unavailable configured reviewer remains an explicit
failure. This route does not require MCP sampling and does not create a new review
engine. Resume uses `resume_run_id` and a new delivery ID; replay the old delivery
ID only to retrieve the same recorded response.

`review_timeout_seconds` defaults to 1200 and admits 1–3540 seconds. The outer
`timeout_seconds` retains its 3600-second maximum and defaults to the review
budget plus 60 seconds for intake and receipt publication. An explicitly smaller
outer budget is refused before dispatch. `context_bytes`, `context_tokens`,
`snapshot_bytes`, `max_files` and `max_batches` map to the canonical review budgets;
`dependencies` remain confined to the bound project.

After the review commits, run `project_cli` with `action: "notebook_check"`.
It is read-only and needs no delivery ID. Optional `result_id` or
`structure_only` select diagnostics; formal closeout requires the default
unscoped check and current accepted full-text review. Reviewer input, original
bytes, relevant run states, stale evidence and historical scopes follow the
[same canonical notebook contract](../orchestrator/README.md#human-notebook-integration).

For source inspection and delegation examples, see the [research tools guide](../../docs/RESEARCH_TOOLS.md). Read-only source tools work without sampling. Search coverage describes a bounded scan; zero matches do not establish absence when that scan is incomplete. Pass the returned `next` object to continue text within a line or PDF text within a page using `start_character`. Its Unicode-character position advances only past the content actually returned, and its expected source hash rejects changed files. PDF extraction reads one regular-file snapshot and passes its bytes through stdin to `pdfinfo`, `pdftotext` and, when requested, `pdftoppm`. Missing programs return `unavailable`; absent extracted text does not establish a blank page. Limits are reported by `project_capabilities`, including at most five PDF pages per call, a 32 MiB source, 100,000 returned text characters and 4 MiB per PNG. Image edge length defaults to 1600 and accepts 256–2400 pixels.

The bound root fills `project_root` when omitted. A supplied root must match. Its filesystem identity is checked before calls, detached execution and response commits; replacing or moving the project requires local reconciliation. Run directories must be `artifacts/runs/<run_id>`. Explicit paths and implicit control metadata reject symlinks and traversal. Unreferenced data, environments and provider caches are not recursively inspected. File uploads protect hidden configuration, journals, generated results/receipts, `research_team_config.json` and managed project projections; use canonical commands for those. The research notebook, plan and contract prose remain editable source documents; edits do not grant approval or verify a result. Input/checker uploads are allowed under run `inputs/`, `verification/` (Python/JS source), and `computation/scripts/`, `computation/inputs/`, `computation/manifest.json`. Hash checks coordinate cooperating writers; they are not an OS-level transaction against arbitrary local processes.

For an initialized project, call `project_cli` with `action: "status"` or `orch_run_status` before reading or changing project state, and again after state or ledger changes. These commands refresh the canonical harness anchor. Calls reject a missing, stale or mismatched anchor before new work begins, including detached execution and delegated tool calls. Initial creation is allowed only while the project has no state file. Capabilities, status, delivery polling and exact delivery replays remain available for recovery.

## Long calls and reconnect

Stateful non-sampling tools require a client-generated `delivery_id`. Reuse that ID and identical arguments, including `timeout_seconds`, when reconnecting. `timeout_seconds` accepts 1–3600 and defaults to 300 for other mutations; `notebook_review` defaults to its review budget plus 60 seconds, as described above. A detached supervisor runs the canonical call in a child process, so closing the submitting stdio connection does not terminate a submitted local calculation. The supervisor enforces the deadline independently of synchronous computation by terminating that process group; it does not contain independently detached descendants of trusted scripts.

Delivery uses the existing `RunManifestManager` attempt contract under `artifacts/delegated-runs/project-mcp/`. It records transport inputs/responses, not a second research run or queue. A project lock serializes mutations submitted through this adapter, including file uploads. Other local tools retain their own concurrency rules.

| Delivery state | Client action |
| --- | --- |
| `outcome_unknown` | Poll the same ID. It may still be executing. After a crash/deadline, inspect canonical output locally; never retry under a new ID. |
| `finalizing` | The response has committed; poll until the worker releases the project lock. |
| `committed` | Inspect the original MCP `result`, including `isError`, approval requirements and unavailable/failed statuses. This means delivery completed, not research passed. |
| `not_started` | Preparation ended before dispatch. Resubmitting the same ID/input can finish this first dispatch if no lock remains; an actual crash may require local stale-lock reconciliation first. |

A timeout/crash retains the unknown attempt and execution lock. There is no remote “force retry” or “approve” switch. A local operator must establish that all writers have stopped, inspect canonical state and outputs, and reconcile them before removing `.nullius/project_mcp_execution.lock`. An unknown delivery ID remains non-replayable even after local lock removal. Pause/resume tools change canonical project state; they do not pause an already executing process.

Foreground sampling and file uploads can also leave a lock after process termination. Busy errors expose the lock owner, acquisition PID and creation time; these operations have no transport delivery ID to poll. The PID identifies the lock acquirer, not every possible writer, so an exited PID alone does not authorize removal. Local reconciliation is required before resuming a delegated journal or another write.

Responses larger than 64 KiB are transferred by `project_delivery_read` as `base64-json` chunks (`data`, `offset`, `next_offset`, `total_bytes`, `response_sha256`). Concatenate and hash the bytes before decoding the original MCP result envelope. `result_sha256` separately binds the orchestrator journal's normalized response record. Smaller responses are returned directly as `result`.

## Host capabilities and trust

Sampling-dependent delegation runs in the foreground through the client's MCP sampling callback and a bound, restricted tool loopback. It requires a connected host and uses the existing delegated journal for recovery. Missing sampling returns unavailable. Delegation with tools additionally requires the client's `sampling.tools` capability; basic sampling alone is insufficient and returns `unavailable` for such requests. Callers cannot grant team permissions, inject approval interventions, supply arbitrary executable tool definitions, or call operator approval resolvers. Provider tools remain separate servers. The loopback exposes the permitted control-plane tools and read-only project search/text/PDF tools using canonical schemas; delegated reads recheck project identity and the harness anchor. Sampling carries text only: PDF `include_images: true` returns `unavailable` through this bridge rather than dropping the images. A vision-capable host can call the PDF tool directly.

The primary host agent can use its native tools and bounded delegation for the
[research workflow](../../skills/research-harness/SKILL.md#advance-the-current-question).
This MCP delegation transport does not automatically select a formal
`research-team` cycle or supply its independent-member execution evidence.
Projects that adopt that cycle retain its configured gates and supported runner
requirements. Scoped answers retain result-specific verification; result
registration, notebook folding, report promotion and milestone closeout retain
the full project acceptance requirements.

`orch_run_execute_agent` accepts a structured `team.handoff_payload` and per-assignment payloads. Omission inherits the team context, an object overrides it, and `null` clears it. The nested payload is preserved in the delegated transcript and existing task state. `team.max_parallel` defaults to 4 and accepts 1–16 for parallel or stage-gated execution. Queued assignments stay pending without a session until a slot is available; `timeout_at` is checked again before launch. Queue time consumes that absolute deadline, but this setting does not terminate an already-running external operation. Sequential execution remains one assignment at a time, and failed or blocked outcomes do not grant scientific acceptance.

The file API and tool parameters are project-bound. Uploaded methods and checkers execute as trusted code under the local user's account, using existing Nullius runtime checks. This is **not an OS sandbox**; scripts can access resources available to that user. HEP and idea servers retain their own trust and confirmation contracts. A provider URI or external cache path is not automatically readable through this project's file API.

Local SDK integration tests cover real source files and processes, planning/computation/checker execution, deliberate wrong outputs, result projections and delivery replay. PDF tests use real Poppler when installed; unavailable-dependency cases remain explicit. Model sampling in these tests uses deterministic fixtures. They do not certify host sampling quality, external model authentication, provider network access, ChatGPT Chat/Work connections or Claude-host integration. Those need the actual configured clients. No tunnel, remote app registration, app ID or credentials are created by this package.

## Tests

```bash
pnpm --filter @nullius/project-mcp test
python3 -m pytest packages/skills-market/tests/test_personal_plugin.py packages/skills-market/tests/test_personal_plugin_live.py
```

All newly generated managed project runs use `artifacts/runs/<run_id>/`; team and draft executor payloads live in `research_team/` beneath that run. Origin stamps bind the parent run. Historical `team/runs/<run_id>/` remains read-only evidence: status, run listing, index links and export retain its original location, stamps, validity rulings and result references. Reads do not migrate or rewrite it, and `init --runtime-only` reconnects without moving evidence. Unreadable historical locations are reported as unavailable without blocking unrelated readable runs. Duplicate IDs are reported as ambiguous; bare-ID reads refuse ambiguity, and new execution cannot reuse any historical ID. Stamping, backfill, staging, execution and resume cannot write historical run payloads. Use a distinct ID under `artifacts/runs/` for new work. The `inventory_run_relocation.py --fixture-root <anonymous-fixture> --source-manifest <hash-manifest>` helper only inventories pinned fixture bytes, references, collisions and unresolved bindings; it has no apply mode. Independent reviewer snapshots omit every run's executor payload and all workspace trees, retain production artifacts, and allow only each member's own declared output prefix. Historical reports/adjudications remain coordinator evidence. `team/LATEST*.md` and `artifacts/LATEST.md` are navigation pointers.

The generic scaffold creates `project_index.md`; the team helper updates only executor-local latest pointers and requires `nullius init` when the root index is missing. Selected-result and derived-block writers share a short path lock, reread their inputs, and make at most three attempts when edits are detected while preserving human bytes, mode and EOL outside their marked region. Arbitrary writers that ignore the lock remain outside its guarantee. Generic run counts do not interpret execution round limits; the Python executor resolver and suffix gate own those settings.
