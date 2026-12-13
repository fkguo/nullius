#!/usr/bin/env python3
"""
Deterministic auto-fill helper for research_preflight.md.

Seed the question from the brief. Leave research judgments to the author.

Design goals:
- No external LLM calls (safe to run during preflight).
- Never overwrite non-empty user content.
- Do not infer evidence, checks or derivations from administrative defaults.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))

from team_config import find_config_path  # type: ignore


DEFAULT_INSTRUCTION_PATHS = (
    "project_brief.md",
    "项目开始指令.md",
    "README.md",
)

TEMPLATE_LINE_MARKERS = (
    "paste the user's initial project instruction here.",
    "this file is used for auto-fill.",
    "recommended next step",
    "example:",
)

_INLINE_CODE_RE = re.compile(r"`([^`]+)`")


def _looks_like_md_path(token: str) -> bool:
    s = token.strip()
    if not s:
        return False
    if any(ch.isspace() for ch in s):
        return False
    # Avoid rewriting placeholders/globs/snippets.
    if any(ch in s for ch in ("*", "<", ">", "{", "}", "|")):
        return False
    # Avoid code-pointer conventions like path:Symbol.
    if ":" in s:
        return False

    base = s.split("#", 1)[0]
    if base.lower().endswith((".md", ".markdown")):
        return True
    if base.startswith(("knowledge_base/", "./knowledge_base/")) and base.endswith("/"):
        return True
    return False


def _rewrite_inline_code_md_pointers(line: str) -> str:
    """
    Auto-fill should not introduce link-hygiene gate violations by copying backticked
    Markdown file pointers from the user's initial instruction into research_preflight.md.

    Convert `foo.md` -> [foo.md](foo.md) when the inline code span looks like a Markdown path.
    """

    def repl(m: re.Match[str]) -> str:
        token = m.group(1)
        if _looks_like_md_path(token):
            t = token.strip()
            return f"[{t}]({t})"
        return m.group(0)

    return _INLINE_CODE_RE.sub(repl, line)


def _read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")


def _find_first_nonempty(root: Path, rels: list[str]) -> tuple[Path | None, str]:
    for rel in rels:
        p = root / rel
        if p.is_file():
            txt = _read_text(p).strip()
            if txt:
                return p, txt
    return None, ""


def _extract_goal_line(text: str) -> str:
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        low = line.lower()
        if line.startswith("#"):
            continue
        if any(marker in low for marker in TEMPLATE_LINE_MARKERS):
            continue
        if re.match(r"^[-*]\s*(goal|background|required references \(if any\)|constraints)\s*:?\s*$", low):
            continue
        return line
    return ""


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--root", type=Path, default=Path.cwd(), help="Project root (default: cwd).")
    ap.add_argument(
        "--deterministic",
        action="store_true",
        help="Present for symmetry with other auto-fill scripts; this script is always deterministic.",
    )
    args = ap.parse_args()

    root = args.root.resolve()
    if not root.is_dir():
        print(f"ERROR: --root must be a directory: {root}", file=sys.stderr)
        return 2

    # Respect config overrides for initial-instruction paths (best-effort).
    cfg_path = find_config_path(root)
    prework_rel = "research_preflight.md"
    instr_paths = list(DEFAULT_INSTRUCTION_PATHS)
    if cfg_path and cfg_path.is_file():
        try:
            import json

            cfg = json.loads(cfg_path.read_text(encoding="utf-8", errors="replace"))
            auto = cfg.get("automation", {}) if isinstance(cfg.get("automation", {}), dict) else {}
            if isinstance(cfg.get("prework"), dict):
                prework_rel = str(cfg["prework"].get("notes_path", "")).strip() or prework_rel
            paths = auto.get("initial_instruction_paths", [])
            if isinstance(paths, list) and paths:
                instr_paths = [str(p) for p in paths if str(p).strip()]
        except Exception:
            pass

    instr_path, instr_text = _find_first_nonempty(root, instr_paths)
    goal_line = _extract_goal_line(instr_text) if instr_text.strip() else ""
    if goal_line:
        goal_line = _rewrite_inline_code_md_pointers(goal_line)

    prework = (root / prework_rel).resolve()
    if not prework.is_relative_to(root):
        print("ERROR: prework.notes_path must stay inside the project")
        return 2
    template = Path(__file__).resolve().parents[2] / "assets/research_preflight_template.md"
    # Never rewrite an author's section to satisfy a parser. Only the
    # initial instruction itself can supply a question in a fresh scaffold.
    if prework.exists():
        print("[skip] Retain the existing preflight. Review any missing fields in context.")
        return 0
    text = _read_text(template)
    if goal_line:
        text = text.replace("- Problem sentence:\n", f"- Problem sentence: {goal_line}\n", 1)
    prework.parent.mkdir(parents=True, exist_ok=True)
    with prework.open("x", encoding="utf-8") as out:
        out.write(text)
    print("[ok] Created preflight scaffold. Supply the sources and reasoning before review.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
