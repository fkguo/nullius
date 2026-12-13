#!/usr/bin/env python3
"""Mock engine bridge for submit_pack tests.

Invoked as [node_bin, idea_rpc] = [python3, mock_rpc.py]: reads the JSON
request from stdin, dumps it to the file named by MOCK_RPC_CAPTURE (so the
test can pin the exact request shape), and prints a canned JSON-RPC response.
Set MOCK_RPC_ERROR=1 to answer with an error instead.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys


def main() -> int:
    request = json.loads(sys.stdin.read())
    capture = os.environ.get("MOCK_RPC_CAPTURE")
    if capture:
        with open(capture, "w", encoding="utf-8") as handle:
            json.dump(request, handle, indent=2, sort_keys=True)
    if os.environ.get("MOCK_RPC_ERROR") == "1":
        print(json.dumps({
            "error": {
                "code": -32002,
                "data": {"reason": "schema_invalid"},
                "message": "schema_validation_failed",
            },
            "id": None,
            "jsonrpc": "2.0",
        }))
        return 0
    params = request.get("params", {})
    pack = params.get("pack", {})
    def digest(value):
        raw = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        return "sha256:" + hashlib.sha256(raw.encode()).hexdigest()

    pack_hash = digest(pack)
    print(json.dumps({
        "id": 1,
        "jsonrpc": "2.0",
        "result": {
            "archive_hash": "sha256:" + "0" * 64,
            "created_at": "2026-07-06T00:00:00Z",
            "budget_snapshot": {"steps_used": 0, "steps_remaining": 1, "nodes_used": 1, "nodes_remaining": 0},
            "campaign_id": params.get("campaign_id"),
            "idempotency": {
                "idempotency_key": params.get("idempotency_key"),
                "is_replay": False,
                "payload_hash": digest({k: v for k, v in params.items() if k != "idempotency_key"}),
            },
            "imported": [
                {
                    "idea_id": "01234567",
                    "node_id": "01234568",
                    "operator_family": "LiteratureMining",
                    "operator_id": "litmine.tension_resolution.v1",
                },
            ],
            "imported_count": len(pack.get("candidates", [])),
            "pack_artifact_ref": "project://store/campaigns/cmpn0001/artifacts/generation/pack-01234569.json#" + pack_hash,
            "pack_hash": pack_hash,
            "rejected_count": len(pack.get("rejected_candidates", [])),
        },
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
