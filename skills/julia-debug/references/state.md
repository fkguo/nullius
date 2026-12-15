# Wrong answers and shared state

Use a public result, a project-supplied reference and a criterion fixed
before inspecting differences. Include exceptional cases and a normal
control. Save the smallest input and preceding operations that preserve the
same discrepancy. Keep the original demonstration too. For generated cases,
[Supposition](https://seelengrab.github.io/Supposition.jl/stable/) can
shrink failure inputs. Replay the actual counterexample deterministically.

Set `JULIA_DEBUG_SCRIPTS` to this skill's scripts directory. A driver can
import just the standard Julia helpers and run with the original project.

```julia
using Test
include(joinpath(ENV["JULIA_DEBUG_SCRIPTS"], "check_state.jl"))
using .DebugState
function calculate!(work, x)
    work .= 2 .* x
    copy(work)
end
issues = check_reuse(() -> zeros(2), calculate!, x -> x + x, [1, 2], [3, 4])
@test isempty(issues)
expected = (input=[1, 2], output=[2, 4])
actual = (input=[1, 2], output=[2, 5])
@test first_difference(expected, actual).name == :output
```

- `check_reuse` checks both repeat orders and both alternating three-call
  histories against the oracle at each step. For a caller-owned result it
  rechecks earlier values after later calls. Use `owned=false` only for
  documented borrowed results. Inputs are copied per call. To test mutation
  at fixed object identity, make the input buffer part of the workspace
  and overwrite it inside `calculate!`. Supply `snapshot` to freeze relevant
  fields of complex results and `same=(expected, actual) -> ...` for justified
  numeric tolerances. For process-wide state replay each history separately
  in new processes; even the fresh-workspace calls touch global state.
- For checkpoints, freeze values as they are produced. Compare matching
  ordered names using `first_difference` with `same=(name, expected, actual) -> ...`.
  Inspect the earliest observed deviation, refine around it and check whether
  it propagates to the final quantity. Preserve meaningful status, finiteness,
  residuals and conditioning. Equal NaNs under `isequal` require a separate
  validity check when nonfinite results are forbidden.
- Vary one input per trial. Distinguish a stale cached value, incomplete
  scratch reset, overwritten result and legal warm start. Recompute residuals
  from an independent copy of the current inputs. Check both object reuse
  and changed contents at fixed shape. Verify invalidation on every mutation
  route. A correct uncached run alone cannot establish the cause.
- Compare process-local state, persistent output files and compilation
  separately. Use a clean output directory and an isolated depot when relevant.
  Keep original files. Only investigate precompilation flags for suspected
  loading problems. Reproduce races with the original scheduling and use
  thread-count changes as diagnostics.
