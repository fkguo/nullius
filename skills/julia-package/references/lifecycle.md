# Package lifecycle

## Dependency and environment policy

Keep `Project.toml` authoritative for package name, UUID, version, direct
dependencies, weak dependencies and compatibility. Add dependencies through Pkg
when possible, check resulting changes, and avoid runtime `Pkg.add`/`activate` in
library source. List test/docs/benchmark imports in their actual environments.

Use compatibility ranges reflecting supported releases, including the Julia
floor. Confirm lower bounds by resolving and testing an appropriate environment;
the default resolver choosing a recent release does not exercise the minimum.
Do not derive a compatibility range mechanically from one installed version.

Version-sensitive features, checked against official documentation on 2026-10-13:

| Feature | Julia floor | Consequence |
|---|---|---|
| Native weak dependencies and package extensions | 1.9 | Test the core and triggered extension separately. |
| `public` keyword and `[sources]` | 1.11 | Do not introduce them unconditionally in a package supporting earlier releases. |
| Pkg workspaces | 1.12 | New packages meeting this floor can use the current recommended workspace test layout. |

For a lower declared floor, use a supported test environment/target layout and
explicit `Pkg.develop` for local docs/bench sources as needed. Do not raise the
Julia floor solely to satisfy this table. Recheck official docs before changing
policy. In workspaces, child environments declare their own imports and parent
package dependency; root dependencies are not automatically available to them.

A package's root Manifest is not a contract imposed on downstream consumers.
For libraries, choose whether to track development manifests according to project
policy; CI should also resolve against declared compat. For applications and
reproduction workloads, retain the actual selected manifest, Julia version and
source identity. Respect version-specific manifests if used. Local path sources
can be appropriate during development but do not establish portable installation.
Test the intended registry, URL, monorepo or explicit local-develop route in a
fresh environment, without a hidden global environment.

Use package artifacts/JLL infrastructure for distributed native resources and
Scratch for disposable managed caches when appropriate. Important user output
belongs at a caller-selected path. Builds, tests and importing a package should
not modify installed package source.

## Focused checks

- For vector indexing by a vector, verify both the result axes promised by
  the indexing interface and the mapping from each result index through the
  index vector. Exercise a nontrivial permutation, duplicates, an empty
  selection and offset axes if supported. Check a view separately from a
  copy. For joint loops, establish compatible axes before using unchecked
  access. Run the failing case again with `--check-bounds=yes`.
- Test task coordination with a channel, event or handshake. Force the
  consumer to wait until the producer reaches a known point, inject a
  producer failure, and assert that the failure reaches the caller. Join
  spawned work. A fixed sleep cannot demonstrate readiness.
- During iteration, rerun the smallest failing unit and an unaffected
  neighboring case. Check the package path using `pathof` and the test-only
  imports. Confirm the intended assertions executed. Use the real package
  test command with its test dependencies as the final check. Verify changed
  doctests using the docs environment, including their setup and output.

## Tests and CI

Create focused regressions through public entrypoints; verify a numerical change
against an independent reference appropriate to its scope. Cover invalid input,
termination/fallback behavior, mutation/aliasing, cache reuse/invalidation and
non-default settings when touched. A larger test count is not itself stronger
evidence. Reserve expensive tests for their appropriate lane and keep cheap
structural or exact cases available during development.

Select the smallest sufficient checks from the actual diff, affected interfaces
and transitive callers. Include uncommitted changes, deletions and generated
inputs. For a merge, inspect the validated branch, changes to the target base,
conflict resolutions and the combined result. Check interactions even after a
clean merge. Record the selection, evidence reused and remaining gaps.

Audit the project's actual CI triggers and job selection with contrasting cases.
Keep the mapping from changes to tests in that project.

- Documentation alone needs the relevant documentation checks. Exercise changed
  executable examples. A local fix needs a reproducer and affected caller and
  boundary checks. Neither alone warrants the full package or timing matrix.
- Shared code, dependency resolution, loading, broad integration, release or an
  uncertain impact require wider coverage, up to the full suite when necessary.
  Missing diff information cannot establish an empty change.
- Across branch, merge and tag jobs, reuse an equivalent completed pass only
  when the tested contents, test definitions and inputs, configuration, runtime
  environment and dependencies match. Verify the recorded result and provenance.
  A commit ID or benchmark comparison signature alone is insufficient. Run each
  equivalent check once for that candidate, adding changed and release-specific
  checks. Failed, cancelled, incomplete or missing results leave a gap.
  Preserve required statistical repeats and independent correctness checks.

For dependency/API/release work, CI should cover the supported minimum and
current stable Julia, meaningful OS/backends and changed extensions. Nightly is
optional early warning, not a substitute for supported-version checks. Include a
bounds-enabled run for unsafe-indexing changes. Separate numerical regressions
from timing comparisons on shared CI hosts.

Use Aqua's targeted checks (ambiguities, stale deps, compat, piracy, unbound type
parameters and others) where applicable; record narrowly justified exclusions.
Use JET on selected supported entrypoints and inspect reports for their runtime
and tool-version limitations. No universal zero-warning requirement applies to
intentional dynamic setup or heterogeneous orchestration.

## Documentation and release

Provide a minimal executable public example plus docstrings for assumptions,
inputs, outputs, failure/status behavior and supported representations. Keep
examples consistent with current source. Develop the checkout into the docs
environment before building so an installed older release cannot supply the
documented definitions. Use Documenter doctests and missing-doc checks as useful
evidence, accounting for floating-point and platform variation deliberately.

Release checks include clean supported-environment installation, required tests,
docs against the candidate source, optional integration checks, license and
accurate version/compat metadata. Keep benchmark evidence only for actual
performance claims. Update migration notes when public behavior changes; follow
the project's current compatibility policy rather than inventing legacy shims.
Registrator/TagBot or publishing automation is a separate authorized action.
