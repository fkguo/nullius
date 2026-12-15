module RuntimeObservation

using SHA, TOML

function identity()
    env = sort!(collect(ENV); by=first)
    context = (getpid(), VERSION, Sys.BINDIR, Base.active_project(), pwd(),
               Threads.nthreads(), LOAD_PATH, DEPOT_PATH, env)
    bytes2hex(sha256(repr(context)))
end

include("module_sources.jl")

function check_paths()
    count, conflicts = module_sources()
    count > 0 || error("no module paths verified")
    isempty(conflicts) || error("module source mismatch: $conflicts")
end

function run_driver(scope, project, driver, output, pid, threads, expected)
    pid == "0" || string(getpid()) == pid || error("process replaced")
    samefile(pwd(), project) || error("unexpected working directory")
    samefile(dirname(Base.active_project()), project) || error("unexpected project")
    Threads.nthreads() == parse(Int, threads) || error("unexpected thread count")
    original = copy(LOAD_PATH)
    before = identity()
    isempty(expected) || expected == before || error("runtime state changed between requests")
    try
        append!(empty!(LOAD_PATH), ["@", "@stdlib"])
        active = identity()
        check_paths()
        isempty(driver) || Base.include(scope, driver)
        active == identity() || error("driver changed environment, working directory or load path")
        check_paths()
    finally
        append!(empty!(LOAD_PATH), original)
    end
    open(output, "w") do io
        TOML.print(io, Dict("complete"=>true, "identity"=>before, "pid"=>getpid(),
                            "project"=>Base.active_project(), "version"=>string(VERSION),
                            "threads"=>Threads.nthreads(), "bindir"=>Sys.BINDIR))
    end
    nothing
end

end
