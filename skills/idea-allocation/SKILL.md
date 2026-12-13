---
name: idea-allocation
description: "Decision layer for allocating research effort across a portfolio of ideas: Thompson-sampling allocation from per-idea posteriors (a Beta construction with Laplace pseudo-counts), slot-based cuts into deep investment vs reconnaissance vs hold, cold-start handling for ideas without a posterior, and an activation monitor for ideas parked on recorded conditions (external activation conditions and missing admission evidence) with ready-to-paste lifecycle-transition commands. Use before each investment round, after new evidence has updated the belief graph posteriors, or when checking whether waiting ideas can enter play. Verification costs are for the researcher only. The caller supplies slot counts and an explicit random seed for replay."
---

# Idea Allocation

Turn per-idea posteriors into one round of investment decisions, and watch the
queue of ideas waiting for their entry condition. Two standard-library Python
scripts, no third-party dependencies:

- `scripts/thompson_allocation.py` — one Thompson-sampling draw per eligible
  idea, ranked, cut into deep investment / reconnaissance / hold, written as
  an `allocation_decision_v1` artifact.
- `scripts/activation_monitor.py` — a check report over ideas parked in the
  condition-carrying states (`waiting_activation` and `admission_blocked`),
  grouped by condition kind, with a ready-to-paste lifecycle-transition
  command for every condition already satisfied.

## When to use

- Before each investment round: decide where the next block of person-time
  and compute goes.
- After new evidence has been folded into the belief graph and posteriors
  were re-derived: re-read the fresh posteriors and re-allocate. Revival is
  automatic this way — an idea whose posterior rose on new evidence simply
  starts winning draws again; nothing needs to be un-archived by hand here.
- Any time you want to know whether a parked idea (waiting on an external
  condition, or blocked on missing admission evidence) can move: run the
  activation monitor and follow its check guidance.

## Scientific merit and resource planning

Read each posterior and its evidence count from the store. For a new
allocation, require `posterior.assessment_scope` to be `scientific_merit`.
This declaration covers both numbers. It does not establish the quality
of the evidence. A historical posterior without a scope remains readable,
even with status `current`. Keep it out of sampling, exploration and
readmission until a fresh scientific assessment has been made. Never
add a scope to a past score by hand.

The sampler uses these two numbers for each eligible idea. The caller sets the number
of slots for the whole round. A slot is a proposal for the researcher.

- Report equipment, compute time, expense and uncertainty separately to
  the researcher using the estimates in the card’s `minimal_compute_plan`.
  Mark missing estimates as unknown. Never use verification cost to change
  a posterior, eligibility, rank, tie, sampling weight or slot assignment.
  A test can discriminate between competing predictions even if it requires
  substantial resources.
- A pairwise review may identify a source or a test worth following up.
  Check that evidence independently before updating the belief graph.
  Panel scores, votes and preferences carry no evidential weight. Never
  use them to break a tie or adjust a draw.
- For fixed evidence, posteriors, node IDs, eligibility, seed and slot
  counts, changing resource estimates leaves all draws and assignments
  unchanged. The full snapshot digest and decision ID still record the
  changed input.

## Input: the campaign store snapshot

Both scripts read the engine's real `nodes_latest.json` directly. The current
store shape is a top-level mapping from node id to node object. A standalone
wrapper object with `campaign_id` and `nodes` is also accepted for fixtures and
exports, where `nodes` may be a list or a mapping from node id to node. For the
native engine map, provide `--campaign-id` or use the standard path
`.../campaigns/<campaign_id>/nodes_latest.json`, from which the scripts infer
the campaign id. Per node, the pinned fields are:

| field | meaning |
| --- | --- |
| `node_id` | engine short id: 8 chars of lowercase Crockford base32 (digits + lowercase letters minus `i`/`l`/`o`/`u`), as pinned by the engine idea_node_v1 contract |
| `lifecycle_state` | one of the engine lifecycle machine's states: `candidate`, `admission_review`, `admitted`, `needs_refresh`, `admission_blocked`, `waiting_activation`, `archived`. Required — there is no default, and the retired `active` value marks an unmigrated store (rejected with a migration hint) |
| `posterior` | optional object with `value` in [0, 1], `evidence_count` >= 0, `updated_at` ISO 8601, optional `gaia_package_ref`, `extraction` and `status` (`current`, `provisional`, `stale`). Sampling requires explicit status and `assessment_scope: scientific_merit`. |
| `literature_coverage` | optional object from `idea-posterior` with `status` (`saturated`, `coverage_incomplete`, `metadata_only`) and optional `survey_ref`, `close_prior_matrix_ref`, `report_ref`, `exploratory_allocation`. Missing coverage means `metadata_only`. |
| `activation_condition` | required for the two condition-carrying states — `waiting_activation` (external condition) and `admission_blocked` (missing evidence admission needs): `kind`, `description`, `satisfied`, optional `last_checked_at` |

`activation_condition.kind` is one of `tool_readiness`, `data_release`,
`stage_reached`, `exploratory_computation`, `required_evidence`, `other`. A
store that fails validation is rejected as a whole, with every problem listed
— the scripts refuse to allocate on top of malformed belief data.

The engine enforces the lifecycle machine at the store: nodes are born
`candidate`, a posterior write is legal only in `admission_review` /
`admitted` / `needs_refresh`, and the engine itself derives `admitted`
(posterior `current`) or `needs_refresh` (anything else) from each writeback.
The allocation script checks those conditions again. Sampling requires
`admitted`, a current scientific assessment, `saturated` coverage, both nonblank
`survey_ref` and `close_prior_matrix_ref`, and no exploratory flag.
An explicit grounding failure also puts the idea on hold until resolved.
An admitted node that fails these checks stays on hold. When the posterior
includes an `extraction`, the loader also checks its target, graph pin,
input revision and digest and requires a pinned `report_ref`. The digest
binds the assessment scope when present. File contents
are checked at writeback. Allocation reads only the stored record.

## The Beta construction, and why

Each eligible idea with posterior summary `value = v`, `evidence_count = n`
samples from:

```
Beta(alpha = v * n + 1,  beta = (1 - v) * n + 1)
```

Read `n` as an equivalent sample size: the belief is treated as if it came
from `n` observations with success fraction `v`, plus one Laplace
pseudo-count on each side. Why this is the right shape:

- Zero evidence gives `Beta(1, 1)`, the uniform distribution: no evidence
  means no opinion, and the draw lands anywhere with equal density.
- The distribution mean `(v * n + 1) / (n + 2)` tracks `v` (the bias is at
  most `1 / (n + 2)`), and the variance `mean * (1 - mean) / (n + 3)` shrinks
  like `1 / n`: concentration grows with the amount of evidence.
- Little evidence means a wide distribution, so a weakly-explored idea draws
  with high variance and regularly out-draws a better-believed idea. That IS
  the exploration mechanism — it falls out of the construction rather than
  being bolted on as a bonus term.
- The density is strictly positive on the open interval between 0 and 1 for
  every finite `n`, so no idea's chance of drawing high is ever exactly
  zero. Nothing starves: the tests exhibit the exact upset probability of a
  weakly-believed idea over a strongly-believed one, nonzero at every
  evidence level (a few percent at low evidence, astronomically small but
  still positive at high evidence).

## Running an allocation round

```
python skills/idea-allocation/scripts/thompson_allocation.py \
  --nodes /path/to/idea-store/campaigns/<campaign_id>/nodes_latest.json \
  --seed 42 --deep-slots 2 --recon-slots 3
```

- `--seed`, `--deep-slots`, `--recon-slots` are required. There are no
  default slot counts on purpose: slots encode real person-time and compute
  capacity for the coming round, which only the caller knows. Pick them per
  round and treat them as the budget dial.
- One draw per eligible idea (admitted with a current scientific assessment and eligible
  literature coverage), draw order fixed by sorted node id, ranked by sampled
  value descending, with exact draw ties ordered by node ID. The top
  `deep_slots` become `deep_investment`, the next
  `recon_slots` become `reconnaissance`, the rest `hold`.
- Every candidate carries a `budget_note` explaining its cut, including
  whether the draw landed above the posterior mean (an exploration draw) or
  below it (a conservative draw), plus the literature coverage status and
  allocation eligibility.
- `--dry-run` prints the summary and writes nothing. Otherwise the artifact
  goes to `artifacts/allocations/allocation-<decision_id>.json` (override the
  directory with `--artifact-dir`).

### Cold start and the admission pipeline

Ideas still in the admission pipeline (`candidate` and `admission_review`) are
never sampled and never occupy a deep slot; they are appended to the tail of
the reconnaissance list with a fixed note, outside the slot budget. An explicit
grounding failure or a historical posterior without a scope during
admission review puts the idea on hold instead. The first
unit of work for such an idea is always the same: run the admission gate and
close-prior survey, build its belief-graph entry, and obtain a first posterior
through the engine's writeback (which itself moves the node to `admitted` or
`needs_refresh`), then it competes normally. If many cold starts pile up,
batch them across rounds — their notes make them easy to spot.

A `needs_refresh` idea stays on hold pending fresh review and writeback,
with one exception. A `provisional` posterior with
`assessment_scope: scientific_merit`, `coverage_incomplete`, both
close-prior references and explicit `exploratory_allocation: true`
may use an unfilled reconnaissance slot. These ideas are considered in
node ID order after the formal draws. Their rows have
`allocation_eligible: false` and `sampled_value: null` even when a slot is available. This never
authorizes deep investment, formal ranking or promotion.

For `admission_blocked` ideas, produce the missing evidence and re-enter
`admission_review`. The activation monitor prints the command once the
condition is satisfied.

### What reconnaissance means

A reconnaissance slot is a small, bounded scouting investment. Legitimate
destinations:

- Literature deep reads that produce evidence notes for the belief graph.
- Exploratory computations — small-scale feasibility or order-of-magnitude
  estimates. Their results feed back as observations into the belief graph
  ONLY after passing the numerical reliability checks; a scouting number that
  failed its checks is not evidence.
- Commissioning a pairwise review to identify unresolved scientific
  questions. The review requires independent investigation and an explicit
  rubric. Keep its judgments separate from the evidence count.

Deep investment is the full treatment: sustained derivations, production
computations, manuscript-grade work.

## Monitoring ideas parked on a condition

```
python skills/idea-allocation/scripts/activation_monitor.py \
  --nodes /path/to/campaign-store/nodes_latest.json \
  --store-root /path/to/campaign-store
```

Parked ideas do not participate in allocation. The monitor scans both
condition-carrying states — `waiting_activation` and `admission_blocked` —
groups them by condition kind, and prints check guidance per kind:

| kind | what to check |
| --- | --- |
| `tool_readiness` | run the concrete command or flag that proves the tool or environment is ready (a version probe, a seeded smoke run) |
| `data_release` | the publication status of the awaited data source or release channel |
| `stage_reached` | whether the named project stage or milestone has been reached |
| `exploratory_computation` | whether the exploratory computation artifact exists AND passed the numerical reliability checks |
| `required_evidence` | whether the named missing evidence now exists as a recorded artifact (and, for computed evidence, passed its reliability checks) |
| `other` | no standard probe — follow the condition description verbatim |

For a parked node with `satisfied: true` and a positive `revision`, the report
prints a ready-to-paste command for the campaign store's RPC helper. The
command includes `expected_revision`. Records missing their revision remain
visible with no command.

```
echo '{"method":"node.set_lifecycle","params":{...},"store_root":"..."}' \
  | node packages/idea-engine/bin/idea-rpc.mjs
```

The suggested target respects the engine's lifecycle machine: a satisfied
`admission_blocked` node re-enters `admission_review`, while a satisfied
`waiting_activation` node returns to the state its stored data supports (no
posterior means `candidate`; a current scientific assessment with eligible
coverage means `admitted`; any other posterior means `needs_refresh`).

The monitor reads the store and leaves execution to the caller. The
`idempotency_key` identifies the campaign, node, revision, source and
target states, and condition kind and description. Retry an unchanged
request with its original key. A later return to the same waiting state
requires a fresh command from the current snapshot. The monitor only reads
`last_checked_at`, which the caller updates when performing a check.

## The decision artifact

`allocation_decision_v1` (structure pinned with the campaign-store contracts;
the script validates its own output and refuses to write an artifact that
fails validation):

| field | content |
| --- | --- |
| `decision_id` | deterministic 8-character engine handle derived from the campaign ID, seed, timestamp, method and all fields of `inputs` |
| `campaign_id` | campaign short id (8-char engine convention, same alphabet) |
| `generated_at` | ISO 8601 date-time |
| `method` | always `thompson_sampling` |
| `random_seed` | the seed that produced the draws |
| `inputs` | `algorithm_version`, `deep_slots`, `recon_slots` and `nodes_sha256` over the normalized store ordered by node ID. New decisions use algorithm version 2. Decisions without inputs or with version 1 remain read-only. |
| `candidates` | per idea: `node_id`, `lifecycle_state`, `posterior_value`, `evidence_count`, `sampled_value`, `posterior_status`, `allocation`, `literature_coverage_status`, `allocation_eligible`, `exploratory_allocation`, `budget_note`; only `admitted` rows may carry a `sampled_value`, `posterior_status` is null without posterior data, and sampled/eligible candidates must be `current` |
| `waiting_activation` | per waiting idea: `node_id`, `activation_condition`, `last_checked_at` (admission_blocked ideas appear among candidates as holds instead) |

Human-readable portfolio summaries display posterior and sample values with a
few decimals only; exact values remain in the JSON artifact and in the engine
store snapshot.

## Seed and reproducibility

Keep the original store snapshot. For byte-for-byte replay, use the same
Python and algorithm versions, campaign, store, seed, both slot counts and
`--generated-at`. Changing even unused capacity changes the decision
identity. A completed file is published atomically in the destination
directory. Replays leave identical files untouched. If an existing file
differs, preserve it and inspect the conflict with `--dry-run`. Writing
requires a filesystem that supports same-directory hard links.

## Interfaces to the sibling machinery

- Campaign store: supplies `nodes_latest.json`; receives lifecycle
  transitions only through its RPC helper, never by direct file edits from
  here. The artifact structure is pinned with the store's
  `allocation_decision_v1` contract.
- Belief graph: sole source of `posterior`. New evidence (deep-read notes,
  checked exploratory computations) goes into the graph,
  the graph re-derives posteriors, and the next allocation round simply reads
  the fresh values — that loop is the revival mechanism.
- Pairwise review can inform the researcher. Its outcome never updates the
  posterior or the allocation automatically.

## Tests

```
python -m pytest skills/idea-allocation/tests/
```

The statistical tests hold the sampler to exact theory with tolerances
derived from the Monte Carlo standard error of each estimator (5-sigma
bands, per-comparison false-failure probability about 5.7e-7) — never
hand-picked percentages. Exact rational arithmetic (integer-parameter Beta
closed forms) anchors the tail and upset probabilities; allocation logic,
artifact validation, byte-level seed reproducibility, and the pinned RPC
request shape (against a mock helper) are each locked by their own tests.
