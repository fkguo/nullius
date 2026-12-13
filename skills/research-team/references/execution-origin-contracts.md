# Execution and origin contracts

Command, script and asset paths in this reference are relative to the `research-team` skill directory. Markdown links are relative to this reference. Cross-section names follow the routes in [SKILL.md](../SKILL.md).

- **Prior-art binding (mandatory when a delegation brief names prior art)**: when the dispatch brief for the work under review named prior art — an upstream toolkit routine, a sibling project's implementation of the same end-to-end problem, a published method — the reviewer verifies that, for each named asset, the implementation's call sites or the approved pre-implementation deviation record exist **before** assessing results (see [*Reuse-or-deviate gate*](reuse-or-deviate.md)); an implementation carrying neither does not converge.
- **Pointer lint (mandatory)**: code pointers in the notebook must be resolvable under the configured `pointer_lint.strategy`.
- **No unrecorded retries — but two distinct retry regimes**: when a gate fails, stop, apply the minimal fix, and record the retry. Which regime applies depends on what failed:
  - **Development iteration stays inside one run.** Deterministic-gate failures, build errors, and diagnostic runs are fixed and re-tried within the same run/tag (`--preflight-only` reruns deterministic gates at zero reviewer cost; log the attempts in the run dir). Minting a fresh tag, contract, and packet for every such fix is the recorded anti-pattern that multiplies run directories without adding verification.
  - **A new cycle tag (`M2-r2`, `M2-r3`, ...) marks re-entry into the reviewed convergence cycle** — a new candidate going back to the members — not each intermediate fix that produced it. Batch every known blocking fix into the next candidate rather than cycling one finding at a time.
  - **Bounded rounds**: cap reviewed rounds per tag family (config `bounded_rounds.max_per_tag_family`, default 5; machine-enforced at preflight). Hitting the cap forces the narrowing rule — narrow the candidate's scope, reduce the claim's strength, explicitly classify as `SCOPE`/`MATCHING`, or take the blocking question to the project owner — instead of another full round; a narrowed candidate continues under a new base tag.
- **Run artifact identity.** Team and draft payloads live in
  `artifacts/runs/<tag>/research_team/`. The tag identifies the parent
  `artifacts/runs/<run_id>/`. One optional pattern is
  `<YYYYMMDD>-<milestone>-r<NNN>-<short-topic>[-rK]`. In
  `20260502-m2-r007-grid-check-r2`, `r007` identifies the experiment
  within the milestone and `r2` the second review round. Execution retries
  have their own attempt records. Full UTC names such as
  `20260502T023000Z-m0-topic-r1` and other safe names remain usable.
- **Stamp at creation.** When a project has a launcher, the team cycle
  records the parent run's origin before local work. For a manually created
  run, use `nullius trace stamp artifacts/runs/<run_id>` from the project
  root. Use the capture time and binding quality in the stamp. Check that
  the actual scripts and inputs can be recovered, especially for ignored
  or untracked files or when there is no Git revision. Retrospective
  alignment is heuristic. Report a missing stamp for a result-bearing run.
- **One ID per candidate.** With `--auto-tag`, pass a base such as
  `20260502-m2-r007-grid-check`. Keep its resolved `<base>-rN` as the
  explicit tag for subsequent checks and review of that candidate. A
  shared topic alone does not establish that one run replaces another.
  Review proposed links before confirming them. Use an explicit
  `nullius trace supersede` ruling for other justified relationships.

For member construction in `full_access`, use the audited `files_written` request channel with `path`, complete UTF-8 `content` and `purpose`, followed by literal commands to execute the member’s program. Writes are restricted to that member’s `independent/` prefix and bound through `original_transport.construction_refs` to the raw original model output, complete source bytes, SHA-256 and byte size. Identical bytes may be reused with `created=false`; differing originals are never overwritten. Every own-prefix code source must match a whole original model-emitted source string, including nested JSON or a complete fenced body. A generic I/O carrier may preserve that origin; preseeded code, substring matches and examiner booleans cannot substitute for it. Shared legitimate libraries outside the construction prefix remain assessment inputs. See [member invocation evidence](member_transport.md).

Select neutral reproduction input with the team-cycle `--reproduction-packet` option or `independent_reproduction.blind_packet` configuration. The selected route becomes the member writer’s ordinary `--packet` input. A route name does not prove blindness: the source assessor must examine the complete original packet, every actual read, command input and final-stage input for prior answers or author judgments.
