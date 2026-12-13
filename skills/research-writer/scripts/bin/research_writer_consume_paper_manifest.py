#!/usr/bin/env python3
"""
research_writer_consume_paper_manifest.py

Deterministic v1 "publisher" for an externally produced `paper/` scaffold.

Principles:
- Deterministic: no network, no LLM calls.
- Does not generate new physics content; only validate/hygiene/compile/audit.

Entry point:
- Default resolution order for manifest path:
  1) highest `paper/v*/paper_manifest.json`
  2) `paper/paper_manifest.json`
  3) `paper_manifest.json`
- `--paper-manifest` overrides the default resolution.

What it does:
1) Validate (fail-fast):
   - schemaVersion
   - existence of main.tex / sections / bib / figures paths
   - no `hep://` appears in any `.tex` under the paper root
   - no citekey conflicts between `references_generated.bib` and `references_manual.bib`
2) Bib layering (deterministic hygiene):
   - create an empty `references_manual.bib` if missing
   - ensure `main.tex` references BOTH generated+manual bib databases
3) Optional compile:
   - with `--compile`, build the manifest's mainTex using latexmk
   - a missing compiler, failed build or missing PDF is an incomplete build
4) Audit:
   - append to `paper/build_trace.jsonl` with checksums and step results
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")


def _check_destination(path: Path, root: Path) -> None:
    """Only writer-owned, unaliased regular files may change in the paper tree."""
    root = root.absolute()
    target = path.absolute()
    if not target.is_relative_to(root) or not target.resolve().is_relative_to(root.resolve()):
        raise ValueError(f"write outside manuscript directory: {path}")
    for item in (target, *target.parents):
        if item.is_symlink():
            raise ValueError(f"refusing to write through a symbolic link: {item}")
    parts = [s.casefold() for s in target.resolve().parts]
    if any(a in {"artifacts", "team"} and b == "runs" for a, b in zip(parts, parts[1:])):
        raise ValueError(f"run evidence is read-only: {path}")
    if target.exists() and (not target.is_file() or target.stat().st_nlink != 1):
        raise ValueError(f"not an unaliased regular file: {path}")


def _write_text(path: Path, text: str) -> None:
    _check_destination(path, path.parent)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temporary = Path(f.name)
        try:
            f.write(text.encode("utf-8"))
            f.close()
            if path.exists():
                shutil.copymode(path, temporary)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def _append_jsonl(path: Path | None, obj: dict[str, Any]) -> None:
    if path is None:
        if obj["event"] in {"manual_bib_missing", "main_tex_bibliography_planned"}:
            print(json.dumps(obj, sort_keys=True))
        return
    _check_destination(path, path.parent)
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(path, flags, 0o600), "a", encoding="utf-8") as f:
        if os.fstat(f.fileno()).st_nlink != 1:
            raise ValueError(f"trace has multiple links: {path}")
        f.write(json.dumps(obj, sort_keys=True) + "\n")


def _write_json(path: Path, obj: Any) -> None:
    _write_text(path, json.dumps(obj, indent=2, sort_keys=True) + "\n")


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _safe_json_summary(obj: Any) -> dict[str, Any]:
    """
    Best-effort summary for a run-card-like JSON value.

    The caller is responsible for preserving the full raw run-card elsewhere.
    """
    if not isinstance(obj, dict):
        return {"type": type(obj).__name__}

    approval = obj.get("approval") if isinstance(obj.get("approval"), dict) else {}
    return {
        "run_id": obj.get("run_id") or obj.get("runId") or obj.get("id"),
        "workflow_id": obj.get("workflow_id") or obj.get("workflowId"),
        "backend": obj.get("backend"),
        "approval_trace_id": (
            obj.get("approval_trace_id")
            or obj.get("approvalTraceId")
            or approval.get("trace_id")
            or approval.get("traceId")
            or approval.get("id")
        ),
    }


def _stage_run_card(run_card_path: Path, *, paper_root: Path) -> dict[str, Any]:
    raw = run_card_path.read_bytes()
    digest = _sha256_bytes(raw)

    dest = paper_root / "run_card.json"
    _check_destination(dest, paper_root)
    if dest.exists():
        try:
            if dest.read_bytes() != raw:
                dest = paper_root / f"run_card.{digest[:12]}.json"
        except Exception:
            dest = paper_root / f"run_card.{digest[:12]}.json"
    _check_destination(dest, paper_root)
    if not dest.exists():
        with dest.open("xb") as f:
            f.write(raw)
    elif dest.read_bytes() != raw:
        raise ValueError(f"staged run card has different bytes: {dest}")

    parsed: Any = None
    parse_error: str | None = None
    try:
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
    except Exception as exc:
        parse_error = str(exc)

    return {
        "input_path": str(run_card_path),
        "path": _relpath_str(dest, paper_root),
        "sha256": digest,
        "parse_error": parse_error,
        "summary": _safe_json_summary(parsed),
    }


def _relpath_str(path: Path, root: Path) -> str:
    try:
        return str(path.relative_to(root))
    except Exception:
        return str(path)


def _reject_dotdot(rel: str) -> None:
    p = Path(rel)
    if any(part == ".." for part in p.parts):
        raise ValueError(f"refuses path with '..': {rel}")


def _resolve_from_paper_root(paper_root: Path, rel: str) -> Path:
    rel = str(rel).strip()
    if not rel:
        raise ValueError("empty path")
    if os.path.isabs(rel):
        return Path(rel)
    _reject_dotdot(rel)
    return paper_root / rel


def _load_json(path: Path) -> dict[str, Any]:
    try:
        obj = json.loads(_read_text(path))
    except Exception as exc:
        raise ValueError(f"failed to parse JSON: {path} ({exc})") from exc
    if not isinstance(obj, dict):
        raise ValueError(f"manifest JSON must be an object: {path}")
    return obj


def _first_present(d: dict[str, Any], keys: list[str]) -> Any:
    for k in keys:
        if k in d:
            return d[k]
    return None


@dataclass(frozen=True)
class PaperManifestV1:
    manifest_path: Path
    paper_root: Path
    schema_version: int
    main_tex: Path
    sections_dir: Path | None
    section_files: list[Path]
    figures_dir: Path
    bib_generated: Path
    bib_manual: Path
    bib_generated_db: str
    bib_manual_db: str


def _bib_dbname(path_rel: str) -> str:
    # BibTeX database name: path without ".bib", always use forward slashes.
    p = Path(path_rel)
    if p.suffix.lower() == ".bib":
        p = p.with_suffix("")
    return p.as_posix()


def _discover_default_manifest() -> Path | None:
    versioned_candidates: list[tuple[int, Path]] = []
    versioned_root = Path("paper")
    if versioned_root.is_dir():
        for entry in versioned_root.iterdir():
            if not entry.is_dir():
                continue
            m = re.fullmatch(r"v(\d+)", entry.name)
            if not m:
                continue
            manifest_candidate = entry / "paper_manifest.json"
            if manifest_candidate.is_file():
                versioned_candidates.append((int(m.group(1)), manifest_candidate))

    if versioned_candidates:
        versioned_candidates.sort(key=lambda item: item[0], reverse=True)
        return versioned_candidates[0][1]

    legacy_in_paper = Path("paper") / "paper_manifest.json"
    if legacy_in_paper.is_file():
        return legacy_in_paper

    legacy_root = Path("paper_manifest.json")
    if legacy_root.is_file():
        return legacy_root

    return None


def _parse_manifest_v1(path: Path) -> PaperManifestV1:
    paper_root = path.parent
    obj = _load_json(path)

    schema = obj.get("schemaVersion")
    if not isinstance(schema, int):
        raise ValueError("manifest.schemaVersion must be an integer")
    if schema not in (1, 2):
        raise ValueError(f"unsupported schemaVersion={schema} (supported: 1 or 2)")

    main_tex_rel = _first_present(obj, ["mainTex", "main_tex", "main"]) or "main.tex"
    if not isinstance(main_tex_rel, str):
        raise ValueError("manifest.mainTex must be a string")

    sections_rel: str | None = None
    section_files_rel: list[str] = []
    sections_field = _first_present(obj, ["sections", "sectionsDir", "sections_dir"])
    if isinstance(sections_field, str):
        sections_rel = sections_field
    elif isinstance(sections_field, list):
        section_files_rel = [str(x) for x in sections_field]
    elif isinstance(sections_field, dict):
        ddir = _first_present(sections_field, ["dir", "path"])
        if isinstance(ddir, str):
            sections_rel = ddir
        files = sections_field.get("files")
        if isinstance(files, list):
            section_files_rel = [str(x) for x in files]

    figures_rel = _first_present(obj, ["figuresDir", "figures_dir", "figures"]) or "figures"
    if isinstance(figures_rel, dict):
        figures_rel = _first_present(figures_rel, ["dir", "path"])
    if not isinstance(figures_rel, str):
        raise ValueError("manifest.figuresDir must be a string (or {dir: ...})")

    bib_field = _first_present(obj, ["bib", "bibliography"])
    if not isinstance(bib_field, dict):
        raise ValueError("manifest.bib must be an object")
    gen_rel = _first_present(bib_field, ["generated", "references_generated", "generatedBib"])
    man_rel = _first_present(bib_field, ["manual", "references_manual", "manualBib"])
    if not isinstance(gen_rel, str) or not gen_rel.strip():
        raise ValueError("manifest.bib.generated must be a non-empty string")
    if man_rel is None:
        man_rel = "references_manual.bib"
    if not isinstance(man_rel, str) or not man_rel.strip():
        raise ValueError("manifest.bib.manual must be a string (or omit to use default references_manual.bib)")

    main_tex = _resolve_from_paper_root(paper_root, main_tex_rel)
    sections_dir = _resolve_from_paper_root(paper_root, sections_rel) if sections_rel else None
    figures_dir = _resolve_from_paper_root(paper_root, figures_rel)
    bib_generated = _resolve_from_paper_root(paper_root, gen_rel)
    bib_manual = _resolve_from_paper_root(paper_root, man_rel)

    section_files: list[Path] = []
    for rel in section_files_rel:
        section_files.append(_resolve_from_paper_root(paper_root, rel))

    return PaperManifestV1(
        manifest_path=path,
        paper_root=paper_root,
        schema_version=schema,
        main_tex=main_tex,
        sections_dir=sections_dir,
        section_files=section_files,
        figures_dir=figures_dir,
        bib_generated=bib_generated,
        bib_manual=bib_manual,
        bib_generated_db=_bib_dbname(gen_rel),
        bib_manual_db=_bib_dbname(man_rel),
    )


def _iter_tex_files(paper_root: Path) -> Iterable[Path]:
    for p in sorted(paper_root.rglob("*.tex")):
        if p.is_file():
            yield p


def _scan_for_hep_uri(path: Path) -> list[int]:
    text = _read_text(path)
    lines: list[int] = []
    for i, ln in enumerate(text.splitlines(), start=1):
        if "hep://" in ln:
            lines.append(i)
            if len(lines) >= 30:
                break
    return lines


_RE_BIBKEY = re.compile(r"^\s*@\w+\s*\{\s*([^,\s]+)\s*,", flags=re.M)


def _read_bib_keys(path: Path) -> list[str]:
    if not path.is_file():
        return []
    keys = _RE_BIBKEY.findall(_read_text(path))
    seen: set[str] = set()
    out: list[str] = []
    for k in keys:
        if k in seen:
            continue
        seen.add(k)
        out.append(k)
    return out


_RE_BIBCMD = re.compile(r"(?<!\\)\\bibliography\s*\{([^}]*)\}", flags=re.S)
_RE_TEX_COMMENT = re.compile(r"(?<!\\)((?:\\\\)*)%[^\r\n]*")


def _bibliographies(source: str) -> Iterable[tuple[int, int, str]]:
    """Ignore comments, keeping original offsets for edits and literal database reads."""
    # Consume examples before looking for commands or comment characters
    # inside them. Keep every byte position in the decoded source.
    inert = re.compile(
        _RE_TEX_COMMENT.pattern
        + r"|(?<!\\)\\verb(?![A-Za-z])\*?(?P<sep>[^\r\n \t])[^\r\n]*?(?P=sep)"
        + r"|\\begin\{(?P<env>comment|verbatim\*?)\}.*?\\end\{(?P=env)\}",
        flags=re.S,
    )
    code = inert.sub(lambda m: " " * len(m[0]), source)
    # A literal disabled example cannot authorize an edit. Do not guess
    # branch selection for a nested or alternate conditional containing it.
    def disabled(match: re.Match) -> str:
        if re.search(r"\\if[a-zA-Z]*\b", match[1]) or (_RE_BIBCMD.search(match[0]) and r"\else" in match[1]):
            raise ValueError("conditional bibliography requires manual selection")
        return " " * len(match[0])
    code = re.sub(r"(?<!\\)\\iffalse(?![A-Za-z])(.*?)\\fi(?![A-Za-z])", disabled, code, flags=re.S)
    for match in _RE_BIBCMD.finditer(code.partition(r"\end{document}")[0]):
        start, end = match.span(1)
        # A comment inside the argument also removes the line break and indentation.
        raw = re.sub(_RE_TEX_COMMENT.pattern + r"(?:\r?\n[ \t]*)?", r"\1", source[start:end])
        yield start, end, raw


def _ensure_main_bibliography(main_tex_path: Path, *, gen_db: str, man_db: str) -> dict[str, Any]:
    """
    Ensure main.tex has a single \\bibliography{...} that references both dbs.

    Returns a small dict describing what happened.
    """
    before = main_tex_path.read_bytes().decode("utf-8")
    matches = list(_bibliographies(before))
    if not matches:
        raise ValueError(
            f"main.tex has no \\\\bibliography{{...}}; add one referencing '{gen_db},{man_db}' before \\end{{document}}"
        )
    if len(matches) != 1:
        raise ValueError("main.tex has multiple \\\\bibliography{...} commands; refuse to auto-patch")
    start, end, raw = matches[0]
    items: list[str] = []
    for part in raw.split(","):
        t = part.strip()
        if not t:
            continue
        if t.lower().endswith(".bib"):
            t = t[: -len(".bib")]
        items.append(t)

    # Ensure required DBs are included.
    had_gen = gen_db in items
    had_man = man_db in items
    if not had_gen:
        items.insert(0, gen_db)
    if not had_man:
        # Keep manual last so it never "accidentally" masks generated entries.
        items.append(man_db)

    # Leave comments and line endings intact, including inside a split argument.
    if _RE_TEX_COMMENT.search(before[start:end]):
        existing = bool(raw.strip())
        prefix = "" if had_gen else gen_db + ("," if existing else "")
        suffix = "" if had_man else "," + man_db
        replacement = prefix + before[start:end] + suffix
    else:
        replacement = ",".join(items)
    after = before[:start] + replacement + before[end:]
    changed = after != before
    return {
        "changed": changed,
        "before_text": before,
        "after_text": after,
        "old": raw.strip(),
        "new": ",".join(items),
        "had_generated": had_gen,
        "had_manual": had_man,
    }


def _maybe_write_backup(original_path: Path) -> tuple[bool, Path]:
    """
    Create a deterministic backup next to the file, if not already present.
    Returns (created, backup_path).
    """
    backup = original_path.with_suffix(original_path.suffix + ".bak")
    if backup.exists():
        return False, backup
    with backup.open("xb") as f:
        f.write(original_path.read_bytes())
    return True, backup


def _have_latexmk() -> bool:
    return shutil.which("latexmk") is not None


def _project_root(paper_root: Path) -> Path:
    root = paper_root.resolve()
    for candidate in (root, *root.parents):
        if (candidate / "project_charter.md").is_file() and (candidate / "research_contract.md").is_file():
            return candidate
    return root


def _input_key(path: Path, paper_root: Path) -> str:
    return Path(os.path.relpath(path.resolve(), paper_root.resolve())).as_posix()


def manuscript_inputs(paper_root: Path, tex_files: list[Path]) -> Iterable[Path]:
    yield from tex_files
    for name in (".latexmkrc", "latexmkrc"):
        if (paper_root / name).is_file():
            yield paper_root / name
    # BibTeX's database reads need not appear in TeX's recorder.
    for tex in tex_files:
        for _, _, databases in _bibliographies(_read_text(tex)):
            for name in databases.split(","):
                candidate = paper_root / name.strip()
                if candidate.suffix.lower() != ".bib":
                    candidate = candidate.with_suffix(".bib")
                if candidate.is_file():
                    yield candidate


def _digest(data: Any) -> str:
    return _sha256_bytes(json.dumps(data, sort_keys=True).encode("utf-8"))


def _configuration(root: Path, command: list[str]) -> str:
    # Capture settings that can change source resolution without editing TeX.
    # Keep the environment values out of the exported record.
    env = {k: v for k, v in os.environ.items()
           if k.startswith(("TEX", "LATEXMK", "BIBINPUTS", "BSTINPUTS")) or k == "SOURCE_DATE_EPOCH"}
    home = Path.home()
    files = [root / "latexmkrc", root / ".latexmkrc", home / ".latexmkrc",
             Path(os.environ.get("XDG_CONFIG_HOME", home / ".config")) / "latexmk" / "latexmkrc"]
    if env.get("LATEXMKRCSYS"):
        files.append(root / env["LATEXMKRCSYS"])
    for tool in ("latexmk", "pdflatex"):
        executable = shutil.which(tool)
        if executable:
            files.append(Path(executable))
    return _digest([command, env, {str(p): _sha256_file(p) for p in files if p.is_file()}])


def _recorder_paths(recorder: Path, root: Path) -> tuple[set[Path], set[Path]]:
    inputs: set[Path] = set()
    outputs: set[Path] = set()
    cwd = root.resolve()
    for line in recorder.read_text(encoding="utf-8").splitlines():
        kind, _, name = line.partition(" ")
        if kind == "PWD":
            if Path(name).resolve() != cwd:
                raise ValueError("recorder working directory differs from the manuscript root")
        elif kind in ("INPUT", "OUTPUT"):
            # Keep the recorded spelling (including spaces and directory
            # aliases) until its physical target has also been checked.
            (inputs if kind == "INPUT" else outputs).add(cwd / name)
    return inputs, outputs


def _command(main_tex: Path, build_dir: Path, force: bool) -> list[str]:
    return ["latexmk", *(["-g"] if force else []), "-pdf", "-recorder",
            "-interaction=nonstopmode", "-halt-on-error", f"-outdir={build_dir}",
            f"-jobname={main_tex.stem}", str(main_tex.resolve())]


def _binding(details: dict[str, Any], inputs: dict[str, str], outputs: dict[str, str],
             recorded: set[Path], root: Path) -> str:
    # The recorder contains logical names. Bind symlink destinations as well.
    aliases = {str(p): str(p.resolve()) for p in recorded if p.is_relative_to(root) and p != p.resolve()}
    return _digest([details["configuration_sha256"], details["main_tex"], inputs, outputs, aliases])


def compile_manuscript(
    paper_root: Path, main_tex: Path, input_hashes: dict[str, str], output_hashes: dict[str, str],
    details: dict[str, Any], trace_path: Path | None = None,
    check_recorded: Callable[[set[Path]], None] | None = None,
) -> None:
    """Compile the actual entry point once, plus at most one dependency-discovery rebuild."""
    root = paper_root.resolve()
    project = _project_root(root)
    stem = main_tex.stem
    details["main_tex"] = _relpath_str(main_tex, paper_root)
    for ext in (".pdf", ".fls", ".bbl", ".log"):
        _check_destination(root / f"{stem}{ext}", root)

    def trace(event: str, **values: Any) -> None:
        if trace_path is not None:
            _append_jsonl(trace_path, {"event": event, "ts": _utc_now(), **values})

    # Only a fresh directory can establish that this attempt produced both outputs.
    with tempfile.TemporaryDirectory(prefix=f".{stem}-build-", dir=root) as build_name:
        build = Path(build_name)
        built_pdf = build / f"{stem}.pdf"
        recorder = build / f"{stem}.fls"
        for attempt in range(2):
            command = _command(main_tex, build, bool(attempt))
            config = _configuration(root, command)
            proc = subprocess.run(command, cwd=str(paper_root), text=True, capture_output=True)
            details["exit_code"] = proc.returncode
            tail = ((proc.stdout or "") + (proc.stderr or ""))[-4000:]
            trace("compile_end", exit_code=proc.returncode, stdout_stderr_tail=tail)
            if proc.returncode != 0:
                raise ValueError("latexmk failed: " + (tail[-500:] if trace_path is None else "see build_trace.jsonl"))
            if not built_pdf.is_file() or built_pdf.is_symlink():
                raise ValueError(f"latexmk returned success without producing the requested PDF: {built_pdf.name}")
            if not recorder.is_file() or recorder.is_symlink():
                raise ValueError("build has no recorder (.fls); current PDF input bindings are unavailable")
            if config != _configuration(root, command):
                raise ValueError("build configuration changed during compilation")
            recorded, products = _recorder_paths(recorder, root)
            local_inputs: set[Path] = set()
            for source in sorted(recorded):
                target = source.resolve()
                if target.is_relative_to(build):
                    continue
                if target.is_relative_to(project):
                    local_inputs.add(target)
                else:
                    trace("environment_input", path=str(target))
            if main_tex.resolve() not in local_inputs:
                raise ValueError("recorder does not bind the declared mainTex")
            for key, expected in input_hashes.items():
                if _sha256_file(root / key) != expected:
                    raise ValueError(f"input changed during compilation: {key}")
            discovered = sorted(p for p in local_inputs if _input_key(p, root) not in input_hashes)
            if not discovered:
                break
            if attempt:
                raise ValueError("compilation discovered additional unbound inputs after the dependency discovery pass")
            for source in discovered:
                key, digest = _input_key(source, root), _sha256_file(source)
                input_hashes[key] = digest
                trace("discovered_input_hash", path=key, sha256=digest)
            built_pdf.unlink()
            recorder.unlink()

        if check_recorded:
            if built_pdf not in products:
                raise ValueError("recorder does not bind this build's PDF")
            check_recorded(recorded)
        products = [build / f"{stem}{ext}" for ext in (".bbl", ".fls", ".log", ".pdf")]
        for file in products:
            if file.is_symlink() or (root / file.name).resolve() in local_inputs or file.name in input_hashes:
                raise ValueError(f"unsafe build output or input collision: {file.name}")
        for file in products:
            if file.is_file():
                output_hashes[file.name] = _sha256_file(file)
                file.replace(root / file.name)
        details.update(status="ok", requested=True, pdf=built_pdf.name, build_dir=build.name,
                       force=bool(attempt), configuration_sha256=config)
        details["binding_sha256"] = _binding(details, input_hashes, output_hashes, recorded, root)


def verify_compilation(root: Path, details: dict[str, Any], inputs: dict[str, str],
                       outputs: dict[str, str]) -> set[Path]:
    """Recheck a local writer compilation without invoking any tool or trusting a loose .fls."""
    root = root.resolve()
    project = _project_root(root)
    if (not all(isinstance(item, dict) for item in (details, inputs, outputs))
            or details.get("status") != "ok" or details.get("requested") is not True
            or details.get("exit_code") != 0 or not isinstance(details.get("main_tex"), str)
            or not isinstance(details.get("force"), bool) or not isinstance(details.get("build_dir"), str)):
        raise ValueError("incomplete or historical compilation receipt")
    main = root / details["main_tex"]
    build = root / details["build_dir"]
    pdf = f"{main.stem}.pdf"
    fls = f"{main.stem}.fls"
    if (not main.resolve().is_relative_to(root) or _input_key(main, root) not in inputs
            or build.parent != root or not build.name.startswith(f".{main.stem}-build-")
            or pdf != details.get("pdf") or pdf not in outputs or fls not in outputs):
        raise ValueError("receipt does not bind this entry point, PDF and recorder")
    if details.get("configuration_sha256") != _configuration(root, _command(main, build, details["force"])):
        raise ValueError("build configuration changed or was not recorded")
    for group, bound in (("input", inputs), ("output", outputs)):
        for key, expected in bound.items():
            target = root / key
            if (Path(key).is_absolute() or not target.resolve().is_relative_to(project)
                    or (group == "output" and (target.parent != root or target.is_symlink()))
                    or not target.is_file() or _sha256_file(target) != expected):
                raise ValueError(f"missing, unsafe or changed build {group}: {key}")
    recorded, products = _recorder_paths(root / fls, root)
    if build / pdf not in products or main.resolve() not in {p.resolve() for p in recorded}:
        raise ValueError("recorder does not bind this build's source and PDF")
    if details.get("binding_sha256") != _binding(details, inputs, outputs, recorded, root):
        raise ValueError("inconsistent build bindings or changed path aliases")
    for source in recorded:
        target = source.resolve()
        if target.is_relative_to(project) and not target.is_relative_to(build) and _input_key(target, root) not in inputs:
            raise ValueError(f"unbound local recorder input: {source}")
    return recorded


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "--paper-manifest",
        type=Path,
        default=None,
        help="Path to paper_manifest.json (default: highest ./paper/v*/paper_manifest.json, then ./paper/paper_manifest.json, then ./paper_manifest.json).",
    )
    ap.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate and report what would change, but do not write any files and do not compile.",
    )
    ap.add_argument("--compile", action="store_true", help="Compile the manifest's mainTex; missing latexmk or PDF is an error.")
    ap.add_argument("--run-card", type=Path, default=None, help="Optional run-card JSON to copy into paper/ for traceability.")
    args = ap.parse_args()

    manifest_path: Path | None = args.paper_manifest
    if manifest_path is None:
        manifest_path = _discover_default_manifest()
        if manifest_path is None:
            print(
                "ERROR: --paper-manifest not provided and no default manifest found "
                "(paper/v*/paper_manifest.json, paper/paper_manifest.json, paper_manifest.json)",
                file=sys.stderr,
            )
            return 2

    manifest_path = manifest_path.expanduser().absolute()
    root = manifest_path.parent
    metadata = (root / "export_manifest.json", root / "build_trace.jsonl")

    def overlaps_metadata(path: Path) -> bool:
        return any(path.resolve() == p.resolve() or (p.exists() and path.exists() and path.samefile(p))
                   for p in metadata)

    if not args.dry_run:
        try:
            for path in metadata:
                _check_destination(path, root)
            if overlaps_metadata(manifest_path) or (args.run_card and overlaps_metadata(args.run_card.expanduser())):
                raise ValueError("writer metadata overlaps a manifest or run card")
        except (OSError, ValueError, RuntimeError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 2

    def reject_manifest(message: str) -> int:
        # A failed attempt at this entrypoint must not leave an earlier success
        # receipt available for a later bundle importer to mistake for this run.
        if not args.dry_run and manifest_path.parent.is_dir():
            _write_json(manifest_path.parent / "export_manifest.json", {
                "schemaVersion": 1, "tool": "research-writer",
                "entrypoint": "consume_paper_manifest", "status": "failed",
                "generated_at_utc": _utc_now(), "message": message,
                "paper_manifest": manifest_path.name,
                "compile": {"requested": bool(args.compile), "status": "not_run", "pdf": None, "log": None},
            })
        print(f"ERROR: {message}", file=sys.stderr)
        return 2

    if not manifest_path.is_file():
        return reject_manifest(f"paper manifest not found: {manifest_path}")

    try:
        manifest = _parse_manifest_v1(manifest_path)
    except Exception as exc:
        return reject_manifest(f"invalid paper manifest: {exc}")

    paper_root = manifest.paper_root
    trace_path = None if args.dry_run else paper_root / "build_trace.jsonl"
    if not args.dry_run:
        try:
            sources = [manifest.main_tex, manifest.bib_generated, manifest.bib_manual, *manifest.section_files]
            if any(overlaps_metadata(p) for p in sources):
                raise ValueError("writer metadata overlaps a manuscript input")
            for path in (manifest.main_tex, manifest.bib_manual):
                _check_destination(path, paper_root)
            if manifest.main_tex.resolve() in {manifest_path.resolve(), manifest.bib_generated.resolve(),
                                               manifest.bib_manual.resolve()}:
                raise ValueError("main manuscript overlaps another input")
        except (OSError, ValueError, RuntimeError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 2
    compile_status = "not_requested"
    compile_details: dict[str, Any] = {"requested": bool(args.compile)}
    output_pdf = paper_root / (manifest.main_tex.stem + ".pdf")
    output_log = paper_root / (manifest.main_tex.stem + ".log")
    current_log = False
    input_hashes: dict[str, str] = {}
    output_hashes: dict[str, str] = {}
    run_card_info: dict[str, Any] | None = None

    def export_result(status: str, message: str | None = None) -> None:
        if args.dry_run:
            return
        _write_json(paper_root / "export_manifest.json", {
            "schemaVersion": manifest.schema_version,
            "tool": "research-writer",
            "entrypoint": "consume_paper_manifest",
            "generated_at_utc": _utc_now(),
            "status": status,
            "message": message,
            "paper_manifest": _relpath_str(manifest.manifest_path, paper_root),
            "paper": {
                "main_tex": _relpath_str(manifest.main_tex, paper_root),
                "bib": {"generated": _relpath_str(manifest.bib_generated, paper_root),
                        "manual": _relpath_str(manifest.bib_manual, paper_root)},
                "figures_dir": _relpath_str(manifest.figures_dir, paper_root),
            },
            "compile": {
                **compile_details, "status": compile_status,
                "pdf": _relpath_str(output_pdf, paper_root) if status == "ok" and compile_status == "ok" else None,
                "log": _relpath_str(output_log, paper_root) if current_log else None,
            },
            "run_card": run_card_info,
            "input_hashes": input_hashes,
            "output_hashes": output_hashes,
            "trace": {"build_trace_jsonl": "build_trace.jsonl"},
        })

    # Replace a previous successful receipt before doing work that may fail.
    export_result("in_progress")
    _append_jsonl(
        trace_path,
        {
            "event": "run_start",
            "ts": _utc_now(),
            "paper_root": str(paper_root),
            "manifest": str(manifest.manifest_path),
            "schemaVersion": manifest.schema_version,
            "dry_run": bool(args.dry_run),
            "compile_requested": bool(args.compile),
        },
    )

    if args.run_card is not None:
        run_card_path = args.run_card.expanduser().resolve()
        if not run_card_path.is_file():
            _append_jsonl(
                trace_path,
                {
                    "event": "run_card_error",
                    "ts": _utc_now(),
                    "message": "run-card not found",
                    "path": str(run_card_path),
                },
            )
            print(f"ERROR: --run-card not found: {run_card_path}", file=sys.stderr)
            export_result("failed", "run-card not found")
            return 2
        try:
            if args.dry_run:
                raw = run_card_path.read_bytes()
                digest = _sha256_bytes(raw)
                parsed: Any = None
                parse_error: str | None = None
                try:
                    parsed = json.loads(raw.decode("utf-8", errors="replace"))
                except Exception as exc:
                    parse_error = str(exc)
                run_card_info = {
                    "input_path": str(run_card_path),
                    "path": None,
                    "sha256": digest,
                    "parse_error": parse_error,
                    "summary": _safe_json_summary(parsed),
                    "dry_run": True,
                }
            else:
                run_card_info = _stage_run_card(run_card_path, paper_root=paper_root)
        except Exception as exc:
            return reject_manifest(f"cannot stage run card: {exc}")
        _append_jsonl(trace_path, {"event": "run_card_loaded", "ts": _utc_now(), "run_card": run_card_info})

    def fail(msg: str, *, details: dict[str, Any] | None = None) -> int:
        payload = {"event": "run_failed", "ts": _utc_now(), "message": msg}
        if details:
            payload.update(details)
        _append_jsonl(trace_path, payload)
        export_result("failed", msg)
        print(f"ERROR: {msg}", file=sys.stderr)
        return 2

    # Validate: required paths exist.
    if not manifest.main_tex.is_file():
        return fail("main.tex not found", details={"path": _relpath_str(manifest.main_tex, paper_root)})
    if manifest.sections_dir is not None and not manifest.sections_dir.is_dir():
        return fail("sections directory not found", details={"path": _relpath_str(manifest.sections_dir, paper_root)})
    for p in manifest.section_files:
        if not p.is_file():
            return fail("section file not found", details={"path": _relpath_str(p, paper_root)})
    if not manifest.bib_generated.is_file():
        return fail("references_generated.bib not found", details={"path": _relpath_str(manifest.bib_generated, paper_root)})
    if not manifest.figures_dir.exists():
        return fail("figures path not found", details={"path": _relpath_str(manifest.figures_dir, paper_root)})

    # Validate: no hep:// in any .tex under paper root.
    hep_violations: list[dict[str, Any]] = []
    tex_files = list(_iter_tex_files(paper_root))
    for p in tex_files:
        lines = _scan_for_hep_uri(p)
        if lines:
            hep_violations.append({"path": _relpath_str(p, paper_root), "lines": lines})
    if hep_violations:
        return fail("found forbidden 'hep://' in .tex files", details={"violations": hep_violations})

    # Validate: citekey conflicts between generated and manual bib.
    gen_keys = _read_bib_keys(manifest.bib_generated)
    man_keys = _read_bib_keys(manifest.bib_manual)
    overlap = sorted(set(gen_keys).intersection(set(man_keys)))
    if overlap:
        return fail(
            "citekey conflict between references_generated.bib and references_manual.bib",
            details={
                "conflicts": overlap[:200],
                "suggestion": (
                    "Rename citekeys in references_manual.bib (recommended) or regenerate references_generated.bib "
                    "to avoid duplicates; do not keep the same key in both files."
                ),
            },
        )

    # Hygiene: ensure main.tex references both bib databases.
    try:
        before_sha = _sha256_file(manifest.main_tex)
        bib_patch = _ensure_main_bibliography(manifest.main_tex, gen_db=manifest.bib_generated_db, man_db=manifest.bib_manual_db)
        changed = bool(bib_patch.get("changed"))

    except (OSError, ValueError) as exc:
        return fail(f"failed to ensure main.tex bibliography layering: {exc}")

    # Hygiene: create empty manual bib if missing.
    created_manual = False
    if not manifest.bib_manual.exists():
        if args.dry_run:
            _append_jsonl(
                trace_path,
                {
                    "event": "manual_bib_missing",
                    "ts": _utc_now(),
                    "path": _relpath_str(manifest.bib_manual, paper_root),
                    "would_create": True,
                },
            )
        else:
            manifest.bib_manual.parent.mkdir(parents=True, exist_ok=True)
            with manifest.bib_manual.open("x", encoding="utf-8") as manual:
                manual.write("% references_manual.bib (created by research-writer; user-maintained)\n")
            created_manual = True
            _append_jsonl(
                trace_path,
                {
                    "event": "manual_bib_created",
                    "ts": _utc_now(),
                    "path": _relpath_str(manifest.bib_manual, paper_root),
                    "sha256": _sha256_file(manifest.bib_manual),
                },
            )

    try:
        if _sha256_file(manifest.main_tex) != before_sha:
            return fail("main manuscript changed before bibliography update")
        if changed and args.dry_run:
            _append_jsonl(
                trace_path,
                {
                    "event": "main_tex_bibliography_planned",
                    "ts": _utc_now(),
                    "path": _relpath_str(manifest.main_tex, paper_root),
                    "before_sha256": before_sha,
                    "old": bib_patch.get("old"),
                    "new": bib_patch.get("new"),
                },
            )
        else:
            backup_created = False
            backup_path: Path | None = None
            if changed and (not args.dry_run):
                _check_destination(manifest.main_tex.with_suffix(manifest.main_tex.suffix + ".bak"), paper_root)
                backup_created, backup_path = _maybe_write_backup(manifest.main_tex)
                _write_text(manifest.main_tex, str(bib_patch.get("after_text")))

            after_sha = _sha256_file(manifest.main_tex)
            if changed:
                _append_jsonl(
                    trace_path,
                    {
                        "event": "main_tex_bibliography_updated",
                        "ts": _utc_now(),
                        "path": _relpath_str(manifest.main_tex, paper_root),
                        "before_sha256": before_sha,
                        "after_sha256": after_sha,
                        "backup_created": backup_created,
                        "backup_path": _relpath_str(backup_path, paper_root) if backup_path else None,
                        "old": bib_patch.get("old"),
                        "new": bib_patch.get("new"),
                        "had_generated": bib_patch.get("had_generated"),
                        "had_manual": bib_patch.get("had_manual"),
                    },
                )
            else:
                _append_jsonl(
                    trace_path,
                    {
                        "event": "main_tex_bibliography_ok",
                        "ts": _utc_now(),
                        "path": _relpath_str(manifest.main_tex, paper_root),
                        "before_sha256": before_sha,
                        "after_sha256": after_sha,
                        "old": bib_patch.get("old"),
                        "new": bib_patch.get("new"),
                        "had_generated": bib_patch.get("had_generated"),
                        "had_manual": bib_patch.get("had_manual"),
                    },
                )
    except Exception as exc:
        return fail(f"failed to ensure main.tex bibliography layering: {exc}")

    # Audit: record input checksums for core inputs (manifest, tex, bib, figures).
    try:
        inputs = [manifest.manifest_path, *manuscript_inputs(paper_root, tex_files),
                  manifest.bib_generated, manifest.bib_manual]
        if manifest.figures_dir.is_dir():
            inputs.extend(p for p in sorted(manifest.figures_dir.rglob("*")) if p.is_file())
        for p in inputs:
            if p.is_file():
                key, digest = _input_key(p, paper_root), _sha256_file(p)
                input_hashes[key] = digest
                _append_jsonl(trace_path, {"event": "input_hash", "ts": _utc_now(), "path": key, "sha256": digest})
    except Exception as exc:
        return fail(f"failed to write input checksums: {exc}")

    _append_jsonl(
        trace_path,
        {
            "event": "validate_ok",
            "ts": _utc_now(),
            "created_manual_bib": created_manual,
        },
    )

    # Optional compile.
    if args.compile and (not args.dry_run):
        if not _have_latexmk():
            _append_jsonl(
                trace_path,
                {
                    "event": "compile_skipped",
                    "ts": _utc_now(),
                    "reason": "latexmk not found",
                },
            )
            compile_status = "unavailable"
            compile_details.update({"reason": "latexmk not found"})
            return fail("requested compilation is unavailable: latexmk not found")
        _append_jsonl(trace_path, {"event": "compile_start", "ts": _utc_now()})
        try:
            compile_manuscript(paper_root, manifest.main_tex, input_hashes, output_hashes, compile_details, trace_path)
        except (ValueError, OSError, RuntimeError) as exc:
            compile_status = "failed"
            return fail(f"could not complete latexmk build: {exc}")
        compile_status = "ok"
        current_log = output_log.name in output_hashes
    elif args.dry_run:
        compile_status = "dry_run"
        compile_details.update({"status": "dry_run"})

    _append_jsonl(trace_path, {"event": "run_done", "ts": _utc_now()})

    export_result("ok")

    print(f"[consume_manifest] ok: validated paper at {paper_root}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
