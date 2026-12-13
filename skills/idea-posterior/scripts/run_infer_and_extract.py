#!/usr/bin/env python3
"""Run exact inference on a Gaia package and extract the worth posterior.

Pipeline: ``gaia build compile`` -> ``gaia build check`` -> ``gaia run infer``,
then parse the produced artifacts:

- ``.gaia/beliefs.json``: the entry whose ``label`` equals the worth label
  (default ``worth``) supplies the posterior value.
- ``.gaia/ir.json``: ``evidence_count`` counts declared evidence families
  with a unique likelihood-bearing path to the exported root. Disconnected
  notes remain in the original graph and the raw diagnostic count.
  The SHA-256 digest of the exact file bytes is embedded into
  ``gaia_package_ref`` so the reference also binds exported-root metadata that
  Gaia 0.5.0a4's internal ``ir_hash`` omits.

Output (stdout, JSON): {"value": float, "evidence_count": int,
"gaia_package_ref": "project://<project-relative path>#sha256:<exact-ir-digest>"}.
With the campaign, node and revision supplied, a writeable result includes
``assessment_scope`` and an extraction record whose digest binds that scope.
Omit all three for a read-only estimate.
The reference is machine-portable on purpose: research projects are synced
across machines, so it names the package RELATIVE to the enclosing project
root (the nearest ancestor directory containing ``.nullius/``, or an
explicit ``--project-root``) instead of embedding this machine's absolute
path. Path segments are percent-encoded; the ``#sha256:`` fragment is the
exact compiled-IR artifact hash. The idea-engine contract types the field
as format "uri", which this form satisfies. Diagnostics go to stderr.
Standard library only; Gaia is invoked as a subprocess.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import shutil
import struct
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

from posterior_materials import Material
from idea_package_contract import (
    audit_evidence_families,
    checked_beliefs,
    compiled_ir_pin,
    compiled_knowledge_map,
    count_root_evidence_families,
    has_domains_clause,
    has_reader_reasoning,
    has_resolution_evidence_clause,
    load_compiled_ir,
    parse_evidence_family_rationale,
    require_authored_infer_rationales,
    require_idea_specific_reasoning_claims,
    require_scientific_inputs,
    require_unique_exported_root,
    resource_field,
    split_rationale,
    unassessed_criteria,
)
from render_detailed_reasoning import (
    HTML_NAME as DETAILED_HTML_NAME,
    LEGACY_STAMP_NAME as DETAILED_LEGACY_STAMP_NAME,
    MANIFEST_NAME as DETAILED_MANIFEST_NAME,
    MARKDOWN_NAME as DETAILED_MARKDOWN_NAME,
    portability_violation,
)

GAIA_PIN = "0.5.0a4"
ASSESSMENT_SCOPE = "scientific_merit"

# The three likelihood grades (Jeffreys scale) and their reversals. Literal
# float comparison is exact: 0.90 parses to the same float as 0.9.
GRADE_PAIRS = {
    (0.75, 0.25), (0.9, 0.09), (0.9, 0.03),
    (0.25, 0.75), (0.09, 0.9), (0.03, 0.9),
}
PIN_INSTALL_HINT = (
    "Install the pinned Gaia toolchain (the pin is deliberate; upgrading is an "
    "explicit, reviewed action):\n"
    "  uv venv .gaia-venv --python 3.12\n"
    f"  uv pip install --python .gaia-venv/bin/python gaia-lang=={GAIA_PIN}\n"
    "then pass --gaia-bin .gaia-venv/bin/gaia or export GAIA_BIN."
)


def resolve_gaia_bin(cli_value: str | None) -> str:
    """Resolve the gaia executable: --gaia-bin, then $GAIA_BIN, then PATH."""
    import os

    candidate = cli_value or os.environ.get("GAIA_BIN") or shutil.which("gaia")
    if not candidate:
        sys.stderr.write(
            "error: no `gaia` executable found (checked --gaia-bin, $GAIA_BIN, "
            "PATH).\n" + PIN_INSTALL_HINT + "\n"
        )
        raise SystemExit(2)
    return candidate


def check_gaia_version(gaia_bin: str) -> None:
    """Fail unless `gaia --version` reports the pinned version."""
    try:
        out = subprocess.run(
            [gaia_bin, "--version"],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        sys.stderr.write(
            f"error: could not run `{gaia_bin} --version`: {exc}\n"
            + PIN_INSTALL_HINT
            + "\n"
        )
        raise SystemExit(2) from exc
    first_line = (out.stdout or out.stderr).strip().splitlines()
    banner = first_line[0] if first_line else ""
    # Exact token match: a banner like "gaia-lang 0.5.0a41" must NOT pass
    # a pin of 0.5.0a4, so substring matching is not acceptable.
    if GAIA_PIN not in banner.replace(",", " ").split():
        sys.stderr.write(
            f"error: gaia version mismatch: expected exactly {GAIA_PIN}, got "
            f"{banner!r}. The pin is explicit; do not silently upgrade or "
            "downgrade.\n" + PIN_INSTALL_HINT + "\n"
        )
        raise SystemExit(2)


def scan_discipline(source: str) -> tuple[list[str], list[str]]:
    """Static scan for the grade and anchor discipline.

    Returns (violations, review_flags). The rule is: a statement passes only
    when the scan can PROVE it follows the discipline. Literal probability
    pairs must sit in the three grades; literal rationales/justifications
    must end (last line) with an "anchor: <reference>" note; a raising
    strong-grade update of `generality` must list three or more
    domains in a "domains:" clause. Anything the scan cannot prove —
    non-literal probabilities or notes, aliased statement names it can
    still resolve but whose arguments it cannot read — is a violation, not
    a pass: the discipline itself requires literal grades and literal
    anchors, so an unprovable statement is a non-compliant statement.
    Review flags carry only what remains for the reviewer's judgment on
    substance (anchors' truth, grade appropriateness, domain independence).

    Statement names are resolved through import aliases
    (`from gaia.engine.lang import infer as i`, `import gaia.engine.lang
    as g; g.infer(...)`), and re-binding a statement outside a direct call
    is itself a violation whether the reference is a bare name (`i = infer`)
    or a module attribute (`i = lang.infer`). A `generality` update is
    identified by the claim's `title="generality"`, not merely by the
    variable name, so renaming the variable does not skip the domain gate.
    Wrapper functions that forward arguments are caught by the literality
    rule: the forwarded arguments inside the wrapper are non-literal.

    The scan guards against ordinary authoring and casual workarounds,
    including the near variants above; it is a review aid, not a security
    boundary. Deliberately obfuscated authoring — exec/eval, computed or
    dynamically built attribute names, a wrapper re-bound through a non-Load
    context, runtime dispatch — can defeat any static reader and is out of
    the scan's guarantee by design; those cases belong to the human reviewer
    and version-controlled history. See "Scan boundary" in SKILL.md.
    """
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        return [f"module does not parse: {exc}"], []
    violations: list[str] = []
    review_flags: list[str] = []

    # Resolve import aliases for the scanned statement names. Attribute
    # calls (`anything.observe(...)`) are matched by name alone — a
    # deliberately conservative over-match: false positives are possible,
    # missed statements are not.
    scanned = {"observe", "infer", "register_prior"}
    name_aliases: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module and (
            node.module == "gaia.engine.lang"
            or node.module.startswith("gaia.")
        ):
            for alias in node.names:
                if alias.name in scanned:
                    name_aliases[alias.asname or alias.name] = alias.name

    def resolve_statement(func: ast.expr) -> str | None:
        if isinstance(func, ast.Name):
            return name_aliases.get(func.id) or (
                func.id if func.id in scanned else None
            )
        if isinstance(func, ast.Attribute) and func.attr in scanned:
            return func.attr
        return None

    # Map each plain variable that a claim() call binds to the title it
    # declares, so a generality identity can be recognised by its
    # claim title (`reach = claim(..., title="generality")`) and not
    # only by the variable name. Reassignment makes the identity ambiguous;
    # record that so the reach check stays conservative.
    claim_title_by_var: dict[str, str] = {}
    reassigned_vars: set[str] = set()
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Assign) and len(node.targets) == 1):
            continue
        target = node.targets[0]
        if not isinstance(target, ast.Name):
            continue
        if target.id in claim_title_by_var or target.id in reassigned_vars:
            reassigned_vars.add(target.id)
            claim_title_by_var.pop(target.id, None)
            continue
        value = node.value
        if (
            isinstance(value, ast.Call)
            and (
                (isinstance(value.func, ast.Name) and value.func.id == "claim")
                or (
                    isinstance(value.func, ast.Attribute)
                    and value.func.attr == "claim"
                )
            )
        ):
            title = next(
                (
                    kw.value.value
                    for kw in value.keywords
                    if kw.arg == "title"
                    and isinstance(kw.value, ast.Constant)
                    and isinstance(kw.value.value, str)
                ),
                None,
            )
            if title is not None:
                claim_title_by_var[target.id] = title

    # Any reference to a scanned statement OUTSIDE a direct call —
    # assignment aliasing (`i = infer`, `i = lang.infer`), passing it as an
    # argument, storing it in a container — defeats the line-by-line audit
    # and is a violation in itself. Both the bare-name route (`ast.Name`
    # resolving to a scanned statement) and the module-attribute route
    # (`ast.Attribute` such as `lang.infer`) are closed here: a scanned
    # statement referenced anywhere that is not the function position of a
    # call is flagged. Legitimate calls (`lang.infer(...)`) put that
    # attribute in the call's function position, so they are exempt.
    call_func_nodes = {
        id(call.func)
        for call in ast.walk(tree)
        if isinstance(call, ast.Call)
    }
    scanned_or_aliased = scanned | set(name_aliases)
    for node in ast.walk(tree):
        if id(node) in call_func_nodes:
            continue
        flagged_name: str | None = None
        if (
            isinstance(node, ast.Name)
            and isinstance(node.ctx, ast.Load)
            and node.id in scanned_or_aliased
        ):
            flagged_name = node.id
        elif (
            isinstance(node, ast.Attribute)
            and isinstance(node.ctx, ast.Load)
            and node.attr in scanned
        ):
            flagged_name = node.attr
        if flagged_name is not None:
            violations.append(
                f"line {node.lineno}: {flagged_name} is referenced without "
                "being called (aliasing or indirection); call "
                "observe/infer/register_prior directly so every statement "
                "is auditable in place"
            )

    def is_claim_title(hyp: ast.Name, title: str) -> bool:
        """True when the hypothesis variable is the claim with ``title``.

        Identity is the claim's title, not the variable spelling: a claim
        bound as `reach = claim(..., title="generality")` is the reach
        claim even under a different variable name. The variable name
        `generality` is also honoured directly, covering the ordinary
        case where the variable and the title coincide.
        """
        return hyp.id == title or claim_title_by_var.get(hyp.id) == title

    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = resolve_statement(node.func)
        if name is None:
            continue
        kwargs = {kw.arg: kw.value for kw in node.keywords if kw.arg}
        subject = node.args[0] if node.args else (
            kwargs.get("evidence") if name == "infer" else kwargs.get("claim")
        )
        if isinstance(subject, ast.Name) and is_claim_title(subject, "worth"):
            violations.append(
                f"line {node.lineno}: worth may only be the hypothesis of infer, "
                "never an observation, a prior target or evidence for another claim"
            )
        if name == "infer":
            h = kwargs.get("p_e_given_h")
            nh = kwargs.get("p_e_given_not_h")
            if isinstance(h, ast.Constant) and isinstance(nh, ast.Constant):
                pair = (h.value, nh.value)
                if pair not in GRADE_PAIRS:
                    violations.append(
                        f"line {node.lineno}: infer uses off-grade pair "
                        f"{pair}; allowed grades are 3 (0.75/0.25), "
                        "10 (0.90/0.09), 30 (0.90/0.03), or their reversals"
                    )
                elif pair == (0.9, 0.03):
                    # Raising strong-grade update: if it targets
                    # generality it must list >= 3 domains; and its
                    # hypothesis must be a plain claim variable so the
                    # target is auditable at all.
                    hyp = kwargs.get("hypothesis")
                    note = kwargs.get("rationale")
                    if not isinstance(hyp, ast.Name):
                        violations.append(
                            f"line {node.lineno}: a raising strong-grade "
                            "infer must name its hypothesis as a plain "
                            "claim variable; anything less is not "
                            "auditable at the strongest grade"
                        )
                    elif is_claim_title(hyp, "generality"):
                        note_text = (
                            note.value
                            if isinstance(note, ast.Constant)
                            and isinstance(note.value, str)
                            else ""
                        )
                        if not has_domains_clause(note_text):
                            violations.append(
                                f"line {node.lineno}: strong-grade "
                                "generality update without a "
                                "'domains: <one>; <two>; <three>' clause "
                                "naming at least three distinct, independently "
                                "anchored phenomenon domains"
                            )
            else:
                violations.append(
                    f"line {node.lineno}: infer probabilities are not "
                    "literal numbers; the discipline requires one of the "
                    "three grades written as literals"
                )
            if (
                isinstance(h, ast.Constant)
                and isinstance(nh, ast.Constant)
                and isinstance(h.value, (int, float))
                and isinstance(nh.value, (int, float))
                and h.value > nh.value
            ):
                hypothesis = kwargs.get("hypothesis")
                note = kwargs.get("rationale")
                if (
                    isinstance(hypothesis, ast.Name)
                    and is_claim_title(hypothesis, "tension_resolution")
                ):
                    note_text = (
                        note.value
                        if isinstance(note, ast.Constant)
                        and isinstance(note.value, str)
                        else ""
                    )
                    if not has_resolution_evidence_clause(note_text):
                        violations.append(
                            f"line {node.lineno}: raising tension_resolution "
                            "update must classify idea-specific resolution "
                            "evidence before the anchor as "
                            "'resolution_evidence: mechanism', "
                            "'resolution_evidence: discriminating_test', or "
                            "'resolution_evidence: "
                            "demonstrated_partial_resolution'; evidence that "
                            "a tension exists or that a check is planned does "
                            "not establish resolution"
                        )
        if name == "register_prior":
            val = kwargs.get("value")
            if val is None and len(node.args) >= 2:
                val = node.args[1]
            if not (
                isinstance(val, ast.Constant)
                and isinstance(val.value, (int, float))
                and not isinstance(val.value, bool)
                and 0.0 <= val.value <= 1.0
            ):
                violations.append(
                    f"line {node.lineno}: register_prior value must be a "
                    "literal probability in [0, 1]; indirection defeats "
                    "the audit"
                )
        note_name = "justification" if name == "register_prior" else "rationale"
        note = kwargs.get(note_name)
        if note is None:
            violations.append(f"line {node.lineno}: {name} has no {note_name}")
        elif isinstance(note, ast.Constant) and isinstance(note.value, str):
            if not split_rationale(note.value)[1]:
                violations.append(
                    f"line {node.lineno}: {name} {note_name} does not end "
                    "with an 'anchor: <reference>' note"
                )
            elif name == "infer":
                if not has_reader_reasoning(note.value):
                    violations.append(
                        f"line {node.lineno}: infer rationale must declare an "
                        "authored likelihood explanation before its trailing "
                        "anchor using 'reader_reasoning: <why the evidence "
                        "changes the hypothesis>'; an anchor or criterion label "
                        "alone is not reader-facing reasoning"
                    )
            elif name == "observe":
                try:
                    parse_evidence_family_rationale(note.value)
                except ValueError as exc:
                    violations.append(f"line {node.lineno}: {exc}")
        else:
            violations.append(
                f"line {node.lineno}: {name} {note_name} is not a literal "
                "string; the discipline requires a literal note ending "
                "with an anchor"
            )
        if name == "infer":
            hyp = kwargs.get("hypothesis")
            h = kwargs.get("p_e_given_h")
            nh = kwargs.get("p_e_given_not_h")
            is_strong_raise = (
                isinstance(h, ast.Constant)
                and isinstance(nh, ast.Constant)
                and (h.value, nh.value) == (0.9, 0.03)
            )
            if (
                hyp is not None
                and not isinstance(hyp, ast.Name)
                and not is_strong_raise  # strong raise already a violation
            ):
                review_flags.append(
                    f"line {node.lineno}: infer hypothesis is not a plain "
                    "claim variable; reviewer should confirm the update "
                    "target"
                )
    return violations, review_flags


def scan_package_discipline(package_dir: Path) -> tuple[list[str], list[str]]:
    """Run the static discipline scan over every module under src/."""
    violations: list[str] = []
    review_flags: list[str] = []
    src = package_dir / "src"
    if not src.is_dir():
        return violations, review_flags
    for module in sorted(src.rglob("*.py")):
        source = module.read_text(encoding="utf-8")
        rel = module.relative_to(package_dir)
        # A compile may overwrite an earlier graph. Catch named planning
        # axes before compiling, even in exploratory mode. The compiled
        # checks are still authoritative for dynamically created claims.
        try:
            tree = ast.parse(source)
        except SyntaxError:
            pass  # scan_discipline reports the syntax error.
        else:
            for node in ast.walk(tree):
                if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                    field = resource_field(node.id)
                elif (isinstance(node, ast.keyword) and node.arg == "title"
                      and isinstance(node.value, ast.Constant)):
                    field = resource_field(node.value.value)
                else:
                    continue
                if field:
                    raise ValueError(f"{rel}:{node.lineno}: {field} is for planning only. "
                                     "Preserve this package and assess scientific merit separately")
        got_violations, got_flags = scan_discipline(source)
        violations.extend(f"{rel}: {v}" for v in got_violations)
        review_flags.extend(f"{rel}: {f}" for f in got_flags)
    return violations, review_flags


def run_stage(gaia_bin: str, stage: list[str], package_dir: Path) -> None:
    """Run one gaia CLI stage; on failure print a readable diagnosis."""
    cmd = [gaia_bin, *stage, str(package_dir)]
    try:
        result = subprocess.run(
            cmd, capture_output=True, text=True, timeout=600, check=False
        )
    except subprocess.TimeoutExpired as exc:
        sys.stderr.write(
            f"error: `{' '.join(cmd)}` timed out after 600 s. A healthy "
            "package of this kind finishes in seconds; inspect the package "
            "or the Gaia installation before retrying.\n"
        )
        raise SystemExit(2) from exc
    if result.returncode != 0:
        sys.stderr.write(
            f"error: `{' '.join(cmd)}` failed (exit {result.returncode}).\n"
            f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}\n"
            "Fix the graph before extracting a posterior; a posterior from a "
            "package that fails compile or check is not a result.\n"
        )
        raise SystemExit(2)
    sys.stderr.write(f"ok: {' '.join(stage)}\n")


def render_optional(
    cmd: list[str],
    note: str,
    timeout: int = 120,
) -> bool:
    """Run one presentation-render command; never fatal. Returns True on success.

    Rendering is a viewability nicety, not part of the posterior: a failure
    here (a missing optional dependency such as Graphviz, a renderer defect, a
    hang) is reported to stderr and skipped, never a reason to withhold a sound
    posterior. Contrast `run_stage`, which is fatal because compile/check/infer
    gate the result. The timeout is short by design — a healthy render finishes
    in seconds, and an optional graph must not hold a sound posterior hostage.
    """
    try:
        result = subprocess.run(
            cmd, capture_output=True, text=True, timeout=timeout, check=False
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        sys.stderr.write(f"render skipped ({note}): {exc}\n")
        return False
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip().splitlines()
        tail = detail[-1] if detail else f"exit {result.returncode}"
        sys.stderr.write(f"render skipped ({note}): {tail}\n")
        return False
    sys.stderr.write(f"ok: render {note}\n")
    return True


def render_to_file(
    cmd_for_tmp,
    final_path: Path,
    note: str,
    timeout: int,
) -> None:
    """Run one renderer into `final_path` atomically.

    `cmd_for_tmp` maps a temporary output path to the argv that renders into
    it. A stale or half-written render must never survive: the report may link
    the file as "the graph the posterior came from," so a failed render must
    leave NO file rather than an old one. Remove any prior output, render to a
    temp sibling, and move it onto the final path only on success.
    """
    tmp_path = final_path.with_suffix(final_path.suffix + ".tmp")

    def cleanup(target: Path, when: str) -> None:
        # Never fatal: rendering is optional by contract, and a cleanup
        # failure (permissions, a directory squatting on the name) must not
        # withhold a sound posterior. The warning names what remains.
        try:
            target.unlink()
        except FileNotFoundError:
            pass
        except OSError as exc:
            print(f"warning: could not remove {when} {target.name}: {exc}", file=sys.stderr)

    for stale in (final_path, tmp_path):
        cleanup(stale, "stale")
    ok = render_optional(cmd_for_tmp(tmp_path), note, timeout)
    if ok and tmp_path.exists():
        try:
            tmp_path.replace(final_path)
        except OSError as exc:
            print(f"warning: could not move {tmp_path.name} into place: {exc}", file=sys.stderr)
            cleanup(tmp_path, "orphaned")
    else:
        cleanup(tmp_path, "failed-render")


def render_graph(
    gaia_bin: str,
    package_dir: Path,
    project_root: Path,
    timeout: int = 120,
) -> None:
    """Emit human-viewable renderings of the argument graph after inference.

    Four best-effort outputs, in decreasing portability:
    - `argument-graph.html`: a single-file interactive render of the argument
      graph — full statement text on every card, update direction and strength
      on the edges, click-through to likelihoods, rationales, and anchors.
      Built by the sibling `render_argument_graph.py` from the compiled IR and
      the fresh beliefs; needs nothing beyond this Python.
    - `starmap.svg`: gaia's static figure — additionally needs Graphviz on PATH.
    - `docs/detailed-reasoning.md`: Gaia's exact detailed-reasoning source.
    - `docs/detailed-reasoning.html`: a static, self-contained browser page
      generated from that exact Markdown by the sibling renderer. Its manifest
      binds current beliefs, Markdown, and HTML bytes; Pandoc, Mermaid CLI, and
      the pinned sanitizer are optional presentation dependencies.

    None gate the posterior; each prints where it wrote or why it was skipped.
    The two graph files are written atomically so a failed render never leaves
    a stale graph the report could mislink.
    """
    scripts_dir = Path(__file__).resolve().parent
    renderer = scripts_dir / "render_argument_graph.py"
    detailed_renderer = scripts_dir / "render_detailed_reasoning.py"
    # Detailed reasoning renders FIRST. Refuse an indirect docs directory
    # before cleanup or before Gaia can write through it; presentation output
    # must never mutate a path outside the package.
    docs_candidate = package_dir / "docs"
    try:
        if docs_candidate.is_symlink():
            raise ValueError("indirect docs directory")
        docs_candidate.mkdir(exist_ok=True)
        docs_dir = docs_candidate.resolve(strict=True)
        docs_dir.relative_to(package_dir)
        if not docs_dir.is_dir():
            raise ValueError("docs path is not a directory")
    except (OSError, ValueError) as exc:
        docs_dir = None
        print(
            f"render skipped (detailed reasoning): unsafe docs directory ({exc})",
            file=sys.stderr,
        )

    # Same no-stale-file rule as render_to_file, applied on both sides of
    # Gaia's render. An old document is never rebound to current beliefs.
    def drop_detailed_reasoning(when: str) -> None:
        if docs_dir is None:
            return
        for name in (
            DETAILED_MARKDOWN_NAME,
            DETAILED_HTML_NAME,
            DETAILED_HTML_NAME + ".tmp",
            DETAILED_MANIFEST_NAME,
            DETAILED_MANIFEST_NAME + ".tmp",
            DETAILED_LEGACY_STAMP_NAME,
        ):
            target = docs_dir / name
            try:
                target.unlink()
            except FileNotFoundError:
                pass
            except OSError as exc:
                print(
                    f"warning: could not remove {when} {name}: {exc}",
                    file=sys.stderr,
                )

    # Three-valued fingerprint: a hash, confirmed absence, or an unknown
    # read failure. An unknown pre-state can never prove a fresh write.
    UNREADABLE = object()

    def detailed_reasoning_sha():
        if docs_dir is None:
            return UNREADABLE
        try:
            return hashlib.sha256(
                (docs_dir / DETAILED_MARKDOWN_NAME).read_bytes()
            ).hexdigest()
        except FileNotFoundError:
            return None
        except OSError:
            return UNREADABLE

    if docs_dir is not None:
        drop_detailed_reasoning("previous")
        survivor_sha = detailed_reasoning_sha()
        docs_ok = render_optional(
            [gaia_bin, "run", "render", "--target", "docs", str(package_dir)],
            "detailed reasoning -> docs/",
            timeout,
        )
        rendered_sha = detailed_reasoning_sha()
    else:
        survivor_sha = rendered_sha = UNREADABLE
        docs_ok = False
    if (
        docs_dir is not None
        and docs_ok
        and rendered_sha is not None
        and rendered_sha is not UNREADABLE
        and survivor_sha is not UNREADABLE
        and rendered_sha != survivor_sha
    ):
        try:
            markdown_text = (docs_dir / DETAILED_MARKDOWN_NAME).read_text(
                encoding="utf-8"
            )
            nonportable = portability_violation(markdown_text)
        except (OSError, UnicodeError) as exc:
            print(
                f"warning: could not validate {DETAILED_MARKDOWN_NAME}: {exc}",
                file=sys.stderr,
            )
            drop_detailed_reasoning("unreadable")
        else:
            if nonportable:
                print(
                    "render skipped (detailed reasoning HTML): "
                    f"{DETAILED_MARKDOWN_NAME} contains a {nonportable}",
                    file=sys.stderr,
                )
                drop_detailed_reasoning("non-portable")
            else:
                # The standalone script bounds each Pandoc/mmdc subprocess.
                # Its outer budget covers uv bootstrap, both version probes,
                # two Pandoc passes, and every Mermaid block rather than
                # reusing a single-stage timeout for the whole pipeline.
                mermaid_stages = max(1, markdown_text.lower().count("mermaid"))
                outer_timeout = timeout * (6 + mermaid_stages) + 60
                render_optional(
                    [
                        "uv",
                        "run",
                        "--quiet",
                        "--script",
                        str(detailed_renderer),
                        "--package",
                        str(package_dir),
                        "--timeout",
                        str(timeout),
                    ],
                    "detailed reasoning HTML -> docs/detailed-reasoning.html",
                    outer_timeout,
                )
    elif docs_dir is not None and not docs_ok:
        drop_detailed_reasoning("partial")
    render_to_file(
        lambda tmp: [
            sys.executable,
            str(renderer),
            "--package",
            str(package_dir),
            "--project-root",
            str(project_root),
            "--out",
            str(tmp),
        ],
        package_dir / "argument-graph.html",
        "interactive graph -> argument-graph.html",
        timeout,
    )
    # Runs from before this renderer existed left a starmap.html next to the
    # package; drop it so a stale interactive graph cannot shadow the fresh
    # one. Same never-fatal rule as every other optional-render cleanup.
    try:
        (package_dir / "starmap.html").unlink()
    except FileNotFoundError:
        pass
    except OSError as exc:
        print(f"warning: could not remove legacy starmap.html: {exc}", file=sys.stderr)
    render_to_file(
        lambda tmp: [
            gaia_bin,
            "inspect",
            "starmap",
            "--format",
            "svg",
            "--out",
            str(tmp),
            str(package_dir),
        ],
        package_dir / "starmap.svg",
        "figure -> starmap.svg (needs graphviz)",
        timeout,
    )


def extract_worth_belief(
    beliefs: dict, worth_label: str, *, root_id: str | None = None, ir_hash: str | None = None,
) -> float:
    """Read the same root probability used by the graph and detailed page."""
    value, _ = checked_beliefs(beliefs, worth_label, root_id=root_id, ir_hash=ir_hash)
    return value


def count_observations(ir: dict) -> int:
    """Raw diagnostic only, including disconnected observation supports."""
    count = 0
    for knowledge in ir.get("knowledges", []):
        metadata = knowledge.get("metadata") or {}
        for support in metadata.get("supported_by", []) or []:
            if support.get("pattern") == "observation":
                count += 1
    return count


def find_project_root(start: Path) -> Path | None:
    """Nearest ancestor of ``start`` (inclusive) containing ``.nullius/``.

    ``.nullius/`` is the project-root marker written by ``nullius init``;
    it is what makes a ``project://`` reference resolvable on any machine
    the project is synced to.
    """
    for candidate in (start, *start.parents):
        if (candidate / ".nullius").is_dir():
            return candidate
    return None


def package_ref(package_dir: Path, project_root: Path, ir_pin: str) -> str:
    """Build the machine-portable ``project://`` package reference.

    The path is RELATIVE to the project root so the reference survives the
    project being synced to another machine (an absolute path would not);
    the ``#sha256:`` fragment pins the exact compiled graph regardless of
    location. Segments are percent-encoded so the result is a valid URI
    even for paths with spaces (the engine validates format "uri").
    """
    package_resolved = package_dir.resolve()
    root_resolved = project_root.resolve()
    try:
        rel = package_resolved.relative_to(root_resolved)
    except ValueError:
        raise ValueError(
            f"package {package_resolved} is not under the project root "
            f"{root_resolved}; a machine-portable reference requires the "
            "package inside the project (move it, or pass the correct "
            "--project-root)"
        ) from None
    if rel == Path("."):
        raise ValueError(
            "the package directory IS the project root; the package must "
            "be a subdirectory of the project (e.g. argument-graphs/<slug>-gaia)"
        )
    return f"project://{quote(rel.as_posix(), safe='/')}#{ir_pin}"


def extraction_digest(posterior: dict) -> str:
    """Bind the declared scope, or reproduce an unscoped historical digest."""
    # Preserve every bit even where Python and JavaScript format numbers differently.
    basis = {
        **{k: v for k, v in posterior["extraction"].items() if k != "digest"},
        "gaia_package_ref": posterior["gaia_package_ref"],
        "evidence_count": posterior["evidence_count"],
        "value_hex": struct.pack(">d", posterior["value"]).hex(),
    }
    if "assessment_scope" in posterior:
        basis["assessment_scope"] = posterior["assessment_scope"]
    encoded = json.dumps(basis, sort_keys=True, separators=(",", ":")).encode()
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def extract_posterior(
    package_dir: Path, worth_label: str, project_root: Path,
    *, campaign_id: str | None = None, node_id: str | None = None,
    revision: int | None = None,
    materials: dict[str, Material] | None = None,
) -> dict:
    """Extract both quantities from a single pair of graph and belief files."""
    gaia_dir = package_dir / ".gaia"
    graph = {}
    for key, name in (("ir_ref", "ir.json"), ("beliefs_ref", "beliefs.json")):
        path = gaia_dir / name
        if not path.is_file():
            raise FileNotFoundError(f"missing {path}; run the inference stages first")
        if not path.resolve().is_relative_to(package_dir.resolve()):
            raise ValueError(f"{name} escapes the graph package")
        graph[key] = Material(path, project_root, name)
    ir_bytes = graph["ir_ref"].data
    ir = load_compiled_ir(ir_bytes)
    root = require_unique_exported_root(ir, worth_label)
    require_idea_specific_reasoning_claims(ir)
    require_authored_infer_rationales(ir)
    records = audit_evidence_families(ir, worth_label)
    if missing := unassessed_criteria(records):
        sys.stderr.write(
            f"Unknown from the recorded observations: {', '.join(missing)}. "
            "Missing evidence carries no penalty.\n"
        )
    evidence_count = count_root_evidence_families(records)
    if len(records) != evidence_count:
        sys.stderr.write(
            f"raw_observation_count={len(records)}, evidence_count={evidence_count}. "
            "Only families with a unique path to the exported root count for ranking.\n"
        )
    beliefs = json.loads(graph["beliefs_ref"].data)
    if isinstance(beliefs, dict) and isinstance(beliefs.get("beliefs"), list):
        for item in beliefs["beliefs"]:
            if isinstance(item, dict) and any(
                resource_field(item.get(key)) for key in ("knowledge_id", "label", "title")
            ):
                raise ValueError("beliefs.json includes historical planning criteria. "
                                 "Recompute the scientific graph in a separate package")
    value = extract_worth_belief(beliefs, worth_label, root_id=root["id"], ir_hash=ir["ir_hash"])
    posterior = {
        "value": value,
        "evidence_count": evidence_count,
        "gaia_package_ref": package_ref(
            package_dir, project_root, compiled_ir_pin(ir_bytes)
        ),
    }
    if any(v is not None for v in (campaign_id, node_id, revision)):
        if (not campaign_id or not node_id or type(revision) is not int or revision < 1):
            raise ValueError("writeback needs --campaign-id, --node-id and a positive --revision together")
        posterior["assessment_scope"] = ASSESSMENT_SCOPE
        posterior["extraction"] = {
            "campaign_id": campaign_id, "node_id": node_id, "revision": revision,
            "root_label": worth_label, "version": 1,
            **{key: item.ref for key, item in graph.items()},
        }
        posterior["extraction"]["digest"] = extraction_digest(posterior)
    if materials is not None:
        materials.update(graph)
    return posterior


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--campaign-id", help="campaign receiving this posterior")
    parser.add_argument("--node-id", help="node receiving this posterior")
    parser.add_argument("--revision", type=int, help="node revision reviewed for this extraction")
    parser.add_argument(
        "--package", required=True, help="path to the Gaia package directory"
    )
    parser.add_argument(
        "--gaia-bin",
        default=None,
        help="path to the gaia executable (default: $GAIA_BIN, then PATH)",
    )
    parser.add_argument(
        "--output",
        default=None,
        help="optional file to write the posterior JSON to (stdout always)",
    )
    parser.add_argument(
        "--project-root",
        default=None,
        help="project root the package reference is made relative to "
        "(default: the nearest ancestor of the package containing "
        ".nullius/). The reference must be machine-portable — research "
        "projects sync across machines — so there is no absolute-path "
        "fallback",
    )
    parser.add_argument(
        "--allow-discipline-warnings",
        action="store_true",
        help="downgrade statically certain discipline violations "
        "(off-grade pairs, missing trailing anchor notes) from a refusal "
        "to warnings; an explicit, logged exception for deliberate "
        "exploration only",
    )
    parser.add_argument(
        "--no-render",
        action="store_true",
        help="skip the post-inference graph rendering (the interactive "
        "argument-graph HTML, the static SVG figure, and the "
        "detailed-reasoning docs); the posterior is unaffected",
    )
    parser.add_argument(
        "--render-timeout",
        type=int,
        default=120,
        help="per-render timeout in seconds (default: 120); a healthy render "
        "finishes in seconds and an optional graph must not delay the posterior",
    )
    args = parser.parse_args(argv)
    if any(v is not None for v in (args.campaign_id, args.node_id, args.revision)):
        if not args.campaign_id or not args.node_id or not args.revision or args.revision < 1:
            parser.error("provide --campaign-id, --node-id and a positive --revision together")

    package_dir = Path(args.package).resolve()
    if not package_dir.is_dir():
        sys.stderr.write(f"error: package directory not found: {package_dir}\n")
        return 2

    if args.project_root:
        project_root = Path(args.project_root).resolve()
        if not project_root.is_dir():
            sys.stderr.write(
                f"error: project root not found: {project_root}\n"
            )
            return 2
    else:
        project_root = find_project_root(package_dir)
        if project_root is None:
            sys.stderr.write(
                "error: no project root found: no ancestor of "
                f"{package_dir} contains .nullius/. The package reference "
                "is project-relative so it stays valid when the project "
                "syncs to another machine; put the package inside a "
                "nullius project, or pass --project-root explicitly.\n"
            )
            return 2

    # Gaia writes compiled artifacts. Reject a misplaced package before any build.
    if project_root not in package_dir.parents:
        sys.stderr.write("error: the package must be a subdirectory of the project root\n")
        return 2

    try:
        # A revised module inside a historical package must not silently
        # replace its original compiled graph or beliefs.
        previous_ir = package_dir / ".gaia" / "ir.json"
        if previous_ir.is_file():
            if not previous_ir.resolve().is_relative_to(package_dir):
                raise ValueError("ir.json escapes the graph package")
            prior = load_compiled_ir(previous_ir.read_bytes())
            require_scientific_inputs(compiled_knowledge_map(prior))
        violations, review_flags = scan_package_discipline(package_dir)
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 2
    gaia_bin = resolve_gaia_bin(args.gaia_bin)
    check_gaia_version(gaia_bin)
    for finding in review_flags:
        sys.stderr.write(f"discipline review flag: {finding}\n")
    for finding in violations:
        sys.stderr.write(f"discipline violation: {finding}\n")
    if violations and not args.allow_discipline_warnings:
        sys.stderr.write(
            f"{len(violations)} discipline violation(s): fix the grades "
            "and anchor notes, or re-run with "
            "--allow-discipline-warnings for a deliberate, logged "
            "exception. Refusing to extract a posterior from a graph "
            "that breaks the discipline.\n"
        )
        return 2
    if violations:
        sys.stderr.write(
            f"{len(violations)} discipline violation(s) allowed by "
            "--allow-discipline-warnings; the posterior will be marked "
            "exploration-only and cannot be written to the idea store.\n"
        )

    run_stage(gaia_bin, ["build", "compile"], package_dir)
    try:
        compiled_bytes = (package_dir / ".gaia" / "ir.json").read_bytes()
        compiled_ir = load_compiled_ir(compiled_bytes)
        require_unique_exported_root(compiled_ir)
        require_idea_specific_reasoning_claims(compiled_ir)
        require_authored_infer_rationales(compiled_ir)
        audit_evidence_families(compiled_ir)
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 2
    run_stage(gaia_bin, ["build", "check"], package_dir)
    beliefs_path = package_dir / ".gaia" / "beliefs.json"
    try:
        previous = beliefs_path.stat() if beliefs_path.is_file() else None
        run_stage(gaia_bin, ["run", "infer"], package_dir)
        current = beliefs_path.stat()
        if (previous is not None and previous.st_ino == current.st_ino
                and previous.st_mtime_ns == current.st_mtime_ns
                and previous.st_ctime_ns == current.st_ctime_ns):
            raise ValueError("inference did not refresh beliefs.json")
        materials = {}
        posterior = extract_posterior(
            package_dir, "worth", project_root,
            campaign_id=args.campaign_id, node_id=args.node_id, revision=args.revision,
            materials=materials,
        )
        if posterior["gaia_package_ref"] != package_ref(package_dir, project_root, compiled_ir_pin(compiled_bytes)):
            raise ValueError("compiled graph changed during inference")
        if "extraction" in posterior and not violations:
            for item in materials.values():
                item.preserve()
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 2

    if not args.no_render:
        render_graph(gaia_bin, package_dir, project_root, args.render_timeout)

    if violations:
        # A posterior extracted over allowed violations is exploration
        # material: mark the reference so the writeback contract refuses it.
        posterior.pop("extraction", None)
        posterior.pop("assessment_scope", None)
        posterior["gaia_package_ref"] = (
            "exploration-only:" + posterior["gaia_package_ref"]
        )

    payload = json.dumps(posterior, indent=2, sort_keys=True)
    print(payload)
    if args.output:
        Path(args.output).write_text(payload + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
