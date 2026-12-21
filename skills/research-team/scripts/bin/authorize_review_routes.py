"""Check the selected models and any requested membrane endpoint before dispatch."""
from __future__ import annotations

import argparse
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "review-swarm/scripts/bin"))
from run_multi_task import authorize_model, _classify_model, _agents_runner_available


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--root", type=Path, required=True)
    ap.add_argument("--member", nargs=2, action="append", default=[])
    ap.add_argument("--draft", nargs=3, action="append", default=[])
    ap.add_argument("--assessor")
    ap.add_argument("--membrane")
    ap.add_argument("--allow-membrane-url")
    args = ap.parse_args()
    draft_routes = []
    for path, model, explicit in args.draft:
        if not path:
            continue
        names = {Path(path).name.lower(), Path(path).resolve().name.lower()}
        candidates = {key for key in ("codex", "gemini", "claude") if any(key in name for name in names)}
        if explicit:
            candidates.add(explicit)
        if len(candidates) != 1:
            raise ValueError(f"specify an unambiguous draft --member-*-runner-kind for {path}")
        route = candidates.pop()
        args.member.append((route, model))
        draft_routes.append(route)
    for line in sys.stdin:
        if line.strip():
            _, model, _, route, *_ = line.rstrip("\n").split("\t")
            args.member.append((route, model))
    for route, model in args.member:
        if route not in {"claude", "codex", "gemini"}:
            raise ValueError(f"unavailable shell runner {route!r}, select an explicit CLI route")
        if model.startswith("family:"):
            raise ValueError("member and sidecar --model expects the selected runner's model ID")
        authorize_model(f"{route}/{model or 'default'}", start=args.root)
    if args.membrane is not None:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
        from information_membrane import MembraneConfig

        config = MembraneConfig.from_env()
        if not config.is_configured or not args.membrane.strip() or args.membrane != config.model:
            raise ValueError("membrane requires an explicit model, endpoint and credential")
        if not args.allow_membrane_url or config.api_base_url != args.allow_membrane_url:
            raise ValueError("use --allow-membrane-url to approve the exact MEMBRANE_API_BASE_URL")
        if args.membrane.startswith("family:"):
            raise ValueError("membrane requires an explicit model ID")
        authorize_model(args.membrane, start=args.root)
    if args.assessor is not None:
        if not args.assessor.strip():
            raise ValueError("full_access requires an explicit INDEPENDENCE_ASSESSOR_SPEC")
        resolved = authorize_model(args.assessor, start=args.root)
        backend, model = _classify_model(resolved)
        if not model or not _agents_runner_available("claude-cli" if backend == "claude" else backend):
            raise ValueError(f"assessor model or runner unavailable: {resolved}")
    if draft_routes:
        print(" ".join(draft_routes))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as exc:
        sys.exit(f"Review dispatch unavailable: {exc}")
