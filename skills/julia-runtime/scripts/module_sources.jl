"""Compare loaded modules against the target project and stdlib by UUID and file."""
function module_sources()
    previous = copy(LOAD_PATH)
    conflicts = Dict{String,String}[]
    inspected = 0
    try
        # A tool can have imported a different checkout of the same UUID
        # before the active project takes precedence.
        append!(empty!(LOAD_PATH), ["@", "@stdlib"])
        for (id, mod) in copy(Base.loaded_modules)
            isnothing(id.uuid) && continue
            actual = pathof(mod)
            isnothing(actual) && continue
            expected = Base.locate_package(id)
            isnothing(expected) && continue
            inspected += 1
            if !samefile(actual, expected)
                push!(conflicts, Dict("name" => id.name, "uuid" => string(id.uuid),
                                     "expected" => expected, "loaded" => actual))
            end
        end
    finally
        append!(empty!(LOAD_PATH), previous)
    end
    return inspected, conflicts
end
