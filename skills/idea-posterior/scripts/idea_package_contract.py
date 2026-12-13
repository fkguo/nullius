#!/usr/bin/env python3
"""Shared package-contract checks for idea-posterior Gaia packages.

Gaia 0.5.0a4 does not include ``knowledges[*].exported`` in its own
``ir_hash``. Idea-posterior therefore binds references to the exact compiled
``ir.json`` bytes and separately enforces the public-root contract encoded in
those bytes. Keeping both operations here prevents extractors, renderers, and
writeback from inventing subtly different notions of package state.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import unicodedata


ANCHOR_MARKER = re.compile(r"(?:^|(?<=[\s.;,。；，]))anchor\s*[:：]", re.IGNORECASE)
READER_REASONING_RE = re.compile(r"^\s*reader_reasoning\s*[:：]\s*", re.IGNORECASE)
GAIA_IR_HASH_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
FAMILY_MARKER = re.compile(r"\b(?i:evidence_family)\s*[:：]")
MODEL_MARKER = re.compile(r"\b(?i:correlation_model)\s*[:：]")
EVIDENCE_FAMILY_RE = re.compile(
    FAMILY_MARKER.pattern + r"\s*([a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?)\s*[;；]"
)
CORRELATION_MODEL_RE = re.compile(
    MODEL_MARKER.pattern + r"\s*(single)\s*[;；]"
)
RESOLUTION_MARKER = re.compile(r"\bresolution_evidence\s*[:：]", re.IGNORECASE)
RESOLUTION_EVIDENCE_RE = re.compile(
    RESOLUTION_MARKER.pattern + r"\s*"
    r"(?:mechanism|discriminating_test|demonstrated_partial_resolution)(?=$|[\s.;,。；，])[.。]?",
    re.IGNORECASE,
)
SCIENTIFIC_CRITERIA = (
    "mechanism_insight",
    "novelty",
    "generality",
    "new_applications",
    "tension_resolution",
    "testability",
)
REQUIRED_REASONING_LABELS = ("worth", *SCIENTIFIC_CRITERIA)
HISTORICAL_REASONING_LABELS = (
    "worth",
    "tension_resolution",
    "downstream_reach",
    "mechanism_insight",
    "testability_timing",
    "verification_cost",
)
HISTORICAL_NOTICE = (
    "Historical assessment. Its criteria included resources or timing. "
    "Reassess the scientific evidence before using it for ranking."
)
# Named resource fields have a defined meaning in the card or in earlier
# graphs. This check does not infer the meaning of arbitrary research prose.
RESOURCE_FIELDS = frozenset({
    "verification_cost", "testability_timing", "minimal_compute_plan",
    "estimated_difficulty", "estimate_confidence", "estimated_compute_hours_log10",
    "required_infrastructure", "verification_budget", "verification_time",
})
RESOURCE_IDENTIFIER = re.compile(
    r"\b(?:" + "|".join(sorted(RESOURCE_FIELDS)) + r")\b", re.IGNORECASE
)
STOCK_REASONING_CONTENT = frozenset(
    {
        "The idea would make a substantive scientific contribution.",
        "The idea resolves a significant open question or exposes a faulty premise.",
        "The conclusion holds across distinct settings.",
        "The idea yields a result absent from the closest prior work.",
        "The idea enables a specific new application.",
        "The prediction distinguishes the idea from a competing explanation.",
        "The idea merits sustained verification effort.",
        "The idea resolves an anchored open tension.",
        "The idea's results feed an anchored chain of downstream problems.",
        "The idea supplies a new, testable mechanistic understanding.",
        "The idea is testable within an open verification window.",
        "A bounded next check or executed first check is recorded.",
        "A bounded, decisive first check of the idea exists.",
    }
)


def compiled_ir_pin(ir_bytes: bytes) -> str:
    """Return the content pin for the exact compiled IR artifact."""
    return "sha256:" + hashlib.sha256(ir_bytes).hexdigest()


def load_compiled_ir(ir_bytes: bytes) -> dict:
    """Decode a compiled IR object with a stable, caller-friendly error."""
    try:
        ir = json.loads(ir_bytes)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"compiled ir.json is not valid UTF-8 JSON: {exc}") from exc
    if not isinstance(ir, dict):
        raise ValueError("compiled ir.json is not a JSON object")
    if GAIA_IR_HASH_RE.fullmatch(str(ir.get("ir_hash") or "")) is None:
        raise ValueError(
            "compiled ir.json has no canonical Gaia ir_hash "
            "(expected sha256:<64 lowercase hex>); exact-byte package pinning "
            "supplements this compiled-IR marker rather than replacing it"
        )
    return ir


def compiled_knowledge_map(ir: dict) -> dict[str, dict]:
    """Return the compiled knowledge table after fail-closed id validation."""
    knowledges = ir.get("knowledges")
    if not isinstance(knowledges, list):
        raise ValueError("compiled ir.json has no knowledges list")
    result: dict[str, dict] = {}
    for index, item in enumerate(knowledges):
        if not isinstance(item, dict):
            raise ValueError(f"compiled knowledge[{index}] is not an object")
        knowledge_id = item.get("id")
        if not isinstance(knowledge_id, str) or not knowledge_id:
            raise ValueError(
                f"compiled knowledge[{index}] id must be a non-empty string"
            )
        if knowledge_id in result:
            raise ValueError(f"duplicate compiled knowledge id {knowledge_id!r}")
        result[knowledge_id] = item
    return result


def checked_beliefs(
    beliefs: dict, root_label: str, *, root_id: str | None = None, ir_hash: str | None = None,
    historical_display: bool = False,
) -> tuple[float, dict[str, float]]:
    """Use one unambiguous belief table for extraction and both readers."""
    entries = beliefs.get("beliefs") if isinstance(beliefs, dict) else None
    if not isinstance(entries, list) or any(not isinstance(row, dict) for row in entries):
        raise ValueError("beliefs.json must contain a list of belief records")
    if ir_hash is not None and "ir_hash" in beliefs and beliefs["ir_hash"] != ir_hash:
        raise ValueError("beliefs.json refers to a different ir_hash")
    matches = [row for row in entries if row.get("label") == root_label]
    if historical_display and not matches and root_id is not None:
        # The historical reader keyed the table by ID alone. Retain access
        # when labels are absent but never override a conflicting label.
        matches = [row for row in entries if row.get("knowledge_id") == root_id
                   and row.get("label") is None]
        if len(matches) > 1:
            raise ValueError(f"duplicate knowledge_id {root_id!r} in beliefs.json")
    if len(matches) != 1:
        labels = sorted({str(row["label"]) for row in entries if row.get("label")})
        raise ValueError(
            f"expected exactly one belief labelled {root_label!r}, found "
            f"{len(matches)}. Labels present: {labels!r}. The top-level claim "
            f"must be bound to a module variable named {root_label!r}."
        )
    root = matches[0]
    if root_id is not None and root.get("knowledge_id") != root_id:
        raise ValueError("root knowledge_id in beliefs.json does not match the exported graph root")
    seen: set[str] = set()
    values: dict[str, float] = {}
    for row in entries:
        kid = row.get("knowledge_id")
        if not isinstance(kid, str) or not kid.strip():
            raise ValueError("beliefs.json requires a non-empty knowledge_id per record")
        if kid in seen:
            raise ValueError(f"duplicate knowledge_id {kid!r} in beliefs.json")
        seen.add(kid)
        value = row.get("belief")
        if value is None and row is not root:
            continue
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 1:
            raise ValueError(f"belief for {kid!r} is not in [0, 1]: {value!r}")
        values[kid] = float(value) or 0.0
    return values[root["knowledge_id"]], values


def require_unique_exported_root(ir: dict, root_label: str = "worth") -> dict:
    """Require ``root_label`` to be the package's sole exported conclusion."""
    knowledges = ir.get("knowledges")
    if not isinstance(knowledges, list):
        raise ValueError("compiled ir.json has no knowledges list")
    exported = [
        item
        for item in knowledges
        if isinstance(item, dict) and item.get("exported") is True
    ]
    roots = [item for item in exported if item.get("label") == root_label]
    if (
        len(exported) == 1
        and len(roots) == 1
        and roots[0].get("type") == "claim"
    ):
        return roots[0]

    labels = [
        str(item.get("label") or item.get("id") or "(unlabelled)")
        for item in exported
    ]
    expected = f'__all__ = ["{root_label}"]'
    raise ValueError(
        "idea-posterior package contract violation: expected exactly one "
        f"exported conclusion labelled {root_label!r}, but found exported "
        f"nodes {labels!r}. Migrate the package module to {expected}, then "
        "re-run run_infer_and_extract.py to recompile, infer, render, and "
        "issue a fresh package reference"
    )


def _require_claims(knowledges: dict[str, dict], labels: tuple[str, ...]) -> None:
    """Reject missing, empty, or unchanged scaffold reasoning claims.

    Criterion labels define the comparison axes. Their claim contents must
    instead state the idea-specific proposition being assessed; repeating an
    axis definition gives a reader no account of what the evidence bears on.
    """
    by_label: dict[str, list[dict]] = {label: [] for label in labels}
    for item in knowledges.values():
        label = item.get("label")
        if isinstance(label, str) and label in by_label:
            by_label[label].append(item)

    for label, items in by_label.items():
        if len(items) != 1:
            raise ValueError(
                "idea-posterior package contract violation: expected exactly "
                f"one reasoning claim labelled {label!r}, found {len(items)}"
            )
        item = items[0]
        if item.get("type") != "claim" or not isinstance(item.get("content"), str):
            raise ValueError(f"reasoning claim {label!r} must be a claim with text")
        content = item["content"].strip()
        if not content:
            raise ValueError(
                "idea-posterior package contract violation: reasoning claim "
                f"{label!r} is empty"
            )
        if " ".join(content.split()) in STOCK_REASONING_CONTENT:
            raise ValueError(
                "idea-posterior package contract violation: reasoning claim "
                f"{label!r} still uses the scaffold's generic axis text. "
                "Replace it with the idea-specific research proposition that "
                "the recorded evidence raises or lowers"
            )


def resource_field(value: object) -> str | None:
    """Recognize identifiers, including qualified names and display titles."""
    if not isinstance(value, str):
        return None
    if match := RESOURCE_IDENTIFIER.search(value):
        return match.group().casefold()
    name = re.sub(r"[\s-]+", "_", value.strip().casefold().split("::")[-1])
    return name if name in RESOURCE_FIELDS else None


def require_scientific_inputs(knowledges: dict[str, dict]) -> None:
    """Exclude known planning fields even on indirect or unlabelled edges."""
    for kid, item in knowledges.items():
        meta = item.get("metadata") or {}
        if not isinstance(meta, dict):
            raise ValueError(f"invalid metadata on knowledge {kid!r}")
        supports = meta.get("supported_by") or []
        if not isinstance(supports, list):
            raise ValueError(f"invalid supported_by on knowledge {kid!r}")
        anchors = [support.get("rationale") for support in supports
                   if isinstance(support, dict)]
        for value in (kid, item.get("label"), item.get("title"), meta.get("title"),
                      item.get("content"), *anchors, *item.keys(), *meta.keys()):
            field = resource_field(value)
            if field:
                raise ValueError(
                    f"{field} is for researchers' planning only. Keep the original "
                    "graph as history and use a separate scientific assessment"
                )
        if (meta.get("reader_role") == "criterion"
                and item.get("label") not in SCIENTIFIC_CRITERIA):
            raise ValueError(f"undeclared scientific criterion {kid!r}")


def require_idea_specific_reasoning_claims(ir: dict) -> None:
    """Only scientific criteria may support a fresh assessment."""
    knowledges = compiled_knowledge_map(ir)
    require_scientific_inputs(knowledges)
    _require_claims(knowledges, REQUIRED_REASONING_LABELS)
    _require_scientific_root(ir, knowledges)


def _require_scientific_root(ir: dict, knowledges: dict[str, dict]) -> None:
    """Exclude influences on worth outside the six scientific hypotheses."""
    # Gaia stores infer(evidence, hypothesis=worth) as worth -> evidence.
    # An extra observed fact or an arbitrary seventh criterion must not
    # bypass the declared axes by updating worth directly.
    root = require_unique_exported_root(ir)
    meta = root.get("metadata") or {}
    if any(isinstance(item, dict) and item.get("pattern") == "observation"
           for item in meta.get("supported_by") or []):
        raise ValueError("worth cannot be an observation")
    if meta.get("prior") is not None or root.get("prior") is not None:
        raise ValueError("worth cannot have a registered prior")
    for edge in ir.get("strategies") or []:
        if not isinstance(edge, dict):
            continue
        premises = edge.get("premises") or []
        if edge.get("conclusion") == root["id"]:
            raise ValueError("worth cannot be evidence or a compiled strategy conclusion")
        if (isinstance(premises, list) and root["id"] in premises
                and (edge.get("type") != "infer" or premises != [root["id"]])):
            raise ValueError("worth must be the sole hypothesis of an infer step")
        for step in edge.get("steps") or []:
            if isinstance(step, dict) and resource_field(step.get("reasoning")):
                raise ValueError("planning fields cannot justify scientific likelihoods")
        if edge.get("premises") == [root["id"]]:
            source = edge.get("conclusion")
            if (not isinstance(source, str)
                    or knowledges.get(source, {}).get("label") not in SCIENTIFIC_CRITERIA):
                raise ValueError("only a declared scientific criterion may update worth")


def check_display_claims(ir: dict) -> str:
    """Validate the existing display shape without issuing a fresh score."""
    knowledges = compiled_knowledge_map(ir)
    labels = {item.get("label") for item in knowledges.values()
              if isinstance(item.get("label"), str)}
    if (set(HISTORICAL_REASONING_LABELS) <= labels
            and not labels.intersection(set(SCIENTIFIC_CRITERIA) - set(HISTORICAL_REASONING_LABELS))):
        _require_claims(knowledges, HISTORICAL_REASONING_LABELS)
        return HISTORICAL_NOTICE
    require_idea_specific_reasoning_claims(ir)
    return ""


def unassessed_criteria(records: dict[str, dict]) -> list[str]:
    """Axes with no informative observation path to the scientific root."""
    assessed = {record.get("criterion") for record in records.values()}
    return [label for label in SCIENTIFIC_CRITERIA if label not in assessed]


def split_rationale(text: str) -> tuple[str, str]:
    """Share one boundary for authored prose and the final, verbatim reference."""
    parts = ANCHOR_MARKER.split(text)
    if len(parts) != 2 or len(parts[1].strip().splitlines()) != 1:
        return text.strip(), ""
    return parts[0].strip(), parts[1].strip()


def has_resolution_evidence_clause(text: str) -> bool:
    prose, anchor = split_rationale(text)
    return bool(anchor and len(RESOLUTION_MARKER.findall(prose)) == 1
                and RESOLUTION_EVIDENCE_RE.search(prose))


def has_reader_reasoning(text: str) -> bool:
    prose, anchor = split_rationale(text)
    return bool(anchor and READER_REASONING_RE.match(prose)
                and any(c.isalnum() for c in reader_rationale_text(prose)))


def require_authored_infer_rationales(ir: dict) -> None:
    """Require an explicit authored-reasoning sentinel on every infer edge.

    The sentinel is structural: it records that the author supplied the
    evidence-to-hypothesis explanation. It deliberately does not match or
    forbid any criterion sentence in natural language.
    """
    for index, strategy in enumerate(ir.get("strategies") or []):
        if not isinstance(strategy, dict) or strategy.get("type") != "infer":
            continue
        rationale = " ".join(
            str(step.get("reasoning") or "").strip()
            for step in strategy.get("steps") or []
            if isinstance(step, dict) and str(step.get("reasoning") or "").strip()
        )
        if not has_reader_reasoning(rationale):
            strategy_id = strategy.get("strategy_id") or f"infer[{index}]"
            raise ValueError(
                "idea-posterior package contract violation: infer strategy "
                f"{strategy_id!r} has no explicit authored reader reasoning. "
                "Migrate its literal rationale to "
                "'reader_reasoning: <why the evidence changes the hypothesis> "
                "anchor: <source>', then re-run run_infer_and_extract.py"
            )


def reader_rationale_text(text: str) -> str:
    """Remove contract sentinels while preserving authored reader prose."""
    cleaned = READER_REASONING_RE.sub("", text, count=1)
    cleaned = RESOLUTION_EVIDENCE_RE.sub(" ", cleaned)
    cleaned = re.sub(r"\s+([,.;:])", r"\1", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def parse_evidence_family_rationale(rationale: str) -> tuple[str, str]:
    """Parse the explicit evidence-family and correlation declarations."""
    before_anchor, _ = split_rationale(rationale)
    family_declarations = FAMILY_MARKER.findall(before_anchor)
    model_declarations = MODEL_MARKER.findall(before_anchor)
    families = EVIDENCE_FAMILY_RE.findall(before_anchor)
    models = CORRELATION_MODEL_RE.findall(before_anchor)
    if (
        len(family_declarations) != 1
        or len(model_declarations) != 1
        or len(families) != 1
        or len(models) != 1
    ):
        raise ValueError(
            "every observe rationale must declare exactly one "
            "'evidence_family: <stable-token>' and exactly one "
            "'correlation_model: single' before its anchor. Gaia 0.5.0a4 "
            "does not encode a joint likelihood for correlated observations; "
            "collapse a correlated family into one composite observation"
        )
    return families[0], models[0]


def observation_rationale_parts(rationale: str) -> tuple[str, str, str, str]:
    """Split an observation rationale into accounting, context, and anchor.

    Contract sentinels remain available for deterministic audits but are not
    part of the reader-facing physical explanation.
    """
    family, model = parse_evidence_family_rationale(rationale)
    before_anchor, anchor = split_rationale(rationale)
    if not anchor:
        raise ValueError(
            "every observe rationale must end with a non-empty anchor: clause"
        )
    context = EVIDENCE_FAMILY_RE.sub("", before_anchor, count=1)
    context = CORRELATION_MODEL_RE.sub("", context, count=1).strip(" ;")
    return family, model, context, anchor


def has_domains_clause(text: str) -> bool:
    """Count distinct names in one pre-anchor clause, excluding later prose."""
    before_anchor, _ = split_rationale(text)
    clauses = re.split(r"\bdomains\s*[:：]", before_anchor, flags=re.IGNORECASE)
    if len(clauses) != 2:
        return False
    clause = unicodedata.normalize("NFKC", clauses[1]).casefold()
    names = re.split(r"[.?!](?=\s|$)|[。\n]", clause, maxsplit=1)[0]
    distinct = {
        " ".join(entry.strip(" \t.,:").split())
        for entry in re.split(r"[;；|]", names)
        if any(char.isalnum() for char in entry)
    }
    return len(distinct) >= 3


def audit_evidence_families(ir: dict, root_label: str = "worth") -> dict[str, dict]:
    """Count only scientific inputs when assessing a graph for a decision."""
    knowledges = compiled_knowledge_map(ir)
    require_scientific_inputs(knowledges)
    _require_scientific_root(ir, knowledges)
    records = display_evidence_families(ir, root_label)
    # Also check the compiled likelihoods. A writeback may be issued without
    # the authoring scan, and a historical graph must remain displayable.
    for edge in ir.get("strategies") or []:
        if (isinstance(edge, dict) and edge.get("type") == "infer"
                and edge.get("conditional_probabilities") == [0.03, 0.9]
                and knowledges[edge["premises"][0]].get("label") == "generality"):
            rationale = " ".join(str(step.get("reasoning") or "")
                                 for step in edge.get("steps") or [] if isinstance(step, dict))
            if not has_domains_clause(rationale):
                raise ValueError("strong generality requires three distinct names in domains: before anchor:")
    return records


def display_evidence_families(ir: dict, root_label: str = "worth") -> dict[str, dict]:
    """Fail closed on duplicated independent votes from one evidence family.

    Gaia 0.5.0a4's ``infer`` surface multiplies separate likelihood factors;
    merely routing correlated observations through one latent claim does not
    encode their joint distribution. Consequently, at most one observation
    from a family may have a likelihood-bearing path to the exported root, and
    that observation may have only one such path. Correlated material must be
    collapsed into one composite observation with one authored likelihood.
    Repeated family labels are tolerated only on disconnected source notes
    that cannot change the exported posterior.
    """
    root = require_unique_exported_root(ir, root_label)
    root_id = str(root.get("id"))
    knowledges = compiled_knowledge_map(ir)
    outgoing: dict[str, list[tuple[str, bool]]] = {kid: [] for kid in knowledges}
    for strategy in ir.get("strategies") or []:
        if not isinstance(strategy, dict) or strategy.get("type") != "infer":
            continue
        premises = strategy.get("premises") or []
        conclusion = strategy.get("conclusion")
        probabilities = strategy.get("conditional_probabilities") or []
        if (
            len(premises) != 1
            or len(probabilities) != 2
            or any(
                isinstance(value, bool)
                or not isinstance(value, (int, float))
                or not math.isfinite(float(value))
                or not 0.0 <= float(value) <= 1.0
                for value in probabilities
            )
            or not isinstance(conclusion, str)
            or not isinstance(premises[0], str)
            or conclusion not in knowledges
            or premises[0] not in knowledges
        ):
            strategy_id = strategy.get("strategy_id") or "(unlabelled infer)"
            raise ValueError(
                f"compiled infer strategy {strategy_id!r} must contain one "
                "known string premise, one known string conclusion, and two "
                "finite conditional probabilities in [0, 1]"
            )
        # Gaia compiles infer(E, hypothesis=H) in generative direction as
        # premises=[H], conclusion=E. Reader flow is the exact inverse E -> H.
        # Equal conditionals transmit no evidence. Keep the structural edge
        # for cycle detection, but never count a likelihood path through it.
        outgoing[conclusion].append((premises[0], probabilities[0] != probabilities[1]))

    visit_state: dict[str, int] = {}

    def assert_acyclic(node_id: str) -> None:
        state = visit_state.get(node_id, 0)
        if state == 1:
            raise ValueError("compiled reader evidence-flow graph contains a cycle")
        if state == 2:
            return
        visit_state[node_id] = 1
        for target, _ in outgoing.get(node_id, []):
            assert_acyclic(target)
        visit_state[node_id] = 2

    for knowledge_id in knowledges:
        assert_acyclic(knowledge_id)

    reach_cache: dict[str, bool] = {}
    path_count_cache: dict[str, int] = {}

    def reaches_root(node_id: str) -> bool:
        if node_id == root_id:
            return True
        if node_id in reach_cache:
            return reach_cache[node_id]
        result = any(
            reaches_root(target)
            for target, informative in outgoing.get(node_id, []) if informative
        )
        reach_cache[node_id] = result
        return result

    def root_path_count(node_id: str) -> int:
        """Count worth paths, capped at two because only uniqueness matters."""
        if node_id == root_id:
            return 1
        if node_id in path_count_cache:
            return path_count_cache[node_id]
        total = 0
        for target, informative in outgoing.get(node_id, []):
            if not informative:
                continue
            total += root_path_count(target)
            if total > 1:
                total = 2
                break
        path_count_cache[node_id] = total
        return total

    records: dict[str, dict] = {}
    for kid, item in knowledges.items():
        supports = (item.get("metadata") or {}).get("supported_by") or []
        observation_supports = [
            support
            for support in supports
            if isinstance(support, dict) and support.get("pattern") == "observation"
        ]
        if not observation_supports:
            continue
        if len(observation_supports) != 1:
            raise ValueError(
                f"observed knowledge {kid!r} must carry exactly one observation "
                "record so its evidence family is unambiguous"
            )
        rationale = str(observation_supports[0].get("rationale") or "")
        try:
            family, correlation_model, _context, anchor = (
                observation_rationale_parts(rationale)
            )
        except ValueError as exc:
            raise ValueError(f"observed knowledge {kid!r}: {exc}") from exc
        root_targets = [
            target for target, informative in outgoing.get(kid, [])
            if informative and reaches_root(target)
        ]
        if len(root_targets) > 1:
            raise ValueError(
                f"observed knowledge {kid!r} supplies {len(root_targets)} "
                "independent likelihood updates on paths to worth. Model one "
                "shared dependency update, then propagate that claim to criteria"
            )
        path_count = root_path_count(kid)
        if path_count > 1:
            raise ValueError(
                f"observed knowledge {kid!r} reaches worth through more than "
                "one likelihood-bearing path. Collapse the evidence into one "
                "criterion path; branching one observation into several "
                "worth updates counts the same evidence more than once"
            )
        # The path is now known to be unique. Identify the scientific axis
        # immediately before worth even when the source has intermediate claims.
        criterion = None
        if path_count == 1 and kid != root_id:
            current = kid
            while True:
                target = next(target for target, informative in outgoing[current]
                              if informative and reaches_root(target))
                if target == root_id:
                    criterion = knowledges[current].get("label")
                    break
                current = target
        records[kid] = {
            "criterion": criterion,
            "anchor": anchor,
            "family": family,
            "correlation_model": correlation_model,
            "root_target": root_targets[0] if root_targets else None,
            "root_path_count": path_count,
        }

    by_family: dict[str, list[str]] = {}
    for kid, record in records.items():
        by_family.setdefault(record["family"], []).append(kid)
    for family, node_ids in by_family.items():
        connected = [
            kid for kid in node_ids if records[kid]["root_path_count"] == 1
        ]
        if len(connected) > 1:
            raise ValueError(
                f"evidence family {family!r} is reused by observed nodes "
                f"{connected!r} on paths to worth. Gaia 0.5.0a4 would multiply "
                "those likelihoods even if the arrows meet at one claim; "
                "collapse the correlated material into one composite "
                "observation with one likelihood update"
            )
    family_counts = {family: len(node_ids) for family, node_ids in by_family.items()}
    for record in records.values():
        record["reuse_count"] = family_counts[record["family"]]
    return records


def count_root_evidence_families(records: dict[str, dict]) -> int:
    """Count declared families with one audited likelihood path to the root."""
    return len({
        record["family"] for record in records.values()
        if record["root_target"] is not None and record["root_path_count"] == 1
    })
