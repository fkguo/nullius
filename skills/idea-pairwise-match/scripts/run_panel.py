#!/usr/bin/env python3
"""Collect independent judge votes from a cross-family panel for one pairwise
idea match.

Materials directory contract (produced in protocol Steps 1 and 2):

    commitment.json      criteria commitment written by commit_criteria.py
    sources.json         identified primary passages for each side
    card_summary_a.md    deterministic summary of idea card A
    card_summary_b.md    deterministic summary of idea card B
    statement_a.md       anchored advocacy statement for idea A
    statement_b.md       anchored advocacy statement for idea B

The commitment file must validate (hash recomputed from its own criteria).
Each statement must declare the same hash exactly once in its
"criteria_commitment:" field. Every collected vote record is stamped with the commitment
hash and a collection timestamp, which assemble_match.py re-checks.

The statement a judge reads is rebuilt from verified elements. Only
headings that name a committed
criterion or the weaknesses section, argument lines whose anchor reference
cross-matches the side's card evidence, and weakness admissions survive into
the rebuilt text (see load_materials / analyze_statement / reconstruct_
statement). This gives the panel a clean, criteria-organized, anchor-checked
input; it is a signal-quality rebuild for pipeline-authored statements, not a
sandbox against a third-party adversary (see SKILL.md "Scope of the rebuild").

Judge execution:

The panel's family list, runners and CLI model settings come from a
third-party agent roster (an agents.json file, schema version 1;
see "Third-party agent roster" below and in SKILL.md). Runner dispatch:

  native      host-subagent vote injected via --native-vote FILE; run_panel
              never spawns a host subagent itself
  codex       review-swarm launcher (scripts/bin/run_multi_task.py)
  claude-cli  review-swarm launcher (claude/<model> spec)
  opencode    opencode-cli-runner script, invoked directly
  gemini      gemini-cli-runner script, invoked directly
  kimi        kimi-cli-runner script, invoked directly

The directly invoked runner scripts get their strict-model flag whenever the
roster pins a specific model, because those scripts would otherwise retry
with the CLI's own configured default model when the pinned model is
unavailable — and for a multi-provider CLI that default may not even belong
to the seat's model family. Under the strict flag a failing pinned model
makes the seat absent, never silently re-modeled.

Launcher subprocesses run with REVIEW_SWARM_NO_AUTO_CONFIG=1 so that a
project-level review-swarm configuration can never silently alter panel
composition, models, or fallback behavior. Family substitution is never
performed: an unavailable family is recorded absent, not replaced.

Each family gets at most two invocation attempts (initial + one retry on any
failure: nonzero exit, timeout, empty output, unparseable or invalid vote
JSON). After that the family is recorded absent with a reason in
panel_run_report.json. A panel is valid only when votes from at least
MIN_FAMILIES distinct families were collected; otherwise this script exits
nonzero and the match is terminated (assemble_match.py enforces the same
floor independently).

When the roster itself cannot field the cross-family floor (fewer USABLE
families than policy.cross_family_minimum, where usable = declared
available AND the runner's executable present on this machine, per
docs/AGENTS_FILE.md; native always passes, and a --runner override
replaces the roster runner so its family is usable regardless), the
panel degrades to NATIVE
SUBAGENT SEATS per the roster policy when_below_minimum = native_subagents:
the host runs at least the floor's worth of independent subagent instances,
each answering the rendered judge prompt blind, and injects one reply file
per seat with repeated --native-vote flags. Such a panel is stamped
independence = "single_family" (and independent_runners = false) in
panel_run_report.json, and assemble_match.py carries the same record into
the artifact, so a degraded panel can never pass for a cross-family one.

Accept one unambiguous JSON answer, bare or in a single code fence.

Standard library only. Python >= 3.9.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import signal
import time
import unicodedata
from pathlib import Path

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

import commit_criteria  # noqa: E402
import scientific_review  # noqa: E402

MIN_FAMILIES = 3
MAX_ATTEMPTS = 2

# A host-injected vote has no runner metadata identifying the model.
NATIVE_MODEL_UNDECLARED = "host-subagent"

# ---------------------------------------------------------------------------
# Third-party agent roster (agents.json, schema version 1)
# ---------------------------------------------------------------------------
# The roster names the model families a panel can draw on, each family's
# runner and model strings, per-family availability, and the degradation
# policy. Discovery order: an explicit --roster path, then the project-level
# .nullius/agents.json found by walking up from the materials directory
# (bounded by the first ancestor containing .git, per docs/AGENTS_FILE.md),
# then the user-level ~/.nullius/agents.json, then the built-in
# pure-native roster. A missing file is never an error (the next source is
# used); a file that exists but does not parse or validate stops the run
# loudly, because silently skipping a misconfigured roster would change panel
# composition behind the operator's back. Each skill reads the roster with
# its own self-contained parser by design; there is no shared roster library.

ROSTER_VERSION = 1
ROSTER_FILE_RELATIVE = Path(".nullius") / "agents.json"
RUNNER_LABELS = ("native", "codex", "opencode", "kimi", "gemini", "claude-cli")
POLICY_BELOW_MINIMUM = "native_subagents"
INDEPENDENCE_MODES = ("cross_family", "single_family")

# Family labels are lowercase roster keys; the same pattern is enforced on
# reviewer_family by the engine's pairwise_match_v1 schema.
FAMILY_LABEL_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
# Model strings are opaque CLI model names/aliases; the pattern only rejects
# placeholders and shell-hostile junk, not any particular vendor syntax.
MODEL_STRING_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/:-]*$")
MODEL_TIER_KEY_RE = re.compile(r"^[a-z][a-z0-9_-]*$")

# The --runner override lets a caller replace a family's runner with a command
# template. It is intended for tests and custom runners. Left unguarded, a
# caller could point several family seats at the SAME underlying command and
# manufacture a "cross-family" panel from a single model, defeating the whole
# point of MIN_FAMILIES. So a real match refuses when two or more seats resolve
# to the same underlying command. Setting this environment variable to "1"
# opens an explicit escape hatch for tests and single-model dry runs; when it
# is used, the panel run report is stamped independent_runners = false so a
# stub-backed panel is unmistakable to auditors and to the belief layer.
ALLOW_SHARED_RUNNERS_ENV = "IDEA_PAIRWISE_ALLOW_STUB_RUNNERS"

SKILL_DIR = _SCRIPTS_DIR.parent
PROMPTS_DIR = SKILL_DIR / "prompts"
SKILLS_ROOT = SKILL_DIR.parent
DEFAULT_MULTI_TASK = SKILLS_ROOT / "review-swarm" / "scripts" / "bin" / "run_multi_task.py"
DEFAULT_KIMI_RUNNER = SKILLS_ROOT / "kimi-cli-runner" / "scripts" / "run_kimi.sh"
DEFAULT_OPENCODE_RUNNER = SKILLS_ROOT / "opencode-cli-runner" / "scripts" / "run_opencode.sh"
DEFAULT_GEMINI_RUNNER = SKILLS_ROOT / "gemini-cli-runner" / "scripts" / "run_gemini.sh"

# Launcher backend selected by the launcher-backed runner labels; used both to
# build the launcher model spec and to name the --backend-output capture file.
# The opencode, gemini, and kimi seats call their runner scripts DIRECTLY so
# the panel can pass the strict-model flag: those runner scripts would
# otherwise silently retry with the CLI's own default model when the pinned
# model is unavailable, and for a multi-provider CLI that default may not even
# be the same model family. A pinned model that fails must make the seat
# absent, never silently re-model it.
LAUNCHER_BACKENDS = {
    "codex": "codex",
    "claude-cli": "claude",
}
DIRECT_RUNNER_ENV = {
    "kimi": ("IDEA_PAIRWISE_KIMI_RUNNER", DEFAULT_KIMI_RUNNER),
    "opencode": ("IDEA_PAIRWISE_OPENCODE_RUNNER", DEFAULT_OPENCODE_RUNNER),
    "gemini": ("IDEA_PAIRWISE_GEMINI_RUNNER", DEFAULT_GEMINI_RUNNER),
}

# The CLI executable each non-native runner ultimately calls, probed with
# shutil.which for the usable-family check below. docs/AGENTS_FILE.md defines
# a family as USABLE when it is declared available AND its runner's
# executable actually exists on the machine ("native" always passes);
# review-swarm and derivation-verify probe the same binaries in their own
# self-contained resolvers.
RUNNER_BINARIES = {
    "codex": "codex",
    "claude-cli": "claude",
    "opencode": "opencode",
    "gemini": "gemini",
    "kimi": os.environ.get("KIMI_BIN") or "kimi",
}


def runner_executable_exists(runner):
    """Whether the runner's CLI executable is present on this machine. The
    native runner is the host itself and always passes. This roster floor
    probe is separate from preflight of the scripts for a chosen route."""
    if runner == "native":
        return True
    binary = RUNNER_BINARIES.get(runner)
    return bool(binary and shutil.which(binary))


def builtin_roster():
    """Pure-native roster used when no agents.json exists anywhere: the host
    holds the only seat, so a panel can only run as native subagent seats
    (the degraded, single-family form). Cross-family judging requires an
    operator-written roster.

    The seat is labeled "host", not any concrete family name: this script
    cannot verify which model family the host actually is, and recording a
    guessed family would be a false record on a non-claude host. An operator
    who wants the real family named writes a roster file that declares it.
    """
    return {
        "version": ROSTER_VERSION,
        "families": {
            "host": {"runner": "native", "models": {"default": "host-subagent"}},
        },
        "policy": {
            "cross_family_minimum": MIN_FAMILIES,
            "when_below_minimum": POLICY_BELOW_MINIMUM,
        },
    }


def parse_roster(obj, where):
    """Validate a roster object (agents.json schema version 1) and reduce it
    to what the panel consumes:

        {"families": {label: {"runner", "model", "available", "notes"}},
         "cross_family_minimum": int}

    "model" is the family's default model string. Raises PanelError naming
    `where` on any shape problem; a roster that exists must be right.
    """
    if not isinstance(obj, dict):
        raise PanelError("%s: roster must be a JSON object" % where)
    problems = []
    # "_notes" is a documentation-only field an operator may add to their own
    # agents.json (and that the shipped docs/examples/agents.example.json
    # uses); it is accepted and ignored, never consumed.
    unknown = sorted(set(obj) - {"version", "families", "policy", "_notes"})
    if unknown:
        problems.append("unknown top-level keys: %s" % ", ".join(unknown))
    version = obj.get("version")
    # The exact-type check matters: in Python, True == 1 and 1.0 == 1, so a
    # bare equality test would silently accept a malformed version field.
    if isinstance(version, bool) or not isinstance(version, int) or version != ROSTER_VERSION:
        problems.append(
            "version must be the integer %d, got %r" % (ROSTER_VERSION, version)
        )
    families = obj.get("families")
    parsed = {}
    if not isinstance(families, dict) or not families:
        problems.append("families must be a non-empty object")
    else:
        native_labels = []
        # Two configuration contradictions are rejected here, per
        # docs/AGENTS_FILE.md: two families sharing one dedicated
        # (non-native, non-opencode) runner -- one dedicated execution route
        # is one model family, so two labels on it can only mean the same
        # physical family counted twice; the fix is one family with several
        # model tiers, not two families -- and two families sharing the
        # exact same (runner, model) pair regardless of runner kind.
        # opencode is the one exempt runner: it is a multi-provider gateway,
        # so several families legitimately share it with distinct models.
        dedicated_runner_labels = {}
        runner_model_labels = {}
        for label, entry in families.items():
            frame = "families.%s" % label
            if not isinstance(label, str) or not FAMILY_LABEL_RE.fullmatch(label):
                problems.append(
                    "family label %r must match %s" % (label, FAMILY_LABEL_RE.pattern)
                )
                continue
            if not isinstance(entry, dict):
                problems.append("%s must be an object" % frame)
                continue
            unknown_entry = sorted(set(entry) - {"runner", "models", "available", "notes"})
            if unknown_entry:
                problems.append(
                    "%s has unknown keys: %s" % (frame, ", ".join(unknown_entry))
                )
            runner = entry.get("runner")
            if runner not in RUNNER_LABELS:
                problems.append(
                    "%s.runner must be one of %s, got %r"
                    % (frame, ", ".join(RUNNER_LABELS), runner)
                )
            elif runner == "native":
                native_labels.append(label)
            available = entry.get("available", True)
            if not isinstance(available, bool):
                problems.append("%s.available must be a boolean" % frame)
                available = True
            # A family that is declared unavailable can never be invoked, so
            # it may omit its models object (the finalized schema's gemini
            # entry does exactly that); an available family must name at
            # least its default model.
            models = entry.get("models")
            model = None
            if models is None and not available:
                pass
            elif not isinstance(models, dict) or not models:
                problems.append(
                    "%s.models must be a non-empty object (required unless the "
                    "family is declared unavailable)" % frame
                )
            else:
                for key, value in models.items():
                    if not isinstance(key, str) or not MODEL_TIER_KEY_RE.fullmatch(key):
                        problems.append("%s.models has a bad key %r" % (frame, key))
                    value_ok = isinstance(value, str) and MODEL_STRING_RE.fullmatch(value)
                    if not value_ok:
                        problems.append(
                            "%s.models[%r] must be a plain model string "
                            "(pattern %s), got %r"
                            % (frame, key, MODEL_STRING_RE.pattern, value)
                        )
                    # Every tier is tracked for the (runner, model) uniqueness
                    # check below, not only "default": an operator selecting a
                    # non-default tier via --model-spec at invocation time
                    # (see resolve_execution_signature) can hit the same
                    # collision a shared default would, and review-swarm's own
                    # separate parser for this same agents.json contract
                    # already checks every tier, not just default. A value
                    # that failed the string/pattern check just above is
                    # never tracked here: it is already recorded as a
                    # problem, and tracking a non-string value as a dict-key
                    # component would itself raise (dicts and lists are
                    # unhashable). ONE family listing the same model string on
                    # two of its own tiers is legal (a family is one backend;
                    # duplicate tiers cannot double-count it), so each family
                    # is recorded at most once per (runner, model) pair.
                    if value_ok and runner in RUNNER_LABELS and runner != "native":
                        seen_for_pair = runner_model_labels.setdefault((runner, value), [])
                        if label not in seen_for_pair:
                            seen_for_pair.append(label)
                if "default" not in models:
                    problems.append('%s.models must carry a "default" entry' % frame)
                else:
                    model = models["default"]
            if runner in RUNNER_LABELS and runner not in ("native", "opencode"):
                dedicated_runner_labels.setdefault(runner, []).append(label)
            notes = entry.get("notes", "")
            if not isinstance(notes, str):
                problems.append("%s.notes must be a string" % frame)
                notes = ""
            parsed[label] = {
                "runner": runner,
                "model": model,
                "available": available,
                "notes": notes,
            }
        if len(native_labels) > 1:
            problems.append(
                'families %s all declare runner "native"; the host provides '
                "exactly one native seat" % ", ".join(sorted(native_labels))
            )
        for runner, labels in sorted(dedicated_runner_labels.items()):
            if len(labels) > 1:
                problems.append(
                    "families %s all declare the dedicated runner %r; one "
                    "dedicated execution route is one model family -- merge "
                    "them into one family with several model tiers instead "
                    "of two families" % (sorted(labels), runner)
                )
        for (runner, model), labels in sorted(runner_model_labels.items()):
            if len(labels) > 1:
                problems.append(
                    "families %s declare the identical (runner, model) pair "
                    "(%s, %s); two family labels resolving to the exact same "
                    "call are one physical family counted twice"
                    % (sorted(labels), runner, model)
                )
    policy = obj.get("policy", {})
    minimum = MIN_FAMILIES
    if not isinstance(policy, dict):
        problems.append("policy must be an object")
    else:
        unknown_policy = sorted(
            set(policy) - {"cross_family_minimum", "when_below_minimum"}
        )
        if unknown_policy:
            problems.append("policy has unknown keys: %s" % ", ".join(unknown_policy))
        raw_minimum = policy.get("cross_family_minimum", MIN_FAMILIES)
        if isinstance(raw_minimum, bool) or not isinstance(raw_minimum, int):
            problems.append("policy.cross_family_minimum must be an integer")
        elif raw_minimum < MIN_FAMILIES:
            problems.append(
                "policy.cross_family_minimum is %d; the protocol floor is %d "
                "and a roster cannot lower it" % (raw_minimum, MIN_FAMILIES)
            )
        else:
            minimum = raw_minimum
        below = policy.get("when_below_minimum", POLICY_BELOW_MINIMUM)
        if below != POLICY_BELOW_MINIMUM:
            problems.append(
                "policy.when_below_minimum must be %r, got %r"
                % (POLICY_BELOW_MINIMUM, below)
            )
    if problems:
        raise PanelError("%s: %s" % (where, "; ".join(problems)))
    return {"families": parsed, "cross_family_minimum": minimum}


def load_roster_file(path):
    path = Path(path)
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise PanelError("cannot read roster %s: %s" % (path, exc))
    try:
        obj = json.loads(text)
    except json.JSONDecodeError as exc:
        raise PanelError("roster %s is not valid JSON: %s" % (path, exc))
    return parse_roster(obj, str(path))


def find_project_roster(start_dir):
    """Return <project>/.nullius/agents.json for the project containing
    start_dir, where the project root is the first ancestor containing .git
    (a .git FILE, as in a linked worktree, counts too) — the definition
    docs/AGENTS_FILE.md gives, and the same logic review-swarm's discovery
    uses. The walk starts from the materials directory so the roster follows
    the campaign the materials belong to, but only the project root is
    consulted. The previous unbounded walk treated ANY ancestor's
    .nullius/agents.json as project-level; in particular, a walk passing
    through $HOME reported the user-level ~/.nullius/agents.json as
    source="project". Returns None when start_dir is not inside any git
    project, or the project carries no roster file; the user-level roster
    then applies in its normal place in the discovery order.

    One edge is resolved a level up, in resolve_roster: if $HOME is itself
    a git repository (a dotfiles repo with ~/.git) and the walk lands
    exactly on ~/.nullius/agents.json, that file IS the user-level roster
    and is reported as source="user", not "project"."""
    current = Path(start_dir).resolve()
    for ancestor in [current] + list(current.parents):
        if (ancestor / ".git").exists():
            candidate = ancestor / ROSTER_FILE_RELATIVE
            return candidate if candidate.is_file() else None
    return None


def resolve_roster(explicit_path, start_dir, home=None):
    """Resolve the agent roster and return (roster, source, path).

    source is one of "explicit", "project", "user", "builtin"; path is the
    file used, or None for the built-in roster. An explicit path must exist;
    for the two discovered locations a missing file just falls through.

    When the .git-bounded project walk lands on the very same physical file
    as the user-level roster -- a $HOME that is itself a git repository (a
    dotfiles repo with ~/.git) contains ~/.nullius/agents.json inside its
    own tree -- the file is reported as source="user": the user-level
    roster is machine-local configuration (which CLIs this machine has,
    their model strings) whatever repository happens to contain $HOME, and
    normally is not even tracked. The identity check is by file (samefile),
    so a symlink alias of the same file cannot re-earn the project label.
    """
    if explicit_path is not None:
        return load_roster_file(explicit_path), "explicit", Path(explicit_path)
    project = find_project_roster(start_dir)
    if project is not None:
        # The identity probe consults the LOWER-priority user path only to
        # decide the label, so no failure in it may break a valid project
        # resolution: an unresolvable home directory (Path.home raises
        # RuntimeError) or a probe that cannot stat (OSError from samefile
        # or the filesystem) simply means "not the user file". Only the
        # probe is guarded; loading the roster stays outside the guard, so
        # a file that IS the user roster but fails to parse still stops
        # the run loudly.
        user_roster = None
        same_as_user = False
        try:
            user = Path(home) if home is not None else Path.home()
            user_roster = user / ROSTER_FILE_RELATIVE
            same_as_user = user_roster.is_file() and os.path.samefile(
                project, user_roster
            )
        except (OSError, RuntimeError):
            same_as_user = False
        if same_as_user:
            return load_roster_file(user_roster), "user", user_roster
        return load_roster_file(project), "project", project
    user = Path(home) if home is not None else Path.home()
    user_roster = user / ROSTER_FILE_RELATIVE
    if user_roster.is_file():
        return load_roster_file(user_roster), "user", user_roster
    return parse_roster(builtin_roster(), "built-in roster"), "builtin", None


def native_family_of(roster):
    """Return the label of the roster's native-runner family, or None."""
    for label, entry in roster["families"].items():
        if entry["runner"] == "native":
            return label
    return None


def launcher_model_spec(runner, model):
    """Model spec handed to the review-swarm launcher for one CLI seat.
    A model of "default" delegates to the CLI's own configured default."""
    if runner in LAUNCHER_BACKENDS:
        return "%s/%s" % (LAUNCHER_BACKENDS[runner], model)
    raise PanelError("runner %r takes no launcher model spec" % runner)


def direct_runner_path(runner):
    """Path of a directly invoked runner script, with its env override."""
    env_name, default_path = DIRECT_RUNNER_ENV[runner]
    return Path(os.environ.get(env_name, default_path))


def launcher_runner_path(runner):
    backend = LAUNCHER_BACKENDS[runner]
    return SKILLS_ROOT / (backend + "-cli-runner") / "scripts" / ("run_%s.sh" % backend)


def runner_files(runner, multi_task):
    """Check the exact sibling files used by the bundled routes.

    Explicit replacement scripts own their own internal dependencies.
    """
    if runner in LAUNCHER_BACKENDS:
        if multi_task.resolve() != DEFAULT_MULTI_TASK.resolve():
            return [multi_task]
        entries = [multi_task, launcher_runner_path(runner)]
    else:
        entry = direct_runner_path(runner)
        if entry.resolve() != DIRECT_RUNNER_ENV[runner][1].resolve():
            return [entry]
        entries = [entry]

    declaration = _SCRIPTS_DIR / "runner_requirements.json"
    try:
        requirements = json.loads(declaration.read_text(encoding="utf-8"))
        paths = [
            SKILLS_ROOT / package / name
            for package in requirements["runners"][runner]
            for name in requirements["packages"][package]
        ]
        if not all(entry in paths for entry in entries):
            raise ValueError("missing runner entry")
    except (KeyError, ValueError, TypeError) as exc:
        raise PanelError("invalid dependencies for %s in %s" % (runner, declaration)) from exc
    return paths


def check_runners(roster, families, overrides, multi_task, *, preview=False):
    """Inspect the whole requested dispatch set before starting even one seat."""
    errors = []
    for family in families:
        entry = roster["families"][family]
        runner = entry["runner"]
        label = "%s (%s)" % (family, runner)
        if not entry["available"]:
            if preview:
                print("%s: %s" % (label, _unavailable_reason(entry)))
            continue
        if family in overrides:
            try:
                command = shlex.split(overrides[family])
            except ValueError as exc:
                raise PanelError("invalid --runner for %s: %s" % (family, exc)) from exc
            if not command or not shutil.which(command[0]):
                errors.append("%s: --runner executable not found" % label)
            elif preview:
                print("%s: custom executable %s" % (label, command[0]))
            continue
        if runner == "native":
            if preview:
                print("%s: host-injected votes, no external dependencies" % label)
            continue
        binary = RUNNER_BINARIES[runner]
        executable = shutil.which(binary)
        files = runner_files(runner, multi_task)
        if not executable:
            errors.append("%s: executable %s not on PATH" % (label, binary))
        missing = [str(path) for path in files if not path.is_file() or not os.access(path, os.R_OK)]
        if missing:
            errors.append("%s: missing or unreadable: %s" % (label, ", ".join(missing)))
        if preview and executable and not missing:
            print("%s: %s, %s" % (label, executable, ", ".join(map(str, files))))
    if errors:
        raise PanelError("runner preflight failed before dispatch:\n" + "\n".join(errors))


VOTE_VALUES = ("a", "b", "tie")
ANCHOR_TYPES = ("literature", "computation")
# Reserved by the engine for seeds with no supplied source.
PLACEHOLDER_EVIDENCE_URI = "https://example.org/reference"

# All seats echo the digest. A runner can return an earlier answer just
# as a host can accidentally supply an old reply file.
PROMPT_BINDING_TEMPLATE = (
    "\n---\n\nPrompt binding. Copy this field verbatim into your JSON reply.\n"
    '"judge_prompt_sha256": "%s"\n'
)

REQUIRED_MATERIALS = {
    "commitment": "commitment.json",
    "card_summary_a": "card_summary_a.md",
    "card_summary_b": "card_summary_b.md",
    "statement_a": "statement_a.md",
    "statement_b": "statement_b.md",
    "sources": "sources.json",
}

STATEMENT_FIELD_RE = re.compile(
    r"^(?:[-*+]\s+)?[*_`]*(criteria_commitment|idea_node_id)[*_`]*\s*[:：](?:[*_`]+(?=\s))?\s*(.*)$",
    re.IGNORECASE,
)
FENCE_RE = re.compile(r"(?P<fence>`{3,}|~{3,})\s*(?:json)?\s*(?P<body>\{.*\})\s*(?P<end>`+|~+)",
                      re.DOTALL | re.IGNORECASE)
DEFAULT_WORD_CAP = 600

# An anchored argument line ends with a tag naming one of the allowed anchor
# kinds and a reference: "[anchor: literature -> ref]" or
# "[anchor: computation -> ref]". A trailing tag may wrap onto its own line.
# Parse it independently of anything the judge reports.
#
# The reference must look like a URI or an artifact path, not an arbitrary
# scrap of text: it either carries a scheme ("something://" or "something:")
# or is a slash-bearing path. This rejects a tag whose "reference" is a stray
# word or punctuation, which could not correspond to a real card evidence
# entry anyway. Cross-matching against the card's evidence set (below) is the
# binding check; this pattern only screens the tag's surface shape.
ANCHOR_REF_RE = re.compile(r"^(?:[A-Za-z][A-Za-z0-9+.-]*:\S+|\S*/\S+)$")
ANCHOR_TAG_RE = re.compile(
    r"[\[［]\s*anchor\s*[:：]\s*(literature|computation)\s*(?:->|→)\s*([^\]］]+?)\s*[\]］]\s*[.。]?$",
    re.IGNORECASE,
)

# Only ATX headings ("# ...", "## ...") are recognized as structure. A heading
# is kept in the rebuilt statement only when its normalized text names a
# committed criterion (see reconstruct_statement) or the mandated weaknesses
# section; every other heading is dropped rather than passed through. There is
# no blacklist of forbidden heading text: the statement the judge reads is
# assembled from verified elements only, so a heading that matches nothing
# simply never appears, whatever encoding variant it was written in.
WEAKNESS_HEADING = "honest weaknesses"
HEADING_LINE_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")


class PanelError(RuntimeError):
    """Raised for contract violations that must stop the panel."""


# ---------------------------------------------------------------------------
# Materials
# ---------------------------------------------------------------------------

def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def load_materials(materials_dir, word_cap=DEFAULT_WORD_CAP):
    """Load and verify the materials files; return a dict of texts plus
    the parsed commitment. Raises PanelError on any contract violation.

    The two advocacy statements are hash-bound to the commitment and then
    REBUILT from verified elements before this function returns: the text
    stored under "statement_a"/"statement_b" is the rebuilt statement, which is
    what render_judge_prompt substitutes into the judge prompt. The author's
    original free prose is never passed to a judge verbatim; only headings that
    name a committed criterion or the weaknesses section, argument lines whose
    anchor reference cross-matches the side's card evidence, and weakness
    admissions survive into the rebuilt text. The count of unanchored argument
    lines dropped per side is stored under "_discarded_a"/"_discarded_b" for
    later reconciliation against the judges' self-reported counts.
    """
    materials_dir = Path(materials_dir)
    texts = {"_materials_sha256": {}, "_anchors": set()}
    for label, name in REQUIRED_MATERIALS.items():
        path = materials_dir / name
        if not path.is_file():
            raise PanelError("materials file missing: %s" % path)
        data = path.read_bytes()
        texts["_materials_sha256"][label] = sha256(data)
        texts[label] = data.decode("utf-8")

    try:
        commitment = json.loads(texts["commitment"])
    except json.JSONDecodeError as exc:
        raise PanelError("commitment.json is not valid JSON: %s" % exc)
    problems = commit_criteria.validate_commitment(commitment)
    if problems:
        raise PanelError(
            "commitment.json failed validation: " + "; ".join(problems)
        )

    criteria = commitment["criteria"]
    supported = {}
    for label in ("statement_a", "statement_b"):
        declared = statement_hash_line(texts[label])
        if declared is None:
            raise PanelError(
                "%s must declare 'criteria_commitment: sha256:...' exactly once; "
                "statements must be drafted after (and against) the commitment"
                % REQUIRED_MATERIALS[label]
            )
        if declared != commitment["commitment_hash"]:
            raise PanelError(
                "%s declares %s but the commitment file has %s; refusing to "
                "run a panel over mismatched materials"
                % (REQUIRED_MATERIALS[label], declared, commitment["commitment_hash"])
            )
        # The set of anchor references the statement is allowed to use is the
        # side's own card evidence, taken from the deterministically rendered
        # card summary. An argument line whose reference is not in this set is
        # unanchored as far as the panel is concerned, and is dropped.
        summary_label = "card_summary_" + label[-1]
        card_ids = re.findall(r"^node_id:[ \t]*(\S+)[ \t]*\r?$", texts[summary_label], re.M)
        if card_ids != [statement_node_line(texts[label])]:
            raise PanelError("%s and %s must name the same node" % (summary_label, label))
        states = re.findall(r"^status:[ \t]*(.*)$", texts[summary_label], re.M)
        if len(states) > 1 or any(state.strip() in INELIGIBLE_STATES for state in states):
            raise PanelError("%s has an ineligible or ambiguous status" % summary_label)
        for campaign in re.findall(r"^campaign_id:[ \t]*(\S+)[ \t]*\r?$", texts[summary_label], re.M):
            if texts.setdefault("_campaign_id", campaign) != campaign:
                raise PanelError("idea nodes come from different campaigns")
        allowed_evidence = card_summary_evidence(texts[summary_label])
        # Rebuild the statement from verified elements BEFORE it is ever
        # substituted into the judge prompt. A statement that yields no anchored
        # argument, or overflows the word cap, stops the match here with no
        # judge run, exactly like a hash mismatch.
        rebuilt, discarded, anchors, supported[label[-1]] = verify_statement_contract(
            label, texts[label], criteria, allowed_evidence, word_cap
        )
        texts[label] = rebuilt
        texts["_discarded_" + label[-1]] = discarded
        texts["_anchors"].update(anchors)

    try:
        sources = scientific_review.read_sources(texts["sources"])
    except ValueError as exc:
        raise PanelError("invalid sources.json: %s" % exc) from exc
    texts["_review"] = {"sources": sources, "criteria": criteria,
                        "anchors": texts["_anchors"], "supported": supported}
    return texts, commitment


def _statement_field(text, field):
    """Allow a title and Markdown decoration. Never select among competing declarations."""
    values = [
        match[2].strip()
        for line in text.lstrip("\ufeff").splitlines()
        if (match := STATEMENT_FIELD_RE.fullmatch(line.strip())) and match[1].lower() == field
    ]
    if len(values) != 1 or not values[0]:
        return None
    decorated = re.fullmatch(r"([*_`]+)(\S+?)\1", values[0])
    return decorated[2] if decorated else values[0]


def statement_hash_line(text):
    value = _statement_field(text, "criteria_commitment")
    return value if value and commit_criteria.HASH_RE.fullmatch(value) else None


def statement_node_line(text):
    return _statement_field(text, "idea_node_id")


def card_summary_evidence(summary_text):
    """Return (support type, reference) pairs from rendered claim suffixes.

    render_card_summary emits each claim as
    "N. text [support: type; evidence: uri1, uri2]"; the evidence URIs come
    verbatim from the card's evidence_uris. Pulling them back out here gives
    the exact set of references a statement for this side is permitted to
    anchor to, without threading the raw card JSON through load_materials.
    """
    evidence = set()
    for line in summary_text.splitlines():
        match = re.fullmatch(
            r"\d+\. .* \[support: (literature|computation); evidence: ([^\]]*)\]", line
        )
        if not match:
            continue
        # The renderer separates entries with comma-space. A URI may
        # contain a literal comma, which does not split that reference.
        for ref in match.group(2).split(", "):
            ref = ref.strip()
            if ref and ref != PLACEHOLDER_EVIDENCE_URI:
                evidence.add((match.group(1), ref))
    return evidence


def analyze_statement(text, criteria, allowed_evidence):
    """Parse a statement into a controlled structure the judge prompt is
    rebuilt from, trusting nothing the author or a judge reports.

    Normalize headings alone. Compatibility normalization of scientific
    prose or identifiers could turn a superscript into an ordinary digit.
    Only the following elements are admitted:

      - a heading whose normalized text names a committed criterion or the
        "Honest weaknesses" section (ATX headings only);
      - under a criterion heading, an argument line ending in a valid anchor
        tag whose reference cross-matches the side's card evidence set;
      - under the weaknesses heading, each non-empty line, kept as a weakness
        item.

    Everything else -- headings that name nothing committed, argument lines
    with a missing/malformed/unmatched anchor, stray prose outside any section
    -- is discarded. There is no blacklist: content the judge should not see is
    simply never rebuilt.

    Returns a dict with:
      criteria_sections   ordered list of (criterion, [anchored-arg dicts]),
                          one per committed criterion, in committed order
      weaknesses          list of weakness item strings, in order
      unanchored_arguments   argument lines dropped for want of a valid,
                          card-matched anchor (counted, not passed through)

    Each anchored-arg dict is {"text", "anchor_type", "anchor_ref"} where
    "text" is the argument prose with its anchor tag stripped, so the rebuilt
    line is reassembled from parts rather than echoed. The word cap is checked
    by the caller against the actual rebuilt text, not estimated here.
    """
    criteria_lookup = {commit_criteria.rubric_label(c): c for c in criteria}
    sections = {c: [] for c in criteria}
    weaknesses = []
    unanchored = []
    current = None  # a committed criterion, WEAKNESS_HEADING, or None
    lines = text.splitlines()
    consumed = -1
    for i, raw_line in enumerate(lines):
        if i == consumed:
            continue
        stripped = raw_line.strip()
        if not stripped:
            continue
        heading = HEADING_LINE_RE.match(unicodedata.normalize("NFKC", stripped))
        if heading:
            title = re.sub(r"^\d+[.)]\s+", "", heading.group(2)).strip(" *_`:")
            title = commit_criteria.rubric_label(title)
            if title in criteria_lookup:
                current = criteria_lookup[title]
            elif title == WEAKNESS_HEADING:
                current = WEAKNESS_HEADING
            else:
                # A heading that names nothing committed opens no section; any
                # lines beneath it fall outside every section and are dropped.
                current = None
            continue
        # Protocol scaffolding lines are neither arguments nor weaknesses.
        if STATEMENT_FIELD_RE.fullmatch(stripped.lstrip("\ufeff")):
            continue
        if current == WEAKNESS_HEADING:
            weaknesses.append(stripped)
            continue
        # The single sanctioned "nothing to say here" line is not a claim.
        if stripped == "No anchored argument under this criterion.":
            continue
        if current is None:
            # Prose outside every committed section: dropped, and counted as an
            # unanchored argument line so the drop is visible in the report.
            unanchored.append(stripped)
            continue
        # Only fold an adjacent tag into this claim. Never collect a whole
        # paragraph under a single source or cross a blank line or heading.
        if i + 1 < len(lines) and ANCHOR_TAG_RE.fullmatch(lines[i + 1].strip()):
            stripped += " " + lines[i + 1].strip()
            consumed = i + 1
        parsed = parse_anchored_line(stripped, allowed_evidence)
        if parsed is None:
            unanchored.append(stripped)
        else:
            sections[current].append(parsed)

    criteria_sections = [(c, sections[c]) for c in criteria]
    return {
        "criteria_sections": criteria_sections,
        "weaknesses": weaknesses,
        "unanchored_arguments": unanchored,
    }


def parse_anchored_line(stripped, allowed_evidence):
    """Return {"text", "anchor_type", "anchor_ref"} for a valid anchored
    argument line, or None when the line has no anchor tag, a malformed
    reference, or a reference the side's card does not carry.

    The reference must look like a URI/artifact path AND appear verbatim in
    allowed_evidence; a well-formed tag pointing at a reference the card never
    declared is treated as unanchored (the statement_prompt.md requirement that
    the reference be a card evidence entry, now enforced, not just requested).
    """
    match = ANCHOR_TAG_RE.search(stripped)
    if not match:
        return None
    anchor_type = match.group(1).lower()
    anchor_ref = match.group(2).strip()
    if anchor_ref == PLACEHOLDER_EVIDENCE_URI or not ANCHOR_REF_RE.match(anchor_ref):
        return None
    if (anchor_type, anchor_ref) not in allowed_evidence:
        return None
    body = stripped[: match.start()].rstrip()
    if not body or re.search(r"[\[［]\s*anchor\s*[:：]", body, re.I):
        return None
    return {"text": body, "anchor_type": anchor_type, "anchor_ref": anchor_ref}


def reconstruct_statement(label, node_id, commitment_hash, analysis):
    """Rebuild the statement a judge sees from the controlled structure in
    analysis. Every line is emitted from verified parts, in committed-criterion
    order, so the judge's view contains nothing the parser did not validate.
    """
    lines = [
        "criteria_commitment: %s" % commitment_hash,
        "idea_node_id: %s" % node_id,
        "",
        "# Advocacy statement: Idea %s" % label[-1].upper(),
        "",
    ]
    for criterion, args in analysis["criteria_sections"]:
        lines.append("## %s" % criterion)
        lines.append("")
        if args:
            for arg in args:
                lines.append(
                    "%s [anchor: %s -> %s]"
                    % (arg["text"], arg["anchor_type"], arg["anchor_ref"])
                )
        else:
            lines.append("No anchored argument under this criterion.")
        lines.append("")
    lines.append("## Honest weaknesses")
    lines.append("")
    if analysis["weaknesses"]:
        for item in analysis["weaknesses"]:
            lines.append("- %s" % item)
    else:
        lines.append("- None stated.")
    lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def verify_statement_contract(label, text, criteria, allowed_evidence, word_cap):
    """Rebuild the statement from verified elements and enforce the two
    remaining hard limits on the rebuilt result. Refuses (raises PanelError)
    when the rebuilt statement overflows the word cap or holds no anchored
    argument at all, so such a statement never reaches a judge.

    Return the rebuilt text, discard count and exactly the typed anchors
    retained in arguments. A card-only citation or a tag in a discarded
    line or weakness cannot authorize a judge's argument.

    Rejection is the default at the element level: anything not validated is
    dropped during the rebuild rather than passed through. The word cap and the
    at-least-one-anchor floor are the only conditions that stop the whole
    match, because a rebuilt statement that is empty of anchored merit, or
    over-long, cannot serve as advocacy under the committed criteria.
    """
    name = REQUIRED_MATERIALS[label]
    node_id = statement_node_line(text)
    if node_id is None:
        raise PanelError(
            "%s does not carry an 'idea_node_id:' line; the statement cannot be "
            "bound to an idea node" % name
        )
    analysis = analyze_statement(text, criteria, allowed_evidence)
    anchors = {
        (arg["anchor_type"], arg["anchor_ref"])
        for _, args in analysis["criteria_sections"] for arg in args
    }
    if not anchors:
        raise PanelError(
            "%s has no anchored argument line that matches the card's evidence "
            "('... [anchor: literature -> ref]' or "
            "'... [anchor: computation -> ref]', ref taken from the card); a "
            "statement with zero card-anchored merit claims cannot enter the "
            "panel" % name
        )
    hash_line = statement_hash_line(text)
    rebuilt = reconstruct_statement(label, node_id, hash_line, analysis)
    # The cap is checked against the rebuilt text the judge actually reads, not
    # the author's original, so padding that gets dropped in the rebuild does
    # not count and content that survives does.
    rebuilt_words = len(rebuilt.split())
    if rebuilt_words > word_cap:
        raise PanelError(
            "%s rebuilds to %d words, over the %d-word cap; an over-length "
            "statement is refused before any judge runs"
            % (name, rebuilt_words, word_cap)
        )
    supported = {key for key, arguments in analysis["criteria_sections"] if arguments}
    return rebuilt, len(analysis["unanchored_arguments"]), anchors, supported


# ---------------------------------------------------------------------------
# Prompt rendering
# ---------------------------------------------------------------------------

def fill_template(template, replacements):
    # Single pass over the template: a substituted value is never rescanned, so
    # a placeholder token embedded inside a value -- e.g. a reconstructed
    # advocacy line that carries the literal {{STATEMENT_B}} -- is left intact
    # rather than re-expanded into the other side's content. The leftover check
    # then rejects the match, exactly as for any other unfilled placeholder.
    def _sub(match):
        return replacements.get(match.group(1), match.group(0))

    filled = re.sub(r"\{\{([A-Z_]+)\}\}", _sub, template)
    leftover = re.search(r"\{\{[A-Z_]+\}\}", filled)
    if leftover:
        raise PanelError("unfilled template placeholder: %s" % leftover.group(0))
    return filled


def render_judge_prompt(texts, commitment):
    template = (PROMPTS_DIR / "judge_prompt.md").read_text(encoding="utf-8")
    return fill_template(
        template,
        {
            "COMMITMENT_HASH": commitment["commitment_hash"],
            "COMMITMENT_JSON": json.dumps(commitment, ensure_ascii=False, indent=2),
            "RUBRIC": json.dumps(commit_criteria.standard(commitment["criteria"], commitment.get("same_goal")), ensure_ascii=False, indent=2),
            "SOURCES": texts["sources"].strip(),
            "CARD_SUMMARY_A": texts["card_summary_a"].strip(),
            "CARD_SUMMARY_B": texts["card_summary_b"].strip(),
            "STATEMENT_A": texts["statement_a"].strip(),
            "STATEMENT_B": texts["statement_b"].strip(),
        },
    )


def judge_prompt_sha256_of(body_text, system_text=None):
    """The digest recorded as judge_prompt_sha256 in the panel report,
    embedded in the on-disk binding block, and echoed by every reply.

    It covers the three code-and-materials inputs a judge's answer depends
    on: the rendered judge-prompt BODY (materials + judge_prompt.md
    template), the judge SYSTEM prompt read from the skill's prompts/
    template (every seat answers under it), and the prompt binding-block
    TEMPLATE (the rendered block embeds this very digest, so its constant
    wording is the part a hash can cover without self-reference). A digest
    over the body alone left the other two out: a code upgrade changing the
    system prompt or the binding-block wording kept old replies echo-valid
    against text the judge never saw.

    Each part is hashed separately and the three digests are hashed
    together (fixed-length pieces, so no concatenation ambiguity between
    parts). assemble_match.py recomputes this same digest from the current
    materials plus the repository's templates via this same function, which
    is what keeps collection and assembly in lockstep.

    system_text lets the panel run pass the exact system-prompt text it is
    about to hand the judges (read once, hashed and written as the same
    bytes); when omitted, the current prompts/ template is read -- the
    assembly path, where "the repository's current template" is precisely
    the comparison intended."""
    if system_text is None:
        system_text = (PROMPTS_DIR / "judge_system.md").read_text(encoding="utf-8")
    digest = hashlib.sha256()
    for part in (body_text, system_text, PROMPT_BINDING_TEMPLATE):
        digest.update(hashlib.sha256(part.encode("utf-8")).digest())
    return "sha256:" + digest.hexdigest()


INELIGIBLE_STATES = ("archived", "waiting_activation", "admission_blocked", "parked")


def panel_card(label, card_json_text):
    """Read a node.get response, a stored node, or a standalone comparison card."""
    try:
        node = json.loads(card_json_text, object_pairs_hook=scientific_review.unique_fields)
    except ValueError as exc:
        raise PanelError("invalid idea card JSON for %s: %s" % (label, exc))
    if isinstance(node, dict) and "jsonrpc" in node:
        if node["jsonrpc"] != "2.0" or "error" in node or "result" not in node:
            raise PanelError("expected a successful node.get response for %s" % label)
        node = node["result"]
    if (not isinstance(node, dict) or not isinstance(node.get("node_id"), str)
            or not re.fullmatch(r"\S+", node["node_id"])):
        raise PanelError("idea card for %s has no node_id" % label)
    audit = node.get("grounding_audit")
    if audit is not None and (not isinstance(audit, dict)
                              or audit.get("status") != "pass" or audit.get("failures") != []):
        raise PanelError("idea card for %s has unresolved grounding failures" % label)
    if ("lifecycle_state" in node and node["lifecycle_state"] not in (
        "candidate", "admission_review", "admitted", "needs_refresh",
    )) or node.get("status") in INELIGIBLE_STATES:
        raise PanelError("idea card for %s is archived, blocked or parked" % label)
    source = node.get("idea_card", node)
    claims = source.get("claims") if isinstance(source, dict) else None
    if not isinstance(claims, list) or not claims:
        raise PanelError("idea card for %s has no claims" % label)
    if "idea_card" in node:
        # Keep the judge's input symmetric. Exclude model, operator, posterior
        # and rankings from the advocacy request as well as the summary.
        draft = node.get("rationale_draft", {})
        if not isinstance(draft, dict):
            raise PanelError("invalid rationale_draft for %s" % label)
        card = {
            "node_id": node["node_id"],
            "title": draft.get("title", ""),
            "gist": source.get("thesis_statement", ""),
            "status": node.get("lifecycle_state", ""),
            "claims": [],
        }
        for field in ("campaign_id", "revision"):
            if field in node:
                card[field] = node[field]
        for claim in claims:
            if not isinstance(claim, dict) or claim.get("support_type") == "computation":
                raise PanelError("invalid engine claim for %s" % label)
            item = dict(claim)
            item["claim"] = item.pop("claim_text", None)
            if item.get("support_type") == "calculation":
                item["support_type"] = "computation"
            card["claims"].append(item)
    else:
        card = node
    for item in card["claims"]:
        if (not isinstance(item, dict) or not isinstance(item.get("claim"), str)
                or not item["claim"].strip() or not isinstance(item.get("support_type"), str)
                or not isinstance(item.get("evidence_uris"), list)
                or any(not isinstance(uri, str) or not uri or re.search(r"\s", uri)
                       for uri in item["evidence_uris"])):
            raise PanelError("invalid claim text or evidence for %s" % label)
        item["evidence_uris"] = [
            ref for ref in item["evidence_uris"] if ref != PLACEHOLDER_EVIDENCE_URI
        ]
    if "campaign_id" in card and (
        not isinstance(card["campaign_id"], str) or not re.fullmatch(r"\S+", card["campaign_id"])
    ):
        raise PanelError("invalid campaign_id for %s" % label)
    if not any(usable_claim(item) for item in card["claims"]):
        raise PanelError("idea card for %s has no usable literature or computation evidence" % label)
    # Use the same limited fields for standalone cards and campaign nodes.
    # Resource estimates remain in the source record for the researcher.
    public = {key: card[key] for key in (
        "campaign_id", "node_id", "revision", "title", "gist", "status"
    ) if key in card}
    public["claims"] = [
        {key: item[key] for key in ("claim", "support_type", "evidence_uris", "verification_status")
         if key in item}
        for item in card["claims"]
    ]
    return public


def usable_claim(claim):
    return (claim["support_type"] in ANCHOR_TYPES and bool(claim["evidence_uris"])
            and claim.get("verification_status") != "falsified")


def render_statement_prompt(label, card_json_text, commitment, word_cap):
    template = (PROMPTS_DIR / "statement_prompt.md").read_text(encoding="utf-8")
    card = panel_card(label, card_json_text)
    return fill_template(
        template,
        {
            "IDEA_LABEL": label.upper(),
            "RUBRIC": json.dumps(commit_criteria.standard(commitment["criteria"], commitment.get("same_goal")), ensure_ascii=False, indent=2),
            "COMMITMENT_HASH": commitment["commitment_hash"],
            "COMMITMENT_JSON": json.dumps(commitment, ensure_ascii=False, indent=2),
            "IDEA_CARD_JSON": json.dumps(card, ensure_ascii=False, indent=2),
            "NODE_ID": card["node_id"],
            "WORD_CAP": str(word_cap),
        },
    )


def render_card_summary(label, card_json_text):
    """Deterministic card summary: same template for both sides, no model
    involvement, so the panel's card views are symmetric by construction."""
    card = panel_card(label, card_json_text)

    def line(value):
        return " ".join(str(value).splitlines())

    lines = [
        "# Idea card summary: Idea %s" % label.upper(),
        "",
        "node_id: %s" % line(card["node_id"]),
        *("%s: %s" % (key, line(card[key])) for key in ("campaign_id", "revision") if key in card),
        "title: %s" % line(card.get("title", "")),
        "status: %s" % line(card.get("status", "")),
        "",
        "gist: %s" % line(card.get("gist", "")),
        "",
        "claims:",
    ]
    for index, claim in enumerate(card["claims"], start=1):
        text = line(claim["claim"])
        if "verification_status" in claim:
            text += " [verification: %s]" % line(claim["verification_status"])
        support = line(claim["support_type"])
        uris = claim["evidence_uris"]
        if not usable_claim(claim):
            lines.append("Context only: %s [%s, %s]" % (text, support, ", ".join(uris)))
            continue
        lines.append(
            "%d. %s [support: %s; evidence: %s]"
            % (index, text, support, ", ".join(uris))
        )
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Vote parsing and validation
# ---------------------------------------------------------------------------

def extract_json_object(text):
    """Reject competing blocks, duplicate fields and narrative corrections."""
    stripped = text.strip()
    block = FENCE_RE.fullmatch(stripped)
    if block and not block["end"].startswith(block["fence"]):
        return None
    try:
        obj = json.loads(block["body"] if block else stripped,
                         object_pairs_hook=scientific_review.unique_fields)
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


def validate_vote_payload(obj, review):
    """Structurally validate a judge's vote JSON. Returns problem strings."""
    errors = []
    if not isinstance(obj, dict):
        return ["vote payload is not a JSON object"]
    anchors = review["anchors"]
    errors.extend(scientific_review.check_assessment(obj, review["criteria"], review["sources"], review["supported"]))
    vote = obj.get("vote")
    if not isinstance(vote, str) or vote not in VOTE_VALUES:
        errors.append("vote must be one of %s, got %r" % (", ".join(VOTE_VALUES), vote))
    arguments = obj.get("anchored_arguments")
    if not isinstance(arguments, list):
        errors.append("anchored_arguments must be an array")
    elif vote in ("a", "b") and not arguments:
        errors.append("a non-tie vote requires at least one anchored argument")
    else:
        for index, entry in enumerate(arguments):
            if not isinstance(entry, dict):
                errors.append("anchored_arguments[%d] is not an object" % index)
                continue
            if set(entry) != {"argument", "anchor_type", "anchor_ref"}:
                errors.append("unexpected argument fields")
            for key in ("argument", "anchor_type", "anchor_ref"):
                value = entry.get(key)
                if not scientific_review.has_content(value):
                    errors.append(
                        "anchored_arguments[%d].%s must be a non-empty string"
                        % (index, key)
                    )
            anchor_type = entry.get("anchor_type")
            if isinstance(anchor_type, str) and anchor_type not in ANCHOR_TYPES:
                errors.append(
                    "anchored_arguments[%d].anchor_type must be one of %s, got %r"
                    % (index, ", ".join(ANCHOR_TYPES), anchor_type)
                )
            ref = entry.get("anchor_ref")
            if isinstance(anchor_type, str) and isinstance(ref, str) and (
                ref == PLACEHOLDER_EVIDENCE_URI or (anchor_type, ref) not in anchors
            ):
                errors.append(
                    "anchored_arguments[%d]: %s -> %r is not an anchor in the "
                    "current statements" % (index, anchor_type, ref)
                )
    discarded = obj.get("unanchored_arguments_discarded")
    if isinstance(discarded, bool) or not isinstance(discarded, int) or discarded < 0:
        errors.append("unanchored_arguments_discarded must be an integer >= 0")
    return errors


def clean_vote_payload(obj):
    """Normalize the assessment and contract keys. Assumes validate_vote_payload returned no errors."""
    return {
        "vote": obj["vote"],
        "research": obj["research"],
        "scores": obj["scores"],
        "anchored_arguments": [
            {
                "argument": entry["argument"].strip(),
                "anchor_type": entry["anchor_type"],
                "anchor_ref": entry["anchor_ref"].strip(),
            }
            for entry in obj["anchored_arguments"]
        ],
        "unanchored_arguments_discarded": obj["unanchored_arguments_discarded"],
    }


# ---------------------------------------------------------------------------
# Family execution
# ---------------------------------------------------------------------------

def launcher_env():
    env = dict(os.environ)
    env["REVIEW_SWARM_NO_AUTO_CONFIG"] = "1"
    return env


def family_command(runner, model, judge_system, judge_prompt, attempt_dir,
                   timeout_secs, multi_task):
    """Build (argv, output_file) for one family attempt.

    `model` is the family's model string; "default" delegates to the CLI's
    own configured default. Directly invoked runner scripts (kimi, opencode,
    gemini) get their strict-model flag whenever a specific model is pinned,
    so the pinned model failing makes the seat absent instead of being
    silently replaced by the CLI's default model.
    """
    out_file = attempt_dir / "vote_raw.txt"
    if runner == "kimi":
        argv = [
            "bash",
            str(direct_runner_path("kimi")),
            "--prompt-file",
            str(judge_prompt),
            "--system-prompt-file",
            str(judge_system),
            "--out",
            str(out_file),
            "--timeout-secs",
            str(timeout_secs),
            "--max-attempts",
            "1",
            "--raw-out",
            str(attempt_dir / "kimi_stream_raw.txt"),
        ]
        if model != "default":
            argv += ["--model", model, "--no-fallback"]
        return argv, out_file
    if runner == "opencode":
        argv = [
            "bash",
            str(direct_runner_path("opencode")),
            "--prompt-file",
            str(judge_prompt),
            "--system-prompt-file",
            str(judge_system),
            "--out",
            str(out_file),
            "--timeout-secs",
            str(timeout_secs),
            "--max-attempts",
            "1",
        ]
        if model != "default":
            argv += ["--model", model, "--no-fallback"]
        return argv, out_file
    if runner == "gemini":
        argv = [
            "bash",
            str(direct_runner_path("gemini").absolute()),
            "--prompt-file",
            str(judge_prompt.absolute()),
            "--system-prompt-file",
            str(judge_system.absolute()),
            "--out",
            str(out_file.absolute()),
        ]
        if model != "default":
            argv += ["--model", model, "--no-fallback"]
        return argv, out_file
    spec = launcher_model_spec(runner, model)
    argv = [
        sys.executable,
        str(multi_task),
        "--out-dir",
        str(attempt_dir),
        "--system",
        str(judge_system),
        "--prompt",
        str(judge_prompt),
        "--models",
        spec,
        "--backend-output",
        "%s=vote_raw.txt" % LAUNCHER_BACKENDS[runner],
        "--timeout-secs",
        str(timeout_secs),
    ]
    if multi_task.resolve() == DEFAULT_MULTI_TASK.resolve():
        # Pin the preflighted sibling rather than letting a partial installation
        # pick an unrelated runner from a host configuration directory.
        argv += ["--%s-runner" % LAUNCHER_BACKENDS[runner], str(launcher_runner_path(runner))]
    return argv, out_file


def model_label_from_meta(attempt_dir, fallback):
    """Read the launcher's meta.json for the requested model, if present."""
    meta_path = attempt_dir / "meta.json"
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return fallback
    agents = meta.get("agents") or meta.get("results") or []
    if isinstance(agents, list):
        for entry in agents:
            if isinstance(entry, dict) and entry.get("model"):
                return str(entry["model"])
    return fallback


def run_gemini(argv, timeout_secs):
    # This wrapper has no internal deadline. Give its TERM trap a chance
    # to stop the supervised CLI before reclaiming the runner group.
    deadline = time.monotonic() + timeout_secs
    with tempfile.TemporaryDirectory() as cwd, subprocess.Popen(
        argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        cwd=cwd, env=launcher_env(), start_new_session=True,
    ) as child:
        try:
            stdout, stderr = child.communicate(timeout=max(0, deadline - time.monotonic()))
            if time.monotonic() >= deadline:
                raise subprocess.TimeoutExpired(argv, timeout_secs)
        except subprocess.TimeoutExpired:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                if child.returncode is not None:
                    break
                try:
                    os.killpg(child.pid, sig)
                except (ProcessLookupError, PermissionError):
                    # macOS can report EPERM once only the unreaped leader remains.
                    break
                if sig == signal.SIGTERM:
                    time.sleep(0.6)
            raise
        return subprocess.CompletedProcess(argv, child.returncode, stdout, stderr)


def run_family(family, runner, model, override_cmd, judge_system, judge_prompt,
               family_dir, timeout_secs, multi_task, prompt_hash, review):
    """Run one family with up to MAX_ATTEMPTS attempts.

    `runner` and `model` come from the roster (model is the family's default
    model string); an override command replaces the runner entirely.
    Returns (payload_or_None, model_label, detail dict).
    """
    detail = {"attempts": [], "source": "override" if override_cmd else "runner"}
    if override_cmd:
        model_label = "%s/runner-override" % family
    elif runner in LAUNCHER_BACKENDS:
        model_label = launcher_model_spec(runner, model)
    else:
        model_label = "%s/%s" % (runner, model)
    requested_label = model_label
    for attempt in range(1, MAX_ATTEMPTS + 1):
        attempt_dir = family_dir / ("attempt%d" % attempt)
        attempt_dir.mkdir(parents=True, exist_ok=True)
        attempt_info = {"attempt": attempt}
        try:
            if override_cmd:
                argv = [
                    token.format(prompt=str(judge_prompt), system=str(judge_system))
                    for token in shlex.split(override_cmd)
                ]
                attempt_info["argv"] = argv
                proc = subprocess.run(
                    argv,
                    capture_output=True,
                    timeout=timeout_secs + 60,
                    env=launcher_env(),
                )
                raw = proc.stdout
                (attempt_dir / "vote_raw.txt").write_bytes(raw)
            else:
                argv, out_file = family_command(
                    runner, model, judge_system, judge_prompt, attempt_dir,
                    timeout_secs, multi_task,
                )
                attempt_info["argv"] = argv
                if runner == "gemini":
                    proc = run_gemini(argv, timeout_secs)
                else:
                    proc = subprocess.run(
                        argv,
                        capture_output=True,
                        timeout=timeout_secs + 120,
                        env=launcher_env(),
                    )
                raw = out_file.read_bytes() if out_file.is_file() else b""
                if runner in LAUNCHER_BACKENDS:
                    model_label = model_label_from_meta(attempt_dir, requested_label)
            attempt_info["exit_code"] = proc.returncode
            stderr_tail = proc.stderr[-2000:]
            if stderr_tail:
                (attempt_dir / "stderr_tail.txt").write_bytes(stderr_tail)
        except subprocess.TimeoutExpired:
            attempt_info["failure"] = "timeout after %ds" % timeout_secs
            detail["attempts"].append(attempt_info)
            continue
        except (OSError, KeyError, IndexError, ValueError) as exc:
            attempt_info["failure"] = "invocation error: %s" % exc
            detail["attempts"].append(attempt_info)
            continue

        if proc.returncode != 0:
            attempt_info["failure"] = "runner exit code %d" % proc.returncode
            detail["attempts"].append(attempt_info)
            continue
        payload, failure = parse_reply(raw, prompt_hash, review)
        if failure:
            attempt_info["failure"] = failure
            detail["attempts"].append(attempt_info)
            continue
        attempt_info["ok"] = True
        detail["attempts"].append(attempt_info)
        detail["reply_sha256"] = sha256(raw)
        return payload, model_label, detail
    return None, model_label, detail


def parse_reply(raw, prompt_hash, review):
    """Apply identical rules at collection and when replaying the archived bytes."""
    if not raw.strip():
        return None, "empty output"
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        return None, "reply is not UTF-8 text: %s" % exc
    payload = extract_json_object(text)
    if payload is None:
        return None, "no JSON object found in output"
    if "judge_prompt_sha256" not in payload:
        return None, "reply carries no judge_prompt_sha256 echo from judge_prompt.md"
    if payload["judge_prompt_sha256"] != prompt_hash:
        return None, "reply was formed against a different prompt (expected %s)" % prompt_hash
    expected = {"judge_prompt_sha256", "research", "scores", "vote",
                "anchored_arguments", "unanchored_arguments_discarded"}
    if set(payload) - expected:
        return None, "unexpected fields in judge reply"
    scores = payload.get("scores")
    if isinstance(scores, dict):
        payload["scores"] = {commit_criteria.rubric_label(key): pair for key, pair in scores.items()}
        if len(payload["scores"]) != len(scores):
            return None, "duplicate criterion in judge reply"
    if isinstance(payload.get("vote"), str):
        payload["vote"] = payload["vote"].strip().lower()
    spacing_review = []
    error = scientific_review.bind_passages(payload.get("research"), review["sources"], spacing_review)
    if error:
        return None, "invalid vote payload: " + error
    arguments = payload.get("anchored_arguments")
    if isinstance(arguments, list):
        for argument in arguments:
            if isinstance(argument, dict):
                if isinstance(argument.get("anchor_type"), str):
                    argument["anchor_type"] = argument["anchor_type"].strip().lower()
                if isinstance(argument.get("anchor_ref"), str):
                    argument["anchor_ref"] = argument["anchor_ref"].strip()
    problems = validate_vote_payload(payload, review)
    if problems:
        return None, "invalid vote payload: " + "; ".join(problems)
    result = clean_vote_payload(payload)
    if spacing_review:
        # The original reply already binds the prompt, including its sources.
        # Only the host can confirm the meaning after reading both versions.
        digest = hashlib.sha256(raw).hexdigest()
        result["spacing_review"] = {
            side: f"spacing-review/{digest}-{side}.json" for side in spacing_review
        }
    return result, None


def matching_replies(payloads):
    """Group equal vote content, ignoring JSON layout."""
    groups = {}
    for key in sorted(payloads):
        value = json.dumps(clean_vote_payload(payloads[key]), sort_keys=True)
        groups.setdefault(value, []).append(key)
    return [group for group in groups.values() if len(group) > 1]


def warn_matching_replies(groups):
    for group in groups:
        print("warning: matching vote content for %s; check reply sources. "
              "Different formatting does not establish independence." % ", ".join(group),
              file=sys.stderr)


# ---------------------------------------------------------------------------
# Main flow
# ---------------------------------------------------------------------------

def runner_command_signature(command):
    """Reduce a --runner command template to a signature that identifies the
    underlying command it invokes, ignoring the {prompt}/{system} argument
    placeholders. Two seats with the same signature call the same command."""
    tokens = []
    for token in shlex.split(command):
        # Drop the per-attempt prompt/system paths; keep everything else
        # (interpreter, script path, mode arguments) so that two genuinely
        # different runners are not collapsed together.
        if "{prompt}" in token or "{system}" in token:
            continue
        tokens.append(token)
    return tuple(tokens)


def _script_identity(path):
    """Identity element for a directly invoked runner script inside an
    execution signature. For a script that exists, the (st_dev, st_ino) pair
    from os.stat (which follows symlinks): the file's PHYSICAL identity, so
    every alias of one script collides — a symlink, a relative or dotted
    path, a hardlink (a second directory entry realpath cannot fold, since
    each name is its own real path), and two case spellings of one path on a
    case-insensitive filesystem (the macOS default), where the realpath
    STRINGS differ while the file is one. For a path that names no file
    (an unbuilt runner), there is no file identity; fall back to the
    realpath string, which still folds symlink/relative/dotted aliases and
    never raises. The two forms carry distinct leading tags so an inode
    pair can never accidentally equal a path string.

    Known boundaries: the identity is read at the pre-dispatch check, so a
    script replaced between the check and the seat actually running is not
    re-verified (single-operator local CLI; the check is a guardrail, not a
    security boundary against a concurrent adversary). And on filesystems
    whose stat does not give every file a stable inode number (st_ino = 0),
    distinct scripts could collide; this toolchain's runner scripts are
    POSIX shell and the supported platforms give real inode numbers."""
    try:
        stat = os.stat(path)
    except OSError:
        return ("path", os.path.realpath(str(path)))
    return ("inode", stat.st_dev, stat.st_ino)


def resolve_execution_signature(family, roster, overrides, specs_override):
    """Return the true underlying execution identity for a family seat: the
    --runner override's command signature when the family is overridden
    (test/custom runner path), otherwise the roster-resolved (runner label,
    effective model string) pair — what a normal, roster-driven run actually
    invokes for this family. Two ROSTER-resolved families collapse to the
    same signature exactly when they would call the identical (runner,
    model) pair, which parse_roster itself already refuses at parse time
    (see the dedicated-runner and runner-model-pair checks there); this
    check is what remains live once a family is --runner-overridden and so
    escapes parse_roster's roster-only view.

    For a kimi/opencode/gemini family, the signature also carries the
    ACTUAL resolved runner script's identity (following its
    IDEA_PAIRWISE_*_RUNNER env override, exactly as direct_runner_path does
    before invoking it), not just the runner label: an operator who
    redirects two different dedicated runner labels' env vars at the same
    physical script — via the literal path, a symlink, a hardlink, or two
    case spellings on a case-insensitive filesystem — is caught the same
    way a roster (runner, model) collision is, even though parse_roster's
    static check cannot see an env var (see _script_identity). For
    codex/claude-cli (launcher-routed), the launcher backend tag is carried
    instead of a script identity: review-swarm's own deeper config
    resolution is not replicated here.

    Known boundary: the override and roster branches are tagged with
    different leading elements ("runner_override" vs "roster") and are
    never compared against each other, so a --runner override that happens
    to invoke the exact same underlying command as an un-overridden roster
    family is not detected. --runner is documented as a test/custom-runner
    escape hatch, not a normal production path; closing this would require
    parsing arbitrary override command templates to recognize when one
    denotes a known runner+model, which is not attempted here. Likewise not
    covered: whether the "native" family is, on this particular host,
    secretly the same underlying model as some other declared family (the
    tool has no way to identify what model the host itself is running as —
    see builtin_roster's docstring on the same limitation).
    """
    if family in overrides:
        return ("runner_override",) + runner_command_signature(overrides[family])
    entry = roster["families"][family]
    runner = entry["runner"]
    model = specs_override.get(family, entry["model"])
    if runner in DIRECT_RUNNER_ENV:
        # A constant discriminator, not the (possibly different) runner
        # label: two DIFFERENT dedicated runner labels (e.g. kimi and
        # gemini) whose env vars happen to resolve to the identical script
        # path must collide on that path, not stay apart because their
        # labels differ.
        return (
            "roster",
            "direct_runner",
            _script_identity(direct_runner_path(runner)),
            model,
        )
    if runner in LAUNCHER_BACKENDS:
        return ("roster", "launcher", LAUNCHER_BACKENDS[runner], model)
    return ("roster", runner, model)


def check_runner_independence(signatures_by_family, allow_shared):
    """Return (independent, groups). Raise PanelError when two or more family
    seats resolve to the same underlying execution signature (see
    resolve_execution_signature) and the escape hatch is off.

    groups maps each shared signature to the families that use it.
    """
    signatures = {}
    for family, signature in signatures_by_family.items():
        signatures.setdefault(signature, []).append(family)
    shared = {
        sig: sorted(fams) for sig, fams in signatures.items() if len(fams) > 1
    }
    independent = not shared
    if shared and not allow_shared:
        collisions = "; ".join(
            "%s share one command" % ", ".join(fams) for fams in shared.values()
        )
        raise PanelError(
            "these family seats point at the same underlying command (%s); a "
            "real match needs genuinely different family runners. Set %s=1 to "
            "override for a test or single-model dry run, which stamps the "
            "panel report independent_runners = false"
            % (collisions, ALLOW_SHARED_RUNNERS_ENV)
        )
    return independent, shared


def family_assignments(pairs, what, allowed_keys):
    for pair in pairs or []:
        if "=" not in pair:
            raise PanelError("%s must look like family=value, got %r" % (what, pair))
        key, value = pair.split("=", 1)
        key = key.strip()
        if key not in allowed_keys:
            raise PanelError("%s refers to unknown family %r" % (what, key))
        yield key, value


def parse_model_labels(pairs, roster_families, eligible_families):
    labels = {}
    for family, value in family_assignments(pairs, "--model-label", roster_families):
        if family not in eligible_families:
            raise PanelError("--model-label for %r has no voting seat on this panel" % family)
        if not value.strip():
            raise PanelError("--model-label for %r must be nonblank" % family)
        if family in labels and labels[family] != value:
            raise PanelError("conflicting --model-label declarations for %r" % family)
        labels[family] = value
    return labels


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Run the cross-family judge panel for one pairwise match."
    )
    parser.add_argument("--materials-dir", required=True, type=Path)
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=None,
        help="Panel output directory for judge-prompt rendering and vote collection.",
    )
    parser.add_argument(
        "--roster",
        type=Path,
        default=None,
        help="Explicit agent roster file (agents.json, schema version 1). "
        "When omitted, the roster is discovered by walking up from the "
        "materials directory to a project-level .nullius/agents.json "
        "(the walk stops at the first directory containing .git), then "
        "the user-level ~/.nullius/agents.json, then the built-in "
        "pure-native roster.",
    )
    parser.add_argument(
        "--families",
        default=None,
        help="Comma-separated subset of the roster's families "
        "(default: every family the roster declares).",
    )
    parser.add_argument(
        "--native-vote",
        action="append",
        default=[],
        type=Path,
        metavar="FILE",
        help="File holding one host subagent's raw judge reply for the "
        "roster's native-runner family. Give it once for the native seat of "
        "a cross-family panel; repeat it once per seat when the panel has "
        "degraded to native subagent seats.",
    )
    parser.add_argument(
        "--model-spec",
        action="append",
        default=[],
        metavar="FAMILY=MODEL",
        help="Override one roster family's model string for this run, "
        "e.g. somefamily=some-provider/some-model",
    )
    parser.add_argument(
        "--model-label",
        action="append",
        default=[],
        metavar="FAMILY=LABEL",
        help="Model label recorded in the vote file (overrides launcher metadata); "
        "for host-injected votes the default is FAMILY/host-subagent. "
        "Declare a native family label only when every seat used the named model.",
    )
    parser.add_argument(
        "--runner",
        action="append",
        default=[],
        metavar="FAMILY=COMMAND",
        help="Replace a family's runner with a command template; {prompt} and "
        "{system} expand to the rendered prompt paths and stdout is taken as "
        "the judge's raw reply. Intended for tests and custom runners.",
    )
    parser.add_argument("--timeout-secs", type=int, default=900)
    parser.add_argument(
        "--check-runners", action="store_true",
        help="Check selected roster CLI and helper paths without reading judge materials, "
        "writing files or starting a runner.",
    )
    parser.add_argument(
        "--render-prompt-only",
        action="store_true",
        help="Render judge_prompt.md and judge_system.md into --out-dir, then stop.",
    )
    parser.add_argument(
        "--render-statement-prompts",
        action="store_true",
        help="Render statement_request_a.md and statement_request_b.md into the "
        "materials directory from --card-a/--card-b, then stop.",
    )
    parser.add_argument(
        "--render-card-summaries",
        action="store_true",
        help="Render card_summary_a.md and card_summary_b.md into the materials "
        "directory from --card-a/--card-b, then stop.",
    )
    parser.add_argument("--card-a", type=Path, help="Idea card JSON for idea A.")
    parser.add_argument("--card-b", type=Path, help="Idea card JSON for idea B.")
    parser.add_argument("--word-cap", type=int, default=DEFAULT_WORD_CAP)
    args = parser.parse_args(argv)
    if args.timeout_secs <= 0:
        parser.error("--timeout-secs must be positive")

    try:
        return _run(args)
    except (PanelError, OSError, UnicodeError) as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 1


def _parse_requested_families(families_arg, roster):
    """Return the requested family list: every roster family by default, or
    the --families subset validated against the roster."""
    roster_families = list(roster["families"])
    if families_arg is None:
        return roster_families
    families = []
    for name in families_arg.split(","):
        name = name.strip()
        if not name:
            continue
        if name not in roster["families"]:
            raise PanelError(
                "unknown family %r (the roster declares: %s)"
                % (name, ", ".join(roster_families))
            )
        if name in families:
            raise PanelError("family %r listed twice" % name)
        families.append(name)
    if not families:
        raise PanelError("no families requested")
    return families


def _unavailable_reason(entry):
    reason = "declared unavailable in the roster"
    if entry["notes"]:
        reason += ": " + entry["notes"]
    return reason


def _executable_missing_reason(entry):
    # parse_roster restricts runner to RUNNER_LABELS, so the lookup cannot
    # actually miss for a parsed roster; the fallback just keeps the message
    # honest if that invariant ever changes.
    binary = RUNNER_BINARIES.get(entry["runner"]) or "<no known binary>"
    return (
        "declared available in the roster, but the %s runner's executable "
        "(%s) is not present on this machine; a family is usable only when "
        "its runner executable exists (docs/AGENTS_FILE.md), so it is "
        "honestly absent, never substituted"
        % (entry["runner"], binary)
    )


def _run(args):
    materials_dir = Path(args.materials_dir)

    multi_task = Path(os.environ.get("IDEA_PAIRWISE_MULTI_TASK", DEFAULT_MULTI_TASK))
    if args.check_runners:
        roster, _, _ = resolve_roster(args.roster, materials_dir)
        families = _parse_requested_families(args.families, roster)
        overrides = dict(family_assignments(args.runner, "--runner", families))
        check_runners(roster, families, overrides, multi_task, preview=True)
        return 0

    # Rendering modes that only need the commitment (and cards).
    if args.render_statement_prompts or args.render_card_summaries:
        if not args.card_a or not args.card_b:
            raise PanelError("--card-a and --card-b are required for rendering modes")
        commitment_path = materials_dir / REQUIRED_MATERIALS["commitment"]
        if not commitment_path.is_file():
            raise PanelError(
                "commitment.json not found in %s; run commit_criteria.py first "
                "(the commitment always precedes statements)" % materials_dir
            )
        commitment = json.loads(commitment_path.read_text(encoding="utf-8"))
        problems = commit_criteria.validate_commitment(commitment)
        if problems:
            raise PanelError("commitment.json failed validation: " + "; ".join(problems))
        card_texts = {
            "a": args.card_a.read_text(encoding="utf-8"),
            "b": args.card_b.read_text(encoding="utf-8"),
        }
        # Check both projections even when the host renders them in separate calls.
        outputs = {}
        for side, raw in card_texts.items():
            outputs["card_summary_%s.md" % side] = (
                args.render_card_summaries, render_card_summary(side, raw))
            outputs["statement_request_%s.md" % side] = (
                args.render_statement_prompts,
                render_statement_prompt(side, raw, commitment, args.word_cap))
        for name, (_, text) in outputs.items():
            out = materials_dir / name
            if out.is_symlink() or (out.exists() and out.read_bytes() != text.encode("utf-8")):
                raise PanelError("%s differs from the existing record. Use a new match directory" % out)
        for name, (requested, text) in outputs.items():
            out = materials_dir / name
            if requested and not out.exists():
                with out.open("x", encoding="utf-8") as handle:
                    handle.write(text)
                print("rendered %s" % out)
        return 0

    texts, commitment = load_materials(materials_dir, word_cap=args.word_cap)
    parsed_discarded = {
        "statement_a": texts.get("_discarded_a", 0),
        "statement_b": texts.get("_discarded_b", 0),
    }

    if args.out_dir is None:
        raise PanelError("--out-dir is required to render the judge prompt or run the panel")
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    # Never overwrite a prior collection or adopt a leftover runner output.
    # Rendering and below-floor guidance alone produce no reply archives.
    if any((out_dir / name).exists() for name in ("votes", "raw")):
        raise PanelError("existing panel evidence in %s; use a fresh --out-dir" % out_dir)
    judge_prompt_path = out_dir / "judge_prompt.md"
    judge_system_path = out_dir / "judge_system.md"
    judge_prompt_text = render_judge_prompt(texts, commitment)
    # The recorded hash covers the rendered body plus the two code-owned
    # templates a judge's answer depends on (the system prompt and the
    # binding-block wording; see judge_prompt_sha256_of). Assembly rebuilds
    # the same digest from the CURRENT materials and templates and refuses
    # to assemble votes if either moved since this panel ran (see the
    # cross-check in assemble_match.py's read_panel_report). The system
    # prompt is read ONCE here: the digest and the judge_system.md written
    # below use the same bytes, so the recorded hash can never cover a
    # different system-prompt text than the judges receive.
    judge_system_text = (PROMPTS_DIR / "judge_system.md").read_text(encoding="utf-8")
    judge_prompt_sha256 = judge_prompt_sha256_of(judge_prompt_text, judge_system_text)
    # The on-disk file a host subagent reads carries one extra block after
    # the body: an instruction to echo the recorded digest back inside its
    # vote JSON. An injected native reply is formed in a separate invocation
    # from the one that collects it, so the reply itself must carry proof of
    # WHICH rendered prompt it answered; collection verifies the echoed
    # hash against the current digest (see parse_reply). The block
    # is a deterministic function of the digest's inputs (materials and the
    # two templates), so comparing full file texts below detects exactly a
    # change in what the judges would be answering.
    judge_prompt_file_text = judge_prompt_text + PROMPT_BINDING_TEMPLATE % judge_prompt_sha256
    # The documented native-vote workflow is two invocations: one
    # --render-prompt-only pass a host subagent reads and answers from, then
    # a SEPARATE --native-vote pass that injects the reply. If materials
    # changed between those two invocations, the injected reply reflects a
    # prompt this invocation is about to overwrite, not the one it is about
    # to bind the vote to. Catch that here, before anything is overwritten:
    # read whatever judge_prompt.md an earlier invocation already left, and
    # if this invocation is injecting a native vote and that text differs
    # from what this invocation just rendered, refuse rather than silently
    # binding a stale reply to a fresh hash. (The hash echo verified at
    # collection closes the remaining variants -- a deleted or missing
    # earlier rendering, a different out-dir, an intermediate re-render --
    # this early check just gives the clearest message for the common case.)
    rendered = {judge_prompt_path: judge_prompt_file_text.encode("utf-8"),
                judge_system_path: judge_system_text.encode("utf-8")}
    if args.native_vote and any(
        path.is_file() and path.read_bytes() != data for path, data in rendered.items()
    ):
        raise PanelError(
            "%s reflects an earlier rendering that no longer matches the "
            "current materials, but --native-vote was given: the injected "
            "reply may have been formed against that earlier prompt. "
            "Re-run with --render-prompt-only against the current "
            "materials, have the reply re-formed against the fresh prompt, "
            "then retry --native-vote" % judge_prompt_path
        )
    for path, data in rendered.items():
        path.write_bytes(data)
    print("rendered %s" % judge_prompt_path)
    if args.render_prompt_only:
        return 0

    roster, roster_source, roster_path = resolve_roster(args.roster, materials_dir)
    families = _parse_requested_families(args.families, roster)
    specs_override = dict(family_assignments(args.model_spec, "--model-spec", families))
    overrides = dict(family_assignments(args.runner, "--runner", families))

    native_family = native_family_of(roster)
    native_votes = list(args.native_vote)
    if native_votes and native_family is None:
        raise PanelError(
            "--native-vote given but the roster declares no native-runner family"
        )
    for family, value in specs_override.items():
        if roster["families"][family]["runner"] == "native" and family not in overrides:
            raise PanelError(
                "--model-spec for %r: a native seat takes no model override"
                % family
            )
        if not MODEL_STRING_RE.fullmatch(value):
            raise PanelError(
                "--model-spec for %r must be a plain model string (pattern %s), "
                "got %r" % (family, MODEL_STRING_RE.pattern, value)
            )

    # The degradation decision is made over the WHOLE roster, not the
    # --families subset: a roster that can field the floor is never dropped
    # into single-family mode by requesting fewer families (that request just
    # runs a cross-family panel that fails the vote floor). Degradation is
    # for a roster that genuinely cannot field the floor.
    #
    # The decision counts USABLE families, per docs/AGENTS_FILE.md: declared
    # available AND the runner's executable present on this machine (native
    # always passes). Counting declared availability alone would let a
    # machine without the CLIs nominally run a cross-family panel whose
    # seats all fail at run time and terminate at the vote floor, instead of
    # honestly degrading to native subagent seats per when_below_minimum. A
    # family with a --runner override is usable regardless of the probe: the
    # override replaces the roster runner entirely, so the roster runner's
    # executable is not what would run.
    def family_usable(label, entry):
        if not entry["available"]:
            return False
        return label in overrides or runner_executable_exists(entry["runner"])

    roster_usable = [
        label for label, entry in roster["families"].items()
        if family_usable(label, entry)
    ]
    usable_requested = [f for f in families if f in roster_usable]
    floor = roster["cross_family_minimum"]
    degraded = len(roster_usable) < floor
    if degraded:
        label_families = {native_family} if native_family in roster_usable else set()
    else:
        label_families = set(usable_requested)
        if not native_votes and not overrides.get(native_family):
            label_families.discard(native_family)
    labels = parse_model_labels(args.model_label, roster["families"], label_families)

    # Created lazily by the first stored vote, so a run refused before any
    # seat executes (a shared-runner guard trip, a roster problem) leaves no
    # empty votes directory behind.
    votes_dir = out_dir / "votes"

    started_at = commit_criteria.utc_now_iso()
    votes = {}            # vote key (family, or family_seat_N) -> path relative to out_dir
    voted_families = {}   # vote key -> family label
    absent = []
    seats_failed = []
    bindings = {}
    payloads = {}

    def injected_vote(key, vote_file):
        try:
            raw = vote_file.read_bytes()
        except OSError as exc:
            return None, "cannot read injected vote file: %s" % exc, {}
        path = out_dir / "raw" / key / "attempt1" / "vote_raw.txt"
        path.parent.mkdir(parents=True, exist_ok=False)
        path.write_bytes(raw)
        payload, failure = parse_reply(raw, judge_prompt_sha256, texts["_review"])
        detail = {
            "source": "injected",
            "vote_file": str(vote_file),
            "reply_sha256": sha256(raw),
            "attempts": [{"attempt": 1, "ok": payload is not None}],
        }
        return payload, failure, detail

    def store_vote(key, family, payload, model_label, detail, seat=None):
        record = {
            "reviewer_family": family,
            "model": labels.get(family, model_label),
            "vote": payload["vote"],
            "research": payload["research"],
            "scores": payload["scores"],
            "anchored_arguments": payload["anchored_arguments"],
            "unanchored_arguments_discarded": payload["unanchored_arguments_discarded"],
            "commitment_hash": commitment["commitment_hash"],
            "judge_prompt_sha256": judge_prompt_sha256,
            "collected_at": commit_criteria.utc_now_iso(),
            "collection": detail,
        }
        if seat is not None:
            record["seat"] = seat
        votes_dir.mkdir(parents=True, exist_ok=True)
        vote_path = votes_dir / ("%s.json" % key)
        commit_criteria.write_json_atomic(vote_path, record)
        votes[key] = str(vote_path.relative_to(out_dir))
        voted_families[key] = family
        payloads[key] = payload
        bindings[key] = {
            "record_sha256": sha256(vote_path.read_bytes()),
            "reply_sha256": detail["reply_sha256"],
        }
        if "spacing_review" in payload:
            bindings[key]["spacing_review"] = payload["spacing_review"]
            for side, note in payload["spacing_review"].items():
                raw = out_dir / "raw" / key / ("attempt%d" % len(detail["attempts"])) / "vote_raw.txt"
                print(f"Review quotation spacing for {key}, side {side}, before tallying. "
                      f"Compare {raw} with {vote_path} and the cited source. Record "
                      f"same_meaning (true, false or null) and reason in {out_dir / note}.")

    def finish(independence, independent_runners, panel_valid, extra):
        """Write panel_run_report.json and print the shared summary lines."""
        if any(path.read_bytes() != data for path, data in rendered.items()):
            raise PanelError("rendered judge prompt changed during collection")
        # The parser's own count of unanchored argument lines it dropped, per
        # side and in total. This is the authoritative discard count; each
        # judge also self-reports one, and any voter whose number disagrees is
        # flagged so the two can be reconciled by an auditor.
        parsed_total = parsed_discarded["statement_a"] + parsed_discarded["statement_b"]
        discard_reconciliation = []
        for key in sorted(votes):
            reported = payloads[key]["unanchored_arguments_discarded"]
            discard_reconciliation.append(
                {
                    "voter": key,
                    "judge_reported": reported,
                    "parser_counted": parsed_total,
                    "agree": reported == parsed_total,
                }
            )
        report = {
            "roster": {
                "source": roster_source,
                "path": str(roster_path) if roster_path is not None else None,
            },
            "families_requested": families,
            "votes_collected": {key: votes[key] for key in sorted(votes)},
            "materials_sha256": texts["_materials_sha256"],
            "vote_bindings": bindings,
            "matching_replies": matching_replies(payloads),
            "families_present": sorted(set(voted_families.values())),
            "absent": sorted(absent, key=lambda item: item["family"]),
            "independence": independence,
            "independent_runners": independent_runners,
            "commitment_hash": commitment["commitment_hash"],
            # The digest of the judge prompt this panel voted on (rendered
            # body + system prompt template + binding-block wording; see
            # judge_prompt_sha256_of) and the word_cap it was rendered
            # with, so assembly can rebuild the same digest from the
            # CURRENT materials_dir and templates and refuse to assemble
            # votes if either moved since this panel ran (see
            # read_panel_report in assemble_match.py).
            "judge_prompt_sha256": judge_prompt_sha256,
            "word_cap": args.word_cap,
            "min_families": floor,
            "panel_valid": panel_valid,
            "unanchored_arguments_discarded_by_parser": {
                "statement_a": parsed_discarded["statement_a"],
                "statement_b": parsed_discarded["statement_b"],
                "total": parsed_total,
            },
            "discard_reconciliation": discard_reconciliation,
            "started_at": started_at,
            "finished_at": commit_criteria.utc_now_iso(),
        }
        report.update(extra)
        commit_criteria.write_json_atomic(out_dir / "panel_run_report.json", report)
        warn_matching_replies(report["matching_replies"])
        for key in sorted(votes):
            print("vote collected: %s -> %s" % (key, votes[key]))
        for item in discard_reconciliation:
            if not item["agree"]:
                print(
                    "warning: %s reported %s unanchored discards; the parser "
                    "counted %d (self-report and mechanism disagree)"
                    % (item["voter"], item["judge_reported"], item["parser_counted"])
                )
        for item in report["absent"]:
            print("family absent: %s (%s)" % (item["family"], item["reason"]))
        for family in sorted(labels.keys() - set(report["families_present"])):
            print("warning: --model-label for %r was unused because no vote was collected"
                  % family, file=sys.stderr)
        return report

    if degraded:
        return _run_native_panel(
            roster, families, roster_usable, floor, native_family,
            native_votes, overrides, specs_override, absent, seats_failed,
            store_vote, finish, votes, judge_prompt_path, judge_system_path,
            injected_vote,
        )

    # ------------------------------------------------------------------
    # Cross-family panel (the roster fields at least the floor's worth of
    # usable families).
    # ------------------------------------------------------------------
    if len(native_votes) > 1:
        raise PanelError(
            "a cross-family panel seats one native vote; %d files given"
            % len(native_votes)
        )
    if native_votes and native_family not in families:
        raise PanelError(
            "--native-vote given but the native-runner family %r is not requested"
            % native_family
        )
    if native_votes and not roster["families"][native_family]["available"]:
        raise PanelError(
            "--native-vote given but the native-runner family %r is declared "
            "unavailable in the roster" % native_family
        )
    if native_votes and overrides.get(native_family):
        raise PanelError(
            "both --native-vote and a --runner override target the native "
            "family %r; give one or the other" % native_family
        )
    check_runners(roster, usable_requested, overrides, multi_task)
    raw_dir = out_dir / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)

    def handle_result(family, payload, model_label, failure_reason, detail):
        if payload is None:
            absent.append({"family": family, "reason": failure_reason})
            return
        store_vote(family, family, payload, model_label, detail)

    # Families that are not usable are absent up front and are never
    # invoked: a roster-declared unavailable family carries the roster's own
    # notes, and a family whose runner executable is missing carries the
    # probe's reason.
    for family in families:
        if family not in usable_requested:
            entry = roster["families"][family]
            if not entry["available"]:
                reason = _unavailable_reason(entry)
            else:
                reason = _executable_missing_reason(entry)
            absent.append({"family": family, "reason": reason})

    # The native seat is injected inline (no subprocess) unless a --runner
    # override replaces it for a test. Its recorded model never comes from
    # the roster: a host that knows which model answered states it with
    # --model-label (store_vote applies it), and otherwise the seat is
    # recorded as an undeclared host subagent.
    runner_families = list(usable_requested)
    if native_family in usable_requested and not overrides.get(native_family):
        runner_families.remove(native_family)
        if native_votes:
            payload, failure, detail = injected_vote(native_family, native_votes[0])
            native_label = "%s/%s" % (native_family, NATIVE_MODEL_UNDECLARED)
            handle_result(native_family, payload, native_label, failure, detail)
        else:
            absent.append(
                {
                    "family": native_family,
                    "reason": "native seat: no vote file injected (--native-vote)",
                }
            )

    # Independence is checked over the true execution identity of every
    # family this run actually dispatches through a subprocess seat
    # (runner_families) — a roster-resolved (runner, model) pair when no
    # --runner override applies, the override's command signature when one
    # does. Checking only the override map would miss the far more common
    # case: several roster family labels quietly pointing at the same
    # physical backend, which a normal roster-driven run never touches
    # overrides for at all. The native seat is not in this population: it is
    # injected inline, not dispatched, and single_family mode already
    # declares independent_runners = false on its own.
    allow_shared = os.environ.get(ALLOW_SHARED_RUNNERS_ENV) == "1"
    execution_signatures = {
        family: resolve_execution_signature(family, roster, overrides, specs_override)
        for family in runner_families
    }
    independent_runners, _shared = check_runner_independence(execution_signatures, allow_shared)

    def worker(family):
        family_dir = raw_dir / family
        family_dir.mkdir(parents=True, exist_ok=True)
        entry = roster["families"][family]
        payload, model_label, detail = run_family(
            family,
            entry["runner"],
            specs_override.get(family, entry["model"]),
            overrides.get(family),
            judge_system_path,
            judge_prompt_path,
            family_dir,
            args.timeout_secs,
            multi_task,
            judge_prompt_sha256,
            texts["_review"],
        )
        detail["distinct_commands"] = independent_runners
        failure = None
        if payload is None:
            failures = [a.get("failure", "unknown") for a in detail["attempts"]]
            failure = "; ".join(failures) if failures else "no attempt recorded"
        return family, payload, model_label, failure, detail

    if runner_families:
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(runner_families)) as pool:
            for family, payload, model_label, failure, detail in pool.map(
                worker, runner_families
            ):
                handle_result(family, payload, model_label, failure, detail)

    # --runner is a test/custom-runner escape hatch, and an override command
    # is an arbitrary shell template this script deliberately does not parse
    # deeply enough to compare against roster-resolved seats (the two
    # signature namespaces are incomparable by design). So when an
    # overridden seat's vote is COUNTED, the panel's independence can no
    # longer be vouched for mechanically -- stamp it false rather than let
    # a mixed tally carry a claim the check cannot actually back. The stamp
    # describes the panel that actually voted, so an override seat that
    # failed and contributed nothing to the tally does not taint the
    # remaining, roster-resolved votes (the collision check above already
    # ran over every dispatched seat, overrides included, and literal
    # shared commands were refused outright before any seat ran).
    if any(family in overrides for family in votes):
        independent_runners = False

    panel_valid = len(votes) >= floor
    finish("cross_family", independent_runners, panel_valid, {})
    if not panel_valid:
        print(
            "error: only %d of the requested families voted (minimum %d); "
            "panel is invalid and the match is terminated"
            % (len(votes), floor),
            file=sys.stderr,
        )
        return 2
    print("panel valid: %d family votes collected" % len(votes))
    return 0


def _run_native_panel(roster, families, roster_usable, floor, native_family,
                      native_votes, overrides, specs_override, absent,
                      seats_failed, store_vote, finish, votes,
                      judge_prompt_path, judge_system_path,
                      injected_vote):
    """Degraded panel: the roster cannot field the cross-family floor with
    USABLE families (declared available AND runner executable present), so
    per policy when_below_minimum = native_subagents the seats are
    independent host subagent instances of the roster's native-runner
    family, one injected reply file per seat. The report and the artifact
    both carry independence = "single_family" and independent_runners =
    false, so this panel is never mistaken for a cross-family one."""
    if overrides or specs_override:
        raise PanelError(
            "the roster fields %d usable families of the %d required; the "
            "panel degrades to native subagent seats, which take no --runner "
            "or --model-spec" % (len(roster_usable), floor)
        )
    if native_family is None or not roster["families"][native_family]["available"]:
        detail = (
            "declares no native-runner family" if native_family is None
            else "declares its native-runner family %r unavailable" % native_family
        )
        raise PanelError(
            "the roster fields %d usable families of the %d required and "
            "%s; the panel cannot run"
            % (len(roster_usable), floor, detail)
        )

    # Two seats fed from the same reply cannot be independent: refuse a file
    # given twice up front, and refuse byte-identical reply contents below.
    resolved_files = [Path(p).resolve() for p in native_votes]
    if len(set(resolved_files)) != len(resolved_files):
        raise PanelError(
            "the same --native-vote file was given for more than one seat; "
            "every seat needs its own subagent's reply file"
        )

    # Every requested family except the native seat is absent, with the
    # reason split between roster-declared unavailability, a missing runner
    # executable, and the degradation itself.
    for family in families:
        if family == native_family:
            continue
        entry = roster["families"][family]
        if not entry["available"]:
            reason = _unavailable_reason(entry)
        elif not runner_executable_exists(entry["runner"]):
            reason = _executable_missing_reason(entry)
        else:
            reason = (
                "cross-family floor not met (%d of %d usable); the panel "
                "degraded to native subagent seats and this seat was not run"
                % (len(roster_usable), floor)
            )
        absent.append({"family": family, "reason": reason})

    extra = {"native_family": native_family, "seats_provided": len(native_votes)}
    if len(native_votes) < floor:
        finish("single_family", False, False, dict(extra, seats_failed=seats_failed))
        print(
            "cross-family floor not met: the roster fields %d usable "
            "families of the %d required (usable = declared available with "
            "the runner executable present; policy when_below_minimum = "
            "native_subagents). Run %d independent host subagent seats, "
            "each answering %s (system prompt %s) blind to the other seats; "
            "save each seat's raw reply to its own file and re-run this "
            "command with one --native-vote FILE per seat (%d file(s) given "
            "so far). Votes default to %s/%s. Pass --model-label %s=MODEL "
            "only if every seat used that model; omit it for mixed or unknown models."
            % (
                len(roster_usable), floor, floor,
                judge_prompt_path, judge_system_path, len(native_votes),
                native_family, NATIVE_MODEL_UNDECLARED, native_family,
            ),
            file=sys.stderr,
        )
        return 3

    # Two stages, validate then write: every reply is read, hashed against
    # the others, and parsed BEFORE any vote file is written, so a refusal
    # (a duplicated reply) leaves no partially written seat set behind.
    # The recorded model follows the cross-family native seat's rule: the
    # host's --model-label (store_vote applies it), else an undeclared host
    # subagent; never a roster model string.
    model_label = "%s/%s" % (native_family, NATIVE_MODEL_UNDECLARED)
    seen_replies = {}
    validated = []
    for seat, vote_file in enumerate(native_votes, start=1):
        key = "%s_seat_%d" % (native_family, seat)
        payload, failure, detail = injected_vote(key, vote_file)
        digest = detail.get("reply_sha256")
        if digest in seen_replies:
            raise PanelError(
                "seat %d's reply file (%s) is byte-identical to seat %d's; "
                "independent subagent seats cannot share one reply"
                % (seat, vote_file, seen_replies[digest])
            )
        if digest:
            seen_replies[digest] = seat
        if failure:
            seats_failed.append({"seat": seat, "reason": failure})
            continue
        validated.append((key, seat, payload, detail))

    for key, seat, payload, detail in validated:
        store_vote(key, native_family, payload, model_label, detail, seat=seat)

    panel_valid = len(votes) >= floor
    finish("single_family", False, panel_valid, dict(extra, seats_failed=seats_failed))
    for item in seats_failed:
        print("seat absent: %s seat %d (%s)" % (native_family, item["seat"], item["reason"]))
    if not panel_valid:
        print(
            "error: only %d of %d native subagent seats produced a valid vote "
            "(minimum %d); panel is invalid and the match is terminated"
            % (len(votes), len(native_votes), floor),
            file=sys.stderr,
        )
        return 2
    print(
        "panel valid: %d native subagent seat votes collected (single-family, "
        "degraded)" % len(votes)
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
