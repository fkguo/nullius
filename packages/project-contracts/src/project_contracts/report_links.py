"""Single-line inline links used by the report and its registry."""
from __future__ import annotations

import html
import re
import string
import unicodedata
from pathlib import Path
from urllib.parse import unquote, urlsplit

from .markdown_visibility import without_inline_code


_ESCAPE = re.compile(r"\\([" + re.escape(string.punctuation) + r"])")
_ENTITY_OR_ESCAPE = re.compile(_ESCAPE.pattern + r"|&(?:#[0-9]+|#[xX][a-fA-F0-9]+|[A-Za-z0-9]+);")
_TITLE = re.compile(r"""(?:'[^'\n]*'|"[^"\n]*"|\([^()\n]*\))[ \t]*\)""")


def _destination(mask: str, start: int) -> tuple[int, int, int] | None:
    """Return offsets for the destination and the end of the entire link."""
    while start < len(mask) and mask[start] in " \t":
        start += 1
    if mask.startswith("<", start):
        start += 1
        end = mask.find(">", start)
        if end < 0 or "<" in mask[start:end]:
            return None
        cursor = end + 1
    else:
        depth = 0
        end = start
        while end < len(mask) and not mask[end].isspace():
            if mask[end] == "(":
                depth += 1
            elif mask[end] == ")":
                if not depth:
                    break
                depth -= 1
            end += 1
        if depth:
            return None
        cursor = end
    if mask.startswith(")", cursor):
        return start, end, cursor + 1
    if cursor >= len(mask) or mask[cursor] not in " \t":
        return None
    while cursor < len(mask) and mask[cursor] in " \t":
        cursor += 1
    if mask.startswith(")", cursor):
        return start, end, cursor + 1
    title = _TITLE.match(mask, cursor)
    return (start, end, title.end()) if title else None


def inline_links(text: str) -> list[tuple[int, int, str]]:
    """Find visible link spans without treating image descriptions as links."""
    # Mask rather than delete so an escape or code example never joins tokens.
    mask = _ESCAPE.sub("xx", without_inline_code(text, mask="x"))
    links: list[tuple[int, int, str]] = []
    openings: list[tuple[int, int]] = []
    cursor = 0
    while cursor < len(mask):
        if mask[cursor] == "`":
            # A code span might continue on the next line. Do not guess.
            return []
        if mask[cursor] == "<" and re.match(r"</?[a-zA-Z][^<>]*>", mask[cursor:]):
            # Do not accept markup attributes or silently overlook another
            # target in a field mixing HTML/autolinks with inline links.
            return []
        if mask[cursor] == "[":
            openings.append((cursor, len(links)))
        elif openings and mask[cursor] == "]":
            opening, previous = openings.pop()
            if mask.startswith("(", cursor + 1):
                span = _destination(mask, cursor + 2)
                if span:
                    start, end, after = span
                    label = html.unescape(text[opening + 1:cursor]).strip("`").strip()
                    if "![" in label or not any(not c.isspace() and c not in "*_~`"
                                                and unicodedata.category(c) != "Cf" for c in label):
                        label = ""
                    if opening and mask[opening - 1] == "!":
                        del links[previous:]
                    elif label and len(links) == previous:
                        target = _ENTITY_OR_ESCAPE.sub(
                            lambda item: item[1] or html.unescape(item[0]), text[start:end])
                        links.append((opening, after, target))
                    cursor = after
                    continue
        cursor += 1
    return links


def markdown_link_targets(text: str, *, require_unique: bool = False) -> list[str]:
    links = inline_links(text)
    if require_unique:
        if len(links) != 1:
            return []
        start, end, _ = links[0]
        remaining = without_inline_code(text)
        rest = _ESCAPE.sub("xx", remaining[:start] + " " + remaining[end:])
        # A second reference-style link may resolve elsewhere in the document.
        # Do not claim uniqueness from a single-line field in that case.
        if re.search(r"\[[^\]]*\]", rest):
            return []
    return [target for _, _, target in links]


def local_link_path(target: str) -> Path | None:
    """Decode the relative URL path once. Octets cannot introduce separators."""
    if not target or target != target.strip() or any(ord(c) < 32 for c in target):
        return None
    try:
        parsed = urlsplit(target)
        if parsed.scheme or parsed.netloc or not parsed.path or parsed.path.startswith("/"):
            return None
        if re.search(r"%2f", parsed.path, re.IGNORECASE):
            return None
        path = unquote(parsed.path, errors="strict")
    except ValueError:
        return None
    if "\\" in path or any(ord(c) < 32 for c in path) or Path(path).is_absolute():
        return None
    return Path(path)
