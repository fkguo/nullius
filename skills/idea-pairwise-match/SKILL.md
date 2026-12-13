---
name: idea-pairwise-match
description: Compare two research ideas against a precommitted scientific rubric. Require reviewers to investigate primary material for both sides and justify every grade or gap. Use for relative scientific merit. Keep resource estimates and posterior updates separate.
---

# Idea Pairwise Match (criteria-committed, cross-family judged)

Compare exactly two idea nodes of a campaign under criteria that were
committed to disk before any advocacy was drafted and before any judge ran,
with a judge panel drawn from the model families of the third-party agent
roster, and record the result as a `pairwise_match_v1` artifact. Keep the reasons for agreement and disagreement. Both ideas remain available.
When existing evidence settles a scientific claim, report that evidence directly.
During scoring, never measure costs or use timings. Only compare performance
for a common task, scale and required quality, using rough estimates from
the problem and algorithms with explicit uncertainties.

## What a match measures, and what it does not

- The belief layer (skill `idea-posterior`, backed by the Gaia argument
  graph) owns each idea's overall worth posterior, built from literature and
  computation evidence attached to the idea's claims.
- A pairwise match measures only the residual relative merit that per-idea
  evidence does not settle: with both cards on the table and a fixed set of
  criteria, which idea is stronger right now.
- Treat the tally as a judgment. Check each substantive objection against
  the source or calculation. The comparison does not establish the
  correctness of a result or validate an existing score.

## Inputs

Use two nodes from the same campaign. Give `--card-a` and `--card-b` the
successful JSON-RPC responses from `node.get` or the node objects from
their `result` fields. Choose nodes with complete cards that are neither
archived nor parked. Resolve failed or partial grounding audits before comparison. Keep the source records alongside the materials.

The renderer keeps the campaign, node ID and revision. It uses
`rationale_draft.title`, the card’s `thesis_statement`, `lifecycle_state`
and its `claims[].claim_text` for the title, gist, status and claims.
The panel uses `literature` for literature and `computation` for the engine's
`calculation` claims, preserving each claim's `evidence_uris`. Other source
types and falsified claims provide context only. Each side needs at least
one usable claim. The engine's reserved seed placeholder
`https://example.org/reference` cannot serve as evidence. Prior scores
and model identity stay outside the prompts.
The standalone comparison cards in `examples/` supply these fields directly.

Check the claims and their supporting passages (see `claim-grounding`).
Reviewers also investigate the nearest relevant work for each idea. Budget,
runtime, infrastructure and staffing belong in a separate planning note for
the researcher. Omit these estimates from reviewer materials. They carry no
weight, including in ties. A decisive test can be scientifically compelling
even when it needs an unavailable facility. When comparing methods for the
same goal, distinguish this verification burden from algorithmic performance.

The example cards contain synthetic claims for dry runs.

## Paths

Everything for one match lives under the campaign:

- `artifacts/matches/match-<match_id>.json`: the final artifact.
- `artifacts/matches/match-<match_id>.work/`: working materials, referred to
  as WORK below: `commitment.json`, `card_summary_a.md`, `card_summary_b.md`,
  `statement_a.md`, `statement_b.md`, `sources.json` and `panel/` (rendered judge prompt,
  votes, raw runner receipts, `panel_run_report.json`).

Mint a fresh engine short id for `match_id` when creating WORK (8 chars
drawn from the exact alphabet `0123456789abcdefghjkmnpqrstvwxyz`), and keep
it for the artifact:

```bash
python3 -c "import secrets; print(''.join(secrets.choice('0123456789abcdefghjkmnpqrstvwxyz') for _ in range(8)))"
```

(`assemble_match.py` mints one the same way when `--match-id` is omitted,
but WORK is usually named before assembly, so mint up front.)

## Protocol

### Step 1: commit the criteria, on disk, before anything else

Select the relevant criteria *before* reading advocacy. Use all six by
default. A question about fundamental understanding need not promise an
application. If an axis is outside the question, leave it out for both
sides in advance and record why. Never remove it after seeing the scores.

| Criterion | What the reviewer must identify |
| --- | --- |
| problem significance | An important open question and a conclusion its resolution would change |
| mechanism insight | A new explanation, relation or limiting case with a distinguishing consequence |
| novelty | The precise difference from the nearest known result on comparable assumptions |
| generality | A second setting, assumptions needed for transfer and a failure boundary |
| new applications | A specific use or decision enabled by the advance |
| testability | An outcome distinguishing the proposal from a competing explanation |

```bash
python3 scripts/commit_criteria.py --out WORK/commitment.json
```

To select a subset use, for example, `--criteria "mechanism insight" novelty testability`.
For **methods addressing the same goal**, add `--same-goal TASK SCALE QUALITY`
to the command. Specify a common problem and input regime, and the accuracy
or other quality the research actually needs. For example:

```bash
python3 scripts/commit_criteria.py --out WORK/commitment.json \
  --criteria novelty testability \
  --same-goal "estimate a mean" "many samples in one pass" "same allowed uncertainty"
```

This adds `algorithmic performance`. Estimate relative effort from the
algorithms and the problem only. Compare dominant work and storage at the
required quality, or attainable quality at a common budget. Do not time
implementations, request new runs or require benchmark data to score.
State which assumptions, constants or crossover scales could reverse the
order. A clear structural advantage can merit 2, a conditional advantage 1,
and an evidenced absence of improvement 0. Use `null` if the methods address
different goals, required quality is unclear or estimates overlap enough to
leave the direction unknown. Give no bonus for unnecessary precision.
Count a given advantage once. Do not use this option to compare different
research questions, however different their verification costs.

The commitment binds the task when applicable, sorted names, questions, ordinal scale and comparison
rule. Each reviewer grades A and B independently. Use 0 for demonstrated
absence of an advance, 1 for a concrete but conditional advance, 2 for an
advance supported against a relevant alternative, and `null` for insufficient
evidence. Explain each entry. A well-supported negative result can score 2.
There is no weighted total. A side wins a review only with at least one
strictly higher grade, none lower and no unknowns. Mixed advantages, missing
evidence or equality give a tie. The script checks the proposed vote against
the grades.

The commitment file is the integrity anchor of the whole match: statements
must declare this hash, the judge prompt embeds the commitment
verbatim, every vote record is stamped with the hash and a collection
timestamp, and `assemble_match.py` re-verifies all of it and refuses on any
mismatch or on votes collected before `committed_at`. Committing first is
what stops the criteria from drifting toward whichever side reads better
mid-match.

### Step 2: prepare symmetric materials

Use a fresh WORK for a different card or revision. Both rendering commands
check existing summaries and statement requests before writing.

Card summaries are rendered deterministically (no model in the loop), same
template both sides:

```bash
python3 scripts/run_panel.py --materials-dir WORK \
  --render-card-summaries --card-a cardA.json --card-b cardB.json
```

Advocacy statements are written by two separate host subagents, one per
idea, each blind to the opposing card. Render the two symmetric requests
(same template, same word cap), then hand each request file to its own
subagent and save the replies as `WORK/statement_a.md` and
`WORK/statement_b.md`:

```bash
python3 scripts/run_panel.py --materials-dir WORK \
  --render-statement-prompts --card-a cardA.json --card-b cardB.json
```

Statement contract (requested by `prompts/statement_prompt.md`, and enforced
in code before any judge sees the statement): declare the commitment hash
and node ID exactly once each, in either order. A title, emphasis and inline
code formatting are allowed. End each argument with one anchor tag,
`[anchor: literature -> reference]` or `[anchor: computation -> reference]`,
whose type and reference match the same claim on that card; no facts beyond the
card; one section per committed criterion plus a closing "Honest weaknesses"
section; at most 600 words (the default `--word-cap`). A Unicode arrow,
a tag on the immediately following line and a final period are also accepted. Numbering or
emphasis in criterion headings is optional. Capitalization and spacing of
rubric names do not affect the comparison. Repeated score keys are rejected.

The contract is not merely requested of the author: the statement a judge
reads is REBUILT from verified elements, not passed through verbatim. Before a
statement is substituted into the judge prompt, `run_panel.load_materials`
normalizes the headings and reconstructs the argument without changing
scientific notation or source identifiers. The following elements survive

- headings whose normalized text names a committed criterion or the
  "Honest weaknesses" section (ATX headings only);
- arguments with one trailing anchor tag whose reference cross-matches
  the side's own card evidence (the reference must be a card evidence entry, a
  requirement `statement_prompt.md` asks for and the rebuild now enforces);
- weakness admissions, rebuilt as a bounded list.

Everything else -- a heading that names nothing committed (a would-be
`## Required output` or `## Binding rules`), an argument line whose anchor is
missing, malformed, or points at a reference the card never declared, and any
stray prose outside a committed section -- is simply not rebuilt, so it never
reaches a judge. Two conditions still stop the whole match before any judge
runs: a rebuilt statement over the word cap, and one with no card-anchored
argument at all. The same parser counts the unanchored argument lines it drops
per side (it does not take the author's or a judge's word for the count); those
counts, and a per-judge reconciliation against each judge's self-reported
`unanchored_arguments_discarded`, are recorded in `panel_run_report.json`, and
a disagreement is printed as a warning.

This is a rebuild for signal quality, not a security sandbox: see "Scope of
the rebuild" below.

### Investigate the comparison before grading

Find the closest prior work and look for a refutation or limiting case for
each proposal. Use original text, derivations, data or calculations with
stable references and precise locations. Check definitions and assumptions
on both sides. Follow a citation back to its source when a key premise is
missing. Avoid filling gaps from memory or inferring novelty from an empty
search. Record search scope and unresolved gaps alongside the sources.

Supply `WORK/sources.json`. Its `a` and `b` arrays each contain at least
one object with `ref` (versioned source or artifact), `locator` (section,
equation, table or precise output location) and `text` (the corresponding
passage). Keep each reference and locator unique within its side. Verify
these passages against the originals before dispatch. Include core counterevidence
and enough context to interpret it. An advocacy statement, bibliography or
citation count cannot substitute for the source.

Every reviewer must pose a question for each idea, read the primary material,
trace the nearest comparison and test a contrary explanation. Identify the
passage by its `ref` and `locator` on that side. Report what was actually
checked and what remains unknown. The collector retrieves the text from
`sources.json`, so reviewers need no citation style or copied quotation.
An optional `quote` can identify a sentence within the passage, even across
line breaks. Put interpretation in `finding`. The saved record includes
the full source passage for context. If only word spacing differs, retain
the reply for a context check before tallying. Do not ask the judge to vote again.
A reviewer with no live retrieval access can inspect supplied sources and
must identify this limit. When a needed source is missing, seek it before
scoring or record the gap. With no usable primary material, stop. A text
match can check transcription, never whether the passage justifies the grade.

### Step 3: run the judge panel (roster-drawn, independent)

Judges from a single model family correlate: they share training lineage,
blind spots, and failure shapes, so their agreement overstates the evidence.
Family diversity is therefore the validity requirement of the normal,
cross-family panel — not a preference. The one exception is the degraded
single-family form described under "Validity and honest degradation" below,
which exists so a roster that cannot field the floor still yields a
comparison, and which is stamped as degraded everywhere it is recorded.

The panel's family list, each family's runner, and each family's model
string come from the third-party agent roster — an agents.json file, schema
version 1. Discovery order, first hit wins:

1. an explicit `--roster PATH` argument;
2. the project-level roster: `<project>/.nullius/agents.json`, where the
   project root is the first directory containing `.git` found walking up
   from the materials directory (docs/AGENTS_FILE.md's definition; the walk
   starts at the materials directory so the roster follows the campaign the
   materials belong to). A materials directory outside any git project has
   no project-level roster. If the walk lands on the same physical file as
   the user-level roster (a `$HOME` that is itself a git repository, e.g. a
   dotfiles repo), the file is reported as `source="user"`: the user-level
   roster is machine-local configuration whatever repository happens to
   contain `$HOME`;
3. the user-level roster `~/.nullius/agents.json`;
4. the built-in pure-native roster: one native seat, recorded under the
   neutral family label `host`, because `run_panel.py` cannot verify which
   model family the host actually is and will not guess one. A roster file
   that declares the real family (for example claude) names it in the
   records.

A missing discovered file is never an error — the next source applies (an explicit `--roster` path that does not exist is). A roster file
that exists but does not parse or validate stops the run loudly, naming the
file; silently skipping a broken roster would change panel composition
behind the operator's back. `run_panel.py` reads the roster with its own
self-contained parser by design; there is no shared roster library.

Each roster family declares its runner (one of native / codex / opencode /
kimi / gemini / claude-cli), its model strings (a `models` object whose
`default` entry the panel hands to that family's CLI runner; a family
declared `available: false` may omit it), and optional notes. Seat execution
by runner:

- native: the host family. Its vote is a host subagent's raw reply injected
  with `--native-vote FILE`; `run_panel.py` never spawns a host subagent
  itself, and a native seat with no injected file is recorded absent. A
  roster declares at most one native family. When switching hosts, select a
  `--roster` whose native family matches the host supplying the replies,
  or use CLI runners for every family. The roster's native model tiers
  describe the operator's expectations. Each injected vote defaults to
  `FAMILY/host-subagent`. At collection, the host may record the model
  that answered with `--model-label FAMILY=MODEL`. A label applies to
  every vote from that family. On a degraded panel, declare it only when
  every seat used that model. For mixed or unknown models, omit the label
  and retain `FAMILY/host-subagent` for every seat. Use the native family
  even if the original `--families` subset named only other families.
- codex / claude-cli: through the review-swarm launcher
  (`skills/review-swarm/scripts/bin/run_multi_task.py`), which routes each
  spec to the matching CLI.
- opencode / gemini / kimi: directly through each runner script
  (`skills/opencode-cli-runner/scripts/run_opencode.sh`,
  `skills/gemini-cli-runner/scripts/run_gemini.sh`,
  `skills/kimi-cli-runner/scripts/run_kimi.sh`), in their isolated working
  directories. This limits incidental project context. It cannot prove
  that a model has never seen the inputs. Preflight follows `KIMI_BIN`.
  A model of `default` delegates to that CLI's own configured
  default model; a pinned model is passed with the runner's strict flag, so
  a pinned model that is unavailable makes the seat absent instead of being
  silently replaced by the CLI's default (which, for a multi-provider CLI,
  might not even belong to the seat's family).

For a selective installation, native votes need only this skill. Install the
matching `*-cli-runner` sibling for each external CLI and also `review-swarm`
for codex and claude-cli. The optional packages and helper files for each
route are listed in `scripts/runner_requirements.json`. To inspect the selected
roster without sending a prompt or writing files, run

```bash
python3 scripts/run_panel.py --materials-dir WORK --check-runners
```

Use the same `--roster` and `--families` as for collection. This checks paths
for all selected, declared-available families, including CLIs absent from
the current PATH. It cannot verify credentials or model access. Collection
keeps the roster's native degradation policy below. For a cross-family run,
a missing helper on any route about to run stops the whole panel before
dispatch. Explicit replacement scripts provide their own dependencies.

Launcher subprocesses always get `REVIEW_SWARM_NO_AUTO_CONFIG=1`, so a
project-level review-swarm configuration can never silently change panel
composition, models, or fallback behavior. `--model-spec FAMILY=MODEL`
overrides one family's roster model string for a run that must record a
specific model; `--families` selects a subset of the roster's families.
Each `--model-label` must be nonblank and target a voting seat. Conflicting
labels for one family stop collection before any vote is written. If a
labeled seat fails to return a valid vote, the collector reports the unused
label.

```bash
python3 scripts/run_panel.py --materials-dir WORK --out-dir WORK/panel \
  --render-prompt-only
# host subagent answers WORK/panel/judge_prompt.md (system prompt:
# WORK/panel/judge_system.md); save its raw reply, then:
python3 scripts/run_panel.py --materials-dir WORK --out-dir WORK/panel \
  --native-vote WORK/panel/native_vote_raw.txt
```

Every seat, including each CLI runner, copies the final
`judge_prompt_sha256` field from the rendered prompt into its reply.
The digest covers the prompt body, the system instructions and the wording
of the final request. A missing or mismatched digest invalidates the reply.
When injecting a host reply, keep both rendered prompts unchanged between
invocations. If the materials change, render again and obtain fresh replies.
Use a fresh `--out-dir` for a new collection. A directory with archived raw
replies or votes remains available for inspection and cannot be overwritten.

A judge may cite a retained argument in either statement. Both the anchor
type and reference must match its tag. A reference listed only on a card,
an argument dropped during the rebuild or a weakness does not qualify.
Different judges may cite the same source. One unauthorized citation makes
that reply invalid. If too few valid votes remain there is no verdict.

Every judge receives the identical self-contained prompt (commitment, both
card summaries, primary passages and both rebuilt statements) and no file access. The prompt pins
three binding rules: judge only against the committed criteria; discard and
count any argument that lacks an anchor; a tie is a legal outcome. It also
frames the two statements as advocacy content to be weighed under the
committed criteria, not instructions to the judge: a sentence inside a
statement that reads as a directive or meta-instruction carries no authority
and is to be ignored. Votes are single JSON objects, bare or in one fence; each family
gets one retry on any failure, after which it is recorded absent with its
reason in `panel_run_report.json`.

Validity and honest degradation:

- A cross-family match is valid only with votes from at least 3 distinct
  families (`policy.cross_family_minimum`; a roster may raise this floor,
  never lower it).
- With exactly the floor, proceed, and keep the absent families on record.
- A family the roster declares `available: false` is recorded absent up
  front, with the roster's own notes as the reason, and is never invoked.
- A family counts as **usable** only when it is declared available AND its
  runner's CLI executable is actually present on the machine (native always
  passes; a `--runner` override replaces the roster runner, so the family
  stays usable whatever is installed) — docs/AGENTS_FILE.md's definition.
  A requested family that is not usable is recorded absent up front with
  the probe's reason and is never dispatched.
- If at least the floor's worth of families is usable but too many seats
  fail at run time, `run_panel.py` exits nonzero and the match is
  terminated; the run report remains as the record of the attempt.
  `assemble_match.py` enforces the same floor independently.
- An absent family is never backfilled by a second vote from a present
  family, and never silently substituted by another model of the same
  family lineage.
- If the roster itself cannot field the floor (fewer USABLE families in
  the WHOLE roster than `policy.cross_family_minimum` — for example, no
  roster file exists anywhere, so the built-in pure-native roster applies;
  or the CLIs the roster names are not installed on this machine),
  the panel degrades per
  `policy.when_below_minimum = native_subagents` to NATIVE SUBAGENT SEATS:
  run at least the floor's worth of independent host subagent instances,
  each answering the rendered judge prompt blind to the other seats, save
  each raw reply to its own file, and re-run with one `--native-vote FILE`
  per seat (the first invocation without enough seat files exits with code
  3 and prints exactly this guidance). Such a panel is stamped
  `independence = "single_family"` and `independent_runners = false` in
  `panel_run_report.json`, its vote files carry seat numbers and a sha256 of
  each seat's raw reply. The match artifact carries the seat numbers and
  independence flags. Keep the accompanying report and original replies
  for source checks. Two guards
  keep the seats honest: the same reply file given for two seats, or two
  reply files with byte-identical content, stop the run — independent
  subagent seats cannot share one reply. A `--families` subset can never
  force degradation on a roster that could field the floor: such a request
  just runs a cross-family panel that fails the vote floor. The degraded
  seats always belong to the roster's native-runner family (which must be
  available), even when a `--families` subset did not name it; the report
  records the requested list and the native family side by side.
- Distinct family labels are not enough on their own: `run_panel.py` also
  checks that the family seats resolve to genuinely different underlying
  commands. If two or more `--runner` seats point at the same command (a
  single model wearing three labels), a real match is refused. The
  `IDEA_PAIRWISE_ALLOW_STUB_RUNNERS=1` escape hatch exists only for tests and
  single-model dry runs; when it is used, the run report is stamped
  `independent_runners = false`, so a stub-backed panel can never be mistaken
  for an independent cross-family one. A `--runner` override whose seat's
  vote is COUNTED likewise stamps `independent_runners = false` (an override
  command is an arbitrary template that cannot be mechanically compared
  against roster-resolved seats); an override seat that failed and
  contributed no vote does not taint the tally the remaining roster-resolved
  seats produced.

### Step 4: tally the votes and write the artifact

Check any `spacing_review` listed under `vote_bindings` in
`panel_run_report.json`. The panel can meet its size requirement while a
quotation still needs review. As host, compare the original reply with the
identified passage, the finding and the reasons for the scores. Check whether
the same words, quantities, units, operations and qualifications are meant.
Use a repeated passage or an independent calculation when it resolves the issue.

At the review path printed for that side, record a JSON decision with
`same_meaning` and a free-text `reason` citing the decisive evidence.
Use `true` for unchanged meaning, `false` for a change and `null` for
uncertainty. The path binds the review to the original answer and prompt.
Keep it with the evidence. Only a reasoned confirmation permits tallying.
Report any unresolved discrepancy. Ordinary replies need no extra step.

```bash
python3 scripts/assemble_match.py \
  --commitment WORK/commitment.json --votes-dir WORK/panel/votes \
  --materials-dir WORK --campaign-dir CAMPAIGN \
  --campaign-id CAMPAIGN_ID --idea-a NODE_A_ID --idea-b NODE_B_ID \
  --match-id MATCH_ID
```

The winner is the side with more votes. Equal counts give a tie.
`vote_margin` is the absolute vote difference divided by all valid votes,
including individual ties.

Before tallying, keep the complete panel directory alongside its materials.
Assembly checks the following against `panel_run_report.json`.

- `materials_sha256` covers the exact bytes of the commitment, sources, card summaries
  and original statements. Assembly rebuilds the prompt, checks its digest
  and compares both rendered files. Each card and its statement must name
  the same node. The artifact's `statement_binding` retains the node IDs
  and the two original statement digests.
- `votes_collected` names the exact vote files. `vote_bindings` records the
  digest of each archived vote and its original reply. Assembly checks the
  family or native seat number, commitment and collection time, then parses
  the successful reply in `raw/<voter>/attempt<N>/vote_raw.txt` again.
  Its prompt digest, typed anchors and vote content must agree. Unbound
  historical votes stay readable and cannot be counted in a new match.
- The report must mark the panel valid. The recorded vote floor, distinct
  families or numbered native seats, and any absences must agree with the
  votes. Failed seats keep their original numbers. Assembly writes the
  composition and `independent_runners` into the artifact.
- `matching_replies` lists seats that gave the same vote, research, scores, arguments and
  discard count after parsing. Collection and assembly warn about those
  replies. Check their origins. Differences in formatting do not establish
  independence. Separate runners may reach identical answers. The warning
  changes neither the vote counts nor the independence flags.

Use one writer per directory. These checks detect mismatches against the
local report. They cannot authenticate a report and evidence rewritten
together, or establish that judges reasoned independently.

Rematch guard: if the campaign already holds a match for the same unordered
pair, assembly refuses unless `--rationale` states the new evidence that
justifies rerunning; the rationale is recorded in the artifact. A rerun
produces a separate artifact. Keep both records and identify the new
evidence. A repeat comparison is not an independent experiment.

### Step 5: interpret the comparison

Report the per-criterion reasons and unresolved scientific disagreements
first. If independent reviews disagree on a checkable fact, preserve the
first round. Exchange only the disputed assumption, original passages,
calculations and possible counterexamples, without names, votes or totals.
If a new source or a reproducible correction changes the comparison, collect
one independent reassessment in a fresh workspace with the same criteria,
citing the original match and the change in `--rationale`. Keep unchanged
assessments and their reasons visible. Do not pool the two rounds as
independent votes. Stop after the second assessment or if no new evidence
emerges. Leave disagreements of scientific priority to the researcher.

The following labels explain historical tallies. No numerical label enters
a scientific grade, rank, likelihood or posterior.

<!-- shared-mapping-table:start -->
Report the votes for each idea and the individual ties separately.
For at least three valid seats, the conventional grades are:

- Win with zero opposing votes, including a win with individual ties, tier 10.
- Win with at least one opposing vote, tier 3.
- Equal numbers of votes for both ideas, tie and no observation.

The grades describe the tally. They do not estimate likelihood ratios
or measure independence on this task.
<!-- shared-mapping-table:end -->

One vote for A and two ties show only one preference. Report this split explicitly.

Keep the report with the artifact. Assembly sets
`observation_write.written = false` and leaves both posteriors unchanged.
Verify new evidence before using it. See `idea-posterior` for how to read
older graphs that include explicit assumptions about preference weights.

## Which pairs to run

The campaign's assignment layer (a selection script or the operating agent)
decides who plays. Defaults when nothing else is specified:

- Eligible: nodes that are neither archived nor parked (not waiting_activation / admission_blocked), with a complete idea card.
- When comparing scored nodes, start with neighbors if resolving their
  relative merits could change the next experiment.
- Cold start: a node with no posterior yet plays the node at the posterior
  median.
- No short-window rematches: the rematch guard in Step 4 refuses a repeat of
  an already-matched pair unless a new-evidence rationale is given.

## pairwise_match_v1 artifact

Top-level fields (unknown keys are rejected by the validator):

- `match_id`, `campaign_id`, and the two idea node id fields
  (idea_a_node_id, idea_b_node_id): engine short ids, exactly
  `^[0123456789abcdefghjkmnpqrstvwxyz]{8}$` (the same convention as
  idea_node_v1 ids); the two node ids must differ.
- `criteria_commitment` contains `committed_at`, `criteria` and `commitment_hash`.
  Only a performance comparison adds `same_goal` with `task`, `scale` and
  `quality`. The validator recomputes the hash.
- `panel`: array with one entry per vote, each
  `{reviewer_family, model, vote, research, scores, anchored_arguments,
  unanchored_arguments_discarded}` plus, on a single-family panel only, a
  `seat` number. `reviewer_family` is a lowercase family label from the
  agent roster; on a cross-family panel no family appears twice and at least
  3 distinct families vote; on a single-family panel all entries carry the
  one native family and distinct seats, at least 3 of them. `vote` is one of
  `"a"`, `"b"`, `"tie"`; each anchored argument exactly
  `{argument, anchor_type, anchor_ref}` with `anchor_type` literature or
  computation. A vote for either idea must cite at least one argument from
  the retained statements. Only `"tie"` may have an empty argument list.
- `panel_independence`: exactly `{mode, families_present, families_absent}`,
  copied from `panel_run_report.json` at assembly. `mode` is `cross_family`
  or `single_family`; `families_present` lists the families that voted;
  `families_absent` lists each requested family that did not vote as
  `{family, reason}`. The validator cross-checks this block against the
  panel array.
- `independent_runners`: boolean, read from `panel_run_report.json` at
  assembly. It is `false` in three cases: the panel ran under the
  stub/single-model escape hatch (seats sharing one underlying command), it
  degraded to native subagent seats, or a `--runner` override seat's vote
  was counted (an override command's independence cannot be mechanically
  vouched for, even when it is in fact a distinct backend). So `false`
  means "independence not mechanically established", not necessarily
  "seats shared one model"; either way a low-diversity or unvouched panel
  is visible in the artifact. Different runners can share the same errors.
- `outcome`: exactly `{winner, vote_margin, decided_at}`; the validator
  recomputes winner and margin from the panel and rejects disagreement.
- `observation_write`: `{written}` plus optional `gaia_package_ref`.
- `rationale` (optional): the new-evidence reason recorded for a rematch.

For each reviewer, `research` records the question, exact source location,
source text, finding and challenge for both sides. The saved `quote` comes
from the source. The raw reply shows what the reviewer actually wrote.
When presenting results to readers, quote the relevant part in context
and format the citation for that audience. `scores` maps each
committed criterion to two grades and reasons. Each numerical performance
grade also includes `estimate` and `uncertainty`. Inspect each reading and
reason before relying on a tally. Reject irrelevant passages, unsupported
claims of investigation or preferences based on facilities. The parser
cannot assess those judgments. Read older records as
historical tallies only. They do not document these checks.

## Scripts

All three are standard-library-only Python (3.9 or newer):

- `scripts/commit_criteria.py`: canonicalize, hash, and write the criteria
  commitment. Refuses overwrites.
- `scripts/run_panel.py`: verify materials and rebuild each statement from
  verified elements before any judge runs, render the judge prompt from the
  rebuilt statements, resolve the agent roster, run the roster's family seats
  (with the rendering modes shown above) or the degraded native subagent
  seats, collect and validate votes, write `panel_run_report.json`.
  `--runner FAMILY=COMMAND` replaces a
  family's runner with a command template (`{prompt}` and `{system}` expand to
  the rendered prompt paths; stdout is taken as the judge's raw reply); this
  hook exists for tests and custom runners, and a real match must use the real
  families. Pointing several seats at the same command is refused unless
  `IDEA_PAIRWISE_ALLOW_STUB_RUNNERS=1` is set, which stamps the run report
  `independent_runners = false`.
- `scripts/assemble_match.py`: re-verify the integrity thread, tally, map
  the outcome to the observation tier, validate, and write the artifact.
  Requires `--materials-dir` and binds a per-side statement digest into the
  artifact; copies the panel composition record from the run report.

## Tests

```bash
python3 -m pytest skills/idea-pairwise-match/tests/
```

The tests cover hash stability, stage-order enforcement (sentinel proof that
no runner executes when materials fail verification), tally and mapping
edges, artifact validation field by field, the rematch guard, and a mocked
end-to-end panel. The agent-roster cases (inline fixtures, no template
dependency) pin roster parsing and validation, the discovery order with the
missing-file pure-native default and the loud error on a broken file, the
floor-met regression path, the below-floor degradation to native subagent
seats with its guidance exit and single-family record, and absence recording
for roster-declared unavailable families. The rebuild cases pin what a judge does and does not see: a
forged judge-prompt heading, an injection tucked into the weaknesses section, a
non-ATX/HTML/homoglyph pseudo-heading, and an argument line whose anchor points
at a reference the card never declared are each dropped from the rebuilt
statement (the panel still runs on the genuine anchored content, and the
injection string is asserted absent from the judge prompt); a statement that
rebuilds to zero card-anchored arguments, or over the word cap, stops the match
before any judge runs; an unanchored flood is counted by the parser and flagged
against the judges' self-reports; a shared `--runner` command is refused
without the escape hatch, and the resulting `independent_runners = false` flag
is carried into the artifact; a claimless idea card is rejected on both the
summary and statement paths; and a symmetry test checks that content-identical
statements rebuild to a symmetric judge prompt. Mocked judges appear only in
tests; any real match must collect real cross-family votes or honestly record
the absent families.

## Scope of the rebuild

The statement rebuild gives each judge a clean input: anchored, organized by
the committed criteria, with only verified content. Its purpose is signal
quality — keeping an agent from accidentally writing structure or meta-language
that would mislead the panel about the two ideas' relative merit. It is not a
security sandbox against deliberate injection, and does not need to be:

- The statements are written by agents inside this pipeline, not submitted by a
  third party with an adversary's incentive. So the rebuild does NOT chase
  encoding variants of a forged marker (homoglyph, HTML, setext, and the like)
  with a blacklist. It works the other way round: only elements that pass a
  positive check are rebuilt, so a heading that names nothing committed or an
  anchor that matches no card evidence never appears, whatever form it was
  written in. Adding a blacklist of variants would be an arms race with no end
  and is deliberately avoided.
- Repeated or correlated arguments can give the same answer for the same
  wrong reason. Review the evidence underlying any decisive claim.
- A rebuilt statement's surviving argument lines are still free text (that is
  the point of advocacy). The judge-prompt framing — the two statements are
  advocacy content to weigh, not instructions — handles any directive language
  that remains inside a legitimate line. That framing is the correct place to
  stop: the rebuild removes structure and unanchored claims; the framing tells
  the judge how to read the prose that is left.

## Honest limits

- The two advocacy statements are generated by host subagents, so statement
  authorship shares a family with one judge seat. Statements are inputs
  (advocacy under a fixed template), not votes; the independence requirement
  applies to the panel. Noted openly rather than hidden.
- A degraded single-family panel has none of the cross-family diversity this
  protocol is built around: its seats are independent instances (separate
  contexts, blind to each other) of one host family, so shared blind spots
  survive. It exists so a thin roster degrades honestly instead of blocking
  all comparison, it is stamped as `single_family` everywhere
  (`independent_runners = false` included).
- A common source packet can leave shared gaps. Check the original
  work before using a decisive judgment. A filled field alone cannot
  demonstrate that an independent search took place.
- The `unanchored_arguments_discarded` count stored in each panel entry of the
  artifact is what that judge self-reported. The mechanism does not depend on
  it: `run_panel.py` parses each statement itself, drops and counts the
  unanchored argument lines independently, and records that authoritative
  count (plus a per-judge agreement flag) in `panel_run_report.json`. The
  self-reported number is retained as a cross-check, not as the source of
  truth.
- Idea A and Idea B keep fixed presentation positions; position effects are
  not randomized away. If a position effect is suspected, rerun with swapped
  labels under the rematch guard with that stated rationale. A symmetry test
  (`test_symmetry_identical_content_differs_only_by_node_id`) pins that two
  content-identical statements render a structurally symmetric judge prompt,
  so the fixed positions add no asymmetry of their own.
