#!/usr/bin/env python3
"""
Shared Markdown utilities for deterministic gates and autofix helpers.

Intentionally small and boring:
- File iteration for Markdown targets
- Inline code span parsing (variable-length backticks)

Field and section readers normalize presentation and retain original values.
"""

from __future__ import annotations

import fnmatch
import re
from pathlib import Path


def iter_md_files_under(root: Path) -> list[Path]:
    """
    Return Markdown files under `root`.

    Behavior matches the previous duplicated `_iter_md_files()` helpers:
    - If `root` is a file: return `[root]` (caller decides whether to skip non-md).
    - If `root` is a directory: recursive scan for *.md and *.markdown
    - Skip any paths under a `.git/` directory
    - Sorted deterministically
    """
    if root.is_file():
        return [root]
    if not root.is_dir():
        return []

    out: list[Path] = []
    for p in root.rglob("*"):
        if not p.is_file():
            continue
        if ".git" in p.parts:
            continue
        if p.suffix.lower() not in (".md", ".markdown"):
            continue
        out.append(p)
    return sorted(out)


def iter_md_files_by_targets(root: Path, targets: list[str], exclude_globs: list[str]) -> tuple[list[Path], list[str]]:
    """
    Resolve a deterministic list of Markdown files from `targets` (paths/globs relative to `root`).

    Returns:
      (files, missing_targets)

    Matching semantics:
    - For exclusion, we `fnmatch` against repo-relative POSIX paths.
    - Targets may be concrete paths or globs.
    """
    missing: list[str] = []
    found: set[Path] = set()

    def _add_path(p: Path) -> None:
        if p.is_dir():
            for q in p.rglob("*.md"):
                if ".git" in q.parts:
                    continue
                found.add(q)
            for q in p.rglob("*.markdown"):
                if ".git" in q.parts:
                    continue
                found.add(q)
            return
        if p.is_file() and p.suffix.lower() in (".md", ".markdown"):
            found.add(p)

    for t in targets:
        t = str(t).strip()
        if not t:
            continue

        is_glob = any(ch in t for ch in "*?[]")
        if is_glob:
            for p in root.glob(t):
                _add_path(p)
            continue

        p = root / t
        if not p.exists():
            missing.append(t)
            continue
        _add_path(p)

    # Apply excludes (match against repo-relative POSIX paths).
    out: list[Path] = []
    for p in found:
        try:
            rel = p.resolve().relative_to(root.resolve()).as_posix()
        except Exception:
            rel = p.as_posix()
        if any(fnmatch.fnmatch(rel, pat) for pat in exclude_globs):
            continue
        out.append(p)

    return sorted(out, key=lambda x: x.as_posix()), missing


def iter_inline_code_spans(line: str) -> list[tuple[int, int, str, str]]:
    """
    Return (start, end, content, delim) for inline code spans, supporting variable-length backtick delimiters.

    Notes / limitations (preserved from the prior duplicated implementations):
    - Does not attempt to interpret escaped backticks (\\`) or HTML entities.
    - Unclosed spans are ignored (treated as normal text).
    """
    spans: list[tuple[int, int, str, str]] = []
    i = 0
    n = len(line)
    while i < n:
        if line[i] != "`":
            i += 1
            continue
        j = i
        while j < n and line[j] == "`":
            j += 1
        delim = line[i:j]
        k = j
        while k < n:
            if line[k] != "`":
                k += 1
                continue
            r = k
            while r < n and line[r] == "`":
                r += 1
            if line[k:r] == delim:
                spans.append((i, r, line[j:k], delim))
                i = r
                break
            k = r
        else:
            i = j
    return spans


def strip_inline_code_spans(line: str) -> str:
    spans = iter_inline_code_spans(line)
    if not spans:
        return line
    out: list[str] = []
    last = 0
    for a, b, _, __ in spans:
        out.append(line[last:a])
        last = b
    out.append(line[last:])
    return "".join(out)



def without_examples(text: str, *, markers: tuple[str, ...] = (), keep_fences: bool = False) -> str:
    """Omit HTML comments. Keep fenced text verbatim only for code readers."""
    visible = []
    fence = ""
    comment = False
    for line in text.splitlines():
        if fence:
            if line.strip().startswith(fence) and not line.strip().strip(fence[0]):
                fence = ""
            visible.append(line if keep_fences else "")
            continue
        start = re.match(r"^\s*(`{3,}|~{3,})", line)
        if start and not comment:
            fence = start[1]
            visible.append(line if keep_fences else "")
            continue
        if not comment and line.strip() in markers:
            visible.append(line)
            continue
        parts = []
        while line:
            if comment:
                _, close, line = line.partition("-->")
                comment = not close
                continue
            marker = line.find("<!--")
            if marker >= 0 and "`" in line:
                for start, end, _, _ in iter_inline_code_spans(line):
                    if marker < start:
                        break
                    if marker < end:
                        marker = line.find("<!--", end)
            if marker < 0:
                parts.append(line)
                break
            parts.append(line[:marker])
            line = line[marker + 4:]
            comment = True
        visible.append(" ".join(parts))
    return "\n".join(visible)


def step_spans(text: str):
    """Line ranges shared by blind packet preparation and step review."""
    headings = []
    for i, line in enumerate(without_examples(text).splitlines()):
        heading = re.match(r"^ {0,3}(#{1,6})[ \t]+(.+)", line)
        if heading:
            step = re.fullmatch(r"(?:\d+[.)]\s+)?Step\s+(\d+)\s*[:：]\s*(.+)",
                                heading[2].strip(" *_`"), re.I)
            headings.append((i, len(heading[1]), step))
    for pos, (index, level, step) in enumerate(headings):
        if step:
            end = next((i for i, depth, other in headings[pos+1:] if depth <= level or other), None)
            yield step[1], step[2], index + 1, end


def plain_label(label: str) -> str:
    """Fold presentation only for field names, never for scientific values."""
    return " ".join(label.strip(" \t*_\x60:：").casefold().split())


def field_parts(line: str) -> tuple[str, str]:
    """A list marker and emphasis around a field label are optional."""
    body = re.sub(r"^(?:[-+*]|\d+[.)])\s+", "", line.strip())
    match = re.fullmatch(r"(.+?)[:：](.*)", body)
    if not match:
        return "", ""
    label, value = match.groups()
    for mark in ("**", "__", "`", "*", "_"):
        if label.startswith(mark) and not label.endswith(mark) and value.startswith(mark):
            value = value[len(mark):]
            break
    return plain_label(label), value.strip()


BLOCKING_HEADINGS = ("blocking", "blockers", "blocking issues", "blocking evidence gaps")


def _report_label(label: str) -> str:
    # An explanatory qualifier on a blocker heading cannot hide the list below it.
    base = re.sub(r"\s*[(（][^()（）]+[)）]$", "", label)
    return base if base in BLOCKING_HEADINGS else label


def report_field_values(text: str, *labels: str, paragraph: bool = False) -> list[str]:
    """Keep continuation text within the field, stopping at a peer or a heading."""
    lines = text.expandtabs(4).splitlines()
    values = []
    for index, line in enumerate(lines):
        label, value = field_parts(line)
        if _report_label(label) not in labels:
            continue
        indent = len(line) - len(line.lstrip())
        parts = [value]
        for position in range(index + 1, len(lines)):
            child = lines[position]
            if not child.strip():
                continue
            if re.match(r"^ {0,3}#{1,6}\s", child):
                break
            depth = len(child) - len(child.lstrip())
            if depth < indent or (depth == indent and (not paragraph or field_parts(child)[0] or child.lstrip().startswith("|"))):
                break
            parts.append(child[indent:])
        values.append("\n".join(parts).strip())
    return values


def report_sections(text: str, *headings: str) -> list[str]:
    """Return every matching section, so conflicting answers stay visible."""
    names = {plain_label(name) for name in headings}
    matches = list(re.finditer(r"^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$", text, re.M))
    labels = [_report_label(re.sub(r"^\d+[.)]\s+", "", plain_label(m[2]))) for m in matches]
    peers = {name.casefold() for name in (*VERDICT_HEADINGS, "Major Gaps", "Minor Issues",
             "Minimal Fix List", "Reproduction Summary", "Novelty & Breakthrough Leads", *BLOCKING_HEADINGS,
             "Derivation Replication", "Computation Replication", "Sweep Semantics / Parameter Dependence")}
    sections = []
    for i, m in enumerate(matches):
        label = labels[i]
        if plain_label(label) in names:
            end = next((h.start() for j, h in enumerate(matches[i+1:], i+1)
                        if len(h[1]) <= len(m[1]) or (label in peers and labels[j] in peers)), len(text))
            sections.append(text[m.end():end])
    return sections


VERDICT_HEADINGS = ("Verdict", "Final Verdict", "Decision", "Final Decision", "结论", "总结")
VERDICT_LABELS = {label.casefold() for label in VERDICT_HEADINGS}


def report_verdict(section: str, ready_tokens: tuple[str, ...], needs_tokens: tuple[str, ...]) -> str:
    """Read one decision. A mention in the rationale is not another vote."""
    votes = []
    for line in section.splitlines():
        label, answer = field_parts(line)
        explicit = label in VERDICT_LABELS
        if not explicit:
            answer = re.sub(r"^(?:[-+*]|\d+[.)])\s+", "", line.strip())
        value = " ".join(answer.strip(" \t*_\x60✓✔✅.。").casefold().split())
        if any(token and re.match(re.escape(token) + r"[*_\x60]*(?:$|[\s,.:;，。；：—])", value)
               for token in (*needs_tokens, "needs revision", "not ready")):
            votes.append("needs_revision")
        elif value in ready_tokens:
            votes.append("ready")
        elif explicit:
            votes.append("unknown")
    return votes[0] if len(votes) == 1 else "unknown"


def no_blockers(text: str) -> bool:
    value = plain_label(text).strip(" .。*_`")
    if value in {
        "(none)", "none", "无", "0", "no blockers", "no blocking issues",
        "no blockers found", "no blockers identified", "no blocking issues found",
    }:
        return True
    # Only a separate non-blocking annotation can follow "none". Never
    # flatten a nested finding into that annotation.
    note = re.fullmatch(r"none\. (?:a |the )?(?:separate )?non[- ]blocking ([^.,;:!?]+)", value)
    return bool(note and "\n" not in text and not re.search(r"\b(?:blockers?|blocking|but|except)\b", note[1]))


def reviewer_text(text: str) -> str:
    """An enclosing Markdown fence is packaging. Embedded examples remain inert."""
    raw = text.removeprefix("\ufeff").strip("\r\n")
    lines = raw.splitlines()
    if len(lines) > 1:
        opening = re.fullmatch(r"(`{3,}|~{3,})[ \t]*(?:md|markdown|text)?", lines[0].strip(), re.I)
        if opening:
            fence = opening[1]
            for i, line in enumerate(lines[1:], 1):
                if line.strip().startswith(fence) and not line.strip().strip(fence[0]):
                    if i == len(lines) - 1:
                        raw = "\n".join(lines[1:i])
                    break
    return without_examples(raw)


def finding_items(text: str, heading: str) -> list[str]:
    """Keep the complete text of each list item or prose paragraph."""
    items = []
    for section in report_sections(reviewer_text(text), heading):
        current = []
        for line in [*section.splitlines(), ""]:
            match = re.match(r"^\s*(?:[-*+]|\d+[.)])\s+(.+)", line)
            if match or not line.strip():
                body = " ".join(current)
                empty = heading.casefold().startswith("block") and no_blockers(body)
                if not empty and plain_label(body).strip(" .。*_`") not in {"", "(none)", "none", "n/a", "无"}:
                    items.append(body)
                current = []
            if line.strip():
                current.append((match[1] if match else line).strip())
    return items
