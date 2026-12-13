#!/usr/bin/env python3
"""Thompson-sampling investment allocation over idea posteriors.

Read-only allocation over stored posteriors and evidence counts. The caller
sets the number of slots for this round. Resource estimates and panel
preferences are for the researcher only and have no effect on sampling,
tie-breaking or slot assignment.

Beta construction (and why)
---------------------------
Each active idea with a posterior ``{value v in [0, 1], evidence_count n >= 0}``
is given a sampling distribution::

    Beta(alpha = v * n + 1,  beta = (1 - v) * n + 1)

Read ``n`` as an equivalent sample size: the construction treats the belief as
if it came from ``n`` observations with success fraction ``v``, plus one
Laplace pseudo-count on each side. Consequences that make this the right
shape for exploration-aware allocation:

- With zero evidence (``n = 0``) the distribution degenerates to
  ``Beta(1, 1)``, the uniform distribution on [0, 1]: no evidence means no
  opinion, and the idea samples anywhere with equal density.
- The posterior mean is ``(v * n + 1) / (n + 2)``, which approaches ``v`` as
  evidence accumulates, and the variance ``mean * (1 - mean) / (n + 3)``
  shrinks like ``1 / n``: concentration grows with evidence.
- Little evidence means a wide distribution, hence high sampling variance,
  hence a real chance to out-draw a better-believed idea: exploration falls
  out of the construction instead of being bolted on.
- The density is strictly positive on the open interval (0, 1) for every
  finite ``n``, so no idea's draw probability is ever exactly zero: low
  posterior ideas keep a nonzero chance of winning a reconnaissance or even a
  deep slot. Nothing starves.

Allocation rule
---------------
One draw per eligible idea (``lifecycle_state == "admitted"``, posterior
scoped to ``scientific_merit``, ``posterior.status`` current, BOTH close-prior refs recorded
(``survey_ref`` + ``close_prior_matrix_ref``), and coverage saturated),
ranked by sampled value, descending. Incomplete literature coverage always
excludes a node from sampling. An admitted node whose data fails this re-check (possible
only in a hand-migrated store — the engine derives admitted from the data)
is listed as a hold, never sampled.
The caller supplies
``--deep-slots`` and ``--recon-slots`` (no defaults: slot counts encode real
person-time and compute capacity, which only the caller knows). The top
``deep_slots`` draws get ``deep_investment``, the next ``recon_slots`` get
``reconnaissance``, the rest ``hold``.

Ideas outside formal ranking are never sampled or given deep slots:

- ``candidate`` and ``admission_review`` ideas are appended to the tail of the
  reconnaissance list (allocation ``"reconnaissance"``, outside the slot
  budget) — the round always sends them toward their first formal posterior:
  run the admission gate and close-prior survey, build the belief graph entry,
  then compete.
- ``needs_refresh`` ideas are held unless explicitly authorized for exploratory
  reconnaissance with a provisional scientific assessment, incomplete coverage and both
  close-prior references. They can use only remaining reconnaissance slots.
- ``admission_blocked`` ideas are holds carrying the missing-evidence
  condition; the activation monitor prints the re-entry command once the
  evidence exists.

Waiting-activation ideas do not participate; they are listed in the artifact
for the activation monitor. Archived ideas are excluded entirely.

Reproducibility
---------------
``--seed`` is mandatory and recorded in the artifact. Draw order is the
lexicographic order of node ids, so the same seed, slot limits, store content and
the same ``--generated-at`` reproduce the artifact byte for byte (Python's
Mersenne Twister and ``random.betavariate`` are deterministic for a given
Python version). ``decision_id`` is an engine-convention 8-char short id
derived from campaign, seed, timestamp, method, algorithm version, both slot
limits and a digest of the normalized store. A handle collision cannot
replace an existing decision.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from nodes_store import (  # noqa: E402
    ACTIVATION_KINDS,
    ALGORITHM_VERSION,
    ALLOCATION_KINDS,
    LITERATURE_COVERAGE_STATUSES,
    METHOD_NAME,
    POSTERIOR_STATUSES,
    SHORT_ID_RE,
    StoreError,
    allocation_eligible_from_coverage,
    derive_decision_id,
    has_close_prior_refs,
    has_scientific_assessment,
    is_short_id_text,
    literature_coverage,
    load_nodes_file,
    parse_datetime,
    posterior_status,
    waiting_entry,
)

DEFAULT_ARTIFACT_DIR = "artifacts/allocations"


# ---------------------------------------------------------------------------
# Beta construction
# ---------------------------------------------------------------------------

def beta_parameters(value: float, evidence_count: int) -> Tuple[float, float]:
    """Map a stored posterior summary to Beta sampling parameters.

    ``alpha = value * n + 1`` and ``beta = (1 - value) * n + 1`` with
    ``n = evidence_count``. See the module docstring for why: Laplace
    pseudo-counts make ``n = 0`` exactly uniform, the mean tracks ``value``,
    and the concentration grows linearly with the evidence count.
    """
    if not 0.0 <= value <= 1.0:
        raise ValueError(f"posterior value must be in [0, 1], got {value!r}")
    if evidence_count < 0:
        raise ValueError(f"evidence_count must be >= 0, got {evidence_count!r}")
    alpha = value * evidence_count + 1.0
    beta = (1.0 - value) * evidence_count + 1.0
    return alpha, beta


def beta_mean(alpha: float, beta: float) -> float:
    return alpha / (alpha + beta)


# ---------------------------------------------------------------------------
# Sampling and slot assignment
# ---------------------------------------------------------------------------

def failed_audit(node: Dict[str, Any]) -> bool:
    audit = node.get("grounding_audit") or {}
    return audit.get("status") == "fail" or bool(audit.get("failures"))


def split_nodes(nodes: List[Dict[str, Any]]) -> Dict[str, List[Dict[str, Any]]]:
    """Partition store nodes by how this round treats them."""
    groups: Dict[str, List[Dict[str, Any]]] = {
        "sampled": [],        # admitted, data re-check passes -> Thompson draw
        "data_blocked": [],   # admitted, but stored data fails the re-check (hand-migrated store)
        "in_admission": [],   # candidate / admission_review -> reconnaissance tail
        "needs_refresh": [],  # posterior held that is not current guidance -> hold
        "exploratory": [],    # provisional, unsampled, remaining reconnaissance only
        "admission_blocked": [],  # missing required evidence -> hold + monitor
        "waiting": [],        # waiting_activation -> monitor queue
        "archived": [],       # excluded
    }
    for node in nodes:
        state = node["lifecycle_state"]
        if state == "archived":
            groups["archived"].append(node)
        elif state == "waiting_activation":
            groups["waiting"].append(node)
        elif state == "admission_blocked":
            groups["admission_blocked"].append(node)
        elif state in ("admission_review", "admitted", "needs_refresh") and (
            failed_audit(node)
            or (node.get("posterior") is not None and not has_scientific_assessment(node))
        ):
            groups["data_blocked"].append(node)
        elif state == "needs_refresh":
            coverage = literature_coverage(node)
            if (
                posterior_status(node) == "provisional"
                and coverage.get("status") == "coverage_incomplete"
                and coverage.get("exploratory_allocation") is True
                and has_close_prior_refs(coverage)
            ):
                groups["exploratory"].append(node)
            else:
                groups["needs_refresh"].append(node)
        elif state == "admitted":
            coverage = literature_coverage(node)
            if (
                node.get("posterior") is not None
                and posterior_status(node) == "current"
                and allocation_eligible_from_coverage(coverage)
            ):
                groups["sampled"].append(node)
            else:
                groups["data_blocked"].append(node)
        else:  # candidate / admission_review
            groups["in_admission"].append(node)
    return groups


def draw_samples(
    sampled_nodes: List[Dict[str, Any]], seed: int
) -> List[Dict[str, Any]]:
    """One Beta draw per node, in lexicographic node_id order (deterministic)."""
    rng = random.Random(seed)
    draws: List[Dict[str, Any]] = []
    for node in sorted(sampled_nodes, key=lambda n: n["node_id"]):
        if not has_scientific_assessment(node):
            raise ValueError("sampling requires posterior.assessment_scope=scientific_merit")
        posterior = node["posterior"]
        value = float(posterior["value"])
        count = int(posterior["evidence_count"])
        alpha, beta = beta_parameters(value, count)
        coverage = literature_coverage(node)
        draws.append(
            {
                "node_id": node["node_id"],
                "posterior_value": value,
                "evidence_count": count,
                "sampled_value": rng.betavariate(alpha, beta),
                "posterior_mean": beta_mean(alpha, beta),
                "posterior_status": posterior_status(node),
                "literature_coverage_status": coverage["status"],
                "exploratory_allocation": bool(coverage.get("exploratory_allocation", False)),
            }
        )
    return draws


def _draw_comment(sampled: float, mean: float) -> str:
    if sampled > mean:
        return f"sampled {sampled:.3f} above posterior mean {mean:.3f} — exploration draw"
    if sampled < mean:
        return f"sampled {sampled:.3f} below posterior mean {mean:.3f} — conservative draw"
    return f"sampled {sampled:.3f} at posterior mean {mean:.3f}"


def _held_row(
    node: Dict[str, Any],
    allocation: str,
    note: str,
) -> Dict[str, Any]:
    """A non-sampled candidate row (hold or reconnaissance tail)."""
    posterior = node.get("posterior")
    coverage = literature_coverage(node)
    has_posterior = isinstance(posterior, dict)
    return {
        "node_id": node["node_id"],
        "lifecycle_state": node["lifecycle_state"],
        "posterior_value": float(posterior["value"]) if has_posterior else None,
        "evidence_count": int(posterior["evidence_count"]) if has_posterior else None,
        "sampled_value": None,
        "posterior_status": posterior_status(node) if has_posterior else None,
        "literature_coverage_status": coverage["status"],
        "allocation_eligible": False,
        "exploratory_allocation": False,
        "allocation": allocation,
        "budget_note": note,
    }


def assign_allocations(
    draws: List[Dict[str, Any]],
    groups: Dict[str, List[Dict[str, Any]]],
    deep_slots: int,
    recon_slots: int,
) -> List[Dict[str, Any]]:
    """Rank draws and cut them into deep / reconnaissance / hold.

    Admission-pipeline nodes (candidate / admission_review) are appended after
    the sampled candidates with a fixed ``reconnaissance`` allocation; they
    never consume a deep or reconnaissance slot. Unsampled exploration can
    use spare reconnaissance capacity after the scored candidates.
    """
    if deep_slots < 0 or recon_slots < 0:
        raise ValueError("deep_slots and recon_slots must be >= 0")
    ranked = sorted(draws, key=lambda d: (-d["sampled_value"], d["node_id"]))
    candidates: List[Dict[str, Any]] = []
    for rank, draw in enumerate(ranked):
        comment = _draw_comment(draw["sampled_value"], draw["posterior_mean"])
        if rank < deep_slots:
            allocation = "deep_investment"
            note = f"deep slot {rank + 1} of {deep_slots}; {comment}"
        elif rank < deep_slots + recon_slots:
            allocation = "reconnaissance"
            note = f"reconnaissance slot {rank - deep_slots + 1} of {recon_slots}; {comment}"
        else:
            allocation = "hold"
            note = f"below slot cutoff this round; {comment}"
        candidates.append(
            {
                "node_id": draw["node_id"],
                "lifecycle_state": "admitted",
                "posterior_value": draw["posterior_value"],
                "evidence_count": draw["evidence_count"],
                "sampled_value": draw["sampled_value"],
                "posterior_status": draw["posterior_status"],
                "literature_coverage_status": draw["literature_coverage_status"],
                "allocation_eligible": True,
                "exploratory_allocation": draw["exploratory_allocation"],
                "allocation": allocation,
                "budget_note": note,
            }
        )
    remaining = max(0, recon_slots - max(0, len(ranked) - deep_slots))
    for index, node in enumerate(sorted(groups["exploratory"], key=lambda n: n["node_id"])):
        assigned = index < remaining
        note = "remaining reconnaissance slot" if assigned else "no reconnaissance capacity left"
        entry = _held_row(node, "reconnaissance" if assigned else "hold",
                          f"exploratory allocation only, outside formal ranking — {note}")
        entry["exploratory_allocation"] = True
        candidates.append(entry)
    for node in sorted(groups["data_blocked"], key=lambda n: n["node_id"]):
        coverage = literature_coverage(node)
        if failed_audit(node):
            detail = "grounding audit failed — resolve the objections before allocating resources"
        elif node.get("posterior") is None:
            detail = "stored node is admitted but carries no posterior"
        elif not has_scientific_assessment(node):
            detail = (
                "historical posterior without assessment_scope=scientific_merit. "
                "Reassess the evidence before allocation"
            )
        elif posterior_status(node) != "current":
            detail = (
                "stored node is admitted but posterior status is "
                f"{posterior_status(node) or 'missing'}"
            )
        elif not has_close_prior_refs(coverage):
            detail = (
                "stored node is admitted but the close-prior refs "
                "(survey_ref + close_prior_matrix_ref) are missing"
            )
        else:
            detail = f"stored node is admitted but literature coverage is {coverage['status']}"
        candidates.append(_held_row(
            node,
            "hold",
            f"not allocation eligible: {detail}",
        ))
    for node in sorted(groups["needs_refresh"], key=lambda n: n["node_id"]):
        candidates.append(_held_row(
            node,
            "hold",
            "not allocation eligible: needs_refresh — the stored posterior is history, not "
            "current guidance; re-run idea-posterior (close-prior review + writeback) to re-admit",
        ))
    for node in sorted(groups["admission_blocked"], key=lambda n: n["node_id"]):
        condition = node.get("activation_condition") or {}
        description = str(condition.get("description", "")).strip() or "unrecorded requirement"
        candidates.append(_held_row(
            node,
            "hold",
            f"not allocation eligible: admission_blocked — missing required evidence: {description}; "
            "produce it, then re-enter admission_review",
        ))
    for node in sorted(groups["in_admission"], key=lambda n: n["node_id"]):
        state = node["lifecycle_state"]
        if state == "admission_review":
            note = (
                "admission review in progress — finish the admission gate, close-prior survey, "
                "and posterior writeback; fixed reconnaissance (outside the slot budget)"
            )
        else:
            note = (
                "no posterior yet — run the admission gate and build the belief graph first; "
                "fixed reconnaissance (cold start, outside the slot budget)"
            )
        candidates.append(_held_row(node, "reconnaissance", note))
    return candidates


# ---------------------------------------------------------------------------
# Decision artifact
# ---------------------------------------------------------------------------

def _nodes_digest(nodes: List[Dict[str, Any]]) -> str:
    ordered = sorted(nodes, key=lambda node: node["node_id"])
    canonical = json.dumps(ordered, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def build_decision(
    campaign_id: str,
    nodes: List[Dict[str, Any]],
    seed: int,
    deep_slots: int,
    recon_slots: int,
    generated_at: str,
) -> Dict[str, Any]:
    """Assemble the full allocation_decision_v1 artifact object."""
    groups = split_nodes(nodes)
    draws = draw_samples(groups["sampled"], seed)
    candidates = assign_allocations(draws, groups, deep_slots, recon_slots)
    waiting = [waiting_entry(node) for node in sorted(groups["waiting"], key=lambda n: n["node_id"])]
    inputs = {
        "algorithm_version": ALGORITHM_VERSION,
        "deep_slots": deep_slots,
        "recon_slots": recon_slots,
        "nodes_sha256": _nodes_digest(nodes),
    }
    return {
        "decision_id": derive_decision_id(campaign_id, seed, generated_at, inputs),
        "inputs": inputs,
        "campaign_id": campaign_id,
        "generated_at": generated_at,
        "method": METHOD_NAME,
        "random_seed": seed,
        "candidates": candidates,
        "waiting_activation": waiting,
    }


# ---------------------------------------------------------------------------
# Hand-rolled artifact validation (structure pinned with the campaign store's
# allocation_decision_v1 contract; this validator is the local guard)
# ---------------------------------------------------------------------------

_TOP_KEYS = (
    "decision_id",
    "campaign_id",
    "generated_at",
    "method",
    "random_seed",
    "candidates",
    "waiting_activation",
)
_CANDIDATE_KEYS = (
    "node_id",
    "lifecycle_state",
    "posterior_value",
    "evidence_count",
    "sampled_value",
    "posterior_status",
    "literature_coverage_status",
    "allocation_eligible",
    "exploratory_allocation",
    "allocation",
    "budget_note",
)

# Lifecycle states that may appear as candidate rows. waiting_activation nodes
# go to the artifact's waiting_activation array; archived nodes are excluded.
_CANDIDATE_LIFECYCLE_STATES = (
    "candidate",
    "admission_review",
    "admitted",
    "needs_refresh",
    "admission_blocked",
)
_WAITING_KEYS = ("node_id", "activation_condition", "last_checked_at")


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def validate_allocation_decision(obj: Any) -> List[str]:
    """Return a list of problems; empty list means the artifact is valid."""
    problems: List[str] = []
    if not isinstance(obj, dict):
        return [f"artifact must be an object, got {type(obj).__name__}"]

    missing = [key for key in _TOP_KEYS if key not in obj]
    extra = [key for key in obj if key not in _TOP_KEYS and key != "inputs"]
    if missing:
        problems.append(f"missing top-level keys: {missing}")
    if extra:
        problems.append(f"unexpected top-level keys: {extra}")

    if "decision_id" in obj and not is_short_id_text(obj["decision_id"]):
        problems.append(
            f"decision_id is not an engine short id ({SHORT_ID_RE.pattern}), "
            f"got {obj['decision_id']!r}"
        )
    if "campaign_id" in obj and not is_short_id_text(obj["campaign_id"]):
        problems.append(
            f"campaign_id is not an engine short id ({SHORT_ID_RE.pattern}), "
            f"got {obj['campaign_id']!r}"
        )
    if "generated_at" in obj and parse_datetime(obj["generated_at"]) is None:
        problems.append(
            f"generated_at must be an ISO 8601 date-time string, got {obj['generated_at']!r}"
        )
    if "method" in obj and obj["method"] != METHOD_NAME:
        problems.append(f"method must be {METHOD_NAME!r}, got {obj['method']!r}")
    if "random_seed" in obj and not _is_int(obj["random_seed"]):
        problems.append(f"random_seed must be an integer, got {obj['random_seed']!r}")

    # Earlier decisions lack inputs or predate the scientific assessment gate.
    inputs = obj.get("inputs")
    if "inputs" in obj:
        if (
            not isinstance(inputs, dict)
            or set(inputs) != {"algorithm_version", "deep_slots", "recon_slots", "nodes_sha256"}
            or not _is_int(inputs["algorithm_version"]) or inputs["algorithm_version"] not in (1, ALGORITHM_VERSION)
            or any(not _is_int(inputs[k]) or inputs[k] < 0 for k in ("deep_slots", "recon_slots"))
            or not isinstance(inputs["nodes_sha256"], str)
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", inputs["nodes_sha256"])
        ):
            problems.append("invalid decision inputs (algorithm_version, slot counts or nodes_sha256)")
        elif not problems and obj["decision_id"] != derive_decision_id(
            obj["campaign_id"], obj["random_seed"], obj["generated_at"], inputs
        ):
            problems.append("decision_id does not match inputs")

    candidates = obj.get("candidates")
    if "candidates" in obj:
        if not isinstance(candidates, list):
            problems.append(f"candidates must be a list, got {type(candidates).__name__}")
        else:
            for index, entry in enumerate(candidates):
                problems.extend(_validate_candidate(index, entry))
            if not problems and inputs:
                budgeted = [e["allocation"] for e in candidates
                            if e["allocation_eligible"] or e["exploratory_allocation"]]
                if (budgeted.count("deep_investment") > inputs["deep_slots"]
                        or budgeted.count("reconnaissance") > inputs["recon_slots"]):
                    problems.append("allocations exceed input slot counts")

    waiting = obj.get("waiting_activation")
    if "waiting_activation" in obj:
        if not isinstance(waiting, list):
            problems.append(
                f"waiting_activation must be a list, got {type(waiting).__name__}"
            )
        else:
            for index, entry in enumerate(waiting):
                problems.extend(_validate_waiting(index, entry))
    return problems


def _validate_candidate(index: int, entry: Any) -> List[str]:
    prefix = f"candidates[{index}]"
    problems: List[str] = []
    if not isinstance(entry, dict):
        return [f"{prefix} must be an object, got {type(entry).__name__}"]
    missing = [key for key in _CANDIDATE_KEYS if key not in entry]
    extra = [key for key in entry if key not in _CANDIDATE_KEYS]
    if missing:
        problems.append(f"{prefix} missing keys: {missing}")
    if extra:
        problems.append(f"{prefix} unexpected keys: {extra}")
    if missing:
        return problems

    if not is_short_id_text(entry["node_id"]):
        problems.append(
            f"{prefix}.node_id is not an engine short id ({SHORT_ID_RE.pattern}), "
            f"got {entry['node_id']!r}"
        )
    if entry["lifecycle_state"] not in _CANDIDATE_LIFECYCLE_STATES:
        problems.append(
            f"{prefix}.lifecycle_state must be one of {list(_CANDIDATE_LIFECYCLE_STATES)}, "
            f"got {entry['lifecycle_state']!r}"
        )
    if entry["allocation"] not in ALLOCATION_KINDS:
        problems.append(
            f"{prefix}.allocation must be one of {list(ALLOCATION_KINDS)}, "
            f"got {entry['allocation']!r}"
        )
    if entry["literature_coverage_status"] not in LITERATURE_COVERAGE_STATUSES:
        problems.append(
            f"{prefix}.literature_coverage_status must be one of {list(LITERATURE_COVERAGE_STATUSES)}, "
            f"got {entry['literature_coverage_status']!r}"
        )
    if not isinstance(entry["allocation_eligible"], bool):
        problems.append(f"{prefix}.allocation_eligible must be a boolean")
    if not isinstance(entry["exploratory_allocation"], bool):
        problems.append(f"{prefix}.exploratory_allocation must be a boolean")
    if entry["posterior_status"] is not None and entry["posterior_status"] not in POSTERIOR_STATUSES:
        problems.append(
            f"{prefix}.posterior_status must be null or one of {list(POSTERIOR_STATUSES)}, "
            f"got {entry['posterior_status']!r}"
        )
    if entry["allocation_eligible"] is True and entry["posterior_status"] != "current":
        problems.append(f"{prefix}: allocation_eligible requires posterior_status=current")
    if entry["literature_coverage_status"] == "coverage_incomplete" and entry["allocation_eligible"] is True:
        problems.append(
            f"{prefix}: coverage_incomplete cannot be allocation_eligible even with exploratory_allocation"
        )
    if entry["literature_coverage_status"] == "metadata_only" and entry["allocation_eligible"] is True:
        problems.append(f"{prefix}: metadata_only literature coverage cannot be allocation_eligible")
    if not isinstance(entry["budget_note"], str) or not entry["budget_note"].strip():
        problems.append(f"{prefix}.budget_note must be a non-empty string")

    state = entry["lifecycle_state"]
    value, count, sampled = (
        entry["posterior_value"], entry["evidence_count"], entry["sampled_value"],
    )
    if (value is None) != (count is None):
        problems.append(
            f"{prefix}: posterior_value and evidence_count must be both null or both "
            f"present, got ({value!r}, {count!r})"
        )
    if value is not None and (not _is_number(value) or not (0.0 <= float(value) <= 1.0)):
        problems.append(f"{prefix}.posterior_value must be a number in [0, 1], got {value!r}")
    if count is not None and (not _is_int(count) or count < 0):
        problems.append(f"{prefix}.evidence_count must be an integer >= 0, got {count!r}")
    if value is None and entry.get("posterior_status") is not None:
        problems.append(f"{prefix}: posterior_status must be null without posterior data")
    if entry["exploratory_allocation"] is True and (
        state != "needs_refresh" or entry["posterior_status"] != "provisional"
        or entry["literature_coverage_status"] != "coverage_incomplete"
        or sampled is not None or entry["allocation_eligible"] is not False
        or entry["allocation"] not in ("hold", "reconnaissance")
    ):
        problems.append(f"{prefix}: exploratory_allocation requires unsampled provisional "
                        "needs_refresh and coverage_incomplete, reconnaissance or hold only")

    if sampled is not None:
        # Sampled row: only an admitted node with current posterior is drawn.
        if state != "admitted":
            problems.append(
                f"{prefix}: only admitted nodes may carry a sampled_value, got "
                f"lifecycle_state {state!r}"
            )
        if value is None:
            problems.append(f"{prefix}: a sampled candidate must carry posterior data")
        if entry.get("allocation_eligible") is not True:
            problems.append(f"{prefix}: sampled candidates must have allocation_eligible=true")
        if entry.get("posterior_status") != "current":
            problems.append(f"{prefix}: sampled candidates must have posterior_status=current")
        if not _is_number(sampled) or not (0.0 <= float(sampled) <= 1.0):
            problems.append(f"{prefix}.sampled_value must be a number in [0, 1], got {sampled!r}")
    else:
        # Non-sampled row: never allocation eligible; allocation depends on state.
        if entry.get("allocation_eligible") is not False:
            problems.append(f"{prefix}: non-sampled candidates must have allocation_eligible=false")
        if state in ("candidate", "admission_review"):
            allowed = ("reconnaissance", "hold") if state == "admission_review" else ("reconnaissance",)
            if entry.get("allocation") not in allowed:
                problems.append(f"{prefix}: {state} rows in the admission pipeline allow {allowed}")
            if state == "candidate" and value is not None:
                problems.append(f"{prefix}: a candidate row must not carry posterior data")
        elif state in ("admitted", "needs_refresh", "admission_blocked"):
            if entry["allocation"] != "hold" and entry["exploratory_allocation"] is not True:
                problems.append(
                    f"{prefix}: a non-sampled {state} row must have allocation 'hold', "
                    f"got {entry.get('allocation')!r}"
                )
            if state == "needs_refresh" and value is None:
                problems.append(
                    f"{prefix}: a needs_refresh row should carry its historical posterior data"
                )
    return problems


def _validate_waiting(index: int, entry: Any) -> List[str]:
    prefix = f"waiting_activation[{index}]"
    problems: List[str] = []
    if not isinstance(entry, dict):
        return [f"{prefix} must be an object, got {type(entry).__name__}"]
    missing = [key for key in _WAITING_KEYS if key not in entry]
    extra = [key for key in entry if key not in _WAITING_KEYS]
    if missing:
        problems.append(f"{prefix} missing keys: {missing}")
    if extra:
        problems.append(f"{prefix} unexpected keys: {extra}")
    if missing:
        return problems

    if not is_short_id_text(entry["node_id"]):
        problems.append(
            f"{prefix}.node_id is not an engine short id ({SHORT_ID_RE.pattern}), "
            f"got {entry['node_id']!r}"
        )
    condition = entry["activation_condition"]
    if not isinstance(condition, dict):
        problems.append(f"{prefix}.activation_condition must be an object")
    else:
        if condition.get("kind") not in ACTIVATION_KINDS:
            problems.append(
                f"{prefix}.activation_condition.kind must be one of "
                f"{list(ACTIVATION_KINDS)}, got {condition.get('kind')!r}"
            )
        description = condition.get("description")
        if not isinstance(description, str) or not description.strip():
            problems.append(
                f"{prefix}.activation_condition.description must be a non-empty string"
            )
        if not isinstance(condition.get("satisfied"), bool):
            problems.append(
                f"{prefix}.activation_condition.satisfied must be a boolean, "
                f"got {condition.get('satisfied')!r}"
            )
    checked = entry["last_checked_at"]
    if checked is not None and parse_datetime(checked) is None:
        problems.append(
            f"{prefix}.last_checked_at must be null or an ISO 8601 date-time string, "
            f"got {checked!r}"
        )
    return problems


# ---------------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------------

def render_summary(
    decision: Dict[str, Any], deep_slots: int, recon_slots: int
) -> str:
    lines: List[str] = []
    lines.append(f"THOMPSON SAMPLING ALLOCATION — campaign {decision['campaign_id']}")
    lines.append(
        f"seed={decision['random_seed']} deep_slots={deep_slots} recon_slots={recon_slots} "
        f"generated_at={decision['generated_at']}"
    )
    lines.append(f"decision_id={decision['decision_id']}")
    by_allocation: Dict[str, List[Dict[str, Any]]] = {kind: [] for kind in ALLOCATION_KINDS}
    for entry in decision["candidates"]:
        by_allocation[entry["allocation"]].append(entry)

    def _fmt(entry: Dict[str, Any]) -> str:
        state = f"state={entry['lifecycle_state']}"
        if entry["sampled_value"] is None:
            coverage = f"coverage={entry['literature_coverage_status']}"
            if entry["posterior_value"] is None:
                return f"  {entry['node_id']:<24} (no posterior)          {state} {coverage} posterior_status=n/a eligible=false  {entry['budget_note']}"
            return (
                f"  {entry['node_id']:<24} posterior {entry['posterior_value']:.3f} "
                f"(n={entry['evidence_count']:>3}) sampled n/a    "
                f"{state} {coverage} posterior_status={entry['posterior_status']} eligible=false  {entry['budget_note']}"
            )
        coverage = f"coverage={entry['literature_coverage_status']}"
        eligible = f"eligible={str(entry['allocation_eligible']).lower()}"
        return (
            f"  {entry['node_id']:<24} posterior {entry['posterior_value']:.3f} "
            f"(n={entry['evidence_count']:>3}) sampled {entry['sampled_value']:.3f}  "
            f"{coverage} posterior_status={entry['posterior_status']} {eligible}  {entry['budget_note']}"
        )

    lines.append("")
    lines.append(f"DEEP INVESTMENT ({len(by_allocation['deep_investment'])})")
    lines.extend(_fmt(entry) for entry in by_allocation["deep_investment"])
    lines.append("")
    lines.append(f"RECONNAISSANCE ({len(by_allocation['reconnaissance'])})")
    lines.extend(_fmt(entry) for entry in by_allocation["reconnaissance"])
    lines.append("")
    lines.append(f"HOLD ({len(by_allocation['hold'])})")
    lines.extend(_fmt(entry) for entry in by_allocation["hold"])
    lines.append("")
    waiting = decision["waiting_activation"]
    lines.append(
        f"WAITING ACTIVATION ({len(waiting)}) — not allocated; "
        f"run activation_monitor.py for check guidance"
    )
    for entry in waiting:
        condition = entry["activation_condition"]
        lines.append(
            f"  {entry['node_id']:<24} {condition['kind']:<24} "
            f"satisfied={str(condition['satisfied']).lower()}"
        )
    return "\n".join(lines)


def write_artifact(decision: Dict[str, Any], artifact_dir: str) -> Path:
    """Publish a complete file only if absent. Byte-identical replays are safe."""
    if "inputs" not in decision:
        raise ValueError("historical decisions missing inputs are read-only")
    problems = validate_allocation_decision(decision)
    if problems:
        raise ValueError("invalid allocation decision: " + "; ".join(problems))
    if decision["inputs"]["algorithm_version"] != ALGORITHM_VERSION:
        raise ValueError("historical allocation versions are read-only")
    directory = Path(artifact_dir)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"allocation-{decision['decision_id']}.json"
    data = (json.dumps(decision, indent=2, sort_keys=True) + "\n").encode("utf-8")
    temporary = tempfile.NamedTemporaryFile(dir=directory, suffix=".tmp", delete=False)
    try:
        with temporary:
            temporary.write(data)
            temporary.flush()
            os.fsync(temporary.fileno())
        # A same-directory hard link is atomic and cannot replace a concurrent winner.
        try:
            os.link(temporary.name, path)
        except FileExistsError:
            if path.is_symlink() or not path.is_file() or path.read_bytes() != data:
                raise FileExistsError(f"refusing to overwrite existing decision {path}") from None
    finally:
        Path(temporary.name).unlink(missing_ok=True)
    return path


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Thompson-sampling investment allocation over idea posteriors."
    )
    parser.add_argument("--nodes", required=True, help="path to nodes_latest.json")
    parser.add_argument("--seed", required=True, type=int, help="random seed (recorded)")
    parser.add_argument(
        "--deep-slots", required=True, type=int,
        help="number of deep-investment slots this round (caller-decided, no default)",
    )
    parser.add_argument(
        "--recon-slots", required=True, type=int,
        help="number of reconnaissance slots this round (caller-decided, no default)",
    )
    parser.add_argument(
        "--campaign-id", default=None,
        help=(
            "campaign short id (8-char engine convention; required if nodes file "
            "has no campaign_id; must match if both)"
        ),
    )
    parser.add_argument(
        "--artifact-dir", default=DEFAULT_ARTIFACT_DIR,
        help=f"directory for the decision artifact (default: {DEFAULT_ARTIFACT_DIR})",
    )
    parser.add_argument(
        "--generated-at", default=None,
        help="override the generated_at timestamp (ISO 8601; for reproducible reruns)",
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="print the summary, write nothing"
    )
    args = parser.parse_args(argv)

    if args.deep_slots < 0 or args.recon_slots < 0:
        print("error: --deep-slots and --recon-slots must be >= 0", file=sys.stderr)
        return 2

    generated_at = args.generated_at
    if generated_at is not None and parse_datetime(generated_at) is None:
        print(
            f"error: --generated-at is not a valid ISO 8601 date-time: {generated_at!r}",
            file=sys.stderr,
        )
        return 2
    if generated_at is None:
        generated_at = _utc_now_iso()

    try:
        campaign_id, nodes = load_nodes_file(args.nodes, args.campaign_id)
    except StoreError as exc:
        print("error: nodes file failed validation:", file=sys.stderr)
        for problem in exc.problems:
            print(f"  - {problem}", file=sys.stderr)
        return 2

    decision = build_decision(
        campaign_id, nodes, args.seed, args.deep_slots, args.recon_slots, generated_at
    )

    try:
        if args.dry_run:
            problems = validate_allocation_decision(decision)
            if problems:
                raise ValueError("invalid allocation decision: " + "; ".join(problems))
        else:
            path = write_artifact(decision, args.artifact_dir)
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    print(render_summary(decision, args.deep_slots, args.recon_slots))
    if args.dry_run:
        target = Path(args.artifact_dir) / f"allocation-{decision['decision_id']}.json"
        print(f"\n[dry-run] artifact not written; would write {target}")
        return 0
    print(f"\nartifact: {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
