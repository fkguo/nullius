"""Read the same declared commands, outputs and results at preflight and packet assembly."""
import math
import re

from md_utils import field_parts, without_examples


def extract_capsule(text: str) -> str | None:
    markers = ("<!-- REPRO_CAPSULE_START -->", "<!-- REPRO_CAPSULE_END -->")
    visible = without_examples(text, markers=markers)
    found = [(i, line.strip()) for i, line in enumerate(visible.splitlines()) if line.strip() in markers]
    if [label for _, label in found] != list(markers):
        return None
    return "\n".join(text.splitlines()[found[0][0] + 1:found[1][0]]).strip()


def milestone_kind(text: str) -> str:
    value = field(without_examples(text), "Milestone kind") or ""
    kind = value.split("#", 1)[0].strip(" *_`.。").casefold()
    # A parenthetical alias must agree. Keep the stricter computational
    # default for missing, ambiguous or unrecognised declarations.
    match = re.fullmatch(r"([^()]+?)(?:\s*\(([^()]+)\))?", kind)
    labels = {s.strip() for s in match.groups() if s} if match else set()
    if labels and labels <= {"theory", "theory-only", "analytic", "derivation"}:
        return "theory"
    if labels and labels <= {"dataset", "data_prep", "data-prep", "dataprep", "data", "generate-data"}:
        return "dataset"
    return "computational"


def section(text: str, name: str, *, original: bool = False, absent: str | None = "") -> str | None:
    headings = []
    for i, line in enumerate(without_examples(text).splitlines()):
        match = re.match(r"^ {0,3}(#{1,6})[ \t]+(.+)", line)
        if match:
            headings.append((i, len(match[1]), match[2].strip(" *_`")))
    indices = [pos for pos, (_, _, label) in enumerate(headings) if re.match(name + r"\b", label, re.I)]
    if not indices:
        return absent
    if len(indices) != 1:
        return ""
    pos = indices[0]
    i, depth, _ = headings[pos]
    end = next((j for j, level, _ in headings[pos+1:] if level <= depth), None)
    body = "\n".join(text.splitlines()[i+1:end])
    return body if original else without_examples(body).strip()


def commands(text: str) -> list[str]:
    """Preserve command text for review. Nothing here executes a command."""
    body = section(text, r"(?:C\)\s+)?One-command reproduction", original=True)
    result = []
    lines = []
    fence = ""
    shell = False
    for line in without_examples(body, keep_fences=True).splitlines():
        if fence:
            if line.strip().startswith(fence) and not line.strip().strip(fence[0]):
                if shell and any(s.strip() and not s.lstrip().startswith("#") for s in lines):
                    result.extend(lines)
                fence = ""
                lines.clear()
            elif shell:
                lines.append(line)
            continue
        start = re.fullmatch(r" *(`{3,}|~{3,})\s*(.*)", line)
        if start:
            fence = start[1]
            language = start[2].casefold().split(maxsplit=1)
            shell = not language or language[0] in {"sh", "bash", "shell", "zsh"}
        else:
            label, value = field_parts(line)
            if label == "command" and value.strip("` ").strip() and not value.strip("` ").startswith("#"):
                result.append(value.strip("` "))
    return result


def outputs(text: str) -> list[str]:
    result = []
    for line in section(text, r"(?:D\)\s+)?Expected outputs").splitlines():
        # Remove paired emphasis outside the path. Keep code spans literal.
        match = re.fullmatch(r"\s*(?:[-+*]|\d+[.)])\s+(\*\*|__|[*_]|)"
                             r"(?:`([^`]+)`|(\S+?))\1(?:\s+.*)?", line)
        if match:
            path = match[2] or match[3]
            if "/" in path or "." in path:
                result.append(path)
    return result


def headline(line: str) -> tuple[str, str] | None:
    label, value = field_parts(line)
    if re.fullmatch(r"h\d+", label):
        return label.upper(), value
    return None


def headlines(text: str) -> list[str]:
    return [line.strip() for line in without_examples(text).splitlines() if headline(line)]


def field(section_text: str, name: str) -> str | None:
    values = [v.strip(" *_`") for k, v in map(field_parts, section_text.splitlines()) if k == name.casefold()]
    return values[0] if len(values) == 1 and values[0] else None


_PRODUCT = r"(?:[×·⋅∗*]|[xX](?=\s*\d)|\\(?:times|cdot))"
_EXPONENT_CHARS = str.maketrans("−⁻⁺⁰¹²³⁴⁵⁶⁷⁸⁹", "--+0123456789")


def reading(value: str) -> tuple[float | None, str | None]:
    """A tolerance or a value in a source selector is not a reported result."""
    # Remove only the metadata. Another result can follow the pointer or tolerance.
    claim = re.sub(r"\(\s*(?:r?tol\s*=[^()=]*|from\s+[^()\s]+)\s*\)", " ", value, flags=re.I)
    # Arguments and tier metadata can contain assignments. Two results
    # cannot both be verified by taking the last one and a single source.
    claim = re.sub(r"\btier\s*=\s*T[123]\b", "", claim, flags=re.I)
    claim = re.sub(r"(?<=\w)\s*\([^()]*\)(?=\s*(?:=|≈|\\simeq))", "", claim)
    parts = re.split(r"=|≈|\\simeq", claim)
    if len(parts) != 2:
        return None, None
    # Parenthesized uncertainty belongs to the mantissa, before any power.
    number = re.match(r"\s*([+−-]?(?:\d+(?:\.\d*)?|\.\d+))(?:\(\d+\))?"
                      r"([eE][+−-]?\d+)?(?:(?![\w.])|(?=[xX]\s*\d))", parts[-1])
    if not number:
        return None, None
    token = (number[1] + (number[2] or "")).replace("−", "-")
    rest = parts[-1][number.end():].strip()
    power = re.match(_PRODUCT + r"\s*10\s*(?:\^\s*(?:\{([+−-]?\d+)\}|([+−-]?\d+))"
                     r"|([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))(?![\w.])", rest)
    if power and not number[2]:
        token += "e" + (power[1] or power[2] or power[3]).translate(_EXPONENT_CHARS)
        rest = rest[power.end():].strip()
    # Never compare a truncated magnitude, including an unresolved decimal
    # or grouping separator. Do not infer the author's numeric locale.
    if (re.match(_PRODUCT + r"|[/÷^]|[^\w±]*\d|[eE]\s*[+−-]?\s*\d", rest)
            or re.search(r"\b10\s*(?:\^|[⁺⁻⁰¹²³⁴⁵⁶⁷⁸⁹])", rest)):
        return None, None
    refs = re.findall(r"\(\s*from\s+([^)]+)\)", value, re.I)
    result = float(token)
    if not math.isfinite(result) or (result == 0 and re.search(r"[1-9]", number[1])):
        return None, None
    return result, refs[0].strip(" `") if len(refs) == 1 else None
