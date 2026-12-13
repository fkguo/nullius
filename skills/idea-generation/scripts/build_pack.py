#!/usr/bin/env python3
"""Assemble a generation_pack_v1 from agent-authored candidates.

Inputs: a JSON array of candidates (each already carrying rationale_draft,
card_fields, provenance, novelty_delta, target_admission_route — everything
EXCEPT dedup), plus the dedup report produced by dedup_check.py. The script:

1. folds dedup results in — auto_drop and flagged candidates move to
   rejected_candidates UNLESS a human override
   (--override INDEX=REASON) records why they should import anyway;
2. runs a fail-fast client-side validation that mirrors the engine's semantic
   rules (the ENGINE is the authority — these checks only save a round-trip);
3. writes the pack JSON (refusing to overwrite).

The pack carries no scores and no posteriors: evaluation authority stays with
the belief layer. Python >= 3.9, standard library only.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from dedup_check import candidate_hash

# --- Mirrors of engine-side constants -------------------------------------
# The engine (packages/idea-engine) is the authority; tests lock the enum
# mirrors against the engine contract file so drift is caught at test time.

TRIGGER_VOCABULARY = [
    "manual",
    "survey_updated",
    "failure_recorded",
    "computation_gated",
    "match_concluded",
    "activation_satisfied",
    "milestone_reached",
    "posterior_moved",
]
ENABLED_TRIGGER_KINDS = ["manual", "survey_updated", "failure_recorded"]

FAMILY_ARITY: Dict[str, Dict[str, int]] = {
    "AnalogyTransfer": {"max": 1, "min": 0},
    "FailureRouting": {"max": 1, "min": 0},
    "LiteratureMining": {"exact": 0},
    "Mutation": {"exact": 1},
    "Recombination": {"min": 2},
}
# Families the engine currently accepts; the rest are committed vocabulary,
# import-rejected until their evidence disciplines land in the engine validator.
ENABLED_FAMILIES = ["LiteratureMining", "FailureRouting", "Mutation"]

DEDUP_DECISIONS = ["unique", "flagged", "auto_drop"]
DEDUP_AUTO_DROP_BOUND = 0.95

DELTA_TYPES = [
    "new_mechanism",
    "new_method",
    "new_domain_application",
    "new_observable",
    "new_framework",
    "contradicts_prior",
    "parameter_tweak",
    "rewording",
]
NON_NOVEL_DELTA_TYPES = ["parameter_tweak", "rewording"]

ADMISSION_ROUTES = ["open_problem", "mechanism", "method", "framework"]

# idea_card_v1 enum vocabularies, mirrored so generation prompts carry the
# exact words and packs fail fast locally instead of burning submit rounds on
# enum guessing (the engine reports allowed values on rejection, but a
# first-time-right prompt costs zero repair rounds). Drift-locked against
# idea_card_v1.schema.json at test time.
CARD_ESTIMATED_DIFFICULTY = ["straightforward", "moderate", "challenging", "research_frontier"]
CARD_ESTIMATE_CONFIDENCE = ["high", "medium", "low"]
CARD_REQUIRED_INFRASTRUCTURE = ["laptop", "workstation", "cluster", "not_yet_feasible"]
CARD_SUPPORT_TYPES = ["literature", "data", "calculation", "llm_inference", "assumption", "expert_consensus"]
CARD_VERIFICATION_STATUS = ["verified", "unverified", "falsified"]

RESERVED_TRACE_INPUT_KEYS = [
    "trigger",
    "pack_artifact",
    "parent_revisions",
    "target_admission_route",
    "dedup",
    "novelty_delta",
    "provenance_rewrites",
]
PLACEHOLDER_EVIDENCE_URI = "https://example.org/reference"


def _is_nonempty_str(value: Any) -> bool:
    return isinstance(value, str) and len(value) > 0


def _claim_uris(card_fields: Dict[str, Any]) -> List[str]:
    uris: List[str] = []
    for claim in card_fields.get("claims", []) if isinstance(card_fields.get("claims"), list) else []:
        if isinstance(claim, dict) and isinstance(claim.get("evidence_uris"), list):
            uris.extend(uri for uri in claim["evidence_uris"] if isinstance(uri, str))
    return uris


def _receipt_uris(trace_inputs: Dict[str, Any]) -> List[str]:
    receipts = trace_inputs.get("retrieval_receipts")
    uris: List[str] = []
    if isinstance(receipts, list):
        for entry in receipts:
            if isinstance(entry, dict) and _is_nonempty_str(entry.get("uri")) and _is_nonempty_str(entry.get("source")):
                uris.append(entry["uri"])
    return uris


def validate_candidate(candidate: Dict[str, Any], index: int) -> List[str]:
    """Fail-fast mirror of the engine's per-candidate semantic validation."""
    problems: List[str] = []
    label = f"candidates[{index}]"

    for key in ("rationale_draft", "card_fields", "provenance", "novelty_delta", "target_admission_route"):
        if key not in candidate:
            problems.append(f"{label}: missing {key}")
    if problems:
        return problems

    provenance = candidate["provenance"]
    if not isinstance(provenance, dict):
        return [f"{label}: provenance is not an object"]

    family = provenance.get("operator_family")
    rule = FAMILY_ARITY.get(family) if isinstance(family, str) else None
    if rule is None:
        known = ", ".join(sorted(FAMILY_ARITY))
        problems.append(f"{label}: unknown operator_family {family!r}; known: {known}")
        return problems
    if family not in ENABLED_FAMILIES:
        problems.append(
            f"{label}: operator_family {family!r} is committed vocabulary but not yet enabled for import "
            f"(enabled: {', '.join(ENABLED_FAMILIES)})",
        )

    parents = provenance.get("parent_node_ids")
    parents = parents if isinstance(parents, list) else []
    if len(set(parents)) != len(parents):
        problems.append(f"{label}: parent_node_ids contains duplicates")
    n = len(parents)
    if "exact" in rule and n != rule["exact"]:
        problems.append(f"{label}: {family} requires exactly {rule['exact']} parents, got {n}")
    if "min" in rule and n < rule["min"]:
        problems.append(f"{label}: {family} requires at least {rule['min']} parents, got {n}")
    if "max" in rule and n > rule["max"]:
        problems.append(f"{label}: {family} allows at most {rule['max']} parents, got {n}")

    draft = candidate.get("rationale_draft")
    if family == "AnalogyTransfer":
        mapping = draft.get("analogy_mapping") if isinstance(draft, dict) else None
        if not (isinstance(mapping, list) and mapping):
            problems.append(f"{label}: AnalogyTransfer requires non-empty rationale_draft.analogy_mapping")

    trace_inputs = provenance.get("trace_inputs")
    trace_inputs = trace_inputs if isinstance(trace_inputs, dict) else {}
    for key in RESERVED_TRACE_INPUT_KEYS:
        if key in trace_inputs:
            problems.append(f"{label}: trace_inputs.{key} is engine-owned (reserved)")
    trace_params = provenance.get("trace_params")
    if isinstance(trace_params, dict) and "formalization" in trace_params:
        problems.append(f"{label}: trace_params.formalization is engine-owned (reserved)")

    # "Appears anywhere" means anywhere: deep-scan every string in the candidate.
    def _walk_strings(value: Any) -> bool:
        if isinstance(value, str):
            return value == PLACEHOLDER_EVIDENCE_URI
        if isinstance(value, list):
            return any(_walk_strings(item) for item in value)
        if isinstance(value, dict):
            return any(_walk_strings(item) for item in value.values())
        return False
    if _walk_strings(candidate):
        problems.append(f"{label}: placeholder evidence URI is forbidden anywhere in a generated candidate")

    evidence_used = provenance.get("evidence_uris_used")
    evidence_used = [uri for uri in evidence_used if isinstance(uri, str)] if isinstance(evidence_used, list) else []
    card_fields = candidate.get("card_fields")
    card_fields = card_fields if isinstance(card_fields, dict) else {}
    claim_uris = _claim_uris(card_fields)
    references = draft.get("references") if isinstance(draft, dict) else None
    reference_uris = [uri for uri in references if isinstance(uri, str)] if isinstance(references, list) else []
    delta_for_uris = candidate.get("novelty_delta")
    closest_prior = delta_for_uris.get("closest_prior") if isinstance(delta_for_uris, dict) else None
    closest_prior_uris = [closest_prior] if isinstance(closest_prior, str) and "://" in closest_prior else []
    receipts = set(_receipt_uris(trace_inputs))

    for uri in claim_uris + reference_uris + closest_prior_uris:
        if uri not in evidence_used:
            problems.append(
                f"{label}: evidence URI (claim, rationale_draft.references, or URI-shaped closest_prior) "
                f"not listed in evidence_uris_used: {uri}",
            )
    for uri in sorted(set(evidence_used + claim_uris + reference_uris + closest_prior_uris)):
        if uri not in receipts:
            problems.append(f"{label}: no retrieval receipt for evidence URI (no receipt, no URI): {uri}")

    dedup_record = candidate.get("dedup")
    if isinstance(dedup_record, dict):
        similarity = dedup_record.get("nearest_similarity")
        if (
            dedup_record.get("decision") == "unique"
            and isinstance(similarity, (int, float))
            and similarity >= DEDUP_AUTO_DROP_BOUND
        ):
            problems.append(
                f"{label}: dedup.decision=unique contradicts nearest_similarity {similarity} >= {DEDUP_AUTO_DROP_BOUND}",
            )

    if family == "LiteratureMining":
        anchor = trace_inputs.get("anchor")
        if not isinstance(anchor, dict):
            problems.append(f"{label}: LiteratureMining requires trace_inputs.anchor")
        elif anchor.get("kind") == "tension":
            ref_keys = anchor.get("ref_keys")
            if not (_is_nonempty_str(anchor.get("statement")) and isinstance(ref_keys, list) and ref_keys
                    and all(_is_nonempty_str(k) for k in ref_keys)):
                problems.append(f"{label}: tension anchor requires statement + non-empty ref_keys")
        elif anchor.get("kind") == "gap":
            resolved = anchor.get("resolved_refs")
            refs = [r for r in resolved if _is_nonempty_str(r)] if isinstance(resolved, list) else []
            if not refs or not isinstance(resolved, list) or len(refs) != len(resolved):
                problems.append(f"{label}: gap anchor requires non-empty resolved_refs (no resolved references, no gap idea)")
            else:
                for ref in refs:
                    if ref not in receipts:
                        problems.append(f"{label}: gap resolved_ref has no retrieval receipt: {ref}")
        else:
            problems.append(f"{label}: anchor.kind must be tension or gap")

    if family == "FailureRouting" and n == 0:
        refs = trace_inputs.get("failed_approach_refs")
        if not (isinstance(refs, list) and refs and all(_is_nonempty_str(r) for r in refs)):
            problems.append(f"{label}: parentless FailureRouting requires non-empty trace_inputs.failed_approach_refs")
        # engine additionally requires each ref pinned in
        # evidence_snapshot.failed_approach_refs and a parented FailureRouting
        # candidate to reroute an ARCHIVED node — the pack-shape check below
        # mirrors the pinning half (the lifecycle half needs the store).

    if family == "Mutation":
        # Mirrors the engine's Mutation discipline: the trigger artifact is
        # the mutation's anchor (non-blank after trimming, with a receipt
        # when URI-shaped), the what-changed-vs-parent content is recorded
        # as trace_inputs.parent_delta_statement, and the delta over the parent must be stated as at least
        # one claim typed llm_inference/assumption — a mutation born fully
        # literature-supported is either not a mutation or mislabeling its
        # inference. Parent existence and revision pinning need the store,
        # so the engine owns those halves.
        trigger_ref = trace_inputs.get("trigger_artifact_ref")
        if not (_is_nonempty_str(trigger_ref) and trigger_ref.strip()):
            problems.append(f"{label}: Mutation requires a non-blank trace_inputs.trigger_artifact_ref (the artifact that motivated mutating the parent)")
        elif "://" in trigger_ref and trigger_ref not in receipts:
            problems.append(f"{label}: Mutation trigger_artifact_ref has no retrieval receipt: {trigger_ref}")
        parent_delta = trace_inputs.get("parent_delta_statement")
        if not (_is_nonempty_str(parent_delta) and any(c.isalnum() for c in parent_delta)):
            problems.append(f"{label}: Mutation requires trace_inputs.parent_delta_statement describing what changed relative to the parent")
        else:
            # The typed claim must BE the parent delta (whitespace-collapsed
            # containment), mirroring the engine: an unrelated inference
            # claim elsewhere on the card does not satisfy the discipline.
            normalized_delta = re.sub(r"[.。]$", "", " ".join(parent_delta.split()))

            def bound(text: str) -> bool:
                claim = re.sub(r"[.。]$", "", " ".join(text.split()))
                if not claim.endswith(normalized_delta):
                    return False
                prefix = claim[:-len(normalized_delta)].strip()
                return not prefix or prefix.endswith((":", "："))

            mutation_claims = card_fields.get("claims") if isinstance(card_fields, dict) else None
            bound_typed_delta = any(
                isinstance(claim, dict)
                and claim.get("support_type") in ("llm_inference", "assumption")
                and isinstance(claim.get("claim_text"), str)
                and bound(claim["claim_text"])
                for claim in (mutation_claims if isinstance(mutation_claims, list) else [])
            )
            if not bound_typed_delta:
                problems.append(f"{label}: Mutation requires a claim typed llm_inference or assumption whose claim_text contains parent_delta_statement as the complete claim, optionally after a label")

    delta = candidate.get("novelty_delta")
    if isinstance(delta, dict):
        delta_type = delta.get("delta_type")
        if delta_type not in DELTA_TYPES:
            problems.append(f"{label}: novelty_delta.delta_type must be one of {', '.join(DELTA_TYPES)}")
        elif delta_type in NON_NOVEL_DELTA_TYPES:
            problems.append(f"{label}: delta_type {delta_type!r} is non-novel by construction — not importable")
        statement = delta.get("falsifiable_delta_statement")
        if not (_is_nonempty_str(statement) and statement.strip()):
            problems.append(f"{label}: falsifiable_delta_statement must be a nonblank statement")
        for key in ("closest_prior", "overlap_summary"):
            if not (_is_nonempty_str(delta.get(key)) and delta[key].strip()):
                problems.append(f"{label}: novelty_delta.{key} required")
    else:
        problems.append(f"{label}: novelty_delta is not an object")

    if candidate.get("target_admission_route") not in ADMISSION_ROUTES:
        problems.append(f"{label}: target_admission_route must be one of {', '.join(ADMISSION_ROUTES)}")

    # Card enum membership, checked locally so a wrong word fails HERE with
    # the allowed list instead of a round-trip to the engine.
    plan_steps = card_fields.get("minimal_compute_plan") if isinstance(card_fields, dict) else None
    for step_index, step in enumerate(plan_steps if isinstance(plan_steps, list) else []):
        if not isinstance(step, dict):
            continue
        for key, allowed in (
            ("estimated_difficulty", CARD_ESTIMATED_DIFFICULTY),
            ("estimate_confidence", CARD_ESTIMATE_CONFIDENCE),
            ("required_infrastructure", CARD_REQUIRED_INFRASTRUCTURE),
        ):
            if key in step and step[key] not in allowed:
                problems.append(
                    f"{label}: minimal_compute_plan[{step_index}].{key} must be one of {', '.join(allowed)} (got {step[key]!r})",
                )
    card_claims = card_fields.get("claims") if isinstance(card_fields, dict) else None
    for claim_index, claim in enumerate(card_claims if isinstance(card_claims, list) else []):
        if not isinstance(claim, dict):
            continue
        for key, allowed in (
            ("support_type", CARD_SUPPORT_TYPES),
            ("verification_status", CARD_VERIFICATION_STATUS),
        ):
            if key in claim and claim[key] not in allowed:
                problems.append(
                    f"{label}: claims[{claim_index}].{key} must be one of {', '.join(allowed)} (got {claim[key]!r})",
                )

    return problems


def validate_pack_shape(pack: Dict[str, Any], parent_revisions: Dict[str, int]) -> List[str]:
    problems: List[str] = []
    trigger = pack.get("trigger")
    trigger = trigger if isinstance(trigger, dict) else {}
    kind = trigger.get("kind")
    if kind not in TRIGGER_VOCABULARY:
        problems.append(f"trigger.kind must be one of {', '.join(TRIGGER_VOCABULARY)}")
    elif kind not in ENABLED_TRIGGER_KINDS:
        problems.append(
            f"trigger.kind {kind!r} is reserved vocabulary, not yet enabled for import "
            f"(enabled: {', '.join(ENABLED_TRIGGER_KINDS)})",
        )
    if kind != "manual" and not _is_nonempty_str(trigger.get("artifact_ref")):
        problems.append("non-manual triggers require trigger.artifact_ref")

    snapshot = pack.get("evidence_snapshot")
    snapshot = snapshot if isinstance(snapshot, dict) else {}
    survey_pinned = _is_nonempty_str(snapshot.get("survey_artifact_ref")) and _is_nonempty_str(
        snapshot.get("survey_content_hash"),
    )

    ref = snapshot.get("survey_artifact_ref")
    if isinstance(ref, str) and "#sha256:" in ref and ref.partition("#")[2] != snapshot.get("survey_content_hash"):
        problems.append("survey_artifact_ref hash disagrees with survey_content_hash")
    ledger_refs = snapshot.get("failed_approach_refs")
    ledger_refs = set(r for r in ledger_refs if _is_nonempty_str(r)) if isinstance(ledger_refs, list) else set()
    snapshot_hashes = set()
    for entry in pack.get("prompt_snapshots", []) if isinstance(pack.get("prompt_snapshots"), list) else []:
        if isinstance(entry, dict) and _is_nonempty_str(entry.get("hash")):
            snapshot_hashes.add(entry["hash"])

    seen_cards: Dict[str, int] = {}
    for index, candidate in enumerate(pack.get("candidates", [])):
        problems.extend(validate_candidate(candidate, index))
        if not isinstance(candidate, dict):
            continue
        provenance = candidate.get("provenance")
        family = provenance.get("operator_family") if isinstance(provenance, dict) else None
        if family == "LiteratureMining" and not survey_pinned:
            problems.append(
                f"candidates[{index}]: LiteratureMining requires evidence_snapshot.survey_artifact_ref "
                "and survey_content_hash pinning the mined survey",
            )
        if family == "FailureRouting" and isinstance(provenance, dict):
            parents_list = provenance.get("parent_node_ids")
            if isinstance(parents_list, list) and len(parents_list) == 0:
                trace_inputs = provenance.get("trace_inputs")
                refs = trace_inputs.get("failed_approach_refs") if isinstance(trace_inputs, dict) else None
                for ref in refs if isinstance(refs, list) else []:
                    if _is_nonempty_str(ref) and ref not in ledger_refs:
                        problems.append(
                            f"candidates[{index}]: failed_approach_ref not pinned in "
                            f"evidence_snapshot.failed_approach_refs: {ref}",
                        )
        # Prompt provenance is mandatory at import: a declared hash must be
        # backed by a pack snapshot, and origin.prompt_hash hashes the same
        # rendered prompt so the two must agree.
        if isinstance(provenance, dict):
            declared = provenance.get("prompt_snapshot_hash")
            if not _is_nonempty_str(declared):
                problems.append(
                    f"candidates[{index}]: provenance.prompt_snapshot_hash is required "
                    "(pass --prompt-snapshot so the rendered prompt is archived and hashed)",
                )
            else:
                if declared not in snapshot_hashes:
                    problems.append(
                        f"candidates[{index}]: prompt_snapshot_hash has no matching pack.prompt_snapshots entry",
                    )
                origin = provenance.get("origin")
                if isinstance(origin, dict) and origin.get("prompt_hash") != declared:
                    problems.append(
                        f"candidates[{index}]: origin.prompt_hash must equal prompt_snapshot_hash "
                        "(both hash the same rendered prompt)",
                    )
        parents = provenance.get("parent_node_ids") if isinstance(provenance, dict) else None
        for parent in parents if isinstance(parents, list) else []:
            if parent not in parent_revisions:
                problems.append(
                    f"candidates[{index}]: parent {parent} missing from parent_revisions "
                    "(record the revision read at generation time)",
                )
        draft = candidate.get("rationale_draft")
        if isinstance(draft, dict):
            # Catch identical card inputs early. The engine compares the
            # assembled cards as well, including resource-only differences.
            thesis = ": ".join(" ".join(str(draft.get(k, "")).split()) for k in ("title", "rationale"))
            delta = candidate.get("novelty_delta")
            delta = delta if isinstance(delta, dict) else {}
            key = json.dumps([thesis, candidate.get("card_fields"), delta.get("closest_prior"),
                              delta.get("falsifiable_delta_statement")], sort_keys=True)
            earlier = seen_cards.get(key)
            if earlier is not None:
                problems.append(
                    f"candidates[{index}]: duplicates candidates[{earlier}] (same scientific card inputs) "
                    "— one burst must not import near-identical twins",
                )
            else:
                seen_cards[key] = index
    return problems


def sha256_file(path: Path) -> str:
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def _parse_overrides(pairs: List[str]) -> Dict[int, str]:
    overrides: Dict[int, str] = {}
    for pair in pairs:
        index_text, _, reason = pair.partition("=")
        if not index_text.isdigit() or not reason.strip():
            raise ValueError(f"--override expects INDEX=REASON, got {pair!r}")
        if int(index_text) in overrides:
            raise ValueError(f"duplicate --override for candidate {index_text}")
        overrides[int(index_text)] = reason.strip()
    return overrides


def run(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--campaign-id", required=True)
    parser.add_argument("--candidates", required=True, help="JSON array of candidates (without dedup)")
    parser.add_argument("--dedup-report", required=True, help="Report from dedup_check.py")
    parser.add_argument("--trigger-kind", required=True, choices=TRIGGER_VOCABULARY)
    parser.add_argument("--trigger-artifact-ref", help="Evidence-delta artifact (required for non-manual triggers)")
    parser.add_argument("--survey-artifact-ref", help="Survey artifact reference for evidence_snapshot")
    parser.add_argument("--survey-file", help="Local survey file; its sha256 becomes survey_content_hash")
    parser.add_argument("--failed-approach-refs", nargs="*", default=[], help="Ledger refs for evidence_snapshot")
    parser.add_argument("--parent-revisions", help="JSON file mapping parent node_id -> revision at read time")
    parser.add_argument(
        "--rejected", help="Optional JSON array of operator-rejected candidates ({summary, reason, details?})",
    )
    parser.add_argument(
        "--override", action="append", default=[],
        help="INDEX=REASON — record why a human considers a flagged or auto_drop candidate distinct",
    )
    parser.add_argument(
        "--prompt-snapshot", action="append", default=[],
        help="File holding a full rendered generation prompt; archived in the pack and hash-verified by the engine. "
             "With exactly one snapshot, candidates lacking prompt_snapshot_hash get it filled in.",
    )
    parser.add_argument("--created-at", help="RFC3339 timestamp; defaults to now (UTC)")
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)

    out_path = Path(args.out)
    if out_path.exists():
        print(f"error: refusing to overwrite existing pack {out_path}", file=sys.stderr)
        return 2

    try:
        candidates = json.loads(Path(args.candidates).read_text(encoding="utf-8"))
        report = json.loads(Path(args.dedup_report).read_text(encoding="utf-8"))
        overrides = _parse_overrides(list(args.override))
        rejected: List[Dict[str, Any]] = []
        if args.rejected:
            rejected = json.loads(Path(args.rejected).read_text(encoding="utf-8"))
        parent_revisions: Dict[str, int] = {}
        if args.parent_revisions:
            parent_revisions = json.loads(Path(args.parent_revisions).read_text(encoding="utf-8"))
        prompt_snapshots: List[Dict[str, str]] = []
        for snapshot_file in args.prompt_snapshot:
            content = Path(snapshot_file).read_text(encoding="utf-8")
            if not content:
                print(f"error: prompt snapshot file is empty: {snapshot_file}", file=sys.stderr)
                return 2
            prompt_snapshots.append({
                "content": content,
                "hash": "sha256:" + hashlib.sha256(content.encode("utf-8")).hexdigest(),
            })
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"error: cannot load inputs: {exc}", file=sys.stderr)
        return 2

    if not isinstance(candidates, list) or not candidates or not all(isinstance(c, dict) for c in candidates):
        print("error: candidates must be a non-empty JSON array of objects", file=sys.stderr)
        return 2
    if not isinstance(rejected, list) or not all(
        isinstance(r, dict) and _is_nonempty_str(r.get("summary")) and _is_nonempty_str(r.get("reason"))
        for r in rejected
    ):
        print("error: --rejected must be a JSON array of {summary, reason, details?} objects", file=sys.stderr)
        return 2
    if not isinstance(parent_revisions, dict):
        print("error: --parent-revisions must be a JSON object mapping node_id -> revision", file=sys.stderr)
        return 2
    results = report.get("results") if isinstance(report, dict) else None
    if not isinstance(results, list) or len(results) != len(candidates):
        print("error: dedup report does not cover the candidate list (rerun dedup_check.py)", file=sys.stderr)
        return 2

    # Reports can be sorted for display. Identify each decision by content
    # and its occurrence in the original burst. The latter matters because
    # near-neighbor checks also compare against preceding candidates.
    by_input = {}
    for entry in results:
        if (not isinstance(entry, dict) or not isinstance(entry.get("candidate_hash"), str)
                or type(entry.get("candidate_index")) is not int
                or not isinstance(entry.get("nodes_hash"), str)
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", entry["nodes_hash"])):
            print("error: unbound dedup record (rerun dedup_check.py)", file=sys.stderr)
            return 2
        by_input[entry["candidate_hash"], entry["candidate_index"]] = entry
    if len({entry["nodes_hash"] for entry in results}) != 1:
        print("error: mixed dedup snapshots (rerun dedup_check.py)", file=sys.stderr)
        return 2

    snapshot_hashes = {snapshot["hash"] for snapshot in prompt_snapshots}
    kept: List[Dict[str, Any]] = []
    used_overrides: set = set()
    for index, candidate in enumerate(candidates):
        try:
            dedup_entry = by_input.get((candidate_hash(candidate), index))
        except (ValueError, OverflowError) as exc:
            print(f"error: invalid candidate: {exc}", file=sys.stderr)
            return 2
        if dedup_entry is None:
            print(f"error: candidates[{index}] changed or moved (rerun dedup_check.py)", file=sys.stderr)
            return 2
        if "dedup" in candidate:
            print(f"error: candidates[{index}] already carries a dedup record — dedup is this pipeline's job", file=sys.stderr)
            return 2
        decision = dedup_entry.get("decision")
        if decision not in DEDUP_DECISIONS:
            print(
                f"error: dedup report results[{index}] carries unknown decision {decision!r} "
                f"(known: {', '.join(DEDUP_DECISIONS)}) — refusing to fail open",
                file=sys.stderr,
            )
            return 2
        record: Dict[str, Any] = {
            "candidate_hash": dedup_entry["candidate_hash"],
            "nodes_hash": dedup_entry["nodes_hash"],
            "decision": "unique",
            "method": report.get("method", "unknown"),
        }
        for key in ("nearest_neighbor_node_id", "intra_burst_neighbor_index", "nearest_similarity"):
            if key in dedup_entry:
                record[key] = dedup_entry[key]
        summary_source = candidate.get("rationale_draft", {})
        summary = summary_source.get("title") or summary_source.get("rationale") or f"candidate {index}"
        if decision == "auto_drop" and index not in overrides:
            rejected.append({
                "details": {k: v for k, v in record.items() if k != "decision"},
                "reason": "dedup auto-drop reported; review the comparison text before excluding the idea",
                "summary": str(summary),
            })
            continue
        if decision in ("flagged", "auto_drop"):
            if index not in overrides:
                rejected.append({
                    "details": {k: v for k, v in record.items() if k != "decision"},
                    "reason": (
                        f"dedup flagged at similarity >= {report.get('flag_threshold')} and no human override "
                        "was recorded (--override INDEX=REASON)"
                    ),
                    "summary": str(summary),
                })
                continue
            record["decision"] = "flagged"
            record["override_reason"] = overrides[index]
            used_overrides.add(index)
        candidate = dict(candidate)
        candidate["dedup"] = record
        if prompt_snapshots and len(prompt_snapshots) == 1:
            provenance = candidate.get("provenance")
            if isinstance(provenance, dict) and "prompt_snapshot_hash" not in provenance:
                provenance = dict(provenance)
                provenance["prompt_snapshot_hash"] = prompt_snapshots[0]["hash"]
                candidate["provenance"] = provenance
        kept.append(candidate)

    unused_overrides = sorted(set(overrides) - used_overrides)
    if unused_overrides:
        print(
            f"error: --override given for indexes {unused_overrides} but those candidates were not dedup-flagged "
            "— an override that matches nothing is a mistake, not a no-op",
            file=sys.stderr,
        )
        return 2
    for index, candidate in enumerate(kept):
        provenance = candidate.get("provenance")
        declared = provenance.get("prompt_snapshot_hash") if isinstance(provenance, dict) else None
        if isinstance(declared, str) and declared not in snapshot_hashes:
            print(
                f"error: a kept candidate declares prompt_snapshot_hash {declared} but no --prompt-snapshot "
                "file hashes to it — the engine would refuse (prompt_snapshot_missing)",
                file=sys.stderr,
            )
            return 2

    if not kept:
        print("error: every candidate was rejected by dedup — nothing to import (the report is the record)", file=sys.stderr)
        return 2

    evidence_snapshot: Dict[str, Any] = {}
    if args.survey_artifact_ref:
        evidence_snapshot["survey_artifact_ref"] = args.survey_artifact_ref
    if args.survey_file:
        evidence_snapshot["survey_content_hash"] = sha256_file(Path(args.survey_file))
    if args.failed_approach_refs:
        evidence_snapshot["failed_approach_refs"] = list(args.failed_approach_refs)
    if parent_revisions:
        evidence_snapshot["parent_revisions"] = parent_revisions

    trigger: Dict[str, Any] = {"kind": args.trigger_kind}
    if args.trigger_artifact_ref:
        trigger["artifact_ref"] = args.trigger_artifact_ref

    created_at = args.created_at or _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    pack: Dict[str, Any] = {
        "campaign_id": args.campaign_id,
        "candidates": kept,
        "created_at": created_at,
        "evidence_snapshot": evidence_snapshot,
        "rejected_candidates": rejected,
        "trigger": trigger,
    }
    if prompt_snapshots:
        pack["prompt_snapshots"] = prompt_snapshots

    problems = validate_pack_shape(pack, parent_revisions)
    if problems:
        print("pack validation failed (engine would refuse these too):", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        return 2

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(pack, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps({
        "imported_candidates": len(kept),
        "out": str(out_path),
        "rejected_candidates": len(rejected),
    }))
    return 0


if __name__ == "__main__":
    sys.exit(run())
