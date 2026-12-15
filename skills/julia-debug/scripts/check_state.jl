"""Diagnostic helpers. Supply project-specific inputs, snapshots and acceptance predicates."""
module DebugState

export check_reuse, first_difference

"""Compare ordered, frozen checkpoints. The first discrepancy is an observation, not a cause."""
function first_difference(expected::NamedTuple, actual::NamedTuple; same=(name, x, y) -> isequal(x, y))
    keys(expected) == keys(actual) || throw(ArgumentError("checkpoint names or order differ"))
    isempty(expected) && throw(ArgumentError("no checkpoints"))
    for name in keys(expected)
        x, y = expected[name], actual[name]
        if !same(name, x, y)
            return (; name, expected=x, actual=y)
        end
    end
    return nothing
end

"""
    check_reuse(make_workspace, run!, reference, a, b; same, snapshot, owned)

Compare each step with a fresh workspace and a caller-supplied oracle. Each
sequence owns its workspace. Put mutable inputs inside it to exercise in-place
updates. For a borrowed result, pass owned=false. The comparator gets
(expected, actual); snapshots must be independent values of comparable shape.
"""
function check_reuse(make_workspace, run!, reference, a, b;
                     same=isequal, snapshot=deepcopy, owned=true)
    cases = (a, b)
    expected = map(x -> snapshot(reference(deepcopy(x))), cases)
    findings = NamedTuple[]
    for order in ((1, 1), (2, 2), (1, 2, 1), (2, 1, 2))
        workspace = make_workspace()
        saved = Tuple[]
        for (step, index) in enumerate(order)
            fresh = snapshot(run!(make_workspace(), deepcopy(cases[index])))
            result = run!(workspace, deepcopy(cases[index]))
            current = snapshot(result)
            target = expected[index]
            for (kind, value) in ((:fresh, fresh), (:reused, current))
                if !same(target, value)
                    push!(findings, (; kind, order, step, expected=target, actual=value))
                end
            end
            if owned
                for (prior_step, (prior, frozen)) in enumerate(saved)
                    observed = snapshot(prior)
                    if !same(frozen, observed)
                        push!(findings, (; kind=:overwritten, order, step, prior_step,
                                         expected=frozen, actual=observed))
                    end
                end
                push!(saved, (result, current))
            end
        end
    end
    return findings
end

end
