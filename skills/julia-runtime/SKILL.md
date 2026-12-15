---
name: julia-runtime
description: Discover Julia capabilities, prepare isolated diagnostic tools and manage execution for parallel tasks, repeated edits, live Kaimon sessions and fresh checks. Use for missing tools, Revise, JuliaDaemon, dependency identity, cache isolation and replay.
---

# Julia Runtime

Choose the execution context before loading packages. Preserve the original
working directory, options, input history and exact invocation for a reproduction.
For failures use `julia-debug`, for package contracts `julia-package` and for
measurement `julia-perf`. Each skill shares the following rules.

## Discover capabilities when needed

Set `RT` to this skill's absolute `scripts/runtime.py` path. When the
environment is unfamiliar, changes, or a tool is missing, run once from
the intended working directory with the intended Julia executable.

```sh
python3 "$RT" doctor --project "$project"
```

Read the JSON project, manifest, unresolved direct dependencies, depots,
threads, tool sources and daemon environment. `located` means source discovery
only. Confirm the operation with a small control. Pass a verified `tools`
directory explicitly to `julia-debug` with `--tools`. Reuse results only while
the configuration stays the same. Skip discovery for a known native command.

If the tool is missing, prefer a native test or local call probe when it
answers the question. For selected tests, static analysis or interpreted
frames, [prepare isolated tools](references/sessions.md#prepare-diagnostic-tools)
when needed. Discovery never installs tools. Do not install MCP servers,
change global settings or add tools to the research package as a fallback.

## Choose a process

- **An existing result or paused task matters.** Discover Kaimon through the
  host's MCP tools. Without an accessible assigned session, preserve the job,
  inspect logs and use a separate reduced case if safe. Report unavailable
  live state. Do not repeat an in-flight calculation. If available, check `ping` and the full session key,
  PID, project and task owner. For a pause, use `debug_ctrl(session=key,
  action="status")` before any ordinary evaluation. For an idle session use
  `ex(ses=key, q=false, e="(getpid(), Base.active_project(), pwd(), VERSION)")`
  and check `pathof` for the target. Follow the live procedure in `julia-debug`
  for breakpoints. Never restart, stop or repurpose a borrowed session. If
  identity or completion is uncertain, inspect the original job before retrying.
- **Repeated edits and focused checks.** If JuliaDaemon is unprepared, use
  fresh processes. Otherwise give each concurrent task its own
  managed JuliaDaemon process. Use one owner label and one session directory
  per task. A warm result is exploratory. Do not share a default daemon or
  pass several agents a writable REPL.
- **One-off or independent check.** Use a new Julia process. Use the original
  native command for package acceptance, load and invalidation measurements,
  Revise internals, scheduler-sensitive behavior and scripts depending on
  `PROGRAM_FILE`, `ARGS` or process exit. For a controlled driver use `fresh` below.
  A new process can still use existing compilation caches and output files.

## Execute a controlled driver

Use trusted, noninteractive Julia files. The driver runs from the project
directory via `include`. Use explicit assertions and fixed inputs. Assign
`session` and `replay` different **new** directories outside the project.

```sh
python3 "$RT" start --project "$project" --session "$session" --owner "$task" --threads 1
python3 "$RT" run --session "$session" --owner "$task" --file "$driver"
python3 "$RT" status --session "$session" --owner "$task"
python3 "$RT" stop --session "$session" --owner "$task"
python3 "$RT" fresh --project "$project" --session "$replay" --owner "$task" --file "$driver" --threads 1
```

Check each exit before the next step. Always stop an owned daemon on task
completion, including after a failed request. For a reviewed, ordinary method
edit in `src` or `ext`, add `--revise` to the **first** subsequent `run`.
Other source changes, changes to dependencies or preferences, generated code,
type layouts, macros, outstanding tasks and uncertain state warrant a new session.
Use `--watch PATH` repeatedly on `start` or `fresh` for extra inputs, including
mutable data or generated source outside the package. Compare with a fresh
driver after edits. See [setup and execution limits](references/sessions.md).

Read the JSON status and the reported `out` directory. `driver.out` and
`driver.err` preserve output. `completed` means a fresh driver finished normally.
`exploratory` means a warm driver finished normally. Neither proves an assertion
ran. Exit 1 indicates a child failure, 2 a refusal or unavailable evidence,
124 a timeout and 130 an interruption. A module-source conflict detected
by the Julia driver raises an error (exit 1). Discard that observation. A `pending` session cannot run again.
Keep its logs, check `status`, stop it when idle and start a new session.
A request that timed out may have performed writes. Check those before retrying.
