# Inspect live Julia state

## Kaimon breakpoints

Prefer this route for a long calculation with useful intermediate state or
an existing pause. Discover tools in the current host. Match the server and
argument schema, including any host prefix. The flow below uses [Kaimon
v2.20.0](https://github.com/kahliburke/Kaimon.jl/blob/v2.20.0/src/tool_definitions_navdebug.jl).
If no suitable session is available, use the [local call probe](probes.md)
on a reduced case. No server installation or global configuration is required.

1. Use `ping`. Identify exactly one session owned by this task or explicitly
   assigned by the user. Use the full displayed key, never an abbreviation.
   Require a unique key and the expected project,
   working tree and PID. Always pass the key. For a running or paused call,
   check status first and use the recorded identity, never queue a second
   ordinary evaluation behind a pause. For an idle session verify with
   `ex(ses=key, q=false, e="(getpid(), Base.active_project(), pwd(), VERSION)")`
   and `pathof` for the loaded package. Recheck on disconnect or replacement.
2. For a new stop use a disposable driver on a dedicated session with
   Infiltrator available. Evaluate `using Infiltrator` separately before
   including code with `@infiltrate`. Prefer a conditional breakpoint at the
   earliest suspect step. Keep instrumentation out of production dependencies.
   Use a **new** result binding for each attempt to detect stale returns.
3. Evaluate with `ex(ses=key, q=false, e=...)`. A pause is an intermediate
   reply. If given a background job ID, poll `check_eval` with that full ID.
   Inspect `debug_ctrl(session=key, action="status")` and confirm location
   and locals. Query only needed observations, e.g.
   `debug_eval(session=key, expression="(typeof(x), size(x))")` for an array.
   Local names are rebound in an evaluation module but mutable values can
   alias the running program. Avoid mutation and expensive printing.
4. When authorized to resume, issue `debug_ctrl(session=key, action="continue")`
   once. The [terminal interface](https://github.com/kahliburke/Kaimon.jl/blob/v2.20.0/src/tui/debug.jl)
   handles consent, which may be automatic or require user input. Serialize
   continuation requests across the server. Respect denial. After timeout or
   uncertain transport, inspect the same session and job before acting again.
5. Verify the final value or exception and completion of the original job.
   A "not paused" message alone cannot establish completion. For an
   unattended snapshot use `debug_exfiltrate` with `@exfiltrate` and inspect
   `debug_safehouse` on a dedicated session. Freeze mutable values at capture,
   e.g. `@exfiltrate snapshot=copy(x)` for a plain numeric vector. Avoid
   clearing another caller's store.

### Verify the live route before a long run

In a disposable session after loading Infiltrator, define this function
with `ex`. Send the control and the triggering call as separate requests.

```julia
function inspect_step(x)
    y = x * x
    @infiltrate x < 0
    return y + 1
end
```

The control `inspect_step(2)` should finish with 5. Request
`observed_once = inspect_step(-2)`. Confirm the pause in this function,
then use `debug_eval` with `expression="x + y"` and check for 2. Resume
as above and read `observed_once` with `ex` to confirm 5. An immediate
return with no pause means this session hasn't demonstrated breakpoint support.

## Repeated edits and testing

Use [julia-runtime](../../julia-runtime/SKILL.md) for an owned, isolated
JuliaDaemon session. Preserve the effect of earlier calls in a replay
driver. Capture the exception before starting a fresh verification.
See [Revise limits](https://timholy.github.io/Revise.jl/stable/limitations/).

For projects using `@testitem` and [JuliaMCP](https://github.com/julia-vscode/JuliaMCP.jl),
use `julia_list_testitems`, select exact IDs with `julia_run_testitems` and
read the per-item results. Poll `julia_get_testrun_results` for `running`.
An evaluation can report `status="error"` inside a successful transport reply.
Re-run the intended targets after a change, including controls omitted by
`julia_rerun_failed`. Always return to the original native invocation for verification.
