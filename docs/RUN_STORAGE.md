# Research output storage

Git is optional. Full `nullius init` normally creates a local repository for
the scaffold. Use `--no-git` to skip that step. When the project is a
subdirectory of another repository, Nullius does not snapshot that enclosing
repository. An existing repository rooted at the project can supply snapshots. A manual run starts with
`nullius trace stamp <run_dir>`. A direct event and the file digest let
`nullius result set-current` identify the result even without a commit.
A retrospective date match cannot establish what ran.

Preserve the code, frozen inputs, configuration and essential outputs behind
each computational result. Reuse available tracked snapshots. Keep other
necessary material in the run or in a retrievable immutable archive. Git
does not capture ignored scripts or the contents of untracked files.
For non-computational work preserve the derivation, observations or sources
that support the conclusion. Registration does not imply scientific approval.

## Retaining a project without Git

For a manual calculation, copy the exact scripts, inputs and settings into the
run before starting it. Keep the original output and any failed attempts.
For a native computation, keep the entire run directory, including its manifest,
workspace, step snapshots, logs, verification attempts and approval packets.
Hashes identify missing files but cannot reconstruct them. Back up dependencies
held outside the project separately.

To recover the project, stop writers and back up the project tree, including
`.nullius/`, the index, notebook, review runs and linked sources. Restore to
a separate directory, preserving paths and bytes. Reconnect with
`nullius init --runtime-only --project-root <absolute-path>`, then check
`./.nullius/bin/nullius status --json` and `./.nullius/bin/nullius notebook check --json`
from that root. Resolve any missing sources before relying on the results.
A [single-run export](#export-and-offline-checks) allows offline inspection
of the retained evidence.

A notebook review from another project location remains readable but cannot
establish current acceptance here. If the restored copy has a pending A5
request, first end it with `nullius reject <id>`. Review the whole notebook
again in the restored project, check the result links and submit a fresh
request. Inspect the new packet before recording a new integrity receipt
against its approval ID and digest. Keep previously approved decisions
read-only as historical evidence. Use a fresh run for a new decision.

## Requesting A5 review

Use the current completed computation. The [verification example](../README.md#quick-start)
checks one output against an original definition kept in the same run.
All active decisive checks must pass for the single verification subject.
Each declared reference must resolve to a nonempty original in this run
with its recorded SHA-256. Keep the source and version of every such copy.

1. Register the checked output from this run, for example
   `nullius result set-current inclusive-sum --run sample --artifact artifacts/runs/sample/computation/result.json`.
2. In `research_notebook.md` write the exact statement once as a complete
   sentence, including its punctuation. Link the result directly in the
   same section, for example `[Sum](artifacts/runs/sample/computation/result.json)`.
   An execution summary cannot serve as the statement. Obtain a current
   [whole-notebook review](NOTEBOOK_REVIEW.md) and check all current links
   with `nullius notebook check --json`.
3. Save the proposed statement and its requirements in `claim.json` at the
   project root. Adapt every field to the actual evidence.

```json
{
  "statement": "The integers from two through five sum to fourteen.",
  "scope": "Integers from two through five, including both endpoints.",
  "purpose": "Check the exact sum.",
  "limitations": "Only this interval was checked.",
  "independence": "The checker reconstructs the list from the original endpoints in reverse and uses a closed sum. Both programs use Python.",
  "requirements": [{
    "result_id": "inclusive-sum", "quantity_id": "total", "layer_id": "output",
    "criterion": "Both endpoints and the exact sum must agree with the definition.",
    "disputed_dimensions": ["value", "endpoints"],
    "controls": [{
      "id": "omit-last", "change": "Omit five.",
      "expected": "Reject nine.", "observed": "Nine was rejected.",
      "artifact": "artifacts/validation-chain/<attempt>/checker_stdout.txt"
    }]
  }]
}
```

List every quantity and layer needed for the statement, with each disputed
dimension and all controls required by the matching check. For `artifact`,
follow `validation_chain_binding_uri` from `verify` to the checker's
`execution.stdout_ref` or `execution.stderr_ref`. Use the decoded **run-relative**
path to the nonempty log containing the observation. Replace `<attempt>`
with the actual directory. Nullius checks the log identity, bytes and coverage
of declared requirements. The reviewer must read the observations, assess
whether the controls could detect the error and decide whether the evidence
supports the entire sentence. Resolve any `unresolved_dependencies` before
applying. Runtime imports and installed dependencies remain incompletely recorded.

From the project root, use `nullius final-conclusions --run-id sample` to
inspect readiness. Submit with `nullius final-conclusions --run-id sample --claim claim.json`.
The `--claim` path is **project-relative**. For `requires_approval` read
`packet_json_path` and compare the packet SHA-256 with `approval_packet_sha256`.
Use the returned `approval_id`. After reviewing the evidence, record the
checks actually performed with `nullius integrity-record --approval-id <id> --modes <modes> --notes "<findings>"`.
List the [M1–M7 checks](POSITIONING.md) performed,
without repetition and separated by commas. Give
reasons for any skips with `--skip "Mx:reason"`. Check that the receipt's
`run_id`, `approval_id` and `packet_sha256` match the request.

Only the local operator decides. `nullius approve <id>` rechecks the evidence
and records the sentence under `approvals/<id>/final_conclusions_v1.json` in
the run. `nullius reject <id>` ends the review and keeps the computation
completed. Reject a pending request before submitting a revision. After
approval use a fresh run for a new claim. In `nullius status --json` inspect
`final_conclusions.current_acceptance` and `current_reason`. A `stale` or
`historical` decision remains a record of the past. Only `current` indicates
that the project still supports the recorded decision.

The short review includes any replaced checks and the reasons for replacing
them. Follow the full packet to inspect the original observations. An
expired request that remains open can only be rejected. If an interrupted
write leaves conflicting decisions or a request missing from local state,
preserve the entire copy. Restore a consistent backup in a separate directory
and check the run ID, packet digest and decision there. Without a consistent
backup, retain the old records for inspection and use a fresh run for review.
Do not edit the ledger or delete an approval directory to clear the conflict.

## Git storage policy

Source, frozen inputs, essential raw results, final results and provenance belong in version control when their preservation requires it. Reproducible arrays and intermediates belong in a content store; disposable caches and verbose machine logs may stay local. File size and extension do not establish scientific value. Declare exact file or directory paths with reasons in `.nullius/storage_policy.json`; the longest matching path wins:

```json
{
  "schema": "storage_policy_v1",
  "path_rules": [
    {"path": "artifacts/runs/example/inputs", "disposition": "git", "reason": "unique frozen inputs"},
    {"path": "artifacts/runs/example/results.json", "disposition": "git", "reason": "essential small results"},
    {"path": "artifacts/runs/example/intermediates", "disposition": "store", "reason": "regenerable arrays"},
    {"path": "artifacts/runs/example/raw_logs", "disposition": "local", "reason": "disposable machine output", "retention_days": 30}
  ],
  "admission_max_bytes": 67108864,
  "admission_max_files": 2000
}
```

Use `stow` and `materialize` on one writable run directly below its run root.
Historical `team/runs` evidence can be verified in place but cannot be modified,
even if listed in `run_roots`. Use a fresh ID when an earlier failed run has
stored outputs or tracked execution records that a retry would disturb.

Commit the policy. Rules use literal project-relative paths, not globs or extension classifiers. `git` preserves declared evidence irrespective of size. `store` selects outputs even below the default 5 MiB threshold. `local` refuses newly staged or dirty tracked bytes but does not ignore, move or delete files; add reviewed ignore rules yourself. Without a rule, the existing 5 MiB threshold applies under `run_roots` (default `artifacts/runs`). Unclassified smaller files remain eligible for Git. No rule automatically proves reproducibility or scientific acceptance.

Run these commands with the installed `research-harness` skill's `scripts/run_storage.py`, from the project checkout (or pass `--project-root`):

```bash
python3 <skill>/scripts/run_storage.py inventory --json
python3 <skill>/scripts/run_storage.py stow artifacts/runs/example
python3 <skill>/scripts/run_storage.py verify artifacts/runs/example
git add artifacts/runs/example/bulk_manifest.json artifacts/runs/example/.gitignore
python3 <skill>/scripts/run_storage.py check --staged --strict
```

Stop writers before stowing. The tracked manifest records SHA-256, size and path; independent stored copies deduplicate identical bytes across runs and worktrees. `verify` checks actual bytes and stored copies; `materialize` restores missing files without replacing occupied paths. The default store is `<git common dir>/nullius/store`. It survives checkout cleanup but is local to this repository: a clone or push does not transfer it. Back it up separately and validate recovery before retiring the only byte copy. No automatic store pruning is provided.

Capturing tracked Git changes through `nullius run`, manual `trace stamp`, identity probes or retries requires Python 3 and invokes the same checker with `check --snapshot --strict` before refreshing the index or creating stash objects. It examines changed index bytes and changed tracked working bytes. Declared `store`/`local` files and unclassified bulk outputs are refused: `trace stamp`, identity probes and retries stop with an error, while a first `nullius run` launch proceeds unstamped and reports the failure in `origin_stamp` (relaunching an already stamped run is refused). A Git bundle's content header also refuses a backup archive anywhere in the checkout unless explicitly declared as unique Git evidence. Other archives require semantic path rules; a compressed source input cannot be judged from its suffix. Unchanged historical bulk remains readable, and existing refs are never rewritten.

Admission also refuses more than **64 MiB or 2,000 files** in one changed run-output set by default. These are configurable review thresholds, not scientific tolerances or disk quotas. They count path occurrences (the larger index or working size per path), excluding explicitly declared Git evidence and validated stow manifests/managed ignore blocks. A reserved filename alone grants no exemption; an exact local/store rule for a record is enforced. Use classifications and stowing to resolve findings; raise a limit only after reviewing the contents. This guards a batch of small outputs as well as a single large file. It does not measure total history or cumulative growth across separate commits. Admission observes a stable single-owner tree; concurrent edits after the check are outside its guarantee. At ordinary commit time the checker is still opt-in: call `check --staged --strict` from the project's own pre-commit hook. No global hooks are installed; direct Git and host-created snapshots remain outside Nullius authority.

`inventory` is read-only: it reports current-index file counts, per-run groups, duplicate Git blob identities, filesystem counts under run roots and explicitly declared local paths, ref namespaces and declared local files older than their rule's `retention_days`. Repeated path bytes are logical duplication, not extra Git object bytes or disk space that can be reclaimed. The inventory does not infer scientific obsolescence, source-link coverage, historical/store reachability or deletion safety. Retention ages use filesystem mtime, which checkout and copying can change; every candidate needs owner review, especially tracked files. There is no default expiry for source, inputs, results, failure evidence or recovery records. Existing `check` reads also avoid filesystem case probes.

Use one run per coherent unit of scientific evidence, such as a production calculation or a formal verification execution. Group execution, inputs, necessary results and review evidence within it. Link retries and reviews to their frozen sources by path. Keep corrected scientific results in a new run and record supersession through the existing validity and result registries.

For presentation changes using the same scientific result, render drafts in local scratch such as the scaffold's ignored `tmp/`. Keep the selected figure or table in the project's figure or manuscript directory with its rendering provenance and final display checks. Link to the existing data, producing run and applicable verification. A revised figure needs its own display check and can reuse the source run. Preserve cited or hash-bound versions.

A short researcher-facing index should link current results and their evidence, with older material visibly superseded or unresolved. Reorganizing or deleting historical evidence is a separate project-owner decision. Git refs protect objects from garbage collection, including tree refs created by a host. Removing a working file does not retire that history. History rewriting, reflog expiration and automatic data deletion are outside these commands.

Existing projects are not migrated by a template or skill update. Merge the storage guidance and policy explicitly, configure the project hook if wanted, and inspect the current inventory before deciding how to handle old outputs.

Use the [historical output cleanup procedure](../skills/research-harness/references/run-storage-workflow.md#review-historical-output-before-cleanup) to declare what must stay available, preview candidate removals and recovery sources, and verify the retained evidence after applying the reviewed plan.

For tracked bulk outputs in linked worktrees, preview `sparse-exclude-bulk --dry-run` before applying it. Restore the full checkout with `git sparse-checkout disable`. To archive standalone files or compare directory inventories, use `store-put` and `tree-digest`. For a finished scratch directory outside a repository, `closeout` previews cache removal and compression; `--apply` performs the selected work. See the [storage command reference](../skills/research-harness/references/run-storage.md).

## Export and offline checks

Choose a new ZIP filename outside run, control and Git directories. The CLI
uses `zip` and `unzip`. A duplicate ID requires an explicit `--run-root`.
If a current run's stored bytes are absent, verify the store and materialize
the data before export. A partial archive reports `EXPORT_PARTIAL`. Preserve
it as incomplete evidence. The MCP export summary lists at most 50 top-level
entries per run and reports their total and whether the listing was truncated.

```bash
nullius export --run-id sample --out sample.zip
```

Native calculation archives include `run-evidence.json`. Manual runs with
unambiguous recorded origins or validity decisions include these events too.
Their check reports no native execution. Where two roots share a name, a
decision identified only by that name cannot establish either copy's status.
Save the printed
`snapshot_sha256` separately. Extract the ZIP into an empty directory and run

```bash
nullius export --check-snapshot ./extracted --snapshot-sha256 "$EXPECTED_SHA256"
```

Use a trusted copy of the exported digest. Omitting it checks internal
consistency only. The read-only check reports recorded execution, verification
attempts (including failures) and validity at export. Where present,
`conclusion_events` records A5 requests and decisions. An approved event
includes the matching `integrity_receipt`. Preserve these records alongside
the reviewed computation snapshot, packet and final decision.

The archive covers this run. It may lack the notebook, review evidence in
other runs or external dependencies. An offline match cannot establish
current acceptance, recover missing originals or authorize resumption.
Check the original project for later failures and withdrawals. If the
originals are unavailable, cite only the dated record.
