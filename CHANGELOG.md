# Changelog

Notable changes to nullius. The format follows
[Keep a Changelog](https://keepachangelog.com/). The project is **pre-1.0**: all
workspace packages move in lockstep on a single `0.x` version, breaking changes may
occur in any `0.x` release, and there is no API-stability promise yet. The first release
archived on Zenodo is 0.6.0 (0.3.0 and 0.4.0 carry git tags only; 0.5.0 was never
tagged). Starting with the 0.7.1 citation update, `CITATION.cff` uses the
same concept DOI across releases and identifies the specific release by version
and URL. Each Zenodo archive retains its own DOI for reproducibility.

## [Unreleased]

## [0.7.1] - 2026-12-15

Nullius 0.7.1 adds isolated Julia sessions and diagnostic tools for
research software, with checks for stale code and mismatched package sources.

### Julia tools

- Use `julia-runtime` to check available tools, prepare a separate diagnostic
  environment and assign each parallel task its own Julia process. Replay a
  change in a fresh process before accepting it.
- Use `julia-debug` to reproduce exceptions, narrow a failing test and check
  which package sources were loaded. Native diagnostics work without an MCP
  server. An existing Kaimon session can preserve a paused calculation.
- Package guidance covers focused regression tests and optional extensions.
  Performance comparisons track path dependencies, workspace manifests and
  compiler settings, and report malformed manifest entries before benchmarking.

### Numerical verification

- Check equations displaced by constraints and distinguish amplified input
  errors from quadrature defects when assessing a computed result.

## [0.7.0] - 2026-12-13

Nullius 0.7.0 lets a researcher approve a specific conclusion against its
supporting evidence and retain a verifiable record even in a project without Git.

### Research and verification

- Request final review with `nullius final-conclusions --run-id <id> --claim <path>`.
  The review links the statement and scope to a registered result, decisive
  checks, references, limitations and the reviewed notebook. A researcher
  decides whether to accept the claim. Failed and superseded attempts remain
  available for inspection.
- Managed computations record the scripts, declared inputs and dependencies
  used for execution. Changes to the approved inputs require a fresh decision.
  Verification checks the evidence for the result being used.
- Idea comparisons use criteria agreed before review. Reviewers examine primary
  sources and explain their judgments. Verification cost stays separate from
  scientific merit. For a common task, scale and quality target, reviewers can
  compare rough performance estimates without running benchmarks.
- Numerical research guidance separates checks of the input and representation
  from convergence of the quantities being reported. Reproduction starts
  with the original inputs and distinguishes later updates.
- Agent responses can use equivalent layouts and citation formats. Missing
  evidence, conflicting values and incomplete responses still require correction.

### Upgrading and keeping records

- Reinstall workspace dependencies with `pnpm install --frozen-lockfile` and
  rebuild with `pnpm -r build`. Refresh copied skills. Reconnect existing
  projects with `nullius init --runtime-only`.
- Use `nullius export --run-id <id> --out <path>` to preserve a run and
  `nullius export --check-snapshot` to check an extracted copy offline. Keep
  the manifest digest separately. To resume work, retain the whole project,
  including hidden files, the notebook and linked sources.
- Historical records remain readable. A relocated project needs fresh review
  before a new conclusion can be approved. Existing evidence does not grant
  permission to rerun a computation.

### Changed
- Pairwise idea reviews record the model declared by the host for the voting
  family. Undeclared host seats carry the family name and `host-subagent`.
- Notebook review accepts complete OpenCode responses and same-session continuations
  after checking the frozen report and each step's context usage. An unfinished
  intermediate step or token counts that contradict visible output prevent acceptance.
- Draft reviews through `research-harness` assess assumptions within the chosen
  framework, examine alternative methods, and explain how authors can use relevant
  work found through references, citing papers, and independent searches.
  Fit and measurement guidance loads when applicable.

### Added
- `cursor-runner` sends a file-based prompt through the local Cursor Agent CLI
  with an explicit model ID, a deadline and final-text capture.
- `inspire_literature` gains `mode=get_author_papers`, which lists the
  literature signed with one author's BAI. `get_author` and the new mode accept
  an INSPIRE author record id or author-page URL besides BAI, ORCID and name.
- `inspire_search` resolves author-operator record-id operands (`a:`, `au:`,
  `author:`, `fa:`, `first-author:`, `firstauthor:`, `ea:`, with optional `+` or
  `-` prefix) to the author's BAI, the only author identifier INSPIRE's
  literature search accepts, and returns a warning when the id cannot be
  resolved or points to a placeholder record.

### Fixed
- `inspire_literature(mode=get_author)` resolved a name to the first record of
  a loose INSPIRE author search. That search returns auto-generated placeholder
  records first and the matching person anywhere in a large result set, so the
  tool could hand back another person's BAI with made-up `stats`. A name is now
  matched exactly against real author records; one match is resolved, several
  are returned as `candidates` with `ambiguous: true` and no `bai`, and paper
  counts come from the literature index. A record is matched by the split of
  its "Last, First" index, so a middle name may be typed in full, as an
  initial (also written joined, as "M.E.") or left out, a compound family
  name may be typed with a space, a comma states the family name, and a name
  suffix is ignored (with Roman-numeral suffixes recognized only in upper case),
  a name typed family name first matches a record whose preferred name is
  written given name first, and records under both readings of a name are
  listed. A search cut off at its record cap is never reported as a resolution;
  given names typed as initials are found through leading spelled given-name
  prefixes and by family name, under every reading of it. A record stored with
  other accents than the typed name, under one of its name variants in use, or
  under a documented previous name is found through the query-string syntax
  that INSPIRE documents for its author search, with a bounded per-lookup
  request cap. At most twenty candidates are listed, with the number left out.
- `lookup_by_id` and `get_paper` report when a digit identifier that misses the
  literature is an INSPIRE author record, instead of suggesting a title search.
  Batch tools that look up many records keep to one request per record.
- `arxiv_search` and `arxiv_get_metadata` run under a short time budget
  (`ARXIV_SEARCH_TIMEOUT_MS`, default 20 s) and return a 429 as `RATE_LIMIT`
  at once, instead of retrying inside the call until the MCP client's call
  limit turned the throttle into an opaque timeout. `arxiv_get_metadata` no
  longer reports a throttled or failing arXiv API as "No metadata found". The
  budget covers waiting in the rate-limit queue, the answer body and the whole
  search including a fallback probe, which is sent only on enough of the budget left and leaves
  the primary answer as the report when it runs out of its share; arXiv HTTP 5xx
  and 408 errors are retryable `UPSTREAM_ERROR`, 404 is `NOT_FOUND`, and other
  caller-side 4xx responses are non-retryable `INVALID_PARAMS`. `SerialIntervalGate`
  in `@nullius/shared` takes an optional abort signal: a caller can give up
  while queued or while spacing out without taking a rate-limit slot or
  breaking the order of the queue.

## [0.6.1] - 2026-11-22

The host agent leads research, writing and review. Nullius retains run provenance,
applicable approvals, explicit result adoption and verification records.

### Added
- Project MCP can search project files, read source lines and inspect PDF pages
  with bounded results and source identities. PDF page images require Poppler.
- Research output policies classify literal paths for Git, the content store or
  local storage. Origin capture checks newly changed outputs before writing a
  snapshot. Storage tools provide read-only inventory, dry-run exclusions for
  tracked bulk outputs and previewable cleanup of finished scratch directories.
- The skill catalog includes Qwen Code headless dispatch, nuclear-data lookup
  and offline scientific data app guidance. Julia performance guidance covers
  factor-preserving operator construction and matched benchmarks. Research
  storage guidance describes how to inventory and verify retained evidence
  before removing historical outputs.

### Changed
- Literature workflow documentation now describes the three fixed recipes,
  caller-supplied inputs and planning-only brainstorm steps. Result registration
  is distinguished from notebook integration and scientific closeout.
- Citation tracing now returns metadata source candidates, observed citing-record
  counts and reference-lookup status. Its `cross_validate` filter means multiple
  citing records, without asserting independent confirmation or priority.
  Unknown-year references remain eligible.
- Topic views preserve every requested period, with explicit query failures,
  sample sizes and continuation status. Timeline citation sums are labeled as
  sample sums; total counts use the same topic and interval. Evolution reports
  comparable publication-count changes and requested-interval recent counts,
  without categorical trend or momentum judgments.
- Computation completion no longer invents a scientific success/failure,
  finding, priority change, support edge or writing follow-up. A completed
  execution can request follow-up work through one declared output named
  `research_feedback.json` with a top-level `feedback_signal` of `success`,
  `weak_signal` or `failure`; arbitrary JSON files are not scanned for feedback.
  New results bind `basis: producer_declaration` and `declaration_ref` to the
  produced declaration; follow-up execution checks that binding and its current
  bytes. Historical inferred feedback remains readable but cannot authorize new
  execution. Producer declarations are not verification. Execution memory no longer writes
  scientific quality or validation flags, and repeated executions no longer
  manufacture a skill-generalization confidence score.
- `referee-review` now guides actual independent host review or the existing
  `review-swarm` runner, which its package declares as a dependency. Refresh
  copied skill installations to remove the retired generator; saved historical
  review artifacts remain readable and exportable without reinterpretation.
- Numerical guidance selects useful, reducible error contributions by their
  effect and cost, including subdominant contributions. A large accuracy margin
  is informational, and identical refinement values do not by themselves prove
  that a numerical setting was ignored. Independent confirmation wording is
  aligned across the harness, numerical skill and team prompts.
- The research notebook is a user-owned scientific document. New scaffolds
  contain scientific sections and prompts; agent protocols remain in reachable
  project guidance. Lifecycle operations preserve notebook bytes, including old
  machine blocks. Useful dated observations and failed approaches are welcome.
- Scientific writing is owned by the host agent. The writer skill now guides
  original-source reading, integration into the actual manuscript, applicable
  scientific checks and delivery; its scaffold creates an empty paper only.
- Notebook review distinguishes explicit `nullius-navigation` links from scientific
  dependencies. Full original text remains reviewed, ordinary evidence links
  remain recursive, and explicitly requested files remain frozen. Existing
  notebooks require an authored navigation update; history is not rewritten.
- Stage outputs are linked from Current Status and actually received and handed
  off by the host, using existing reports, writer manifests and bundle tooling.

### Fixed
- INSPIRE tools accept numeric record IDs and report missing records as
  non-retryable. HEP health checks and download cleanup handle missing directories.
- Headless runner adapters check supported CLI interfaces and correctly handle
  changed output protocols, session resume and single-attempt output capture.
- Workflow recipe JSON Schema and generated TS/Python contracts now require
  `task_kind`, matching the runtime contract and all three checked-in recipes.
  Tests use the existing Ajv Draft 2020-12 validator to check the full schema.
- MCP-only hosts can author the user notebook with the existing hash-checked
  file writer and invoke canonical full-text review/check through typed
  `project_cli` actions. Reviewer and durable-delivery budgets remain distinct;
  the retired notebook-sync action is no longer advertised.
- Notebook review binds the validity state of runs referenced by its frozen
  sources, so a relevant void or supersession invalidates earlier acceptance
  without making unrelated ledger activity invalidate the review. The same
  binding applies to single-call, batched and resumed reviews.
- Repeated complete historical notebook state blocks cannot satisfy the human
  result-link requirement; scientific text between blocks remains visible.
- Paper bundles preserve project-relative layouts, include the human notebook
  and referenced local material across runs, and check dependencies before
  publication. Explicit stage selections can omit unrelated project documents.
- Writer builds use the manifest's TeX entry point, reject unavailable or failed
  requested compilation, and do not advertise a stale PDF as a current build.
  Export rechecks recorded project-input and output hashes before packaging a
  compiled paper; changed source, bibliography, figures or PDF require a rebuild.
- Main-report validation accepts Markdown link titles and requires actual
  evidence links; inline-code examples cannot satisfy clickable-link checks.
- arXiv staging rejects missing or escaping dependencies and preserves prose
  adjacent to bibliography commands. Markdown hygiene preserves legitimate
  aligned/matrix line breaks.

### Removed
- The packet-only referee verdict generator, its private schema and sample
  packet. No replacement deterministic scientific-verdict generator is added.
- PDG's optional lifetime-to-width derivation and `allow_derived` parameter.
  Queries return database records; a missing width remains missing. Research
  calculations belong in the project with explicit physical assumptions and
  source locators. Raw records and historical derived artifacts remain readable.
- HEP evidence grading, critical analysis, review classification, theoretical
  conflict mapping, citation-stance scoring and crossover-topic prediction
  tools, along with their private scoring and sampling pipelines. Raw search,
  sources, citation contexts and source-identity tools remain available.
- Emerging-paper ranking, its momentum/disruption/new-entrant modules and their
  private options/configuration. Topic metadata retains timeline/evolution/all.
- The retired critical-review step from the optional gap recipe and its action
  mapping; citation-network work now follows the topic metadata step directly.
- `nullius notebook sync` and its automatic lifecycle writers; paragraph-order
  and English-word heuristics for judging notebook prose; mandatory hidden
  section version stamps. Full scientific review, original-source identity and
  current-result validity checks remain required.
- The fixed writer/auditor chapter pipeline, keyword-based LaTeX evidence gate,
  first-formula/first-figure composition, keyword-overlap discussion verdicts,
  and ambiguous double-backslash math auto-rewrites. Existing scientific
  verification and traceability tools remain available.

## [0.6.0] - 2026-10-17

First archived release. Nullius is positioned as an evidence-first harness for
agent-assisted research; this release gathers everything since 0.5.0 (the lockstep
version was never tagged). Headline themes: result traceability from run to commit,
a machine-enforced closeout discipline for notebooks and results, fail-closed review
and delegation contracts, and consolidated run authority under one canonical
`artifacts/runs/<run_id>/` layout.

### Removed
- **hep-mcp modules no entry reaches.** The hep-mcp source modules that no
  declared entry or launcher imported (the removed discovery, preprocessing,
  survey and research pipelines, with their discovery contracts in
  `@nullius/shared`) are deleted.
- **hep-mcp keeps no runs of its own.** Runs, approvals and lifecycle belong to
  the orchestrator (`<project_root>/artifacts/runs/<run_id>/`). Removed tools:
  `hep_run_create`, `hep_run_read_artifact_chunk`, `hep_run_clear_manifest_lock`,
  `hep_run_stage_content`, `hep_run_build_writing_evidence`,
  `hep_run_build_measurements`, `hep_run_build_citation_mapping`,
  `hep_run_ingest_skill_artifacts`, `hep_project_compare_measurements`,
  `hep_project_query_evidence_semantic`, `hep_render_latex`, `hep_export_project`,
  `hep_export_paper_scaffold` and `hep_import_paper_bundle`, with the modules only
  they used, the `hep://runs/...` identifiers, the workflow recipes
  `derivation_cycle` and `review_cycle`, the `computation_evidence_catalog_item_v1`
  schema and the `WRITING_PROGRESS_DIR` setting. A `run_id` argument is refused by
  every hep-mcp tool. Historical hep run directories stay readable in place;
  `docs/URI_REGISTRY.md` gives the rule for resolving historical `hep://runs/...`
  references to files.
- **hep-mcp keeps no paper/evidence projects, evidence catalogs or papers cache.**
  Removed tools: `hep_project_create`, `hep_project_get`, `hep_project_list`,
  `hep_project_build_evidence`, `hep_project_query_evidence`,
  `hep_project_playback_evidence`, `hep_admin_import_paper`,
  `hep_admin_migrate_papers_cache`, `hep_admin_prune_paper_cache` and
  `hep_admin_link_kb_notes` (with their command-line entry points), the
  user-global papers cache, the `hep://projects/...` identifiers, the
  `literature_to_evidence` workflow recipe with its `materialize.evidence_build`
  action, the `evidence_catalog_item_v1` schema and the
  `HEP_BUDGET_EVIDENCE_MAX_PARAGRAPH_LENGTH` setting. Paper sources are read with
  `arxiv_paper_source` / `inspire_paper_source`; `literature_landscape` takes the
  recipe's place in the documented literature entry point. Historical project
  directories and evidence catalogs stay readable in place; `docs/URI_REGISTRY.md`
  gives the rule for resolving historical `hep://projects/...` references to files
  and where to read the catalog item format.

### Added
- **Large run outputs outside git history.** `skills/research-harness/scripts/run_storage.py`
  gains `check`, `stow`, `verify`, `materialize` and `inventory`: bulk outputs under
  the run roots are stowed in a content store outside any git worktree, the
  originals become read-only, and a tracked hash manifest records them; `verify`
  and `materialize` restore or check them in another worktree. Research outputs
  are classified when a pinned snapshot admits them, and by `check --staged --strict`
  where the project calls it from its own pre-commit hook (nullius installs no hook),
  so bulk run products can stay out of history behind the manifest; a reserved file name alone
  grants no exemption, only a validated stow record does. Two read-only commands
  measure before anything is deleted: `worktree-check` says whether removing a
  linked worktree loses anything (uncommitted and hidden tracked changes, a
  changed executable bit even with `core.filemode` off, untracked and unique
  ignored files, per-worktree refs, commits only its own records remember unless
  their patch text is byte-identical to a base commit, private git state it
  does not understand) and prints the removal command only when it does not;
  `report` estimates the bytes removal may free (duplicate content by allocated
  blocks, regenerable directories, git copies and bundles whose reachable
  objects a reference repository already holds, with unreachable objects in a
  copy counted but not compared, stale temporary roots) and lists every path it
  could not examine.
- **Per-package test temp roots.** Every vitest package runs in a private temp
  root that is removed on a clean pass, kept on failure or interruption, and swept
  only when it carries the package's own marker.
- **Julia package and performance standards.** The `julia-package` skill covers
  modules and extensions, public APIs, numerical contracts, dependencies,
  concurrency, tests, documentation and release readiness; `julia-perf` reworks
  its benchmark protocol and environment references, adds a structured/device-work
  reference and a test suite, rewrites the `run_perf.jl` driver with its suite
  template and config, and validates the origin of the baseline that benchmark
  evidence is compared against; the optimization-equivalence lock pins the skill's
  new error-budget wording.
- **Final display semantics gate for figures and tables.** `figure-hygiene` checks
  the final rendered output after overrides, conversions, rounding and
  translations (extending `check_display_acceptance.py` with the
  `display_semantics.py` helper and a reference on reader selection and quantity
  identity); a lock ties the gate's coverage to the skill text.
- **DeepSeek Harness task runner.** `dsh-cli-runner` dispatches a bounded
  file-prompt task through the installed `dsh` headless CLI to an explicitly
  selected provider/model, captures the raw session, rejects incomplete output,
  and refuses CLI versions whose contracts have not been checked; running
  through it does not make the model DeepSeek or establish family independence.
- **Unreachable-module check for hep-mcp.** `check:unreachable-modules` (in CI)
  fails when a source module is reached from no declared entry or allowlisted
  root, following imports through extensionless launchers.
- **Repository positioning, citation, and license.** The identity sentence on every
  public surface (READMEs, positioning document, status page, root package
  description, and the front-door wording lock) now reads "an evidence-first harness
  for agent-assisted research"; "monorepo" remains only where it describes the
  repository layout. A Citation section in both READMEs and a root `CITATION.cff`
  support "Cite this repository" and Zenodo archiving. The MIT license that
  `package.json` and the README had declared is now present as a `LICENSE` file.
- **Result traceability (`nullius trace`, `nullius result`, `nullius current`).** Every
  run binds to the exact code state at launch through origin stamps written at every
  mandatory machine moment (computation front door, team-cycle run creation; result
  registration at convergence requires a stamped run); an append-only validity ledger
  records `void` /
  `supersede` / `reinstate` rulings with normalized, existence-checked run ids; a
  results registry (`nullius result set-current`) names the producing run per headline
  result; `nullius current` renders the whole current-version answer as prose.
  Exploratory runs are organized into code-state episodes and slug-stem families.
- **Attempt/run separation.** A run id is an experiment slot; each execution is an
  attempt with its own launch-time code capture. Resultless crashes retry under the
  same id through one atomic ledger event; anything that delivered never takes the
  cheap path.
- **Browsable run index.** A machine-owned `RUN_INDEX` block in `project_index.md`
  renders the ledger per slug family (counts, validity split, latest run, starred
  current results with verdicts), refreshed by every ledger-writing verb and adoptable
  via `nullius index sync`; its honesty footer reports conflicting stamps, chain
  defects, and vanished directories unconditionally.
- **Notebook discipline, machine layer.** A managed current-state block in the
  research notebook (`nullius notebook sync`), drift detection between notebook and
  registered results, and dead-link confirmation; `nullius notebook check` reports
  structural links and current full-text content review separately.
- **Human notebook integration at result closeout.** Scientific result closeout now
  requires the human notebook to be updated and an executed whole-notebook review
  (`nullius notebook review`) accepted; automatic tables, links, and checklists cannot
  supply that verdict. Review inputs are bound completely (notebook intervals, original
  dependencies, capacity and execution limits) and reproduction evidence must be blind,
  separately constructed, and separately executed; historical evidence stays readable
  without granting current acceptance.
- **`nullius release`** exports a public code snapshot with pinned bookkeeping,
  excluding run products and internal notes.
- **Decision ledger** (`nullius decision record|pending|land|list`): conversational
  decisions and open questions recorded with branch-safe minted ids, landed to durable
  `D<n>` ids on the trunk; open questions stay counted in every status receipt.
- **Launch authorization gate (A3) for production compute** (research-harness): a
  frozen plan hash, hash-bound review verdicts, and an exact environment fingerprint
  must agree before a large production run may start; voided verdicts neither count
  nor veto.
- **Delegation budget contract** (research-team / research-harness): every delegated
  workstream declares a tolerance ceiling with its anchor, a time box, an attempt cap,
  a scope negative list, and a memory estimate (measured dry-run peak RSS for compute
  launches, or a declared cap for short bounded workstreams); the gate fails closed on
  missing or malformed fields.
- **Verification granularity reform** (research-team): severity-graded convergence
  with mandatory dispositions, two retry regimes with bounded rounds and stall
  detection, delta-scoped confirmation rounds bound to a baseline, scoped cross-family
  review, and a fold-boundary disposition gate wired into the cycle runner; reviewer
  unavailability is a dispatch failure, not a consumed round. The follow-up
  process-audit batches add candidate-commit binding (OID pinning, range refusal,
  artifact byte comparison), review-lane independence accounting (credit decided from
  the resolved post-fallback backend; failed lanes hold no comparison seat), a
  machine-enforced bounded-rounds brake, and delegations-directory hygiene.
- **Verification provenance and hep-calc handoffs** hardened across the orchestrator,
  shared contracts, schemas, and the `hep-calc` skill.
- **Literature bibliography reconciliation**: literature identity provenance and a
  trace gate shared by research-team, idea-posterior, and literature-workflows.
- **File-mode projects as first-class citizens** (`nullius init --mode=engine|file`):
  projects whose work is executed by hand or by external runners declare that mode,
  keep status receipts honest about an idle engine, and record decisions made in
  conversation in the ledger described below.
- **Event-to-workflow verification routing**: the scaffold's `AGENTS.md` carries a
  domain-agnostic table from observable research events to the verification workflow
  each one triggers.
- **Source-transcription fidelity** (review-swarm): candidate-withheld source
  extraction, an input manifest with SHA-256 digests, and a review-freshness gate.
- **Idea lifecycle state machine**: a first-class state enum with legal-transition
  validation, entry preconditions wired to the close-prior gate, and single-writer
  posterior derivation; idea-allocation and idea-posterior follow the machine's states.
- **skill `literature-to-package`**: turn a literature survey into the verified initial
  framework of a software package (skeleton, typed API stubs, equation inventory,
  conventions table, frozen reference values).
- **Cross-family review by construction**: review-swarm stops hard-coding a
  claude+gemini pair and frames reviewers as "the host's own family plus a different
  family"; paper-reviser accepts any of claude, gemini, codex, opencode and kimi as
  writer and auditor (defaults remain claude + gemini) and advises a family other than
  the writer's; Kimi Code is a first-class runner and a
  supported skills-market host.
- **Reuse-or-deviate gate and review-verification contract clauses**: per-asset
  reuse-or-deviate decisions, independent recomputation from blind inputs with the
  probed axes recorded, and discriminating power computed before a check is trusted.
- **Figure-hygiene display-acceptance gate**: durable or outward-facing figures are
  refused until every plotted quantity is bound to a verification verdict and an
  all-component human-review overview is archived; continuity, knob-threading,
  optimization-equivalence, and post-correction-recomputation gates join the
  numerical-reliability contract, each with an anti-drift lock.
- **Verification-methodology lessons in the skills**: a transcription-audit axis,
  certified-domain discipline, defect impact maps with identity controls, fail-closed
  display substitution, and the knob-invariance blind spot (analytic-layer decisions
  invisible to discretization axes) are now operationalized in research-integrity and
  numerical-reliability-gate.
- **Citation-verification hardening**: `citation-triangulation` gains a one-command
  record fetch (`fetch_citation_records.py`), fail-closed identity checks,
  relation-aware title folding, and a book path; `claim-grounding` treats attribution
  and priority claims as their own claim type; `hep-mcp` makes author-list truncation
  explicit in every paper view and author omissions are preserved rather than
  silently completed.
- **Portable installations.** Skills compose with the project, literature, and idea
  MCP services through the installed runtime; per-user paths and credentials stay out
  of distributed payloads, sensitive files are rejected during installation, and
  runtime configuration lives in a host-private `runtime.json`.
- **Delegated agent runtime hardening**: attempts recorded as `not_started` /
  `outcome_unknown` / `committed`, unknown side effects stop for reconciliation,
  committed MCP results replayed without re-dispatch, exact delegation stopping
  predicates, and separate journal namespaces for direct and team runs.
- **Idea-engine: grounding-audit write path and scoped provenance correction**
  (RPC contract 2.1.0). `node.set_grounding_audit` becomes the only sanctioned
  write path for node grounding-audit records — it stores the result of an
  independently produced grounding check with a mandatory `report_ref` naming
  the record it summarizes, stamps the timestamp engine-side, and is legal in
  the same review window as posterior writes; honest fail/partial results are
  recordable data, and `node.promote` keeps gating on `pass`. A campaign-store
  audit had flagged that promotion was unreachable without direct store edits,
  which are not a sanctioned path. `node.rewrite_provenance` corrects a single
  allowlisted provenance field on generated nodes — currently
  `novelty_delta.closest_prior`, whose contract requires a URI or survey ref
  key of the closest prior work rather than a campaign node id (the recorded
  defect that motivated the method). The corrected value is validated against
  the node's own retrieval receipts (URI-shaped values must be receipted; node
  and idea ids are rejected), the engine-assembled novelty-delta card claim is
  rewritten in the same mutation so card and trace cannot diverge, and every
  correction is appended to the engine-owned, import-reserved
  `operator_trace.inputs.provenance_rewrites` history while the archived
  generation pack retains the original value — original (content-pinned) →
  corrections → current stays auditable. Both methods carry prepared/committed
  idempotency with crash-recovery probes; node `grounding_audit` records (and
  the C2 handoff embedding them) gain an optional `report_ref`.
- **Citation-triangulation: benchmark-validated admission and identifier
  disciplines.** The comparator now folds a trailing version suffix on
  preprint-registry (`10.48550/arxiv.`) DOIs, whose DataCite identifier is
  version-agnostic, with negative controls locking that distinct identifiers
  never merge and that the fold never fires outside that registrant prefix.
  SKILL.md gains three operating rules validated in a public benchmark
  evaluation of the skill as a citation-hallucination detector: a same-work
  admission rule for fetched records (identifier equality, or a strong title
  match, or a weak title match plus a shared author family name — retrieval
  admission at least as strict as the comparison it feeds), interpretation
  guidance for identifier-only disagreement (a preprint-registry DOI and a
  publisher DOI are two legitimate identifiers of one work), and an advisory
  preprint-presented-as-published check that stays outside the verdict. The
  comparator's test suite is now wired into CI.
- **Evidence-first idea-posterior reasoning and complete IR binding.** The
  standalone detailed page now reconstructs static evidence-to-conclusion
  paths from the compiled IR, showing concrete observations, authored
  likelihood rationales, structural criterion updates, and both supporting
  and lowering effects before Gaia's raw model report. Raw Gaia diagrams are
  labelled as generative probability-model graphs whose hypothesis-to-evidence
  arrows are distinct from reader evidence flow. The package contract now
  requires `__all__ = ["worth"]` and checks that `worth` is the unique exported
  conclusion at extraction, rendering, and writeback. Package references and
  detailed-page manifests bind the exact `.gaia/ir.json` bytes, covering
  exported-root metadata omitted by Gaia 0.5.0a4's internal `ir_hash`; older
  packages and references migrate by setting the export, marking authored
  infer explanations with `reader_reasoning:`, declaring each observation's
  evidence family and correlation model, and re-extracting.
  Infer rationales use an explicit `reader_reasoning:` authorship sentinel;
  generic criterion prose and anchor-only notes cannot satisfy that contract.
  Raising `tension_resolution` updates now require an explicit idea-specific
  `resolution_evidence` class, so evidence that merely establishes an open
  tension or proposes a future check cannot masquerade as successful
  resolution. Writeback cross-checks the matrix's recorded tension grade(s)
  against the compiled IR and rejects matrices that declare themselves stale;
  reviewer guidance also treats repeated observations with a shared cause as
  one evidential source rather than independent votes. Observe rationales now
  carry explicit `evidence_family` and `correlation_model` declarations;
  a family can contribute only one composite observation on one path to the
  exported conclusion because Gaia's separate likelihoods otherwise multiply
  even when their arrows meet at one claim. The reader page discloses every
  family occurrence and whether it can affect the posterior.
- **Argument-graph field-audit fixes + generation-bound deep-dive links.**
  From the first real-project render audit (data fidelity fully clean; all
  defects presentation-layer): grade chips are placed collision-free by a
  deterministic post-routing pass; card statements are never shortened
  (cards grow with their text — the audit's clipped statements were scope
  limits); narrow viewports open at a readable scale floor and pan; source
  anchors are whitelist-classified into links (http(s) and relative
  Markdown paths only, fragment-aware, plain character set) versus plain
  machine-readable text. Each card's detail panel now deep-links its exact
  case-preserving node section in a self-contained,
  directly local-file-readable `docs/detailed-reasoning.html`. A PEP 723
  standalone renderer uses Pandoc for Markdown and MathML, Mermaid CLI for
  static embedded SVG, and pinned nh3/Ammonia sanitization; raw HTML, active
  URL schemes, event handlers, and scripts cannot enter the page. A manifest
  written last binds
  exact SHA-256 digests of current beliefs, compiled IR, Markdown, and HTML.
  The graph independently verifies all four, so missing, edited, malformed, or stale
  artifacts yield no deep-dive link. Editing the Markdown requires the
  documented HTML-then-argument-graph regeneration order; every optional
  render remains non-fatal to posterior extraction.
- **Statement-first argument-graph render (`argument-graph.html`).**
  `skills/idea-posterior/scripts/render_argument_graph.py` renders a compiled
  and inferred Gaia package (`.gaia/ir.json` + `.gaia/beliefs.json`) into one
  self-contained interactive HTML page: every node card carries the node's
  full statement (variable labels only as small card headers), each `infer`
  is drawn as an arrow from the evidence into the claim it updates — solid
  blue when it raises belief, dashed warm red when it lowers it, line width
  plus a weak/substantial/strong chip carrying the likelihood ratio — and
  clicking a card opens the statement, posterior, likelihoods P(e|h) and
  P(e|not h), rationale, and source anchors. Deterministic layout computed at
  render time (observed evidence → intermediate claims → root claim), no
  external dependencies, light/dark themes. `run_infer_and_extract.py` now
  emits this page after inference instead of gaia's `starmap.html` (the
  superseded page is removed; `starmap.svg` and the detailed-reasoning
  `docs/` render are unchanged), and the portfolio status report links
  `argument-graph.html`.
- **Third-party agent roster (`agents.json`) + roster-wired review panels.**
  A user-level (`~/.nullius/agents.json`) or project-level
  (`.nullius/agents.json`) file declares each model family's execution runner
  and model strings, a `cross_family_minimum` policy floor, and an honest
  degradation to native subagents when the roster cannot field that floor —
  documented in `docs/AGENTS_FILE.md` with a template at
  `docs/examples/agents.example.json`. `review-swarm`, `derivation-verify`, and
  `idea-pairwise-match` resolve their panel composition from the roster;
  explicit CLI arguments still win, a missing file behaves exactly as
  native-only, and unavailable families are recorded absent rather than
  silently substituted. The `pairwise_match_v1` artifact records the panel
  independence level (cross-family vs single-family native).
- **`node.import_generated` — the derived-node entry point of the idea engine.**
  One `generation_pack_v1` per generation burst (candidates with full provenance
  PLUS the operator's own rejected candidates with reasons); a committed
  operator-family arity table (`LiteratureMining` / `Mutation` / `Recombination` /
  `AnalogyTransfer` / `FailureRouting`); retrieval-receipt coverage of every
  evidence URI and a hard ban on the seed placeholder URI; survey-tension anchors
  and re-anchored gap anchors; non-novel `delta_type` rejection; engine-side
  deterministic idea-card assembly sharing the seed import's sanitize/hash
  authority (promote-gate compatible by construction); batch-atomic `max_nodes`
  budget enforcement; verbatim pack archival; and import-specific crash recovery
  that completes partially landed effects from the archived pack instead of
  re-minting ids.
- **skill `idea-generation`** — the Explain-stage generation discipline:
  evidence-delta triggers (`survey_updated` / `failure_recorded` / `manual`
  enabled; the rest reserved vocabulary), one candidate per structurally distinct
  anchor with per-anchor and per-burst quotas, mechanical dedup against every
  campaign node AND within the burst (deterministic hashed char-3-gram cosine
  with an exact normalized-text short-circuit; ≥ 0.95 auto-drop, ≥ 0.80 flagged
  pending human override), novelty stated as a falsifiable closest-prior delta
  claim (never an LLM novelty score), and pack assembly + submission scripts
  (stdlib Python ≥ 3.9) with anti-drift locks that read the engine contract at
  test time.
- **Adversarial-review hardening of the import path** (six-lens review, every
  confirmed finding fixed): the placeholder ban now scans every string in a
  candidate ("anywhere" means anywhere — gap anchors, receipts, references,
  novelty fields); `rationale_draft.references` and URI-shaped
  `novelty_delta.closest_prior` join the receipt-coverage rule; non-V0 operator
  families (`Mutation` / `Recombination` / `AnalogyTransfer`) are
  engine-rejected (`operator_family_not_enabled`) until their evidence
  disciplines land — prose is not a gate; LiteratureMining packs must pin the
  mined survey (`evidence_snapshot_missing`); recorded parent revisions must be
  ones the parent actually had (`parent_revision_invalid`); exact intra-pack
  twins (`intra_pack_duplicate`) and self-contradictory dedup records
  (`dedup_inconsistent`) are refused; prompt snapshots are now real
  end-to-end — archived inside the pack and hash-verified at import
  (`prompt_snapshot_missing`); the engine copies `novelty_delta`, the dedup
  record, and `target_admission_route` onto the node's trace and restates the
  delta as an auditable `llm_inference` card claim; pack artifact filenames are
  collision-guarded; node-log appends heal torn trailing lines instead of
  gluing onto them; stale campaign locks from provably dead processes are
  reclaimed and genuinely held locks surface as `store_locked` instead of a
  misleading schema error; `build_pack.py` fails closed on unknown dedup
  decisions, misaligned report indexes, and overrides that match nothing.
- **numerical-reliability-gate: G0 sets the required accuracy before any
  refinement.** Executing agents spent computation and review rounds on
  precision the result did not need, and the gate had no stopping point of its
  own. G0 (before G1) asks for the accuracy each use of the quantity requires,
  with its source (display digits, downstream sensitivity, comparison
  uncertainty; never method capability), takes the strictest use, budgets the
  error by source and combines it into a total by a stated rule (linear sum by
  default, quadrature only with an independence basis). A result is reliable
  (now G0-G10) only when the total error is at or below the required accuracy;
  refinement goes to the dominant source and stops when the total meets the
  target. A stricter check on the quantity itself is recorded, not blocking;
  diagnostic thresholds (residual, invariant, precondition) keep blocking and
  carry a `threshold_basis`. Every matrix row carries `required_accuracy` and
  `error_budget`. The new `scripts/check_reliability_matrix.py` checks a matrix
  with exact rational arithmetic on numbers that are zero or between 1e-300 and
  1e300 in magnitude, written in at most 400 characters. research-team member
  and verifier prompts stop at the required accuracy and report over-tight
  gates as findings. The lock `check-required-accuracy-anti-drift.mjs` and the
  checker tests run in CI. **Migration:** a reliability matrix written before
  G0 lacks `required_accuracy` and `error_budget`, which the checker requires
  on every row, and `total_error` for rows marked reliable; its rows need them
  before they are treated as reliable.
- **Skill frontmatter lock.** `scripts/check-skill-frontmatter-anti-drift.mjs`
  (in CI) parses the frontmatter of every tracked `skills/<dir>/SKILL.md` as
  YAML and fails, naming file and reason, when the block is missing, not on
  line 1 or contains a `---` sequence; when `name` differs from the directory,
  uses characters other than lowercase letters, digits and hyphens, exceeds 64
  characters or contains a reserved word (one recorded exemption,
  `claude-cli-runner`); when `description` is empty, over 1,024 characters or
  ends with a newline; when a key falls outside the six portable fields; or
  when the file is not valid UTF-8. `js-yaml` becomes a root devDependency.
- **MCP tool annotations, titles, server instructions and structured
  results.** Every MCP server lists readOnly/destructive/idempotent/openWorld
  hints derived from its risk table plus a per-tool behaviour hint (shared
  helpers `riskToAnnotations` / `toolAnnotationsFor`), a title per tool and a
  one-paragraph `instructions` string, and returns `structuredContent` beside
  the unchanged text block when the result is a JSON object (never for
  markdown, strings, arrays, error results or hard-truncated text, nor for the
  stored inner result that a project-mcp delivery replay returns). hep-mcp takes re-exported
  tools' risk levels and hints from the sibling packages' own tables. Tools
  that write files move from `read` to `write`: `openalex_search`,
  `openalex_filter`, `openalex_citations` (bulk JSONL export), `pdg_get`,
  `pdg_get_decays`, `pdg_get_measurements`, `pdg_batch` (result artifacts),
  `zotero_local` (attachment download copy), `inspire_validate_bibliography`
  and `inspire_detect_measurement_conflicts`; tools that replace files in place
  and the idea campaign topup/pause/resume tools carry the destructive hint.
  No `_confirm` requirement changes.
- **CI locks for publishable-package dependencies and source language.**
  `check-publishable-package-deps-anti-drift` (PLUG-01: rep-sdk has
  no internal dependency; pdg-mcp and zotero-mcp may depend on
  `@nullius/shared` only; shared stays a leaf) and
  `check-source-language-anti-drift` (LANG-01: no CJK characters in `.ts` and
  `.py` files under `packages/*/src`, outside `generated/` directories and lines
  marked `CONTRACT-EXEMPT: LANG-01`).

### Changed
- **Staged writes at fresh exclusive names.** Shared atomic writes, the openalex
  bulk export and content download, the idea-engine store and recovery log,
  arxiv-mcp extraction, download and rate-limit state, and graph-viz output stage
  at an unpredictable name created exclusively, check file identity before commit
  and cleanup, and commit by rename then directory fsync (new
  `writeChunksAtomicDurable`); the atomic-write lock scans every package,
  recognises import-bound write calls, and excuses the remaining sites line by
  line. Path containment at the remaining two-dot sites (idea-mcp, idea-engine,
  openalex-mcp, hep-mcp) uses the exact escape test; openalex-mcp compares real
  candidate with real parent.
- **The home directory is never a project root.** The shared harness-invocation
  verifier skips it (its `~/.nullius/` holds user-level data, not project state),
  and the CLI project-root search compares real paths so an alias of the home
  directory is still the home directory.
- **Process groups are signalled only while their leader is unreaped.** The
  orchestrator's MCP client runs each server under a Node anchor that owns the
  server's process group and stops it (SIGTERM, grace, SIGKILL) when the client
  goes away, so a reused group number is never signalled; a transport failure is
  reported with its cause on every tool-call path, and a server ended by a signal
  is named. The Python supervisors (the claude, kimi and opencode process budgets,
  the gemini runner, the independent reproduction check, `run_multi_task.py` and
  its smoke helper) wait for a CLI without reaping it (kqueue on macOS, `waitid`
  with `WNOWAIT` on Linux), signal its group, reap last on every path, own
  `SIGCHLD`, and treat a child reaped elsewhere as unsupervisable.
- **hep-mcp research-output tools take a caller-chosen `output_dir`.**
  `hep_inspire_search_export`, `hep_inspire_resolve_identifiers`,
  `hep_import_from_zotero`, `inspire_parse_latex`, `inspire_theoretical_conflicts`
  and `inspire_search` (export mode, formerly triggered by `run_id`) write into an
  `output_dir` inside the admitted project root, reached through real directories
  only and never under `.nullius/`, `team/runs/` or `artifacts/hep-mcp/`, and return
  project-relative paths. A call never replaces an existing file, and a call that
  fails removes what it had published; if it cannot, the error names what is left
  (published files in `files_left` with an "outputs are incomplete" error, staging
  files in `staging_left` or `staging_path`, unflushed removals in
  `unflushed_directories`), and only a crash during publication
  can leave part of a set unreported (later calls naming those files are refused). These tools refuse a
  numeric limit that is not a whole number in range instead of using the default.
- Oversized hep-mcp tool results are truncated by UTF-8 bytes on a character
  boundary.
- **The computation bridge tools work only in the run's own directory.**
  `orch_run_stage_idea`, `orch_run_stage_content`, `orch_run_plan_computation`,
  `orch_run_execute_manifest` and `orch_run_progress_followups` admit
  `project_root` as every other front door does and require `run_dir` to be
  `<project_root>/artifacts/runs/<run_id>`, where the run's approval packets,
  proposals and team state are kept, so a run's records are never split; it may
  be spelled through an alias above the root, while a symbolic link below the
  root is refused, and so is one anywhere in the run directory, including every
  entry directly under `computation/`; only entries nested below the method's
  own real workspace directories under `computation/` are left to the manifest
  checks at materialization and preparation. The two staging tools
  take a required `project_root`. Workspace paths in manifests and method specs are
  refused for a `..` segment rather than for any two dots, so names such as
  `..data.csv` are accepted, and a method's files are never written through a
  symbolic link in the run directory.
- **hep-mcp reports failures that are not the caller's under their own codes.**
  A file-system failure while writing outputs or using the INSPIRE response
  cache (a full or read-only disk, a name too long, an unusable cache entry) is
  `UNSAFE_FS`; an INSPIRE answer that fails the checks of the search export or
  identifier resolution (a malformed page or record as the INSPIRE client returns
  it, a malformed recid, inconsistent pagination) is `UPSTREAM_ERROR`, marked
  `invalid_provider_answer`, and still ends the whole call instead of being
  recorded for one identifier. A
  search export that does not export every reported record gives one warning for
  the cause: `max_results` stopped it, or INSPIRE's pages ended before its total.
- **Run authority consolidated.** All newly created managed runs live under
  `artifacts/runs/<run_id>/`, with team and draft executor payloads in
  `research_team/` beneath the run. The team runner refuses any `--out-dir` other
  than the project's `artifacts` directory; the research-team RUNBOOK, project-map
  template, and prompt generators now say `--out-dir artifacts`. Historical
  `team/runs/<run_id>/` remains read-only evidence: listed, indexed, linked, and
  exported in place, never migrated or rewritten, and no new execution may reuse a
  historical id.
- **Project root is derived from the notebook's tree**, not from the physical location
  of a (possibly symlinked) team config; the config is still read through the resolved
  symlink.
- **Registration gate on projects without a launcher** reports current acceptance as
  unavailable and withholds the automatic fold instead of skipping; a missing launcher
  never grants an exemption.
- **Workflow recovery**: dispatch outcomes are persisted; pause, approval, and user
  constraints survive recovery; incomplete model output is rejected; call and deadline
  budgets are shared across retries; INSPIRE project context matches the advertised
  schema. Native computation binds an enabled A3 approval to
  the manifest, scripts, declared inputs, resolved executable bytes, environment, and
  policy; same-run continuation in place is unsupported.
- **Harness lightening** (two waves): delegation weight tiers, a science-object stall
  clock across run roots, violation quarantine that never destroys computation,
  health-aware same-tag resume, and a round-advance guard. The OMX salvage batch adds
  a manifest failure policy (`on_failure fail-fast|continue`) with fail-closed step
  gates and characterization locks for six previously untested live gate scripts.
- **Idea layer**: lifecycle demotion marks the posterior stale atomically, `rank.compute`
  is store-state aware, batched evidence-event RPCs, the Mutation operator family, a
  research-report contract, durable idea-card revision, citation-identity grounding,
  bound symbolic post-processing, and an interactive reader-surface validation
  contract; Gaia packages render without upstream Mermaid and SDK references are
  shared by version.
- **Version surfaces** move in lockstep to 0.6.0 (all workspace packages, the Python
  project-contracts package, MCP server descriptors, the compatibility matrix, and the
  skills-market catalog ranges).
- **Claude CLI lanes no longer load the operator's instructions or memory.**
  Auto memory and instruction files record earlier conclusions and the
  author's judgment, so a lane that loads them is not independent of the claim
  it checks. `claude-cli-runner` starts every lane with `--safe-mode` and
  `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`, and the login is kept. Measured
  with marker files to stay out: the user-level instruction file,
  `CLAUDE.md`/`AGENTS.md` of the working directory and its parents (home
  included), a subdirectory `CLAUDE.md` after a read, and auto memory; the
  stream's init event also shows the skills and agents of user-installed
  plugins and of the user's skill directory gone (built-in ones remain).
  Excluded according to the CLI documentation, not measured:
  `CLAUDE.local.md` and user-level rules files, managed-policy `CLAUDE.md`,
  user and project hooks, custom commands, output styles and MCP servers, and
  the git status snapshot; managed-policy settings and policy-configured hooks
  still apply, per the CLI. Each invocation writes `context_sources.json` into
  its attempt directory with these three lists and the admitted sources. Under
  `--live-capture` each attempt also writes `attempt_N.context_observed.json`
  from the stream's init event; a hermetic lane whose init event reports an
  auto-memory location, or that succeeds without an init event, exits `78`
  without retry and its answer moves to `OUT.not-hermetic`. review-swarm
  classifies that exit as `not_hermetic` (a configuration failure, not an
  outage). `--load-operator-context` restores the CLI's default loading and the
  records then state `hermetic: false`; independent review and derivation
  lanes must not pass it. The CLI's environment block, its agent identity line
  and the account e-mail address of the login still reach the lane. An
  `unknown option` error is a deterministic, unretried failure in the claude,
  codex, gemini, kimi and opencode runners, so a CLI that does not know
  `--safe-mode` is expected to fail instead of running with the operator's
  context (not tested against an older CLI). Only Claude CLI lanes are
  covered: the codex, gemini, opencode and kimi runners and the Native
  executor neither exclude nor record operator context, although
  review-swarm's guidance now requires its absence for input independence. A
  `not_hermetic` lane still triggers fallback, and a lane recovered on another
  backend carries no hermetic record.
- **research-team: the project-local Claude runner copy keeps operator
  context out.** `assets/run_claude.sh`, copied into projects as
  `scripts/run_claude.sh`, runs `claude --print --safe-mode` with
  `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`, carries the marker line
  `research-team-claude-runner: context-excluded`, and now carries the shared
  runner's deterministic-failure classifier, so usage, missing-command,
  authorization, quota and `unknown option` errors fail at once instead of
  being retried; it applies the exclusion but writes no
  `context_sources.json`.
  `run_team_cycle.sh` uses a project copy only when it carries the marker and
  `--safe-mode` as an option on every `claude --print` line (the asset has two,
  with and without `--model`, and `--model` is passed only when a member model
  is set; a flag in a trailing comment does not count).
  Otherwise, when a member uses
  the Claude runner through the project copy (no `--member-*-runner`
  override), the run substitutes the shared `claude-cli-runner` with a
  `[warn]` line and leaves the project file untouched; it refuses with the
  refresh command instead when such a member has a `--member-*-api-base-url`
  or `--member-*-api-key-env` option (only the project copy accepts them) or
  when the shared runner is not available. **Migration**, once per existing
  project: `cp <skills>/research-team/assets/run_claude.sh
  scripts/run_claude.sh`; for a customized copy, put `--safe-mode` on every
  `claude --print` line, export `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`, and
  add the comment line `research-team-claude-runner: context-excluded`
  (without the marker the copy is still replaced).
- **derivation-verify: lane request wording; provider refusals recorded.** Both
  executors ask lanes for "the full written derivation, as it would appear in a
  paper appendix: every mathematical step stated explicitly" instead of
  "COMPLETE original steps ... no sentence limit or truncation", which a
  provider safeguard stopped in 9 of 10 live Claude CLI calls (0 of 4 calls
  with reworded requests, a small sample); the lock rejects the old wording.
  In the CLI executor with live capture, a lane or comparator stopped by the
  provider is recorded as a refusal (`provider_refusals`, judge status
  `provider_refusal`), contributes no derivation or family, and does not mark
  its backend down; without live capture such a stop is an ordinary failure,
  and the Native executor records it only as unavailable. A tie-break may
  pick a refused family again.
- **derivation-verify: the comparator packet carries each lane's text twice and
  captured records at content level.** Each lane record carries its original
  text once as the structured `derivation` and once as `transport.raw_output`,
  or, when the output holds assistant text outside the selected JSON object, as
  `derivation_context` with the transport marking `raw_output_given_as`. The
  extra copies the packet carried during this release's development
  (`original_assistant_output`, `assessment_source`) are gone; input and
  execution spans are checked against the packet's own texts (the complete
  context, the `derivation_summary`, the transport record as the packet
  encodes it, or its decoded string values), and the Python packet is encoded
  with sorted keys. With live capture, `transport.captured_records` are carried
  per record: `by_reference` (path, SHA-256, size) only when assembly proves the
  bytes equal a shipped field, or, for the terminal result sidecar, the
  stream's own terminal event written with indent 2; a live stream as
  `content_blocks`, where the lane's own assistant, streamed or result text
  equal to a whole shipped field is replaced by a reference to it (user and
  synthetic messages stay verbatim), with only
  bookkeeping omitted (ids, timestamps, usage, cost and timing counters,
  status/thinking-token/rate-limit events, stream markers, empty thinking
  blocks, signatures); anything else inline verbatim. `artifact_refs` gain
  `size`. Measured at release on the capture-free 300-step test derivation,
  the two-lane comparator prompt is 67,538 bytes and three lanes 99,228;
  during this release's development the same construction had reached
  190,697 bytes for two lanes. On two real Claude streams with capture, the
  request bound (system prompt, prompt and an 8,192-byte reserve) is 95,823
  bytes for two lanes and 136,321 for three (one stream used twice) at
  release, against 900,126 bytes
  for two lanes before captured records were carried at content level; the
  default byte budget is 159,040. Material that still exceeds
  the byte budget is handled as the read-coverage entry below describes.
- **derivation-verify: what counts as a quote of a lane's steps.**
  Construction, applicability, diagnostic and method-risk spans count only in
  the text outside every answer-shaped JSON object (the selected object and any
  other decodable object with a `canonical_answer` or `derivation_summary`
  key) or in the structured derivation as read (decoded from its JSON
  quoting); fields such as `derivation_summary` are never quotable steps, and a
  quote may not join text from the two sides of such an object. Line endings
  (CRLF, CR, LF) compare as equal in both executors and in research-team's
  construction-quote checks; any other character difference still refuses.
- **derivation-verify: read coverage, not length, decides whether long lane
  material counts.** Material within the conservative byte budget travels
  inline as before. Above it, the complete material still travels inline and
  counts only when the comparator's own runtime capture shows token usage
  within the window and no compaction; a judge that cannot observe usage (a
  non-Claude comparator, an injected host callable, or live capture off) is
  refused such a request before dispatch. When every lane fits, or every judge observes usage, one request
  holds all lanes as before; otherwise, and whenever no judge's single request
  gives a counted verdict, each lane is assessed in its own request (counted
  only with span-backed `answer_support`), a joint request clusters the
  canonical answers, and an explicit method risk gets one request per lane
  pair; `request_capacity.comparison_form` records `single_request` or
  `per_lane`. The per-lane form gives up a comparison: no request reads two
  lanes' bodies except the pair requests of an explicit method risk, so a lane
  copied from another is not seen there (a live run with two accidentally
  byte-identical lanes was caught by the single request, which reads both
  bodies), and each judge makes 1 + n (+ pairs) requests instead of one. Only material beyond four bytes per token of the window is frozen
  into read-only part files that a Claude CLI comparator reads with
  Read/Glob/Grep; its verdict counts only when the capture shows every byte of
  every part returned exactly, otherwise it is unavailable as content not
  completely read, never truncated. The Native executor and injected host
  callables observe neither token usage nor file reads, so there all material
  above the byte budget stays unavailable. Live limitation: the frozen-file
  reading path is stopped by the provider's `reasoning_extraction` safeguard
  in most live attempts (with the reworded reading requests 2 of 4 sessions
  ran without a stop; the shipped prompts differ from those by two wording
  fixes and one span sentence;
  one Read per turn, a different model or disabled thinking did not remove
  the stop), so such material is usually recorded as
  `provider_refusal` and does not count. The inline forms above the byte
  budget were run live with stand-in lanes, in requests of 294,341 bytes
  (single form) and 175,438 and 255,382 bytes (two per-lane requests): both
  runs converged, with no provider stop and no compaction. Every source span must be one
  contiguous exact copy; joined passages and ellipses refuse. review-swarm's
  authority-key creation and reads serialize on a lock file.
- **Delegation time boxes are sized from measurement** (research-team /
  research-harness). Delegated tasks were repeatedly killed by time boxes set
  too short. The delegation budget contract's `time_box` now carries `basis`:
  `measured` (`unit_seconds` from a single-unit dry run times `units`; `seconds`
  must be at least that, `TIME_BOX_BELOW_MEASURED_NEED` otherwise; required
  when the contract declares a full-scale launch) or `declared` with a
  one-line note and an explicit `launches_full_scale_computation: false`; the
  two forms do not mix. A time-box re-budget (`retry_of` with
  `exhausted_budget: time_box_seconds`) names its kind (`advancing_extension`
  or `rebudget_after_wrap_up`) and records progress; an advancing extension
  must cover both the whole-run projection and the latest-interval rate, and
  its two observations are adjacent lines of a named probe log, newer than the
  previous extension's (the gate does not open the log; a reviewer checks the
  rows). There is no fixed extension count; a stalled run is wrapped up.
  review-swarm's guidance is to size an explicit hard cap from the recorded
  `elapsed_secs` of comparable seats, and derivation-verify's
  `run_multi_backend.py` has no hard deadline by default (was 900 s).
  **Migration:** an active delegation contract needs a `time_box.basis`, and a
  time-box `retry_of` amendment a `kind` and `progress`, before its next
  preflight.
- **Six long SKILL.md files moved reference text to `references/`.**
  numerical-reliability-gate, research-harness, idea-posterior, research-team,
  review-swarm and research-integrity move reference-grade sections verbatim
  to `references/*.md` behind one-line pointers; Closeout (research-harness),
  the convergence check (review-swarm) and the Output section
  (numerical-reliability-gate) move earlier in their files. No rule, gate or
  wording changes; the locks that pinned moved text read the reference files.
  The skills-market manifests of idea-posterior, research-harness,
  research-integrity and review-swarm now include `references/`; a copy
  install must be reinstalled to receive the new files.
- **Cross-family review is preferred, not required.** Many users have one
  model family on their machine. review-swarm (skill text, README, packet
  skeleton, `review_one.py` banner) and deep-literature-review no longer say
  that result-bearing, public-surface or irreversible artifacts require a
  cross-family seat. They ask for a second seat from another model family when
  one is usable (the launcher's preflight says which; a seat's family is what
  its captured identity shows); otherwise a same-family second seat, recorded
  as `single_family` (a degraded round, never relabeled), taking the
  candidate-withheld route where the claim admits one (`--role
  source-extraction`, derivation-verify, an independent reproduction), else a
  fresh reader without the first seat's report, its input axis recorded as
  candidate-visible. The source-fidelity literal comparison stays mandatory;
  its reviewer is cross-family when available, otherwise a labeled
  single-family gate.
- **`CLAUDE.md` imports `AGENTS.md`.** The repository's `CLAUDE.md` no longer
  mirrors the governance sections of `AGENTS.md`; it is a short header and one
  `@AGENTS.md` import line, and rules are edited in `AGENTS.md` only.
  `check-governance-sync.mjs` now checks that shape: a regular file (not a
  symlink) whose only import, outside code fences and code spans, is
  `@AGENTS.md` alone on its line, carrying none of `AGENTS.md`'s section
  headings, and short.
- **CI runs the complete skill test suites.** `python-contracts-test` runs the
  full research-team, research-harness, derivation-verify (with sympy) and
  review-swarm pytest suites, and derivation-verify's native workflow transport
  node test; the research-team and research-harness per-file steps those
  suites already cover are folded into them (three review-swarm per-file
  steps remain),
  and the launch-authorization and literature-coverage locks accept the suite
  invocations as their wiring. Fifteen tests that had gone stale after
  deliberate code changes (13 research-team request-capacity, one
  derivation-verify transport, one review-swarm Gemini credential test) are
  brought onto the current contract without loosening an assertion, and the
  research-team old-capture decoy now sits where the capacity check reads it,
  so that test can fail.
- **figure-hygiene: a display that prints no value can pass the display gate.**
  The final display semantics gate as first written for this release
  demanded a non-empty `final_display` cell inventory, a printed
  decimal token per cell and at least one cell per selected quantity, so a
  curve, spectrum, field or contour drawn as continuous marks had no honest way
  through `check_display_acceptance.py`. `final_display` now accepts
  `prints_values: false`, closed to the reader purpose and the reviewed,
  byte-pinned final surfaces (which carry no `format`); verdict bindings, the
  overview figure and the main-surface rule are unchanged, and every surface
  under that declaration is scanned whatever its name (UTF-16 through its
  byte-order mark, anything else as ASCII-compatible text) and refused if it
  carries a table marked `data-results` (`printed-values-undeclared`); that is
  the only mechanical check, so values printed as plain text, in an unmarked
  table, in SVG text or in a PDF or PNG rendering are not detected. An empty
  `cells` list is still refused. In the full form a selected quantity drawn as marks beside printed
  cells (a curve with a printed headline value) is listed in the new optional
  `drawn_quantities` and may omit `raw`/`components` in the inventory; a
  selected quantity that prints no cell and is not listed there is still
  refused, as is a listed one that prints a cell, and a quantity that prints
  any cell must still print all its components. A parser assertion on odd
  markup is now a `semantics-unreadable` finding instead of a crash without a
  payload. The coverage lock pins the declaration, the guard and their controls.
- **Development contract aligned with the code for LOG-03, REL-01, SYNC-02,
  PLUG-01 and LANG-01.** Five rules of `meta/ECOSYSTEM_DEV_CONTRACT.md`
  never matched any implementation; each now states what the code does and
  names the check that enforces it. `make release` runs the full release
  gate (build, `codegen-check`, both version checks, catalog regeneration
  with `git diff --exit-code`, skill tool-name lock); it is a local pre-tag
  gate that CI does not run, and it regenerates the catalogs in place.
- **hep-mcp: `tool_catalog.{standard,full}.json` are deterministic.** The
  `generated_at` and `commit` fields are gone; the files hold `mode`, `count`
  and the sorted `tools` only, are generated with `HEP_ENABLE_ZOTERO=1`, and
  `tests/contracts/toolCatalog.test.ts` holds them byte-identical to the
  runtime registry.
- **orchestrator: ledger `event_type` must be a lowercase identifier**
  (`^[a-z][a-z0-9_]*$`); `appendLedger()` and `saveStateWithLedger()` throw
  before touching any file otherwise. The vocabulary stays open. The ledger
  read model now maps `planning_started`, `execution_completed` and
  `execution_failed`, so a computation run's ledger-derived status no longer
  stays `running` after it finished.

### Fixed
- **A case-folded name stands in for a recorded file only when it is that file.**
  `run_storage.py check` and `stow` treated a name differing only in letter case
  from a recorded entry as that entry whenever `core.ignorecase` was set, so a
  distinct file on a case-sensitive file system carrying that setting was neither
  reported nor stowed; the fold now requires the same device and inode.
- **Complete reviewer output through capacity checks.** The Claude CLI runner
  assembles the complete, ordered assistant text from its stream log (raw tool and
  thinking events stay in the log), and the review-capacity checks in research-team,
  derivation-verify, and the notebook review batches bind that complete output by
  hash to the frozen runtime capture; a capacity verdict is unavailable unless the
  complete original output is bound.
- **Forty-nine test regressions** introduced by the run-authority consolidation
  (canonical project roots, plan timestamps, raw dispatch) are fixed at the source in
  the CLI run path, execution-plan materialization, path safety, verification, and the
  workflow runtime; eight research-team runner integration tests are brought onto the
  current contract.
- **Trace verbs** normalize path-shaped run ids, refuse ids neither disk nor ledger
  knows (nearest real ids named), and print the post-write validity, so a misaddressed
  `void` can no longer strand a run silently; control-plane paths under `.nullius/` (its
  `backups/` included) no longer demote stamp honesty.
- **Atomic writes** across parents satisfy the durability contract (quarantine moves).
- **project-mcp** enforces harness invocation before dispatch and stops the whole
  process group on timeout.
- **Dead TeX label/reference/figure extractor** repaired (broken raw-string regexes had
  disabled that preflight); markdown-hygiene no longer flags code-labelled links as
  bare references; julia-perf suites load under Julia 1.12 world-age semantics.
- **Pairwise judge panel: votes are bound to the exact rendering they answered,
  and independence claims are mechanically backed.** Two review-driven lanes
  (six rounds and a three-round follow-up of dual cross-family review; ~19
  independently verified findings fixed between them). The panel report records
  a composite prompt digest (rendered body + judge system prompt + native
  binding-block template) that assembly recomputes and injected native replies
  must echo, failing the seat on a missing or mismatched echo; stale
  panel_valid reports are invalidated the moment execution starts. The roster's
  uniqueness rules (one dedicated route = one family; no duplicate
  (runner, model) pairs) are enforced at parse time; direct-runner execution
  identity is keyed on the physical file (device+inode), so case aliases,
  hardlinks, and env-redirected paths of one script collide; any --runner
  override among counted votes stamps independent_runners=false; project
  roster discovery stops at the git root and reports a user-level file as
  user-level even when \$HOME is itself a git repository; panel shape follows
  the documented usable-family definition (declared available AND runner
  executable present), so missing CLIs trigger the honest native degradation.
- **All three agents.json parsers reject unknown keys at every level**
  (top/family/policy, with top-level `_notes` as the one sanctioned comment
  carrier), closing the strictness split where a misspelled family field was a
  parse error for one consumer and a silently vanished field for the other two.
- **Skill artifact ids converged to the engine 8-char short-id convention.**
  `idea-pairwise-match` (validator, minting, docs, fixtures) and
  `idea-allocation` (deterministic sha256-derived `decision_id`, id validation,
  fixtures) both matched the engine schemas' `^[0123456789abcdefghjkmnpqrstvwxyz]{8}$`
  contract only on paper before; each now carries an anti-drift test that reads
  the engine schema pattern at test time, and Python-side validation uses
  `fullmatch` so a trailing newline cannot slip past the `$` anchor.
- **Cross-suite pytest collection defect**: allocation tests no longer import
  `conftest` as a module (first-loaded conftest shadowed the rest when several
  skills' suites ran in one pytest invocation).
- **Skill specification fixes.** The derivation-verify and
  numerical-reliability-gate descriptions are trimmed below the
  1,024-character cap; a trailing newline escape is removed from the
  descriptions of derivation-verify, hep-calc, pdg-lookup, zotero-import and
  research-team; citation-triangulation, figure-hygiene, julia-perf and
  literature-graph-builder define `SKILL_DIR` before their first pasted
  command; paper-reviser (English and Chinese) states that `--writer-model`
  and `--auditor-model` are required with `--run-models` outside `--dry-run`
  and that claude-cli-runner and gemini-cli-runner must be installed; hep-calc
  lists PyYAML as a prerequisite and `check_env.sh` hints when it is missing,
  without changing its ok decision or JSON output.
- **MCP servers start through symlinks.** The arxiv, hep, hepdata, openalex,
  pdg, zotero and idea MCP entry points compared `process.argv[1]` with the
  module URL without resolving symlinks, so a start through an npm bin link, a
  symlinked checkout or macOS `/tmp` exited 0 after about 300 ms with nothing
  on stderr and no server (reproduced on hep-mcp). They now use `isMainModule()` from
  `@nullius/shared`, which resolves both sides through `realpath`. Launch tests
  through symlinks cover arxiv-mcp and hep-mcp; the other five use the same
  helper, covered by its unit tests.
- **Locks started through a symlinked path.**
  `check-portable-paths-anti-drift.mjs` and `check-unreachable-modules.mjs`
  exited 0 without checking when started through a symlinked path; both now
  resolve both sides of their start check through `realpath`.
- **Optional budget fields are published as optional.** Ten tools
  (`hepdata_search`, `openalex_search`, `openalex_filter`,
  `openalex_citations`, `inspire_topic_analysis`, `inspire_network_analysis`,
  `inspire_trace_original_source`, `inspire_find_crossover_topics`,
  `inspire_cleanup_downloads`, `inspire_validate_bibliography`) listed
  omissible limits, nested options included, as `required`; what parses is
  unchanged. The schema converter targets JSON Schema draft 2020-12 and emits
  no `$schema` keyword; MCP reads such a schema as 2020-12, and no emitted tool
  schema changed from the switch.
  `findRequiredKeyMismatches` in `@nullius/shared` compares every `required`
  list with what the parser accepts and runs over every tool in the contract
  tests of the MCP packages, project-mcp included.
- **Budget bounds survive `.describe()` and `.meta()`.** `openalex_search`
  (`max_results`, `sample`), `openalex_filter` and `openalex_citations`
  (`max_results`) published zod's generic integer range instead of their
  declared bounds, also through hep-mcp; the bounds now sit on the inner
  parsing pipe. `findBudgetBoundMismatches` compares each budget field's
  published type, minimum and maximum with what it accepts, over every tool of
  all eight MCP packages.
- **Thinking-enabled Claude live-capture streams are read.** The
  complete-text collector `complete_assistant_text.py` (claude-cli-runner, with
  a copy in review-swarm; used by claude-cli-runner's `process_budget.py`,
  review-swarm's `runtime_capture_observation.py` and research-team's
  `request_capacity.py`) mapped a snapshot's list position to the block index,
  but Claude Code sends one snapshot per block, so every thinking-enabled
  Claude live-capture run was refused with "content block type changed".
  Snapshots now align to the latest started block of their message;
  inconsistent streams still refuse. A response stopped with
  `stop_reason: "refusal"` never completes, so such a run now fails even when
  the CLI exits 0. review-swarm's `verify_capture_observation` refuses a
  missing runtime observation as `unavailable: runtime observation missing:
  <path>` instead of a bare `FileNotFoundError`.
- **Scaffold `AGENTS.md`: `nullius trace stamp <run_dir>`.** The project
  scaffold's `AGENTS.md` template said `nullius trace stamp <run_id>`; the
  command takes a run directory. A project scaffolded earlier keeps its
  `AGENTS.md` (an existing one is never rewritten) and can correct the line by
  hand.
- **Public documents corrected against the code.** Statements the code
  contradicts are corrected in the README and Chinese README, Quickstart,
  Architecture, Project Status, the migration, agents-file, positioning and
  run-storage guides, the orchestrator README and `orch_*` tool specification,
  the development contract's rule statistics and several package READMEs.
  Among them: the research-harness market entry declares skill packs in
  `depends_on`; idea-mcp always needs `IDEA_MCP_DATA_DIR`, pointing outside
  the development checkout; hep-mcp re-exposes provider tools under their own names
  (`arxiv_*`, `openalex_*`, `hepdata_*`, `pdg_*`, `zotero_*`); the OpenAlex
  contact variable is `OPENALEX_MAILTO`; `PDG_TOOL_MODE=full` adds
  `pdg_batch`; installer examples pass `--source-root`;
  `orch_run_execute_manifest` returns an A3 approval request first only when
  the `compute_runs` gate is enabled or an A3 approval exists for the run;
  fleet claims carry a lease (default 60 s) that `orch_fleet_worker_poll`
  renews; an explicit `--agents-file` / `--roster` path that does not exist is
  an input error; the migration's step 5 creates `AGENTS.md` only when it is
  missing.
- **figure-hygiene: complete sidecar example restored; 0.6.0 migration note.**
  `references/display-semantics.md` now shows the complete provenance sidecar
  that SKILL.md carried before (`figure`, `data`, `script`, `style`, `command`, the `series_provenance` block
  with `table`, `series_column`, `fingerprint_column` and `check_command`, the
  `display_acceptance` block and the top-level `sha256` map); an earlier commit
  of this release had dropped it from SKILL.md without moving it. Migration note for the 0.6.0 final
  display semantics gate: since 0.6.0
  `check_display_acceptance.py` requires `display_acceptance.final_display` on
  every manifest, so a bundle written before 0.6.0 (plotted quantities, verdict
  bindings and an overview figure only) now returns `verdict_mismatch` with the
  finding `semantics-malformed` (`final_display must be an object`), plus
  `main-surface-not-covered` when the manifest has a top-level `figure`. Such a
  bundle keeps its historical value but grants no new display acceptance until
  `final_display` is added as the reference describes.

## [0.5.0] - 2026-07-05

### Changed
- **idea-engine restarted from island-evolution search + heuristic scoring to a
  probability-managed idea portfolio.** The search/eval runtime is archived (the
  `search.step` / `eval.run` executors, the built-in DomainPack subsystem, and the
  island / distributor / failure-library machinery are removed); the idea contracts
  and store are retained and evolved. `idea_node_v1` gains `posterior`,
  `lifecycle_state`, and `activation_condition` and drops `eval_info`; the
  abstract-problem registry is now caller-provided at `campaign.init` (no built-in
  domain packs); `rank.compute` ranks by an externally computed belief-graph
  posterior instead of the heuristic multi-dimensional score.
- **`idea-mcp` narrowed to the six `idea_campaign_*` lifecycle tools**, aligned to
  the restarted runtime surface.

### Added
- **skill `idea-posterior`** — decompose a research idea into source-grounded
  sub-criteria, encode a Gaia argument graph (`gaia-lang==0.5.0a4`), run exact
  inference, and write the posterior back to the idea store, under a
  parameter-honesty discipline (three fixed likelihood grades, a mandatory anchor
  on every number, MaxEnt fallback when an anchor fails review).
- **skill `idea-pairwise-match`** — criteria-committed, cross-family judged pairwise
  comparison between two idea nodes; the outcome enters the belief layer as one
  capped, non-eliminating observation. Judge input is rebuilt from validated
  structure only (anchored arguments under committed-criteria headings), never from
  verbatim author prose.
- **skill `idea-allocation`** — Thompson-sampling investment allocation from the
  posterior, plus activation-condition monitoring for waiting-activation ideas.
- **contracts** — `pairwise_match_v1` and `allocation_decision_v1` schemas.

## [0.4.0] - 2026-07-05

### Changed
- **Repository renamed: `autoresearch-lab` → `nullius`** (after the Royal Society motto
  *Nullius in verba*). One mechanical, repo-wide rename with no compatibility layer —
  the project is pre-1.0 and carries no backward-compatibility burden. Renamed surfaces:
  - package scope `@autoresearch/*` → `@nullius/*` (all 13 workspace packages, imports,
    workspace dependencies);
  - CLI front door `autoresearch` → `nullius` (bin name, help text, command inventory);
  - project state directory `.autoresearch/` → `.nullius/`, including the project-local
    launcher `.nullius/bin/nullius`, the `HARNESS` sentinel (kind
    `nullius_project_harness`) and the `HARNESS_INVOCATION` receipt (kind
    `nullius_harness_invocation`);
  - environment/constant prefix `AUTORESEARCH_*` → `NULLIUS_*`;
  - JSON-schema `$id`/`$ref` namespace `https://autoresearch.dev/...` →
    `https://nullius.dev/...` (identifier namespace only; schema content unchanged);
  - global scratch data root `~/.autoresearch/` → `~/.nullius/`.

  Existing external projects: staying on `v0.3.0` is a supported resting point. To
  migrate, rename the state directory (`mv .autoresearch .nullius`), delete the old
  launcher, run `nullius init --runtime-only` then `nullius init --refresh` from the
  project root; lifecycle state (`state.json`, `ledger.jsonl`) carries over unchanged.
  See `docs/MIGRATION.md`.
- **`kimi-cli-runner`: long-verification hardening.** New `--timeout-secs` per-attempt
  hard timeout (default 900 s, `0` disables) and `--raw-out` / `--stderr-out` options
  that preserve the last attempt's raw stdout/stderr for an auditable trace of tool
  calls, provider warnings, and partial output on long reviewer/verification runs.

## [0.3.0] - 2026-07-05

### Added
- **`research-writer`: manuscript result-traceability gate.** `check_result_traceability.py`
  binds every included figure and every origin-anchored result number in a manuscript to a
  traceability manifest entry carrying `run_id`, `code_rev` and `env_fingerprint`, with
  checksum verification and manuscript-root containment. Fails closed; exemptions are
  per-id only; structural failures are never exemptible. `figure-hygiene` cross-references
  the manifest as the figure-side instance of its reproduction bundle.
- **`research-harness`: opt-in independent reproduction check.** A manifest-declared entry
  command is re-run in a pristine checkout (worktree-first isolation) and declared expected
  values are compared under explicit tolerances; only full reproduction exits zero. Closes
  the accidental-contamination channels (uncommitted manifests, stale artifacts, environment
  leakage of original-tree code, escaping symlinks) and declares its threat model — accidental
  contamination, not adversarial manifests — on all limitation surfaces. Cross-referenced from
  `numerical-reliability-gate` G8 as that gate's strongest execution form.
- **`review-swarm`: opt-in two-phase review protocol.** With `--two-phase`, each reviewer
  first sees only a scope packet (no diff) and commits a declared-review-criteria block, then
  reviews the full diff against its own commitment; the contract checker requires every
  BLOCKING finding to land in a declared category or carry an explicit criteria-revision
  declaration. CLI-flag-only (project config cannot silently enable it); the single-phase
  default path is unchanged.
- **`citation-triangulation` skill.** Offline deterministic comparator for one citation's
  canonical metadata across two or more scholarly indexes (title folding across LaTeX/Unicode,
  author family-name sequences, year, normalized DOI); verdicts consistent / conflicted /
  insufficient_sources fail closed. Registered in the skills-market index and ecosystem manifest.
- **`numerical-reliability-gate` skill.** A convergence/reliability gate for numerical results (fits,
  integrals, eigenvalues, roots/poles): fold only values stable under refinement (G1, with coarse-grid
  mirage detection), agreed across `>=2` orthogonal methods (G2), validated by a method-agnostic
  invariant where available (G3, e.g. an argument-principle winding count over fixed-seed / threshold
  heuristics), regression-anchored to a known reference (G4), and degeneracy-honest (G5). Emits an
  auditable reliability matrix. The numerical sibling of `derivation-verify` (symbolic) and `julia-perf`
  (speed); registered in the skills-market index. Distilled from the f1(1420) three-body reproduction.

### Changed
- **`literature-survey` contract: saturation is now evidence-backed, not asserted.**
  `coverage.saturation = "saturated"` is only legal when recorded expansion rounds support it
  (final round screened at least one candidate and admitted zero new core papers); assemble and
  parse both mechanically downgrade unsupported claims to `coverage_incomplete` with a visible
  reason. `deep-literature-review` documents the per-round measurement procedure and lists
  fabricated round data as an integrity violation.
- **`claim-grounding` contract: `numeric_match` is now executable.** New
  `compareNumericClaim` helper (absolute / relative / uncertainty-multiple tolerance policies);
  a tolerance wider than the combined stated uncertainties yields `incomparable`, never
  `within_tolerance` (a falsification-gate instance). The stored `numeric_comparison` verdict is
  recomputed from recorded inputs on both assemble and parse; a computed mismatch mechanically
  downgrades the grounding verdict to `conflicting`; silently omitting uncertainties requires an
  explicit auditable attestation; stored numeric scalars must be finite.
- **`research-harness`: "anchor on the final adopted version" + reliability-gated fold-back.** Recovery
  First now resolves the *current adopted* parameters/method/configuration from the durable record (and
  any `superseded`/`voided` markers) and regression-anchors — the reference reproduces its known result —
  before trusting any variation; Fold Results Back folds in only `numerical-reliability-gate`-passing
  numbers.
- **Version lockstep at `0.3.0`.** Unified every workspace package version — plus the
  exported `VERSION` constants and the MCP server/client identity strings — to a single
  `0.3.0`, replacing ad-hoc drift across `0.0.1` / `0.1.0` / `0.3.0` (the front-door
  `@autoresearch/orchestrator` had been stuck at `0.0.1`, looking earlier than the
  libraries it owns). Versions now move together.
- Added `scripts/check-version-consistency.mjs` (CI-enforced) to keep package versions
  and `VERSION` constants locked in step.
