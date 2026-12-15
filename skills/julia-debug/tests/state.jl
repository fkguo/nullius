using Test
include(joinpath(@__DIR__, "..", "scripts", "check_state.jl"))
using .DebugState

@testset "observation order" begin
    a = (input=1, value=2, output=3)
    @test isnothing(first_difference(a, a))
    @test first_difference(a, (input=1, value=3, output=4)).name == :value
    @test_throws ArgumentError first_difference(a, (input=1, output=3, value=2))
    @test_throws ArgumentError first_difference((;), (;))
end

@testset "compare the same projection at every step" begin
    workspace() = zeros(Int, 1)
    oracle(x) = (value=x, label=:reference)
    independent!(w, x) = (value=copy(x), label=:current)
    alias!(w, x) = (value=copyto!(w, x), label=:current)
    project(r) = copy(r.value)
    check(f) = check_reuse(workspace, f, oracle, [1], [2]; snapshot=project)
    @test isempty(check(independent!))
    findings = check(alias!)
    @test !isempty(findings)
    @test all(i -> i.kind == :overwritten && i.expected != i.actual, findings)
end

@testset "workspace histories and ownership" begin
    stale!(w, x) = copy(isempty(w) ? append!(w, x) : w)
    borrowed!(w, x) = append!(empty!(w), x)
    proper!(w, x) = copy(borrowed!(w, x))
    run(f; kw...) = check_reuse(() -> Int[], f, identity, [1], [2]; kw...)
    @test isempty(run(proper!))
    stale = run(stale!)
    @test [(i.kind, i.order, i.step) for i in stale] ==
        [(:reused, (1, 2, 1), 2), (:reused, (2, 1, 2), 2)]
    changed = run(borrowed!)
    @test !isempty(changed) && all(i -> i.kind == :overwritten, changed)
    @test isempty(run(borrowed!; owned=false))
    @test any(i -> i.kind == :fresh, run((w, x) -> -x))
end
