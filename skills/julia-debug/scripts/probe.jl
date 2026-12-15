module JuliaCallProbe

using TOML
using SHA

short(value) = first(string(value), 400)
digest(path) = open(bytes2hex ∘ sha256, path)

function exception_chain(stack, report, depth=0, remaining=Ref(32))
    chain = Dict{String,Any}[]
    for (error, bt) in stack
        if depth > 8 || remaining[] == 0
            report["exceptions_truncated"] = true
            break
        end
        remaining[] -= 1
        frames = isnothing(bt) ? () : stacktrace(bt)
        item = Dict{String,Any}("type" => string(typeof(error)), "frames" => [
            Dict("file" => string(f.file), "line" => f.line, "function" => short(f.func))
            for f in Iterators.take(frames, 12)
        ])
        if error isa TaskFailedException
            item["task"] = exception_chain(current_exceptions(error.task), report, depth + 1, remaining)
        elseif error isa CompositeException
            children = ((child, nothing) for child in error.exceptions)
            item["children"] = exception_chain(children, report, depth + 1, remaining)
        elseif error isa KeyError && error.key isa Union{String,Symbol}
            item["key"] = short(error.key)
        end
        push!(chain, item)
    end
    return chain
end

function inspect_frames(interpreter, f, args, report)
    # Run only in this disposable, single-task debugger process.
    interpreter.break_on(:error)
    try
        entry = interpreter.enter_call(f, args...)
        if isnothing(entry)
            report["reason"] = "no interpretable entry, check dispatch with the call probe"
            return
        end
        result = interpreter.debug_command(entry, :c)
        if isnothing(result) || !(result[2] isa interpreter.BreakpointRef)
            report["reason"] = "no exceptional stop observed"
            return
        end
        frame = first(result)
        frames = Dict{String,Any}[]
        while !isnothing(frame) && length(frames) < 12
            variables = interpreter.locals(frame)
            push!(frames, Dict("location" => short(interpreter.whereis(frame)),
                "bindings" => [Dict("name" => short(v.name), "type" => short(typeof(v.value)))
                               for v in Iterators.take(variables, 24)]))
            frame = frame.caller
        end
        report["frames"] = frames
        report["status"] = "stopped"
    finally
        interpreter.break_off(:error)
    end
end

function analyze(jet, f, types, report)
    result = jet.report_call(f, types)
    issues = jet.get_reports(result)
    report["reports"] = length(issues)
    show(stdout, result)
    report["status"] = isempty(issues) ? "analyzed" : "reports"
end

function same_project(report)
    current = string(Base.active_project())
    current == report["project"] && return true
    report["observed_project"] = current
    report["reason"] = "active project changed during probe"
    report["status"] = "unavailable"
    return false
end

function inspect_call(mode, report, tools)
    f, args = Main.debug_target()
    same_project(report) || return
    args isa Tuple || error("debug_target() must return (callable, argument_tuple)")
    types = Base.typesof(args...)
    report["signature"] = short(types)
    report["callable"] = short(typeof(f))
    if applicable(f, args...)
        method = which(f, types)
        report["method"] = Dict("file" => string(method.file), "line" => Int(method.line),
                                "module" => string(method.module))
    end
    if mode == "call"
        report["phase"] = "call"
        value = f(args...)
        report["return_type"] = short(typeof(value))
        report["status"] = "returned"
        return
    end

    report["phase"] = "tool"
    original = copy(LOAD_PATH)
    local tool
    try
        name = mode == "jet" ? "JET" : "JuliaInterpreter"
        if !isempty(tools)
            append!(empty!(LOAD_PATH), [tools, "@stdlib"])
            expected = Base.find_package(name)
            isnothing(expected) && error("$name unavailable in the selected tools directory")
            report["expected_tool_path"] = expected
        end
        if mode == "jet"
            tool = @eval begin
                import JET
                JET
            end
        else
            tool = @eval begin
                import JuliaInterpreter
                JuliaInterpreter
            end
        end
        report["tool_version"] = string(pkgversion(tool))
        report["tool_path"] = string(pathof(tool))
        if !isempty(tools) && !samefile(expected, pathof(tool))
            report["reason"] = "loaded $name differs from the selected tools directory"
            return
        end
    finally
        append!(empty!(LOAD_PATH), original)
    end
    if mode == "jet"
        Base.invokelatest(analyze, tool, f, types, report)
    else
        Base.invokelatest(inspect_frames, tool, f, args, report)
    end
end

function main(mode, file, output, tools)
    project = Base.active_project()
    report = Dict{String,Any}("mode" => mode, "status" => "unavailable",
                              "phase" => "setup", "julia" => string(VERSION),
                              "threads" => Threads.nthreads(), "project" => string(project))
    try
        if !isnothing(project) && isfile(project)
            report["project_sha256"] = digest(project)
            if isdefined(Base, :project_file_manifest_path)
                manifest = Base.project_file_manifest_path(project)
                if !isnothing(manifest) && isfile(manifest)
                    report["manifest"] = manifest
                    report["manifest_sha256"] = digest(manifest)
                end
            end
        end
        Base.include(Main, file)
        same_project(report) && Base.invokelatest(inspect_call, mode, report, tools)
    catch
        report["exceptions"] = exception_chain(current_exceptions(), report)
        report["status"] = report["phase"] == "call" ? "exception" : "unavailable"
        rethrow()
    finally
        same_project(report)
        open(output, "w") do io
            TOML.print(io, report)
        end
    end
end

main(ARGS...)
end
