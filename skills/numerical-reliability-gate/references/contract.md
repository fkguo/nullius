# numerical-reliability-gate — contract

Backend-agnostic contract for the reliability matrix. Any implementation (a hand-applied checklist, a
host-native loop, a future script) must emit an artifact that satisfies this schema so a reviewer can
audit *why* a number was trusted.

## Artifact

`numerical_reliability_matrix_v1.json` — name conforms to ART-01
(`^[a-z]+_[a-z_]+(_\d{3})?_v\d+\.(json|tex|jsonl)$`). Top-level `schema_version` MUST be the first field
and MUST equal the filename's `_vN` (ART-02). Write atomically (ART-03).

```jsonc
{
  "schema_version": 1,
  "total": 3,                         // quantities gated
  "reliable": 2,                      // count with verdict == "reliable"
  "not_reliable": ["pole_location_R1"],   // ids whose verdict != "reliable"
  "matrix": [
    {
      "id": "chi2_ref",               // stable id for the gated quantity
      "quantity": "chi2/dof of the reference fit",
      "verdict": "reliable",          // see enum below
      "recorded_value": "1.92",       // the value folded into the durable record (only if reliable)
      "recorded_setting": "grid=(24,16,16,10), nodes=36, method=AAA",

      // G0 — required accuracy, error budget and total error. REQUIRED on every row. The required
      // accuracy is the strictest over every use the quantity serves (never what the method can
      // achieve); the budget names exactly one largest source (not a prescribed refinement target); the
      // total error combines the sources by a stated rule, and a `reliable` row's total error is at or
      // below the required accuracy (stop there — further refinement needs the owner's authorization).
      "required_accuracy": {
        "kind": "absolute",           // "absolute" | "relative"
        "value": 0.02,                // the strictest of the uses below
        "uses": [
          { "source": "comparison_uncertainty", "value": 0.02,
            "basis": "compared against a competing model's value quoted with an uncertainty of 0.02" },
          { "source": "display", "value": 0.029,
            "basis": "quoted to one decimal (round half up); 0.03 below the boundary 1.95, so the error stays strictly inside 0.03 — one unit of the next decimal inside it" }
        ]
      },
      "error_budget": [
        { "source": "continuation method (spread between the two independent continuations below)", "estimate": 0.009, "dominant": true },
        { "source": "integration grid (change across the last refinement step)", "estimate": 0.007, "dominant": false }
      ],
      "total_error": { "rule": "linear_sum", "value": 0.016 },

      // G1 — discretization convergence. value MUST be stable as setting refines.
      "refinement": [
        { "setting": "grid=(12,10,10,8)", "value": "1.913" },
        { "setting": "grid=(24,16,16,10)", "value": "1.920" }
      ],
      "boundary_checks": [],
      "converged": true,              // measured plateau, not assumed
      "mirage": false,                // true if a coarse-setting optimum did not survive refinement

      // G2 — independent-confirmation cross-check. >=2 independent evidence lanes; agree within tolerance.
      "cross_method": [
        { "method": "AAA continuation", "value": "1.920",
          "method_diversity": "rational (barycentric) continuation; differs from the second lane's continued-fraction form",
          "model_family": "one agent family built both lanes — model-family independence not established",
          "execution_independence": "separately written routines, run in separate processes",
          "input_independence": "both lanes read the frozen grid samples; neither saw the other's value before running",
          "raw_input_provenance": "the converged-grid samples, read directly from the run artifact",
          "applicability": "well conditioned for the node counts used; nodes stay away from the continuation's poles",
          "known_defects": "spurious low-chi2 wells at low node counts (G1 provenance) — excluded by the converged node count",
          "diagnostic_limits": "cannot resolve differences below the 0.009 spread to the second continuation" },
        { "method": "Thiele continuation", "value": "1.929",
          "method_diversity": "continued-fraction continuation; differs from the first lane's barycentric form",
          "model_family": "same agent family as the first lane — model-family independence not established",
          "execution_independence": "separately written routine, separate process",
          "input_independence": "frozen grid samples only; the first lane's value was withheld until both had run",
          "raw_input_provenance": "the same converged-grid samples, re-read by a separately written routine",
          "applicability": "stable in this node range; known to destabilize past the range used",
          "known_defects": "none found at this node count; checked against the AAA result above",
          "diagnostic_limits": "shares the grid samples, so it cannot test the integration grid (the ladder does)" }
      ],
      "methods_agree": true,
      "tolerance": "abs < 0.02",

      // G3 — invariant / topological validation (null if not applicable to this quantity).
      "invariant_check": null,

      // G4 — regression anchor (null without a dependency on an existing benchmark).
      "regression_anchor": {
        "reference": "adopted 188 fit",
        "expected": "1.9",
        "observed": "1.92",
        "reproduced": true
      },

      // G5 — degeneracy honesty (null if no flat directions).
      "degeneracy": null,

      // G6 — complete configuration provenance. REQUIRED when recorded_value is a connected/pooled
      // series assembled from more than one checkpoint or run; null for a genuinely scalar/single-run
      // quantity. The fingerprint is over canonical serialized content, not a timestamp or run label.
      // { "scope": "connected_series",
      //   "fingerprint_schema": "sha256(canonical JSON of model/branch, every integration and solver setting, source/dependency hashes, and transformation)",
      //   "fingerprint_inputs": ["model_and_branch", "all_resolution_settings_top_level_and_nested", "solver_settings", "source_hashes", "dependency_hashes", "transformation"],
      //   "point_fingerprints_artifact": "series_point_fingerprints.csv",
      //   "unique_fingerprints": ["<one hex digest>"],
      //   "all_points_fingerprinted": true,
      //   "homogeneous": true,
      //   "check_command": "python3 $SKILL_DIR/../figure-hygiene/scripts/bin/check_series_provenance.py --data series_point_fingerprints.csv" }
      "configuration_provenance": null,

      // G7 — method-validity precondition at the production setting. null if the method carries no
      // operator/structural precondition; else REQUIRED for a `reliable` verdict (see the G7 field rule).
      // When present:
      // { "property": "operator O commutes with projector/symmetrizer P",
      //   "residual_def": "‖[P,O]ψ‖/‖Oψ‖ (or true-operator ‖Oψ−λψ‖/‖Oψ‖ for a projected eigenvalue)",
      //   "production_setting": "<the setting that produced recorded_value>",
      //   "tested_setting": "<MUST equal production_setting>",
      //   "residual": 1.3e-14, "threshold": 1e-10,
      //   "threshold_basis": "<one line: what the threshold must detect, or how a residual of that size propagates into the quantity>",
      //   "command": "<one-command repro>", "passed": true }
      "method_precondition": null,

      // G8 — reference-number reproduction. null unless the result CLAIMS to match a published value;
      // else REQUIRED. When present:
      // { "published_value": "1.90", "source_locator": "<paper> Table 2",
      //   "comparison_kind": "observable_comparison",
      //   "computed_value": "1.92", "comparable_regime": "<the state/regime compared on>",
      //   "tolerance_or_rule": {"kind":"absolute","value":0.05}, "ratio_or_signed_diff": 0.02, "matched": true }
      // A resolved +0.06 under the same tolerance gives matched=false and reference_mismatch.
      // An incomparable case or insufficient precision gives matched=false and reference_unresolved.
      // Here it is null because chi2_ref makes no published-value match claim (the populated object above
      // is illustrative only); its G4 anchor reproduces an internal adopted value, which is NOT a G8 claim.
      "reference_match": null,

      // G9 — gate discrimination. null unless the value's trust rests on a purpose-built consistency
      // gate / validation chain (a "reduces to a known object" / "matches the reference implementation" /
      // "validated N-way" argument) rather than only on G1-G8 above. When present:
      // { "reference_provenance": "<how the gate's reference was derived — must be independent of the assumption under test>",
      //   "reference_independent": true,
      //   "disputed_dof_retained": true,   // the comparison mode does NOT project out the structure under test
      //   "negative_controls": [ { "variant": "<a known-wrong alternative>", "rejected": true, "margin": "<failure size>" } ],
      //   "production_path": true,         // the gate runs on/against the code path that produced recorded_value
      //   "covers": "<which quantity/layer this validation certifies — it does not transfer to orthogonal layers>" }
      "gate_validity": null,

      // G10 — accelerated / heuristic fast-path scoping. null unless recorded_value comes from a fast
      // path that is a HEURISTIC (a local certificate that does not entail the global answer — e.g. a
      // fixed-start Krylov/subspace iteration for a dominant eigenvalue/quantity). When present:
      // { "fast_path": "<the accelerated/heuristic routine, e.g. fixed-start restarted Arnoldi>",
      //   "guarantee_scoped": true,        // docstring/comment states the precondition + failure mode, NOT a false universal guarantee ("never wrong")
      //   "precondition": "<the condition under which the fast path equals the unconditional answer, e.g. sought mode has bounded-below overlap with the start>",
      //   "failure_mode": "<how a defeating input is constructed, e.g. a target eigenvector orthogonal to every deterministic start>",
      //   "unconditional_path": "<the slow but provably-correct routine kept as escape hatch, e.g. a dense eig solve>",
      //   "auto_selected_when_cheap": true,   // exact path auto-chosen below a size/cost threshold
      //   "precondition_validated": {         // validated at the production setting, not asserted
      //     "structural_argument": "<e.g. positivity/Perron structure forces bounded-below overlap>",
      //     "cross_check": "fast-path ≡ unconditional-path at the production setting, OR on the largest affordable production-regime cases with the extrapolation gap recorded",
      //     "residual": 1e-14, "threshold": 1e-10, "passed": true } }
      "heuristic_scoping": null,

      "notes": ""
    },
    {
      // The argument principle certifies a COUNT — this quantity is the count, and it is reliable.
      "id": "pole_count_R1",
      "quantity": "number of poles of a response/transfer function G(z) in region R1 (= zeros of its denominator D(z) there)",
      "verdict": "reliable",
      "recorded_value": "1",
      "recorded_setting": "rectangle Re[1.28,1.46] x Im[-0.18,-0.055] on the principal branch",
      "required_accuracy": {
        "kind": "absolute", "value": 0.25,
        "uses": [
          { "source": "downstream_sensitivity", "value": 0.25,
            "basis": "an integer count: the rounded count changes only near 0.5, so 0.25 is the decision margin" }
        ]
      },
      "error_budget": [
        // From the refinement ladder, NOT from closeness to an integer: an inaccurate integral can sit
        // close to the wrong integer, so the integer residual below is a consistency check only.
        { "source": "contour sampling (change across the last refinement step)", "estimate": 0.007, "dominant": true }
      ],
      "total_error": { "rule": "linear_sum", "value": 0.007 },
      "refinement": [
        { "setting": "contour samples = 512", "value": "0.991" },
        { "setting": "contour samples = 2048", "value": "0.998" }
      ],
      "boundary_checks": [],
      "converged": true,
      "mirage": false,
      "reference_match": null,
      "cross_method": [
        { "method": "argument-principle winding of D(z)", "value": "1",
          "method_diversity": "a single contour integral of D'/D",
          "model_family": "one agent family built both lanes — model-family independence not established",
          "execution_independence": "production quadrature routine",
          "input_independence": "the region and D(z) only; no expected count was given",
          "raw_input_provenance": "D(z) evaluated by the production evaluator on the contour samples",
          "applicability": "D analytic and pole-free in R1; no zero on or near the contour (see the invariant's preconditions)",
          "known_defects": "a contour passing close to a zero is under-resolved between samples — excluded by the min |D| bound below",
          "diagnostic_limits": "counts zeros, does not locate them" },
        { "method": "independent subdivision count: R1 split into four sub-rectangles, each winding evaluated by a separately written quadrature routine; the sub-counts sum to 1", "value": "1",
          "method_diversity": "four sub-region integrals summed; a different contour geometry from the first lane",
          "model_family": "same agent family as the first lane — model-family independence not established",
          "execution_independence": "separately written quadrature routine, separate process",
          "input_independence": "the region and D(z) only; the first lane's count was withheld",
          "raw_input_provenance": "D(z) re-evaluated on the sub-rectangle contours, including the new internal boundaries",
          "applicability": "valid only when no zero lies on or near an internal boundary — min |D| on the internal boundaries is 0.18",
          "known_defects": "none found; the sub-counts are each within 0.01 of an integer",
          "diagnostic_limits": "shares the evaluator D(z), so it cannot detect an error in D itself" }
      ],
      "methods_agree": true,
      "tolerance": "integer counts equal",
      // G3 invariant — record the semantics, not just a boolean (an auditor must see WHAT was counted).
      "invariant_check": {
        "kind": "argument-principle winding number",
        "function": "D(z) — the denominator / characteristic function; analytic and pole-free in R1, so the winding number equals its zero count",
        "count_semantics": "zeros_of_D (= poles of G); D itself is pole-free (analytic) in R1 so P=0, giving (1/2pi i)∮ D'/D dz = Z. (The integrand D'/D still has simple poles AT the zeros of D, residue = multiplicity — that is exactly what the integral counts.)",
        "region": "Re[1.28,1.46] x Im[-0.18,-0.055]",
        "contour": "rectangle, positively oriented (CCW)",
        "sheet": "principal branch (name the sheet/branch explicitly when the function is multivalued)",
        "preconditions_checked": ["meromorphic in R1", "no zero/pole on or near the contour: min |D| on Gamma = 0.21, with the bound on |D'| times the sample spacing well below it, so |D| cannot vanish between samples", "correct sheet"],
        "raw_winding": 0.998,
        "rounded_count": 1,
        "integer_residual": 0.002,
        // A DIAGNOSTIC threshold, stricter than the 0.25 required accuracy and still blocking: it carries
        // its rationale in `threshold_basis` (G0).
        "integer_residual_threshold": 0.05,
        "threshold_basis": "integrality consistency only: a resolved winding of an analytic function is an integer, so a residual above 0.05 means the contour is under-resolved and the count is not read; closeness to an integer is not an error bound (the sampling error comes from the ladder, in error_budget) and the near-contour hazard is bounded separately by the min |D| precondition",
        "passed": true
      },
      "regression_anchor": null,
      "degeneracy": null,
      "notes": "fixed-seed search reported 'absent' (false negative: the pole moved off the seed); the winding number counts exactly 1 zero of D in R1. The COUNT is reliable; see pole_location_R1 for why the location is not."
    },
    {
      // Same feature, different quantity: the argument principle counts but does NOT locate — so the
      // location is NOT reliable just because the count is. This is the row the count must not certify.
      "id": "pole_location_R1",
      "quantity": "the pole's location z* in region R1 (the LOCATION of the pole counted in pole_count_R1)",
      "verdict": "fragile_method",
      "recorded_value": null,
      "recorded_setting": null,
      "required_accuracy": {
        "kind": "absolute", "value": 0.001,
        "uses": [
          { "source": "comparison_uncertainty", "value": 0.001,
            "basis": "compared against a reference location quoted with an uncertainty of 0.001" }
        ]
      },
      "error_budget": [
        // null: the seed dependence of a fixed-seed search has not been estimated — only a
        // non-reliable row may carry a null estimate.
        { "source": "seed dependence of the fixed-seed search", "estimate": null, "dominant": true }
      ],
      "total_error": null,            // cannot be formed while a source is unestimated
      "refinement": [],
      "converged": false,
      "mirage": false,
      "cross_method": [],
      "methods_agree": false,
      "tolerance": null,
      // null: the winding number is a count, not a locator — no invariant validates the z* value here.
      "invariant_check": null,
      "regression_anchor": null,
      "degeneracy": null,
      "notes": "pole_count_R1 proves exactly one pole exists in R1 but does NOT locate it. The z* value came from a fixed-seed search that is fragile in this regime and is confirmed by no locating invariant — unpromotable until a robust locator agrees (e.g. a contour-moment estimate, or Newton from several seeds converging to the same point)."
    }
  ]
}
```

## `verdict` enum

| verdict | meaning | foldable? |
|---|---|---|
| `reliable` | passed **every applicable** G0–G10 check at the converged setting — including the G0 total error at or below the required accuracy, the G4 anchor, G6 non-staleness and connected-series fingerprint homogeneity, the G7 production-scale method-precondition, the G8 reference-match where a published-value match is claimed, the G9 gate-discrimination audit where trust rests on a purpose-built validation chain, and the G10 fast-path scoping where the value comes from an accelerated/heuristic path, not only G1–G3 | **yes** |
| `mirage` | a candidate optimum/feature that did not survive G1 refinement | no |
| `unconverged` | value still moving as the resolution is refined (G1) | no |
| `method_disagreement` | independent checks (G2) do not agree and the discrepancy is unexplained | no |
| `fragile_method` | result depended on a seed/threshold (or a method used outside its stable regime) and is not confirmed by an invariant/robust method (G2/G3) | no |
| `anchor_failed` | the reference/default configuration did not reproduce its known anchor (G4), so no variation built on it can be trusted | no |
| `degenerate` | a flat-direction parameter quoted as if determined (G5 violation) — report the robust observable instead | no |
| `stale_artifact` | the record's code/input version or timestamp does not match the current run (G6 provenance) — recompute before trusting | no |
| `heterogeneous_series` | points were connected, pooled, interpolated, fitted, or summarized across missing/different complete evaluator fingerprints (G6); matching visible grid labels is insufficient — recompute under one fingerprint or split the configurations into separately identified series | no |
| `precondition_violated` | a structural property the method's validity rests on (commutation with a projector/symmetrizer, Hermiticity, self-adjointness, idempotency, unitarity, variational/Galerkin-subspace invariance) fails — or was only tested at a smaller/cheaper setting than the value — at the production setting/config (G7); the value is **invalid**, not approximate, even if G1-converged | no |
| `reference_mismatch` | the recomputed value differs from a comparable published reference beyond the predeclared quantitative rule, with sufficient precision to resolve the decision (G8) | no |
| `reference_unresolved` | the cases are incomparable, the comparable case could not be computed, or the available precision cannot resolve the comparison under the predeclared rule (G8) | no |
| `circular_validation` | the validation chain invoked to trust the value fails the G9 audit: its reference was co-derived with (or reverse-engineered from) the assumption under test, its comparison mode projects out the disputed structure, it has never rejected a known-wrong variant (no negative control), or it certifies a different layer / code path than the recorded value's — the "validated" status is **void** (the gate carried no information about the disputed structure) and the value reverts to a labeled candidate | no |
| `overclaimed_heuristic` | the value comes from an accelerated / heuristic fast path (a local certificate that does not entail the global answer, e.g. a fixed-start Krylov/subspace iteration for a dominant eigenvalue/quantity) that fails the G10 scoping audit: its docstring/comment states a guarantee the method does not deliver ("never wrong"), or its **fast-vs-exact agreement precondition** (start-overlap / basin membership) was **asserted rather than validated at the production setting**, or no unconditional escape hatch (a dense/direct solve) is retained — the fast path is trusted **beyond its validated precondition**; a false guarantee is a defect even when the wrong output never arises in the production use. **Precedence vs `precondition_violated`/G7:** a structural property that makes the *method itself* valid failing is `precondition_violated`; the *fast-vs-exact agreement* precondition failing, or a guarantee/escape-hatch defect, is `overclaimed_heuristic` (the exact method stays valid; only its acceleration is in doubt) | no |

Only `reliable` rows may be folded into `research_contract.md` / a paper / a conclusion. Every other row
is a **labeled candidate** kept for follow-up or discarded — never silently promoted.

## Field rules

- **G0 required accuracy, error budget and total error (every row)**: `required_accuracy` is an object
  with `kind` (`absolute` or `relative`), a non-empty `uses` list and a `value`. Each use is
  `{ "source", "value", "basis" }` with `source` naming what the quantity is for (`display` — the digits
  or stroke width it is shown with, about half the last displayed digit; `downstream_sensitivity` — how
  far a conclusion moves when it moves; `comparison_uncertainty` — the uncertainty it is compared
  against), a finite positive `value` and a non-empty one-line `basis`. List every use the quantity
  serves; `required_accuracy.value` MUST equal the smallest use value (the strictest use governs). What
  the method could achieve is never a source. `error_budget` lists at least one entry
  `{ "source", "estimate", "dominant" }` with a finite non-negative `estimate` in the same `kind` as the
  required accuracy (or `null` — not yet estimated — which only a non-`reliable` row may carry), and
  **exactly one** entry marked `dominant: true`, whose estimate is not smaller than any other numeric
  estimate. This label identifies the largest contribution, not the only useful refinement target.
  Choose a reducible contribution by its expected effect on the total error or the conclusion and
  its cost; a subdominant reduction may be decisive when the dominant source cannot be reduced.
  `total_error` is
  `{ "rule", "value" }` (plus `"basis"` for quadrature): `rule` is `linear_sum` (the default) or
  `quadrature` (a one-line `basis` stating why the sources are independent is then required), and
  `value` is not smaller than that rule applied to the estimates — checked exactly, so a total rounded
  down is refused (round a quadrature total up) — and the stop rule compares that value with the
  required accuracy. `total_error` may be `null` only on a
  non-`reliable` row. A `reliable` row requires every estimate to be numeric and the total error to be
  at or below the required accuracy; a row claiming `reliable` whose total error is above it is
  `unconverged` instead. A total error more than three orders of magnitude below the required accuracy
  produces the non-blocking `ACCURACY_MARGIN_LARGE` warning. The margin does not establish that
  refinement occurred or wasted work; retain naturally accurate results, and justify further work by
  the task. A
  `tolerance` placed on the quantity itself is derived from the required accuracy, and a stricter one is
  recorded in `notes` as informational and does not block the verdict; a diagnostic threshold (a
  residual, an invariant's integer residual, a precondition) is set by what it must detect or by how
  its defect propagates, carries that rationale, and keeps blocking. The rationale is machine-readable:
  a present (non-null) `invariant_check` or `method_precondition` value must be an object carrying a
  non-empty one-line `threshold_basis`.
  In a full check a reliable row cannot declare failed convergence, disagreement or a failed
  dependent baseline. Set `regression_anchor` to null if no such dependency exists. A new
  prediction requires no literature match. The checker verifies reported outcomes and numerical
  consistency. Declared convergence needs a refinement comparison. Declared agreement needs
  a tolerance and at least two distinct check records with methods, values, provenance, independence,
  applicability, known defects and diagnostic limits. Reusing a method name is permitted. Duplicating
  its entire record contributes one check. Absence of an entire diagnostic from the matrix cannot
  establish inapplicability. Review which checks apply, their diagnostic power and the underlying evidence
  separately. Keep optional precision studies in notes. A failed required diagnostic remains blocking.
  For a declared invariant or method precondition, supply `passed: true` for a reliable result.
  Give scalar residuals with their own nonnegative limits in the same units, as `residual` and
  `threshold` (or `integer_residual` and `integer_residual_threshold` for an integrality test).
  The checker compares the magnitude exactly. A purely discrete invariant may omit both.
  Checker: `python3 $SKILL_DIR/scripts/check_reliability_matrix.py numerical_reliability_matrix_v1.json`
  (exit 0 pass, 1 findings, 2 unreadable or malformed input; `--json` prints the findings). Accepted
  G0 inputs are written in at most 400 characters (an error estimate or accuracy carrying more digits
  than that has no physical meaning, and the limit keeps an extreme literal from crashing the reader)
  and are zero or between 1e-300 and 1e300 in magnitude; within that range every comparison is
  exact (exact rationals; a quadrature total is compared through squares). It also
  checks the matrix bookkeeping: `total`, `reliable` and `not_reliable` are required and must match the
  rows, and `recorded_value`/`recorded_setting` are present exactly on `reliable` rows.
  The checker recomputes coverage from the rows. Its default scope is the matrix contract.
  A zero exit status is compatible with every quantity being unresolved. In JSON, `coverage`
  gives `total`, `declared_reliable`, `not_reliable` (IDs and verdicts) and `required_ids`.
  Read findings even when all rows claim reliability.
  For a conclusion, append `--require-reliable ID ...` with the quantity IDs it uses.
  Any missing or unreliable selection, absent independent comparison or matrix error blocks
  that claim. Valid candidate rows outside the selection remain visible. A budget-only
  inspection cannot be combined with this request. The same quantity computed by several
  routes can have separate row IDs. Preserve the common input and the reason for each
  discrepancy. Compare the selected IDs against the intended coverage independently.
  For scalar check values and a simple absolute rule such as `abs < 0.02`, the checker
  compares their spread to the stated limit. Review other metrics, units, agreement with
  the original equations, diagnostic resolution and actual independence from source evidence.
- `refinement` MUST contain `>=2` settings spanning at least a 2–3× range of the applicable numerical knob (resolution
  **or** size/extent/parity, whichever the value or its precondition could depend on) for any
  `converged: true`. A single setting can never establish convergence. **Bit-identical** values alone
  establish neither a plateau nor a threading failure. Record that the actual consumed configuration
  changed, rule out caching/default overrides, and explain any exactness, symmetry or rounding that
  keeps the values identical. A sensitive control can distinguish an ignored knob when applicable;
  different result values are not mandatory for an exact calculation. These checks do not replace the
  applicable error budget, method-precondition or independent-confirmation evidence.
- Every `reliable` row and every resolved reference comparison (match or mismatch) supplies
  `boundary_checks` listing the artificial boundaries and exterior prescriptions that approximate
  the intended domain. Use `[]` when none affect the quantity.
  A finite domain that defines the observable itself requires no artificial-boundary entry.
  For each affected axis record the actual production boundary or continuation in `production`,
  the replacement or removal in `tested`, and an `evidence` locator for the settings actually
  consumed, the resulting quantity and its change. Give the resulting `residual_estimate` for
  the production quantity in the G0 units. Explain how the evidence supports that estimate.
  An independently derived upper bound may replace `tested` and `residual_estimate` with a numeric
  `bound` in the same units. Give the derivation in `evidence`. In both cases
  `error_source` names the G0 budget entry covering the residual. Mark a G0 source identified as
  an artificial-boundary contribution with `"artificial_boundary": true`; it must have a control.
  When several controls name the same source, its budget must cover the sum of their reported errors.
  A tighter joint bound needs a single control naming all covered boundaries with evidence for their
  combined effect. A comparison at a different
  grid density or with a second solver that retains the same boundary supplies no such evidence.
  Reviewers check this inventory against the actual evaluator and the claimed domain.
- **G6 configuration provenance (when applicable)**: any connected line/trajectory, interpolation, fit,
  pooled statistic, or downstream summary assembled from more than one checkpoint/run MUST carry a
  `configuration_provenance` object. Every point must have a fingerprint computed from canonical
  serialized content that includes the model and branch/sheet, all top-level and nested/defaulted
  integration/discretization settings, solver settings, source/dependency hashes, and the transformation
  into the recorded quantity. `all_points_fingerprinted` and `homogeneous` MUST both be `true`, and
  `unique_fingerprints` MUST contain exactly one digest, for a `reliable` verdict. A timestamp, run id,
  filename, or subset of visible knobs is not a complete fingerprint. Missing or mixed fingerprints give
  verdict `heterogeneous_series`; the repair is a uniform recomputation or separately identified/faceted
  series, never graphical smoothing or selective point replacement. A scalar or a result produced wholly
  within one fingerprinted run may leave the field `null`, with that run fingerprint recorded in
  `recorded_setting` or `notes`. Use a 64-digit SHA-256 digest (optional `sha256:` prefix).
  The checker reads this summary. Check the point records separately before connecting a series.
- **G6 post-correction recomputation (when applicable)**: when a defect is found in anything upstream of
  rows already recorded here, every affected row MUST be **recomputed** — not relabelled, caveated, or
  annotated in place — and the matrix MUST state which rows were recomputed after the fix and which were
  **provably unaffected, with the reason**. A pre-fix row carrying only a status caveat stays
  `stale_artifact`; a matrix (or a downstream table or figure built from it) that mixes pre-fix and post-fix
  rows without saying which is which is not foldable, whatever the individual rows claim. The
  recomputed-versus-unaffected record is made by a **defect impact map**: every downstream cell whose
  inputs intersect the affected domain carries a **measured** status — immune (an exact identity), bounded
  (a deviation measured, and small against its use's stated tolerance), or superseded (recomputed) — never
  a position-in-the-domain argument; an `immune` or `bounded` cell discharges the **provably unaffected**
  branch (the identity, or the measured bound against the stated tolerance, is the recorded reason), and
  every cell with neither status is recomputed; each probe is paired with an identity control whose failure
  invalidates the probe, and superseded stored values are marked do-not-quote where they live.
- **G7 method-precondition (when applicable)**: for any `reliable` verdict whose method's validity rests on
  a structural property (commutation with a projector/symmetrizer, Hermiticity, self-adjointness,
  idempotency, unitarity, variational-subspace invariance), the matrix MUST record that property's
  **disconfirming residual evaluated at the production setting/config** — not only at the smallest/cheapest
  setting; for a projected/effective eigenvalue, record the true-operator residual `‖Oψ − λψ‖/‖Oψ‖` and the
  variance. A precondition verified only at a smaller/cheaper setting than the recorded value does NOT
  satisfy G7 (verdict `precondition_violated`). Use the same configuration identifier or configuration
  object for `recorded_setting`, `production_setting` and `tested_setting`. A display `label` can
  differ when a shared `fingerprint` and all other fields agree. Resolve ambiguous descriptions
  against the consumed settings before relying on them.
- `cross_method` retains its field name and MUST record at least two independently constructed/executed checks, their values, tolerance, raw-input provenance, method applicability, known-defect assessment and diagnostic limits. Independent confirmation requires at least two evidence lanes independently constructed or derived and executed from a neutral question and raw inputs. Record method diversity, model-family diversity, execution independence and input independence separately. Same or similar methods, the same algorithm name, matching hashes or shared legitimate libraries do not by themselves disqualify a lane. Agent names, seeds, reworded prompts, copied answers and simple reruns of the original implementation do not establish independence. Different methods with contaminated input framing still fail. A fresh assessor must substantively inspect the actual steps, method preconditions, known defects and diagnostic power with exact source spans and reasons; a self-filled no-defect checkbox is insufficient. Missing, rejected, stale or non-diagnostic evidence does not count. Keep an explicit project-specific different-method risk requirement when that requirement tests a known shared failure mode. A different scientific model or limit regime is labeled as such and does not establish an apples-to-apples check. A rigorous certificate may be an evidence anchor, but never silently erases the two-independent-evidence floor.
- Independence must also hold **in the setting under suspicion** (mirrors G2): an entry that inherits
  the same suspect knob value, truncation order, or extraction window as the computation it checks
  does **not** set `methods_agree` for that setting, however different the implementations or methods
  are. Their agreement does not test the shared suspect setting. Vary the suspect setting in at least
  one route and demonstrate that the check diagnoses it; otherwise record the check in `notes` as
  "agree, but cannot resolve `<the setting under suspicion>`" and leave `methods_agree` false for
  that setting. Same/similar-method eligibility does not waive this diagnostic requirement.
- **G8 reference-match (when applicable)**: for any quantity reported as reproducing/matching a published
  reference number, record a `reference_match` object — `{ "published_value": …, "source_locator":
  "<paper + table/eq/figure>", "computed_value": <on the comparable regime>, "comparable_regime":
  "<the regime compared on, and any gap to the reference's own regime>", "tolerance_or_rule": <quantitative rule>, "ratio_or_signed_diff":
  …, "matched": true|false }`. Declare `tolerance_or_rule` before evaluating agreement. Use `matched: true`
  for a resolved match. Use `matched: false` and `reference_mismatch` for a resolved difference beyond the
  declared rule. For example, a comparable value of 1.96 against 1.90 gives a signed difference of +0.06 and
  fails an absolute tolerance of 0.05 when both values have sufficient precision. Use `matched: false`
  and `reference_unresolved` if comparability or precision prevents a decision. In `notes`, identify the
  input difference or missing input, the unavailable computation, or the precision limit that prevents a
  decision. Record `computed_value` or `ratio_or_signed_diff` as `null` when unavailable or inapplicable.
  The `reference_match` field itself is `null` only when the result makes no published-value match claim.
  When the match claim asserts the source's *own prescription* was solved (not an independent-model
  comparison), the row MUST also state in `notes`, alongside `reference_match`, whether the transcription
  axis was gated (the frame-map elementwise identity and the as-printed run of G2's shared-model-definition
  clause). Missing notes on `source_reproduction` trigger a review warning. Inspect the content
  manually. An unchecked transcription remains a limitation even if the numbers agree.
  Every reliable row explicitly supplies `reference_match`, including `null` where inapplicable.
  A comparison object records `comparison_kind`. Use `observable_comparison` for a comparison of
  values alone. For claims about the published calculation, provide `prescription` and `fit`,
  each with a `status` and an `evidence` locator identifying the source prescription and the settings
  actually used. Inspect the retained contributions, their evaluation and any approximations, together
  with the calibration data, objective and parameter set that affect the quantity. A demonstrated
  equivalent prescription counts as `matched`. Use `not_applicable` for a fit that does not enter.
  An intentional change (`changed`) on either axis yields `modified_calculation`. Otherwise an
  undocumented consequential input or a substitution for it (`unknown`) yields
  `conditional_reconstruction`. Only matched applicable axes support `source_reproduction`.
  The `matched` flag reports agreement of the observable under the declared comparison rule.
  For a scalar absolute or relative tolerance, use numeric published and computed values and
  `"tolerance_or_rule": {"kind":"absolute","value":0.05}` (or `relative` with a nonzero published
  denominator). Supply the signed computed minus published difference in `ratio_or_signed_diff`.
  The checker recomputes the residual exactly, including differences outside the input magnitude
  range. Use a decimal string for an exact residual exceeding the JSON numeric literal length limit.
  Use the same physical units for both scalar values and for absolute errors and tolerances.
  In a resolved scalar comparison, supply the G0 total numerical error. If G0 uses a relative
  budget, also give the positive normalization `required_accuracy.relative_scale` in the quantity's
  units and identify its basis in the accuracy uses. Multiply the relative total by this scale to
  obtain the absolute numerical error $e$. The G8 relative tolerance has its own denominator,
  the magnitude of the published value. Budgets without a scalar comparison can retain relative
  units throughout.
  Write $d$ for the magnitude of the signed difference and $L$ for the absolute comparison
  tolerance. A match requires $d+e \le L$. A mismatch requires $d-e>L$. For both decisions,
  check that the G0 sources cover the boundary controls and that the total covers those sources.
  A resolved discrepancy remains a candidate for follow-up. If the budget cannot distinguish the
  outcomes, use `reference_unresolved` and identify the precision limit in `notes`. Missing inputs or
  comparability limits can also warrant this verdict. A missing scalar value yields a null residual.
  These tests assess resolution at the estimated numerical error scale. A rigorous bound or a
  confidence statement requires separate evidence. Include source precision in the declared
  comparison rule and its evidence. Use a justified statistic when the decision depends on
  correlations or a probability model.
  For a different quantitative rule, use `{"kind":"statistic","definition":"…","evidence":"…",
  "statistic":1.4,"maximum":2.0}`. The statistic is accepted at or below its stated maximum.
  The checker compares these two numbers; a reviewer verifies the statistic and its limit from
  the cited evidence. A matched reliable row compares its own recorded value. Structured values retain
  their JSON types, including the distinction between booleans and numbers. A calculation
  at another setting needs its own row. Retain full precision in the evidence and round for display.
  Every matrix containing an external comparison declares `reproduced_together` at the top level.
  Use `[]` for individual comparisons alone. For a collective source-reproduction claim, list the
  predeclared quantity IDs covered by the statement. Every member needs its own reliable
  source-reproduction row. Retain failed and unavailable comparisons when reporting narrower
  conclusions. A reviewer checks the list against the scope of the actual statement.
  The checker tests these declarations for consistency. Reading an older version-1 matrix requires
  no change to the file. For the earlier G0 budget and bookkeeping checks, use `--budget-only`.
  Reassessing a historical result against the current contract requires a new evidence record.
- **G9 gate-validity (when applicable)**: for any `reliable` verdict whose trust rests on a purpose-built
  consistency gate / validation chain (rather than only on the G1–G8 evidence in the row itself), record a
  `gate_validity` object with the reference's provenance (and why it is independent of the assumption under
  test), whether the comparison retains the disputed degree of freedom, a nonempty list of **negative controls**
  (each named known-wrong `variant` needs `rejected: true` and a positive numerical `margin` in units
  established by the gate evidence), whether the gate runs on/against the
  production code path, and which quantity/layer the validation covers. A missing negative control, a
  co-derived reference, a stripped comparison mode, or a sibling-path-only validation is verdict
  `circular_validation`. The field is `null` when the row's trust rests only on the G1–G8 evidence itself.
- **G10 heuristic-scoping (when applicable)**: for any `reliable` verdict whose `recorded_value` comes from
  an accelerated / heuristic **fast path** — one whose *local* success certificate does not entail the
  *global* answer (a fixed-start Krylov/subspace iteration for a dominant eigenvalue/quantity is the
  archetype), record a `heuristic_scoping` object showing that (a) the stated guarantee is **scoped to its
  precondition, not overclaimed** (`guarantee_scoped: true` — no "never returns a wrong value" in any
  docstring/comment/README), (b) the `precondition` and its `failure_mode` are documented (how a defeating
  input is constructed), (c) an `unconditional_path` (a dense/direct solve) is retained and
  `auto_selected_when_cheap`, and (d) `precondition_validated` demonstrates — not asserted — that the
  actual operator/input meets the precondition: a structural argument **plus** a fast-path ≡
  unconditional-path cross-check with a recorded residual/threshold, run **at the production setting** if
  the unconditional path is affordable there, else on the **largest affordable production-regime cases
  with the extrapolation gap recorded** (mirrors the G7 production-setting rule and the G8 "nearest
  reachable regime, gap stated" rule; uses the G2 cross-check). An overclaimed guarantee, an asserted-not-validated
  precondition, or a missing unconditional escape hatch is verdict `overclaimed_heuristic` — a false
  guarantee is a defect even when the wrong output never arises in the production use. The field is `null`
  when `recorded_value` comes from the unconditional path directly, or the method carries no fast/heuristic
  split. (Distinct from **G7**: G7 records a structural property that makes the *method* valid at the
  production setting; G10 records that a *fast approximation* to a valid method agrees with the exact one
  there, plus the guarantee-integrity and escape-hatch obligations G7 does not carry. **Precedence when
  both could seem to apply:** a method-validity structural property failing → `precondition_violated`; the
  fast-vs-exact agreement precondition, or a guarantee/escape-hatch defect → `overclaimed_heuristic`.
  Distinct from **G3**: G3 says prefer a robust invariant *instead of* the heuristic; G10 governs a
  heuristic deliberately kept as a performance fast path.)
- `invariant_check`, `regression_anchor`, `degeneracy` are `null` when not applicable; when present they
  carry the disconfirming evidence, not a bare boolean.
- A present `invariant_check` SHOULD record what was actually counted, not only `passed`: the `function`
  the invariant was applied to, the `count_semantics` (zeros, poles, or `Z − P`), the `contour`
  orientation and `sheet`/branch, the `preconditions_checked`, and the unrounded `raw_winding` with its
  `rounded_count` and `integer_residual`. A bare integer with no semantics is not auditable, and an
  argument-principle count certifies a **count, not a location** — do not let a passing count promote a
  separately-derived location (record the location as its own row).
- `recorded_value`/`recorded_setting` are `null` unless `verdict == "reliable"`.
