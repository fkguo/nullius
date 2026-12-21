#!/usr/bin/env python3
from __future__ import annotations

import argparse
import sys
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser(description="Find the effective research-team config path for a project.")
    ap.add_argument("--notes", type=Path, required=True, help="Path to research_contract.md (or equivalent).")
    args = ap.parse_args()

    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))
        from team_config import load_strict_team_config
        p = load_strict_team_config(args.notes.resolve()).path
    except Exception as error:
        print(f"unavailable review configuration: {error}", file=sys.stderr)
        return 2

    if p is not None and p.is_file():
        # Resolve ONCE at discovery: the runner exports this path
        # (RESEARCH_TEAM_CONFIG) and derives PROJECT_ROOT from its parent, so
        # printing the resolved path binds the config content and the project
        # root to the same target even when the config file is a symlink —
        # a lexical parent would let a symlink retarget pair one tree's
        # config with another tree's delegations.
        print(str(p.resolve()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

