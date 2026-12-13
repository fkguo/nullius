from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

from .markdown_visibility import visible_markdown, without_inline_code
from .report_links import local_link_path, markdown_link_targets


REGISTRY_START = "<!-- MAIN_RESEARCH_REPORT_REGISTRY_START -->"
REGISTRY_END = "<!-- MAIN_RESEARCH_REPORT_REGISTRY_END -->"
SAFE_REPORT_ID = re.compile(r"^[a-z0-9][a-z0-9._-]*$")
REGISTRY_FRAGMENT = "main-research-report"
REGISTRY_COLUMNS = ["Report ID", "Report", "SHA-256", "Supersedes", "Superseded by"]


@dataclass(frozen=True)
class RegistryRow:
    report_id: str
    target: str
    sha256: str
    supersedes: str
    superseded_by: str


@dataclass(frozen=True)
class RegistryState:
    current_id: str
    current_target: str
    rows: dict[str, RegistryRow]
    paths: dict[str, Path]
    errors: list[dict[str, str]]


def _issue(code: str, message: str, path: str = "project_index.md") -> dict[str, str]:
    return {"code": code, "path": path, "message": message}


def _between(text: str) -> str | None:
    if text.count(REGISTRY_START) != 1 or text.count(REGISTRY_END) != 1:
        return None
    start = text.index(REGISTRY_START) + len(REGISTRY_START)
    end = text.index(REGISTRY_END)
    return text[start:end] if start < end else None


def _values(block: str, label: str) -> list[str]:
    return [
        match.strip() if label == "Current report" else match.strip().strip("`")
        for match in re.findall(rf"^- {re.escape(label)}:[ \t]*([^\r\n]*?)[ \t]*$", block, re.MULTILINE)
    ]


def _registry_addressed(text: str) -> bool:
    """The unsuffixed fragment selects the first matching heading only."""
    owner = 0
    previous = ""
    for line in text.splitlines():
        if line in {REGISTRY_START, REGISTRY_END}:
            if not owner:
                return False
            if line == REGISTRY_END:
                return True
        if not owner and re.search(rf"""<[A-Za-z][^>]*\s(?:id|name)\s*=\s*['"]?{REGISTRY_FRAGMENT}['"\s>]""",
                                   without_inline_code(line), re.IGNORECASE):
            return False
        heading = re.match(r"^ {0,3}(#{1,6})(?:[ \t]+(.*))?$", line)
        if heading:
            level = len(heading[1])
            title = re.sub(r"[ \t]+#+[ \t]*$", "", heading[2] or "").strip()
        elif previous and re.fullmatch(r" {0,3}(?:=+|-+)[ \t]*", line):
            level = 1 if "=" in line else 2
            title = previous
        else:
            previous = line.strip() if not line.startswith(("    ", "\t")) else ""
            continue
        previous = ""
        if owner and level <= owner:
            return False
        # Account for common inline formatting when checking anchor collisions.
        title = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", title)
        title = re.sub(r"\b_+(.+?)_+\b", r"\1", title)
        fragment = re.sub(r"[^\w -]", "", " ".join(title.lower().split())).replace(" ", "-")
        if fragment == REGISTRY_FRAGMENT:
            if owner:
                return False
            owner = level
    return False


def _cells(line: str) -> list[str]:
    # GFM splits at unescaped pipes, including pipes inside code spans. Only
    # one optional border on each side is syntax. Empty cells still count.
    cells = re.split(r"(?<!\\)\|", line.strip())
    if cells and not cells[0]:
        cells.pop(0)
    if cells and not cells[-1]:
        cells.pop()
    return [cell.strip().replace(r"\|", "|") for cell in cells]


def _parse_rows(block: str, first_line: int, errors: list[dict[str, str]]) -> dict[str, RegistryRow]:
    rows: dict[str, RegistryRow] = {}
    lines = block.splitlines()
    header = next((i for i, line in enumerate(lines) if _cells(line) == REGISTRY_COLUMNS), None)
    if header is None or header + 1 >= len(lines):
        errors.append(_issue("invalid_registry_table", f"line {first_line}: missing five-column report table header or delimiter"))
        return rows
    if header and lines[header - 1].strip():
        errors.append(_issue("invalid_registry_table", f"line {first_line + header}: separate the table from the preceding list with a blank line"))
    delimiter = _cells(lines[header + 1])
    if (len(delimiter) != 5 or not all(re.fullmatch(r":?-+:?", cell) for cell in delimiter)
            or any(line.startswith(("    ", "\t")) for line in lines[header:header + 2])):
        errors.append(_issue("invalid_registry_table", f"line {first_line + header + 1}: expected a five-column table delimiter"))
    ended = False
    for i, line in enumerate(lines):
        where = f"line {first_line + i}"
        if i in {header, header + 1}:
            continue
        if i < header:
            if "|" in line and not line.startswith(("- Current report ID:", "- Current report:")):
                errors.append(_issue("invalid_registry_row", f"{where}: report row outside the registry table"))
            continue
        if not line.strip():
            ended = True
            continue
        if ended or line.startswith(("    ", "\t")):
            errors.append(_issue("invalid_registry_row", f"{where}: report row outside the registry table"))
        cells = _cells(line)
        if len(cells) != 5:
            errors.append(_issue("invalid_registry_row", f"{where}: expected five report columns, found {len(cells)}"))
            # A renderer may truncate extra cells. Check the displayed report
            # as well so the digest and chain diagnostics survive the error.
            if len(cells) < 5:
                continue
        report_id = cells[0].strip("`")
        report_links = markdown_link_targets(cells[1], require_unique=True)
        if len(report_links) != 1:
            errors.append(_issue("registry_report_link_not_unique", f"{where}: Report cell for {report_id} needs exactly one visible [label](target) link"))
            continue
        target = report_links[0]
        sha256 = cells[2].strip("`")
        supersedes = cells[3].strip("`")
        superseded_by = cells[4].strip("`")
        if report_id in rows:
            errors.append(_issue("duplicate_report_id", f"{where}: duplicate registry row for {report_id}"))
            continue
        rows[report_id] = RegistryRow(report_id, target, sha256, supersedes, superseded_by)
    return rows


def _resolve_target(project_root: Path, row: RegistryRow, errors: list[dict[str, str]]) -> Path | None:
    target = local_link_path(row.target)
    if target is None:
        errors.append(_issue("invalid_report_target", f"{row.report_id} must use a project-relative Markdown link"))
        return None
    if ".." in target.parts:
        errors.append(_issue("invalid_report_target", f"{row.report_id} target cannot contain parent traversal"))
        return None
    candidate = project_root / target
    cursor = candidate
    while cursor != project_root:
        if cursor.is_symlink():
            errors.append(_issue("invalid_report_file", f"{row.report_id} target must be a regular non-template Markdown file"))
            return None
        cursor = cursor.parent
    if cursor != project_root:
        errors.append(_issue("invalid_report_file", f"{row.report_id} target must be a regular non-template Markdown file"))
        return None
    path = candidate.resolve()
    try:
        path.relative_to(project_root)
    except ValueError:
        errors.append(_issue("report_target_escapes_project", f"{row.report_id} target escapes the project root"))
        return None
    try:
        path.relative_to(project_root / "reports")
    except ValueError:
        errors.append(_issue("report_target_outside_reports", f"{row.report_id} target must stay under reports/"))
        return None
    if not path.is_file() or path.suffix.lower() != ".md" or path.name.endswith("_template.md"):
        errors.append(_issue("invalid_report_file", f"{row.report_id} target must be a regular non-template Markdown file"))
        return None
    return path


def _check_relations(rows: dict[str, RegistryRow], current_id: str, errors: list[dict[str, str]]) -> None:
    for row in rows.values():
        if row.supersedes != "none":
            prior = rows.get(row.supersedes)
            if prior is None or prior.superseded_by != row.report_id:
                errors.append(_issue("broken_supersession_relation", f"{row.report_id} and {row.supersedes} do not record both relation directions"))
        if row.superseded_by != "none":
            successor = rows.get(row.superseded_by)
            if successor is None or successor.supersedes != row.report_id:
                errors.append(_issue("broken_supersession_relation", f"{row.report_id} and {row.superseded_by} do not record both relation directions"))
    heads = [row.report_id for row in rows.values() if row.superseded_by == "none"]
    if len(heads) != 1 or heads[0] != current_id:
        errors.append(_issue("current_report_not_chain_head", "the current entry point must target the unique unsuperseded report"))
        return
    visited: set[str] = set()
    cursor = current_id
    while cursor != "none" and cursor in rows and cursor not in visited:
        visited.add(cursor)
        cursor = rows[cursor].supersedes
    if cursor != "none" or visited != set(rows):
        errors.append(_issue("invalid_supersession_chain", "registered reports must form one acyclic supersession chain"))


def load_report_registry(project_root: Path) -> RegistryState:
    root = project_root.expanduser().resolve()
    index = root / "project_index.md"
    errors: list[dict[str, str]] = []
    if index.is_symlink():
        return RegistryState("", "", {}, {}, [_issue("invalid_project_index", "the root project_index.md cannot be a symbolic link")])
    if not index.is_file():
        return RegistryState("", "", {}, {}, [_issue("missing_project_index", "project_index.md is required")])
    index_text = visible_markdown(
        index.read_text(encoding="utf-8", errors="replace"),
        preserved_markers={REGISTRY_START, REGISTRY_END},
    )
    block = _between(index_text)
    if block is None:
        return RegistryState("", "", {}, {}, [_issue("invalid_registry_markers", "the report registry markers must occur once and in order")])
    if not _registry_addressed(index_text):
        errors.append(_issue("invalid_registry_section", f"project_index.md#{REGISTRY_FRAGMENT} does not address the section containing the registry markers"))
    current_ids = _values(block, "Current report ID")
    current_reports = _values(block, "Current report")
    if len(current_ids) != 1 or len(current_reports) != 1:
        errors.append(_issue("current_report_pointer_not_unique", "the registry must declare exactly one current report ID and link"))
    current_id = current_ids[0] if current_ids else ""
    current_report_value = current_reports[0] if len(current_reports) == 1 else ""
    current_links = markdown_link_targets(current_report_value, require_unique=True)
    if current_report_value and current_report_value.strip("`") != "(none yet)" and len(current_links) != 1:
        errors.append(_issue("current_report_link_not_unique", "the current report pointer needs exactly one visible [label](target) link"))
    current_target = current_links[0] if len(current_links) == 1 else ""
    first_line = index_text.count("\n", 0, index_text.index(REGISTRY_START)) + 1
    rows = _parse_rows(block, first_line, errors)
    if not current_id or current_id == "(none yet)" or not current_target:
        errors.append(_issue("no_current_report", "no main research report is promoted"))
        return RegistryState(current_id, current_target, rows, {}, errors)
    if not SAFE_REPORT_ID.fullmatch(current_id) or current_id not in rows:
        errors.append(_issue("invalid_current_report_id", "the current report ID must be safe and registered"))
    paths: dict[str, Path] = {}
    for row in rows.values():
        if not SAFE_REPORT_ID.fullmatch(row.report_id) or not re.fullmatch(r"[0-9a-f]{64}", row.sha256):
            errors.append(_issue("invalid_registry_row", f"{row.report_id} has an invalid ID or SHA-256"))
            continue
        path = _resolve_target(root, row, errors)
        if path is not None:
            paths[row.report_id] = path
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            if digest != row.sha256:
                errors.append(_issue("registered_report_mutated", f"{row.report_id} no longer matches its immutable SHA-256", row.target))
    if current_id in rows and rows[current_id].target != current_target:
        errors.append(_issue("current_report_target_mismatch", "the current report link does not match its registry row"))
    if current_id in rows:
        _check_relations(rows, current_id, errors)
    return RegistryState(current_id, current_target, rows, paths, errors)
