---
name: idea-posterior
description: "Assess the scientific merit of a research idea from verified evidence. Use for admission, evidence updates and posterior audits. Define six scientific questions, check close prior work, build a Gaia argument graph (gaia-lang 0.5.0a4), run exact inference and write its posterior to the idea store. Keep verification resources and panel preferences separate."

---

# Idea Posterior

The exported hypothesis `worth` states the scientific contribution that
would follow from the idea. The graph records the evidence for and against
that contribution. Its posterior is conditional on the chosen hypotheses,
likelihoods and sources. It gives neither a calibrated probability of success
nor a recommendation about spending time or money.

## Scope and boundaries

- **Gaia owns the belief layer only**: argument structure, posterior
  computation, and updates from verified evidence.
- The admission decision procedure (below) runs before any graph exists; its
  verdict is recorded as an artifact, not as graph content.
- Whether a cited source actually supports a claimed statement is verified
  with the `claim-grounding` skill; this skill consumes those verdicts as
  anchors and does not re-implement source verification.
- Numbers from trial computations enter the graph only after the existing
  numerical disciplines have passed: `numerical-reliability-gate` for
  numerical soundness and the independent reproduction check taught by
  `research-harness`. This skill does not re-teach either.
- Resource allocation and match scheduling are portfolio-scheduler concerns;
  keep a preference separate from independently verified evidence.

## Installation and version pin

Writeback requires `research-team` for literature ledgers and its dependency
`citation-triangulation` for source identity. The market installs both
alongside this skill by default. For a manual copy, keep all three in the
same skills directory. Read-only extraction can run on its own.

Gaia is pinned to an exact version. Upgrading is an explicit, reviewed action,
never a side effect of environment drift.

```bash
uv venv .gaia-venv --python 3.12
uv pip install --python .gaia-venv/bin/python gaia-lang==0.5.0a4
.gaia-venv/bin/gaia --version   # first line must report 0.5.0a4 — stop if not
```

If the version check reports anything but `0.5.0a4`, stop and say so; the
skill's statement forms and parsing points are validated against this version
only. The Gaia-driving scripts below enforce the same check and print this
install recipe when the executable is missing or mismatched.

Materialize the authoring reference once per exact Gaia version, outside every
research package:

```bash
python3 scripts/prepare_gaia_sdk_reference.py
```

The command prints the cached path, normally
`~/.cache/gaia-sdk/gaia-lang-0.5.0a4/`; read its `CHEATSHEET.md` as the
authoritative statement reference for the pinned version, including the
Lindley–Jeffreys section referenced below. Never run `gaia sdk` inside an
argument-graph package: `gaia-sdk/` is regenerable authoring help, not graph
source, and must not be duplicated per idea.

Read [`references/renderer.md`](references/renderer.md) when rendering `docs/detailed-reasoning.html`, installing its toolchain or debugging its generation (the `Optional static browser renderer` section, moved there verbatim).

Read [`references/sync.md`](references/sync.md) when a project containing graph packages is synced to or opened on another machine (the `Moving between machines` section, moved there verbatim).

## Admission gate — before any graph is built

No idea enters this skill from generation as allocation-ready. Generation can
only produce candidates; posterior construction starts from independently
checked close-prior evidence, not from a generator score.

Not every idea deserves a graph. An idea is admitted only if it clears at
least one of the four routes below. Judge the routes on recorded evidence, not
on enthusiasm; each route names what counts as its anchor.

1. **Resolves an anchored open problem or tension.** The problem or tension
   must already be recorded in a survey artifact or stated explicitly in a
   citable source. The anchor is that recorded statement; "everyone knows
   this is open" does not qualify.

2. **Supplies a new mechanistic understanding.** The idea states a testable
   mechanism — what drives what, through which pathway — rather than
   re-describing a known result in new words. The anchor is what the
   mechanism explains or newly predicts, stated concretely enough to check.

3. **Provides a new computational or solution method.** Two obligations,
   both required. First, an impact chain: a list of currently uncomputable or
   impractical quantities the method would unlock, each item anchored in the
   literature as genuinely out of reach today. Second, the size of the
   advance must be supported by a trial computation or a complexity argument;
   a verbal claim of speedup or reach is not admissible evidence.

4. **Proposes a new theoretical framework or formulation.** Two obligations,
   both required, and checked at admission time. The equivalence obligation:
   the framework must reproduce results already established in the framework
   it would replace or generalize — reproduce them now, not promise to. The
   generative obligation: at least one object, question, or computation that
   the old framework cannot naturally express or carry out must be exhibited
   as expressible and workable in the new one; a trial demonstration
   suffices. Missing either obligation, the idea is classified as
   repackaging and is not admitted.

Not admissible on any route: fitting a small amount of data with functions of
no assigned meaning — no mechanism, no new prediction, free parameters traded
for goodness of fit. Parsimony (how many phenomena are explained and predicted
per free parameter) is a useful supporting signal in close calls, but it is a
signal, not a doctrine.

Record the verdict as a `gate_result` in the idea's artifact directory:

```json
{
  "artifact": "gate_result_v1",
  "idea_slug": "example-idea",
  "verdict": "passed",
  "route": "open_problem | mechanism | method | framework",
  "anchors": [
    {"statement": "what the anchor establishes",
     "reference": "survey artifact section or citable source"}
  ],
  "rejection_reason": null,
  "date": "YYYY-MM-DD"
}
```

Framework-route ideas may enter with a low initial posterior. Both
obligations are still checked at the gate — equivalence by actual
reproduction, the generative obligation by its trial demonstration. What
accumulates afterwards is *further* generative evidence beyond that first
demonstration, entering as appended observations (see revival semantics
below). Admission says the idea deserves a graph, not that the graph starts
high; an idea with neither reproduction nor a trial demonstration is not a
low-posterior admit, it is a rejection.

## Close-prior literature gate — before posterior or portfolio scoring

Before building or updating a Gaia graph, before running `node.set_posterior`,
and before any portfolio surface may treat the idea as allocation guidance, the
idea must have a `literature_survey_v1` or equivalent close-prior artifact and
a close-prior matrix. If either artifact is missing, stop: the idea is still a
candidate or reconnaissance item, not posterior-ready.

The survey must show snowball discovery, not a one-shot topic search:

- `seed_search`
- `backward_references`
- `forward_citations`
- `critique_specific_search`

Every expansion round records `expansion_candidates_screened` and
`new_core_papers`. `saturated` is legal only when the final measured round did
real screening and admitted zero new core papers; if the final round still adds
core papers, or no real expansion round was measured, the status is
`coverage_incomplete`.

Snowball convergence is not sufficient by itself. The survey coverage receipt
must also bind to the detailed `literature_saturation.json` ledger: every core
source bibliography is reconciled, every extracted candidate has an explicit
disposition, unresolved identities remain coverage debt, and every core source
has a method-family audit grounded in its method text plus one explicit
`method_bearing`, `not_method_bearing`, or `coverage_debt` screening disposition
for every reconciled bibliography candidate. Negative as well as positive method
screening must cite source text; title/year queries cannot prove the absence of a
method line. Canonical identities must bind to exact-SHA local archives of
provider metadata or triangulation blocks, not self-attested remote pointers.
The separate display URL is not identity authority unless it is also the archived
canonical id or an explicit archived alias.
Both compact receipts must carry
the same project-root-bounded exact-byte `project://...#sha256:...` ledger ref;
the write gate resolves it, validates the raw bibliography pins, matches its
canonical core identities to the current survey, and recomputes the summary
counts/statuses. Any missing/stale/cross-ledger reference, summary mismatch, open
bibliography, disposition, or method-taxonomy gap keeps
the close prior at `coverage_incomplete` even when the terminal expansion round
adds no new core paper. Writeback also revalidates finite provider request bounds,
complete coverage of every declared query, terminal continuation/exhaustion and
known totals, page/cursor accounting, candidate discovery origin records, the exact core disposition
set, and bounded citation-graph coverage from the same ledger.

Every close-prior/core paper must be source-first and machine-readable:
`read_status` is one of `full_text_read`, `section_read`, `metadata_only`, or
`unavailable`; source links, read locators, and read sections are recorded; the
citation identity is triangulated across at least two independent providers
with verdict `consistent`; and the deep-read summary has a source-fidelity
audit with status `pass`. For `full_text_read`, the minimum checked regions are
introduction, formalism/method, results/discussion, and conclusion/outlook.
`metadata_only` and `unavailable` entries cannot anchor Gaia likelihoods.

Subagent literature audits are allowed only as discovery/synthesis input. The
main coordinator must verify source links, identity triangulation, source form,
quoted spans, locators, and summary fidelity before any extracted proposition
can become a graph anchor.

Gaia input is proposition-level, not paper-level. The allowed chain is:
deep-read paper -> extracted proposition -> claim-grounding quote and locator
-> mapped sub-criterion anchor -> `observe()` or `infer()` rationale. A paper,
paper count, provider metadata record, or subagent summary cannot directly
"count as a score."

For each observation that can change `worth`, identify its source in the
last clause of the `observe()` rationale.

- For a literature result, use `anchor: claim_grounding <source_link>`.
  Copy the proposition into the observation. Exactly one `gaia_anchors`
  entry in the close-prior matrix must have that source link and proposition.
  Whitespace may differ. Preserve case, signs and punctuation. The entry
  supplies `anchor_source: claim_grounding`, the checked `quote` and
  `locator`, and a `source_link` from a source-read matrix entry.
- For a measurement, derivation or calculation, use
  `anchor: artifact <reference>` with the actual record. Do not cite a
  literature source as an artifact. These observations require no paper
  entry. Disconnected notes and neutral paths add no observations to check.

Writeback verifies the correspondence between graph and matrix. Reviewers
still check that the source was classified correctly, that each quote at
the given location supports the proposition, and that other records exist
and support the observation.

Negative novelty claims ("no existing work does X") need reviewer gating:
close-prior matrix, critique-search record, closest-hit same-scope exclusion
reasons, and an independent reviewer check of the search terms plus the top
close priors' discussion/conclusion sections. Without that gate, write only
"not found in incomplete search" and do not use the claim as strong evidence.

If a later close-prior audit finds important missed prior work, take the idea
out of current guidance in the store: move the node to `needs_refresh` via
`node.set_lifecycle` — the engine marks the stored posterior `stale` in the
same atomic write (value and evidence count preserved as history), so the
store itself says the score is no longer current guidance; no separate
stale-echo write is needed. Re-running `node.set_posterior` with status
`stale`/`provisional` remains the path when the recorded values themselves
must change. When one evidence artifact demotes several nodes at once, use
`node.apply_evidence_event` — one call, one recorded evidence reference, one
engine-recorded event group across all the affected nodes' ledger entries.
Historical posterior records remain audit history, but they are not current
allocation guidance until the graph is rebuilt and `node.set_posterior` is run
again with a `current` result — the lifecycle machine has no shortcut edge
back to `admitted` from a demoted state; re-admission is always a fresh
posterior derivation.

## Six questions about scientific merit

Before evaluating candidates, record the questions, the scope of comparison,
the standards for support and refutation, and what evidence would change each
judgment. Use the same criteria across the comparison. Each criterion becomes
one idea-specific hypothesis in the graph. Their names correspond to the six
scientific dimensions in `idea-pairwise-match`.

| Dimension | Graph label | Question and evidence |
|---|---|---|
| Mechanism insight | `mechanism_insight` | What can we now explain, and why? Give a mechanism or organizing principle and a consequence that distinguishes it from a redescription. |
| Novelty | `novelty` | What is absent from the closest prior result under comparable assumptions? Cite the precise result and its limits. Look for earlier work that would erase the claimed difference. |
| Generality | `generality` | Which conclusions survive changes of setting or assumptions? Give independent examples and the boundaries where the argument fails. |
| New applications | `new_applications` | What specific problem becomes solvable or what new use becomes possible? Trace the proposed result to that use and cite evidence for the connection. |
| Problem significance | `tension_resolution` | Which important question does this answer, faulty premise does it reveal, or key uncertainty does it resolve? Show what changes for our understanding. Earlier accounts need not disagree. |
| Testability | `testability` | Which observable outcome or logical consequence distinguishes the prediction from a competing account? State what could refute it. The resources needed for a test play no part. |

Identify the closest results, alternatives and criticisms in the source
texts. Record their locations, the search for counterexamples and the
limits of that search. A panel judgment does not replace this work. If a
comparison uncovers a new source, verify the relevant proposition before
using the source once.

Each question needs an explicit proposition. When the evidence is missing,
state what remains unknown for that idea. Leave the claim without a prior
or likelihood connection and describe the gap in the report. A finding
on one question can enter the graph while the other five remain unknown.
No evidence means no update. Assign neither a zero nor a default vote.
No rule imposes equal weights. Justify each likelihood
on its own merits and avoid counting the same result along several paths.

For `tension_resolution`, identify the question, open assumption or gap in
the survey and cite what establishes its importance. Search for the strongest
competing account, contrary evidence or prior resolution. Record an unsuccessful
search explicitly. Without an anchored challenge, the weakest grade is the
ceiling for a supported resolution claim. A source that establishes only
the importance of the question provides no evidence for its resolution.

A raising likelihood into `tension_resolution` needs a derived mechanism,
a discriminating result, or a demonstrated partial resolution with a stated
scope. Mark its rationale before the anchor with one of
`resolution_evidence: mechanism`, `resolution_evidence: discriminating_test`
or `resolution_evidence: demonstrated_partial_resolution`. A prediction can
establish what a test would distinguish. A plan to conduct the test does
not establish the outcome.

## Parameter honesty discipline

This section is where the method stands or falls. A posterior computed from
invented numbers is worse than no posterior: it looks like knowledge.

- **Anchored facts are hard observations.** Anything already established by a
  survey artifact, a grounded claim verdict, or a passed trial computation
  enters as `observe()`, which pins the fact near certainty. Never soften an
  anchored fact into a guessed probability.

- **Soft inference uses exactly three likelihood grades.** Every `infer()`
  uses one of three fixed conditional-probability pairs, aligned with the
  Jeffreys evidence scale (Jeffreys 1961, *Theory of Probability*; modern
  treatment in Kass & Raftery 1995, "Bayes Factors", JASA 90:773):

  | Grade | Likelihood ratio | `p_e_given_h` | `p_e_given_not_h` |
  |---|---|---|---|
  | weak | 3 | 0.75 | 0.25 |
  | substantial | 10 | 0.90 | 0.09 |
  | strong | 30 | 0.90 | 0.03 |

  To let evidence lower a hypothesis, swap the two numbers of the grade —
  updates are symmetric in strength whichever direction they push. Free-hand
  decimals ("0.85 feels right") are forbidden; if none of the three grades
  fits, the evidence is probably not understood well enough to enter yet.
  The grades are written as **literal numbers** at the statement, never
  routed through variables or helper functions: literality is what makes
  the graph auditable line by line, and the extraction script refuses
  statements whose grade or note it cannot read as a literal.

- **Every number carries an anchor note.** The `rationale` of every
  `observe()` and `infer()` ends with `anchor: <artifact reference or
  resolvable URI>`. Review asks one question of every number: what does this
  trace to? A number whose anchor cannot be produced or does not survive
  `claim-grounding` is deleted — not adjusted, deleted — and the affected
  claim falls back to MaxEnt (Gaia's default when no prior or evidence
  binds). MaxEnt is the correct failure mode: honest ignorance beats
  fabricated precision.

  Every `observe()` rationale also declares exactly one stable
  `evidence_family: <token>` and one `correlation_model: single` before its
  anchor. The family identifies the underlying calculation, dataset, sample,
  literature claim-chain, or other evidence-producing source—not the wording
  of the observation. Gaia 0.5.0a4 multiplies separate `infer()` likelihoods;
  routing correlated observations through one shared claim does not encode a
  joint distribution and therefore does not make the votes independent. A
  family may have at most one observation on one likelihood-bearing path to
  `worth`. Completely redundant or correlated material is merged into one
  composite observed fact with one authored likelihood update. Repeated family
  labels are allowed only on disconnected source notes that cannot change
  the exported posterior.

  An `infer()` rationale also carries substantive authored prose before the
  trailing anchor, introduced by the explicit sentinel
  `reader_reasoning: <why the evidence changes the hypothesis>`.
  `rationale="anchor: ..."`, criterion text alone, and prose without that
  authorship sentinel are refused. The rationale contract is structural:
  authors may state criteria in the language appropriate to the idea, while
  the marked rationale records why the evidence changes that criterion at the
  selected likelihood grade. A classification alone gives no explanation.
  Field labels accept capitalization, spaces before the colon and full-width
  punctuation. Use one final `anchor:` clause. Preserve reference spelling,
  evidence-family tokens and scientific notation. Separate multiple references
  in an inference note with a semicolon and a space. Keep semicolons inside
  identifiers intact. Line wrapping or changing spaces in a scaffold sentence
  still leaves a placeholder.

- **Grade promotion for breadth.** A `generality` update may use the
  strong grade (ratio 30) only with evidence from at least three
  independent domains, each anchored separately. A single example supports
  at most the substantial grade. Counting domains means counting anchors, one per domain — an
  unanchored domain does not count. A raising strong-grade
  `generality` update must carry the domain list in its rationale as
  a machine-checkable clause, `domains: <one>; <two>; <three>` (three or
  more distinct names, `;` or `|` separated), before the trailing anchor
  note. End the list before adding more prose. Repeated names count once
  after Unicode, case and whitespace normalization. The source scan and
  compiled graph check both enforce the three-name minimum.
  Whether the listed domains are genuinely independent and genuinely
  anchored stays a review question.

- **Keep verification costs separate.** Record the time, effort, budget,
  equipment, readiness, access and convenience of checking each idea only
  in a planning note for the researcher. Exclude them from the assessment materials and all
  scientific judgments, including admission, priors, likelihood grades,
  evidence selection and counts, ordering and ties. A technically demanding
  experiment may still distinguish two predictions perfectly. A study of a
  method may establish its scientific reach by demonstrating what problems
  it solves. The expense of verifying that study is a separate question.
  Hold the scientific evidence fixed and vary the resource note to check
  that the posterior and evidence count stay identical. Read the rationales
  for indirect appeals to convenience, including ones labelled testability.

- **Comparing methods for the same task.** At scoring time, use only a
  rough estimate of algorithmic performance under the same target accuracy
  and resource budget. Derive it from the problem size, asymptotic growth,
  dominant operations and memory requirements. State assumptions and
  uncertainties, including where the expected advantage might disappear.
  Do not require measurements or run benchmarks for scoring. An estimate
  may inform a specific claim of new capability or novelty. Explain its
  limitations and count the argument once within the existing criteria.
  Never present it as an observed speedup, add a performance axis or
  compare the verification burden of different research directions.

- **Lindley–Jeffreys trap.** Testing a point hypothesis against a diffuse
  alternative manufactures enormous Bayes factors — a single observation
  driving a posterior above 0.99 or below 0.01 is the symptom. Match the
  level of commitment on both sides of every comparison (point against
  point, composite against composite) unless the theory genuinely demands a
  point value. The pinned CHEATSHEET carries a section on this trap; follow
  it whenever a distribution-level comparison enters a graph.

## Graph construction rules

- **One idea, one package, outside the tool repository.** Each idea's graph
  lives at `<project_root>/argument-graphs/<idea_slug>-gaia/` in the external
  research project — a directory for the reasoning graphs, kept distinct from
  the engine's `idea-store/` (which holds the idea nodes and their posteriors).
  Packages must never be created inside a development repository; the tool
  repository holds only the skeleton template and test fixtures.
  `gaia build init` creates a nested git repository inside the package; the
  scaffold removes that fresh, zero-commit repository so the research
  project's own version control can track the package. A pre-existing
  package with real git history is a different matter: absorb it into the
  project deliberately (move its history or accept the loss explicitly) —
  never delete a non-empty repository automatically.

- **The top-level claim is named and exported as `worth`, and gets no prior.**
  The package module must declare `__all__ = ["worth"]`; after compilation,
  `worth` must be the sole knowledge node marked `exported`. This is checked by
  extraction, both renderers, and writeback. A package with an empty or
  different `__all__` is refused with a migration command instead of producing
  an unmarked conclusion. The module variable name must be `worth` (extraction
  keys on that label). Never observe `worth`, set its prior, or use it as
  evidence for another claim. Its only role in an update is the hypothesis
  in `infer(criterion, hypothesis=worth, ...)`. In the compiled graph this
  puts `worth` in `premises` and the criterion in `conclusion`. Other claims
  can use a genuine external prior. A `register_prior` justification follows the same anchor
  discipline as every other number: it ends with `anchor: <artifact
  reference or resolvable URI>`, and a prior whose anchor fails review is
  deleted so the claim reverts to MaxEnt. No prior means MaxEnt, by design.

- **Reader roles are explicit metadata, not prose matching.** The scaffold
  marks `worth` with `reader_role="conclusion"` and its six structural
  criteria with `reader_role="criterion"`. Existing scientifically sound
  packages without these markers remain readable as long as they carry
  substantive infer rationales; the renderer labels their intermediate nodes
  conservatively. Role detection does not inspect prose. Independently, each
  of the seven reasoning claims must state an idea-specific research proposition:
  extraction, rendering, reporting, and writeback reject empty claims and the
  scaffold's generic axis sentences even after reflow. This prevents a comparison-axis
  definition from being presented as the explanation of an idea's score.

- **Evidence paths.** Only the six declared criteria can update `worth`
  directly. Anchored facts enter as
  `observe()`; an `infer()` updates the sub-criterion claim from each
  observation with a graded likelihood pair; a second `infer()` updates
  `worth` from the sub-criterion. Enter each piece of evidence once. If one
  source bears on several criteria, do not give it several scored paths: state
  the combined consequence in one composite observation and route it through
  one criterion path. Gaia 0.5.0a4 has no correlated-likelihood factor that
  would make several paths safe.

  Copying one observation into several observed nodes does not create
  independent evidence, and routing one observed node through several claims
  still duplicates its effect on `worth`. The extractor groups observations
  by their authored `evidence_family` rather than by prose or path strings and
  refuses either form of parallel worth-connected likelihood update. During
  review, compare family ids and anchors across criteria; assigning different
  ids to paraphrases of one source is a contract violation, not a route around
  the gate.

- **Mutual exclusivity is pairwise.** In gaia-lang 0.5.0a4, `exclusive()`
  takes exactly two claims; three or more raises `TypeError`. Expand mutual
  exclusivity over n rival hypotheses into all pairwise `exclusive()` calls.
  This is a recorded upstream limitation (see the issue log section).

- **Trial computation evidence.** A measured scientific consequence of a trial
  may enter as `observe()` only after passing the
  existing numerical disciplines (`numerical-reliability-gate`; independent
  reproduction check from `research-harness`). Its anchor names the passed
  computation artifact. An unchecked number does not enter the graph, however
  encouraging it looks.

- **Revival is just new evidence.** When new literature, a passed trial
  computation, or another verified observation arrives for a dormant idea, append the
  corresponding `observe()` and `infer()` statements, re-run inference, and
  write the posterior back. No revival approval step exists; the posterior
  moves because evidence moved. One store mechanic: if the node was archived,
  first move it back into the machine via `node.set_lifecycle` — to
  `needs_refresh` when it carries a posterior history, to `candidate` when it
  never had one (the engine enforces exactly this split, and forbids jumping
  from the archive straight to `admitted`) — then the fresh writeback
  re-admits it through the normal derivation.

## Interpreting a pairwise comparison

A `pairwise_match_v1` records a panel's preference between two ideas on
predeclared criteria. Preserve the full tally and the arguments. For a
research decision, check any new source or calculation raised in those
arguments. Use that evidence once and cite its source. Repeating a
judgment about the same material adds no independent measurement.

Keep each judge's research notes, criterion scores and preference in the
comparison record. Scores, margins and votes never supply automatic
likelihoods, priors or evidence counts. Historical graphs may encode
preferences or planning criteria. Preserve them as historical assessments
and prepare a separate graph from the scientific evidence for any new
decision. See [historical packages](references/migration.md).

## Workflow: three scripts

The scripts under `scripts/` do the mechanical part; judgment — what to
claim, which grade, which anchor — stays with the author. The inference and
writeback path is standard-library-only and drives Gaia or the RPC caller as
subprocesses. The optional detailed-page renderer uses the presentation
dependencies listed above. Every script prints a readable diagnosis when a
stage fails.

1. **Generate the package skeleton.**

   ```bash
   python3 scripts/gaia_package_scaffold.py \
     --slug my-idea --dest <project_root>/argument-graphs
   ```

   Runs `gaia build init my-idea-gaia` in the destination and writes the
   skeleton module: a `worth` claim plus the six sub-criterion claims, with
   comment guidance restating the likelihood grades, the anchor-note format,
   and the pairwise-exclusivity rule. The skeleton compiles as generated
   (all claims MaxEnt, no evidence). Refuses to overwrite an existing
   package. The freshly generated package is then hardened: the
   zero-commit nested git repository from `gaia build init` is removed,
   and the generated environment pins are retargeted to
   `gaia-lang==0.5.0a4` / Python 3.12 (gaia's own template still writes
   `>=0.4.4` / 3.13 — a recipe observed to break silently in the field);
   the init-time package venv is dropped so the next gaia run re-syncs it
   from the corrected pins.

2. **Run inference and extract the posterior.**

   ```bash
   python3 scripts/run_infer_and_extract.py \
     --package <project_root>/argument-graphs/my-idea-gaia
   ```

   First runs a static discipline scan over the authored modules. A
   statement passes only when the scan can *prove* it follows the
   discipline: probability pairs must be literal numbers in the three
   grades; rationales and `register_prior` justifications must be literal
   strings ending with an `anchor: <reference>` note; a raising
   strong-grade `generality` update must carry its `domains:`
   clause; statement names are resolved through import aliases, and
   referencing a statement name without calling it (assignment aliasing,
   passing it around) is itself a violation. Anything unprovable —
   non-literal grades, notes, or prior values, wrapper indirection — is a
   violation, not a pass (better to reject a sound graph than to pass an
   unsound one), and the script refuses to extract a posterior.
   `--allow-discipline-warnings` downgrades violations as an explicit,
   logged exception for deliberate exploration, but the extracted
   reference is then prefixed `exploration-only:` and the writeback
   script refuses to store it. What the scan does and does not promise is
   stated plainly under "Scan boundary" below; deliberately obfuscated
   authoring is review's business, and review stays the authority on
   substance either way. Named planning criteria are excluded even in
   exploration. Preserve older packages in place. The script checks prior
   compiled data and source names, then runs `gaia build compile`, verifies
   the six scientific hypotheses and that `worth`
   is the unique exported conclusion, runs `gaia build check`,
   `gaia run infer`, and — unless `--no-render` — renders a viewable graph
   after inference: an interactive single-file `argument-graph.html` built
   by the sibling `render_argument_graph.py` (no external dependency; open
   it in a browser). Every card on that page carries the node's full
   statement — short variable labels appear only as card headers — and each
   `infer` is drawn as an arrow from the evidence into the claim it updates:
   solid blue when it raises belief, dashed warm red when it lowers it, line
   width and a weak/substantial/strong chip showing the likelihood ratio.
   Clicking a card opens the statement, posterior, likelihoods P(e|h) and
   P(e|not h), rationale, and source anchors. HTTP(S) anchors and existing
   in-project Markdown anchors become links; project-root-relative artifact
   paths are rewritten relative to the graph page, while missing, escaping,
   non-Markdown, and engine references remain plain text. The run also emits a static
   `starmap.svg` when Graphviz is on `PATH`, Gaia's exact
   `docs/detailed-reasoning.md`, and — when the optional browser-render
   dependencies are present — a self-contained
   `docs/detailed-reasoning.html`. Its first section follows observed evidence
   through the authored likelihood rationales and criterion updates into
   `worth`; direct and indirect lowering paths are rendered alongside support.
   Pandoc supplies Markdown structure and
   MathML; Mermaid CLI runs once per Pandoc-identified Mermaid code block
   under strict security and its static SVG is embedded as an image data URI;
   source raw HTML is removed from the Pandoc AST and the final fragment is
   sanitized by nh3. Ordinary relative and HTTP(S) links survive, while
   active URL schemes, event handlers, and scripts do not. No browser-side
   renderer, server, CDN, or network request is needed when the page is opened
   directly as a local file. Gaia 0.5.0a4 can legitimately emit no Mermaid
   block when a package has one ordered module and one exported conclusion.
   In that zero-diagram case only, the renderer reconstructs Gaia's raw
   generative graph from the already validated compiled IR, marks the unique
   exported root, and states the premise/background arrow semantics. Unknown
   references or malformed graph records fail closed. If Gaia emitted any
   Mermaid block, the renderer preserves that source path and continues to
   require exactly one exported-root marker across the upstream diagrams.

   Read [`references/graph-reader-surface.md`](references/graph-reader-surface.md) when changing or accepting the argument-graph reader surface (visible-probability formatter, reader-surface contract, interaction-state evidence) (the reader-surface paragraphs, moved there verbatim).

   Each card's detail panel links to the exact case-preserving node fragment
   in the HTML page. The renderer accepts only Gaia's explicit empty anchor
   immediately preceding the matching node heading; missing, duplicated, or
   mismatched anchors fail closed, so a later same-named human heading cannot
   move the target. The link is generation-bound by
   `docs/detailed-reasoning.manifest.json`, which carries deterministic
   SHA-256 digests of the current `.gaia/beliefs.json`, the exact compiled
   `.gaia/ir.json`, the exact Markdown bytes, and the generated HTML bytes.
   `render_argument_graph.py` independently recomputes all four; missing,
   malformed, stale, unreadable,
   or escaping artifacts produce no `doc_href`. The HTML is installed first
   and the manifest last, so a crash can leave only an unverifiable page,
   never an authorized stale one. Rendering is optional. Before rendering,
   extraction reads the `worth` belief whose identifier matches the exported
   root. Extraction and both page renderers reject duplicate belief
   identifiers and a conflicting `ir_hash` in the belief file. The graph
   header reports only the exported root, even when other components
   have larger values. `evidence_count` counts distinct declared families with a unique
   likelihood-bearing path to that root. Disconnected notes and steps with
   equal conditional probabilities add no votes. If the raw observation
   count differs, the extractor prints both counts on stderr. The family
   labels alone cannot establish independence. A read-only estimate follows.

   ```json
   {
     "value": 0.8499,
     "evidence_count": 2,
     "gaia_package_ref": "project://argument-graphs/my-idea-gaia#sha256:..."
   }
   ```

   Read [`references/renderer.md`](references/renderer.md) when `detailed-reasoning.md` was edited by hand and the HTML and graph must be regenerated in the right order (the standalone-renderer order, moved there verbatim).

   `gaia_package_ref` is machine-portable by construction: research
   projects sync across machines, so the reference names the package
   RELATIVE to the project root — the nearest ancestor containing
   `.nullius/`, or an explicit `--project-root` — never as this machine's
   absolute path (path segments are percent-encoded; the form satisfies
   the engine's URI typing of this field). The `#sha256:` fragment is the
   SHA-256 digest of the exact `.gaia/ir.json` bytes. It deliberately does not
   reuse Gaia 0.5.0a4's internal `ir_hash`: that upstream hash does not change
   when an exported marker changes. Hashing the complete compiled artifact
   binds graph structure and exported-root metadata in one reference. A later
   recompile that changes either yields a visibly different reference.

   Read [`references/migration.md`](references/migration.md) when writeback rejects an older `#sha256:` reference or a package predates the current contract (the migration paragraph, moved there verbatim).

3. **Write the posterior back to the idea store.**

   ```bash
   python3 scripts/run_infer_and_extract.py --package <pkg> \
     --campaign-id <campaign> --node-id <node> --revision <reviewed_node_revision> \
     --project-root <absolute_project_root> |
   python3 scripts/posterior_writeback.py \
     --campaign-id <campaign> --node-id <node> \
     --store-root <store_root> \
     --literature-survey-json <artifact_dir>/literature_survey_v1.json \
     --close-prior-matrix-json <artifact_dir>/close_prior_matrix.json \
     --posterior-report-md <artifact_dir>/posterior_report_v1.md \
     --project-root <absolute_project_root> \
     --idea-rpc <repo>/packages/idea-engine/bin/idea-rpc.mjs
   ```

   Sends `{"method": "node.set_posterior", "params": {campaign_id, node_id,
   idempotency_key, posterior, literature_coverage}, "store_root": ...}` on
   stdin to the idea-engine thin RPC caller and fails loudly on an error
   response.

   The engine enforces the idea lifecycle machine around this write. A node
   fresh from seed import or generation sits in `candidate`, where posterior
   writes are rejected — declare the review first, so admission has a logged,
   timestamped start in the store:

   ```bash
   echo '{"method":"node.set_lifecycle","params":{"campaign_id":"<campaign>",
     "node_id":"<node>","idempotency_key":"<key>",
     "lifecycle_state":"admission_review"},"store_root":"<store_root>"}' \
     | node <repo>/packages/idea-engine/bin/idea-rpc.mjs
   ```

   Use the node revision returned after declaring review and recording any
   audits. If the node changes, review the latest card and extract again.
   An extraction without the target and revision is for inspection only.
   A `current` posterior yields `admitted`, required for formal ranking and
   deep investment. Other writes yield `needs_refresh`. Never set these states
   by hand around a writeback — the derivation is the single writer that
   keeps lifecycle and stored posterior consistent. The consistency runs in
   both directions: `node.set_posterior` remains the only writer of posterior
   VALUES and of the `current`/`provisional` statuses, while
   `node.set_lifecycle` (and `node.apply_evidence_event`) own the demotion
   half — entering `needs_refresh`, `admission_blocked`, or `archived` marks
   a `current` posterior `stale` in the same atomic write. If the admission gate
   instead finds named evidence missing, record it on the node as
   `admission_blocked` with an `activation_condition` (kind
   `required_evidence`) rather than leaving the review open. Before anything is sent, `posterior_writeback.py` runs the
   close-prior validator over the survey, matrix, report, and exact-byte-pinned
   detailed reconciliation ledger. It refuses a
   missing close-prior matrix, missing critique search, one-sided
   above-weakest `tension_resolution`, metadata-only Gaia anchors,
   untriangulated core-paper identity, failed source-fidelity audit, or a
   `coverage_incomplete` result that claims current status.
   Incomplete coverage stays provisional. Exploratory allocation requires
   `exploratory_allocation=true`, `allocation_eligible=true` and
   `--allow-exploratory-allocation` together. An explicit prohibition cannot
   be waived. With no exploration, a prohibited provisional score remains
   available for review. Formal admission requires saturated coverage.
   A matrix entry marked `stale_or_provisional=true` blocks a current
   score. Check that source links, identifiers and identity providers
   describe the same work, including across an exact survey-key match.
   A journal DOI and a preprint identifier can coexist. A version change
   alone does not change the underlying archive identifier.

   The matrix and compiled graph are checked together. A singular
   `tension_resolution.grade` must equal the actual raising likelihood grade
   targeting that criterion in `.gaia/ir.json`. When several raising updates
   target it, `grade` records the strongest and
   `raising_likelihood_grades` records the exact multiset; a missing, weaker,
   stronger, or incomplete declaration is refused. Matrix
   `posterior_status` describes readiness for the write being attempted, not
   pre-rebuild history: `stale` cannot enter current writeback even when
   coverage is saturated and `allocation_eligible` is false. Rebuild the
   matrix and graph, then declare the resulting readiness state.

   Writeback re-extracts the exact value and count. The `extraction` record
   binds the target, reviewed revision, root label, extraction version,
   graph, belief file and both quantities. Keep the generated JSON unchanged.
   For writeback the extractor includes `assessment_scope: scientific_merit`
   at the top level of the posterior and binds it into the extraction
   digest. The writer verifies both before issuing the request.
   This declares the intended scope.
   Independent review must still check the substance. An older score
   without that declaration is historical even if its stored status is
   `current`. Before relying on an existing portfolio, check each
   source and reassess any score derived from resource or timing judgments.
   The engine checks the declared target, digest and
   revision. File verification belongs to the script.

   Supply the actual survey, matrix and report paths. Writeback pins all
   three by their exact bytes. Leave their references out of the matrix
   unless declaring a matching project-relative locator. A matrix cannot
   include its own hash. Keep the content-addressed snapshots and the
   adjacent report copy with the project. The report copy shares its
   source directory to preserve relative links.

   Retry with the same extraction and materials to replay a prior response.
   The default key includes all five input versions and the coverage decision.
   A changed report or coverage assessment needs a fresh extraction at the
   current revision. `--new-write` selects a fresh key and still requires
   the current revision. Use the printed `--idempotency-key` to retry it.

   A substantive change to the closest prior retires the old assessment.
   Review the revised claim and submit a fresh assessment. A correction to
   historical trace metadata or a uniquely receipted survey alias leaves
   the active assessment intact.

## Report — `posterior_report_v1`

The scripts above produce the machine artifacts; the human-facing summary is
`posterior_report_v1.md` in the idea's artifact directory. Its job is to make
the posterior *auditable at a glance*: it states the admission verdict and
route, each sub-criterion's grade and its anchor, and the final posterior with
its `gaia_package_ref`. Use a line such as `Posterior value: 0.673` for a
three-decimal display. Writeback checks every explicit `Posterior value`
field, including Markdown emphasis, and any project reference labelled
`Graph` or `gaia_package_ref`. Narrative reports without a value field
produce a warning because their prose cannot be checked mechanically.
Exact values remain in JSON artifacts and the idea-store snapshot. When the render step produced one, it also links the
viewable argument graph (`argument-graph.html`) so a reader can open the
graph the posterior came from. That page shows every statement in full and
each update's direction and strength, so it doubles as a reading surface for
a human weighing the idea — but the durable decision record (what raises the
posterior, what lowers it, what evidence is still required) belongs in this
report and in the portfolio status report below, which travel with the
project and survive re-renders.

Present the close-prior comparison in the reader's language, as a table or
as individual entries. For every close prior, list the
reference/link, read status, source link, locator, same-scope status, supported
sub-propositions, weakened novelty claims, identity-triangulation verdict,
source-fidelity audit status, and whether the posterior should be marked
stale/provisional. The matrix also records critique-search queries and top
hits, same-scope exclusion reasons for closest hits, and reviewer notes for
negative novelty claims. The JSON matrix remains required. Writeback checks
its fields and looks for a matching link destination for each entry in the
report. Use an inline Markdown link or a web address in angle brackets.
Review the report against the matrix for omissions or conflicting claims.
Missing matrix, missing critique search, or missing
reviewer gate means the report is provisional and cannot support allocation
eligibility.

Read [`references/report-links.md`](references/report-links.md) when writing or checking `posterior_report_v1.md` (every anchor as a link, report-relative targets, the two normalizers) (the anchor-link rules, moved there verbatim).

## Portfolio status report — one page across all ideas

Per-idea posterior reports answer "why is this idea's posterior what it is";
the portfolio question — *which idea deserves the next unit of effort, and
what is holding each one back* — needs one page across all nodes. Build it
from the campaign store instead of hand-maintaining a status table that must
be rewritten every time evidence lands:

```bash
python3 skills/idea-posterior/scripts/build_portfolio_status_report.py \
  --nodes <idea-store>/campaigns/<campaign_id>/nodes_latest.json \
  --project-root <project_root> \
  --out-md artifacts/<campaign>/portfolio_status_report_v1.md \
  --out-json artifacts/<campaign>/portfolio_status_report_v1.json
```

Per node it renders: lifecycle state, literature-coverage status, the store
posterior (three decimals for humans; exact machine values in the JSON
artifact), a relative link to the graph page, and — read directly from the
compiled graph — the largest local increases and decreases in conditional
probability. Each names its premise, target and reasoning. These local
differences do not measure the change in the root posterior.

- **Missing evidence.** For verified graphs, `unknown_from_observations`
  lists criteria without an informative observation path to `worth`.
  These gaps are distinct from findings against an idea.
- **Score families stay separate.** The table shows the store posterior with
  its recorded status; nodes without a written-back posterior show a
  placeholder, never a triage number promoted into the posterior column.
- **Check graph freshness before allocation.** A changed or unreadable
  graph or a conflicting belief triggers a visible warning. For script
  extractions the report checks the original belief pin and connected
  family count, and points to the original graph and belief snapshots on
  mismatch. Review the evidence and extract again before allocation.
  Report JSON distinguishes `stored_posterior_status` from the report's
  `posterior_status` and lists `raw_observation_count` separately from
  `graph_evidence_count` when the graph is available.

Run the same two normalizers on this report as on posterior reports, and
check deterministic Markdown hygiene (math escaping, link portability) with
the markdown-hygiene skill before committing or handing the report to
another host.

## Review: audit anchors, not scores

A graph review never argues with the posterior directly; it attacks the
inputs. The extraction script's static scan stops mechanical slips
(off-grade pairs, missing trailing anchor notes) before a posterior can be
extracted at all; everything it cannot decide statically it hands to the
reviewer.

Read [`references/scan-boundary.md`](references/scan-boundary.md) when reviewing a graph or stating what the extraction script's static scan does and does not cover (the `Scan boundary` paragraph, moved there verbatim).

- Run `gaia review calibration`: it ranks claims by the shift between prior
  and posterior. Large-shift claims are where wrong grades do the most
  damage — question them first. Observed claims sit near zero shift because
  observation pins them; that is expected, not suspicious.
- Run `gaia review package` for structural findings (unsupported strategies,
  statements with no recorded justification) and fix what it reports.
- For every `infer()`, the reviewer asks three questions:
  1. What justifies this likelihood grade — why this grade and not the one
     below it?
  2. Is the anchor reachable — does the cited artifact or URI exist, and
     does its content actually establish the stated fact (route through
     `claim-grounding` when in doubt)? In `posterior_report_v1` the anchor
     must be a rendered link, not a bare identifier: a reference the reader
     cannot click through is not a reachable anchor.
  3. Were both conditionals thought about — `p_e_given_h` *and*
     `p_e_given_not_h`? A grade chosen by imagining only the
     hypothesis-true world is not a considered grade.
- For every raising `tension_resolution` update, the reviewer checks the
  declared `resolution_evidence` class against the anchored content. A source
  that only documents the open tension discharges admission relevance, not
  resolution; an unexecuted plan discharges neither full nor partial
  resolution.
- Across criteria, the reviewer groups observations by statement, anchor, and
  causal origin. Repeated or paraphrased copies of one fact are traced to one
  shared source and are not accepted as independent updates.
- Any number that fails these questions is deleted and the claim reverts to
  MaxEnt; then inference is re-run and the posterior re-extracted. Review
  outcomes change graphs, not narratives.
- For a `tension_resolution` update graded above the weakest grade, the
  reviewer confirms the survey engaged the critique — its tensions section
  surfaces a genuine challenge or competing resolution, not only papers that
  assume or apply the idea. A one-sided pool (all confirming, none contesting)
  is `coverage_incomplete`: only an actual challenge or competing resolution
  supports a grade above weakest; a documented null result records the debt but
  the tension stays at the weakest grade. This is a reviewer judgement by
  design — one-sidedness cannot be decided by a survey's shape alone, so no
  machine field stands in for reading the pool.

## Activation conditions

Some ideas depend on something that does not exist yet: a tool reaching
readiness, a dataset being released, a project stage arriving, a trial
computation finishing. Do not build a speculative full graph for these. Park
the node in `waiting_activation` via `node.set_lifecycle` with the condition
recorded on it (the engine requires the condition for this state and clears
it on exit):

```json
{
  "activation_condition": {
    "kind": "tool_readiness | data_release | stage_reached | exploratory_computation | other",
    "description": "what must become true, stated so a third party can check it",
    "satisfied": false
  }
}
```

Distinguish this from `admission_blocked`: waiting is about the external
world (nothing to do but wait and check), while blocked means the admission
gate named evidence that WORK must produce (kind `required_evidence`). When
the condition is met, the activation monitor in `idea-allocation` prints the
engine-legal return transition (a waiting node with no posterior returns to
`candidate`; with a current, coverage-eligible posterior to `admitted`;
otherwise to `needs_refresh` — a satisfied blocked node re-enters
`admission_review`). Then run the admission gate (if not already passed),
build the graph, and proceed normally. Monitoring activation conditions is
the portfolio scheduler's job, not this skill's; this skill only defines the
judgment and the record format.

## Gaia issue log

Gaia is pinned and pre-release; defects and limitations surface during use.
Every one found while following this skill is recorded in the maintainer
issue log (default: `~/.nullius-dev/trackers/gaia-issues.md`) as a table row:
date, symptom, minimal reproduction, affected workstream, workaround, status.
The mainline work continues on the documented workaround; escalation of
blocking defects follows the process note at the top of that file. Known at
pin time: `exclusive()` accepts exactly two claims (TypeError with three or
more), worked around by pairwise expansion as specified above.
