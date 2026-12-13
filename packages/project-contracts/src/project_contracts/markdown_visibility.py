from __future__ import annotations

import re
from collections.abc import Collection


def without_inline_code(text: str, *, mask: str = " ") -> str:
    """Hide matched backtick spans, preserving literal unmatched delimiters."""
    runs = list(re.finditer(r"(\\*)(`+)", text))
    output: list[str] = []
    cursor = index = 0
    while index < len(runs):
        opening = runs[index]
        # An escape consumes just the first backtick of a possible opener.
        # Inside code, backslashes do not shorten the closing delimiter.
        start = opening.start(2) + len(opening[1]) % 2
        width = opening.end() - start
        if not width:
            index += 1
            continue
        closing = next((j for j in range(index + 1, len(runs))
                        if len(runs[j][2]) == width), None)
        if closing is None:
            index += 1
            continue
        output.append(text[cursor:start])
        output.append(mask * (runs[closing].end() - start))
        cursor = runs[closing].end()
        index = closing + 1
    return "".join(output) + text[cursor:]


# Block tags start raw HTML even when the opening line also has content.
# For other tags require the whole line, preserving e.g. <relative/path>
# destinations and ordinary inequalities in a field.
_BLOCK_TAG = re.compile(
    r"^ {0,3}</?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|"
    r"details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|"
    r"header|hr|html|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|"
    r"section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t]|/?>|$)", re.IGNORECASE,
)


def visible_markdown(text: str, *, preserved_markers: Collection[str] = ()) -> str:
    """Return visible Markdown while retaining exact standalone contract markers."""
    markers = set(preserved_markers)
    output: list[str] = []
    in_comment = False
    fence_char = ""
    fence_length = 0
    raw_tag = ""
    html_block = False
    for raw_line in text.splitlines(keepends=True):
        content = raw_line.rstrip("\r\n")
        ending = raw_line[len(content):]
        if html_block:
            html_block = bool(content.strip())
            output.append(ending)
            continue
        if raw_tag:
            if f"</{raw_tag}>" in content.lower():
                raw_tag = ""
            output.append(ending)
            continue
        if fence_char:
            if re.fullmatch(rf" {{0,3}}{re.escape(fence_char)}{{{fence_length},}}[ \t]*", content):
                fence_char = ""
                fence_length = 0
            output.append(ending)
            continue
        if not in_comment:
            raw = re.match(r"^ {0,3}<(pre|script|style|textarea|template|noscript|iframe|title)(?:[ \t>]|$)", content, re.IGNORECASE)
            hidden = re.match(r"^ {0,3}<([a-zA-Z][\w-]*)\b[^>]*\shidden(?:\s|=|/?>)", content, re.IGNORECASE)
            style = re.match(
                r"""^ {0,3}<([a-zA-Z][\w-]*)\b[^>]*\sstyle\s*=\s*["']?[^"'<>]*\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b""",
                content, re.IGNORECASE,
            )
            raw = hidden or style or raw
            if raw:
                tag = raw[1].lower()
                raw_tag = "" if f"</{tag}>" in content.lower() else tag
                output.append(ending)
                continue
            # In a raw HTML block Markdown syntax is literal until a
            # blank line. Hidden containers above also suppress blank lines.
            if _BLOCK_TAG.match(content) or re.match(r"^ {0,3}</?[a-zA-Z][\w-]*(?:\s[^<>]*)?/?>[ \t]*$", content):
                html_block = True
                output.append(ending)
                continue
            opening = re.match(r"^ {0,3}(`{3,}|~{3,})", content)
            if opening:
                token = opening.group(1)
                fence_char = token[0]
                fence_length = len(token)
                output.append(ending)
                continue
            if content in markers:
                output.append(content + ending)
                continue

        visible_parts: list[str] = []
        # A literal comment opener in an inline code sample is just text.
        comment_mask = re.sub(r"\\[\\<]", "  ", without_inline_code(content)) if "<!--" in content else content
        cursor = 0
        while cursor < len(content):
            if in_comment:
                end = content.find("-->", cursor)
                if end < 0:
                    cursor = len(content)
                else:
                    in_comment = False
                    cursor = end + 3
                continue
            start = comment_mask.find("<!--", cursor)
            if start < 0:
                visible_parts.append(content[cursor:])
                cursor = len(content)
            else:
                visible_parts.append(content[cursor:start])
                # A separator trims like whitespace in fields and cells, but
                # cannot serve as Markdown's optional space inside a URL.
                visible_parts.append("\u00a0")
                in_comment = True
                cursor = start + 4
        visible = "".join(visible_parts)
        # Literal marker examples in code or escaped prose are not the
        # standalone markers already preserved above.
        if "<!--" in visible:
            for marker in markers:
                visible = visible.replace(marker, " ")
        output.append(visible + ending)
    return "".join(output)
