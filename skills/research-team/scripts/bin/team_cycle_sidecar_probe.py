#!/usr/bin/env python3
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))
from capsule_fields import extract_capsule, milestone_kind
from team_config import load_team_config

def _parse_milestone_kind(notes: Path) -> str:
    try:
        text = notes.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return "computational"
    return milestone_kind(extract_capsule(text) or "")


def main() -> int:
    ap = argparse.ArgumentParser(description="Select explicitly enabled reviews by milestone kind.")
    ap.add_argument("--notes", type=Path, required=True, help="Path to research_contract.md (or equivalent).")
    args = ap.parse_args()

    notes = args.notes
    cfg = load_team_config(notes)

    force = os.environ.get("SIDECAR_FORCE", "").lower() in ("force_on", "1", "true", "yes", "on")
    sidecar_mode = os.environ.get("SIDECAR_MODE", "auto").strip().lower()
    kind = _parse_milestone_kind(notes)

    if sidecar_mode == "force_off":
        return 0

    sidecar_reviews = cfg.data.get("sidecar_reviews", [])
    sidecars: list[dict] = []
    if isinstance(sidecar_reviews, list) and sidecar_reviews:
        sidecars = [x for x in sidecar_reviews if isinstance(x, dict)]
    else:
        sc = cfg.data.get("sidecar_review", {})
        if isinstance(sc, dict) and sc:
            sidecars = [sc]

    reserved = {"member_a", "member_b", "draft_member_a", "draft_member_b", "draft_member_c_leader"}
    for sc in sidecars:
        exclude_kinds = sc.get("kinds_exclude", None)
        if not isinstance(exclude_kinds, list):
            # Back-compat: numerics sidecars should not run on theory milestones by default.
            exclude_kinds = ["theory"]
        exclude_kinds = [str(x).strip().lower() for x in exclude_kinds if str(x).strip()]

        config_enabled = sc.get("enabled") is True
        kind_ok = kind not in set(exclude_kinds)

        enabled = force or (config_enabled and kind_ok)
        if not enabled:
            continue

        model = str(sc.get("model", "") or "")
        system_prompt = str(sc.get("system_prompt", "") or "")
        runner = str(sc.get("runner") or "").strip().lower()
        output_format = str(sc.get("output_format", "text") or "text")
        tag_suffix = str(sc.get("tag_suffix", "member_c") or "member_c")
        timeout_secs = sc.get("timeout_secs", 0)
        try:
            timeout_n = int(timeout_secs)
        except Exception:
            timeout_n = 0
        if timeout_n < 0:
            timeout_n = 0

        if runner not in {"codex", "claude", "gemini"}:
            raise SystemExit(f"Sidecar requires an explicit supported runner, got {runner!r}")
        if any(set(value) & set("\t\r\n") for value in (model, system_prompt, output_format, tag_suffix)):
            raise SystemExit("Sidecar fields must be single-line values without tabs")
        if "/" in tag_suffix or tag_suffix in (".", ".."):
            raise SystemExit("Sidecar tag_suffix must be a single path component")
        if tag_suffix.casefold() in reserved:
            raise SystemExit("Sidecar tag_suffix conflicts with another report")
        reserved.add(tag_suffix.casefold())
        source = "force" if force else "config"
        print("\t".join([str(bool(enabled)).lower(), model, system_prompt, runner, output_format, tag_suffix, str(timeout_n), source]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
