# skills-market

Cross-host skill distribution catalog and copy-installer for the Nullius ecosystem.

## Status: local distribution

This package provides a local personal-plugin builder and a cross-host package
catalog (`packages/*.json`) plus a copy-installer (`install_skill.py`) with a
per-package publish allowlist/denylist (`source.include` / `source.exclude`).
The personal-plugin builder consumes this catalog. Both it and ordinary copied
skills discover the destination runtime through the installed `nullius` CLI;
generated metadata does not record source-machine paths. Project/provider paths
and credentials stay in host-private configuration, outside distributed payloads.
See [Local personal plugin](docs/PERSONAL_PLUGIN.md).

- Direct skill distribution can use symlinks: hosts link the
  in-repo `skills/` directory straight into their skills home (see the
  `install_symlink_*.sh` scripts and `docs/SYMLINK_INSTALL.md`). No
  standalone publish repository is required for this route.
- The copy-installer + catalog distribute skills independently of their original
  source location. Skills that execute Nullius workflows still need a built
  destination runtime (`nullius` on PATH or `NULLIUS_WORKSPACE_ROOT`).
- The former GitHub mirror is retired (see Notes); the checked-in catalog and
  manifest are the only live copies.

Keep it slim and honest rather than pretending it is a running marketplace.

## Scope

This package holds the cross-host distribution control plane: skill package
metadata and the platform copy/symlink installers.

Supported platforms:
- Claude Code
- Codex
- Kimi Code
- OpenCode

For computational Julia libraries, the catalog includes
[`julia-package`](../../skills/julia-package/SKILL.md) for public interfaces,
numerical contracts and lifecycle checks,
[`julia-debug`](../../skills/julia-debug/SKILL.md) for reproduction, test
selection and state-dependent failures, and
[`julia-perf`](../../skills/julia-perf/SKILL.md) for kernel discipline and
performance measurements. Use [`julia-runtime`](../../skills/julia-runtime/SKILL.md)
for process ownership, parallel edits and independent replay. Its `doctor`
reports Julia tool sources and its explicit `prepare` command provisions an
isolated diagnostic package directory. These skills
work outside managed research projects.

Use the runner’s `--check-client` option without a prompt for an offline check of the selected executable and its interface. CLI runners use the executable selected on PATH or through the runner’s explicit override. When a client rejects a required option, the diagnostic identifies the executable and suggests checking the client installation. When a structured response uses an unfamiliar format, check for a compatible Nullius runner update. Authentication and service failures have separate diagnostics.

For bounded, tool-free file-prompt tasks through DeepSeek Harness, the catalog
includes [`dsh-cli-runner`](../../skills/dsh-cli-runner/SKILL.md). It requires an
explicit provider/model and retains complete session evidence; it does not
register a review-swarm backend or install DSH. The adapter checks the installed macOS desktop launcher, headless profile and session format before accepting results. See the skill for supported contracts.

For one-shot headless tasks through the local Qwen Code CLI, the catalog includes
[`qwen-cli-runner`](../../skills/qwen-cli-runner/SKILL.md). It feeds prompt files
via stdin, parses the batch-JSON result message, defaults to an isolated working
directory with analyze-only approval, and shares the file-based runner interface.
Like `dsh-cli-runner`, it is independently usable and does not register a
review-swarm backend or install the Qwen Code CLI.

[`cursor-runner`](../../skills/cursor-runner/SKILL.md) sends one file-based
prompt through the local Cursor Agent CLI. List models available to the account
before selecting an exact Claude, Gemini, Grok or other model ID.

## Layout

- `packages/`: package metadata (`*.json`)
- `schemas/`: metadata schema
- `scripts/`: install/validation scripts

These checks (catalog validation, manifest-drift, installer smoke, and the
skills-market test suite) run in the monorepo's root CI
(`.github/workflows/ci.yml`, the `skills-market-checks` job).

## Quick Start

Validate metadata locally:

```bash
python3 scripts/validate_market.py
```

Installers:

- Codex: `bash scripts/install_codex.sh`
- OpenCode: `bash scripts/install_opencode.sh`
- Claude Code (local skills link fallback): `bash scripts/install_claude_code.sh`
- Kimi Code: `bash scripts/install_kimi_code.sh`

Full symlink install (link the in-repo `skills/` into a host, superpowers-style):

```bash
# Codex full install (all market skill-pack entries)
bash scripts/install_symlink_codex.sh \
  --skills-root ~/src/nullius/skills

# Claude Code full install
bash scripts/install_symlink_claude_code.sh \
  --skills-root ~/src/nullius/skills

# OpenCode full install
bash scripts/install_symlink_opencode.sh \
  --skills-root ~/src/nullius/skills

# Kimi Code full install
bash scripts/install_symlink_kimi_code.sh \
  --skills-root ~/src/nullius/skills
```

Detailed guide:
- `docs/SYMLINK_INSTALL.md`

Selective skill install (default: install only what you ask for):

```bash
# Install one skill to Codex path (~/.codex/skills/<skill-id>)
python3 scripts/install_skill.py \
  --platform codex \
  --source-root /absolute/path/to/nullius \
  --package research-harness

# Install multiple skills (with skill-pack dependency auto-install)
python3 scripts/install_skill.py \
  --platform codex \
  --source-root /absolute/path/to/nullius \
  --package research-harness \
  --package research-team \
  --package research-writer
```

`install_skill.py` behavior:
- Preview a copy or symlink with `--dry-run`. Copy targets must be separate from the selected sources. Use `--force` only for a recognized installation whose contents can be replaced. A successful replacement discards the old folder, including local edits.
- Copy and plugin replacement prepare and verify each target separately. If interrupted, rerun the same non-preview command to recover, inspect the reported locations and retry as directed. Keep `.<name>.replacing` in place during recovery. Resolve a conflicting target manually. A later failure does not roll back other completed installations.
- The copied Python environment is created at its final location. Verification checks `python -m pip`, the `pip` entry and POSIX activation. A failed check restores the old installation and reports retained candidate files.
- For an external idea comparison, check optional sibling runners with `run_panel.py --check-runners` and the intended roster. Native replies can use the skill on its own. Preflight cannot confirm credentials or service availability.
- No implicit full install unless you pass `--all`
- Skill-pack dependencies are auto-installed by default (disable with `--no-deps`)
- Non-skill dependencies (`tool-pack/workflow-pack/engine-pack/contract-pack`) are surfaced as preflight warnings, or hard-failed with `--strict-deps`
- Source payload uses package-level publish allowlist (`source.include`) and denylist (`source.exclude`) so review artifacts/dev traces are not installed
- `research-harness` is the thin external-project entry skill for Codex / Claude Code / Kimi Code / OpenCode. Its market entry lists `research-team`, `markdown-hygiene` and other skill packs in `depends_on` (auto-installed unless `--no-deps`) and `hep-mcp` as a non-skill dependency (preflight warning, hard failure only with `--strict-deps`); it routes to them when those capabilities are available.
- Skill-packs can opt into installer-managed Python isolation with `runtime.python.mode = "isolated-venv"`
- Opted-in Python skills get a skill-local `.venv`; installs fail closed if venv creation or package install fails
- `--auto-safe` is a narrower copy-install authority for `skill-pack` closures only:
  - requires explicit `--package`
  - rejects `--all` and `--no-deps`
  - requires `install_policy.auto_safe.human_pre_approved: true`
  - requires `source.ref` to be an immutable 40-character git SHA
  - checks the actual checkout, selected Git files and copied bytes against the approved source before activation
  - fails closed if any dependency in the requested closure is not an eligible `skill-pack`
- `--auto-safe` writes install traceability into `.market_install.json` and a deterministic target-root audit file at `.auto_safe_install_audit.json`
- **No package is currently onboarded to `--auto-safe`.** The authority and its
  fail-closed policy live in the code (and are covered by mechanism tests), but no
  catalog entry carries `install_policy.auto_safe` today. Onboarding requires a real
  external publish target — a standalone skills repo whose pinned 40-character SHA
  actually resolves — so that the immutable `source.ref` recorded into
  `.market_install.json` is a truthful origin rather than a fabricated pin. Until
  such a target exists, every skill-pack ships with `source.ref: main` against the
  in-repo source and installs through the normal (copy or symlink) route.

To onboard a package once a real pinned publish target exists, add an
`install_policy.auto_safe.human_pre_approved: true` block to its package file and set
its `source.ref` to the resolvable 40-character SHA, then install with:

```bash
python3 scripts/install_skill.py \
  --platform codex \
  --package <onboarded-skill> \
  --auto-safe
```

`--auto-safe` does not apply to the symlink installer scripts. The Git clone + symlink route remains a separate install surface documented in `docs/SYMLINK_INSTALL.md`.

## Source Publishing Model (planned target)

The copy-installer resolves each skill-pack's payload from a `source` block:
- `source.repo` — the intended standalone publish repo (`nullius/skills`). This
  external repo is **not live yet**; today the installer is driven with
  `--source-root <monorepo>` so it copies from the in-repo `skills/` directory, and
  `source.ref` is `main` (no external SHA is pinned).
- `source.subpath`
- `source.include` / `source.exclude`

Only allowlisted files are installed, which keeps the installation payload minimal
and avoids leaking development/review process files. When a real standalone
`nullius/skills` repo is published (with resolvable pinned SHAs), the same catalog
drives clone-based installs and `--auto-safe` onboarding without further code
changes.

## Python Runtime Isolation (M-15 first slice)

This first slice adds Python-only dependency isolation for selected skill-packs.

- Supported now: installer-managed `.venv` inside the installed skill directory
- Not included in this slice: Node/TS runtime isolation
- Initial rollout:
  - `hep-calc` gets a skill-local `.venv` boundary even with an empty package list

When a skill opts in via `runtime.python`, the installed payload records `python_runtime` in `.market_install.json` and annotates the installed `SKILL.md` with a runtime note pointing agents/users to the skill-local interpreter.

## Notes

- The standalone distribution is not published: no external marketplace or
  mirror is live. Installer/runtime truth follows the checked-in catalog and
  manifest in this monorepo, not any external or private rollout assumption.
- Runtime compatibility SSOT:
  - Checked-in manifest: `meta/compatibility-matrix/ecosystem-manifest.json`, whose
    `components` block is generated from this catalog (`packages/*.json`) — see that
    directory's README for the generator/check workflow.
  - The former GitHub mirror (`https://github.com/autoresearch-lab/autoresearch-meta`, pre-rename) is retired and no longer synced; the checked-in manifest above is the only live copy.

The research-harness payload includes its optional task-brief template under
`assets/`, alongside the standalone helper and task-context reference. Copy
installation tests verify that these linked user materials are actually shipped.
