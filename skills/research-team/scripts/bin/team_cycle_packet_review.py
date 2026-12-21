"""Bind packet-only retries to the original inputs and successful report bytes."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import tempfile


def digest(path: Path) -> str:
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"missing or unsafe review file: {path}")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("action", choices=("prepare", "record", "verify"))
    ap.add_argument("--packet", type=Path, required=True)
    ap.add_argument("--landscape", type=Path)
    ap.add_argument("--system", type=Path, nargs=2, required=True)
    ap.add_argument("--report", type=Path, nargs=2, required=True)
    ap.add_argument("--exits", type=int, nargs=2)
    args = ap.parse_args()
    if args.action == "record" and args.exits is None:
        ap.error("record requires both runner exits")
    folder = args.packet.parent
    binding = folder / "packet_review.json"
    packet = args.packet
    inputs = {
        "candidate_sha256": digest(args.packet),
        "system_sha256": [digest(p) for p in args.system],
        "landscape_sha256": digest(args.landscape) if args.landscape else None,
    }
    initial = args.action == "prepare" and not binding.exists()
    if binding.is_symlink() or any(p.is_symlink() for p in args.report):
        ap.error("unexpected packet review symlink")
    if args.landscape:
        packet = folder / "phase_0" / "member_packet.txt"
        if initial:
            with packet.open("xb") as out:
                out.write(args.packet.read_bytes() + b"\n" + args.landscape.read_bytes())
    inputs["packet_sha256"] = digest(packet)
    if initial:
        if any(p.exists() for p in args.report):
            ap.error("existing reports lack packet binding. Preserve the originals and use a fresh tag.")
        with binding.open("x", encoding="utf-8") as out:
            json.dump({"inputs": inputs, "reports": {}}, out, indent=2)
    else:
        state = json.loads(binding.read_text(encoding="utf-8"))
        if not isinstance(state, dict) or state.get("inputs") != inputs or not isinstance(state.get("reports"), dict):
            ap.error("packet review inputs differ. Preserve the originals and use a fresh tag.")
        reports = state["reports"]
        previous = reports.copy()
        for i, path in enumerate(args.report):
            if args.action == "record" and args.exits[i] != 0:
                # A failed process can leave a complete-looking verdict.
                # Preserve it separately without blocking a same-tag retry.
                if path.is_file():
                    with tempfile.NamedTemporaryFile(prefix=path.name + ".failed.", dir=folder, delete=False) as backup:
                        pass
                    path.replace(backup.name)
                continue
            if args.action == "prepare" and not path.exists():
                # A removed or quarantined seat will be dispatched again.
                reports.pop(path.name, None)
                continue
            value = digest(path)
            if args.action == "record" and path.name not in reports:
                reports[path.name] = value
            elif reports.get(path.name) != value:
                ap.error(f"report differs from the completed packet review: {path.name}. "
                         "Move it aside before retrying this seat.")
        if reports != previous:
            with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=folder, delete=False) as out:
                json.dump(state, out, indent=2)
            Path(out.name).replace(binding)
    if args.action == "prepare":
        print(packet)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as exc:
        raise SystemExit(f"Packet review unavailable: {exc}")
