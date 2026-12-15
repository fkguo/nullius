# Session setup and limits

The helper uses Python 3.11+, POSIX process groups and advisory file locking
on a local filesystem. `fresh` only needs Julia and the resolved target
dependencies. For other platforms or an unprepared daemon use the project's
native Julia command. No runtime requires changing the package dependencies.

## Prepare diagnostic tools

`doctor` runs Julia without startup files, package imports from the target,
or precompilation. It does not run `Pkg`, inspect a live process or prove
version compatibility. Supply `--julia`, `--jld` and `--tool-depot` as for
the actual session. The reported thread counts describe the probe process.
`unresolved_direct` checks source discovery only. Resolve missing project
dependencies through the project's own workflow. Check `host_checks` in
the host, since only the host can confirm Kaimon or JuliaMCP access.

Tool lookup prefers an explicit `doctor --tools DIR`, then a verified
package directory, then the caller's Julia load path. `tools` is null
for ambient lookup. For a compatible existing environment, inspect the
reported versions and paths and verify a known failure. The Revise copy
used by JuliaDaemon is listed under `daemon` separately.

When a missing diagnostic justifies provisioning, use one of these
commands once before parallel work. The first accepts the exact source
archive offline. The second explicitly downloads it from GitHub.

```sh
python3 "$RT" prepare --project "$project" --archive "$archive"
python3 "$RT" prepare --project "$project" --download
```

The pinned [JETLS release](https://github.com/aviatesk/JETLS.jl/releases/tag/2026-12-12)
supports Julia 1.12.2 through 1.13.x. Its `vendor` directory supplies
TestRunner, JET and JuliaInterpreter. Other Julia versions can use
compatible external tools or native commands. The installer verifies
the source archive and extracted files against SHA-256 pins in
`scripts/capabilities.py`. It publishes only the package directory and
release metadata under `$XDG_DATA_HOME/nullius/julia-debug/jetls-2026-12-12`
(default data root `~/.local/share`). It does not install a language
server, configure a daemon or change a Julia environment.

`installed` and `reused` return the `tools` directory for `--tools`.
An occupied lock, changed installation, unsuitable Julia version or
invalid archive yields exit 2. After contention, check `doctor` again.
Preserve a changed directory and use a separate data root for a clean
installation. Never replace shared files in use. Tool execution can
still populate Julia compilation caches. Keep native acceptance separate.

## Prepare warm execution

Use a reviewed [JuliaDaemon installation](https://github.com/KristofferC/JuliaDaemon.jl)
compatible with the selected Julia. Its `jld` tool needs Julia 1.11+.
Pass `--jld /path/to/bin/jld` and `--julia /path/to/julia` to `start` or use
PATH. The local fallback is `$data/bin/jld` with
`data=${XDG_DATA_HOME:-$HOME/.local/share}/nullius/julia-runtime`.
Use a stable executable rather than a changing channel for long jobs.

If provisioning is needed, run it once separately, before parallel work.
It installs packages in the chosen first depot. A typical local setup is

```sh
JULIA_DEPOT_PATH="$data/depot:$HOME/.julia:" "$jld" --project="$project" --julia="$julia" setup
```

`--tool-depot DIR` selects the depot with the prepared `environments/jld-vX.Y`.
The default checks `$data/depot` then uses `~/.julia` if that depot is absent.
The session copies the environment files to its private first depot. The
underlying daemon can try to repair its own environment. Inspect startup logs.
Keep inputs offline and pre-resolved. Pin the package test environment
explicitly when test-only dependencies are needed. A plain include cannot
establish equivalence to `Pkg.test()`.

## Isolation boundaries

- A random name and exclusive session directory distinguish concurrent jobs,
  even in one checkout. Nonblocking locks reject concurrent requests to the
  same session. The owner label prevents accidental cross-task use. It is
  not authentication. Use separate worktrees for concurrent writers and
  independent output paths, seeds, process counts and scratch files.
- Each request uses a throwaway module in a warm process. Loaded packages,
  mutable arrays, module globals, random state, method definitions, native
  libraries and background tasks can persist. Own and reset work buffers,
  await tasks and compare both input orders against fresh runs. For an
  actual state discrepancy follow `julia-debug`. Never use elapsed wrapper
  time for performance claims.
- Each session writes to a private Julia depot first and an isolated XDG
  cache. Other depots provide existing packages, artifacts and compilation
  caches. This does not sandbox arbitrary code or isolate files written by
  application logic. Archive logs before reclaiming an owned, closed session.
  Never clear shared caches to investigate a local discrepancy.
- The helper restricts driver imports to the selected project and standard
  library. Loaded UUIDs are compared with resolvable package files.
  It fingerprints root and test TOML, `src`, `ext`, watched files and
  local dependency sources in standard and explicitly named manifests.
  It also checks ancestor workspace definitions. Add watches for external roots,
  dynamically loaded files and transitive inputs as needed. File checks at
  boundaries cannot detect every transient change or prove that Revise
  replaced a method. Do not edit inputs during requests.
- Budget all agents together. Default one compute thread per process, plus
  an interactive thread for jld, with common BLAS/OpenMP thread environment
  limits set to one. Check actual library settings for measurements.
  `--timeout` sets seconds per driver or startup (default 180). Allow for
  compilation, control requests and interrupt handling. `--idle` sets the
  daemon idle expiry in seconds (default 1200). The client refuses implicit
  restarts. If startup loses contact before a PID is known, inspect the
  private daemon logs and let idle expiry reclaim it. Do not kill by name.
