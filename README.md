# Nullius

English | [中文](./docs/README_zh.md)

> **Nullius in verba** — "take nobody's word for it."
> The Royal Society's motto is the source of this repo's name and its operating principle: scientific acceptance requires evidence and the independent checks appropriate to the claim. Unresolved and failed work can be preserved with its actual status.

Nullius is an evidence-first harness for agent-assisted research. It gives AI coding agents (Codex, Claude Code, OpenCode, and similar) a lifecycle and control plane for external research projects, plus checked-in skills for result-specific verification: independent derivation, numerical convergence and recomputation, source-grounded citation checks, and independent adversarial review where applicable; it is domain-neutral by construction. The repository is one pnpm workspace that combines the `nullius` CLI and control-plane package, research skills under `skills/`, local MCP provider packages, and workflow recipes consumed through `nullius workflow-plan` or agent clients. The root is that domain-neutral substrate and control plane; HEP is the most mature provider family and strongest end-to-end workflow example built on it.


Reinitializing an existing project without a mode preserves its declaration. First-time full MCP initialization defaults to `file`. For a fresh CLI project, `nullius init` leaves the mode undeclared unless specified. Choose `--mode=engine` for engine execution.

Native computation binds an enabled A3 approval to the current manifest, preflight executable and recognized file arguments, scripts, declared input and dependency files, resolved executable bytes, production environment and approval policy. Missing packets, unbound historical approvals and changed inputs require fresh root approval before dispatch; a step-only A3 mismatch fails closed without creating a root request. A requested pause lets the current direct child return, preserves its step evidence and stops the run as paused, including after the last step. Native continuation in place is unsupported: same-run execution and `resume --force` refuse without changing the paused attempt; once the child has returned, use the local command `nullius abandon --run-id <run_id>` to retain the paused evidence and free the project for a new ID. If the pause interrupted a pending approval, `nullius resume` returns to that request only. The original deadline still applies. `execution_status.json` persists one absolute deadline covering preflight, later direct children and local outcome publication; retries keep that deadline, and each child receives the smaller remaining or step limit. Hard CPU, memory and disk constraints are rejected during preparation. These limits do not supervise arbitrary descendants or remote jobs. Canonical state writes compare the caller's read snapshot under a short exclusive lock before appending combined events; stale snapshots refuse, and stale locks require quiescent manual repair. CLI and project transport share canonical external-root admission, including uncreated paths beneath existing symlink ancestors.


Computation completion records execution, not scientific acceptance. Follow-up requests require exactly one declared, produced output named `research_feedback.json`, with a top-level `feedback_signal` of `success`, `weak_signal` or `failure`, from a completed execution. Other JSON outputs do not authorize follow-ups. Without that declaration, `feedback_lowering` is `null`: no finding, evidence-support edge, priority change or writing follow-up is inferred. Current results record `feedback_lowering.basis` as `producer_declaration` and a `declaration_ref` bound to that produced artifact; follow-up execution verifies the binding and current bytes. Explicit producer declarations request work; they are not independently verified evidence. Historical results remain readable, but inferred historical feedback cannot authorize new follow-up execution. Compute memory records execution status without `validation_passed` or a scientific `quality_score`; skill reuse proposals based on repeated completed runs remain pending review and carry no inferred generalization confidence.

For a managed computation, `nullius status --json` shows which executions
support a local suggestion and why other runs were excluded. Check
`learning_summary` before recording a proposal decision. [Reading the
evidence](packages/orchestrator/README.md#execution-history-and-local-suggestions)
also covers local feedback and withdrawn evidence.

## Research continuity

The host agent also owns scientific writing. `research-writer` supplies an empty
paper scaffold and deterministic build, traceability and packaging helpers; it
does not generate a paper by selecting a formula, figure or a fixed writer/auditor
exchange. Keep useful provisional ideas and failed approaches in the human
notebook. At each stage, link the actual reading output in Current Status, inspect
its checks and hand the files to the user through the host's file capability.
See [stage delivery](skills/research-harness/references/closeout.md#deliver-the-stage-output).

Use the host's native agent loop, tools and available subagents. The main agent
owns the current question, core reasoning and synthesis: read original sources,
derive or compute, delegate bounded work when it adds evidence, complete the
result-specific checks, then deliver the requested answer with its limits.
Continue from still-current evidence and a concrete next action. A bounded
question needs neither a new recipe nor a formal team cycle by default; use
`research-team` when the project adopts its formal independent-member milestone
and convergence workflow. See the [research workflow](skills/research-harness/SKILL.md#advance-the-current-question).

Completing a scoped answer does not adopt project conclusions, register current
results, fold them into the accepted notebook, promote a main report or close a
milestone. Those operations retain their full acceptance requirements; every
load-bearing claim still needs its applicable scientific checks. Reading specified
papers does not automatically require a field-wide survey; coverage or relationship
claims and an adopted formal literature workflow retain their corresponding gates.
If a skill is not installed, available capabilities may perform its known checks
where the project permits, preserving the required evidence. A declaration of
equivalence cannot replace a required executable gate, evidence format or approval.
The isolated `dsh-cli-runner` serves bounded text tasks; use DSH's native task
facilities for ongoing research inside DSH.

Before context compaction or a session change, save the current scientific state
in an authored [task brief](skills/research-harness/references/task-context.md).
Link it as `[Task brief](artifacts/runs/<run-id>/task_brief.md)` in the opening
`research_plan.md#Current Status` area, before its first subheading. `nullius status`
exposes its `restore_argv`; the read-only helper returns the brief, selected source
references and byte freshness. Status itself leaves freshness unchecked.
Restoring previously accepted, still-current results does not require a new
acceptance cycle. New adoption or revision of accepted project conclusions and
formal delivery of adopted results retain their full checks and notebook review.
A checkpoint clears no approval and does not resume a paused computation.

## 1. Surface Policy

- `nullius` remains the stateful CLI front door for initialized external project roots. Use it for lifecycle state, bounded execution, `workflow-plan`, verification, higher-conclusion gating, main-report structural validation, proposal decisions, and the conversational decision ledger.
- `orch_*` remains the MCP/operator counterpart of that same control plane. It is a host-facing bridge for the control plane, not a competing product identity and not a replacement for the CLI.
- `openalex_*`, `arxiv_*`, `hepdata_*`, `pdg_*`, and `zotero_*` remain bounded atomic MCP operators. They stay MCP-first because they are schema-driven provider atoms, not stateful workflow shells that need mass CLI mirroring. `@nullius/hep-mcp` also surfaces these provider tools as entry points inside its own tool set (reusing the provider packages' `tooling`), so a HEP session reaches literature, data, reference, and Zotero access without wiring each provider MCP separately.
- `idea-mcp` remains an experimental runtime bridge onto the restarted, probability-managed `idea-engine` portfolio. It is not a root front door, and its MCP surface is intentionally narrower than the full `idea-engine` runtime contract. The idea-engine search/eval runtime is archived; contracts + store are retained, scoring consumes an external belief-graph posterior (pinned tool, current pin gaia-lang==0.5.0a4), and idea-engine is still not a default capability-expansion lane. The belief, decision, and generation layers around it live in four skills, not in the runtime: `idea-posterior` (decompose an idea into source-grounded sub-criteria, compute a Gaia posterior, write it back), `idea-pairwise-match` (source-based scientific comparison with a fixed rubric, recorded separately from the posterior), `idea-allocation` (Thompson-sampling allocation plus activation monitoring), and `idea-generation` (derived idea nodes generated from research-progress evidence deltas — survey tensions, re-anchored gaps, failed-approach entries, and parent-bearing follow-on mutations of existing nodes — imported through the engine's `node.import_generated` as auditable generation packs; retrieval receipts before evidence URIs, mechanical dedup, novelty as a falsifiable closest-prior delta claim, no generator-side scoring).
- Reviewers compare primary sources and report evidence for each scientific grade. Disagreements may prompt one further independent assessment if new evidence appears. Verification costs inform planning alone. For methods with the same goal, `--same-goal` enables a rough comparison from the algorithms at a common scale and required quality. No benchmarks run during scoring. A vote cannot approve a result or update the posterior.
- New `node.set_posterior` writes require `posterior.assessment_scope` of `scientific_merit` and a reviewed revision, supplied by the extraction or by `posterior.reviewed_revision`. Historical unscoped values remain readable and require reassessment before new ranking.
- `@nullius/hep-mcp` is the current most mature domain pack and strongest end-to-end example built on the domain-neutral root.
- `research-harness` guides the host's primary agent through research, verification, scoped answers and continuation in external projects. It restores `nullius` state, selects existing capabilities, and routes an adopted formal team cycle to `research-team`. Lifecycle authority remains with `nullius`; project adoption retains the existing evidence gates.
- `research_brainstorm` is a checked-in durable harness recipe under `nullius workflow-plan`, not a new top-level CLI command, not the idea-engine, not a full research-team workflow, and not a root front-door expansion.
- `.nullius/HARNESS` is the machine-readable runtime handshake written by `nullius init`; when it is present, agents must obtain an `nullius status --json` receipt before new work, milestone execution, closeout, or handoff.
- Strict fail-closed research quality remains in force. `.nullius/HARNESS`, project-local durable memory, plus `.nullius/` state remain the reconnect truth. Optional support surfaces stay opt-in layers.

## 2. Current Public Surfaces

| Surface | Canonical entrypoint | What it is for |
| --- | --- | --- |
| Stateful CLI front door | `nullius` | External project-root lifecycle state, approvals, bounded native TS `run --workflow-id computation`, stateful `workflow-plan` persistence, main-report structural validation, and `graph` dependency-map rendering (claims / progress / literature / roadmap) |
| Control-plane MCP/operator counterpart | `orch_*` | Host-facing MCP/operator surface for the same lifecycle/control-plane authority |
| Project-bound MCP adapter | [`@nullius/project-mcp`](./packages/project-mcp/README.md) | Local stdio leaf adapter for canonical control-plane operations and bounded project-file transport, bound by `NULLIUS_PROJECT_ROOT` |
| Explicit literature recipe planning | `nullius workflow-plan` | Three checked-in recipes resolved via `@nullius/literature-workflows`, persisted to `.nullius/state.json#/plan`, and rendered to `.nullius/plan.md`; brainstorm steps are planning-only |
| Agent research project harness skill | `research-harness` | Host-agent research workflow: recover the question, investigate, delegate useful bounded work, verify, answer and continue; route formal project acceptance to the existing gates |
| Experimental idea runtime bridge | `node /absolute/path/to/nullius/packages/idea-mcp/dist/server.js` | TS-hosted campaign lifecycle bridge for `idea_campaign_*` on explicit external data roots; posterior-based rank/promote, node posterior/lifecycle/grounding-audit/card-revision updates, provenance correction, and generation-pack import (`node.import_generated`) remain `idea-engine` runtime-contract truth, not a root front door |
| Current most mature domain MCP front door | `node /absolute/path/to/nullius/packages/hep-mcp/dist/index.js` | HEP domain MCP server for literature research and provider-local composition; its research-output tools write their files into a caller-chosen `output_dir` inside the project |
| Bounded provider MCP operators | `@nullius/openalex-mcp`, `@nullius/arxiv-mcp`, `@nullius/hepdata-mcp`, `@nullius/pdg-mcp`, `@nullius/zotero-mcp` | Atomic literature, data, reference, and evidence operators that stay MCP-first |

The live HEP tool inventory is code-owned and mode-filtered by `HEP_TOOL_MODE`; keep exact counts in the generated category/status docs rather than this README.

Provider tools supply original sources, data and bounded citation metadata. They
do not grade scientific evidence, generate a critical-review verdict, classify
theoretical conflicts or predict emerging research priorities. Topic views are
metadata summaries; citation tracing returns source candidates with lookup and
coverage status, with scientific priority `not_assessed`. The host establishes
scientific conclusions from the original material and applicable checks. See the
[source-access contract](./packages/hep-mcp/README.md#research-judgment-and-source-access).

## 3. Layer Model

| Layer | Current authority | Why it stays here |
| --- | --- | --- |
| Literature recipe contracts | checked-in recipes consumed by `nullius workflow-plan` | Fixed step templates, capability-to-tool mapping and mechanical literature acceptance live above provider packs; the host chooses the research plan |
| Stateful control plane | `nullius` plus `orch_*` | Persistent project/run state, approvals, bounded execution, verification, and read models belong to one shared control plane |
| Agent project harness | `research-harness` skill | Host-agent research and continuation, using existing control-plane, scientific and domain capabilities |
| Experimental runtime bridge | `idea-mcp` | Runtime bridge stays explicit and narrower than the full engine contract |
| Domain workflow pack | `@nullius/hep-mcp`, `hep_*` | Current strongest end-to-end example without becoming root identity |
| Provider atoms | `openalex_*`, `arxiv_*`, `hepdata_*`, `pdg_*`, `zotero_*` | Bounded, schema-driven MCP operators are easier to compose than provider-local CLI mirrors |
| Project-local truth | `.nullius/` plus durable memory files | Reconnect truth stays with the external project root, not the development repo |

Within project-local truth, `research_plan.md#Current Status` is the human status entry and should stay concise, while `research_notebook.md` is the living logical narrative. Neither is the immutable main research report. A promoted report is a complete researcher-facing account under `reports/`; `project_index.md#Main research report` is its single current entry point and supersession registry. At result granularity, `project_index.md#Current results` plays the same registry role for headline results: each current row names the run and refers to its tracked revision or, without Git, its recorded origin event. The append-only validity ledger preserves the run history, and `nullius current` renders the whole answer — current results, producing revision, manuscript pointer, notebook-section staleness, and which runs are still valid versus superseded or voided — as prose a human reads directly. Machine JSON, hashes, and receipts bind provenance but never replace explanatory narrative or clickable human-readable evidence. Run `nullius report-validate` before promotion: it checks structure, immutable hashes, links, validation classification, and supersession consistency, but its pass does not establish scientific sufficiency. Literature notes for important sources must be full-text/source-first with auditable section/page/equation/figure coverage and LaTeX math notation. Keep dated run logs, raw workflow summaries, and tool-use traces in `research_plan.md` progress entries or `artifacts/runs/<run_id>/`, then fold durable insights back into the notebook.

Skill source and distribution are separate surfaces:

- `skills/` holds checked-in skill source and manuals.
- Use [`julia-runtime`](skills/julia-runtime/SKILL.md) for isolated Julia sessions and fresh replay. For Julia computational libraries, [`julia-package`](skills/julia-package/SKILL.md) covers APIs, numerical contracts and package lifecycle. Use [`julia-debug`](skills/julia-debug/SKILL.md) for exceptions, missed tests and numerical discrepancies. [`julia-perf`](skills/julia-perf/SKILL.md) covers kernel discipline and reproducible performance evidence.
  The runtime skill's `doctor` checks tool availability without installing packages. Its explicit `prepare` command keeps optional diagnostics outside the research project.
- [`cursor-runner`](skills/cursor-runner/SKILL.md) runs a single file-based prompt through a model selected from the local Cursor account.
- `packages/skills-market` is the installer/distribution control plane; it does not mean those skills are preinstalled in a client runtime.
- `research-harness` is the market-listed thin entry skill for external research projects. Its market entry declares `research-team`, `markdown-hygiene` and other skill packs in `depends_on` (installed with it unless `--no-deps` is passed) and `hep-mcp` as a non-skill dependency that the installer only reports as a preflight warning (a hard failure only with `--strict-deps`); `hep-mcp` itself remains a separate capability that the host client provides or installs independently.

For the project's non-surface guarantees — what Nullius is *not*, which agent failure modes it defends against (M1–M7 + long-conversation drift), how those guarantees are enforced by anti-drift CI, and which borrowed concepts were considered and rejected — see [`docs/POSITIONING.md`](./docs/POSITIONING.md).

## 4. Where Do Files, Artifacts, and State Live

### `hep-mcp` data root

`@nullius/hep-mcp` resolves its data root per tool call. If a tool call includes `project_root` for an initialized nullius project, HEP state is stored under `<project_root>/artifacts/hep-mcp`. Otherwise it uses `HEP_DATA_DIR` when set, then falls back to `~/.nullius/hep-mcp` for scratch/temporary checks.

```text
<resolved HEP data root>/
  cache/
  downloads/
  pdg/
```

- `hep-mcp` keeps no runs of its own: runs, approvals, and lifecycle belong to the orchestrator under `<project_root>/artifacts/runs/<run_id>/`. The HEP research-output tools (search exports, identifier mappings, Zotero mappings, LaTeX parses) write their files into a caller-chosen `output_dir` inside the project root, typically a subdirectory of the current run directory, and return project-relative paths. `output_dir` requires `project_root`, may not be the project root itself or traverse a symbolic link below it, and may not lie under `.nullius/`, `team/runs/`, or `artifacts/hep-mcp/` (compared ignoring letter case); a call never replaces an existing file. Downloads made by `inspire_paper_source`, caches and PDG data stay in hep-mcp's data root (`<project_root>/artifacts/hep-mcp` or `HEP_DATA_DIR`).
- Historical HEP run directories (`runs/<run_id>/` under the HEP data root) and paper/evidence project directories (`projects/<project_id>/`, including evidence catalogs) from earlier versions are evidence: they stay readable in place and no tool creates or rewrites them. [`docs/URI_REGISTRY.md`](./docs/URI_REGISTRY.md) gives the reading rules for historical `hep://runs/...` and `hep://projects/...` references.
- With `project_root`, `hepdata_download` and OpenAlex bulk queries use `artifacts/hep-mcp/hepdata/` and `artifacts/hep-mcp/openalex/results/` inside the project. Keep the path and byte digest with the analysis. A single OpenAlex page needs no results file.
- `PDG_DATA_DIR` is the PDG-local companion root. If unset, it follows the resolved HEP data root at `<resolved HEP data root>/pdg`.
- Text and binary artifacts remain on disk under package-owned artifact roots; tool results stay compact and point back to project artifacts instead of inlining large payloads.
- Paper originals, extracted text, arXiv source tarballs, and source trees are ordinary local files. If they are only needed during the current check, keep them in a local temporary directory; if later verification or continuation needs them, place them under the external project root in the appropriate project/run artifact directory.
- For a comparison, keep the requested arXiv revision and the returned `content.manifest_sha256`. Use the same project, identifier and manifest for LaTeX parsing and bibliography checks. [Source selection and limits](docs/RESEARCH_TOOLS.md#reading-the-same-paper).

### Generic lifecycle state

`nullius init` bootstraps a real external project root and creates `.nullius/HARNESS` plus `.nullius/` there. The current lifecycle package reads and writes:

```text
<project_root>/
  .nullius/
    HARNESS
    state.json
    ledger.jsonl
    decisions.jsonl
    plan.md
    approval_policy.json
    fleet_queue.json          # when fleet features are in use
    fleet_workers.json        # when fleet features are in use
  artifacts/
    runs/<run_id>/
      approvals/<approval_id>/
        approval_packet_v1.json
```

Approval packets are materialized under the run's `artifacts/runs/<run_id>/approvals/<approval_id>/approval_packet_v1.json` path and consumed through lifecycle commands.

The durable truth here should be understood as two layers that hold together:

- lifecycle / plan / approval state under `.nullius/`
- project-local durable memory such as `research_plan.md`, `research_contract.md`, `research_notebook.md` once it has substantive content, and immutable registered reports under `reports/`

Surfaces such as `prompts/`, `team/`, `research_team_config.json`, `.mcp.template.json`, and root `specs/plan.schema.json` are opt-in support layers, created later by explicit project need or host-specific tooling rather than the default working front door.

## 5. How Does a User Connect from MCP Clients / Agent Clients

For existing projects, follow [updating project guidance](docs/QUICKSTART.md#updating-existing-project-guidance) to compare a separately generated template and merge changed instructions while preserving custom rules. Runtime refresh does not migrate existing guidance.

`status.resume_context.read_order` starts with `AGENTS.md`, `research_plan.md` and `project_index.md`; its source list is a set of task candidates, with applicable constraints and complete verification sources still required. The project instruction entry keeps recovery and verification boundaries visible; operation-specific details live in `research_guidance.md`. The research-harness, research-team, review-swarm and research-integrity skill entries select focused references on demand. For work spanning phases or sessions, an optional [task brief](skills/research-harness/references/task-context.md) records facts, choices, unknowns and the next acceptance check; its byte-freshness check is not scientific acceptance.

The current MCP connection story is local stdio. [`project-mcp`](./packages/project-mcp/README.md) is a leaf adapter bound to one external project by `NULLIUS_PROJECT_ROOT`; it delegates to the canonical orchestrator tool dispatcher and CLI. There is still no single monolithic generic root MCP server: `nullius` remains the stateful front door, and HEP and idea servers retain their separate responsibilities.

The [research tools guide](docs/RESEARCH_TOOLS.md) covers callable source inspection across hosts: `project_file_search` performs bounded literal UTF-8 search with hashes, line locations and scan coverage; `project_text_read` returns source lines with hash-bound continuation; `project_document_read` extracts selected PDF pages and optionally returns actual PNG image content through local Poppler, with page/Unicode-character continuation tied to the source hash. These operations work without model sampling. A client declaring `sampling.tools` can delegate the read-only tools with structured `handoff_payload`; basic sampling alone does not provide a tool loop. The portable sampling bridge carries text, so page images must be requested directly by a vision-capable host. PDF extraction performs no OCR and does not establish that a scientific claim has been checked.

Current public MCP contract: local stdio process launch, tool `inputSchema`, bounded JSON/text results and explicitly requested PDF image content, and no prompts. Research material placement is filesystem-first: transient fetches stay in local temp, while material needed for verification or continuation becomes a project/run artifact. `orch_*` is an operator/tool inventory exposed by the orchestrator package; it is not a separately packaged root MCP server. Remote MCP transports, OAuth, and registry publishing remain future deployment work outside the current local-stdio contract.

MCP-connected hosts can author the user notebook with hash-checked `project_file_write`, execute its existing full-text review through `project_cli` action `notebook_review`, and run read-only `notebook_check`. See the [research tools guide](docs/RESEARCH_TOOLS.md#write-and-review-scientific-notes) for the complete route.

The [local personal-plugin builder](./packages/skills-market/docs/PERSONAL_PLUGIN.md) copies the existing skills and generates Codex and Claude Code manifests with `project-mcp`, `hep-mcp`, and `idea-mcp`; it does not register the atomic providers again. Both ordinary installation and the plugin resolve runtime packages through the installed `nullius` CLI. Generated manifests and skill metadata contain no build-machine paths. Configure project, provider and data paths in the host environment or private `${XDG_CONFIG_HOME:-$HOME/.config}/nullius/runtime.json`; `NULLIUS_RUNTIME_CONFIG` can select another absolute file outside the distribution. Project and idea servers require an external project, and idea also requires `IDEA_MCP_DATA_DIR`; HEP can run standalone. A configured project becomes the server working directory. External tools remain local dependencies. Project-file access is bounded, while executed local scripts remain trusted code without an OS sandbox. Approval decisions stay on the local host; model sampling requires a supporting client and a live foreground connection, otherwise it is `unavailable`. Local execution and composition are tested; ChatGPT Chat/Work and Claude-host connections remain untested, with any required tunnel and app ID left for user configuration. No app connection or marketplace publication is created by the builder.

Universal MCP config pattern:

```json
{
  "mcpServers": {
    "hep-mcp": {
      "command": "node",
      "args": [
        "/absolute/path/to/nullius/packages/hep-mcp/dist/index.js"
      ],
      "env": {
        "HEP_DATA_DIR": "~/.nullius/hep-mcp",
        "HEP_TOOL_MODE": "standard",
        "ZOTERO_BASE_URL": "http://127.0.0.1:23119"
      }
    }
  }
}
```

Notes:

- Build first: `pnpm -r build`.
- MCP environment paths are filesystem roots, not URI/protocol settings. For durable nullius project work, pass the initialized `project_root` in HEP tool calls so hep-mcp's downloads, caches and PDG data go under `<project_root>/artifacts/hep-mcp` and file outputs go into the `output_dir` you name inside the project. Keep `HEP_DATA_DIR` as a scratch fallback or explicit override for one-off checks, CI, and migrations.
- If `nullius` is not on `PATH`, create a local wrapper after building:

```bash
mkdir -p "$HOME/.local/bin"
ln -sf /absolute/path/to/nullius/packages/orchestrator/dist/cli.js "$HOME/.local/bin/nullius"
chmod +x "$HOME/.local/bin/nullius"
nullius --help
```

  This repository is currently a local workspace, not a published global npm CLI. The wrapper above is the normal source-checkout install path for agent clients that can execute shell commands. A project-local launcher is also written during `nullius init`, so already-initialized research folders can continue with `./.nullius/bin/nullius status --json` even when the global wrapper is absent.
- GUI apps sometimes need an absolute Node path instead of bare `node`.
- Some clients namespace tool names as `mcp__<serverAlias>__<toolName>`. Always call the exact tool name shown by the client.
- Typical MCP-compatible clients include Cursor, Claude Desktop, Claude Code CLI, Chatbox, Cherry Studio, Continue, Cline, and Zed.
- The lifecycle CLI is separate from MCP client setup:

```bash
nullius init --project-root /absolute/path/to/external-project
nullius status --project-root /absolute/path/to/external-project
```

- For Codex, Claude Code, OpenCode, Cursor, Kimi-code, or similar agent clients, use one idempotent startup instruction for both first use and later recovery:

```text
You are in a folder that should be managed by nullius.
First determine whether it is already initialized.

If .nullius/HARNESS exists, obtain a status receipt before doing any work:
./.nullius/bin/nullius status --json
If the project-local launcher is unavailable, run:
nullius status --json

If .nullius/ exists but .nullius/HARNESS is missing, run status first if possible,
then repair the runtime handshake with:
nullius init --runtime-only

If AGENTS.md and .nullius/HARNESS are both missing, initialize the project:
nullius init
Then read the generated AGENTS.md and run:
./.nullius/bin/nullius status --json

To restore a missing AGENTS.md while preserving existing project instructions,
preview then apply:
nullius init --refresh --dry-run
nullius init --refresh

Refresh preserves an existing AGENTS.md byte-for-byte when it differs from the current template. Template changes do not automatically update existing projects. To update guidance, render a current scaffold in an anonymous temporary external root and manually merge the desired changes, including notebook review instructions, into the existing user-owned files. Refresh may synchronize an existing machine-managed run index; it preserves the research notebook byte-for-byte, including historical blocks. It does not insert missing index blocks. It does not migrate user-owned report files. For a project that predates
the main-report registry, checkpoint it, render a current scaffold in a separate
temporary external root with `nullius init --project-root <temporary-root>`, copy
only a missing reports/main_research_report_template.md, and manually merge the
temporary project_index.md#Main research report section into the existing index.
report-validate fails closed with invalid_registry_markers before that merge and
with no_current_report until a complete current report is registered.

If `nullius` is not available, first prepare the CLI from the source checkout
as described in this README, then retry the same startup sequence.

Use research-harness if your agent supports it. The primary host agent advances
the current question with original sources, derivation or computation, useful
bounded delegation and result-specific checks, then answers within the requested
scope and records the next action. Treat nullius as the lifecycle authority.
Use research-team when the project adopts its formal independent-member cycle.
Project adoption, result registration, notebook folding, report promotion and
milestone closeout retain the full gates; a scoped answer does not grant them.
Keep research_contract.md, research_plan.md#Current Status and relevant artifacts current.
When promoting a main report, register the complete immutable report through
project_index.md#Main research report, then run: nullius report-validate
Stamp each run's code origin at creation with: nullius trace stamp <run_dir>
Retry a resultless crash under the same run id with: nullius trace retry <run_dir>
Record replacements with: nullius trace supersede <old> --by <new> --reason "..."
Register headline results with: nullius result set-current <result-id> --run <run_id> --artifact <path>
Read the whole current-version answer as prose with: nullius current
Write research_notebook.md for the user; keep operational state in the plan, index and run artifacts.
Keep the project's machine-maintained run index fresh with: nullius index sync
Export a public code snapshot (excluding run products and internal notes) with: nullius release <target-dir>
Declare (or re-declare) where project truth lives with: nullius init --mode=engine|file
(file mode: work executed by hand or external runners; run_status staying idle is normal)
Record decisions made in conversation with: nullius decision record "<what was decided>"
Log open questions with: nullius decision pending "<question>"
Close an open question with: nullius decision record "<answer>" --resolves <id>
Link non-closing context with: nullius decision record "<what was decided>" --relates <id>
After branch entries reach the authoritative trunk, assign durable D<n> ids with:
nullius decision land
Open questions stay counted in every status receipt (oldest ten itemized; the rest
via: nullius decision list) until resolved.
```

  New decision entries use six-character branch-local handles drawn from 30 unbiased random bits ($32^6 = 2^{30}$). Candidates that also spell durable `D<n>` ids, plus locally known ids and retained mappings, are redrawn; the exact pair-collision probability is therefore context-dependent. With no local reservations it is $1/(2^{30}-90{,}000)\approx 9.314\times 10^{-10}$, slightly above $2^{-30}$. This is probabilistic, not structural; collisions fail closed. `--resolves` is the closing relation and accepts only an open `pending` target; `--relates` records non-closing context and may point to an earlier readable `decided` or `pending` entry. A malformed persisted relation is reported under `unrecognized_relations` and ignored without voiding its record. A legacy or unknown non-blank string `kind` remains readable under current `decided` semantics, with its original spelling exposed through `source_kind` and `normalized_kinds`; only the exact persisted `pending` kind creates an open item, while an otherwise valid `resolves` on a normalized entry still closes its pending target. `decision land` atomically assigns the next durable `D<n>` values, rewrites handle-valued relations, and retains each mapping as `provisional_id`. Existing `D<n>` ledgers remain valid and resolvable without migration. If one retained provisional id maps to multiple entries or is reused as a current id, list/status name the conflicting lines and landing fails without changing the ledger. Once initialized, reconnect is local-first: `.nullius/HARNESS`, `.nullius/bin/nullius`, `AGENTS.md`, `project_index.md`, `research_plan.md`, `research_contract.md`, registered reports, and `artifacts/runs/<run_id>/` are enough for an agent to recover the project state after a closed session or a network outage. Network access is only needed for tasks that actually fetch external sources.

- For stateful literature workflows, first initialize the target external project root with `nullius init`, then use `nullius workflow-plan` from that root or with `--project-root`. It resolves recipes directly via `@nullius/literature-workflows`, persists `.nullius/state.json#/plan`, and derives `.nullius/plan.md`. Pass an explicit `--run-id` for meaningful external research runs; if omitted, the derived `<recipe>-<phase>` id is only a planning placeholder. `research_brainstorm` is the lightweight planning-only durable harness form: `nullius workflow-plan --recipe research_brainstorm --run-id 20260502-m0-r001-topic-r1 --topic "<topic>"` records steps and artifact hints for brainstorm context, candidate angles, screening, one recommendation, and a `next_contract` handoff; the host must author that content. `.nullius/plan.md` is a human read model rather than machine orchestration SSOT. The contract may suggest a heavier follow-up recipe such as `literature_landscape` or `literature_gap_analysis`, but it does not start that recipe automatically and it does not depend on any host-native thinking process. The persisted `research_brainstorm.*` step tools are handoff authority, not built-in runtime tools, unless a future external tool caller explicitly implements them. Any checked-in Python workflow consumers remain maintainer/eval proof only and are not a second front-door shell.
- Delegated agent execution is now durable at the tool boundary: attempts are recorded as `not_started`, `outcome_unknown`, or `committed`, unknown side effects stop for operator reconciliation, and exact committed MCP results are replayed without re-dispatch. Its journals live in structurally separate `artifacts/delegated-runs/direct/<run_id>/` and `artifacts/delegated-runs/team/<runtime_run_id>/` namespaces, so caller-chosen root or direct run ids cannot alias team checkpoints. Approval resolvers remain host/operator-only. When `nullius run` launches a configured stdio MCP server, non-secret settings use `NULLIUS_RUN_MCP_ENV_JSON`, secrets use `NULLIUS_RUN_MCP_CREDENTIALS_JSON`, and mandatory names may be declared with `NULLIUS_RUN_MCP_REQUIRED_CREDENTIALS_JSON`; missing required values fail before spawn.

Persisted workflow-plan execution also journals each dispatch under `artifacts/runs/<run_id>/manifest.json`. An interrupted unknown outcome requires reconciliation; a committed response is replayed without another tool call. Pause is checked at dispatch boundaries, and an approval request keeps its step unfinished until canonical approval permits execution. Overflow recovery retains original user instructions verbatim and never separates a tool call from its results (older exchanges are dropped whole and long results become marked incomplete excerpts); an instruction that alone exceeds the window is not silently truncated.

If `literature_gap_analysis` reports `incomplete_connections`, inspect the missing lookups. In the same project, use `nullius run --retry-incomplete` to retry the gaps once. Prior results stay in the run journal. A missing citation list cannot establish isolation.

Workflow execution and evidence acceptance are separate. After the selected literature workflow finishes, `nullius run` executes the checks selected by `@nullius/literature-workflows` and returns `workflow_acceptance` alongside execution `status`. Required missing, incomplete, failed, unavailable or stale evidence cannot yield `ok: true`; `not_required` grants no research approval. Immutable acceptance receipts bind the run, semantic plan, committed tool responses, checker sources and observed project inputs. `status` checks freshness without executing gates; rerunning a completed plan rechecks evidence without calling providers again. These checks establish mechanical evidence coverage, while independent content review and scientific acceptance remain separate. See [the literature evidence contract](packages/literature-workflows/README.md#workflow-evidence-acceptance).

The three recipes are fixed templates: `literature_landscape` (four steps),
`literature_gap_analysis` (four), and planning-only `research_brainstorm` (five).
Resolution substitutes caller inputs and maps capabilities to tool names; it does
not generate a scientific plan, read sources, create saturation evidence, or feed
search results into later `seed_recid` / `recids` inputs. Runtime dispatch needs a
configured tool caller (`NULLIUS_RUN_MCP_COMMAND` for the CLI). See the
[recipe boundaries](packages/literature-workflows/README.md) before adopting one.

Git is optional. Use `nullius init --no-git` to skip repository creation.
Record a manual run with `nullius trace stamp <run_dir>` before starting.
Preserve the scripts, inputs and configuration used for important results.
A Git revision covers tracked files only. See [storage and offline checks](docs/RUN_STORAGE.md).

Use a fresh run ID after a completed computation. If a current result uses a
file from another run, add `--source <owner-run-id>@<sha256>` to
`nullius result set-current`. Both runs must remain active. For rechecks,
read `subject_status` alongside the latest check's `status`. A failed check
continues to count until explicitly replaced on the same question. See
[computation and verification](packages/orchestrator/README.md#state-and-artifacts).

Use the literal project-relative filename for `--artifact`, quoting spaces
in the shell. The registry encodes the link. In a main report, link to
readable evidence and back to the registry section in the root index.

Current-result registration and scientific closeout are separate operations.
`nullius result set-current` checks the referenced run, artifact and provenance;
it does not execute whole-notebook review. The host then integrates the result
into the notebook, obtains the applicable independent review and runs
`nullius notebook check --json` before closeout. A registry entry alone is not a
scientific acceptance receipt.

## 6. Where Are Deeper Architecture / Governance Docs

- [Architecture Overview](./docs/ARCHITECTURE.md)
- [Testing Guide](./docs/TESTING_GUIDE.md)
- [Project Status](./docs/PROJECT_STATUS.md)
- [Tool Categories](./docs/TOOL_CATEGORIES.md)
- [Chinese README](./docs/README_zh.md)
- [Repo Governance](./AGENTS.md)
- [Development Contract](./meta/ECOSYSTEM_DEV_CONTRACT.md)

Maintainer-only redesign plans, remediation trackers, execution prompts, and local legacy workflow notes are intentionally kept out of the public repository surface.

## Quick Start

```bash
pnpm install
pnpm -r build
pnpm --filter @nullius/hep-mcp docs:tool-counts:check
```

After a fresh workspace install, run the build before using the package-local `node_modules/.bin/nullius` commands in `hep-mcp` and `project-mcp`. The standalone entry remains `packages/orchestrator/dist/cli.js`.

If you want the generic lifecycle/control-plane smoke path first:

1. `nullius init --project-root /absolute/path/to/external-project`
1. `nullius status --project-root /absolute/path/to/external-project`
1. For a completed computation, use the actual run ID, output paths, checker and reference files. The example assumes one structured output and a checker that tests the sum over an inclusive interval. List every structured output once. Repeat the reference, dimension and control flags as needed.

   ```bash
   cd /absolute/path/to/external-project
   run_id=sample
   reference=$(node -p 'JSON.stringify({
     reference_id: "definition",
     uri: "rep://runs/" + encodeURIComponent(process.argv[1]) + "/artifact/verification%2Fdefinition.json",
     sha256: require("node:crypto").createHash("sha256").update(
       require("node:fs").readFileSync("artifacts/runs/" + process.argv[1] + "/verification/definition.json")
     ).digest("hex")
   })' "$run_id")
   nullius verify --run-id "$run_id" --status passed --summary "Check both endpoints and the sum" \
     --evidence-path computation/result.json --checker-path verification/check.py --checker-runtime python3 \
     --quantity-id total --layer-id output --reference-provenance-json "$reference" \
     --disputed-dimension value --disputed-dimension endpoints --required-negative-control-id omit-last
   ```

   The example computes the SHA-256 of the original reference in this run. Keep those bytes. The CLI status is an expectation and the summary is an operator note. Nullius records the checker's verdict and checks that the checker self-reports observations matching the output hashes. A pass alone cannot establish actual reads or execution of the named controls. Dependency and import coverage remains incomplete. See `nullius verify --help`.
1. Run `nullius final-conclusions --run-id "$run_id"` to inspect readiness or a prior decision. To request local human review of one supported notebook sentence, add `--claim claim.json` with a project-relative path. Follow the [A5 example](docs/RUN_STORAGE.md#requesting-a5-review) to register the result, link it in the notebook and check the approval packet. `requires_approval` means the decision is pending.

If you want the current strongest domain-pack smoke path next, connect your MCP client to `packages/hep-mcp/dist/index.js` and run:

1. Call `hep_health`.
1. For durable project work, pass `project_root=/absolute/path/to/external-project` on each HEP tool call.
1. Call `hep_inspire_search_export` with `project_root` and an `output_dir` such as `artifacts/runs/<run_id>/literature`; inspect the returned project-relative `export_path` / `meta_path` and the per-call external API records under `<output_dir>/external_api/`.

Runs, generic lifecycle, and approval remain orchestrator-owned. `hep-mcp` provides no project or evidence catalog, draft rendering, project export, or paper bundling tools; read paper sources with `arxiv_paper_source` / `inspire_paper_source` and record what you check against them in the project's own notes.

## Documentation

- [Feature Testing Guide](./docs/TESTING_GUIDE.md)
- [Project Status](./docs/PROJECT_STATUS.md)
- [Architecture Overview](./docs/ARCHITECTURE.md)
- [pdg-mcp Docs](./packages/pdg-mcp/README.md)

## Development

For front-door drift, start with:

- `packages/hep-mcp/tests/docs/docToolDrift.test.ts`
- `pnpm --filter @nullius/hep-mcp docs:tool-counts:check`
- `pnpm --filter @nullius/hep-mcp test -- tests/docs/docToolDrift.test.ts`

## Citation

Use the [concept DOI](https://doi.org/10.5281/zenodo.23436002) to cite Nullius across versions. [`CITATION.cff`](./CITATION.cff) and the example below identify [Nullius 0.7.1](https://github.com/fkguo/nullius/releases/tag/v0.7.1) by version and release URL.

Zenodo automatically archives each published GitHub release. For reproducible work, follow the concept DOI to Zenodo, select the version you used and cite that release’s DOI. The concept DOI always opens the latest archive.

```bibtex
@software{nullius,
  author  = {Guo, Feng-Kun},
  title   = {Nullius: an evidence-first harness for agent-assisted research},
  year    = {2026},
  version = {0.7.1},
  doi     = {10.5281/zenodo.23436002},
  url     = {https://github.com/fkguo/nullius/releases/tag/v0.7.1}
}
```

## License

MIT

All newly generated managed project runs use `artifacts/runs/<run_id>/`; team and draft executor payloads live in `research_team/` beneath that run. Origin stamps bind the parent run. Historical `team/runs/<run_id>/` remains read-only evidence: status, run listing, index links and export retain its original location, stamps, validity rulings and result references. Reads do not migrate or rewrite it, and `init --runtime-only` reconnects without moving evidence. Unreadable historical locations are reported as unavailable without blocking unrelated readable runs. Duplicate IDs are reported as ambiguous; bare-ID reads refuse ambiguity, and new execution cannot reuse any historical ID. Stamping, backfill, staging, execution and resume cannot write historical run payloads. Use a distinct ID under `artifacts/runs/` for new work. The `inventory_run_relocation.py --fixture-root <anonymous-fixture> --source-manifest <hash-manifest>` helper only inventories pinned fixture bytes, references, collisions and unresolved bindings; it has no apply mode. Independent reviewer snapshots omit every run's executor payload and all workspace trees, retain production artifacts, and allow only each member's own declared output prefix. Historical reports/adjudications remain coordinator evidence. `team/LATEST*.md` and `artifacts/LATEST.md` are navigation pointers.

The generic scaffold creates `project_index.md`; the team helper updates only executor-local latest pointers and requires `nullius init` when the root index is missing. Selected-result and derived-block writers share a short path lock, reread their inputs, and make at most three attempts when edits are detected while preserving human bytes, mode and EOL outside their marked region. Arbitrary writers that ignore the lock remain outside its guarantee. Generic run counts do not interpret execution round limits; the Python executor resolver and suffix gate own those settings.

Existing `PROJECT_INDEX_AUTO` blocks are historical, unmaintained observations; the team helper neither parses nor updates them. Current `RUN_INDEX` navigation and curated result/report registries have separate owners. Do not silently rewrite or delete an old block.

At scientific result closeout, update the human notebook, run
`nullius notebook review --model <authorized-model-spec>` with its required dependencies, then
`nullius notebook check --json`. The check reports structural
links and current full-text content review separately; `--result` scopes only
the links. File and engine mode require the same accepted current review.
Automatic tables, links, formula counts, checklists, and writing self-assessment
cannot supply that verdict. `--structure-only` establishes navigation alone;
semantic acceptance does not prove scientific truth. See
[human notebook integration](packages/orchestrator/README.md#human-notebook-integration)
for frozen-input, coverage, execution, and independence requirements.

Converged folds invoke the same unscoped `nullius notebook check --json` required
for final file closeout. `none` declarations and a missing launcher grant no
exception. `--result` is a scoped structural diagnostic; it cannot substitute for
the full default check, whose structural scope includes every current result.
The default structural check requires a present, valid result registry and
validates every registered row, including superseded rows. Only current results
create human-section link obligations. Ordinary status and history reads remain
available when the closeout check fails.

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


An enabled full-access team reproduction gate requires a separate neutral question and original inputs through `--reproduction-packet` or `independent_reproduction.blind_packet` in `research_team_config.json`. Both member stages use the frozen neutral packet and reproduction instructions; the full candidate packet remains available to the coordinator. Members construct complete source through audited `files_written` requests. A fresh source assessor checks all actual inputs, construction, execution, applicability and diagnostic limits. Two sound independent constructions may use the same method and model family; diversity is recorded separately. Imported assessments, author checkboxes, polluted inputs and original-code reruns cannot supply current confirmations.

Set `independent_reproduction.comparison` to the project-relative comparison plan and select `INDEPENDENCE_ASSESSOR_SPEC` explicitly. Freeze the candidate and criteria before dispatch. Both original blind results must match every criterion and pass a fresh source assessment. See the [comparison format](skills/research-team/references/member_transport.md).

Capacity evidence requires an adjacent runtime observation of the actual successful invocation, including requests that fit the conservative byte bound. The local runtime binds the complete original request, actual report locator, working directory and captured bytes using its host authority; recalculating project artifact hashes cannot create that observation. Verification trusts the runtime and owning OS account, and does not authenticate provider truth or scientific correctness. The owning account can read the authority key, including code executed by a member under that account; this authenticates against non-executing artifact tampering, not hostile same-account code. No OS sandbox or provider attestation is supplied.

The configured token window is frozen before the original reviewer subprocess starts and bound into its authenticated runtime observation. Changing historical window metadata cannot admit that receipt. Older observations without this policy remain readable and require a fresh execution for capacity acceptance. Historical unsigned records remain readable, but cannot supply new capacity acceptance; they are never retrospectively signed.

Interrupted notebook reviews resume in a fresh run from immutable intake and batch checkpoints, retaining original bytes and rechecking current material. Only completed, fresh, runtime-observed primary interval receipts can be reused; the selected profile’s final audit is always executed again. Missing closure, stale sources or incomplete operations remain unavailable or incomplete. Member reproduction evidence requires an authenticated actual producer episode and the complete source/data inputs bound to the executed command; declared inputs and bounded static discovery do not prove arbitrary filesystem activity.

Runtime observations bind the actual report location, so copying signed capture bytes cannot authenticate a new invocation elsewhere. Member episodes freeze every observed file into durable original storage before publication; successful workspace cleanup preserves subsequent verification. Records lacking these bindings remain readable and unavailable for new acceptance.

Member origin trusts the configured runner and owning host runtime: the complete runner bytes are recorded, but no runner allowlist or provider attestation is claimed. Offline or injected host execution establishes a local process/callable observation; actual provider capacity evidence requires the corresponding CLI capture. For an eligible full-access candidate, the canonical team cycle performs one fresh source assessment at final convergence with the configured assessor request/execution budgets. Postflight retains structural and isolation checks. The final consumer accepts only its current checker subprocess stdout and exit status, never a stored diagnostic verdict; each later eligible convergence check executes a fresh assessor again.

Unmarked local directory links leave notebook dependency closure pending and prevent acceptance. A pure navigation link may use the Markdown title `"nullius-navigation"`: its local target must exist, but its content is not frozen or followed unless also linked as evidence or explicitly supplied with `--dependency`. The declaration stays visible in the complete original text and review inventory; a required unread source still prevents acceptance. The complete-original joint audit requires exact substantive original-byte anchors for every interval; a reasoning checkbox alone cannot supply coverage.

Research output preservation, path classification, read-only inventory, commit checks and automatic origin-snapshot admission are described in [Research output storage](docs/RUN_STORAGE.md). Project evidence and recovery history stay in place. Optional scratch cleanup applies to finished directories outside repositories.
