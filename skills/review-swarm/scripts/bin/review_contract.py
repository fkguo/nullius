#!/usr/bin/env python3
"""
Shared review-output contract helpers for swarm runners and standalone checker.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any, Optional


# --- Markdown contract constants ---
REQUIRED_HEADERS = [
    "## Blockers",
    "## High-severity",
    "## Non-blocking",
    "## Real-research fit",
    "## Robustness & safety",
    "## Specific patch suggestions",
]

# Optional headers recognized by the contract but not required.
# Reviews that include these get proper parsing.
OPTIONAL_HEADERS = [
    "## Methodology",
]

# --- JSON contract constants ---
JSON_REQUIRED_FIELDS = {"blocking_issues", "verdict", "summary"}
JSON_VALID_VERDICTS = {"PASS", "FAIL"}

_RE_GEMINI_HOOK_PREAMBLE = re.compile(r"^Hook registry initialized with \d+ hook entries\s*$")
_RE_GEMINI_INLINE_PREFIXES = [
    re.compile(r"^\s*Hook registry initialized with \d+ hook entries\s*"),
    re.compile(r"^\s*MCP issues detected\. Run /mcp list for status\.\s*"),
]
_RE_GEMINI_STARTUP_LINES = [
    _RE_GEMINI_HOOK_PREAMBLE,
    re.compile(r"^MCP issues detected\. Run /mcp list for status\.\s*$"),
    re.compile(r"^Registering notification handlers for server '.*'\. Capabilities: .*$"),
    re.compile(r"^(completions|resources|tools): .*$"),
    re.compile(r"^\}$"),
    re.compile(
        r"^Server '.*' has tools but did not declare 'listChanged' capability\. Listening anyway for robustness\.\.\.\s*$"
    ),
    re.compile(
        r"^Server '.*' has resources but did not declare 'listChanged' capability\. Listening anyway for robustness\.\.\.\s*$"
    ),
    re.compile(
        r"^Server '.*' has prompts but did not declare 'listChanged' capability\. Listening anyway for robustness\.\.\.\s*$"
    ),
    re.compile(r"^Server '.*' supports tool updates\. Listening for changes\.\.\.\s*$"),
    re.compile(r"^Server '.*' supports resource updates\. Listening for changes\.\.\.\s*$"),
    re.compile(r"^Scheduling MCP context refresh\.\.\.\s*$"),
    re.compile(r"^Executing MCP context refresh\.\.\.\s*$"),
    re.compile(r"^MCP context refresh complete\.\s*$"),
]
_RE_VERDICT_LINE = re.compile(r"VERDICT\s*:\s*(READY|NOT_READY)[.。]?", re.IGNORECASE | re.ASCII)
_RE_VERDICT_LABEL = re.compile(r"VERDICT\s*:", re.IGNORECASE | re.ASCII)
_RE_FENCE = re.compile(r"^(`{3,}|~{3,})(.*)$")
_REQUIRED_SECTION_NAMES = {h.casefold() for h in REQUIRED_HEADERS}
_SECTION_NAMES = _REQUIRED_SECTION_NAMES | {h.casefold() for h in OPTIONAL_HEADERS}
_RE_HEADING = re.compile(r"^ {0,3}#{1,6}[ \t]+(.+?)\s*$")
_RE_NUMBER = re.compile(r"^(?:\d+[.)]|\(\d+\))\s+")
_BLOCKER_CONFLICT = "READY requires no blocking issues"
_BLOCKER_CONTEXT = "check the explanation following the no-blockers declaration before counting approval"
_JSON_BLOCKER_CONFLICT = "PASS cannot carry blocking issues"


def normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def strip_markdown_fences(text: str) -> str:
    """Unwrap only a single complete report, never an excerpt or truncated fence."""
    text = normalize_newlines(text).removeprefix("\ufeff").strip("\n").rstrip()
    lines = text.split("\n")
    opener = _RE_FENCE.match(lines[0].lstrip())
    if not opener or opener[2].strip().lower() not in {"", "json", "markdown", "md", "text"}:
        return text
    run = opener[1]
    for i, line in enumerate(lines[1:], 1):
        mark = line.strip()
        if mark.startswith(run) and not mark.strip(run[0]):
            return "\n".join(lines[1:i]).strip("\n") if i == len(lines) - 1 else text
    return text


def _load_json(text: str) -> Any:
    def unique_fields(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        fields = {}
        for key, value in pairs:
            if key in fields:
                raise ValueError(f"duplicate JSON field {key!r}")
            fields[key] = value
        return fields

    def invalid_constant(token: str) -> None:
        raise ValueError(f"invalid JSON constant {token}")

    def finite_float(token: str) -> float:
        value = float(token)
        if not math.isfinite(value) or (value == 0 and re.search("[1-9]", token.lower().split("e")[0])):
            invalid_constant(token)
        return value

    return json.loads(text, object_pairs_hook=unique_fields, parse_constant=invalid_constant, parse_float=finite_float)


def _json_report(text: str) -> tuple[Optional[str], list[str]]:
    try:
        obj = _load_json(text)
    except (ValueError, RecursionError) as exc:
        return None, [f"invalid JSON: {exc}"]
    if not isinstance(obj, dict):
        return None, ["JSON root must be an object"]
    errs = [f"missing field: {field}" for field in sorted(JSON_REQUIRED_FIELDS - obj.keys())]
    raw = obj.get("verdict")
    verdict = raw.strip().upper() if isinstance(raw, str) and raw.strip().isascii() else None
    if verdict not in JSON_VALID_VERDICTS:
        errs.append(f"bad verdict: {raw!r} (expected PASS or FAIL)")
    if not isinstance(obj.get("summary"), str) or not obj["summary"].strip():
        errs.append("summary must be a non-empty string")
    if not isinstance(obj.get("blocking_issues"), list):
        errs.append("blocking_issues must be an array")
    elif verdict == "PASS" and obj["blocking_issues"]:
        errs.append(_JSON_BLOCKER_CONFLICT)
    kind = obj.get("review_kind")
    notebook = kind in ("notebook", "notebook_batch", "notebook_cross_section")
    if kind == "notebook":
        for field in ("scope_sha256", "cross_section_reasoning"):
            if not isinstance(obj.get(field), str) or not obj[field].strip():
                errs.append(f"notebook review requires non-empty {field}")
        for field in ("sections", "dependencies"):
            if not isinstance(obj.get(field), list):
                errs.append(f"notebook review requires {field} array")
    # Check the decision against declared coverage. The host verifies the
    # inventory, source anchors and actual coverage of each notebook report.
    if notebook:
        if type(obj.get("schema_version")) is not int or obj["schema_version"] != 1:
            errs.append("notebook review schema_version must equal 1")
        for field in ("sections", "units", "section_reviews"):
            entries = obj.get(field)
            if verdict == "PASS" and isinstance(entries, list) and any(
                isinstance(e, dict) and "status" in e and e["status"] != "complete" for e in entries
            ):
                errs.append(f"notebook PASS contradicts {field} status")
        opaque = obj.get("opaque_sources")
        if verdict == "PASS" and isinstance(opaque, list) and any(
            isinstance(e, dict) and e.get("required_for_reasoning") is True for e in opaque
        ):
            errs.append("notebook PASS requires readable evidence for every necessary source")
    check_declared = notebook or verdict == "PASS"
    for field in ("coverage_status", "dependency_closure"):
        required = notebook and (field == "coverage_status" or kind != "notebook_batch")
        if required or (check_declared and field in obj):
            if obj.get(field) not in ("complete", "incomplete"):
                errs.append(f"review requires explicit {field}")
            elif verdict == "PASS" and obj[field] != "complete":
                errs.append(f"PASS requires complete {field}")
    for field in ("missing_dependencies", "additional_context_requests"):
        if (notebook and field == "missing_dependencies") or (check_declared and field in obj):
            if not isinstance(obj.get(field), list):
                errs.append(f"review requires {field} array")
            elif verdict == "PASS" and obj[field]:
                errs.append(f"PASS cannot carry {field}")
    return {"PASS": "VERDICT: READY", "FAIL": "VERDICT: NOT_READY"}.get(verdict), errs


def check_json_review_contract_text(text: str) -> list[str]:
    return _json_report(strip_markdown_fences(text))[1]


def _unemphasize(label: str) -> str:
    while label.startswith(("*", "_")):
        marker = re.match(r"\*{1,3}|_{1,3}", label)[0]
        inner = label[len(marker):-len(marker)]
        if not label.endswith(marker) or inner.count(marker) >= 2:
            break  # Separately emphasized label and value.
        label = inner.strip()
    return label


def _heading_label(line: str) -> str:
    heading = _RE_HEADING.match(line)
    return re.sub(r"\s+#+$", "", heading[1]) if heading else line.strip()


def _labeled_value(line: str) -> tuple[str, Optional[str]]:
    """Recognize the label independently of its decoration and preserve the value."""
    label = _unemphasize(re.sub(r"^[-*+]\s+", "", _heading_label(line)))
    label = _unemphasize(_RE_NUMBER.sub("", label))
    label = re.sub(r"^(\*{1,3}|_{1,3})([^:：]+[:：])\1", r"\2", label)
    parts = re.split(r"[:：]", label, maxsplit=1)
    return _unemphasize(parts[0].strip()), parts[1].strip() if len(parts) == 2 else None


def _verdict_line(line: str) -> str:
    # A final period may sit outside emphasis on the value or the entire declaration.
    key, value = _labeled_value(re.sub(r"(?<=[*_])\s*[.。]\s*$", "", line))
    if key.casefold() in {"overall verdict", "final verdict"}:
        key = "VERDICT"
    return key + ": " + _unemphasize(value) if value is not None else key


def sanitize_contract_text(text: str) -> str:
    """Skip a transport preamble without skipping an earlier verdict or quoted report."""
    cleaned = normalize_newlines(text).removeprefix("\ufeff").strip("\n")
    lines = cleaned.split("\n")
    for i, line in enumerate(lines):
        stripped = line.strip()
        if _RE_VERDICT_LABEL.match(_verdict_line(stripped)):
            cleaned = "\n".join(lines[i:])
            break
        if stripped.startswith(("#", "{", ">", "**", "<")) or _RE_FENCE.match(stripped) or _section_name(line) or _inline_section(line):
            break
    return cleaned.rstrip() + "\n"


def sanitize_contract_output(path: Path) -> bool:
    if not path.exists() or not path.is_file():
        return False
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return False
    cleaned = sanitize_contract_text(raw)
    if cleaned != raw:
        path.write_text(cleaned, encoding="utf-8")
        return True
    return False


def sanitize_gemini_text(text: str) -> str:
    """Derive a contract view without modifying original transport bytes."""
    raw = normalize_newlines(text)
    cleaned = raw.lstrip("\n")
    while cleaned:
        changed = False
        for pattern in _RE_GEMINI_INLINE_PREFIXES:
            match = pattern.match(cleaned)
            if match:
                cleaned = cleaned[match.end() :].lstrip()
                changed = True
                break
        if changed:
            continue

        lines = cleaned.split("\n")
        if not lines:
            break
        line = lines[0].strip()
        if not line:
            cleaned = "\n".join(lines[1:]).lstrip()
            continue
        if any(pattern.match(line) for pattern in _RE_GEMINI_STARTUP_LINES):
            cleaned = "\n".join(lines[1:]).lstrip()
            continue
        break

    # Gemini may prefix a JSON result with a thought line. Never scan ahead
    # for a second verdict, or pull JSON out of a quoted example.
    if cleaned.startswith("thought:") and "\n" in cleaned:
        candidate = cleaned.split("\n", 1)[1].lstrip()
        if strip_markdown_fences(candidate).lstrip().startswith("{"):
            cleaned = candidate
    return sanitize_contract_text(cleaned)


def sanitize_gemini_output(path: Path) -> bool:
    """Explicit mutable-file utility; runtime consumers use the pure text view."""
    if not path.exists() or not path.is_file():
        return False
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return False
    cleaned = sanitize_gemini_text(raw)
    if cleaned != raw:
        path.write_text(cleaned, encoding="utf-8")
        return True
    return False


def _report_lines(text: str, *, include_code: bool = False) -> list[str]:
    """Quoted code and comments cannot supply report headings or verdicts."""
    visible: list[str] = []
    fence = ""
    comment = False
    for line in text.split("\n"):
        stripped = line.strip()
        if fence:
            if stripped.startswith(fence) and not stripped.strip(fence[0]):
                fence = ""
            elif include_code and stripped:
                # A code-only patch proposal is still content. Preserve it as a
                # quotation so it cannot supply a heading or a second verdict.
                visible.append("> " + line)
            continue
        # Drop only the commented spans, preserving visible text on either
        # side, including a finding or a second verdict after the terminator.
        parts = []
        while comment or "<!--" in line:
            if comment:
                _, end, line = line.partition("-->")
                if not end:
                    break
                comment = False
            else:
                # An inline code span may literally describe a comment marker.
                token = re.search(r"(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<!--", line)
                parts.append(line[:token.start()])
                comment = token[0] == "<!--"
                if not comment:
                    parts.append(token[0])
                line = line[token.end():]
        line = "".join(parts) + line
        stripped = line.strip()
        if not stripped:
            continue
        if line.expandtabs(4).startswith("    ") and (
            _RE_VERDICT_LABEL.match(_verdict_line(line)) or _inline_section(line) or _section_name(line.lstrip())
        ):
            if include_code:
                visible.append("> " + line)
            continue
        opener = _RE_FENCE.match(stripped)
        if opener:
            fence = opener[1]
            continue
        inline = _inline_section(line)
        if inline:
            name, content = inline
            visible.append(name)
            if content:
                visible.append(content)
        else:
            visible.append(line)
    return visible


def _inline_section(line: str) -> Optional[tuple[str, str]]:
    """A labeled value has the same scope as a heading and its first item."""
    label, body = _labeled_value(line)
    if body is None:
        return None
    name = _section_name("## " + label)
    if name is None:
        return None
    if _RE_BLOCKING_CATEGORY_TAG.match(body):
        body = "- " + body
    return name, body


def _section_name(line: str) -> Optional[str]:
    # A decorative colon may sit inside or outside the emphasis markers.
    label = re.sub(r"[：:]$", "", _heading_label(line)).rstrip()
    if not _RE_HEADING.match(line) and not _RE_NUMBER.match(label) and label == _unemphasize(label):
        return None
    label = _RE_NUMBER.sub("", _unemphasize(label))
    label = _unemphasize(re.sub(r"\s+\([^()]*\)$", "", label))
    label = re.sub(r"[：:]$", "", label)
    name = "## " + " ".join(label.split()).casefold()
    if name in {"## blocking", "## blocking issues", "## blocking findings", "## blocker"}:
        return "## blockers"
    if name == "## non-blocking issues":
        return "## non-blocking"
    # A local subheading cannot silently end the Blockers section.
    return name if name in _SECTION_NAMES else None


def _markdown_report(text: str) -> tuple[Optional[str], list[str]]:
    if not text:
        return None, ["empty file"]
    lines = _report_lines(text, include_code=True)
    if lines and _RE_HEADING.match(lines[0]) and not _section_name(lines[0]):
        if not _RE_VERDICT_LABEL.match(_verdict_line(lines[0])):
            lines = lines[1:]  # A report title may precede the first declaration.
    declarations = [label for label in map(_verdict_line, lines) if _RE_VERDICT_LABEL.match(label)]
    match = _RE_VERDICT_LINE.fullmatch(declarations[0]) if len(declarations) == 1 else None
    verdict = "VERDICT: " + match[1].upper() if match else None
    errs = []
    if not verdict:
        errs.append("multiple verdict declarations" if len(declarations) > 1 else "missing or invalid verdict")
    if lines and not _section_name(lines[0]) and not _RE_VERDICT_LABEL.match(_verdict_line(lines[0])):
        errs.append("unattributed text before review")

    sections: dict[str, list[str]] = {}
    current = None
    for line in lines:
        if _RE_VERDICT_LABEL.match(_verdict_line(line)):
            continue
        name = _section_name(line)
        if name:
            current = name
            if name in sections and name in _REQUIRED_SECTION_NAMES:
                errs.append(f"duplicate header: {name}")
            sections.setdefault(name, [])
        elif current and line.strip():
            sections[current].append(line.strip())
    for header in REQUIRED_HEADERS:
        if header.casefold() not in sections:
            errs.append(f"missing header: {header}")
        elif not sections[header.casefold()]:
            errs.append(f"empty section: {header}")
    if verdict == "VERDICT: READY":
        for line in sections.get("## blockers", []):
            bullet = _RE_MD_TOP_BULLET.match(line)
            body = bullet["body"] if bullet else line
            if not _is_placeholder_blocker_text(body):
                parts = re.split(r"\s+[—–-]\s+|[：:]\s+", body, maxsplit=1)
                if len(parts) == 2 and _is_placeholder_blocker_text(parts[0]):
                    errs.append(_BLOCKER_CONTEXT)
                    continue
                errs.append(_BLOCKER_CONFLICT)
                break
    return verdict, errs


def parse_review_report(text: str) -> tuple[Optional[str], list[str]]:
    normalized = strip_markdown_fences(text)
    if normalized.lstrip().startswith("{"):
        return _json_report(normalized)
    return _markdown_report(normalized)


def review_approval_state(text: str) -> tuple[str, str]:
    """Classify explicit reviewer approval only. Scientific acceptance is separate."""
    verdict, errors = parse_review_report(text)
    if errors:
        if errors == [_BLOCKER_CONTEXT]:
            return "needs_context", _BLOCKER_CONTEXT
        if len(errors) == 1 and errors[0] in (_BLOCKER_CONFLICT, _JSON_BLOCKER_CONFLICT):
            return "not_approved", errors[0]
        return "unrecognized", "; ".join(errors)
    if verdict == "VERDICT: READY":
        return "approved", ""
    return "not_approved", verdict or "no verdict"


def check_review_contract_text(text: str) -> list[str]:
    return parse_review_report(text)[1]


def check_review_contract_file(path: Path) -> list[str]:
    if not path.exists() or not path.is_file():
        return [f"missing file: {path}"]
    try:
        return check_review_contract_text(path.read_text(encoding="utf-8"))
    except UnicodeDecodeError:
        return ["review is not valid UTF-8"]


def review_contract_ok(path: Path) -> tuple[bool, list[str]]:
    errs = check_review_contract_file(path)
    return (len(errs) == 0), errs


def first_verdict(path: Path) -> Optional[str]:
    if not path.exists() or not path.is_file():
        return None
    try:
        text = path.read_text(encoding="utf-8")
    except Exception:
        return None

    return first_verdict_text(text)


def first_verdict_text(text: str) -> Optional[str]:
    """Only a unique explicit verdict can be displayed, even on an incomplete delivery."""
    return parse_review_report(text)[0]


# --- Two-phase review protocol: declared-review-criteria contract ---
#
# Phase 1 of the opt-in two-phase protocol asks each reviewer (given the change
# scope only, no diff) to commit to declared review criteria: a single block of
# JSON wrapped in fixed sentinel lines. Phase 2 findings are then machine-checked
# against that commitment: every BLOCKING finding must carry a declared category,
# and any category added after seeing the diff must ship an explicit criteria
# revision declaration (fixed tag + one-line reason). The checker validates
# presence and format only; judging revision quality is the synthesis agent's job.

CRITERIA_BLOCK_OPEN = "<review_criteria>"
CRITERIA_BLOCK_CLOSE = "</review_criteria>"
CRITERIA_REVISION_PREFIX = "CRITERIA_REVISION:"
JSON_CRITERIA_REVISIONS_FIELD = "criteria_revisions"

_RE_CRITERIA_REVISION_PREFIX = re.compile(r"^\s*(?:[-*+]\s+)?CRITERIA_REVISION:")
_RE_CRITERIA_REVISION_LINE = re.compile(
    r"^\s*(?:[-*+]\s+)?CRITERIA_REVISION:\s*(?P<category>[^:]+?)\s*:\s*(?P<reason>\S.*)$"
)
_RE_BLOCKING_CATEGORY_TAG = re.compile(r"^\s*\[(?P<category>[^\[\]]+)\]")
# Top-level Markdown list bullets (column 0) are findings; indented bullets are
# continuation detail UNLESS they carry a category tag themselves (a tagged
# bullet at any indent is a finding — otherwise nesting would be an evasion
# channel for out-of-scope BLOCKING findings).
_RE_MD_TOP_BULLET = re.compile(r"^(?:[-*+]|\d+[.)])\s+(?P<body>.*\S)\s*$")
_RE_MD_INDENTED_BULLET = re.compile(r"^\s+(?:[-*+]|\d+[.)])\s+(?P<body>.*\S)\s*$")
_MD_BLOCKERS_HEADER = "## Blockers"
# Placeholder text that states the absence of blockers, not a finding.
# Exact-match set (case-insensitive, trailing period stripped): a real finding
# can never collide with these, so they are not an evasion channel.
_MD_PLACEHOLDER_BLOCKERS = {
    "none",
    "n/a",
    "na",
    "no blockers",
    "no blockers found",
    "no blockers were found",
    "no blocking issues were found",
    "no blocking issues",
    "no blocking issues found",
    "no blockers identified",
    "no blocking findings",
    "none found",
    "none identified",
}


def _is_placeholder_blocker_text(body: str) -> bool:
    body = body.strip().removesuffix(".").strip()
    body = _unemphasize(body)
    if body.startswith("(") and body.endswith(")"):
        body = body[1:-1].strip()
    return " ".join(body.removesuffix(".").split()).casefold() in _MD_PLACEHOLDER_BLOCKERS


def normalize_criteria_category(raw: str) -> str:
    """Normalize a category name for comparison: casefold, unify -/_ to spaces,
    collapse whitespace."""
    s = str(raw).strip().casefold().replace("_", " ").replace("-", " ")
    return re.sub(r"\s+", " ", s)


def _validate_criteria_schema(obj: Any) -> list[str]:
    errs: list[str] = []
    if not isinstance(obj, dict):
        return [f"{CRITERIA_BLOCK_OPEN} JSON root must be an object"]
    categories = obj.get("categories")
    if not isinstance(categories, list) or not categories:
        errs.append("'categories' must be a non-empty array")
    else:
        for i, entry in enumerate(categories):
            if not isinstance(entry, dict):
                errs.append(f"categories[{i}] must be an object")
                continue
            name = entry.get("name")
            blocking = entry.get("blocking_criteria")
            if not isinstance(name, str) or not name.strip():
                errs.append(f"categories[{i}].name must be a non-empty string")
            if not isinstance(blocking, str) or not blocking.strip():
                errs.append(f"categories[{i}].blocking_criteria must be a non-empty string")
    scale = obj.get("severity_scale")
    if not isinstance(scale, str) or not scale.strip():
        errs.append("'severity_scale' must be a non-empty string")
    elif not {"blocking", "high", "low"}.issubset(re.findall(r"\b[a-z]+\b", scale.lower())):
        errs.append(
            "'severity_scale' must bind to the canonical BLOCKING/HIGH/LOW ladder "
            "(name all three levels), not declare a private scale"
        )
    return errs


def extract_review_criteria_block(text: str) -> tuple[Optional[str], Optional[dict[str, Any]], list[str]]:
    """Extract and validate the phase-1 declared-review-criteria block.

    Returns (verbatim block including sentinel lines, parsed criteria object,
    errors). The parsed object is None whenever errors are non-empty. The block
    text (when the sentinels were found) is still returned for malformed content
    so callers can quote it.
    """
    lines = normalize_newlines(text).removeprefix("\ufeff").split("\n")
    open_indexes = [i for i, ln in enumerate(lines) if ln.strip() == CRITERIA_BLOCK_OPEN]
    if not open_indexes:
        return None, None, [f"missing {CRITERIA_BLOCK_OPEN} sentinel line"]
    if len(open_indexes) > 1:
        return None, None, [f"multiple {CRITERIA_BLOCK_OPEN} blocks (exactly one required)"]
    open_i = open_indexes[0]
    close_i = next(
        (i for i, ln in enumerate(lines) if i > open_i and ln.strip() == CRITERIA_BLOCK_CLOSE),
        None,
    )
    if close_i is None:
        return None, None, [f"missing {CRITERIA_BLOCK_CLOSE} sentinel line after {CRITERIA_BLOCK_OPEN}"]

    block = "\n".join(lines[open_i : close_i + 1])
    inner = "\n".join(lines[open_i + 1 : close_i]).strip()
    if not inner:
        return block, None, [f"empty {CRITERIA_BLOCK_OPEN} block"]
    try:
        obj = _load_json(strip_markdown_fences(inner))
    except (ValueError, RecursionError) as exc:
        return block, None, [f"{CRITERIA_BLOCK_OPEN} block is not valid JSON: {exc}"]
    errs = _validate_criteria_schema(obj)
    if errs:
        return block, None, errs
    return block, obj, []


def declared_criteria_categories(criteria: dict[str, Any]) -> list[str]:
    """Category names (raw, stripped) declared by a validated criteria object."""
    categories = criteria.get("categories")
    if not isinstance(categories, list):
        return []
    names: list[str] = []
    for entry in categories:
        if isinstance(entry, dict) and isinstance(entry.get("name"), str) and entry["name"].strip():
            names.append(entry["name"].strip())
    return names


def _blocking_findings_markdown(text: str) -> tuple[list[dict[str, Optional[str]]], list[str]]:
    lines = text.split("\n")
    indexes = [i for i, line in enumerate(lines) if _section_name(line) == _MD_BLOCKERS_HEADER.casefold()]
    if len(indexes) > 1:
        return [], [f"duplicate '{_MD_BLOCKERS_HEADER}' section"]
    if not indexes:
        return [], [f"missing '{_MD_BLOCKERS_HEADER}' section; cannot verify BLOCKING conformance"]
    findings: list[dict[str, Optional[str]]] = []
    errs: list[str] = []
    for ln in lines[indexes[0] + 1 :]:
        if _section_name(ln):
            break
        stripped = ln.strip()
        if not stripped or _RE_CRITERIA_REVISION_PREFIX.match(ln) or _RE_VERDICT_LINE.fullmatch(_verdict_line(ln)):
            continue
        m = _RE_MD_TOP_BULLET.match(ln)
        if not m and ln[:1].isspace():
            m = _RE_MD_INDENTED_BULLET.match(ln)
            # Only a preceding finding can own continuation lines. Tagged
            # bullets at any depth always need their own category check.
            if findings and (not m or not _RE_BLOCKING_CATEGORY_TAG.match(m["body"])):
                continue
        if not m:
            if not _is_placeholder_blocker_text(stripped):
                errs.append(f"unstructured content under '{_MD_BLOCKERS_HEADER}': {stripped[:80]!r}")
            continue
        body = m.group("body").strip()
        if _is_placeholder_blocker_text(body):
            continue
        if body.startswith(CRITERIA_REVISION_PREFIX):
            # A bulleted revision declaration is not a finding; it is parsed by
            # _criteria_revisions_markdown.
            continue
        tag = _RE_BLOCKING_CATEGORY_TAG.match(body)
        findings.append(
            {
                "category": tag.group("category").strip() if tag else None,
                "text": body,
            }
        )
    return findings, errs


def _blocking_findings_json(obj: dict[str, Any]) -> tuple[list[dict[str, Optional[str]]], list[str]]:
    entries = obj.get("blocking_issues")
    if not isinstance(entries, list):
        return [], ["missing 'blocking_issues' array; cannot verify BLOCKING conformance"]
    findings: list[dict[str, Optional[str]]] = []
    errs: list[str] = []
    for i, entry in enumerate(entries):
        if isinstance(entry, str):
            tag = _RE_BLOCKING_CATEGORY_TAG.match(entry)
            findings.append(
                {
                    "category": tag.group("category").strip() if tag else None,
                    "text": entry.strip(),
                }
            )
        elif isinstance(entry, dict):
            category = entry.get("category")
            if isinstance(category, str) and category.strip():
                findings.append({"category": category.strip(), "text": json.dumps(entry, sort_keys=True)})
            else:
                findings.append({"category": None, "text": json.dumps(entry, sort_keys=True)})
        else:
            errs.append(f"blocking_issues[{i}] must be a string or object")
    return findings, errs


def _criteria_revisions_markdown(text: str) -> tuple[dict[str, str], list[str]]:
    revisions: dict[str, str] = {}
    errs: list[str] = []
    for ln in text.split("\n"):
        if not _RE_CRITERIA_REVISION_PREFIX.match(ln):
            continue
        m = _RE_CRITERIA_REVISION_LINE.match(ln)
        if not m:
            errs.append(
                f"malformed criteria revision line (expected 'CRITERIA_REVISION: <category>: <reason>'): {ln.strip()!r}"
            )
            continue
        revisions[normalize_criteria_category(m.group("category"))] = m.group("reason").strip()
    return revisions, errs


def _criteria_revisions_json(obj: dict[str, Any]) -> tuple[dict[str, str], list[str]]:
    raw = obj.get(JSON_CRITERIA_REVISIONS_FIELD)
    if raw is None:
        return {}, []
    if not isinstance(raw, list):
        return {}, [f"'{JSON_CRITERIA_REVISIONS_FIELD}' must be an array"]
    revisions: dict[str, str] = {}
    errs: list[str] = []
    for i, entry in enumerate(raw):
        if not isinstance(entry, dict):
            errs.append(f"{JSON_CRITERIA_REVISIONS_FIELD}[{i}] must be an object")
            continue
        category = entry.get("category")
        reason = entry.get("reason")
        if not isinstance(category, str) or not category.strip():
            errs.append(f"{JSON_CRITERIA_REVISIONS_FIELD}[{i}].category must be a non-empty string")
            continue
        if not isinstance(reason, str) or not reason.strip():
            errs.append(f"{JSON_CRITERIA_REVISIONS_FIELD}[{i}].reason must be a non-empty string")
            continue
        revisions[normalize_criteria_category(category)] = reason.strip()
    return revisions, errs


def check_two_phase_conformance(phase1_text: str, phase2_text: str) -> list[str]:
    """Machine-check that a phase-2 review honors its phase-1 criteria commitment.

    Every BLOCKING finding in the phase-2 output must carry a category that is
    either declared in the phase-1 criteria block or covered by an explicit
    criteria revision declaration in the phase-2 output. Only presence and
    format are checked; revision-reason quality is out of scope here.
    """
    _, criteria, criteria_errors = extract_review_criteria_block(phase1_text)
    if criteria_errors:
        return [f"phase1: {e}" for e in criteria_errors]
    assert criteria is not None  # validated above
    declared = {normalize_criteria_category(name) for name in declared_criteria_categories(criteria)}

    errs: list[str] = []
    normalized = strip_markdown_fences(phase2_text)
    if normalized.lstrip().startswith("{"):
        try:
            obj = _load_json(normalized)
        except (ValueError, RecursionError) as exc:
            return [f"phase2: output is not valid JSON, cannot verify conformance: {exc}"]
        if not isinstance(obj, dict):
            return ["phase2: JSON root must be an object, cannot verify conformance"]
        findings, finding_errors = _blocking_findings_json(obj)
        revisions, revision_errors = _criteria_revisions_json(obj)
    else:
        normalized = "\n".join(_report_lines(normalized))
        findings, finding_errors = _blocking_findings_markdown(normalized)
        revisions, revision_errors = _criteria_revisions_markdown(normalized)

    errs.extend(f"phase2: {e}" for e in finding_errors)
    errs.extend(f"phase2: {e}" for e in revision_errors)

    for finding in findings:
        category = finding.get("category")
        preview = str(finding.get("text") or "")[:80]
        if not category:
            errs.append(f"phase2: BLOCKING finding has no [<category>] tag: {preview!r}")
            continue
        key = normalize_criteria_category(category)
        if key in declared or key in revisions:
            continue
        errs.append(
            f"phase2: BLOCKING category {category!r} is outside the phase-1 declared review "
            f"criteria and has no criteria revision declaration"
        )
    return errs
