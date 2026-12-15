# Reproduce one call

First run the original command. For a second, instrumented run, put a minimal
driver in a disposable file. Define `debug_target()` returning a callable and
a tuple of actual arguments. Use a small function for keyword calls.

```julia
using LinearAlgebra
solve_once(matrix, rhs) = matrix \ rhs
debug_target() = (solve_once, ([1.0 0.0; 0.0 2.0], [1.0, 4.0]))
```

Run from the target project with `DEBUG` set as in the skill entry.

```sh
python3 "$DEBUG" probe --project . --file "$driver" --out "$evidence/call"
python3 "$DEBUG" probe --project . --file "$driver" --inspect jet --tools "$tools" --out "$evidence/jet"
python3 "$DEBUG" probe --project . --file "$driver" --inspect frame --tools "$tools" --out "$evidence/frame"
```

Each mode executes driver setup in a new process. Keep the selected project
active. The probe checks its path after setup, target construction and execution.
It cannot detect transient switches or every change to loaded code.
Load all project dependencies
there before inspecting. Preserve the original inputs and control side effects.
`call` records dispatch, return type or exception frames and nested task
failures, including composite branches. Check `exceptions_truncated` when
present. The probe retains at most 32 exceptions, 12 frames per exception
and eight levels of nested exceptions below the outermost one.
See `stderr.log` for the original error. `returned` alone says nothing
about the value. For manually instrumented catches inspect
`stacktrace(catch_backtrace())`, `current_exceptions()` or
`current_exceptions(task)` before rethrowing. [Julia stack traces](https://docs.julialang.org/en/v1/manual/stacktraces/).

`jet` analyzes the concrete signature without running the target normally.
Read `stdout.log` for reported calls. Compare to a known valid call and
check dynamic dispatch boundaries. Intentional exceptions may be reported.
`frame` interprets the reduced call, stops on an uncaught exception and
returns locations, local names and types. Use [Kaimon](live.md) for live
values. Interpret in one task only. A missing stop is inconclusive; debugger
state can change task scheduling and code execution. [JET](https://aviatesk.github.io/JET.jl/stable/)
and [JuliaInterpreter](https://juliadebug.github.io/JuliaInterpreter.jl/stable/).

## Tools and selected tests

The basic driver uses Julia standard libraries. Prefer an isolated tools
environment with versions compatible with the target Julia. `--tools` refers
to the directory of that environment or a Julia package directory. With no
override the probes resolve tools from the caller's load path. A preloaded
tool that differs from the explicit source makes the probe unavailable.
Use [runtime discovery and setup](../../julia-runtime/references/sessions.md#prepare-diagnostic-tools)
when the environment is unknown or tools are missing. Avoid adding
debugging packages to the application. Check actual loaded paths, versions
and a known failure before relying on any optional diagnostic. If the host
has a preconfigured installation, reuse it. Respect the project's Julia floor.

Julia can reuse an imported module with the same UUID even when the active
project resolves it to another location. For `test` and every `probe` mode, inspect
`modules.toml`. At exit the helper compares loaded source files to resolvable
package paths in the project and standard library. A mismatch or missing
report makes the observation unavailable. Return to the native command.
This check does not detect edits in place, all missing dependencies or
transient environment changes. TestRunner can also expose the user's default
Julia environment. Verify project isolation separately when it matters.

The [JETLS 2026-12-12 release](https://github.com/aviatesk/JETLS.jl/releases/tag/2026-12-12)
supports Julia 1.12.2 through 1.13.x; its unpacked `vendor` directory contains
TestRunner, JET and JuliaInterpreter. For a local copy, check
`${XDG_DATA_HOME:-$HOME/.local/share}/nullius/julia-debug/jetls-2026-12-12/vendor`
and pass the existing directory explicitly with `--tools`.
Standalone TestRunner needs Julia 1.12+.
On an older runtime use the package's native test entry and compatible tools.
For an existing tools directory:

```sh
python3 "$DEBUG" test --project . --tools "$tools" --file test/runtests.jl \
  --name "first set" --name "second set" --out "$evidence/selection"
```

Choose the environment with the actual test dependencies. [TestRunner](https://github.com/aviatesk/JETLS.jl/blob/2026-12-12/TestRunner/README.md)
can execute setup outside the selection, miss a set inside a function,
or run entire included files. Exact names are checked against the observed
tree, with skipped/broken, empty, missing and repeated matches inconclusive.
The reported line can be heuristic. Names are not unique identifiers for
parameterized cases or included files. Inspect the hierarchy and the failing
assertion itself. Expand to the enclosing test or original entry for ambiguity.
Confirm the same target failed before the fix. `Pkg.test()` may use different
test-only dependencies from a direct script; preserve its resolution and
arguments when it was the original entry. [Pkg testing](https://pkgdocs.julialang.org/v1/api/).
