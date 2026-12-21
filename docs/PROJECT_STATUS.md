# Project Status Report (front-door rebaseline)

**Date**: 2026-12-15
**Status**: Active local-first, evidence-first harness for agent-assisted research (one pnpm workspace)
**Root framing**: Domain-neutral substrate + control plane; HEP is the current most mature provider family, not the root identity

---


Native computation binds an enabled A3 approval to the current manifest, preflight executable and recognized file arguments, scripts, declared input and dependency files, resolved executable bytes, production environment and approval policy. Missing packets, unbound historical approvals and changed inputs require fresh root approval before dispatch; a step-only A3 mismatch fails closed without creating a root request. A requested pause lets the current direct child return, preserves its step evidence and stops the run as paused, including after the last step. Native continuation in place is unsupported: same-run execution and `resume --force` refuse without changing the paused attempt; once the child has returned, use the local command `nullius abandon --run-id <run_id>` to retain the paused evidence and free the project for a new ID. If the pause interrupted a pending approval, `nullius resume` returns to that request only. The original deadline still applies. `execution_status.json` persists one absolute deadline covering preflight, later direct children and local outcome publication; retries keep that deadline, and each child receives the smaller remaining or step limit. Hard CPU, memory and disk constraints are rejected during preparation. These limits do not supervise arbitrary descendants or remote jobs. Canonical state writes compare the caller's read snapshot under a short exclusive lock before appending combined events; stale snapshots refuse, and stale locks require quiescent manual repair. CLI and project transport share canonical external-root admission, including uncreated paths beneath existing symlink ancestors.

Fresh workspace links in `hep-mcp` and `project-mcp` require a completed build. Check both with `node --test scripts/tests/workspace-commands.test.mjs`. `agent-arxiv` is reserved and has no test suite.

## QA snapshot

Current version: **0.7.1**. Research continuity
uses the existing task brief and status front door; the main host agent advances
the current question with native tools, useful bounded delegation and the
applicable scientific checks, then answers within scope and records the next step.
Formal team cycles apply when adopted by the project. Scoped answers and read-only
restoration do not adopt results or clear approvals. Eligible
full-access team convergence executes one fresh source assessment rather than
repeating it in postflight. Result-specific scientific verification and the full
gates for project adoption, notebook folding, report promotion and milestone
closeout remain required. The regression tests cover these mechanisms; they do not measure
end-to-end research quality or establish parity with a model product. The release
baseline below remains historical.

Research file continuity now separates explicitly declared notebook navigation
from scientific dependencies, while preserving full original-text review and
recursive evidence freshness. Writing belongs to the host agent; obsolete
first-match composition, keyword evidence verdicts and ambiguous math rewrites
are removed. The existing paper-bundle helper preserves relative layouts and
collects referenced local material, including across runs. Requested compilation
must actually produce a current PDF; failed builds cannot advertise an older PDF.
These are file/workflow guarantees, not proof of scientific correctness or a
complete runtime import closure. A5 decisions cover the declared evidence.

Engineering review evaluates responsibilities, dependencies and executable
checks for the affected behavior. File sizes and their changes are review
context with no acceptance threshold. Code-health diagnostics reject unreadable
inputs and invalid change selection; actual type-escape and swallowed-error
checks remain blocking. These engineering rules serve scientific correctness,
reliability, quality and efficiency without replacing scientific verification.

- Closeout baseline: the 0.6.0 release candidate (`main` at `427f5f4e` plus the release branch)
- `pnpm -r build` ✅
- `pnpm -r test` ✅ (13 packages with real tests — `agent-arxiv`, whose `test` script is a no-tests placeholder, is not counted; orchestrator 1525 passed + 10 skipped, hep-mcp 664 + 4 skipped, shared 565, project-mcp 31)
- `pnpm -r lint` ✅
- all 27 `scripts/check-*.mjs` locks ✅ (the 20 `pnpm check:*` entries plus the CI-only scripts; package-freshness runs inside the hep-mcp build)
- CI pytest groups (project-contracts, research-team, idea-posterior, citation-triangulation, figure-hygiene, idea-generation, literature-to-package, research-harness, review-swarm) ✅
- `pnpm --filter @nullius/hep-mcp docs:tool-counts:check` ✅
- `standard=47`, `full=51` (tool counts are kept in sync with the live registry by `docs:tool-counts:sync`, not frozen at the baseline above)
- `HEP_ENABLE_ZOTERO=0` → `standard=38`, `full=42`

## Local installation and personal plugin

The [`project-mcp`](../packages/project-mcp/README.md) leaf adapter binds one
external project through `NULLIUS_PROJECT_ROOT` and reuses canonical
`handleToolCall` / `runCli`. Its 16 selected `orch_*` operations plus eight project
tools expose 24 tools. The [personal plugin](../packages/skills-market/docs/PERSONAL_PLUGIN.md)
combines project 24, default HEP 47, and idea 6: 77 unique tool names; the live
plugin check compares them against the real local stdio servers. Runtime configuration is host-private; generated
plugin manifests and ordinary copy-install metadata do not record source-machine
paths. Copied skill helpers discover the current runtime through an explicit
workspace, a source ancestor, or `nullius runtime path`. Project and idea require
an external project; HEP also supports standalone use. Real computation checks cover both checked-result
registration and rejection after production-output corruption.

The callable [research tools](RESEARCH_TOOLS.md) add bounded literal UTF-8 search
with source hashes, line locations and scan coverage; source-line reading with
hash-bound continuation; and PDF page text plus optional real MCP PNG image
content through installed Poppler. PDF continuation uses page and Unicode
character positions tied to the source hash. There is no OCR, and incomplete
search or extraction does not establish complete reading. Delegates can call
the read-only tools when the client supplies `sampling.tools`; basic sampling
alone does not supply a tool loop. Images remain direct-host requests because
the portable sampling bridge carries text. Structured task payloads are retained
in existing team state. Parallel and stage-gated work defaults to four active
assignments, configurable from one to sixteen; queued work remains pending and
its deadline is checked before launch. This does not kill active external jobs.

Focused local tests exercise source identity, coverage, real Poppler output when
installed, SDK transport and bounded team execution. Model responses are
deterministic fixtures; these checks do not establish model-quality parity or
prove that a particular external host has been connected.

Delivery uses `RunManifestManager`, not another queue or research-state authority.
Background mutations require a stable `delivery_id`; unknown outcomes need local
reconciliation, `finalizing` waits for lock release, and `committed` confirms only
the stored transport response. Approval resolution remains local, and sampling
requires client support plus a live foreground connection. Project-file bounds
do not constitute an OS sandbox for local scripts. ChatGPT Chat/Work and Claude-host
connections remain untested; any required tunnel and app ID await user configuration.
This is a local build and validation result, not an installed marketplace release.

## What is live today

- **Main generic lifecycle + native TS computation + workflow-plan entrypoint**: `nullius` CLI for external project roots and `.nullius/` state
- **Canonical generic MCP/operator counterpart**: public `orch_*` control-plane surface documented in `meta/docs/orchestrator-mcp-tools-spec.md` (no separate monolithic root MCP server binary yet)
- **Generic control plane**: `nullius` / `orch_*` are the generic stateful control plane for run state, bounded execution, verification, proposal lifecycle, and read-model visibility
- **Agent project harness skill**: `research-harness` guides the host's primary agent through investigation, useful bounded delegation, verification, scoped answers and continuation in external projects. It selects existing capabilities and routes a project-adopted formal independent-member cycle to `research-team`; lifecycle authority remains with `nullius`. Its `run_storage.py` keeps bulk run outputs (5 MiB or more by default) out of git history behind a tracked hash manifest and a content store shared by all worktrees (`stow` / `verify` / `materialize`), and lists bulk files about to be committed (`check --staged`).
- **MCP notebook workflow**: the existing `project_file_write` permits hash-checked edits of the user notebook. Typed `project_cli` actions `notebook_review` and `notebook_check` invoke the canonical reviewer/check; review retains durable delivery and budget/resume controls, while check is read-only. Managed index and generated receipt protections remain.
- **User notebook ownership**: the scaffold contains only scientific sections and prompts. Host agents author the user's notes; lifecycle commands never refresh notebook state blocks. `notebook sync`, paragraph-order judgments, English acknowledgment tokens and mandatory section version stamps are retired. Historical blocks and annotations remain readable; run citations expose objective ledger status, while full scientific review evaluates their meaning.
- **Human notebook closeout**: `notebook.result_links` remains structural navigation; `notebook.content_review` exposes a real, current full-text reviewer report. `nullius notebook review --model <authorized-model-spec>` freezes the complete UTF-8 notebook and required declared dependencies by byte SHA-256, including uncommitted edits; execution has a default hard 1200-second budget, up to 64 calls and one attempt per call without automatic retry. `nullius notebook check` reports structure and content separately and requires structural success plus current accepted review in file and engine mode. `--result` scopes only links; `--structure-only` establishes navigation alone. Missing, partial, failed, unavailable, invalid or stale review does not pass. Historical reports remain readable and status/current do not launch reviewers. Semantic acceptance, even with complete source-anchored section coverage, does not prove scientific truth or replace claim-specific validation.
- **Notebook material capacity**: In the default recursive profile: Valid UTF-8 text remains text regardless of size; Ordinary Markdown evidence links are discovered recursively; explicit `"nullius-navigation"` link titles declare navigation only. Binary or invalid UTF-8 linked files are immutable `opaque_links` snapshots and hash locators, not read evidence. Every opaque path/hash needs a specific `opaque_sources` assessment; a required unread source prevents acceptance. Notebook and explicit dependencies require strict UTF-8 and LF or CRLF endings.  The complete material is frozen before review. Storage (`--snapshot-bytes`, default 512 MiB; `--max-files`, default 256) is separate from each request's `--context-bytes` and configured backend `--context-tokens` window (default 200,000 tokens, with instruction/output reserves). Default request bytes use a conservative token upper bound. A larger explicit byte packet requires captured backend token usage when that bound exceeds the window; missing capacity evidence, observed backend compaction or delivery failure supplies no acceptance.  In that recursive profile, larger materials use original UTF-8 intervals with adjacent original context, followed by a joint audit receiving the COMPLETE original notebook and text dependencies. All intervals and the joint audit must be complete and fresh; selected quotations or summaries cannot replace this original input. The default execution budget is 1200 seconds and 64 calls (`--timeout-secs`, `--max-batches`), with one attempt per call and no automatic retry. Shortfalls expose total frozen material, pending intervals and joint scope, the reason and a resumable command. An unfinished intake reports discovered material and incomplete dependency enumeration. `--resume <run-id>` creates a new run, revalidates original receipts and material identity, retains explicit dependencies and storage budgets, and never rewrites old evidence. If the full joint input does not fit the backend, raise an available backend's request budget or leave the review incomplete. Only tool mode `none` is accepted. Multiple batches are one semantic review; they do not establish independent confirmations or a cross-family quorum.


With `--evidence-manifest <project-relative JSON>`, declared evidence uses a different material organization: the complete notebook and every declared primary text original are read, reference candidates remain explicit unread provenance until adjudicated, and the final integration receives the complete notebook plus canonical source-review evidence and byte-checked original excerpts. Every notebook section and primary interval must be covered. Every discovered reference is re-adjudicated; a necessary unread source or additional-context request prevents acceptance. This profile never claims the entire recursive history was read. Real tool-mode-none execution, capacity evidence, freshness and immutable history requirements still apply.

- **Final notebook check scope**: converged folds and final file closeout both invoke unscoped `nullius notebook check --json`; `none` declarations and missing launchers grant no exception. `--result` is a scoped structural diagnostic and cannot replace the full default check over every current result.
- **Main research report contract**: `packages/project-contracts` owns the reusable domain-neutral report template, immutable hash registry, current-entry and supersession rules, human-readable evidence requirements, and independent-validation structure. `nullius report-validate` is the public structural check; scientific sufficiency remains reviewer-gated.
- **Runtime project handshake**: `nullius init` writes `.nullius/HARNESS`, a machine-readable signal that requires agents to obtain an `nullius status --json` receipt before new work, milestone execution, closeout, or handoff.
- **Generic writing/review staging MCP front door**: `orch_run_stage_content` stages post-retrieval writing/review artifacts into an existing run directory; HEP has no staging tool of its own
- **Generic follow-up continuation MCP front door**: `orch_run_progress_followups` advances exactly one computation-generated follow-up task through the generic delegated runtime surface; delegated `idea` and `literature` feedback are now live alongside the writer/reviewer path
- **Durable delegated-runtime dispatch**: every model-requested tool is observed before dispatch and transitions through `not_started`, `outcome_unknown`, or `committed`; committed MCP results are replayed exactly, unknown outcomes stop for operator reconciliation, whole-turn permission checks precede transport, and run-gate approvals remain rooted in canonical lifecycle state rather than team-local approval metadata. Direct and team journals live under separate `artifacts/delegated-runs/direct/` and `artifacts/delegated-runs/team/` roots, themselves separate from caller-named root runs.
- **Controlled MCP execution world**: orchestrator-owned stdio servers receive an isolated `HOME`, explicit cwd/config/credential maps, optional fail-before-spawn required-credential declarations, and a narrow ambient baseline; POSIX process groups are terminated on initialization failure, unexpected parent exit, request timeout, and close, reconnect attempts are lifetime-bounded, and timeout permanently invalidates the client
- **Runtime decisive verification front door**: `orch_run_record_verification` / `nullius verify` require an explicit checker path plus a bare Python-or-Node runtime token. Nullius resolves and hashes the canonical native executable, runs the checker without a shell under a runtime environment allowlist, captures stdout/stderr independently, requires a request-hash-bound `validation_checker_verdict_v1`, and then materializes `validation_chain_binding_v1` plus refreshed typed verification refs. Each production step carries adjacent pre/post snapshots of workspace bytes, declared lock evidence, absolute content-addressed external dependencies, outputs, runtime identity, and logs. Output observations and negative-control results are checker self-reports: a recorded `passed` status does not prove that the checker actually opened an output or executed the control. The recorded closure is literally `incomplete_declared_and_locked_not_syscall_traced`; installed bytes, dynamic imports, shared libraries, and an isolated image are not bound.
- **A5 review**. `nullius final-conclusions --run-id <id> --claim <path>` and `orch_run_request_final_conclusions` can request review of one sentence in the current reviewed notebook. The project-relative JSON file binds its requirements to registered outputs, same-run references and control logs. The current run must be completed with exactly one verified subject and all active decisive checks passing. Dependency and import records remain incomplete.
- **Local decision**. The project MCP transport can request review. A local operator inspects the packet, records actual checks with `nullius integrity-record` and verifies the returned run, approval ID and packet SHA-256. A5 requires a matching integrity receipt even when generic receipt verification is disabled. `nullius approve <id>` rechecks the evidence and records the statement. `nullius reject <id>` ends the review and keeps the completed computation. See [A5 review](RUN_STORAGE.md#requesting-a5-review).
- **Decision status**. `orch_run_status` and `orch_run_export` distinguish `current`, `stale` and `historical` in `final_conclusions.current_acceptance`. Only current decisions yield a partial research outcome projection. Approval does not publish a result or trigger learning.
- **Local suggestions**. `nullius proposal-decision` and `orch_run_record_proposal_decision` record an opinion about the current suggestion. The execution history and original supporting attempts determine whether it remains current. Duplicate suppression is a local preference. A withdrawn source calls for manual review. Computation feedback stays local and has no automatic consumer. See [execution history](../packages/orchestrator/README.md#execution-history-and-local-suggestions).
- **Execution-mode + conversational-decision seam**: `nullius init --mode=<engine|file>` declares where project truth lives (engine run/approve lifecycle vs file surfaces with an idle `run_status`), surfaced as `execution_mode` in the status receipt; `nullius decision record` / `decision pending` append human decisions made in conversation to `.nullius/decisions.jsonl`, `decision list` reads them back, and trunk-side `decision land` folds provisional branch handles into durable `D<n>` ids while rewriting both closing `resolves` and non-closing `relates` links. `resolves` closes only an earlier open `pending` item; `relates` may point to an earlier readable `decided` or `pending` entry without changing open counts. Malformed persisted links are reported under `decision_ledger.unrecognized_relations` without voiding their records, and legacy/unknown string kinds are retained under current `decided` semantics with `source_kind` plus `normalized_kinds`; only exact `pending` creates an open item, while a normalized entry's otherwise valid `resolves` still closes its pending target. Open questions stay counted in every receipt (oldest ten by `ts`, remainder via `decision list`) until resolved; existing `D<n>` ledgers remain valid without migration, unlanded entries are counted under `decision_ledger.unlanded_count`, duplicate current ids remain fail-closed under `decision_ledger.duplicate_ids`, and non-one-to-one retained mappings remain fail-closed under `decision_ledger.ambiguous_provisional_ids`. An undeclared project whose engine state stays frozen while dated run evidence accumulates gets a diagnostic-only drift hint, and declared file-mode drops the `RECOVERY_PLAN_FOCUS_UNAVAILABLE` reconnect noise — no new run/approve lifecycle gate
- **Project recent digest seam**: `orch_run_status` / `orch_run_export` now also surface a thin project-level `project_recent_digest` with recent runs, the latest readable `final_conclusions_v1`, the latest repair/skill/optimize/innovate proposals, and the latest active team summary without widening `orch_run_list`
- **Project surface drift seam**: `orch_run_status` / `orch_run_export` now also surface a diagnostic-only `project_surface_drift` block for stale legacy scaffold files, optional host-surface guidance noise, stale `research_plan.md` `Last updated` dates, and artifact run directories that lack a minimal recovery manifest/summary; it warns without rewriting external project roots
- **Plan view fallback seam**: `nullius status` / `orch_run_status` now rebuild the plan view from `state.json#/plan` when derived `.nullius/plan.md` is missing or stale, instead of surfacing an empty/zeroed plan to agents
- **Resume / recovery seam**: `orch_run_status` / `orch_run_export` now surface the legacy-stable `resume_context`, the richer `recovery_context`, `current_run_workflow_outputs`, `current_run_workflow_outputs_source`, and `legacy_workflow_projection`; when durable workflow outputs are missing for an older run, they rebuild a best-effort legacy projection from ledger/artifact conventions, and `nullius init` also writes `.nullius/bin/nullius` so reconnecting agents in external projects can still execute the canonical `nullius status --json` front door even when the command is not on `PATH`
- **Execution and scientific feedback**: Completed or failed executions do not imply a scientific finding or queue decision. Follow-up requests require exactly one declared, produced `research_feedback.json` with a top-level `feedback_signal` of `success`, `weak_signal` or `failure`, from a completed execution. Otherwise `feedback_lowering` is `null`; arbitrary JSON outputs and historical inferred feedback cannot authorize new execution. Current follow-up execution requires `basis: producer_declaration` and a `declaration_ref` bound to the produced artifact and current bytes. Declared follow-ups remain requests for review. Compute memory carries execution status without scientific quality or validation labels, and reuse proposals do not claim generalization confidence.
- **Single-user compute capability truth**: `orch_run_stage_idea` -> `orch_run_plan_computation` -> `orch_run_execute_manifest` is now the canonical generic lifecycle for staged compute execution; executable planning requires separate `method_path` and `method_sha256` for a reviewed file binding `handoff_sha256`, `files` and `run_card`; missing methods are refused before executable artifacts or completion records are produced
- **Recommended public stateful literature workflow entrypoint**: `nullius workflow-plan` (requires an initialized external project root; resolves recipes directly via `@nullius/literature-workflows`; persists `.nullius/state.json#/plan` and derives `.nullius/plan.md`)
- **Lightweight research brainstorm harness**: `nullius workflow-plan --recipe research_brainstorm --run-id 20260502-m0-r001-topic-r1 --topic "<topic>"` persists a planning-only brainstorm-to-`next_contract` handoff without invoking host-native thinking process, idea-engine, full research-team, broad retrieval, memory graph expansion, or a new root front door
- **Native TS run slice**: `nullius run` (requires an initialized external project root; runs prepared `computation/manifest.json` natively for `--workflow-id computation`, and also advances dependency-satisfied persisted workflow-plan steps through the same front door)
- **Dependency-map rendering front door**: `nullius graph --kind <claims|progress|literature|roadmap>` consumes the domain-neutral `@nullius/shared/graph-viz` engine (already-built adapters) to render a Graphviz DOT dependency graph (plus optional PNG/SVG when Graphviz is present) — `claims` from a claim DAG (`claims.jsonl`/`edges.jsonl`), `progress` from a scaffolded `research_plan.md` (milestone/task graph), `literature` from a citation/reference record set, and `roadmap` from a planning spec (`--spec <roadmap.json>`: milestones/lanes with status / dependency kind / critical path); takes explicit input paths so it needs no project root
- **Experimental TS idea runtime surface**: the idea-engine search/eval runtime is archived; `@nullius/idea-mcp` remains campaign-lifecycle oriented on explicit external data roots, while `@nullius/idea-engine` keeps node posterior/lifecycle updates, generation-pack import (`node.import_generated`, the sole derived-node entry point), and posterior-based ranking and promotion inside the runtime contract, not as a root front door or a new default capability lane; contracts + store are retained, and scoring consumes an external belief-graph posterior (pinned tool, current pin gaia-lang==0.5.0a4)
- **Current most mature domain MCP front door**: `@nullius/hep-mcp` exposed through `packages/hep-mcp/dist/index.js`
- **Source access and research judgment**: HEP tools retain original sources, data, citation contexts, networks and bounded topic metadata. Evidence-grading, critical-review, theoretical-conflict, citation-stance and emerging-topic prediction operators are removed. Citation tracing returns `source_candidates` with observed citation and lookup status; scientific priority is `not_assessed`. Original-source interpretation and scientific acceptance remain host responsibilities.
- **HEP research-output tools**: search exports, identifier and Zotero mappings, LaTeX parses put their files in a caller-chosen `output_dir` inside the project, while runs, approvals and lifecycle belong to the orchestrator
- **Direct provider families**: `inspire_*`, `openalex_*`, `arxiv_*`, `hepdata_*`, `pdg_*`, `zotero_*`

Persisted workflow-plan dispatch uses the existing run manifest for immutable tool/input identity and response-before-projection commits. Unknown outcomes stop; committed responses replay. Pause and canonical approval gate subsequent dispatch. Agent overflow recovery retains original user instructions and whole tool exchanges without claiming that excerpts are complete evidence.

## Current truthful workflows

- **Generic lifecycle workflow**: `nullius init/status/approve/pause/resume/abandon/export` (`export` now fails closed when no substantive payload is available); `init --refresh` creates missing support guidance and the scaffold preserves customized `AGENTS.md` and user-owned seed content; the CLI may synchronize an existing machine-managed run index without inserting a missing block (`--dry-run` previews), and preserves all notebook bytes; updated guidance requires an explicit merge from a separately rendered temporary scaffold; `init --mode=<engine|file>` declares the execution mode on fresh and already-initialized roots
- **Main-report promotion workflow**: create a new immutable report under `reports/`, update `project_index.md#Main research report` so the current pointer targets the unique unsuperseded registry head, and run `nullius report-validate`. Checkpoint/status summaries and machine receipts cannot satisfy the report contract; structural PASS is not a scientific-sufficiency verdict.
- **Conversational decision workflow**: `nullius decision record "<what was decided>"` / `nullius decision pending "<question>"` append to the project's `.nullius/decisions.jsonl` ledger and `nullius decision list` reads it back — the engine-visible record of approvals and choices made in conversation, replacing hand-built markdown decision ledgers without adding a run/approve lifecycle gate. New entries receive 6-character random Crockford-base32 handles for uncoordinated branch-local identity, with locally known current ids and retained mappings excluded. `--resolves` closes an earlier open pending entry; `--relates` adds non-closing context to an earlier readable entry. After integration, `nullius decision land` atomically assigns the next durable `D<n>` values in trunk file order, rewrites handle-valued relations, retains each old handle as `provisional_id`, and is idempotent once neither provisional entries nor late handle-valued relations remain. Existing `D<n>` entries stay valid, counted, and resolvable with zero migration; malformed persisted relations degrade independently under `decision_ledger.unrecognized_relations`, while legacy/unknown string kinds remain readable under `normalized_kinds`. Duplicate ids of any form still fail `decision list` closed and surface as `decision_ledger.duplicate_ids`; a provisional id retained by multiple durable entries or reused as a current id likewise fails closed under `decision_ledger.ambiguous_provisional_ids`. Ambiguous targets are refused for new relations, and landing changes no bytes until either class of identity conflict is repaired
- **Inspecting an A5 request**. Omit `--claim` to inspect readiness or a prior decision. `requires_approval` means review is pending. Missing evidence or an active failed or blocked check prevents approval. Changed evidence can make an earlier decision stale without rewriting it.
- **Verification-to-A5 bridge workflow**: `nullius verify` / `orch_run_record_verification` executes one checker and records its matching structured self-report as `passed` / `failed` / `blocked`. CLI status is an expectation that must equal the verdict, CLI summary is a non-authoritative note, and the canonical summary plus matching check kind come from the checker verdict. Adjacent snapshots and matching observations improve structural binding but do not prove actual reads, negative-control execution, semantic independence, or complete dependencies. Supporting and diagnostic check records remain schema-compatible without a decisive binding.
- **Proposal lifecycle workflow**: `nullius proposal-decision` / `orch_run_record_proposal_decision` is now the thin local operator path for `accepted_for_later` / `dismissed` / `already_captured`, writing decision memory and dedupe state without turning proposals into a second gate family
- **Generic writing/review staging workflow**: `orch_run_stage_content` stages review/draft artifacts provider-neutrally into an existing run directory; provider-specific staging tools should remain thin adapters only
- **Generic follow-up continuation workflow**: `orch_run_progress_followups` is the canonical bounded consumer for computation-generated feedback and writing/review follow-ups; it progresses one follow-up task per call, consumes only explicit task/handoff authority, and does not invent scheduler or fallback semantics
- **Explicit literature recipe planning**: `nullius workflow-plan` resolves three fixed recipes via `@nullius/literature-workflows`, persists `.nullius/state.json#/plan`, and derives `.nullius/plan.md`. The two literature recipes map steps to provider calls; the five `research_brainstorm` steps are planning-only. Resolution substitutes caller inputs and does not generate a scientific plan or supply later record IDs from search output. Execution requires a configured tool caller.
- **Workflow evidence acceptance**: completed literature execution now invokes existing saturation and source-first note checks through a workflow-owned adapter. `run` and `status` expose separate `workflow_acceptance`; immutable receipts bind current plan, committed outputs, checker code and actual observed files. Required nonpasses make `run` fail without rewriting execution history. Completed plans can be rechecked without another provider call. This is mechanical evidence coverage, not semantic or scientific approval.
- **Agent-client continuation workflow**: `research-harness` recovers project truth first, then routes to `nullius`, `research-team`, `markdown-hygiene`, or `hep-mcp` as appropriate; `research-team` outputs are incomplete until durable conclusions are summarized or linked back into project artifacts and status files
- **Research brainstorm durable harness**: `research_brainstorm` records steps and artifact hints for context, candidate angles, screening, one recommendation, and a host-authored `next_contract` that may suggest `literature_landscape` or `literature_gap_analysis`; the contract requires explicit approval and does not auto-start the heavier recipe or provide a built-in runnable tool chain
- **Native TS run workflow**: `nullius run` remains the only execution front door; `--workflow-id computation` executes a prepared `computation/manifest.json`, while persisted workflow-plan steps advance in a bounded loop until completion or a blocking failure is reached
- **Experimental idea campaign workflow**: `idea_campaign_init` with `idea_campaign_status` / `idea_campaign_topup` / `idea_campaign_pause` / `idea_campaign_resume` / `idea_campaign_complete` on `idea-mcp`; node posterior/lifecycle updates, grounding-audit recording, optimistic whole-card revision, scoped provenance correction, generation-pack import, posterior ranking, and promotion stay engine-side (`node.set_posterior`, `node.set_lifecycle`, `node.set_grounding_audit`, `node.revise_card`, `node.rewrite_provenance`, `node.import_generated`, `rank.compute`, `node.promote`); the archived search/eval phase does not reopen island-search scoring, memory graph, positive memory retrieval, broad retrieval, generic eval platform, or front-door expansion
- **HEP research-output workflow**: HEP research-output tools (search exports, identifier and Zotero mappings, LaTeX parses) take a caller-chosen `output_dir` inside the project
- **Literature/data workflow**: direct provider search, retrieval, export, and bounded analysis operators
- With `project_root`, `hepdata_download` and OpenAlex bulk queries use `artifacts/hep-mcp/hepdata/` and `artifacts/hep-mcp/openalex/results/` inside the project. Keep the path and byte digest with the analysis. A single OpenAlex page needs no results file.
- **Local reference workflow**: Zotero Local API and offline PDG lookups

Literature workflow retries are limited to missing connection lookups under the original project and input binding. Missing adjacencies stay unknown. A successful search alone cannot establish a research gap.

## Workflow-plan boundary

- `workflow-plan` 现在是公开的 stateful literature front door，且已把稳定的 typed `plan.execution` metadata 写入 `.nullius/state.json#/plan`。
- `.nullius/plan.md` 是派生 read model，不是机器编排 SSOT。
- `research_brainstorm` 是该 front door 下的 planning-only 轻量 durable harness recipe：它记录后续 handoff 的步骤和产物提示，contract 正文由宿主撰写，不自动升级到重流程，也不成为 idea-engine、full research-team 或 root front door；持久化的 `research_brainstorm.*` step tools 不是内置 runnable tool chain。
- `nullius run` 现在是该 seam 的 canonical bounded consumer：它会推进 dependency-satisfied persisted workflow steps，直到完成或遇到 blocking failure，并继续保持唯一 execution front door。
- 当前 slice 仍未提供 canonical closed-loop literature execution runtime；这里还没有 full scheduler、多步自主编排或 end-to-end closed loop。

## State and artifact truth

- HEP data root resolution is project-aware: tool-call `project_root` writes under `<project_root>/artifacts/hep-mcp`; absent that, `HEP_DATA_DIR` is the explicit override; absent that, scratch fallback is `~/.nullius/hep-mcp`
- HEP research-output tools (search exports, identifier and Zotero mappings, LaTeX parses) put their files in a caller-chosen `output_dir` inside the project root (not the root itself, never under `.nullius/`, `team/runs/` or `artifacts/hep-mcp/`, compared ignoring letter case), never replace an existing file, and return project-relative paths
- Historical HEP run directories (`runs/<run_id>/...` under the HEP data root) and paper/evidence project directories (`projects/<project_id>/...`, including evidence catalogs) are evidence from earlier versions: they stay readable in place and no tool creates or rewrites them; `docs/URI_REGISTRY.md` gives the reading rules for historical `hep://runs/...` and `hep://projects/...` references
- Paper originals, extracted text, arXiv source tarballs, and source trees are filesystem materials: keep one-off checks in local temp, and persist verification/continuation inputs under the external project root in suitable project/run artifact directories
- The HEP provider can reopen an arXiv source by manifest digest. The LaTeX reader reports unresolved includes and separates citation commands, the end bibliography and the bundled database. PDF checks cover a first-page render. Confirm numerical inputs in the source itself.
- Generic lifecycle state lives in external project roots under `.nullius/`
- Project-local durable memory lives alongside that state in files such as `project_index.md`, `research_plan.md`, `research_contract.md`, substantive `research_notebook.md`, and registered immutable reports; reconnecting agents should treat those files plus `.nullius/` as the enduring project truth
- `research_plan.md#Current Status` should stay readable as the human status entry for final target, current phase, completion state, blocker, next step, stop condition, and evidence pointers before the longer task board and log
- `research_notebook.md` is for the user: scientific explanations, useful failed approaches, provisional ideas and observations, including dates when useful; important literature notes require full-text/source-first reading, auditable section/page/equation/figure coverage, and LaTeX math notation; operational status, execution transcripts, and tool-use traces belong in `research_plan.md` or `artifacts/runs/<run_id>/`
- `project_index.md#Main research report` is the only current report entry; historical report bytes remain immutable and supersession is recorded in both directions. Machine provenance remains binding material rather than a human-readable report substitute
- Human-facing project-local `run_id` values should be safe, sortable, readable research identities such as `20260502-m3-r001-branch-scan-r1`; provider UUIDs and `run_<uuid>` values remain machine/provider provenance rather than recommended artifact roots
- Approval packets are materialized under `artifacts/runs/<run_id>/approvals/<approval_id>/approval_packet_v1.json`
- Optional support surfaces such as `prompts/`, `team/`, `research_team_config.json`, `.mcp.template.json`, and root `specs/plan.schema.json` are created later by explicit project need or host-specific tooling, not by the default project scaffold

Completed native computations require a fresh ID for recalculation.
Git is optional. A directly recorded origin event allows a result to be
registered without a commit. Native result registration also checks retained
workspace inputs. Offline export checks cover the recorded snapshot only.

`nullius verify` preserves prior attempts. `result set-current` rechecks
native output provenance and requires an explicit source for another run's
artifact. Unproven historical files remain available for reading.

## Canonical docs

- [`README.md`](../README.md)
- [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md)
- [`docs/TESTING_GUIDE.md`](./TESTING_GUIDE.md)
- [`docs/TOOL_CATEGORIES.md`](./TOOL_CATEGORIES.md)

All newly generated managed project runs use `artifacts/runs/<run_id>/`; team and draft executor payloads live in `research_team/` beneath that run. Origin stamps bind the parent run. Historical `team/runs/<run_id>/` remains read-only evidence: status, run listing, index links and export retain its original location, stamps, validity rulings and result references. Reads do not migrate or rewrite it, and `init --runtime-only` reconnects without moving evidence. Unreadable historical locations are reported as unavailable without blocking unrelated readable runs. Duplicate IDs are reported as ambiguous; bare-ID reads refuse ambiguity, and new execution cannot reuse any historical ID. Stamping, backfill, staging, execution and resume cannot write historical run payloads. Use a distinct ID under `artifacts/runs/` for new work. The `inventory_run_relocation.py --fixture-root <anonymous-fixture> --source-manifest <hash-manifest>` helper only inventories pinned fixture bytes, references, collisions and unresolved bindings; it has no apply mode. Independent reviewer snapshots omit every run's executor payload and all workspace trees, retain production artifacts, and allow only each member's own declared output prefix. Historical reports/adjudications remain coordinator evidence. `team/LATEST*.md` and `artifacts/LATEST.md` are navigation pointers.

The generic scaffold creates `project_index.md`; the team helper updates only executor-local latest pointers and requires `nullius init` when the root index is missing. Selected-result and derived-block writers share a short path lock, reread their inputs, and make at most three attempts when edits are detected while preserving human bytes, mode and EOL outside their marked region. Arbitrary writers that ignore the lock remain outside its guarantee. Generic run counts do not interpret execution round limits; the Python executor resolver and suffix gate own those settings.

Existing `PROJECT_INDEX_AUTO` blocks are historical, unmaintained observations; the team helper neither parses nor updates them. Current `RUN_INDEX` navigation and curated result/report registries have separate owners. Do not silently rewrite or delete an old block.

Full-access independent reproduction requires an explicitly supplied neutral problem packet through `--reproduction-packet` or `independent_reproduction.blind_packet`. Both members construct complete source through audited writes and request actual execution. The gate invokes a fresh source assessor over the original material; input pollution, absent construction origin or execution evidence, and relevant methodological defects prevent confirmation. Same/similar sound methods and the same family may count as two genuine independent constructions. This is an independent-reproduction scope, not an unconditional scientific approval; actual Native platform execution and backend context/compaction evidence remain capability-dependent.

Set `independent_reproduction.comparison` to the project-relative comparison plan and select `INDEPENDENCE_ASSESSOR_SPEC` explicitly. Freeze the candidate and criteria before dispatch. Both original blind results must match every criterion and pass a fresh source assessment. See the [comparison format](../skills/research-team/references/member_transport.md).

Capacity evidence requires an adjacent runtime observation of the actual successful invocation, including requests that fit the conservative byte bound. The local runtime binds the complete original request, actual report locator, working directory and captured bytes using its host authority; recalculating project artifact hashes cannot create that observation. Verification trusts the runtime and owning OS account, and does not authenticate provider truth or scientific correctness. Historical unsigned records remain readable, but cannot supply new capacity acceptance; they are never retrospectively signed.

Interrupted notebook reviews resume in a fresh run from immutable intake and batch checkpoints, retaining original bytes and rechecking current material. Only completed, fresh, runtime-observed primary interval receipts can be reused; the selected profile’s final audit is always executed again. Missing closure, stale sources or incomplete operations remain unavailable or incomplete. Member reproduction evidence requires an authenticated actual producer episode and the complete source/data inputs bound to the executed command; declared inputs and bounded static discovery do not prove arbitrary filesystem activity.

Runtime observations bind the actual report location, so copying signed capture bytes cannot authenticate a new invocation elsewhere. Member episodes freeze every observed file into durable original storage before publication; successful workspace cleanup preserves subsequent verification. Records lacking these bindings remain readable and unavailable for new acceptance.

Member origin trusts the configured runner and owning host runtime: the complete runner bytes are recorded, but no runner allowlist or provider attestation is claimed. Offline or injected host execution establishes a local process/callable observation; actual provider capacity evidence requires the corresponding CLI capture. For an eligible full-access candidate, the canonical team cycle performs one fresh source assessment at final convergence with the configured assessor request/execution budgets. Postflight retains structural and isolation checks. The final consumer accepts only its current checker subprocess stdout and exit status, never a stored diagnostic verdict; each later eligible convergence check executes a fresh assessor again.

The owning account can read the authority key, including code executed by a member under that account; this authenticates against non-executing artifact tampering, not hostile same-account code. No OS sandbox or provider attestation is supplied.

The configured token window is frozen before the original reviewer subprocess starts and bound into its authenticated runtime observation. Changing historical window metadata cannot admit that receipt. Older observations without this policy remain readable and require a fresh execution for capacity acceptance.

Unmarked local directory links leave notebook dependency closure pending and prevent acceptance. A pure navigation link may use the Markdown title `"nullius-navigation"`: its local target must exist, but its content is not frozen or followed unless also linked as evidence or explicitly supplied with `--dependency`. The declaration stays visible in the complete original text and review inventory; a required unread source still prevents acceptance. The complete-original joint audit requires exact substantive original-byte anchors for every interval; a reasoning checkbox alone cannot supply coverage.

Research output preservation, path classification, read-only inventory, commit checks and automatic origin-snapshot admission are described in [Research output storage](RUN_STORAGE.md). Project evidence and recovery history stay in place. Optional scratch cleanup applies to finished directories outside repositories.

## Instruction context and handoff

Status recovery now starts with `AGENTS.md`, `research_plan.md` and
`project_index.md`; additional files are task candidates with applicable constraints
and complete verification sources still required.

Project and research skill entrances use task-scoped references while retaining
visible recovery and scientific verification boundaries. New scaffolds include
`research_guidance.md`; existing project files require explicit merging and are
preserved by refresh. The optional [task-brief helper](../skills/research-harness/references/task-context.md)
checks authored body and selected-source byte freshness, not scientific validity.
It adds no host agent loop, hook engine or automatic summary authority.
