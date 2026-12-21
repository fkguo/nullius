Command, script and asset paths in this reference are relative to the `review-swarm` skill directory. Markdown links are relative to this reference. Cross-section names follow the routes in [SKILL.md](../SKILL.md).

### Reviewer context isolation and sealed-first-phase discipline

Check both the packet and the environment that a reviewer can inspect.

- **Strip ambient work-state from the reviewer's context.** A reviewer must not receive agent
  rosters, task listings, other workstreams' status lines, or any environment surface that can carry
  another lane's conclusions — one leaked status line about a sibling result is enough to anchor the
  reviewer and void the round. Record the packet and other visible material alongside the execution
  record. A source-grounded implementation review needs the real code. Read-only access to that
  code is compatible with this candidate-visible role. It cannot by itself attest input independence.
  Failed, partial and contract-invalid deliveries cannot supply completed seats. Three additional lane
  classes lose comparison credit: lanes running a *writable* workspace tool mode
  (discovery-grade — the reviewer read-only rule cannot be attested for them), lanes whose ambient
  context carried another workstream's conclusions, and fallback lanes with no recorded execution
  model (reason `model_unattributed`: a backend-default recovery leaves the executed family
  unattested, and on a multi-family provider that would let an unknown family pair into a false
  cross-family claim — explicit fallback-model flags exist for the codex and claude backends;
  other backends' default recoveries stay unattributed, which is the conservative direction). Sealed
  derivation/recomputation lanes obey the stricter frozen-inputs-only contract of their own
  protocols (the sealed-derivation rule below and the [independent-recomputation role](result-and-artifact-roles.md)):
  provide a sealed packet or an enforced read-only view of approved files only. A repository-capable
  executor can serve a blind role when the actual environment enforces that boundary. A read-only
  checkout containing the answer, an instruction to ignore files, or a clean working directory with
  access to the rest of the repository cannot establish it. `execution_tool_mode` records a modeled
  mode only. A `null` mode supplies no access evidence. Recheck the boundary after any route change.
  When ambient listings reached the reviewer anyway, the
  round's disposition is `AMBIENT_CONTEXT_CONTAMINATED`: it earns **zero** independence,
  comparison, acceptance, or convergence credit, and its output is retained for diagnosis only.
  (This disposition is distinct from the legitimate *candidate-visible* second pass of the
  source-fidelity protocol — a contaminated round never becomes a valid candidate-visible
  comparison by relabeling.) Machine support: `run_multi_task.py` decides credit per lane from the
  **resolved post-fallback** execution backend — a lane recovered onto another backend is judged by
  where it actually ran, and a failed lane never earns a seat or convergence input. Excluded lanes
  (reason `tool_mode:workspace` or `model_unattributed` automatically, or reason
  `AMBIENT_CONTEXT_CONTAMINATED` via the repeatable `--contaminated <selector>` flag, matching the
  model spec as given, the resolved spec, the backend, the family name, or `backend/model`) appear
  with their lane index under `independence.non_independent_lanes`, never count toward the
  cross-family level, are filtered out of the convergence similarity set
  (`convergence.excluded_non_independent` names them), and never occupy a dual-review comparison
  seat. A `--contaminated` selector that matches no lane aborts the run before execution — a
  declared contamination must never silently fail to bind.
- **Keep the operator's own context out of the lane.** Input-framing independence also means the lane
  carries no operator memory: no user-level instruction files, no project instruction files of the
  operator's checkout (`CLAUDE.md`, `AGENTS.md` and the like), and no auto memory of earlier sessions.
  Those files routinely record the conclusion under test or the author's initial judgment, and their
  style rules change the lane's language. Anything a lane legitimately needs belongs in its own request.
  The Claude runner enforces this by default (`--safe-mode`; `claude-cli-runner` SKILL.md, **Context
  sources**) and records the allowed sources per invocation in `context_sources.json` of the attempt
  directory (`OUT.attempts/run.*/` unless a trace directory is given), plus the observed init-event check
  under live capture; a rejected lane has `runner_failure_reason: not_hermetic`, class `configuration`,
  and is not counted as a backend outage (it still triggers fallback; a lane recovered on another backend
  carries no hermetic record). The project-local Claude runner copy that the research-team
  workflow installs (`scripts/run_claude.sh`) applies the same exclusion but does not write the record;
  a copy made before the exclusion existed is replaced by the shared runner for the run (with a warning)
  until it is refreshed (research-team RUNBOOK, **Refreshing the Claude runner copy**). Other backends'
  runners do not yet exclude or record this; their lanes carry no such attestation.
- **Seal the independent phase from the first round.** Freeze the neutral problem and raw inputs.
  A previously verified premise or component may join them under the
  [verified inputs contract](../../derivation-verify/references/contract.md#verified-inputs).
  Bind the exact bytes, verification evidence, assumptions and applicable domain to this task.
  Exclude the answer, the implementation under test, downstream results, prior judgments and
  answer-bearing metadata, including history, logs and peer outputs. Keep verification records
  outside the blind view when they reveal the answer. If the boundary cannot be shown, withhold
  blind credit and use a fresh isolated session. Shared components bound what the check can
  falsify. Independently test any such component whose correctness is itself at issue.
  Persist the derivation with its content hash and **terminate** the session before a separate
  comparison opens the candidate. The [`--two-phase` protocol](two-phase-protocol.md) commits
  review criteria only and cannot substitute for a sealed derivation.
