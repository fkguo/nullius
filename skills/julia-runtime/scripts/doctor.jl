# Preserve the caller's search order, but load TOML only from the standard library.
const caller_paths = copy(LOAD_PATH)
push!(empty!(LOAD_PATH), "@stdlib")
using TOML

function candidate(name, paths)
    original = copy(LOAD_PATH)
    try
        append!(empty!(LOAD_PATH), paths)
        source = Base.find_package(name)
        isnothing(source) && return Dict("status" => "missing")
        isfile(source) || return Dict("status" => "missing", "source" => source)
        info = Dict("status" => "located", "source" => realpath(source))
        for file in Base.project_names
            path = joinpath(dirname(dirname(source)), file)
            isfile(path) || continue
            doc = TOML.parsefile(path)
            for key in ("version", "uuid")
                haskey(doc, key) && (info[key] = string(doc[key]))
            end
            break
        end
        return info
    catch err
        return Dict("status" => "unavailable", "reason" => first(sprint(showerror, err), 300))
    finally
        append!(empty!(LOAD_PATH), original)
    end
end

function inspect_project(tools, depot, origin)
    project = Base.active_project()
    doc = TOML.parsefile(project)
    manifest = Base.project_file_manifest_path(project)
    isnothing(manifest) || TOML.parsefile(manifest)
    deps = get(doc, "deps", Dict())
    unresolved = sort!([name for name in keys(deps)
                        if candidate(name, ["@", "@stdlib"])["status"] != "located"])
    supported = v"1.12.2" <= VERSION < v"1.14.0-DEV"
    paths = isempty(tools) || (origin == "pinned" && !supported) ? caller_paths : [tools, "@stdlib"]
    packages = Dict(name => candidate(name, paths)
                    for name in ("JET", "JuliaInterpreter", "TestRunner", "Revise"))
    warm = joinpath(depot, "environments", "jld-v$(VERSION.major).$(VERSION.minor)")
    prepared = all(file -> isfile(joinpath(warm, file)), ("Project.toml", "Manifest.toml"))
    depots = copy(DEPOT_PATH)
    pushfirst!(DEPOT_PATH, depot)
    revise = candidate("Revise", [warm, "@stdlib"])
    TOML.print(Dict("version" => string(VERSION), "project_file" => project,
                    "manifest" => something(manifest, ""), "depots" => depots, "tool_load_path" => paths,
                    "threads" => Threads.nthreads(), "interactive_threads" => Threads.nthreads(:interactive),
                    "unresolved_direct" => unresolved, "packages" => packages,
                    "bundle_supported" => supported,
                    "daemon" => Dict("environment" => warm, "prepared" => prepared,
                                     "version_supported" => VERSION >= v"1.11", "Revise" => revise)))
end

inspect_project(ARGS...)
