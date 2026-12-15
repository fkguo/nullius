# Loaded with -L before the diagnostic tool imports any dependencies.
module DebugModuleCheck
using TOML
include(joinpath(@__DIR__, "..", "..", "julia-runtime", "scripts", "module_sources.jl"))

const output = pop!(ENV, "NULLIUS_DEBUG_MODULE_REPORT")
const project = Base.active_project()

function record_modules()
    observed = Base.active_project()
    inspected, conflicts = module_sources()
    open(output, "w") do io
        TOML.print(io, Dict("project" => string(project), "observed_project" => string(observed),
                            "checked" => inspected, "conflicts" => conflicts))
    end
end

atexit(record_modules)
end
