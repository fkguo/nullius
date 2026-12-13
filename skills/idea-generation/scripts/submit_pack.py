#!/usr/bin/env python3
"""Submit a generation_pack_v1 to the idea engine (node.import_generated).

Sends {"method": "node.import_generated", "params": {campaign_id, pack,
idempotency_key}, "store_root": ..., "project_root": optional ...} on stdin to
the engine's thin RPC bridge (packages/idea-engine/bin/idea-rpc.mjs) and verifies
that the response matches the submitted pack. An engine rejection exits 1.
If the result cannot be verified, check the store or retry the same pack
with the same key.

The idempotency key defaults to a deterministic digest of the campaign id and
the pack content: retrying the same submission is a no-op replay, while any
content change produces a new key (the engine additionally rejects key reuse
with a different payload). Python >= 3.9, standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from dedup_check import payload_hash

METHOD = "node.import_generated"


def deterministic_idempotency_key(campaign_id: str, pack: Dict[str, Any]) -> str:
    canonical = json.dumps(pack, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    digest = hashlib.sha256(f"{campaign_id}|{canonical}".encode("utf-8")).hexdigest()
    return f"genpack-{digest}"


def build_request(
    campaign_id: str,
    pack: Dict[str, Any],
    store_root: str,
    idempotency_key: str,
    project_root: Optional[str] = None,
) -> Dict[str, Any]:
    request = {
        "method": METHOD,
        "params": {
            "campaign_id": campaign_id,
            "idempotency_key": idempotency_key,
            "pack": pack,
        },
        "store_root": store_root,
    }
    if project_root is not None:
        request["project_root"] = project_root
    return request


def _validate_import_receipt(result: Any, params: Dict[str, Any]) -> None:
    """Match the imported batch and payload to this request, including on replay."""
    if not isinstance(result, dict) or result.get("campaign_id") != params["campaign_id"]:
        raise ValueError("missing result or wrong campaign")
    if (not isinstance(result.get("created_at"), str) or not result["created_at"]
            or not isinstance(result.get("budget_snapshot"), dict)):
        raise ValueError("incomplete import result")
    receipt = result.get("idempotency")
    if (not isinstance(receipt, dict)
            or receipt.get("idempotency_key") != params["idempotency_key"]
            or type(receipt.get("is_replay")) is not bool
            or receipt.get("payload_hash") != payload_hash({k: v for k, v in params.items() if k != "idempotency_key"})):
        raise ValueError("wrong request identity or replay metadata")

    pack = params["pack"]
    digest = payload_hash(pack)
    ref = result.get("pack_artifact_ref")
    if (result.get("pack_hash") != digest
            or not isinstance(ref, str)
            or not re.fullmatch(r"project://[^\s/#][^\s#]*#" + digest, ref)
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", str(result.get("archive_hash")))):
        raise ValueError("wrong pack or missing archive reference")

    # A portable store prefix may vary. A campaign named by the archive
    # itself must agree with the returned campaign even if its pin matches.
    owner = re.search(r"/campaigns/([^/]+)/artifacts/generation/[^/]+#", ref)
    if owner and owner[1] != params["campaign_id"]:
        raise ValueError("archive belongs to another campaign")

    candidates = pack.get("candidates")
    rejected = pack.get("rejected_candidates")
    imported = result.get("imported")
    if (not isinstance(imported, list) or not imported
            or not isinstance(candidates, list) or len(imported) != len(candidates)
            or not isinstance(rejected, list)
            or type(result.get("imported_count")) is not int or result["imported_count"] != len(imported)
            or type(result.get("rejected_count")) is not int or result["rejected_count"] != len(rejected)):
        raise ValueError("imported or rejected counts disagree with the submitted pack")
    handles = {params["campaign_id"]}
    for row, candidate in zip(imported, candidates):
        provenance = candidate.get("provenance") if isinstance(candidate, dict) else None
        if not isinstance(row, dict) or not isinstance(provenance, dict):
            raise ValueError("invalid import row")
        for field in ("node_id", "idea_id"):
            handle = row.get(field)
            if (not isinstance(handle, str) or not re.fullmatch(r"[0123456789abcdefghjkmnpqrstvwxyz]{8}", handle)
                    or handle in handles):
                raise ValueError("missing or duplicate imported ID")
            handles.add(handle)
        for field in ("operator_family", "operator_id"):
            if not row.get(field) or row[field] != provenance.get(field):
                raise ValueError("imported operator differs from submitted candidate")


def run(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pack", required=True, help="Pack JSON from build_pack.py")
    parser.add_argument("--campaign-id", required=True, help="Must equal pack.campaign_id")
    parser.add_argument("--store-root", required=True, help="Campaign store root directory")
    parser.add_argument("--project-root", help="Project root for project:// refs (default: engine inference from --store-root)")
    parser.add_argument("--idea-rpc", required=True, help="Path to packages/idea-engine/bin/idea-rpc.mjs")
    parser.add_argument("--node-bin", default="node", help="Node.js executable (default: node)")
    parser.add_argument("--idempotency-key", help="Override the deterministic default key")
    parser.add_argument("--dry-run", action="store_true", help="Print the request without calling the engine")
    args = parser.parse_args(argv)

    try:
        pack = json.loads(Path(args.pack).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"error: cannot load pack: {exc}", file=sys.stderr)
        return 2
    if not isinstance(pack, dict):
        print("error: pack is not a JSON object", file=sys.stderr)
        return 2
    if pack.get("campaign_id") != args.campaign_id:
        print(
            f"error: pack.campaign_id {pack.get('campaign_id')!r} does not match --campaign-id {args.campaign_id!r}",
            file=sys.stderr,
        )
        return 2

    key = args.idempotency_key or deterministic_idempotency_key(args.campaign_id, pack)
    request = build_request(args.campaign_id, pack, args.store_root, key, args.project_root)

    if args.dry_run:
        print(json.dumps(request, indent=2, sort_keys=True))
        return 0

    print(f"using idempotency key {key}", file=sys.stderr, flush=True)
    try:
        completed = subprocess.run(
            [args.node_bin, args.idea_rpc],
            capture_output=True,
            check=False,
            input=json.dumps(request).encode("utf-8"),
            timeout=120,
        )
        response = json.loads(completed.stdout)
        if not isinstance(response, dict) or response.get("jsonrpc") != "2.0":
            raise ValueError("invalid JSON-RPC envelope")
        error = response.get("error")
        if ("result" not in response and isinstance(error, dict)
                and type(error.get("code")) is int and isinstance(error.get("message"), str)):
            print(json.dumps(error, indent=2, sort_keys=True), file=sys.stderr)
            return 1
        if completed.returncode != 0:
            raise ValueError(f"engine bridge exited {completed.returncode}")
        if "error" in response or type(response.get("id")) not in (int, str):
            raise ValueError("invalid success envelope")
        result = response.get("result")
        _validate_import_receipt(result, request["params"])
    except (OSError, ValueError, OverflowError, subprocess.TimeoutExpired) as exc:
        print(
            f"error: import outcome unknown ({exc}). Check the store or retry the same "
            f"pack with the same --idempotency-key {key}.",
            file=sys.stderr,
        )
        return 2

    print(json.dumps({
        "campaign_id": result.get("campaign_id"),
        "idempotency_key": key,
        "imported": result.get("imported"),
        "imported_count": result.get("imported_count"),
        "is_replay": (result.get("idempotency") or {}).get("is_replay"),
        "pack_artifact_ref": result.get("pack_artifact_ref"),
        "rejected_count": result.get("rejected_count"),
    }, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(run())
