#!/usr/bin/env python3
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path


def _replace_pointer_lint_section(lines: list[str], replacement: str) -> tuple[list[str], bool]:
    start = None
    for i, ln in enumerate(lines):
        if re.match(r"^##\s+1\.5\)\s+Pointer\s+lint\s+preflight\s*\(auto\)\s*$", ln.strip()):
            start = i
            break
    if start is None:
        return (lines, False)

    end = len(lines)
    for j in range(start + 1, len(lines)):
        if re.match(r"^##\s+", lines[j]):
            end = j
            break

    new_lines = lines[: start + 1]
    new_lines.append("\n")
    if replacement:
        for ln in replacement.splitlines():
            new_lines.append(ln.rstrip() + "\n")
    new_lines.append("\n")
    new_lines.extend(lines[end:])
    return (new_lines, True)


def main() -> int:
    ap = argparse.ArgumentParser(description="Patch a team packet copy for traceability (tag + pointer-lint section).")
    ap.add_argument("--src", type=Path, required=True, help="Source packet file.")
    ap.add_argument("--dst", type=Path, required=True, help="Destination patched packet file.")
    ap.add_argument("--tag", required=True, help="Resolved tag to stamp into the packet.")
    ap.add_argument("--pointer-lint-report", type=Path, required=True, help="Pointer lint report path (may be missing).")
    ap.add_argument("--freeze", action="store_true", help="Preserve an existing candidate and reject any changed content.")
    ap.add_argument("--generated", action="store_true", help="Retain the generation date of an otherwise identical packet.")
    args = ap.parse_args()

    src = args.src
    dst = args.dst
    tag = args.tag
    lint = args.pointer_lint_report

    if not src.is_file():
        print(f"ERROR: packet not found: {src}", file=sys.stderr)
        return 2

    try:
        text = src.read_text(encoding="utf-8").splitlines(True)
        lint_text = lint.read_text(encoding="utf-8").rstrip() if lint.is_file() else ""
    except (UnicodeError, OSError) as exc:
        ap.error(f"cannot read UTF-8 packet inputs: {exc}")
    out: list[str] = []

    text, replaced = _replace_pointer_lint_section(text, lint_text)
    has_appendix_lint = any("Appendix B) Pointer lint preflight (auto)" in ln for ln in text)

    for line in text:
        if re.match(r"^Tag:\s*", line):
            out.append(f"Tag: {tag}\n")
            continue
        if re.match(r"^-\s+Round/tag:\s*", line):
            out.append(f"- Round/tag: {tag}\n")
            continue
        out.append(line)

    if not replaced and not has_appendix_lint and lint_text:
        out.append("\n")
        out.append("## Appendix B) Pointer lint preflight (auto)\n\n")
        out.append(lint_text + "\n")

    data = "".join(out).encode("utf-8")
    if dst.is_symlink() or (dst.exists() and not dst.is_file()):
        ap.error("unsafe packet destination")
    if args.freeze and dst.exists():
        prior = dst.read_bytes()
        if args.generated:
            # Only the header emitted by build_team_packet owns this timestamp.
            # Preserve every other byte, including all dates in the source text.
            header = rb"\AResearch Team Packet\n\nTag: [^\n]+\nDate: (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\n"
            old, current = re.match(header, prior), re.match(header, data)
            if old and current:
                data = data[:current.start(1)] + old[1] + data[current.end(1):]
        if data != prior:
            ap.error("candidate packet history differs. Use a fresh run.")
    else:
        with dst.open("xb" if args.freeze else "wb") as stream:
            stream.write(data)
    print("Wrote patched packet:", dst)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

