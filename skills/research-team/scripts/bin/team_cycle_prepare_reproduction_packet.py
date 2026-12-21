#!/usr/bin/env python3
"""Freeze an explicitly supplied neutral problem packet for reproduction members."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from team_config import load_strict_team_config
from reproduction_comparison import Comparison, load_comparison, project_path


def prepare_packet(notes: Path, root: Path, candidate_packet: Path, output: Path,
                   explicit_source: Path | None = None, original_packet: Path | None = None) -> Path:
    root = root.resolve()
    cfg = load_strict_team_config(notes, project_root=root)
    enabled = cfg.feature_enabled("independent_reproduction_gate", default=False)
    if cfg.data.get("review_access_mode") == "full_access" and not enabled:
        raise ValueError("full_access requires independent_reproduction_gate")
    if not enabled and explicit_source is None:
        return candidate_packet.resolve()
    block = cfg.data.get("independent_reproduction", {})
    if not isinstance(block, dict):
        raise ValueError("independent_reproduction must be an object")
    configured = block.get("blind_packet")
    if configured is not None and (not isinstance(configured, str) or not configured.strip()):
        raise ValueError("independent_reproduction.blind_packet must be a nonempty path or null")
    source = explicit_source if explicit_source is not None else root / configured if configured else None
    if source is None:
        raise ValueError("Independent reproduction requires --reproduction-packet or independent_reproduction.blind_packet containing the neutral question and raw inputs. The full candidate packet cannot substitute.")
    source = project_path(root, source)
    if not source.is_file():
        raise ValueError("Reproduction packet must be a regular file within the project root")
    raw = source.read_bytes()
    if not raw.decode("utf-8").strip() or b"\x00" in raw:
        raise ValueError("Reproduction packet must be complete nonempty UTF-8 text")
    private_packets = []
    for path in dict.fromkeys([candidate_packet.resolve(), (original_packet or candidate_packet).resolve()]):
        if not path.is_file():
            raise ValueError("candidate packet is not a regular file")
        body = path.read_bytes()
        if source.samefile(path) or raw == body:
            raise ValueError("A candidate packet or its copy cannot be the neutral problem")
        private_packets.append({"path": path.relative_to(root).as_posix() if path.is_relative_to(root) else None,
                                "sha256": hashlib.sha256(body).hexdigest()})
    output = project_path(root, output)
    receipt = {"source_path": str(source.relative_to(root)), "sha256": hashlib.sha256(raw).hexdigest(),
        "source_selection": "explicit" if explicit_source is not None else "configured",
        "bytes": len(raw), "packet_path": str(output.relative_to(root)),
        "input_scope": "explicit neutral problem and raw inputs; actual member reads and commands still require independent source assessment"}
    if cfg.data.get("review_access_mode") == "full_access" and enabled:
        plan = load_comparison(root, block.get("comparison")).with_packets(root, private_packets)
        plan.check_visible(root, source, raw)
        receipt["comparison"] = plan.refs
        receipt["withheld_packets"] = private_packets
    origin = output.with_suffix(output.suffix + ".origin.json")
    if origin.is_symlink() or (origin.exists() and not output.exists()):
        raise ValueError("Reproduction packet origin is unsafe or orphaned")
    if output.exists():
        if not output.is_file() or output.read_bytes() != raw or not origin.is_file() or json.loads(origin.read_text(encoding="utf-8")) != receipt:
            raise ValueError("Reproduction packet history differs; use a fresh run")
        return output
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as stream:
        stream.write(raw)
    with origin.open("x", encoding="utf-8") as stream:
        stream.write(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
    return output


def prepare_system(source: Path, output: Path, root: Path, candidate_packets: tuple[Path, ...], plan: Comparison | None) -> None:
    root = root.resolve()
    output = project_path(root, output)
    original = source.read_bytes()
    if any(source.samefile(path) or original == path.read_bytes() for path in candidate_packets):
        raise ValueError("A candidate packet or its copy cannot supply the member system")
    if plan is not None:
        plan.check_visible(root, source, original)
    frame = Path(__file__).resolve().parents[2] / "assets/system_independent_reproducer.txt"
    raw = original + b"\n\n" + frame.read_bytes()
    if plan is not None:
        raw += plan.instructions().encode("utf-8")
        plan.check_visible(root, output, raw)
    raw.decode("utf-8")
    if output.exists():
        if not output.is_file() or output.read_bytes() != raw:
            raise ValueError("Reproduction system history differs; use a fresh run")
    else:
        output.parent.mkdir(parents=True, exist_ok=True)
        with output.open("xb") as stream:
            stream.write(raw)


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--notes", type=Path, required=True)
    p.add_argument("--project-root", type=Path, required=True)
    p.add_argument("--packet", type=Path, required=True)
    p.add_argument("--original-packet", type=Path, help="Candidate packet before cycle-specific patching.")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--source", type=Path)
    p.add_argument("--system-a", type=Path)
    p.add_argument("--system-b", type=Path)
    p.add_argument("--system-a-out", type=Path)
    p.add_argument("--system-b-out", type=Path)
    a = p.parse_args()
    try:
        packet = prepare_packet(a.notes, a.project_root, a.packet, a.out, a.source, a.original_packet)
        if packet != a.packet.resolve():
            receipt = json.loads(packet.with_suffix(packet.suffix + ".origin.json").read_text(encoding="utf-8"))
            plan = None
            if "comparison" in receipt:
                root = a.project_root.resolve()
                plan = load_comparison(root, receipt["comparison"]["plan"]["path"]).with_packets(root, receipt["withheld_packets"])
                if plan.refs != receipt["comparison"]:
                    raise ValueError("comparison inputs changed during preparation")
            for source, output in ((a.system_a, a.system_a_out), (a.system_b, a.system_b_out)):
                if source is None or output is None:
                    raise ValueError("Neutral reproduction packet requires both original member systems and frozen stage system paths")
                prepare_system(source, output, a.project_root, (a.packet, a.original_packet or a.packet), plan)
        print(packet)
        return 0
    except (ValueError, OSError, UnicodeError, KeyError, TypeError, RuntimeError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
