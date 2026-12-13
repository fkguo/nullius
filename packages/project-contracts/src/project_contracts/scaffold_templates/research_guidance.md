# Research guidance

Use the section linked by [AGENTS.md](AGENTS.md) for the current operation. This file contains detailed project instructions; it is not a task history or a replacement for scientific evidence.

## Research workflow

After recovering the project, identify the current question, requested output and
scope. Use the existing plan to choose the next source reading, derivation,
computation or diagnostic that resolves an important uncertainty. The primary
agent develops the central analysis and reconciles the evidence. Delegate bounded
parallel work or an independent check with the question, original inputs, expected
output and stopping condition. A native subagent call does not by itself adopt a
formal `research-team` cycle or prove independent confirmation.

Inspect actual outputs and complete the result-specific checks before depending
on a claim. Respond to failed checks by fixing the cause or changing the research
approach. Repeating review of unchanged material does not advance the question.
Deliver the requested answer with reasoning, source locators, executed calculations
where needed and explicit limits. Distinguish missing evidence that prevents this
answer from work needed only for a stronger claim. Save the next concrete action
when work remains; resume from still-current evidence rather than repeating it.

A fixed-source question needs the actual source versions, relevant full text,
definitions and supporting evidence. It does not automatically require a field-wide
survey. Claims about literature coverage, priority, relationships or gaps require
the corresponding provider and citation/reference evidence. An adopted formal
workflow still owes its configured trace and saturation gates.

Completing a scoped answer is ordinary task completion, not project acceptance.
Adopting or revising project conclusions, registering current results, folding them
into the accepted record, promoting a main report or closing a milestone requires
the existing formal checks below. The operation's content determines this boundary;
calling it an answer or checkpoint cannot exempt it. Verification of load-bearing
claims is required in either case. Choose `research-team` only when the project
adopts its formal independent-member milestone and convergence workflow; ordinary
host-native assistance does not supply its execution receipts or acceptance.

## Quick rules

- Human notebook: `research_notebook.md`
- Main research report entry point: `project_index.md#Main research report`
- Machine contract: `research_contract.md`
- Use `artifacts/runs/<run_id>/` for a coherent unit of scientific evidence, such as a production calculation. Within each run, formal team review cycles use its `research_team/` child. Group useful diagnostics and retries with the unfinished candidate and link to originals in place. A replacement for a frozen scientific result belongs in a new run.
- For changes to how existing results are displayed, render in the ignored `tmp/` directory and reuse it across edits. Keep the selected figure or table and the evidence needed to verify it in the project's figure or manuscript directory. Link to existing data and verification at their original paths. Check the final rendering and preserve earlier cited or hash-bound versions. These display revisions reuse the producing run.
- `run_id` names the project-local research run. Prefer a safe, sortable, readable shape such as `<YYYYMMDD>-<milestone>-r<NNN>-<short-topic>[-rK]`; do not use bare UUIDs, `run_<uuid>`, path separators, `..`, or low-information generated names as human-facing run IDs.
- Approval checkpoints: final-conclusion approval (A5) is always enforced through the finalize flow. Heavy-compute approval (A3) is opt-in — off by default so interactive work is not paused; set `require_approval_for.compute_runs: true` in `.nullius/approval_policy.json` to gate unattended runs. A1/A2/A4 (broad search, code/logic changes, manuscript edits) are advisory reminders, not hard blocks.
- Keep `research_plan.md#Current Status` current enough that a researcher can see the final target, completion state, blocker, next step, and stop condition without reading the full log — and small enough to actually be read: the status field table stays within one screen: its progress cells (`Done`, `Evidence pointers`) describe the **current phase only**, while the target and closure fields (`Final target`, `Closure / stop condition`) remain project-global; each **completed** milestone collapses to one line in the plan's Milestone history table, linking its closeout record. Narrative detail, per-round histories, and long evidence inventories sink into the linked closeout documents and `artifacts/runs/<run_id>/`; a status section every coordination session must re-read is a standing tax on every session.
- Keep the task board in `research_plan.md` current enough that a new agent run can resume without relying on memory.
- Write `research_notebook.md` for the user as personal scientific research notes: connected reasoning, derivations, observations, interpretation and useful failed approaches. Choose the structure for understanding the science; dated observations are welcome when useful. Keep agent instructions, operational status, version stamps and raw tool logs in this guidance, `research_plan.md` and `artifacts/runs/<run_id>/`. Agents may read the notebook; task briefs and project state carry continuation.
- At each scientific result fold, in engine or file mode, rewrite the affected human notebook sections with assumptions, definitions, conventions, derivation, interpretation and limitations; do not wait for final project acceptance. Link the registered result artifact directly from its human `##` section. Finish the whole notebook, then execute `nullius notebook review --model claude/opus` with repeated `--dependency <project-relative-path>` for required supporting files and run `nullius notebook check --json`. The check reports `structure` and `content_review` separately; closeout requires structural success and accepted current full-text review. `--result` scopes links alone, while `--structure-only` success establishes navigation alone. Missing, partial, failed, unavailable, invalid or stale review does not pass; retired history remains readable, while all current results participate in the final unscoped structural check.
- Notebook review executes one semantic review through the existing review-swarm launcher in bounded calls, with a default hard 1200-second timeout (`--timeout-secs <N>` overrides it) and no automatic retry. Freeze the complete UTF-8 notebook, and required declared dependency SHA-256 from actual bytes, including uncommitted edits. Any changed bytes make earlier acceptance stale; preserve historical reports. Require source-anchored reasons and coverage of every section for derivation completeness, logic, symbols, definitions, assumptions and conventions. Do not supply an expected verdict or the writer's initial judgment. Links, tables, formula counts, checklists, version stamps and author self-assessment cannot supply content acceptance. Semantic acceptance does not prove scientific truth or replace claim-specific verification; state single-reviewer limits on model, method and input independence. Status/current read reports without launching a reviewer or blocking ordinary state or historical reads.

Review scope also records the validity states of runs referenced by frozen
sources. A relevant state change makes earlier review stale; unrelated ledger
activity does not. Discuss failed historical approaches with their actual status.
Older reviews without this binding remain history and require a fresh review for
current acceptance. The same rule applies to batched and resumed reviews.

In the default recursive profile: Valid UTF-8 text remains text regardless of size; ordinary Markdown evidence links are discovered
recursively; explicit `"nullius-navigation"` link titles declare navigation only. Binary or invalid UTF-8 linked files are immutable `opaque_links`
snapshots and hash locators, not read evidence. Every opaque path/hash needs a
specific `opaque_sources` assessment; a required unread source prevents acceptance.
Notebook and explicit dependencies require strict UTF-8 and LF or CRLF endings.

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
Only tool mode `none` is accepted. Multiple batches are one semantic review;
they do not establish independent confirmations or a cross-family quorum.

With `--evidence-manifest <project-relative JSON>`, declared evidence uses a different material organization: the complete notebook and every declared primary text original are read, reference candidates remain explicit unread provenance until adjudicated, and the final integration receives the complete notebook plus canonical source-review evidence and byte-checked original excerpts. Every notebook section and primary interval must be covered. Every discovered reference is re-adjudicated; a necessary unread source or additional-context request prevents acceptance. This profile never claims the entire recursive history was read. Real tool-mode-none execution, capacity evidence, freshness and immutable history requirements still apply.


Converged folds invoke the same unscoped `nullius notebook check --json` required
for final file closeout. `none` declarations and a missing launcher grant no
exception. `--result` is a scoped structural diagnostic; it cannot substitute for
the full default check, whose structural scope includes every current result.

- Keep checkpoint/status/closeout summaries, immutable main research reports, and machine provenance distinct. Before promoting a report, create a new file under `reports/`, update the current pointer and supersession registry in `project_index.md`, and run `nullius report-validate`. Never overwrite a registered report or use JSON/JSONL/hash/receipt artifacts in place of explanatory narrative and clickable human-readable evidence.

## Continuation checkpoints

Save unfinished work before interruption, context reset or a change of session.
The primary agent preserves the research question, notation and assumptions,
original source pointers, adopted results with evidence, explicitly unverified
candidates, failed approaches and their reasons, pending checks or approvals,
and the next concrete action. Use a task brief in the current run and an explicit
`Task brief` link in the existing `research_plan.md#Current Status` Evidence
pointers cell, before the first following heading; no second project state
system is needed. Keep originals needed for verification, not only their summaries.

Saving a continuation checkpoint is allowed while a gate or approval is pending
or failed. It neither clears that boundary nor adopts scientific results. Do not
mark a milestone complete, call `nullius result set-current`, or rely on a
candidate as an accepted premise just because it was saved. When using the
research-harness task-brief helper, `fresh` means selected bytes match; it does
not mean scientific acceptance. On recovery, read status, check the selected
originals and their validity, and resume only work allowed by the relevant gates
and authorizations. Do not repeat completed work whose evidence remains current.

A checkpoint may locate previously accepted results and their still-current
acceptance evidence. Restoring that existing state does not itself require a new
full-text review. Newly adopting or revising scientific conclusions in the
project's accepted record, treating a candidate as an accepted project premise,
or formally delivering or exporting adopted results still requires all result-specific gates, `research-integrity` M1-M7,
the current full-text notebook review and unscoped `nullius notebook check --json`.
A checkpoint label cannot exempt that handoff. Check load-bearing results before
dependent work relies on them; parallel work may proceed only when it does not
rely on the unverified result and its own authorization permits it. Run-storage
rules still apply to retained evidence; never stow live output.

## Verification triggers (event → workflow)

Verification runs on events, not on reminders: each moment below names the workflow for that kind of result. When the host exposes the skill, use it. If it is not installed but its requirements can be read, available capabilities may perform those same checks and preserve the required evidence where the project permits it. Unknown requirements, unavailable execution or missing evidence leave the result unverified. Do not claim an unavailable skill ran, or replace a required executable gate, evidence format or approval with a declaration of equivalence.

| The moment | Verification workflow |
|---|---|
| Derived a formula, closed form, identity, or a sign/branch/boundary choice that later work will rely on | `derivation-verify` — for a published expression, compare an independent derivation on the common domain. For a new result or unresolved discrepancy, require at least two independent blind re-derivations. |
| A computed number that a conclusion or durable artifact will rest on is about to be trusted, compared, or folded in (a number whose only consumer is a test, a fixture, or internal tooling is covered by ordinary tests; a diagnostic that establishes a headline claim's convergence is result-bearing, not exempt) | `numerical-reliability-gate` — convergence, independent methods, regression anchor |
| Wrote citation-backed claims (introduction, related work, discussion) | `claim-grounding` — fetch each cited source and verify it supports the claim |
| Freezing a bibliography, or admitting papers into a core reading set | `citation-triangulation` — cross-index metadata agreement per entry |
| Finalized a data or results figure revision, including when reusing the same generating script | `figure-hygiene` checks the retained rendering for data fidelity and legibility |
| Drew or revised a schematic, process, or geometry diagram | `physics-diagrams` — layout and publication-readiness audit |
| Claimed a speedup or performance regression, or wrote performance-critical numerical code | `julia-perf` — language-scoped benchmark gating; use an equivalent gate for other languages |
| Created or changed a computational package's public API, dependency, supported representation, tests or documentation | Language-scoped package checks (`julia-package` where applicable, an equivalent for other languages), with `julia-perf` for applicable kernels; package tests do not replace scientific acceptance |
| A result-bearing surface needs independent review: a headline result, manuscript, load-bearing derivation, public contract, or an irreversible change (internal scaffolding diffs close on local tests plus a single reviewer — never on the author's own tests alone) | `review-swarm` — clean-room cross-model review |
| Before adopting project conclusions, a milestone closeout, or a handoff of adopted scientific results | `research-integrity` M1-M7 — record the outcome inline and land run evidence under `artifacts/runs/<run_id>/`, with formal team review payloads in its `research_team/` child; preserving unfinished work alone follows Continuation checkpoints |
| Before scientific notebook closeout, in file or engine mode | `nullius notebook review --model claude/opus` with required dependencies, then `nullius notebook check`; structural navigation and current whole-notebook content acceptance are separate requirements |
| Before promoting or superseding the main research report | `nullius report-validate` — fail closed on structural incompleteness, stale current pointers, mutated history, machine-only evidence, or replay mislabeled as independent validation |
| Created a run directory under `artifacts/runs/` | `nullius trace stamp <run_dir>` (for example `artifacts/runs/<run_id>`) — record the origin event before launch. Git is optional. Keep the actual scripts and inputs with the result |
| A Git project needs to store reproducible outputs or commit run files | `research-harness` Run Storage — `run_storage.py stow <run_dir>` keeps bulk outputs out of git history behind a tracked hash manifest; `run_storage.py inventory` reports counts and duplicate objects; `run_storage.py check --staged --strict` enforces classifications and aggregate limits; origin capture enforces the same policy before snapshots |
| A stamped run crashed or stalled with NO retained result and you are relaunching (possibly after a fix) | `nullius trace retry <run_dir>` — close the failed attempt (residue archived under `attempts/`), open the next attempt under the same run id with a fresh origin record; `nullius run` does this automatically on relaunch after a machine-evidenced crash. Never for anything that delivered — a completed execution or a consumed result goes through supersede/void with a fresh run id |
| A result replaced an earlier run's, or a run's output was found wrong | `nullius trace supersede <old> --by <new> --reason "..."` (or `nullius trace void <run_id> --reason "..."`) — record it on the validity ledger while the reason is fresh |
| A headline result converged, or you need to know which results and runs currently count | `nullius result set-current` to register; `nullius current` to read the whole answer — current results, available Git revision and input checks, manuscript pointer, notebook review freshness, run validity — as prose |
| `nullius status --json` reports the run index in project_index.md missing or OUT OF SYNC (machine-maintained per-family map of every run directory; never edit between its markers) | `nullius index sync` — insert or refresh the block; ledger-writing commands normally refresh it themselves |

## Verification granularity and severity

The triggers above bind to result-bearing moments; how much verification a moment deserves follows five rules:

- **The reviewed unit is a stable candidate** — a milestone result or a stable interface version — never each patch on the way there. Iterate freely in bounded development (diagnostic runs and targeted tests inside the delegated time box are development work, not budgeted attempts), merge all known blocking fixes into one stabilized candidate, then run the review pair once on the frozen candidate. Full independent verification (cross-model review, independent executing reproduction, blind re-derivation) is reserved for result-bearing surfaces: headline claims, load-bearing derivations, public contracts. Internal plumbing stabilizes under local tests plus a single-reviewer pass.
- **Review findings are severity-graded.** Blocking: changes a recorded result, invalidates a verification claim, breaks input identity / target-value isolation / origin traceability, is a mismatch or failure inside the declared reproduction scope, or is a Major Gap inside the declared scope — fix and re-review. Non-blocking (hardening beyond declared scope, style): give each an explicit disposition — fix now, attach to a named acceptance point, or discard with a stated reason — never a silent drop. Non-blocking findings by themselves do not trigger a new round; any fix batch actually applied still gets its delta-scoped confirmation round. After a candidate passes a full review pair, later findings re-open it only if they meet the blocking bar (they still get their disposition).
- **Confirmation rounds review the delta.** After a fix batch, the mandatory re-review covers the exact diff from the reviewed baseline plus a findings-to-resolutions table; escalate to the full artifact when formulas/assumptions, the data model or a global invariant, or an origin-traceability root changed, or when a reviewer asks. Convergence is declared by the reviewers, never by the fixer.
- **Performance never blocks correctness.** Resource ceilings exist to terminate runaway processes, not to gate progress; benchmark evidence is owed when a speedup claim is made or production-scale computation begins, never before a correct kernel exists. Computation records hash frozen inputs and completed outputs; mutable status summaries and registries remain outside computation hash closures (supersede, don't re-hash). Notebook content review separately freezes the entire notebook, without removing any original content.
- **Whole-notebook review remains full-text.** The delta-only confirmation rule above cannot satisfy `notebook.content_review`: each current notebook review covers every section and required dependency, even when only one section changed.
- **Process artifacts are not progress.** If three consecutive runs or rounds produced only contracts, reviews, adjudications, and re-hashes — no new number, derivation, figure, code capability, or decided narrowing — the work is stalled, and another round is not an allowed response: consolidate into one stabilized candidate, narrow the scope, re-plan, or put the blocking question to the project owner. State progress in `research_plan.md#Current Status` in terms of the scientific object that advanced, never as a review-round counter.

## Scientific writing discipline

- In project notes, notebooks, plans, and conclusions, use the field's native scientific language rather than engineering, product, or delivery metaphors.
- Do not describe scientific reasoning as `pinning down`, `closing the loop`, `bridging`, `building a pipeline`, `opening a surface`, `running a lane`, shipping, delivery, roadmap execution, or similar software-project metaphors.
- Do not call a derivation, comparison, fit, uncertainty estimate, bound, or scientific argument a `certificate`, `instantiation`, or `guardrail` unless that is genuinely the correct software, security, formal-mathematics, or toolchain term.
- Use those words only when they name a literal domain concept or when the subject is actual code, tooling, automation, environments, repository operations, control systems, or other software-maintenance work.
- When writing about the science itself, prefer the project's physical, mathematical, experimental, statistical, or numerical concepts.
- Prefer precise scientific verbs such as derive, estimate, bound, test, compare, constrain, check, identify assumptions, separate regimes, quantify uncertainty, and relate observables.

## Literature note quality and reading depth

- Treat abstracts as triage only. Do not use an abstract-only reading as decisive evidence for an important or directly related paper.
- For important or directly related papers, read the full text. If arXiv LaTeX source is available, prefer reading the source; otherwise use available full-text access such as PDF, Zotero, Crossref, library, or browser tools.
- If the host provides a `crossref` full-text skill or helper, for example a local `crossref` skill, it may be used to obtain a full-text PDF.
- Record the source form read for each core source: `latex_source`, `full_text_pdf`, `available_full_text`, `abstract_only`, or `unavailable`.
- If full text cannot be obtained, record the missing source and ask the project owner to provide it before relying on the paper for a central claim. Do not present `abstract_only` or `unavailable` as read evidence for central claims.
- Literature notes should record scientific content, not tool-use logs. Put search traces, metadata checks, download attempts, and API/tool call details in [research_plan.md](research_plan.md) progress entries or `artifacts/runs/<run_id>/`.
- Each important-paper literature note must include auditable reading coverage: sections/pages/equations/figures actually read, central equations and assumptions, what was not read and why, project relevance, limitations, and remaining reading gaps.
- Include stable reading provenance needed for later scientific use: source form read, relevant sections/pages/equations, claims used, limitations, and remaining reading gaps.
- Do not write only "PDF-body read for X"; include the concrete section/page/equation/figure coverage above.
- Format arXiv, DOI, PDF, source, library, and project-file references as clickable Markdown links. Do not leave bare URLs in literature notes.

## Nullius session start protocol

- If `.nullius/HARNESS` exists, this is a managed nullius project. Before any new session, reconnect, interruption recovery, context reset, handoff, milestone start, or closeout, run `.nullius/bin/nullius status --json`; if that project-local launcher is unavailable, run `nullius status --json`.
- If the host agent exposes a `research-harness` skill or equivalent project-harness entrypoint, use that entrypoint first for reconnect, recovery, routing, verification, and handoff. It restores this project's durable state and routes lifecycle work to `nullius`, an adopted formal team cycle to `research-team`, and provider/domain work to the relevant tool layer. The current host's primary agent owns ordinary research and useful bounded delegation.
- On `new session`, `reconnect`, `interruption`, `context reset`, or `handoff`, if `.nullius/` exists but `.nullius/HARNESS` is missing, run `nullius status --json` before taking any new action, then repair the runtime handshake with `nullius init --runtime-only`.
- If `nullius` is unavailable on `PATH`, run `.nullius/bin/nullius status --json` instead.
- Treat `nullius` as the guaranteed root entrypoint for this scaffold.
- Treat that status output as the authoritative recovery briefing for the current run, recovery context, plan view, and bounded workflow outputs.
- After reading status, follow the task-scoped read order in [AGENTS.md](AGENTS.md). Read the relevant notebook sections and original supporting sources before relying on them.
- When the host exposes orchestration or MCP control-plane commands such as `orch_*`, those host-local surfaces may be used as optional control planes; do not assume a literal `orch_*` command exists in every scaffolded project.
- Provider/domain MCP tools are capability sources, not root authority; do not treat provider MCPs such as `hep-mcp` as the generic root authority.
- If any A1-A5 approval is pending, stop there. Silence is never approval.
- If evidence is incomplete, mark the state `uncertain`, `abstained`, `unavailable`, or as a reading gap instead of writing a stronger conclusion.

## Execution mode (engine vs file)

Two legitimate ways to run a project, declared with `nullius init --mode=<engine|file>` (re-runnable any time to change the declaration) and surfaced as `execution_mode` in the status receipt:

- `engine`: the nullius run/approve lifecycle drives the work; approvals flow through `nullius approve`.
- `file`: work is executed by hand or by external runners; durable truth lives in `research_plan.md`, `research_contract.md`, and the run-evidence roots, and `run_status` legitimately stays `idle`.
- In both modes, decisions made in conversation are recorded with `nullius decision record "<what was decided>"` (open questions with `nullius decision pending "<question>"`; close one with `nullius decision record "<answer>" --resolves <id>`; attach non-closing context with `--relates <id>` on either kind). `--resolves` closes only an earlier open pending entry, while `--relates` may point to an earlier readable decided or pending entry without changing open counts. Open items stay counted in every status receipt (the oldest ten itemized, the remainder via `nullius decision list`) until resolved. On replay, an unrecognized persisted relation is reported and ignored without voiding its record; a legacy or unknown non-empty string kind remains readable under current decided semantics, with its original kind noted. Only the exact persisted pending kind creates an open item, while an otherwise valid `resolves` on a normalized entry still closes its pending target. Newly recorded entries carry provisional six-character branch handles and locally avoid retained mappings. After branch entries have reached the authoritative trunk, run `nullius decision land` there to assign permanent `D<n>` ids and rewrite handle-valued relations; never land on an unmerged branch. Existing `D<n>` ledgers remain valid without migration. A repeated current id or non-one-to-one retained provisional mapping is a fail-closed ledger defect that must be repaired before adding relations or landing. In file mode this ledger is the engine-visible record of conversational approvals.
- An undeclared project whose engine state stays frozen while dated run evidence accumulates gets a status hint asking for the declaration; either declaration is honest and silences it.
- The verification triggers above apply identically in both modes.

## Markdown and links

- Prefer Markdown links over bare URLs in project docs and agent notes.
- Use relative Markdown links for files inside the project so the scaffold remains portable across machines.
- Keep link labels semantic and stable; avoid dumping raw paths inline when a short label is clearer.
- When citing artifacts or outputs in Markdown, point to the canonical project-relative path or artifact URI instead of prose-only references.
- Inline math must use `$...$`.
- Display math must use fenced `$$ ... $$`.
- Do not wrap scientific notation in backticks: physical quantities, formulas, variables, operators, state vectors, cross sections, S-matrix elements, transfer functions, equations, and assumptions are LaTeX math.
- Backticks are only for filenames, commands, literal field or key names, and code identifiers.
- Only inside multi-line display math blocks, do not start a continuation line with `+`, `-`, or `=`.
- Plain Markdown prose lines are not subject to the `+/-/=` rule above.
- External references must use clickable stable links when available.

## Optional host layers

Some projects add extra host-local team or automation layers on top of this root.
Treat those as opt-in support layers, not the default front door.
When a host-local layer generates or updates this file, it must preserve the `.nullius/HARNESS` and `research-harness` reconnect requirements above so continuation starts from project recovery before executor-specific work.
Use `nullius init --refresh` to generate missing support guidance, with `--dry-run` to preview. Scaffold refresh preserves differing instructions and user-owned seed content, including `reports/main_research_report_template.md` and `.gitignore`. The CLI may synchronize an existing machine-managed run index, without inserting a missing block. It preserves the research notebook byte-for-byte, including historical blocks. Template changes do not automatically update existing projects. To update guidance, render a current scaffold in an anonymous temporary external root and manually merge desired changes, including notebook review instructions, into existing user-owned files.
If this project predates the main-report registry, checkpoint it before migration. Render a current scaffold in a separate temporary external root with `nullius init --project-root <temporary-root>`, copy only a missing `reports/main_research_report_template.md`, then manually merge the temporary `project_index.md#Main research report` section and empty registry into this project's user-owned index. Never overwrite either user-owned file. Refresh does not perform these steps. `nullius report-validate` fails closed with `invalid_registry_markers` before the registry exists and with `no_current_report` until a complete current report is registered.
If this project already has host-local support surfaces, follow the host's local instructions before using them.
If it does not, keep using task-specific source selection in [AGENTS.md](AGENTS.md) and update `research_plan.md` directly.

## Minimal checkpoints

These are the durable project records used at scientific closeout. Saving
unfinished work follows [Continuation checkpoints](#continuation-checkpoints).

- `project_charter.md` declares the goal hierarchy and profile.
- `research_plan.md` has a short Current Status section plus an actionable Task Board and Progress Log.
- `research_contract.md` stays in sync with `research_notebook.md`.
- Scientific notebook closeout requires structural links and an accepted full-text content review bound to the current notebook and required dependency bytes, identically in file and engine mode.
- `research_contract.md` also carries the artifact/provenance, falsification, and final-conclusion contract for outputs and checks.
- `project_index.md#Main research report` points to exactly one structurally valid current report, and every registered historical report still matches its recorded hash.
