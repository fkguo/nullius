"""Publish a current team gate verdict only after checking its scope and exit code."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "gates"))
from convergence_schema import build_gate_meta, default_member_status, validate_convergence_result


def check_result(data: dict, mode: str, code: int) -> None:
    errors = validate_convergence_result(data)
    if errors:
        raise ValueError(", ".join(errors))
    meta = data["meta"]
    if meta["gate_id"] != "team_convergence" or data["exit_code"] != code:
        raise ValueError("team convergence gate identity or process exit mismatch")
    count = meta.get("independent_confirmations")
    refs = meta.get("confirmation_refs")
    if mode == "full_access" and data["status"] == "converged":
        if (meta.get("verification_scope") != "independent_reproduction"
                or type(count) is not int or count != 2 or not isinstance(refs, list) or not refs):
            raise ValueError("missing formal confirmations in full_access result")
    elif mode == "packet_only":
        if (meta.get("verification_scope") != "report_consistency_only"
                or type(count) is not int or count != 0 or refs != []):
            raise ValueError("packet_only requires report consistency with zero confirmations")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("raw", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("mode", choices=("packet_only", "full_access"))
    ap.add_argument("code", type=int)
    args = ap.parse_args()
    try:
        if args.raw.is_symlink():
            raise ValueError("unexpected symlink for team verdict")
        data = json.loads(args.raw.read_text(encoding="utf-8"))
        check_result(data, args.mode, args.code)
    except (TypeError, ValueError, OSError) as exc:
        reason = f"invalid team gate result ({args.raw.name}): {exc}"
        print(f"[gate] ERROR: {reason}", file=sys.stderr)
        # Keep the rejected bytes separately for diagnosis. Only publish the refusal.
        data = {
            "status": "parse_error", "exit_code": 2, "reasons": [reason],
            "report_status": {seat: default_member_status() for seat in ("member_a", "member_b")},
            "meta": dict(build_gate_meta("team_convergence"), independent_confirmations=0,
                         confirmation_refs=[], verification_scope="report_consistency_only"),
        }
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=args.out.parent, delete=False) as dst:
            json.dump(data, dst, indent=2)
            dst.write("\n")
        Path(dst.name).replace(args.out)
    else:
        args.raw.replace(args.out)
    print(data["status"])


if __name__ == "__main__":
    main()
