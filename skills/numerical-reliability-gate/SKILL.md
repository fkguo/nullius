---
name: numerical-reliability-gate
description: "Convergence and reliability gate for NUMERICAL results in any field, including fits, optimizations, integrals, eigenvalues, roots, poles, zeros, ODE/PDE solutions, Monte-Carlo estimates, and downstream feature extraction. Use before relying on a computed quantity in a comparison, conclusion, publication or durable research artifact. Ordinary software tests cover values used only to exercise code. Stops at the needed accuracy; requires resolution convergence, independent-confirmation checks, applicable regression anchors, post-correction downstream recomputation, method-precondition checks, configuration-threading audits, gate-discrimination (negative-control) audits of purpose-built validation chains, accelerated/heuristic fast-path scoping, and honest uncertainty/reporting. Emits an auditable reliability matrix. Sibling to derivation-verify for symbolic claims and julia-perf for speed claims."
---

# Numerical Reliability Gate

A reusable gate for the question *"is this computed number actually converged and real, or an
artifact of the discretization / the method / the wrong configuration?"*
It enforces the standing rule: **fold only converged, method-cross-checked numbers into the durable
record; a value that moves when you refine the resolution, or that one method finds and another does
not, is not a result yet — it is a candidate.**

For a published expression, use [derivation-verify](../derivation-verify/SKILL.md) to establish
analytic equivalence or investigate a discrepancy before assessing downstream numerical results. Agreement at selected inputs supports the values tested. Numerical reliability
also requires control of discretization, method stability and the configuration used.

## When to use

Use when a **result-bearing computed number** — one a conclusion or durable artifact (a contract, a
paper, a headline claim) will rest on — is about to be trusted, compared, or written in. The
durable-record condition governs all three verbs: a number whose only consumer is a test, a fixture,
or internal tooling is exercised by ordinary tests and does not enter this gate. Domain-neutral —
only the caller's context carries the domain.
Example quantities (illustrative, not a fixed list):

- a fit result (a χ²/dof, a best-fit parameter, an error bar) from a nonlinear optimization,
- an integral / quadrature / high-dimensional sum,
- an eigenvalue, a pole / root / zero, a threshold / branch point,
- an ODE/PDE solution sampled at a point, a Monte-Carlo estimate, a continuation to a new regime.

## When NOT to use (use a sibling instead)

- **Certifying a symbolic DERIVATION** (a closed form, an identity, a sign/branch choice) →
  [`derivation-verify`](../derivation-verify/SKILL.md) covers independent derivation and comparison
  with published expressions.
- **Proving SPEED / detecting a performance regression** → [`julia-perf`](../julia-perf/SKILL.md)
  (benchmark evidence gate). Speed and reliability are orthogonal in BOTH directions: a fast wrong number
  still fails here, and — the easy trap — a CORRECT-but-wasteful number PASSES every check here (this gate
  does not surface performance waste: a value can be right and still computed orders of magnitude more
  expensively than needed, e.g. the whole result formed when only a part was used). So treat efficiency as
  a deliverable in its own right, gated by `julia-perf` **once a computational kernel exists and its
  cost matters, or a speedup is claimed** — a green reliability matrix says nothing about whether the
  computation was efficient. The time-scoping matters in both directions: efficiency is not an
  afterthought bolted on after the science ships, and it is also never a gate placed *before*
  correctness work — a performance target contracted before a correct kernel exists blocks the
  science behind a gate that cannot yet be evaluated.
- **Reviewing an existing artifact** (a diff, a draft) against a contract →
  [`review-swarm`](../review-swarm/SKILL.md).
- **Surviving the long, kill-prone COMPUTE that produces the numbers** (checkpoint / heartbeat / resume)
  → [`research-harness`](../research-harness/SKILL.md) owns that. This gate runs *after* the numbers exist.
- **Verifying the TOOL/ENV itself runs and its docs match reality** → the three-layer readiness
  validation (import → seeded witness → agent-follows-doc) under Long-Running Compute Jobs in
  [`research-harness`](../research-harness/SKILL.md); this gate then certifies the numbers it produces.

## Output — the reliability matrix

Emit one auditable record per gated quantity, conforming to
[`references/contract.md`](references/contract.md): an artifact named
`numerical_reliability_matrix_v1.json` (ART-01) with, per quantity, the G0 required accuracy with the uses
it serves and the error budget naming the dominant source and the total error, the refinement ladder (setting →
value), the independently constructed check values and whether they agree, any invariant check, the regression-anchor
result, a degeneracy note, the recorded converged value, and a `verdict ∈ reliable | mirage |
unconverged | method_disagreement | fragile_method | anchor_failed | degenerate | stale_artifact |
heterogeneous_series | precondition_violated | reference_mismatch | reference_unresolved |
circular_validation | overclaimed_heuristic`
(`reliable` requires every *applicable* G0–G10 check to pass — including the G0 total error at or below the required accuracy, the G4 anchor, G6 non-staleness and connected-series fingerprint homogeneity, the G7 production-scale precondition, the G8 reference-match when a published-value match is claimed, the G9 gate-discrimination audit when trust rests on a purpose-built validation chain, and the G10 fast-path scoping when the value comes from an accelerated/heuristic path,
not only G1–G3). Only `reliable` rows may be folded into the durable record; everything else is a labeled
candidate or is discarded. Gate evidence is keyed **per quantity** to the evaluator fingerprint that
produced it: a later change re-opens only the checks whose fingerprint inputs it altered, and every
other row's evidence remains valid without re-execution or re-review — the matrix is not globally
invalidated by unrelated edits.

Check the quantities a conclusion uses with `--require-reliable ID ...` on
`scripts/check_reliability_matrix.py`. Choose IDs from the intended use before inspecting outcomes.
Report the reliable count, unresolved IDs and reasons alongside the matrix check. A well-formed
matrix can describe zero reliable results. A passing structure or budget check alone authorizes
no result. Resolve substantive applicability and independence from the underlying evidence.

## Host-aware execution (quality first)

The checks are a discipline you apply with whatever your host exposes, not a single script (G1–G3 are
inherently model/tool-specific — there is no one generic runner for "refine the grid of arbitrary
code"). Run the independently constructed checks (G2) and any independent re-computation natively where you can; for
a cross-*model* independent reproduction of a full numerical result, pair this with an independent
backend via [`review-swarm`](../review-swarm/SKILL.md). Spend your *maximum* reasoning — and scale the *number* of independent cross-checks — with stakes: a routine
anchor needs the `>=2` independent-evidence floor; a load-bearing number (a contested pole, a χ² that selects a model)
warrants more independent evidence and targeted checks of shared failure modes and — when a second LLM family exists — the cross-LLM re-implementation
ceiling, while a trivial anchor warrants neither a tie-break nor a second engine. When the underlying compute is long and kill-prone, run it under
[`research-harness`](../research-harness/SKILL.md) (checkpoint/heartbeat/resume) and gate the *results*
here.

## The gate

Apply the checks that fit the quantity; a result is **reliable** only when every applicable one passes.
Each check names its own minimum disconfirming test — never accept a number because it "looks reasonable".
G0 comes first because it sets how far every later check is run.

- **G0 — Required accuracy first; refine where it reduces the relevant error; stop when the total meets it.** Before any
  refinement, write down the **required accuracy** of the quantity and where it comes from. List every
  use the quantity serves — the digits it will be displayed with (about half the last displayed digit,
  tighter when the value sits near a rounding boundary), how far a downstream conclusion moves when the
  value moves, the uncertainty it will be compared against — and take the **strictest** of them. What
  the method could achieve is never a source. State the required accuracy on the quantity a conclusion
  uses, not on raw internal parameters in mixed units, whose spread need not reach that quantity at all.
  **Budget the error by source.** List the error sources with their estimated sizes — discretization or
  integration, representation or basis truncation, model or scheme choice, statistical — name the
  dominant one, and combine them into a **total error** by a stated rule: a linear sum by default, a sum
  in quadrature only with a one-line reason the sources are independent. Choose refinements by their
  expected reduction of the total error or uncertainty in the conclusion, relative to their cost.
  Prioritize a reducible dominant source, but its label does not determine the next action. Reducing a
  subdominant source is useful when it materially improves the required quantity or makes the total
  meet the target: for a linear budget of 0.8 (irreducible model error) + 0.4 (numerical error) and a
  target of 1.0, reducing the numerical part to 0.1 makes the total 0.9 without changing the dominant
  source. Conversely, adding quadrature digits far below a larger representation error is not useful
  when it cannot affect the target or conclusion. Explain the expected benefit in the existing
  research notes; do not invent a new approval or bookkeeping gate for that choice.
  **Stop when the total error is at or below the required accuracy.** Refinement past that point needs
  explicit authorization from the project owner. A tolerance placed on the quantity itself — a ladder
  plateau, a cross-check agreement — is set from the required accuracy and no tighter; a stricter one
  may be kept as an informational record but may not block acceptance: **an over-tight gate is a
  defect, just as a loose one is** — it spends computation and review rounds, and it can hold a correct
  result out of the record. A **diagnostic threshold** is different: a residual, an invariant's integer
  residual, a conservation or symmetry check, or a method precondition is set by what it must detect
  or by how its defect propagates into the quantity, and stays blocking where that is what it takes to
  bound the quantity's error or to validate the method. It carries a one-line rationale of that kind, recorded in
  the matrix as `threshold_basis`; G0 never demotes it, and G3/G7/G9 keep their thresholds. When the required accuracy is not yet known,
  the first deliverable is that accuracy and its source, not more digits.
- **G1 — Discretization convergence (mirage check).** Vary *every* resolution/size knob independently —
  integration grid, continuation/interpolation node count, step size, contour density, sample count,
  **domain size / number of grid points / domain extent, truncation order, grid parity (even–odd)** —
  and confirm the value stops moving as you refine. Report the value **only at the converged setting**,
  with the setting recorded. **A candidate optimum found at a coarse setting that does not survive
  re-evaluation at the converged setting is a MIRAGE** — re-evaluate every coarse-grid optimum at the
  converged grid before trusting it. Convergence is a *measured* plateau (e.g. stable to a stated
  tolerance across a 2–3× range of the knob), never assumed from a single setting.
  **A ladder is evidence only if its settings demonstrably reached the computation.** Bit-identical
  values alone establish neither convergence nor a threading failure. Inspect the actual configuration
  consumed at each step and rule out a value read only at load time, a frozen cache, or a default that
  overrides the requested setting. Use a knob-sensitive control when it can distinguish those failures.
  If the settings really changed, explain whether exactness, a symmetry or zero, or output rounding
  accounts for the identical values; inspect sufficient internal precision when displayed rounding
  could hide a relevant change. Do not force a correct exact result to move. Conversely, a knob that
  never reached the calculation supplies no convergence evidence and must be repaired. The ladder
  still owes the applicable error, precondition and independent-confirmation checks.
  If a finite domain or an exterior continuation approximates the intended domain, refine the
  interior resolution at fixed extent, then change or remove the artificial boundary and test the
  continuation where it is used. An independent bound on the omitted contribution can serve instead.
  Estimate the change in each quantity at its required accuracy and include the residual in G0.
  Two solvers using the same truncated input or extrapolated exterior cannot measure this error.
  A boundary prescribed by the scientific problem stays fixed when testing numerical convergence.
  **Check local resolution wherever a narrow contribution moves.** Locate it independently of
  the samples, including inside nested evaluations. Compare its width or distance to the path
  with the actual local spacing. Several refinements can miss the same contribution. If it
  can affect the required accuracy, isolate it analytically, resolve it locally, or use an
  equivalent path with all boundary and crossing terms accounted for. Vary the local spacing
  and alignment independently of the domain and any regulator. Check both sides of a transition
  and a regular point against a resolved reference. Show that omitting or reversing the
  correction fails at the required scale. A small residual of the sampled equations alone
  cannot bound the missing term. Compare a well-conditioned intermediate before inversion
  or cancellation and propagate its error to every reported quantity. An unsupported point
  remains unresolved. See [Local resolution](references/local-resolution.md).
  For **sensitive**
  quantities also escalate floating-point precision and check the residual / backward error / condition
  number (or use interval / arbitrary-precision arithmetic) — a grid-refined value can still be wrong from
  cancellation or roundoff. For a **stochastic** estimate (Monte Carlo / sampling), "converged" is not a
  frozen value but *shrinking uncertainty*: use independent seeds/chains, an effective sample size and
  autocorrelation check, sensitivity to rare events, and report a confidence/credible interval — not a
  single point that "stopped moving".
  **The ladder runs to the G0 required accuracy, not to the last digit.** A plateau measured to the
  required accuracy is convergence; further refinement for the quantity is warranted when the total
  error is still above the required accuracy and reducing that contribution can materially help meet
  it. Scientific diagnostics retain their separate rationale and requirements from G0.
- **G2 — Independent-confirmation cross-check.** Recompute with `>=2` independently constructed and executed checks. Method diversity is a separate risk dimension; same/similar methods can qualify after substantive applicability and diagnostic checks. They must **agree** within a stated tolerance, set from the G0 required accuracy and no tighter than it. **Declare each
  check's resolution** — the smallest discrepancy it could detect — and *what it cannot resolve*; an
  agreement within a tolerance **coarser** than the property/effect you are certifying is **non-diagnostic**
  (record it as "agree, but cannot resolve `<X>`"), not a pass for that property. The same applies to a G3
  invariant and a G7 precondition residual: a check whose resolution exceeds the effect it must catch is
  exploratory context, not a gate.
  Disagreement means *unresolved* — the value is **unpromotable until the discrepancy is explained**; do
  **not** silently pick one (a method may be disqualified by an independent conditioning / error analysis,
  or a rigorous certified error bound may provide an evidence anchor while the independent-evidence floor remains). Prefer a method that stays well
  conditioned as resolution grows; flag any method known to be fragile beyond a regime (e.g. a
  continued-fraction interpolation that destabilizes past `~N` nodes) and do not report its value past
  that regime without the robust method confirming it.
  **Reconstruct generated inputs from the original definition.** Independently derive the expected
  endpoints, inclusion rules, extent, index-to-value assignment and units. Compare them against
  what the solver actually consumed. Probe an omitted interior entry, a swapped assignment or a
  unit change where relevant. Higher precision with the same generator can repeat the same error.
  **Separate the paths.** Retain each path's inputs, outputs and failures. At common inputs check the
  original equation, the representation change, discretization, iteration and final quantity
  separately. Look for compensating errors. Localize a failed path before extending its verdict
  to another. Keep failed paths visible when one succeeds. Explain any discrepancy before
  claiming agreement, including which paths remain applicable.
  **Independence is structural, not nominal.** A second computation counts as a cross-check only when it
  evaluates the *same* quantity under the *same* model by an independently constructed and executed route. A solver/engine that
  implements a structurally *different* model (a different governing relation, a different approximation, a
  different set of modeling assumptions), or a check that holds only in a degenerate / limiting regime, is a
  **different-scientific-model (or limit-regime) comparison, not an apples-to-apples cross-check** — record its outcome
  labeled as such, never as a G2 pass. When *no* apples-to-apples independent method is reachable, record
  that **absence as an explicit stated limitation**: do not let an established cross-check pattern silently
  lapse, and do not let a different-scientific-model or limit-regime check stand in for the missing one (an
  unrecorded lapse reads as "cross-checked" when nothing comparable was ever run).
  **Independence must also hold in the setting under suspicion.** When a specific setting is what is in
  doubt — an under-resolved knob, a truncation order, an extraction window — a cross-check that inherits
  that same setting is **non-diagnostic for it**, however different the two implementations are: both routes
  presuppose the quantity in question, so their agreement measures the shared setting rather than testing
  it. Vary the suspect setting in at least one route, or record the check as "agree, but cannot resolve
  `<the setting under suspicion>`".
  **Analytic-layer decisions are invisible to every discretization axis.** An evaluator that makes a
  piecewise *analytic* decision — a branch of a multivalued function, a contour or sheet selection, a
  window/domain classification — can be wrong on one side of the decision while every resolution axis
  (quadrature order, mesh, node count) and every table/cache source agrees perfectly: the decision is
  identical at all refinements, so refinement-based convergence and any cross-check sharing the decision
  logic are **structurally blind** to it. Two consequences are mandatory. (1) For any evaluator containing
  such decisions, run a **continuation-parameter continuity scan** as a standing falsification gate: sweep
  the physical continuation variable (energy, coupling, kinematic invariant) densely across the declared
  domain and fail on any step exceeding the local smoothness scale — an isolated jump localizes a wrong
  branch to the step's position even when every other check passes. Anchor the correct branch at a point
  where the decision is unambiguous (a threshold, a limit where the multivaluedness degenerates) and
  demand continuity from that anchor. (2) An identity gate whose two sides *share* the decision (both
  evaluate the same expression at the decision point) is **blind by construction** and must not be counted
  as evidence about the branch; only a decision-free reference (direct quadrature along the parameterized
  path, a marched continuation with no per-point choices) can arbitrate.
  **A many-knob invariance test is evidence only about what the varied knobs do NOT share.** Varying
  many numerical knobs (grids, orders, tolerances, window placements) and finding the value invariant
  under all of them reads as broad robustness, but if every varied knob feeds the same underlying
  decision, subtraction, or model element, invariance under all of them is structurally consistent with
  that shared element being wrong — no setting of any knob ever perturbed it. Record with every
  knob-invariance result an explicit statement of what it CANNOT see (the elements all varied knobs
  share), and probe those elements through an axis that actually varies them — the continuity scan
  above, a decision-free reference, or the transcription audit below. (Distinct from **G1**'s threading
  failure: there the knob never reached the computation; here every knob genuinely moved what it
  controls and the shared element is untouched by construction — confirm threading first, then read the
  blind spot.)
  **The model definition is the largest shared setting of all — transcription is a separate
  verification axis.** "The implementation solves its declared model correctly" and "the declared model
  IS the source's model" are independent claims, and every internal gate — the convergence ladder, the
  orthogonal methods, the regression anchors to internally adopted values — certifies only the former,
  because all internal routes share the model definition: a mistranscribed element is invisible to each
  of them (even an external published-value anchor tests the net number only — compensating
  transcription errors pass it). Before claiming to solve or reproduce an external source's own
  prescription (a manuscript's, a predecessor code's), build an exact element-level embedding of that
  prescription into the current framework (a frame map) and gate the transcription itself with an
  elementwise identity test; and run the source's exact prescription **as printed**, as a falsification
  instrument in its own right — the source's numbers are candidates to test against, never input truths
  to calibrate to. The axis binds exactly that claim class: a comparison that does not assert the
  source's prescription — against a structurally different scientific model (labeled under the
  different-scientific-model rule above), or against measured/experimental data, which is a measurement
  comparison rather than a model reproduction — owes no frame map; and when the source prints no
  complete prescription, record the as-printed run as unavailable, a stated limitation rather than a
  silent skip. (G8 then governs the number-level comparison; without this axis a numerical match can
  conceal compensating transcription errors, and a mismatch cannot be attributed — a genuine model
  difference and a transcription slip read the same.)
  Independent confirmation requires at least two evidence lanes independently constructed or derived and executed from a neutral question and raw inputs. Record method diversity, model-family diversity, execution independence and input independence separately. Same or similar methods, the same algorithm name, matching hashes or shared legitimate libraries do not by themselves disqualify a lane. Agent names, seeds, reworded prompts, copied answers and simple reruns of the original implementation do not establish independence. Different methods with contaminated input framing still fail. A fresh assessor must substantively inspect the actual steps, method preconditions, known defects and diagnostic power with exact source spans and reasons; a self-filled no-defect checkbox is insufficient. Missing, rejected, stale or non-diagnostic evidence does not count. Keep an explicit project-specific different-method risk requirement when that requirement tests a known shared failure mode.

- **G3 — Invariant / topological validation (prefer it over heuristics).** For presence/absence and
  counting (zeros, roots, poles, eigenvalues, modes), prefer a **method-agnostic invariant** over a
  **fixed-seed search** or a **magnitude threshold**, both of which give false negatives (the feature
  moved away from the seed) and false positives (a coarse-grid floor never reaches the true zero). Such
  invariants are field-specific but ubiquitous — a Sturm sequence or Descartes' rule of signs for
  real-root counts, Gershgorin disks or matrix inertia (Sylvester's law) for how many eigenvalues lie in
  a region, a conservation law / sum rule for a total that must balance, a degree / winding / topological
  index for any count that must come out an integer. G3 is that *general* move — replace a seed/threshold
  guess with a quantity the answer cannot violate — in whatever form your problem admits; it is **not**
  tied to complex analysis. The fullest worked example below happens to be the **argument principle**
  (complex-analytic zero/pole counting), used only because it shows every moving part: for `F` meromorphic
  inside and on a positively-oriented
  simple closed contour `Γ`, with **no zero or pole on `Γ` itself**,
  `(1/2πi)∮_Γ F'/F dz = Z − P` — the number of **zeros minus poles** inside `Γ`, each with multiplicity
  (equivalently the winding number of `F(Γ)` about 0). So it counts **zeros** only when `F` is pole-free
  in the region, and counts **poles** only when applied to a denominator / reciprocal whose zeros encode
  them. Validate its preconditions before trusting the integer: meromorphicity, no near-zero/near-pole on
  the contour, the correct Riemann sheet/branch, and that the numerical `∮` rounds to an integer within a
  stated residual (not e.g. `0.97`). Treat a seed-based or threshold-based hit as a *candidate* that the
  invariant then confirms or refutes.
  **Evaluate a cheap exact identity on every call, not once.** Where an exact identity relates two
  admissible configurations of the same computation — a reordering, a relabelling, an equivalent
  parameterization that must return the same answer — and evaluating it is cheap, evaluate it on **every
  call** and carry its residual with the result as a **per-evaluation certificate**. Checked once at
  development time it certifies one configuration on one day; carried per evaluation it catches the run
  where the identity lapses (a code path that flips, a setting that fails to thread) at the moment it
  lapses, on the value actually recorded.
  **Rule out the discretization's own look-alikes before accepting a feature.** Before a discrete feature —
  a root, a mode, a peak — is accepted as real, enumerate the **artifact family the discretization itself
  can generate**: the spurious features a finite basis, a truncation order, a sampling grid, or a boundary
  treatment produce on their own, with their characteristic positions and spacings. Then show the accepted
  feature is **not a member of it** — canonically by demonstrating it survives when the discretization that
  generates those look-alikes is changed. A discretization that admits look-alikes must be shown not to have
  produced this one; "an invariant found it" does not settle the question when the invariant is computed on
  that same discretization.
- **G4 — Check the baseline a variation depends on.** A new prediction need not reproduce a paper.
  When the conclusion depends on an established configuration, recover its known result under
  the stated criterion before interpreting the change. An internal benchmark suffices when that
  is the relevant dependency. Preserve the original output when quantifying a correction. If a
  change moves a control that should stay fixed, or fails to move a sensitive control, investigate
  before trusting the dependent quantities.
- **G5 — Degeneracy honesty.** In a many-parameter fit with flat directions (individual parameters
  unconstrained, the Hessian not positive-definite), do **not** quote individual parameter values or
  their covariance intervals as if determined. Quote only the **identifiable combinations / observables
  robust to the degeneracy** (e.g., in a fit, the χ², a pole position, a lineshape, a residue) and mark
  flat-direction parameters "not individually determined".
- **G6 — Report only converged values, with provenance.** Fold into the durable record only values that
  passed every applicable G0–G10 check at the converged setting, each tagged with its
  grid/node/method/contour. A coarse, intermediate, or non-converged number is **labeled as such or
  discarded** — never silently reused. Before trusting a reused artifact, check that the **evaluator
  fingerprint** that produced it (code/model version, solver settings, source and dependency identity —
  the same fingerprint the connected-series check below records) still matches what the current record
  would produce; a stale artifact from a since-fixed bug reads as current truth otherwise. Fingerprint,
  not timestamp, is the staleness key: an unrelated commit does not invalidate gate evidence whose
  fingerprint inputs it provably did not touch, so a change re-opens only the checks whose inputs it
  altered — untouched evidence remains valid without re-execution or re-review.
  **Certification is domain-scoped — record the certified domain with the construction.** A derivation,
  a fix, or an evaluator construction is certified only on the explicit domain its gates actually
  covered (a real slice of a complex domain, a parameter subrange, one regime of a continuation
  parameter). Evaluating it outside that domain is an uncertified act even when the code happily
  returns numbers: either extend the gate evidence to the new domain first, or route the task through
  an instrument whose own certification covers the use — e.g. determine an off-domain quantity from
  certified-domain data via a validated rational continuation rather than evaluating the construction
  directly at uncertified points. Record the certified domain explicitly alongside the construction and
  its gate evidence — in the matrix, in the quantity's `recorded_setting`/`notes` — so a later consumer
  can tell use from misuse (the symbolic-side counterpart is `derivation-verify`'s domain-scoped green
  matrix). (Distinct from **G7**, which owns the *scale/configuration* a precondition is tested at, and
  from **G9**'s layer/path rule: this clause owns the *domain of the argument* — the region of
  parameter/complex space on which the certification applies at all.)
  **After a correction, recompute downstream — never relabel.** When a defect is found in anything upstream
  of already-accepted results, every downstream result — table rows, folded numbers, rendered figures — must
  be **recomputed**, not relabelled, caveated, or annotated in place. The record then states explicitly
  **which results were recomputed after the fix and which were provably unaffected, with the reason** each
  was unaffected. A results table that mixes pre-fix and post-fix rows without saying which is which fails
  closed (`stale_artifact`): the caveat stays with the prose while the number travels on alone, and the
  reader cannot tell the two apart. (Distinct from **G4**, which anchors the reference configuration
  *before* a variation; this is the obligation that falls due *after* one.)
  The instrument that makes "recomputed vs provably unaffected" honest is a **defect impact map**:
  enumerate every downstream artifact — quoted numbers, table rows, rendered figures, stored grids —
  whose inputs intersect the affected domain, and **measure** each cell's status as immune (an exact
  identity), bounded (a deviation measured, and small against its use's stated tolerance), or
  superseded (recomputed) — never argued small from the cell's position in the domain. An `immune` or
  `bounded` cell discharges the **provably unaffected** branch of the record above — the identity, or
  the measured bound against the stated tolerance, is its recorded reason; every cell with neither
  status is recomputed. The region where the defect is mildest needs its own probe, not an exemption: a
  mild upstream deviation can be amplified downstream (a response function near a resonance or steep
  feature), so the mildest-affected zone can be largest in effect. And every probe is
  **self-validating**: pair each in-question point with a control point whose expected outcome is a
  strict identity (bit-level agreement, or a known small class); a probe whose control fails is invalid
  regardless of what the in-question point shows — the control is also what separates defect signal
  from instrument differences (direct evaluation vs a cached/interpolated table). Superseded stored
  values stay on disk but marked do-not-quote; the map closes only when every still-quoted number
  either demonstrably rests on rows outside the affected domain or carries a measured terminal status —
  immune, bounded within its stated tolerance, or superseded and recomputed post-fix.
  **Connected-series homogeneity: missing evidence fails the check.** Before joining points from several runs into one line,
  trajectory, interpolation, fit, or downstream summary, require every joined point to carry the same
  complete evaluator fingerprint. The fingerprint covers the scientific model and branch/sheet choice,
  all integration/discretization and solver settings (including nested/defaulted settings), source and
  dependency hashes, and the transformation that produced the plotted quantity. Matching a few visible
  knobs or a human-readable method label is not enough. If fingerprints differ or any point lacks one,
  do not connect or pool the points: recompute under one fingerprint, or present the configurations as
  separate/faceted series with the difference stated. A smooth insensitive observable does not validate
  a heterogeneous series; audit every plotted/output component because a more sensitive component can
  expose the mismatch. The deterministic per-point check lives in the `figure-hygiene` skill
  (`scripts/bin/check_series_provenance.py`), runnable on any table exposing series and fingerprint columns.
- **G7 — Method-precondition at the production setting.** When a result's validity rests on a structural
  property of the operator/method — an operator commuting with a projector or symmetrizer, Hermiticity,
  self-adjointness, idempotency, unitarity, positivity, a variational/Galerkin subspace being invariant
  under the operator — record a **disconfirming residual** of that property **evaluated at the exact
  setting/configuration that produced the recorded value**, not only where it is cheapest. A property that
  holds at the smallest/cheapest setting can break at the production setting (aliasing, grid parity, and
  periodic wrapping first appear above the minimal size), so a value can be perfectly G1-converged and
  still be meaningless because its method precondition fails there. **Corollary** for any eigenvalue /
  variational result obtained via a projected or effective operator: report the **true-operator residual**
  `‖Oψ − λψ‖ / ‖Oψ‖` (documented norm; guard a near-zero `‖Oψ‖` with a fixed reference scale) and the
  variance — not merely that ψ has the assumed symmetry; if the precondition
  residual is non-negligible the value is `precondition_violated`, labeled **invalid** (not "approximate").
  For a constrained or redundant representation, derive rank, symmetries and null directions
  analytically. Check how each constraint removes or preserves them. Test elimination stability
  separately by changing pivot order or using an independent solve. Evaluate the original
  equations and requested quantities. A shift can improve the conditioning of a different
  problem while concealing a structural degeneracy. Use it as a negative control when relevant.
  When a constraint changes the equations used to determine the solution, list the trial
  directions and the independent tests before and after elimination. Identify any omitted
  equations and measure their effect on the requested quantity. A condition insensitive
  to overall scale cannot establish an amplitude. Use a check sensitive to that scale
  and report the range actually tested. See [Constrained solutions](references/constrained-solutions.md).
- **G8 — Reference-number reproduction (a claimed match is computed, not asserted).** When a result is
  reported as *reproducing / matching / agreeing with* a **published reference value**, the gate is to
  **compute the claimed observable on a comparable state / regime / configuration and compare to the
  published number numerically** — not to assert a qualitative "same order of magnitude / same sign"
  agreement, and not to cite the source as if citing it established the match. Reproduce on the same
  regime the reference used (or the nearest reachable one, recorded as such, with the gap to the
  reference's regime stated). Declare a tolerance or quantitative comparison rule before evaluating
  agreement. Compare term by term for a term-by-term claim. A resolved difference outside the rule is
  `reference_mismatch`, even if both values have the same sign and order of magnitude. Use
  `reference_unresolved` when the cases are incomparable or the available precision cannot resolve the
  decision. Record the reason, the published value and locator, the computed value when available,
  and the signed difference or ratio where meaningful. (Distinct from **G4**: G4 anchors your *own
  pipeline* on a known result before you trust a variation; G8 tests whether a *headline external-match
  claim* actually holds when the observable is recomputed on the comparable state — a result can pass
  G1–G7 and still misstate how it relates to the literature.) A claim that the source's *own
  prescription* was solved additionally presupposes the transcription axis (G2): the frame-map identity
  test and the as-printed falsification run certify that the model being solved IS the source's — only
  then does the number-level comparison here test agreement rather than coincidence. State in `notes`,
  alongside the `reference_match` record, whether that axis was gated; an ungated axis is a stated
  limitation there, never a silent pass. The opt-in independent reproduction check in
  [research-harness](../research-harness/SKILL.md) reruns committed project code in a fresh checkout
  and compares its outputs to the project's declared expectations. Establish the identity of those
  expectations with the external source and the fidelity of the calculation separately.

  For a reproduction, use the original inputs first. Follow omitted inputs through the cited
  sources to the relevant version, table or equation. Record the values, units and conventions.
  If an input remains unknown, disclose any assumption and keep that comparison conditional.
  Preserve the first comparison, including discrepancies. After a successful reproduction,
  update inputs separately when the research question warrants it. Check later revisions by the
  same authors and generally prefer newer applicable measurements. Verify definitions, uncertainty,
  correlations and which result supersedes which before substituting a value. Recency alone
  cannot establish comparability. For a new calculation, choose inputs for the question at hand.

  When quantitative literature comparisons exist, show the checked results and discrepancies in
  a table or figure suited to the question. Distinguish the published result, original-input result
  and any updated calculation. Identify uncertainty, missing or unresolved entries and differing
  conditions. Keep separate curves for different configurations. Check each displayed quantity
  before drawing conclusions, including values added only for orientation.

  Record the source and implemented approximations, including which contributions are retained,
  how they are evaluated and the regime of validity. Trace the fitted inputs to their calibration
  targets, objective, conventions and parameter set where these affect the comparison. Equivalent
  formulations can reproduce the source after their equivalence has been established at the accuracy
  claimed. A substitute for undocumented information yields a conditional reconstruction. An
  intentionally different approximation or calibration yields a modified calculation. Either can
  agree with a published number. Verify each claimed quantity against its own reference. For a
  collective claim, declare its members before inspecting agreement, including independently
  reported components or observables that the claim covers. A calibration target or the sum of
  compensating differences cannot establish the accuracy of the other members.

  **Diagnosing an external difference.** Preserve the first comparison with the documented inputs
  fixed for that particular reference and case. A resolved numerical mismatch establishes the
  discrepancy for that case. Assigning its cause to either expression requires independent
  evidence. Evaluate each reference with its own documented
  inputs. Record substitutions for missing inputs and carry forward an exclusion only over the
  conditions tested. Keep any subsequent fit separate. For each quantity, compare the signed residual
  with the numerical uncertainty, the precision of the reference and the effect of uncertain inputs
  where it can be bounded. Apply G0 to the difference the comparison must resolve. If the available
  precision allows outcomes on both sides of the tolerance boundary, report the comparison as
  unresolved. A measurement uncertainty sets the target only when the stated use requires it.

  Trace both the agreeing and the discrepant quantities to the inputs or expressions on which they
  depend. Select a case where rival explanations predict distinguishable changes. Vary the suspected
  input while holding the other independent inputs fixed and propagating its dependent changes.
  Compare the predicted direction and size of the change with the residual and check whether
  previously agreeing quantities still agree. A resolved discrepancy in a quantity independent of
  that input rules it out as the sole cause. Sensitivity alone shows only that the input can matter.
  If several explanations still fit the comparisons, retain them as unresolved.

  Distinguish a finite reference calculation, a proved upper or lower bound, a local replay
  and convergence to the target. For a bound, state the direction, assumptions and proof.
  Align inputs, zero point, representation, units and available precision before comparing.
  Use the original inputs first when reproducing a source. A rounded entry limits what can
  be inferred about the underlying number. An overall fit error supplies no individual
  point's precision without a separate argument.

- **G9 — Gate discrimination: a validation must be able to fail (independent reference, negative
  controls).** When a value's trust rests on a purpose-built consistency check — "it reduces to a
  known object", "it matches the reference implementation", "it was validated N-way" — audit the
  gate itself before crediting the pass. Four requirements:
  **(i) Reference independence.** The reference the gate compares against must have been derived
  independently of the assumption under test. A reference that was reverse-engineered to reproduce
  the object it now validates, or that was built under the same structural assumption (the same
  operator/numerator form, the same approximation, the same convention), makes the gate a tautology
  — A-against-A: it can pass indefinitely while the shared assumption is wrong. (The sharpest form
  of G2's "co-invocation is not independence", lifted from shared *code* to shared *assumptions*.)
  **(ii) Disputed structure left in.** The comparison must run in a mode that retains the degree of
  freedom in dispute. A stripped/simplified comparison limit in which all competing hypotheses
  collapse to the same object (a limit that projects out the disputed operator / structure / term
  before comparing) is structurally non-discriminating regardless of how precisely it agrees —
  record such a check as skeleton-only, never as a validation of the disputed structure. (The
  structural analogue of G2's non-diagnostic tolerance: there the check is too *coarse* to see the
  effect; here it is *blind* to it by construction.)
  **(iii) Negative controls.** Demonstrate — never assume — that the gate rejects the known-wrong
  alternatives: run the gate on each rejected/competing variant and record its failure margin. A
  gate that has never rejected anything is unproven; the pass of the adopted variant is meaningful
  exactly in proportion to how loudly the wrong variants fail. As a bonus, the failure *pattern* of
  the negative controls localizes errors that symbolic review cannot.
  **(iv) Production path, and no validation transfer.** The gate must run on (or directly against)
  the code path and configuration that actually produce the recorded value — validating a
  sibling/reference implementation that the production path never invokes validates nothing about
  the production path (the path-level analogue of G7's production-*setting* rule). And a validation
  certifies only the quantity/layer it actually compared (e.g. the denominator/singularity skeleton
  of an integral, not its numerator/operator structure): annotate every "validated" claim with the
  layer it covers, and never let it transfer to an orthogonal layer.

- **G10 — Accelerated / heuristic fast path: scope the guarantee, keep the unconditional escape hatch.**
  When a fast path is a **heuristic** whose *local* success certificate does not entail the *global*
  answer — the archetype is a fixed-start Krylov/subspace iteration (e.g. a restarted Arnoldi) for a
  dominant eigenvalue/quantity, where a small residual certifies *an* eigenpair (a local optimum),
  **not** that it is the dominant one, so a target mode nearly orthogonal to the deterministic start is
  silently missed — its output is correct only under a **precondition**, and the gate is to make that
  precondition explicit, validated, and escapable, never to assert a correctness the method does not
  carry. Five obligations, each with its disconfirming test:
  **(i) No false guarantee.** Do **not** write into a docstring / comment / README a guarantee the method
  does not deliver ("never returns a wrong value", "always finds the dominant mode"). Overclaiming the
  method's scope is a **scientific-integrity defect in its own right — even if the wrong output never
  arises in the actual production use** — because the claim is false as written and a later caller will
  lean on it in a regime where it fails. *Test:* try to construct one input that breaks the stated
  guarantee; for a fixed-start heuristic you almost always can, which proves the guarantee false and
  forces it to be narrowed to the precondition under which it actually holds.
  **(ii) Document the precondition and its failure mode.** State the condition under which the fast path
  is correct (the sought mode has nonzero, bounded-below overlap with the start; the search begins in the
  correct basin) **and** the blind spot when it is violated — that it can return a *wrong* value, and how
  a defeating input is constructed (a target eigenvector orthogonal to every deterministic start). A
  precondition recorded without its failure mode is half the truth. *Test:* grep the docstring / comment /
  README (and the reliability-matrix note) for BOTH the precondition and the constructed failure mode;
  either absent → fail.
  **(iii) Keep the unconditional path, auto-selected where cheap.** Retain the slow-but-provably-correct
  routine (a dense/direct solve, an exhaustive enumeration) and route to it automatically wherever it is
  affordable — e.g. below a size threshold — so the heuristic runs only where the exact path is genuinely
  too expensive. A fast path with no unconditional fallback is a single point of silent failure. *Test:*
  confirm the unconditional routine exists in the code and is actually selected below the stated size/cost
  threshold; if none exists, or the heuristic runs unconditionally, → fail.
  **(iv) Validate — do not assert — the precondition at (or as near as feasible to) the production
  setting.** Prove or empirically demonstrate that the *actual* operator/input meets the precondition. If
  the unconditional path is affordable at the production value, run the fast-path ≡ unconditional-path
  cross-check *there*, to a stated tolerance (and if it is cheap enough, obligation (iii) already routes
  you to the exact value directly). If the unconditional path is infeasible at production scale, the
  load-bearing evidence is a **structural argument** that the precondition holds for the real operator at
  production scale (e.g. a positivity / Perron-type structure forcing the dominant mode to keep a
  bounded-below overlap with the start) **plus, as corroboration only**, a fast ≡ exact cross-check on **at
  least one — ideally the largest — affordable case in the production regime**, with the extrapolation gap
  to the true production scale recorded — a smaller-scale cross-check never substitutes for the
  production-scale structural argument, and a structural argument with *zero* affordable cross-check
  available is **uncorroborated** — record that absence explicitly rather than treat the structural
  argument as numerically confirmed. "It surely holds
  here" is exactly the gap this closes — this is G2's independent cross-check and G7's production-setting
  rule applied to the fast/exact split: validate where the value is produced, or as near as feasible with
  the gap stated, never only where it is cheapest.
  **(v) An adversarial counterexample tests the CLAIM, not the use — answer with honest scoping.** A
  reviewer who constructs an input that breaks the fast path but **never arises in the production use** is
  refuting the *stated guarantee* (i), not the *production result* (iv). The correct response is (i)–(iv)
  — narrow the claim, document the blind spot, keep the escape hatch, validate the real use — **not** (a)
  rewording to fake a guarantee, (b) tuning a seed/parameter to hide that one case, nor (c) chasing an
  impossible cheap *universal* guarantee (e.g. reimplementing a heavy general-purpose library to defend
  against an adversarial-only input). *Test:* inspect the change made in response to the counterexample
  and confirm it (1) **narrowed the public/stated guarantee** rather than reworded it to still overclaim,
  (2) did **not** merely tune a seed/parameter so that one case passes while the blind spot survives, and
  (3) left the unconditional escape hatch and the production-precondition evidence intact — a response
  that fails any of these has *hidden* the defect, not scoped it. Where a **fundamental limit** exists,
  state it: e.g. no fixed-start Krylov/subspace method certifies global dominance (the genuine limit), so a
  global guarantee requires a whole-operator routine — canonically a full dense eigensolve, or another
  globally certified path (a dense/direct solve, an exhaustive enumeration, a certified enclosure) — and
  the honest artifact is "heuristic + validated precondition + exact escape hatch", not a universal
  guarantee that cannot exist.
  **Complements G3, does not repeat it:** where replacing the heuristic with a method-agnostic
  invariant / robust method is affordable, G3 says prefer it; **G10 governs the case where the heuristic
  is deliberately kept as a performance-motivated fast path** and must be scoped honestly rather than
  papered over. Verdict `overclaimed_heuristic` when a fast/accelerated path is folded in as if
  unconditional while its stated guarantee claims correctness beyond the validated precondition, its
  failure mode / unconditional escape hatch is absent, or its **fast-vs-exact agreement precondition** (start-overlap /
  basin membership) was asserted rather than validated at the production setting. **Precedence vs G7:** a
  structural property that makes the *method itself* valid (commutation with a projector/symmetrizer,
  Hermiticity, …) failing is `precondition_violated` (G7); the *fast-vs-exact agreement* precondition
  failing, or a guarantee / escape-hatch defect, is `overclaimed_heuristic` (G10) — there the exact method
  stays valid and only its acceleration is in doubt.

## Reliable vs. fragile methods (quick reference)

| Task | Fragile (false ±) | Reliable |
|---|---|---|
| "Is it accurate enough?" | refine until nothing moves; one strict tolerance for every quantity | required accuracy from the strictest use + error budget; choose useful reductions by their effect on the total and the conclusion; stop when the total error meets the target |
| Presence/absence, counting | fixed-seed search; `|F| < ε` threshold | topological invariant (argument-principle winding) |
| Analytic continuation | a continuation unstable past `~N` nodes | a continuation well conditioned as nodes grow + cross-check |
| "It converged" | a single setting that "looks flat" | a measured plateau across a 2–3× knob range + independently constructed check |
| Best fit | one optimizer run from one start | multi-start + the converged grid (coarse-grid optima are mirages) |
| Dominant eigenvalue/quantity (fast path) | a fixed-start Krylov/subspace iteration sold as a "never wrong" guarantee | the same heuristic scoped to its overlap precondition + an unconditional dense solve as escape hatch (validated ≡ at production scale) |

The principle: a heuristic that depends on a seed, a threshold, or a single discretization is easily
fooled when the feature moves or the resolution is too coarse; a method-agnostic invariant or a measured
refinement plateau is **much harder to fool — once its preconditions and numerical-error controls are
validated**. It is not infallible: a common-mode discretization bias, roundoff/cancellation, a false
plateau, an invalid sheet or near-contour singularity, or a net zero–pole cancellation can still defeat
it, which is why G3 requires checking the invariant's preconditions and G2 requires a second independently constructed and executed evidence lane. And when such a heuristic is nonetheless *kept* — because it is the
performance-motivated fast path and the robust method is too expensive to run everywhere — G10 governs
how to keep it honestly: scope the guarantee to its precondition, document the blind spot, validate the
precondition at production scale, and keep the unconditional path as an auto-selected escape hatch,
rather than paper the blind spot over with a guarantee the method cannot deliver.

Read [`references/provenance.md`](references/provenance.md) when you need the originating failure episodes behind the G-checks (the `## Provenance` section, moved there verbatim).
