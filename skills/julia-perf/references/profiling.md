# Headless CPU and allocation profiles

Choose a representative completed workload and validate its output first.
Define `work()` to repeat a bounded batch with the intended reset policy.
Include synchronization for asynchronous work. Choose the allocation sampling
rate for that batch. Run in a dedicated process because clearing a profile
discards prior samples. Profile warm execution separately from compilation.

```julia
using Profile
function sample_work(work, rate)
    work()
    Profile.clear()
    Profile.@profile work()
    isempty(Profile.fetch()) && error("no CPU samples, increase the batch")
    Profile.print(format=:flat, sortedby=:overhead)
    Profile.Allocs.clear()
    Profile.Allocs.@profile sample_rate=rate work()
    samples = Profile.Allocs.fetch().allocs
    println("sampled events = ", length(samples))
    for a in first(sort(samples, by=x -> x.size, rev=true), 5)
        println(a.size, " bytes ", a.type)
        for frame in Iterators.take((f for f in a.stacktrace if !f.from_c), 8)
            println("  ", frame)
        end
    end
    nothing
end
```

Keep the raw profile in the driver log. Inspect self cost first, then
inclusive caller paths and dispatch. The largest sampled events can miss
frequent small allocations. Aggregate counts and bytes per relevant caller
before choosing a fix. Empty allocation samples do not establish zero
allocations. For a costly dynamic call inspect the concrete signature with
`@code_warntype`, then follow the unstable callee. A concrete return type
alone can hide dynamic intermediate operations. Recheck the same workload
after the edit, then use the [benchmark protocol](benchmark-protocol.md)
without profiling. Compare trials under matched settings and report GC,
memory and variability separately from elapsed time.
