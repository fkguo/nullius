#!/usr/bin/env python3
"""Stand-in for the idea-engine thin RPC caller, used by writeback tests.

Reads one JSON request from stdin. With FAKE_RPC_FAIL=1 it returns an error
response and exits 1, mirroring the real caller's behavior on error
envelopes. With FAKE_RPC_CRASH=1 it prints non-JSON and exits 3 (an
infrastructure failure, as opposed to a store rejection). With
FAKE_RPC_REPLAY=1 the result carries idempotency metadata marking the
response as a duplicate hit (``is_replay: true``), mirroring the engine's
idempotency_meta_v1. Otherwise it validates the request shape against the
node.set_posterior contract and echoes the request back inside the result.
"""

import hashlib
import json
import os
import sys


def respond(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload))
    sys.stdout.flush()


def main() -> int:
    raw = sys.stdin.read()
    try:
        request = json.loads(raw)
    except json.JSONDecodeError as exc:
        respond({"jsonrpc": "2.0", "id": 1,
                 "error": {"code": -32700, "message": f"parse error: {exc}"}})
        return 0

    if os.environ.get("FAKE_RPC_CRASH") == "1":
        sys.stdout.write("not json at all")
        sys.stdout.flush()
        return 3

    if os.environ.get("FAKE_RPC_FAIL") == "1":
        respond({"jsonrpc": "2.0", "id": 1,
                 "error": {"code": -32000, "message": "store rejected write"}})
        # The real caller (bin/idea-rpc.mjs) exits 1 when the response has
        # an error member; mirror that so tests exercise the real shape.
        return 1

    problems = []
    if request.get("method") != "node.set_posterior":
        problems.append("method != node.set_posterior")
    if not request.get("store_root"):
        problems.append("missing store_root")
    params = request.get("params") or {}
    for key in ("campaign_id", "node_id", "idempotency_key", "posterior", "literature_coverage"):
        if not params.get(key):
            problems.append(f"missing params.{key}")
    posterior = params.get("posterior") or {}
    if posterior.get("assessment_scope") != "scientific_merit":
        problems.append("missing scientific assessment scope")
    for key in ("value", "evidence_count", "gaia_package_ref"):
        if key not in posterior:
            problems.append(f"missing posterior.{key}")
    coverage = params.get("literature_coverage") or {}
    if coverage.get("status") not in ("saturated", "coverage_incomplete", "metadata_only"):
        problems.append("bad literature_coverage.status")

    if problems:
        respond({"jsonrpc": "2.0", "id": 1,
                 "error": {"code": -32602, "message": "; ".join(problems)}})
        return 0

    payload = {k: v for k, v in params.items() if k != "idempotency_key"}
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    timestamp = "2026-07-06T00:00:00Z"
    result = {
        "echo": request,
        "campaign_id": params["campaign_id"],
        "node": {
            "node_id": params["node_id"], "idea_id": "01234567",
            "lifecycle_state": "admitted" if posterior["status"] == "current" else "needs_refresh",
            "revision": posterior["extraction"]["revision"] + 1, "updated_at": timestamp,
            "posterior": {**posterior, "updated_at": timestamp},
            "literature_coverage": coverage,
        },
        "budget_snapshot": {"steps_used": 0, "steps_remaining": 1, "nodes_used": 1, "nodes_remaining": 0},
        "idempotency": {
            "idempotency_key": params["idempotency_key"],
            "is_replay": os.environ.get("FAKE_RPC_REPLAY") == "1",
            "payload_hash": "sha256:" + hashlib.sha256(encoded.encode()).hexdigest(),
        },
    }
    respond({"jsonrpc": "2.0", "id": 1, "result": result})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
