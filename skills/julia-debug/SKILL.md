---
name: julia-debug
description: "Reproduce and diagnose Julia exceptions, missing methods, failing or missed tests, hangs, state-dependent and silent numerical errors. Use for debugging and regression isolation, including live Kaimon breakpoints, before accepting a fix."
---

# Julia Debug

Start with the failing public call, command or paused session. Identify the
specific assertion or discrepancy, expected behavior, inputs, execution history,
environment, thread settings and time budget. Keep project-specific cases and
tolerances in the target project. Use a short comparison that can rule out an
explanation before rerunning an expensive calculation.

## Choose the shortest useful observation

When tool availability is unknown, use [julia-runtime](../julia-runtime/SKILL.md)
`doctor`. Pass the returned `tools` path with `--tools` when available.
If optional diagnostics are unavailable, use the native test entry or
`probe` in call mode and state which checks remain unavailable.

- **Live state matters:** discover the host tools first. Prefer an existing,
  identified Kaimon session for breakpoint inspection. Without one, check
  existing logs and reproduce separately when safe. Never install a server
  to recover a running calculation. For repeated edits use
  [julia-runtime](../julia-runtime/SKILL.md) to own and check a warm process.
  Follow [live sessions](references/live.md)
  for routing, stale code, continuation and cleanup. Avoid restarting a paused
  calculation or repeating an in-flight request.
- **Failing test:** prefer the project's focused entry. For named testsets
  use TestRunner through `test` below. For `@testitem` use the project's item
  runner or JuliaMCP. Check the intended assertions actually ran.
- **Exception or dispatch:** inspect the original exception and nested tasks.
  Reduce to a call, then query the selected method, JET or JuliaInterpreter
  using [call probes](references/probes.md). For multi-file edits, an available
  `jetls check --progress=none --exit-severity=error src/Example.jl` can surface
  other affected callers. Inspect tool errors separately from findings.
- **Wrong answer or order dependence:** use [state and numerical comparisons](references/state.md)
  to freeze inputs, compare checkpoints, perturb history and test ownership.
- **Hang or intermittent failure:** capture last progress, task and worker
  state before terminating owned work. Preserve the original concurrency,
  backend and seed for reproduction. Compare single-threaded or interpreted
  runs only as controls. Report attempts and failures per condition.

## Bounded local execution

Set `DEBUG` to the absolute path of this skill's `scripts/run_debug.py`.
Use Python 3.11+ and trusted local code. Run from the original working directory.
Give each attempt a **new** output directory outside the fixture. Set the
deadline from the workload, allowing for first compilation.

```sh
python3 "$DEBUG" run --out "$evidence/original" --timeout 300 -- julia --project=. test/runtests.jl
python3 "$DEBUG" test --project . --file test/runtests.jl --name "selected tests" --out "$evidence/focus"
```

`run` executes the given argument vector without shell or source wrapping,
with closed stdin and file-backed logs. Use the original flags, package test
environment and arguments. The wrapper is for noninteractive commands. Logs and
arguments are local evidence, so keep sensitive values out of arguments. On
timeout it kills the spawned process group on POSIX, the direct child elsewhere.
Detached workers and remote jobs need their own supervision.

`test` accepts repeated literal `--name` arguments. An explicit `--tools DIR`
selects a Julia environment containing TestRunner or an unpacked JETLS
release's `vendor` package directory. It runs `julia -m TestRunner` with
a source check. Use `run` for an original `jetls test` command.
Check Julia and tool compatibility before selecting
the route. [Tool setup and limits](references/probes.md).

Read `report.json`, `stdout.log` and `stderr.log`. The tool also retains the
original `tests.json` or `probe.toml` when written. Exit 0 means the native
command exited successfully, named sets were observed, a call returned, or
analysis returned no reports. Exit 1 indicates failure, reports or a debugger
stop. Exit 2 indicates configuration, missing evidence, incomplete selection
or unavailable tooling. A failing test process takes precedence over an
incomplete selection. Inspect `selection.matches` for the full paths of
testsets matched by their final name. Timeout and interruption use 124 and 130. Read the
status and raw child exit separately. A zero exit alone never establishes
coverage, correctness or a repaired defect.

## Close the loop

Shrink inputs and necessary preceding calls while checking the **same**
failure predicate. Preserve the original and reduced examples. Change one
cause at a time. Require a regression failing on the defective behavior and
passing on the correction. Replay the full triggering history in a fresh Julia
process without debugger instrumentation, then rerun the original entry point
and affected tests. State what remains unverified if reproduction or coverage
is incomplete. Report the first supported divergence, cause, fix, commands and
remaining limits; keep long logs out of the answer.

Use `julia-package` for the public contract, caller coverage and durable
regression. Return performance questions to `julia-perf` with a verified
reference and reset policy. Scientific acceptance still requires the project's
independent checks and applicable `numerical-reliability-gate`.
