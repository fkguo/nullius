#!/usr/bin/env python3
"""
Independent reproduction gate for full_access team-cycle runs.

Layer 1 — artifact presence (per member):
  - evidence.outputs_produced must contain at least one file under:
      artifacts/runs/<run_id>/research_team/<member_id>/independent/
    (excluding script files like .py/.jl/.sh)
  - that file must exist on disk

Layer 2 — source-grounded independence assessment (fail closed):
  - Declared tested-kernel call-through remains rejected.
  - Shared modules/includes are risk locators, not automatic rejection.
  - A fresh assessor examines exact reproduction source and execution/input evidence;
    every member needs substantive source spans and reasons for input, execution,
    construction, method applicability and diagnostic power, without unresolved defects.
  - SHA-256 binds the assessment to current source/evidence bytes. Shared hashes
    establish neither semantic reading nor dependence by themselves.
  - At least two assessed independent evidence lanes are required.

Resolution discipline (printed on failure): when two reproductions disagree,
locate the FIRST diverging intermediate quantity by tracing both paths;
never settle a disagreement by majority vote across copies of the same
kernel, and never by re-running until agreement.

Machine verdict:
  Emits a `convergence_gate_result_v1` JSON object on stdout (and to
  --out-json when given) whenever the gate actually evaluates
  (PASS / FAIL / input error). Human diagnostics go to stderr. On SKIP
  (feature disabled or review_access_mode != full_access) no verdict is
  emitted: nothing was evaluated.

Exit codes:
  0  PASS (or SKIP)
  1  FAIL (missing independent reproduction artifact, or not_independent)
  2  Input / execution error
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import sys
import subprocess
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from convergence_schema import (  # type: ignore
    build_gate_meta,
    default_member_status,
    emit_convergence_result,
    validate_convergence_result,
)
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "derivation-verify" / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "review-swarm" / "scripts" / "bin"))
from independence import assessed_indices, independence_record, method_risk_passes, occurs_in

from team_config import load_strict_team_config as load_team_config, review_config_identity  # type: ignore
from reproduction_comparison import current_inputs
from member_evidence import validate_original_transport, original_source_origin
from source_inputs import local_source_closure

MEMBERS = ("member_a", "member_b")

# Source files parsed for import/include statements (K2/K3) and scanned for
# declared kernel usage (K1). Code-like extensions only: prose files (.md,
# .txt) mentioning a kernel name are not load statements.
_PARSE_EXTS = {".py", ".jl"}
_SHELL_EXTS = {".sh", ".bash", ".zsh"}
_K1_SCAN_EXTS = _PARSE_EXTS | _SHELL_EXTS | {
    ".r", ".R", ".m", ".wl", ".wls", ".nb", ".ipynb",
    ".c", ".cc", ".cpp", ".h", ".hpp", ".f", ".f90", ".f95",
    ".rs", ".go", ".js", ".ts",
}
_HASH_COMMENT_EXTS = _PARSE_EXTS | _SHELL_EXTS | {".r", ".R"}
_SLASH_COMMENT_EXTS = {".c", ".cc", ".cpp", ".h", ".hpp", ".rs", ".go", ".js", ".ts"}
_MAX_SOURCE_BYTES = 2_000_000
_MAX_SOURCES_PER_MEMBER = 500

_PY_IMPORT_RE = re.compile(
    r"^\s*import\s+([A-Za-z_][\w.]*(?:\s+as\s+\w+)?(?:\s*,\s*[A-Za-z_][\w.]*(?:\s+as\s+\w+)?)*)"
)
_PY_FROM_RE = re.compile(r"^\s*from\s+(\.*)([A-Za-z_][\w.]*)?\s+import\b")
_JL_USING_RE = re.compile(r"^\s*(?:using|import)\s+([^#]+)")
_JL_INCLUDE_RE = re.compile(r"""\bincludet?\(\s*["']([^"']+)["']\s*\)""")
_SH_SOURCE_RE = re.compile(r"""^\s*(?:source|\.)\s+["']?([^\s"']+)""")
_R_SOURCE_RE = re.compile(r"""\bsource\(\s*["']([^"']+)["']""")
_R_LIBRARY_RE = re.compile(r"""\b(?:library|require)\(\s*["']?([A-Za-z][\w.]*)["']?\s*[,)]""")
_WL_GET_RE = re.compile(r"""\b(?:Get|Needs)\[\s*"([^"]+)"\s*[,\]]""")
_WL_LTLT_RE = re.compile(r"<<\s*([^\s;\]\"]+)")
# Language-agnostic "this line loads code" hint for the K1 declared-kernel
# scan (covers Mathematica Get/Needs/<<, R library/require, etc.).
_LOADER_HINT_RE = re.compile(
    r"(?:\b(?:import|using|include|includet|source|require|library|Get|Needs)\b|<<)"
)
# Python static import/from are covered precisely by the structured parser, so
# the K1 line scan for .py only hunts DYNAMIC loads — this keeps a docstring or
# string literal that merely mentions the kernel ("we import mykernel to
# compare") from producing a false FAIL, while still catching
# importlib.import_module("kernel") / __import__("kernel") call-throughs.
_PY_DYNAMIC_IMPORT_RE = re.compile(r"\b(?:importlib|__import__|import_module)\b")

# Directories whose package manifests are never project-local kernel sources
# (run artifacts, reviewer workspaces, vendored deps, caches).
_PRUNE_DIRS = {
    ".git", "artifacts", "team", "references", "node_modules", ".venv", "venv",
    "__pycache__", ".nullius", ".tmp", ".pytest_cache", ".serena",
    "knowledge_base", "knowledge_graph",
}


@dataclass(frozen=True)
class Issue:
    member: str
    message: str


@dataclass
class MemberSources:
    member: str
    root: Path
    # successfully scanned source files -> their (comment-bearing) lines
    files: list[Path] = field(default_factory=list)
    lines: dict[Path, list[str]] = field(default_factory=dict)
    # sources that could NOT be scanned (oversized / unreadable / beyond cap);
    # with declared kernels these fail closed as UNVERIFIABLE_INDEPENDENCE.
    skipped: list[str] = field(default_factory=list)
    # top-level import/using module names -> first "file:line" seen
    modules: dict[str, str] = field(default_factory=dict)
    # FULL dotted module names (e.g. "pkg.kernel") -> first "file:line" seen;
    # used by K1 so a dotted declared kernel cannot hide behind its top-level.
    modules_full: dict[str, str] = field(default_factory=dict)
    # resolved include/source paths -> first "file:line" seen
    includes: dict[Path, str] = field(default_factory=dict)


def _parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--notes", type=Path, required=True, help="Notebook path (used to locate config and project root).")
    p.add_argument("--tag", required=True, help="Resolved tag (e.g. M2-r3).")
    p.add_argument("--member-a", type=Path, required=True, help="Member A evidence JSON path.")
    p.add_argument("--member-b", type=Path, required=True, help="Member B evidence JSON path.")
    p.add_argument("--project-root", type=Path, default=None, help="Override project root (default: config dir or notes dir).")
    p.add_argument(
        "--kernel-module",
        action="append",
        default=[],
        help="Declared kernel-under-test module/package name (repeatable). "
        "Merged with config independent_reproduction.kernel_modules.",
    )
    p.add_argument("--assessment", type=Path, default=None, help="Historical assessment to recheck; cannot supply current execution authority.")
    p.add_argument("--assessor-model", default=None, help="Explicit model for a fresh assessor invocation in this gate; absent means unavailable.")
    p.add_argument("--assessor-runner", type=Path, default=None, help="Explicit task runner for the fresh assessor.")
    p.add_argument("--assessor-timeout-secs", type=int, default=0,
                   help="Hard source-assessor deadline in seconds (0: no hard deadline).")
    p.add_argument("--assessor-context-bytes", type=int, default=None)
    p.add_argument("--assessor-context-tokens", type=int, default=200000)
    p.add_argument("--out-json", type=Path, default=None, help="Also write the convergence_gate_result_v1 JSON here.")
    return p.parse_args()


def _safe_tag(tag: str) -> str:
    t = tag.strip()
    if not re.fullmatch(r"[A-Za-z0-9._-]+", t) or t == "." or ".." in t:
        raise ValueError(f"tag must be one safe path segment using only [A-Za-z0-9._-], not '.' and no '..': {tag}")
    return t


def _load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8", errors="replace"))


def _project_root(notes: Path) -> Path:
    cfg = load_team_config(notes)
    cfg_path = getattr(cfg, "path", None)
    if isinstance(cfg_path, Path) and cfg_path.is_file():
        return cfg_path.parent.resolve()
    return notes.parent.resolve()


def _find_independent_outputs(ev: dict, prefix: str) -> list[str]:
    outs = ev.get("outputs_produced", [])
    if not isinstance(outs, list):
        return []
    found: list[str] = []
    for it in outs:
        if not isinstance(it, dict):
            continue
        p = str(it.get("path", "")).strip().replace("\\", "/")
        if not p.startswith(prefix):
            continue
        if p.lower().endswith((".py", ".jl", ".sh")):
            continue
        found.append(p)
    return found


# ---------------------------------------------------------------------------
# Layer 2: shared-kernel inheritance scan
# ---------------------------------------------------------------------------


def _config_kernel_modules(cfg: Any) -> list[str]:
    data = getattr(cfg, "data", {})
    if not isinstance(data, dict):
        raise ValueError("invalid configuration object")
    block = data.get("independent_reproduction", {})
    if not isinstance(block, dict):
        raise ValueError("independent_reproduction must be an object")
    mods = block.get("kernel_modules", [])
    if not isinstance(mods, list) or any(not isinstance(m, str) or not m.strip() for m in mods):
        raise ValueError("independent_reproduction.kernel_modules must be a list of nonempty strings")
    return [m.strip() for m in mods]


def _allowed_local_roots(cfg: Any, kernels: list[str]) -> set[str]:
    """Local roots both members may legitimately share (same list the
    logic_isolation gate uses). A DECLARED kernel module is never
    allowlistable: the kernel-under-test wins over the allowlist."""
    data = getattr(cfg, "data", {})
    if not isinstance(data, dict):
        raise ValueError("invalid configuration object")
    li = data.get("logic_isolation", {})
    if not isinstance(li, dict):
        raise ValueError("logic_isolation must be an object")
    roots = li.get("allowed_local_import_roots", ["shared_utils", "toolkit"])
    if not isinstance(roots, list) or any(not isinstance(x, str) or not x.strip() for x in roots):
        raise ValueError("logic_isolation.allowed_local_import_roots must be a list of nonempty strings")
    # A dotted declared kernel also strips its TOP-LEVEL root from the
    # allowlist: with kernel_modules=["shared_utils.kernel"] nothing under
    # shared_utils/ may be shared, or the kernel could be reached by path
    # through the allowlisted root.
    kernel_roots = {k.split(".", 1)[0] for k in kernels}
    return {x.strip() for x in roots} - set(kernels) - kernel_roots


def _strip_comment(line: str, ext: str) -> str:
    if ext in _HASH_COMMENT_EXTS:
        return line.split("#", 1)[0]
    if ext in _SLASH_COMMENT_EXTS:
        return line.split("//", 1)[0]
    return line


def _read_source(path: Path) -> tuple[str | None, str | None]:
    """Return (text, skip_reason). Exactly one side is non-None."""
    try:
        size = path.stat().st_size
        if size > _MAX_SOURCE_BYTES:
            return None, f"{path}: {size} bytes exceeds the {_MAX_SOURCE_BYTES}-byte scan cap"
        return path.read_text(encoding="utf-8", errors="replace"), None
    except OSError as e:
        return None, f"{path}: unreadable ({e})"


def _record_python_module(ms: MemberSources, full: str, where: str) -> None:
    full = full.strip()
    if not full:
        return
    ms.modules.setdefault(full.split(".", 1)[0], where)
    ms.modules_full.setdefault(full, where)


def _collect_python(ms: MemberSources, f: Path, text: str) -> None:
    """AST-first Python import extraction (aliased multi-imports included);
    falls back to line regexes when the file does not parse."""
    import ast

    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):
        for lineno, raw in enumerate(text.splitlines(), start=1):
            line = _strip_comment(raw, ".py")
            where = f"{f}:{lineno}"
            m = _PY_IMPORT_RE.match(line)
            if m:
                for name in re.split(r"\s*,\s*", m.group(1)):
                    _record_python_module(ms, name.split(" ", 1)[0], where)
            m = _PY_FROM_RE.match(line)
            if m and not m.group(1) and m.group(2):
                _record_python_module(ms, m.group(2), where)
        return

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                _record_python_module(ms, alias.name or "", f"{f}:{getattr(node, 'lineno', 1)}")
        elif isinstance(node, ast.ImportFrom):
            where = f"{f}:{getattr(node, 'lineno', 1)}"
            level = getattr(node, "level", 0) or 0
            mod = (node.module or "").strip()
            if level == 0 and mod:
                _record_python_module(ms, mod, where)
                for alias in node.names:
                    # `from pkg import kernel` may bind the pkg.kernel
                    # submodule: record the joined form for K1 dotted-kernel
                    # matching (modules_full only; top-level already recorded).
                    if alias.name and alias.name != "*":
                        ms.modules_full.setdefault(f"{mod}.{alias.name}", where)
            elif level >= 1:
                base = f.parent
                for _ in range(level - 1):
                    base = base.parent
                names = ([mod] if mod else []) + [f"{mod}.{alias.name}".strip(".") for alias in node.names if alias.name != "*"]
                for name in names:
                    target = base / Path(*name.split("."))
                    for cand in target.with_suffix(".py"), target / "__init__.py":
                        if cand.is_file():
                            ms.includes.setdefault(cand.resolve(), where)


def _collect_member_sources(member: str, root: Path) -> MemberSources:
    ms = MemberSources(member=member, root=root)
    if not root.is_dir():
        return ms
    found = [p for p in sorted(root.rglob("*")) if p.is_file() and p.suffix in _K1_SCAN_EXTS]
    if len(found) > _MAX_SOURCES_PER_MEMBER:
        ms.skipped.append(
            f"{len(found) - _MAX_SOURCES_PER_MEMBER} source files beyond the "
            f"{_MAX_SOURCES_PER_MEMBER}-file scan cap under {root}"
        )
        found = found[:_MAX_SOURCES_PER_MEMBER]
    for f in found:
        text, skip = _read_source(f)
        if text is None:
            ms.skipped.append(skip or f"{f}: unreadable")
            continue
        ms.files.append(f)
        ms.lines[f] = text.splitlines()
        ext = f.suffix
        if ext == ".py":
            _collect_python(ms, f, text)
            continue
        for lineno, raw in enumerate(ms.lines[f], start=1):
            line = _strip_comment(raw, ext)
            if not line.strip():
                continue
            where = f"{f}:{lineno}"
            if ext == ".jl":
                m = _JL_USING_RE.match(line)
                if m:
                    spec = m.group(1).split(":", 1)[0]
                    for name in re.split(r"\s*,\s*", spec):
                        name = name.strip()
                        if not name or name.startswith("."):
                            continue
                        top = name.split(".", 1)[0]
                        if re.fullmatch(r"[A-Za-z_]\w*", top):
                            ms.modules.setdefault(top, where)
                            if re.fullmatch(r"[A-Za-z_][\w.]*", name):
                                ms.modules_full.setdefault(name, where)
                for m in _JL_INCLUDE_RE.finditer(line):
                    inc = Path(m.group(1))
                    cand = inc if inc.is_absolute() else (f.parent / inc)
                    if cand.is_file():
                        ms.includes.setdefault(cand.resolve(), where)
            elif ext in _SHELL_EXTS:
                m = _SH_SOURCE_RE.match(line)
                if m:
                    inc = Path(m.group(1))
                    cand = inc if inc.is_absolute() else (f.parent / inc)
                    if cand.is_file():
                        ms.includes.setdefault(cand.resolve(), where)
            elif ext in {".r", ".R"}:
                for m in _R_SOURCE_RE.finditer(line):
                    inc = Path(m.group(1))
                    cand = inc if inc.is_absolute() else (f.parent / inc)
                    if cand.is_file():
                        ms.includes.setdefault(cand.resolve(), where)
                for m in _R_LIBRARY_RE.finditer(line):
                    ms.modules.setdefault(m.group(1), where)
                    ms.modules_full.setdefault(m.group(1), where)
            elif ext in {".m", ".wl", ".wls"}:
                for m in [*_WL_GET_RE.finditer(line), *_WL_LTLT_RE.finditer(line)]:
                    arg = m.group(1).strip()
                    if arg.endswith("`"):
                        # Context form: Needs["Pkg`"] / Get["Pkg`Sub`"] — a module name.
                        ctx = arg.strip("`")
                        top = ctx.split("`", 1)[0]
                        if re.fullmatch(r"[A-Za-z][\w$]*", top):
                            ms.modules.setdefault(top, where)
                            ms.modules_full.setdefault(ctx.replace("`", "."), where)
                    else:
                        inc = Path(arg)
                        cand = inc if inc.is_absolute() else (f.parent / inc)
                        if cand.is_file():
                            ms.includes.setdefault(cand.resolve(), where)
    return ms


def _module_chain_overlap(full: str, kernel: str) -> bool:
    """True when a loaded module and a declared kernel overlap along the
    dotted chain: loading `pkg.kernel`, a submodule of it, or a parent
    package that contains it are all call-through risks (fail-closed)."""
    return full == kernel or full.startswith(kernel + ".") or kernel.startswith(full + ".")


def _include_matches_kernel(inc: Path, kernel: str) -> bool:
    """True when an included/sourced path names the declared kernel — the
    dotted form matches a consecutive path window (`pkg.kernel` matches
    .../pkg/kernel.jl), so a dotted kernel cannot hide behind a path spelling."""
    kparts = kernel.split(".")
    parts = list(inc.parts)
    n = len(kparts)
    if n == 1:
        return any(part == kernel or Path(part).stem == kernel for part in parts)
    for i in range(len(parts) - n + 1):
        window = parts[i : i + n]
        if list(window[:-1]) == kparts[:-1] and (
            window[-1] == kparts[-1] or Path(window[-1]).stem == kparts[-1]
        ):
            return True
    return False


def _kernel_line_regex(kernel: str) -> re.Pattern[str]:
    alts = [rf"\b{re.escape(kernel)}\b"]
    if "." in kernel:
        # A dotted kernel also appears in path spelling inside load statements
        # (include(".../pkg/kernel.jl")). Require TRUE path-segment boundaries:
        # the first segment must start right after a delimiter (slash, quote,
        # whitespace, bracket, start), and the last segment may carry at most
        # one final extension before a delimiter/end — so a SIBLING artifact
        # (pkg/kernel_extra.jl, pkg/kernel-extra.jl, pkg/kernel2.jl,
        # pkg/kernel.extra.jl) or an enclosing segment (my-pkg/kernel.jl for
        # kernel "pkg.kernel") never matches.
        seg = "/".join(re.escape(part) for part in kernel.split("."))
        alts.append(
            rf"(?<![^\s\"'(=,;:<\[/]){seg}(?:\.[A-Za-z0-9]{{1,8}})?(?![^\s\"'),;:>\]/])"
        )
    return re.compile("|".join(alts))


def _scan_declared_kernels(ms: MemberSources, kernels: list[str]) -> list[Issue]:
    """K1: any load-like reference to a declared kernel-under-test module."""
    issues: list[Issue] = []
    if not kernels:
        return issues
    kernel_res = {k: _kernel_line_regex(k) for k in kernels}
    seen: set[tuple[str, str]] = set()

    for full, where in ms.modules_full.items():
        for k in kernels:
            if _module_chain_overlap(full, k) and (ms.member, k) not in seen:
                seen.add((ms.member, k))
                issues.append(Issue(ms.member, f"SHARED_KERNEL_INHERITANCE: reproduction imports declared kernel-under-test module '{k}' (via '{full}', {where})"))
    for inc, where in ms.includes.items():
        for k in kernels:
            if (ms.member, k) in seen:
                continue
            if _include_matches_kernel(inc, k):
                seen.add((ms.member, k))
                issues.append(Issue(ms.member, f"SHARED_KERNEL_INHERITANCE: reproduction includes declared kernel-under-test file for '{k}' ({where})"))
    for f in ms.files:
        ext = f.suffix
        # For .py the structured parser above already covers static imports;
        # the line scan only hunts dynamic loads (importlib / __import__), so
        # a string literal or docstring mentioning the kernel cannot fail the
        # gate. Other languages keep the broad loader hint.
        hint_re = _PY_DYNAMIC_IMPORT_RE if ext == ".py" else _LOADER_HINT_RE
        for lineno, raw in enumerate(ms.lines.get(f, []), start=1):
            line = _strip_comment(raw, ext)
            if not line.strip() or not hint_re.search(line):
                continue
            for k, kre in kernel_res.items():
                if (ms.member, k) in seen:
                    continue
                if kre.search(line):
                    seen.add((ms.member, k))
                    issues.append(Issue(ms.member, f"SHARED_KERNEL_INHERITANCE: reproduction source loads declared kernel-under-test '{k}' ({f}:{lineno}: {line.strip()[:120]})"))
    return issues


def _resolve_project_module(name: str, project_root: Path) -> Path | None:
    """Resolve a module name to a project-local source ONLY through the
    layouts a bare `import`/`using`/`library` can actually reach (project
    root, src/ layout, package manifests at root or one level down). An
    unrelated basename collision deep in the tree (e.g. docs/numpy.py) is
    NOT importable by that name and must not flag a shared third-party
    import. A dotted name resolves through its path spelling (pkg.kernel ->
    pkg/kernel.py), which also covers Python namespace packages that have no
    __init__.py at the top level."""
    rel = name.replace(".", "/")
    candidates = (
        f"{rel}.py",
        f"{rel}/__init__.py",
        f"src/{rel}.py",
        f"src/{rel}/__init__.py",
        f"{rel}.jl",
        f"src/{rel}.jl",
        f"{rel}/src/{rel}.jl",
        f"{rel}.R",
        f"{rel}.r",
        f"src/{rel}.R",
        f"{rel}.m",
        f"{rel}.wl",
        f"{rel}.wls",
        f"src/{rel}.m",
        f"src/{rel}.wl",
    )
    for rel in candidates:
        p = project_root / rel
        if p.is_file():
            return p
    manifests = (
        ("Project.toml", r'(?m)^\s*name\s*=\s*"([^"]+)"'),
        ("DESCRIPTION", r"(?m)^Package:\s*([A-Za-z][\w.]*)"),
    )
    for fname, pattern in manifests:
        for mf in (project_root / fname, *sorted(project_root.glob(f"*/{fname}"))):
            if not mf.is_file():
                continue
            rel_parts = mf.relative_to(project_root).parts[:-1]
            if any(part in _PRUNE_DIRS or part.startswith(".") for part in rel_parts):
                continue
            try:
                m = re.search(pattern, mf.read_text(encoding="utf-8", errors="replace"))
            except OSError:
                m = None
            if m and m.group(1) == name:
                return mf
    return None


def _member_shadows(ms: MemberSources, name: str) -> bool:
    """True when the member's own independent/ dir carries a module of this name."""
    base = name.replace(".", "/")
    for rel in (f"{base}.py", f"{base}/__init__.py", f"{base}.jl"):
        if (ms.root / rel).is_file():
            return True
    return False


def _scan_shared_kernel(
    ms_a: MemberSources,
    ms_b: MemberSources,
    project_root: Path,
    allowed_roots: set[str],
) -> list[Issue]:
    """K2 + K3: both reproduction paths inherit the same project-local kernel."""
    issues: list[Issue] = []

    # Shared module names: top-level names PLUS full dotted names — a dotted
    # import into a Python namespace package (src/pkg/kernel.py with no
    # __init__.py) resolves only through its full path spelling.
    flagged: set[str] = set()
    shared_top = sorted(set(ms_a.modules) & set(ms_b.modules))
    shared_full = sorted(set(ms_a.modules_full) & set(ms_b.modules_full))
    for name in [*shared_top, *(n for n in shared_full if "." in n)]:
        top = name.split(".", 1)[0]
        # A conventional library name is a locator, never independent evidence.
        if top in flagged or name in flagged:
            continue
        if _member_shadows(ms_a, name) or _member_shadows(ms_b, name):
            continue
        target = _resolve_project_module(name, project_root)
        if target is None:
            continue
        flagged.add(name)
        where_a = ms_a.modules.get(name) or ms_a.modules_full.get(name, "?")
        where_b = ms_b.modules.get(name) or ms_b.modules_full.get(name, "?")
        rel = target.relative_to(project_root) if target.is_relative_to(project_root) else target
        issues.append(
            Issue(
                "member_a+member_b",
                f"SHARED_KERNEL_INHERITANCE: both reproduction paths import project-local module '{name}' "
                f"(resolves to {rel}; member_a at {where_a}, member_b at {where_b}) — "
                "agreement between copies of one kernel is not an independent confirmation",
            )
        )

    member_roots = (ms_a.root.resolve(), ms_b.root.resolve())
    for inc in sorted(set(ms_a.includes) & set(ms_b.includes)):
        if not inc.is_relative_to(project_root):
            continue
        if any(inc.is_relative_to(r) for r in member_roots):
            continue
        rel = inc.relative_to(project_root)
        issues.append(
            Issue(
                "member_a+member_b",
                f"SHARED_KERNEL_INHERITANCE: both reproduction paths include the same project file '{rel}' "
                f"(member_a at {ms_a.includes[inc]}, member_b at {ms_b.includes[inc]}) — "
                "agreement between copies of one kernel is not an independent confirmation",
            )
        )
    return issues


def _packet_digest(packet: dict) -> str:
    return hashlib.sha256(json.dumps(packet, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def _external_source_locators(derivations: list[dict]) -> dict[str, tuple[dict, str]]:
    """Every executed external project source needs its own risk disposition."""
    return {f"{d['execution_id']} executes external project source '{rel}'": (d, rel)
            for d in derivations for rel, role in d.get("source_roles", {}).items()
            if role == "external_to_member_construction"}


def _prompt_reference(text: str, prompt: str) -> dict | None:
    """Identify a complete duplicate in the actual visible prompt, including trailing whitespace."""
    if len(text) < 256:
        return None
    body = text.rstrip()
    if len(body) < 256:
        return None
    start = prompt.find(body)
    if start < 0:
        return None
    return {"in": "transport.final.prompt", "start": start, "end": start + len(body),
            "suffix": text[len(body):], "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest()}


def assessment_request(packet: dict) -> dict:
    """Keep originals for local validation. Send identical spans once per member."""
    lanes = []
    for lane in packet["derivations"]:
        transport = lane["transport"]
        prompt = transport["final.prompt"]
        visible = {key: value if key == "final.prompt" else _prompt_reference(value, prompt) or value
                   for key, value in transport.items()}
        lanes.append({**lane, "transport": visible})
    return {**packet, "derivations": lanes}


def assessment_packet(ms: dict, evidence_paths: dict, project_root: Path, cfg: Any = None) -> dict:
    """Close actual source, raw input, output and execution-log dependencies; never truncate."""
    sources, derivations, transports = {}, [], []
    for member in MEMBERS:
        ev = _load(evidence_paths[member])
        if not isinstance(ev, dict) or ev.get("member_id") != member or ev.get("mode") != "full_access":
            raise ValueError(f"missing or foreign full_access evidence for {member}")
        original = validate_original_transport(ev, project_root)
        transports.append(ev["original_transport"])
        pending = [*ms[member].files, evidence_paths[member]]
        body_paths = {p.resolve() for p in ms[member].files}
        body_paths.add((project_root / original["report_path"]).resolve())
        pending.extend(project_root / ref["path"] for ref in original["refs"])
        expected_hashes = {}
        for field, key in (("files_read", "path"), ("outputs_produced", "path"),
                           ("fetched_sources", "local_path_under_references"),
                           ("commands_run", "output_path")):
            for item in ev.get(field, []):
                if not isinstance(item, dict) or not isinstance(item.get(key), str):
                    raise ValueError(f"incomplete {member}.{field} closure entry")
                p = Path(item[key])
                p = p if p.is_absolute() else project_root / p
                pending.append(p)
                digest = item.get("sha256") or item.get("output_sha256")
                if digest is not None:
                    expected_hashes[p.resolve()] = digest
        # The assessor may inspect only the same local command dependency
        # closure frozen before execution. Current helper/data bytes without a
        # matching executed-input receipt are unavailable, never new evidence.
        command_sources: set[Path] = set()
        input_slots = {}
        for item in ev.get("commands_run", []):
            cwd = Path(item.get("cwd", "."))
            cwd = cwd if cwd.is_absolute() else project_root / cwd
            cwd = cwd.resolve()
            recorded = item.get("input_files")
            if not isinstance(recorded, list):
                raise ValueError("unavailable missing actual command input closure")
            frozen: dict[Path, str] = {}
            for j, ref in enumerate(recorded):
                if not isinstance(ref, dict) or not isinstance(ref.get("path"), str) or not isinstance(ref.get("sha256"), str):
                    raise ValueError("unavailable invalid actual command input")
                path = (project_root / ref["path"]).resolve()
                if path in frozen or not path.is_relative_to(project_root):
                    raise ValueError("unavailable duplicate/outside-root command input")
                frozen[path] = ref["sha256"]
                input_slots[path] = f"command_input[{item['request_index']},{j}]"
            seeds = list(frozen)
            for token in shlex.split(item.get("command", ""))[1:]:
                p = (cwd / token).resolve()
                try:
                    regular = p.is_file() and p.is_relative_to(project_root)
                except OSError:
                    # Literal argument values are not necessarily filenames.
                    regular = False
                if regular and p in frozen:
                    seeds.append(p)
            closure = set(local_source_closure(seeds, project_root, cwd=cwd))
            if closure != set(frozen):
                raise ValueError("unavailable current command source/data dependency was not frozen for execution")
            for path in closure:
                if hashlib.sha256(path.read_bytes()).hexdigest() != frozen[path]:
                    raise ValueError(f"stale executed command dependency: {path}")
                expected_hashes[path] = frozen[path]
            command_sources.update(closure)
            pending.extend(closure)
        seen, chunks, bodies, construction_origins, constructed_bodies, source_roles = set(), [], [], [], [], {}
        while pending:
            p = pending.pop().resolve()
            if p in seen:
                continue
            if not p.is_relative_to(project_root) or not p.is_file():
                raise ValueError(f"missing/outside-root assessment dependency: {p}")
            seen.add(p)
            if len(seen) > _MAX_SOURCES_PER_MEMBER:
                raise ValueError("assessment closure exceeds file cap; no omitted dependencies permitted")
            data = p.read_bytes()
            if len(data) > _MAX_SOURCE_BYTES:
                raise ValueError("UNAVAILABLE: complete assessment dependency exceeds 2000000 byte file cap")
            digest = hashlib.sha256(data).hexdigest()
            if p in expected_hashes and expected_hashes[p] != digest:
                raise ValueError(f"stale execution evidence binding for {p}")
            text = data.decode("utf-8")
            rel = p.relative_to(project_root).as_posix()
            if p.suffix in _K1_SCAN_EXTS and p.is_relative_to(ms[member].root.resolve()):
                construction_origins.append(original_source_origin(p, original, project_root, member))
                constructed_bodies.append(f"{rel}:\n{text}")
                source_roles[rel] = "member_constructed_source"
            elif p.suffix in _K1_SCAN_EXTS and p in command_sources:
                source_roles[rel] = "external_to_member_construction"
            else:
                source_roles[rel] = "original_input_output_or_report"
            if rel in sources and sources[rel] != digest:
                raise ValueError(f"dependency changed across observed members: {rel}")
            sources[rel] = digest
            ref = _prompt_reference(text, original["material"]["final.prompt"])
            if ref:
                chunks.append(f"{rel} (exact copy):\n{json.dumps(ref, ensure_ascii=False)}")
            else:
                chunks.append(f"{rel}:\n{text}")
            if p in body_paths or p.suffix in _K1_SCAN_EXTS:
                bodies.append(f"{rel}:\n{text}")
            if p.suffix in _K1_SCAN_EXTS and p in body_paths:
                if p not in command_sources:
                    raise ValueError(f"unavailable assessed member computation source was not frozen for execution: {p}")
        # Evidence identity binds actual request/execution logs; labels alone never approve.
        derivations.append({"execution_id": member, "method": "assessed from source",
                            "configured_family": ev["environment"].get("configured_family", "unknown"),
                            "derivation": "\n".join(sorted(bodies)),
                            "derivation_summary": "\n".join(sorted(chunks)),
                            "transport": original["material"], "construction_origins": construction_origins,
                            "external_source_inputs": {rel: input_slots[project_root / rel]
                                for rel, role in source_roles.items() if role == "external_to_member_construction"},
                            "construction_body": "\n".join(sorted(constructed_bodies)), "source_roles": source_roles})
    cfg = cfg if cfg is not None else load_team_config(project_root)
    requirement = cfg.data.get("independent_reproduction", {})
    if not isinstance(requirement, dict):
        raise ValueError("invalid independent reproduction requirements")
    if requirement.get("comparison") is not None or any("comparison" in t for t in transports):
        current_inputs(project_root, requirement, transports)
    if "requires_method_diversity" in requirement and type(requirement["requires_method_diversity"]) is not bool:
        raise ValueError("invalid project method-risk requirement")
    if "method_diversity_risk" in requirement and not isinstance(requirement["method_diversity_risk"], str):
        raise ValueError("invalid project method-risk description")
    kernels = _config_kernel_modules(cfg)
    allowed_roots = _allowed_local_roots(cfg, kernels)
    shared_locators = [issue.message.split(" — ", 1)[0].replace("SHARED_KERNEL_INHERITANCE: ", "")
                       for issue in _scan_shared_kernel(ms["member_a"], ms["member_b"], project_root, allowed_roots)]
    shared_locators = sorted(set(shared_locators).union(_external_source_locators(derivations)))
    packet = {"sources": dict(sorted(sources.items())), "derivations": derivations,
        "shared_source_locators": shared_locators,
        "requirements": {"requires_method_diversity": requirement.get("requires_method_diversity", False),
                         "method_diversity_risk": requirement.get("method_diversity_risk", "")}}
    packet["input_sha256"] = _packet_digest(packet)
    return packet


_ASSESSOR_AUTHORITY = object()


class _ObservedAssessment:
    def __init__(self, packet: dict, path: Path, command: list[str], exit_code: int):
        self.authority = _ASSESSOR_AUTHORITY
        self.input_sha256 = packet["input_sha256"]
        self.path = path.resolve()
        self.sha256 = hashlib.sha256(path.read_bytes()).hexdigest()
        self.command = tuple(command)
        self.exit_code = exit_code


def _invoke_assessor(args, packet: dict, project_root: Path, tag: str):
    if not args.assessor_model:
        raise ValueError("fresh source-assessor invocation is required; imported JSON has no execution authority")
    if type(args.assessor_timeout_secs) is not int or args.assessor_timeout_secs < 0:
        raise ValueError("invalid source-assessor execution budget")
    path = project_root / f"artifacts/runs/{tag}/research_team/assessments/{uuid.uuid4().hex}/assessment.json"
    path.parent.mkdir(parents=True)
    command = [sys.executable, str(Path(__file__).parent.parent / "bin/assess_independent_reproduction.py"),
               "--notes", str(args.notes.resolve()), "--project-root", str(project_root), "--tag", tag,
               "--member-a", str(args.member_a.resolve()), "--member-b", str(args.member_b.resolve()),
               "--model", args.assessor_model, "--out", str(path),
               "--timeout-secs", str(args.assessor_timeout_secs),
               "--context-tokens", str(args.assessor_context_tokens)]
    if args.assessor_runner is not None:
        command.extend(["--runner", str(args.assessor_runner.resolve())])
    if args.assessor_context_bytes is not None:
        command.extend(["--context-bytes", str(args.assessor_context_bytes)])
    environment = dict(os.environ)
    if environment.get("RESEARCH_TEAM_CONFIG", "").strip():
        environment["RESEARCH_TEAM_CONFIG"] = str(Path(environment["RESEARCH_TEAM_CONFIG"]).resolve())
    observed = subprocess.run(command, cwd=project_root, capture_output=True, text=True, check=False, env=environment)
    (path.parent / "invocation.stdout").write_text(observed.stdout, encoding="utf-8")
    (path.parent / "invocation.stderr").write_text(observed.stderr, encoding="utf-8")
    (path.parent / "invocation.json").write_text(json.dumps({"argv": command, "exit_code": observed.returncode,
        "input_sha256": packet["input_sha256"]}, indent=2) + "\n", encoding="utf-8")
    if observed.returncode != 0 or not path.is_file():
        raise ValueError("actual source-assessor invocation failed/unavailable")
    return _load(path), path, _ObservedAssessment(packet, path, command, observed.returncode)


def validate_transport(packet: dict, assessment: dict, assessment_path: Path, project_root: Path,
                       observation: _ObservedAssessment | None = None, *, historical: bool = False) -> list[str]:
    """Bind evaluator output to an actual successful launcher receipt and exact request bytes."""
    from run_multi_backend import comparison_object
    if not historical and (not isinstance(observation, _ObservedAssessment)
            or observation.authority is not _ASSESSOR_AUTHORITY or observation.exit_code != 0
            or observation.input_sha256 != packet["input_sha256"]
            or observation.path != assessment_path.resolve()
            or not assessment_path.is_file()
            or observation.sha256 != hashlib.sha256(assessment_path.read_bytes()).hexdigest()):
        return ["UNVERIFIABLE_INDEPENDENCE: no current runtime-observed source-assessor invocation"]
    ref = assessment.get("transport_ref")
    if not isinstance(ref, dict):
        return ["UNVERIFIABLE_INDEPENDENCE: missing assessor transport receipt"]
    try:
        path = (project_root / ref["path"]).resolve()
        if not path.is_relative_to(project_root) or hashlib.sha256(path.read_bytes()).hexdigest() != ref["sha256"]:
            raise ValueError("invalid transport reference")
        transport = _load(path)
        if type(transport.get("exit_code")) is not int or transport["exit_code"] != 0:
            raise ValueError("assessor execution failed")
        from request_capacity import request_budgets, validate_request_capacity
        capacity = transport.get("request_capacity")
        if not isinstance(capacity, dict) or not isinstance(transport.get("capacity_artifacts"), list):
            raise ValueError("missing exact original request capacity evidence")
        for item in transport["capacity_artifacts"]:
            p = (project_root / item["path"]).resolve()
            if not p.is_relative_to(project_root) or hashlib.sha256(p.read_bytes()).hexdigest() != item["sha256"]:
                raise ValueError("stale original captured capacity evidence")
        artifacts = {}
        for key in ("system", "prompt", "output"):
            item = transport[key]
            p = (project_root / item["path"]).resolve()
            if not p.is_relative_to(project_root) or hashlib.sha256(p.read_bytes()).hexdigest() != item["sha256"]:
                raise ValueError(f"stale {key} transport bytes")
            artifacts[key] = p.read_text(encoding="utf-8")
        budgets = request_budgets(capacity.get("context_tokens"), capacity.get("context_bytes"))
        actual_capacity = validate_request_capacity(artifacts["system"], artifacts["prompt"],
            {"exit_code": transport["exit_code"], "output": str((project_root / transport["output"]["path"]).resolve())}, budgets)
        if actual_capacity != capacity:
            raise ValueError("original request capacity differs from current exact capture")
        request = json.loads(artifacts["prompt"])
        if request != assessment_request(packet) or transport.get("input_sha256") != packet["input_sha256"]:
            raise ValueError("assessor request differs from current exact packet")
        raw = comparison_object(artifacts["output"])
        parsed = {k: v for k, v in assessment.items() if k not in ("input_sha256", "assessor_role", "transport_ref")}
        if raw != parsed:
            raise ValueError("assessment differs from actual assessor output")
        sys.path.insert(0, str(Path(__file__).parent.parent / "bin"))
        from assess_independent_reproduction import ASSESSOR_SYSTEM
        if artifacts["system"] != ASSESSOR_SYSTEM:
            raise ValueError("assessor system contract differs from the source reviewer prompt")
        if transport.get("assessor_entrypoint_sha256") != hashlib.sha256((Path(__file__).parent.parent / "bin/assess_independent_reproduction.py").read_bytes()).hexdigest():
            raise ValueError("assessor contract source changed")
    except (KeyError, TypeError, ValueError, OSError, UnicodeError) as e:
        return [f"UNVERIFIABLE_INDEPENDENCE: invalid/stale assessor transport: {e}"]
    return []


def _has_reason(text: object) -> bool:
    return (isinstance(text, str) and any(c.isalnum() for c in text)
            and text.strip(" .。").casefold() not in {"none", "n/a", "todo", "tbd", "pass", "ok", "待填"})


def evaluate_assessment(packet: dict, assessment: dict) -> tuple[list[int], list[str]]:
    if (not isinstance(assessment, dict) or assessment.get("input_sha256") != packet["input_sha256"]
            or assessment.get("assessor_role") != "independent_source_review"):
        return [], ["UNVERIFIABLE_INDEPENDENCE: missing, invalid or stale independent assessment"]
    indices = assessed_indices(packet["derivations"], assessment.get("independence_assessments", []))
    locators = packet.get("shared_source_locators", [])
    if locators:
        dependencies = _external_source_locators(packet["derivations"])
        dispositions = assessment.get("shared_source_assessments", [])
        if not isinstance(dispositions, list):
            dispositions = []
        for locator in locators:
            records = [record for record in dispositions if isinstance(record, dict) and record.get("locator") == locator]
            if len(records) != 1 or records[0].get("independence_preserved") is not True:
                return [], ["UNVERIFIABLE_INDEPENDENCE: shared source requires an explicit source-grounded disposition"]
            record = records[0]
            if not _has_reason(record.get("reason")):
                return [], ["UNVERIFIABLE_INDEPENDENCE: shared-source disposition lacks substantive reasoning"]
            if locator in dependencies:
                lane, source = dependencies[locator]
                slot = lane["external_source_inputs"][source]
                body = lane["transport"][slot]
                review = record.get("dependency_verification")
                if (not isinstance(review, dict) or review.get("outside_target") is not True
                        or review.get("unresolved_defects") != []
                        or review.get("source_sha256") != packet["sources"][source]
                        or not occurs_in(review.get("source_span"), body)
                        or (body.strip() and not review["source_span"].strip())
                        or not all(_has_reason(review.get(key)) for key in ("verification", "scope", "shared_risk"))):
                    return [], [f"UNVERIFIABLE_INDEPENDENCE: missing or stale task-specific shared source verification for {source}"]
            covered = set()
            for item in record.get("evidence", []) if isinstance(record.get("evidence"), list) else []:
                if not isinstance(item, dict) or type(item.get("index")) is not int or item["index"] not in indices:
                    continue
                lane = packet["derivations"][item["index"]]
                span, reason = item.get("source_span"), item.get("reason")
                if (isinstance(span, str) and span.strip() and occurs_in(span, lane.get("construction_body", ""))
                        and _has_reason(reason)):
                    covered.add(item["index"])
            if covered != {0, 1}:
                return [], ["UNVERIFIABLE_INDEPENDENCE: shared-source disposition must quote both independently constructed bodies"]
    requirements = packet.get("requirements", {})
    if requirements.get("requires_method_diversity") is True:
        risk = requirements.get("method_diversity_risk")
        if not isinstance(risk, str) or not risk.strip():
            return [], ["UNVERIFIABLE_INDEPENDENCE: missing project method_diversity_risk"]
        if not method_risk_passes(packet["derivations"], indices, assessment.get("method_risk_assessments", []),
                                  declared_risk=risk):
            return [], ["UNVERIFIABLE_INDEPENDENCE: explicit project shared-failure/method-risk requirement is unmet"]
    return indices, [f"UNVERIFIABLE_INDEPENDENCE: {MEMBERS[i]} lacks an accepted source-grounded assessment"
                     for i in range(2) if i not in indices]


# ---------------------------------------------------------------------------
# Verdict emission (convergence_gate_result_v1)
# ---------------------------------------------------------------------------


def _emit_result_or_fallback(
    *,
    status: str,
    exit_code: int,
    reasons: list[str],
    report_status: dict[str, Any],
    meta: dict[str, Any],
    out_json: Path | None,
) -> int:
    result: dict[str, Any] = {
        "status": status,
        "exit_code": exit_code,
        "reasons": reasons,
        "report_status": report_status,
        "meta": meta,
    }
    schema_errors = validate_convergence_result(result)
    if schema_errors:
        result = {
            "status": "parse_error",
            "exit_code": 2,
            "reasons": ["schema validation failed", *schema_errors],
            "report_status": {k: {**v, "parse_ok": False} for k, v in report_status.items()},
            "meta": meta,
        }
        exit_code = 2
    emit_convergence_result(result, out_json=out_json)
    return exit_code


def _member_summary(verdict: str, independence: str, errors: list[str]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "verdict": verdict,
        "blocking_count": len(errors),
        "parse_ok": True,
        "independence": independence,
    }
    if errors:
        out["errors"] = errors
    return out


def main() -> int:
    args = _parse_args()
    base_meta = build_gate_meta("independent_reproduction")

    def _input_error(reasons: list[str]) -> int:
        for r in reasons:
            print(f"ERROR: {r}", file=sys.stderr)
        return _emit_result_or_fallback(
            status="parse_error",
            exit_code=2,
            reasons=reasons,
            report_status={m: default_member_status() for m in MEMBERS},
            meta=base_meta,
            out_json=args.out_json,
        )

    try:
        return _run(args, base_meta, _input_error)
    except Exception as e:
        # Fail-closed: an unforeseen crash must still leave a machine-readable
        # parse_error verdict on stdout (exit 2), not a bare traceback whose
        # missing verdict a caller could mistake for "gate not run".
        return _input_error([f"unexpected gate error: {type(e).__name__}: {e}"])


def _run(args: argparse.Namespace, base_meta: dict[str, Any], _input_error: Any) -> int:
    if not args.notes.is_file():
        return _input_error([f"notes not found: {args.notes}"])

    try:
        cfg = load_team_config(args.notes, project_root=args.project_root)
    except (ValueError, OSError, UnicodeError) as error:
        return _input_error([f"review configuration unavailable: {error}"])
    if not cfg.feature_enabled("independent_reproduction_gate", default=False):
        print(f"- Notes: `{args.notes}`", file=sys.stderr)
        print("- Gate: SKIP (independent_reproduction_gate disabled by config)", file=sys.stderr)
        return 0

    mode = str(getattr(cfg, "data", {}).get("review_access_mode", "packet_only")).strip().lower()
    if mode != "full_access":
        print(f"- Notes: `{args.notes}`", file=sys.stderr)
        print(f"- Review access mode: {mode or 'packet_only'}", file=sys.stderr)
        print("- Gate: SKIP (review_access_mode != full_access)", file=sys.stderr)
        return 0

    if not args.member_a.is_file() or not args.member_b.is_file():
        return _input_error(
            [f"missing member evidence file: {p}" for p in (args.member_a, args.member_b) if not p.is_file()]
        )

    project_root = args.project_root.resolve() if args.project_root is not None else _project_root(args.notes)
    tag = args.tag.strip()
    try:
        st = _safe_tag(tag)
    except ValueError as e:
        return _input_error([str(e)])

    try:
        ev_a = _load(args.member_a)
        ev_b = _load(args.member_b)
    except (json.JSONDecodeError, OSError) as e:
        return _input_error([f"failed to load member evidence JSON: {e}"])

    kernels = sorted({*(k.strip() for k in args.kernel_module if k.strip()), *_config_kernel_modules(cfg)})
    allowed_roots = _allowed_local_roots(cfg, kernels)

    # Layer 1: independent artifacts exist.
    issues: list[Issue] = []
    for member, ev in (("member_a", ev_a), ("member_b", ev_b)):
        prefix = f"artifacts/runs/{st}/research_team/{member}/independent/"
        outputs = _find_independent_outputs(ev, prefix)
        if not outputs:
            issues.append(Issue(member, f"MISSING_INDEPENDENT_ARTIFACT: no outputs_produced under {prefix!r} (excluding scripts)"))
            continue
        missing = []
        for p in outputs:
            abs_p = (project_root / p).resolve() if not Path(p).is_absolute() else Path(p).resolve()
            if not abs_p.exists():
                missing.append(p)
        if missing:
            issues.append(Issue(member, f"MISSING_INDEPENDENT_ARTIFACT: independent outputs missing on disk: {missing[:5]!r}"))

    # Layer 2: shared-kernel inheritance.
    ms = {
        member: _collect_member_sources(
            member, project_root / f"artifacts/runs/{st}/research_team/{member}/independent"
        )
        for member in MEMBERS
    }
    scan_notes: list[str] = []
    for member in MEMBERS:
        issues.extend(_scan_declared_kernels(ms[member], kernels))
        if kernels and not ms[member].files and not ms[member].skipped:
            issues.append(
                Issue(
                    member,
                    "UNVERIFIABLE_INDEPENDENCE: kernel modules are declared but no reproduction "
                    f"sources were found under {ms[member].root} to scan — independence from the "
                    "kernel-under-test cannot be verified (fail-closed)",
                )
            )
        if ms[member].skipped:
            if kernels:
                # A source the scan could not read could hide a kernel
                # call-through: with declared kernels this fails closed.
                issues.append(
                    Issue(
                        member,
                        "UNVERIFIABLE_INDEPENDENCE: kernel modules are declared but "
                        f"{len(ms[member].skipped)} reproduction source(s) could not be scanned "
                        f"({'; '.join(ms[member].skipped[:3])}) — independence from the "
                        "kernel-under-test cannot be verified (fail-closed)",
                    )
                )
            else:
                # Without declared kernels the cross-member net is best-effort;
                # record the blind spot in the machine verdict instead of
                # failing every run that carries one oversized notebook.
                scan_notes.append(
                    f"SCAN_INCOMPLETE: {member}: {len(ms[member].skipped)} source(s) not scanned "
                    f"({'; '.join(ms[member].skipped[:3])})"
                )
    # Shared libraries require source-level assessment; pathname identity alone is not disqualifying.
    scan_notes.extend(it.message.replace("SHARED_KERNEL_INHERITANCE", "SHARED_SOURCE_REQUIRES_ASSESSMENT")
                      for it in _scan_shared_kernel(ms["member_a"], ms["member_b"], project_root, allowed_roots))
    packet, assessment = {"derivations": []}, {}
    observation = None
    transport_errors = ["no current validated assessor transport"]
    try:
        packet = assessment_packet(ms, {"member_a": args.member_a, "member_b": args.member_b}, project_root, cfg)
    except (OSError, ValueError, UnicodeError) as e:
        # Original invocation/input closure is a prerequisite; never consult
        # examiner booleans when any member's original material is unavailable.
        eligible, assessment_errors = [], [f"UNVERIFIABLE_INDEPENDENCE: original member closure unavailable: {e}"]
    else:
        # Historical records remain readable and freshness checked, but never
        # reconstruct the process-local authority for a current confirmation.
        historical_errors = []
        if args.assessment is not None:
            try:
                prior = _load(args.assessment)
            except (OSError, ValueError):
                prior = {}
            historical_errors = validate_transport(packet, prior if isinstance(prior, dict) else {},
                                                   args.assessment, project_root, historical=True)
        if historical_errors:
            eligible, assessment_errors = [], historical_errors
        else:
            try:
                assessment, assessment_path, observation = _invoke_assessor(args, packet, project_root, st)
                latest = load_team_config(args.notes, project_root=project_root)
                if review_config_identity(latest) != review_config_identity(cfg):
                    raise ValueError("review configuration changed during assessment")
                current = assessment_packet(ms, {"member_a": args.member_a, "member_b": args.member_b}, project_root, latest)
                if current["input_sha256"] != packet["input_sha256"]:
                    raise ValueError("original assessment inputs changed during execution")
                eligible, assessment_errors = evaluate_assessment(packet, assessment)
                transport_errors = validate_transport(packet, assessment, assessment_path, project_root, observation)
                if transport_errors:
                    eligible = []
                    assessment_errors.extend(transport_errors)
            except (OSError, ValueError) as e:
                eligible, assessment_errors = [], [f"UNVERIFIABLE_INDEPENDENCE: {e}"]
    for message in assessment_errors:
        member = next((m for m in MEMBERS if m in message), "member_a+member_b")
        issues.append(Issue(member, message))
    for member in MEMBERS:
        if not ms[member].files or ms[member].skipped:
            issues.append(Issue(member, "UNVERIFIABLE_INDEPENDENCE: complete reproduction sources are required"))

    print(f"- Notes: `{args.notes}`", file=sys.stderr)
    print(f"- Project root: `{project_root}`", file=sys.stderr)
    print(f"- Tag: {tag} (safe={st})", file=sys.stderr)
    print(f"- Member A evidence: `{args.member_a}`", file=sys.stderr)
    print(f"- Member B evidence: `{args.member_b}`", file=sys.stderr)
    print(f"- Declared kernel modules: {kernels if kernels else '(none declared)'}", file=sys.stderr)
    print(f"- Reproduction sources scanned: member_a={len(ms['member_a'].files)}, member_b={len(ms['member_b'].files)}", file=sys.stderr)
    print(f"- Issues: {len(issues)}", file=sys.stderr)

    member_errors = {m: [it.message for it in issues if m in it.member] for m in MEMBERS}
    not_independent = {
        m: any("SHARED_KERNEL_INHERITANCE" in msg or "UNVERIFIABLE_INDEPENDENCE" in msg for msg in member_errors[m]) for m in MEMBERS
    }
    eligible = [i for i in eligible if not member_errors[MEMBERS[i]]]
    current = isinstance(observation, _ObservedAssessment) and not transport_errors and observation.path.is_file()

    def descriptions(field: str) -> list[str]:
        # Only display the current assessor's descriptions. The source checks
        # and any required pairwise risk assessment decide which lanes count.
        if not current:
            return []
        values = assessment.get(field)
        if isinstance(values, list) and values and all(isinstance(v, str) and v.strip() for v in values):
            return values
        scan_notes.append(f"Missing or invalid assessor {field} list. Group descriptions unavailable.")
        return []

    families = [d["configured_family"] for d in packet["derivations"]]
    meta = {
        **base_meta,
        "tag": tag,
        "kernel_modules": kernels,
        "allowed_local_import_roots": sorted(allowed_roots),
        "confirmation_refs": [{"path": str(observation.path), "sha256": observation.sha256}] if current else [],
        "independent_confirmations": len(eligible),
        "verification_scope": "independent_construction_only",
        "independence": {**independence_record(packet["derivations"], families, eligible),
                         "assessor_family_descriptions": descriptions("families"),
                         "method_diversity": descriptions("methods")},
    }

    if issues:
        for it in issues:
            print(f"ERROR: {it.member}: {it.message}", file=sys.stderr)
        print("- Gate: FAIL", file=sys.stderr)
        print(
            "- Resolution discipline: locate the first diverging intermediate quantity by tracing "
            "both reproduction paths; never settle a disagreement by majority vote, and never by "
            "re-running until agreement.",
            file=sys.stderr,
        )
        report_status = {
            m: _member_summary(
                "ready" if MEMBERS.index(m) in eligible else "needs_revision",
                "not_independent" if not_independent[m] else ("independent" if MEMBERS.index(m) in eligible else "unknown"),
                member_errors[m],
            )
            for m in MEMBERS
        }
        return _emit_result_or_fallback(
            status="not_converged",
            exit_code=1,
            reasons=[*(it.message for it in issues), *scan_notes],
            report_status=report_status,
            meta=meta,
            out_json=args.out_json,
        )

    for note in scan_notes:
        print(f"- {note}", file=sys.stderr)
    print("- Gate: PASS", file=sys.stderr)
    report_status = {m: _member_summary("ready", "independent", []) for m in MEMBERS}
    return _emit_result_or_fallback(
        status="converged",
        exit_code=0,
        reasons=scan_notes,
        report_status=report_status,
        meta=meta,
        out_json=args.out_json,
    )


if __name__ == "__main__":
    raise SystemExit(main())
