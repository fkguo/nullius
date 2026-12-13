# Retired research-quality proof and current development tests

The last revision containing the [two-case proof](https://github.com/fkguo/nullius/blob/3d0aec071a8daf1a5aa2ef30aeacfd119623d04e/packages/hep-mcp/tests/eval/evalResearchQualityProofHarness.test.ts)
was `3d0aec07` (`@nullius/hep-mcp` 0.6.1).
[Commit 810d5fb6](https://github.com/fkguo/nullius/commit/810d5fb683b7e7932135f7d409d1ed5a32462229)
retired the test, schema, fixtures, baseline and trace snapshot. The package version alone
does not distinguish these revisions. The [historical rubric and limits](https://github.com/fkguo/nullius/blob/3d0aec071a8daf1a5aa2ef30aeacfd119623d04e/packages/hep-mcp/tests/eval/RESEARCH_QUALITY_PROOF.md)
concerned abstention under weak evidence and missing semantic authority on fixed examples.

## Current offline checks

From the repository root, run

```sh
pnpm --filter @nullius/hep-mcp exec vitest run --maxWorkers=1 --no-file-parallelism \
  tests/eval/evalFramework.test.ts tests/eval/evalDataset.test.ts \
  tests/eval/evalSem11KeyEquationImportance.test.ts
```

- [Evaluation framework](evalFramework.test.ts) checks input selection, task counts, metrics and baseline compatibility.
- [Dataset export](evalDataset.test.ts) checks a mocked response against a reviewed snapshot.
- [Equation selection](evalSem11KeyEquationImportance.test.ts) checks fixed parsing and selection examples with simulated responses.

These checks run inside the test process. The package exposes no evaluation tool through MCP.
Public fixtures, including files named `holdout`, are development examples. In-process
callbacks share filesystem access and may capture external state. Use only trusted callbacks
and public fixtures. The runner accepts only `scope: 'development'` and provides no blind evaluation.

## Interpreting a report

Declare candidate input fields with a stripping or strict schema, and register the protocol
before the first call. Each candidate receives a copy of only its projected input.
Reports keep the source value in `sourceInput` and the delivered value in `input`. The
fingerprint preserves key order and signed zero in both the fixture and the projected input.

The judge supplies the binary correctness decision. If task success uses a distinct
criterion, specify it in `judgeRevision` and return a boolean `outcome.task_success`.
A judge error or invalid judgment stops scoring and retains the candidate output and
completed cases in `EvalJudgeError`. A candidate exception, timeout, refusal or absent
answer earns no credit. Shared memory outputs are rejected because their contents
can change after scoring. Accuracy and event rates use all registered tasks.
The conditional accuracy uses only judged answers and reports its own count. Additional metrics specify a direction,
unit and any applicable task IDs in advance. Missing measurements yield an unavailable
aggregate, with observed counts and conditional means reported separately.

Only the candidate implementation and display name may vary for a comparison.
Keep the module, task version, ordered cases, projected inputs, judge, scoring rules,
budget and environment fixed. Include captured rubric values and helper revisions in
`judgeRevision`, and record external dependencies in `environment`. The runner also
fingerprints the judge source and records the Node runtime. It cannot discover closure
contents or enforce a declared external budget. Duration includes input and output copying
and excludes the judge. Token counts must be nonnegative safe integers. Cost must be
nonnegative. Invalid counts and negative costs are unavailable for comparison.

A timeout cannot terminate an in-process callback. The runner stops dispatching and
marks the remaining tasks `not_run`. A report with unstarted tasks is incomplete and
cannot serve as a baseline or comparison. Discard the affected process before resuming.
A delta describes the aggregate only. Equal means can conceal different per-task outcomes.

Select the reference explicitly when renaming a set. Save new references in an unused
location after review. Existing baselines and snapshots are never refreshed by the tests.
Older baselines without a matching protocol remain readable for historical reference.
