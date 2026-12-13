#!/usr/bin/env python3
# CONTRACT-EXEMPT: CODE-01.1 sunset:2026-10-31 Pre-existing close-prior gate; this change only delegates exact ledger binding.
"""Validate the close-prior deep-literature gate before posterior writeback.

This is a fail-closed structural gate. It does not score papers, and it does
not turn literature into Gaia evidence. It only checks that the literature
input is deep enough to be admissible for a posterior graph:

- the survey snowball records seed search, backward references, forward
  citations, and critique-specific search;
- core/close-prior papers have source-first read status, source links, and
  locators;
- negative novelty claims and tension_resolution upgrades carry the required
  reviewer/search/challenge evidence;
- Gaia anchors are proposition-level claim-grounding outputs, not paper-level
  or subagent-level conclusions.

`coverage_incomplete` can pass only as provisional posterior guidance; it cannot
claim allocation eligibility unless explicit exploratory allocation is allowed.
When compiled IR is supplied, the gate checks literature observations against
their source propositions and compares every raising ``tension_resolution``
likelihood grade with the matrix declaration. A matrix
that declares ``posterior_status=stale`` never describes a current write.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from literature_ledger_contract import validate_bound_coverage_closure
from literature_ledger_primitives import fold as title_identity_key
from normalize_report_links import report_targets
from posterior_materials import Material, coverage_materials
from idea_package_contract import (
    audit_evidence_families, compiled_knowledge_map, has_resolution_evidence_clause, resource_field,
)

DISCOVERY_METHODS = {
    "seed_search",
    "backward_references",
    "forward_citations",
    "critique_specific_search",
}
READ_STATUSES = {"full_text_read", "section_read", "metadata_only", "unavailable"}
SOURCE_READ_STATUSES = {"full_text_read", "section_read"}
REQUIRED_FULL_TEXT_SECTIONS = {
    "introduction",
    "formalism_method",
    "results_discussion",
    "conclusion_outlook",
}
ARXIV_ID_RE = re.compile(
    r"(?:arxiv:\s*|https?://(?:export\.)?arxiv\.org/(?:abs|pdf|html|src|e-print)/)?"
    r"(\d{4}\.\d{4,5}|[a-z][a-z0-9.\-]*/\d{7})(?:v\d+)?(?:\.pdf)?", re.IGNORECASE,
)
DOI_ID_RE = re.compile(
    r"(?:doi:\s*|(?:https?://)?(?:dx\.)?doi\.org/|https?://[^/]+/doi/(?:abs/|full/|pdf/)?)?"
    r"(10\.\d{4,9}/[^\s]+)", re.IGNORECASE,
)
RECID_ID_RE = re.compile(
    r"(?:(?:recid|inspire(?:hep)?(?:[:/\s]+recid)?)[:/\s]+|https?://inspirehep\.net/(?:api/)?(?:literature|record)/)"
    r"(\d+)", re.IGNORECASE,
)
RAISING_GRADE_BY_PAIR = {
    (0.75, 0.25): "weakest",
    (0.9, 0.09): "substantial",
    (0.9, 0.03): "strong",
}
TENSION_GRADES = {"weakest", "substantial", "strong"}
TENSION_GRADE_ORDER = {"weakest": 0, "substantial": 1, "strong": 2}


def load_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"cannot read JSON {path}: {exc}") from exc


def _is_obj(value: Any) -> bool:
    return isinstance(value, dict)


def _non_empty_str(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _is_nonnegative_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _non_empty_list(value: Any) -> bool:
    return isinstance(value, list) and len(value) > 0


def _as_list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _provider_name(value: Any) -> str:
    text = unicodedata.normalize("NFC", str(value or "")).casefold()
    key = "".join(c for c in text if c.isalnum())
    return "inspire" if key == "inspirehep" else key


def _canonical_year(value: Any) -> str | None:
    if value is None:
        return None
    match = re.search(r"\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b", str(value))
    return match.group(1) if match else None


def _source_identity(value: Any, *, recid: bool = False) -> tuple[str, str] | None:
    """Recognize explicit paper identifiers. Leave other catalog URLs opaque."""
    text = str(value or "").strip()
    if text.lower().startswith(("http://", "https://")):
        text = unquote(re.split(r"[?#]", text, maxsplit=1)[0]).rstrip("/")
    doi = DOI_ID_RE.fullmatch(text)
    if doi:
        token = doi[1].rstrip(".").lower()
        # The repository DOI identifies a preprint, which can also have a
        # distinct journal DOI. Compare its archive id across versions.
        if not token.startswith("10.48550/arxiv."):
            return "DOIs", token
        text = token.removeprefix("10.48550/arxiv.")
    archive = ARXIV_ID_RE.fullmatch(text)
    if archive:
        return "arXiv ids", archive[1].lower()
    record = RECID_ID_RE.fullmatch(text)
    if record:
        return "INSPIRE recids", record[1]
    if recid and re.fullmatch(r"\d+", text):
        return "INSPIRE recids", text
    return None


def _source_identities(entry: dict[str, Any]) -> dict[str, set[str]]:
    """Compare like identifiers only, including the actual source-read links."""
    known: dict[str, set[str]] = {}

    def add(value: Any, *, recid: bool = False) -> None:
        identity = _source_identity(value, recid=recid)
        if identity:
            kind, token = identity
            known.setdefault(kind, set()).add(token)

    for field in ("reference", "source_link"):
        add(entry.get(field))
    for link in _as_list(entry.get("source_links")):
        add(link)
    for obj in (entry, entry.get("identifiers")):
        if _is_obj(obj):
            add(obj.get("doi"))
            add(obj.get("arxiv_id"))
            add(obj.get("inspire_recid") or obj.get("recid"), recid=True)
    identity = entry.get("identity_triangulation")
    if _is_obj(identity):
        for provider in _as_list(identity.get("providers")):
            if _is_obj(provider):
                add(provider.get("identifier"), recid=_provider_name(provider.get("provider")) == "inspire")
                add(provider.get("doi"))
    return known


def _non_singleton(values: list[str | None]) -> bool:
    return len({value for value in values if value}) > 1


def _contains_all_methods(rounds: list[Any]) -> set[str]:
    methods: set[str] = set()
    for entry in rounds:
        if _is_obj(entry):
            for method in _as_list(entry.get("discovery_methods")):
                if isinstance(method, str):
                    methods.add(method)
    return methods


def _validate_coverage_closure(coverage: dict[str, Any], problems: list[str], *, saturated: bool) -> None:
    core_total = coverage.get("core_total")
    bibliography = coverage.get("bibliography_reconciliation")
    if not _is_obj(bibliography):
        problems.append("literature_survey_v1.coverage.bibliography_reconciliation must be an object")
    else:
        if not _non_empty_str(bibliography.get("artifact_ref")):
            problems.append("bibliography_reconciliation.artifact_ref is required")
        if not _is_nonnegative_int(bibliography.get("core_sources_total")):
            problems.append("bibliography_reconciliation.core_sources_total must be a non-negative integer")
        if bibliography.get("core_sources_total") != core_total:
            problems.append("bibliography_reconciliation.core_sources_total must equal coverage.core_total")
        for field in (
            "core_sources_reconciled",
            "candidates_total",
            "candidates_dispositioned",
            "unresolved_candidates",
            "coverage_debt_candidates",
        ):
            if not _is_nonnegative_int(bibliography.get(field)):
                problems.append(f"bibliography_reconciliation.{field} must be a non-negative integer")
        if saturated:
            if bibliography.get("status") != "reconciled":
                problems.append("saturated survey requires bibliography_reconciliation.status=reconciled")
            if bibliography.get("core_sources_reconciled") != core_total:
                problems.append("saturated survey requires every core-source bibliography to be reconciled")
            if bibliography.get("candidates_dispositioned") != bibliography.get("candidates_total"):
                problems.append("saturated survey requires an explicit disposition for every bibliography candidate")
            if bibliography.get("unresolved_candidates") != 0 or bibliography.get("coverage_debt_candidates") != 0:
                problems.append("saturated survey cannot retain unresolved or coverage-debt bibliography candidates")

    method_audit = coverage.get("method_family_audit")
    if not _is_obj(method_audit):
        problems.append("literature_survey_v1.coverage.method_family_audit must be an object")
    else:
        if not _non_empty_str(method_audit.get("artifact_ref")):
            problems.append("method_family_audit.artifact_ref is required")
        if not _is_nonnegative_int(method_audit.get("core_sources_total")):
            problems.append("method_family_audit.core_sources_total must be a non-negative integer")
        if method_audit.get("core_sources_total") != core_total:
            problems.append("method_family_audit.core_sources_total must equal coverage.core_total")
        for field in (
            "core_sources_audited",
            "taxonomy_families",
            "source_method_descriptions_audited",
            "cited_method_descriptions_audited",
            "unresolved_method_family_gaps",
        ):
            if not _is_nonnegative_int(method_audit.get(field)):
                problems.append(f"method_family_audit.{field} must be a non-negative integer")
        if saturated:
            if method_audit.get("status") != "audited":
                problems.append("saturated survey requires method_family_audit.status=audited")
            if method_audit.get("core_sources_audited") != core_total:
                problems.append("saturated survey requires a method-family audit for every core source")
            taxonomy_families = method_audit.get("taxonomy_families")
            if _is_nonnegative_int(core_total) and core_total > 0 and _is_nonnegative_int(taxonomy_families) and taxonomy_families <= 0:
                problems.append("saturated survey method-family audit requires a non-empty taxonomy")
            source_descriptions = method_audit.get("source_method_descriptions_audited")
            audited_sources = method_audit.get("core_sources_audited")
            if (
                _is_nonnegative_int(source_descriptions)
                and _is_nonnegative_int(audited_sources)
                and source_descriptions < audited_sources
            ):
                problems.append("saturated survey requires source-text method evidence for every audited core source")
            if method_audit.get("unresolved_method_family_gaps") != 0:
                problems.append("saturated survey cannot retain unresolved method-family gaps")


def _validate_survey(survey: Any, problems: list[str]) -> str:
    if not _is_obj(survey):
        problems.append("literature_survey_v1 must be a JSON object")
        return "metadata_only"
    coverage = survey.get("coverage")
    if not _is_obj(coverage):
        problems.append("literature_survey_v1.coverage must be an object")
        return "metadata_only"
    status = coverage.get("saturation")
    if status not in ("saturated", "coverage_incomplete", "unknown"):
        problems.append("literature_survey_v1.coverage.saturation must be saturated, coverage_incomplete, or unknown")
        status = "unknown"
    if status == "unknown":
        problems.append("literature_survey_v1.coverage.saturation=unknown cannot enter posterior writeback; record measured coverage_incomplete debt instead")
    for field in ("total_papers", "deep_read", "core_total", "core_deep_read"):
        if not _is_nonnegative_int(coverage.get(field)):
            problems.append(f"literature_survey_v1.coverage.{field} must be a non-negative integer")
    rounds = _as_list(coverage.get("saturation_evidence"))
    for index, entry in enumerate(rounds):
        label = f"literature_survey_v1.coverage.saturation_evidence[{index}]"
        if not _is_obj(entry):
            problems.append(f"{label} must be an object")
            continue
        if not _is_nonnegative_int(entry.get("round")):
            problems.append(f"{label}.round must be a positive integer")
        elif entry.get("round") != index + 1:
            problems.append(f"{label}.round must equal {index + 1} (rounds are 1-based and contiguous)")
        screened = entry.get("expansion_candidates_screened")
        if not _is_nonnegative_int(screened) or screened <= 0:
            problems.append(f"{label}.expansion_candidates_screened must be a positive integer")
        new_core = entry.get("new_core_papers")
        if not _is_nonnegative_int(new_core):
            problems.append(f"{label}.new_core_papers must be a non-negative integer")
        if _is_nonnegative_int(screened) and _is_nonnegative_int(new_core) and new_core > screened:
            problems.append(f"{label}.new_core_papers cannot exceed expansion_candidates_screened")
        methods = _as_list(entry.get("discovery_methods"))
        if not methods:
            problems.append(f"{label}.discovery_methods must be non-empty")
        seen_methods: set[str] = set()
        for method_index, method in enumerate(methods):
            if method not in DISCOVERY_METHODS:
                problems.append(f"{label}.discovery_methods[{method_index}] must be one of {sorted(DISCOVERY_METHODS)}")
            elif method in seen_methods:
                problems.append(f"{label}.discovery_methods[{method_index}] must not repeat a method")
            if isinstance(method, str):
                seen_methods.add(method)
    if status == "saturated":
        if not rounds:
            problems.append("saturated survey has no measured expansion rounds")
        missing = DISCOVERY_METHODS - _contains_all_methods(rounds)
        if missing:
            problems.append(f"saturated survey is missing discovery methods: {sorted(missing)}")
        last = rounds[-1] if rounds else {}
        if not _is_obj(last):
            problems.append("last saturation evidence round must be an object")
        else:
            if not _is_nonnegative_int(last.get("expansion_candidates_screened")) or last.get("expansion_candidates_screened") <= 0:
                problems.append("last expansion round must screen at least one candidate")
            if last.get("new_core_papers") != 0:
                problems.append("last expansion round must add zero new core papers before saturated is legal")
    _validate_coverage_closure(coverage, problems, saturated=status == "saturated")

    for index, paper in enumerate(_as_list(survey.get("papers"))):
        if not _is_obj(paper):
            problems.append(f"survey papers[{index}] must be an object")
            continue
        if paper.get("role") == "core":
            _validate_read_entry(paper, f"survey papers[{index}]", problems, require_source_read=True)
    return "saturated" if status == "saturated" else "coverage_incomplete"


def _validate_read_entry(entry: dict[str, Any], label: str, problems: list[str], *, require_source_read: bool) -> None:
    read_status = entry.get("read_status")
    if read_status not in READ_STATUSES:
        problems.append(f"{label}.read_status must be one of {sorted(READ_STATUSES)}")
    elif require_source_read and read_status not in SOURCE_READ_STATUSES:
        problems.append(f"{label} must be source-first read; metadata_only/unavailable cannot anchor Gaia likelihood")
    if not _non_empty_str(entry.get("source_link")) and not any(map(_non_empty_str, _as_list(entry.get("source_links")))):
        problems.append(f"{label} must record a source_link/source_links")
    if not _non_empty_str(entry.get("locator")) and not any(map(_non_empty_str, _as_list(entry.get("read_locators")))):
        problems.append(f"{label} must record a locator/read_locators")
    sections = set(x for x in _as_list(entry.get("sections_read") or entry.get("read_sections")) if isinstance(x, str))
    if read_status == "section_read" and not sections:
        problems.append(f"{label} section_read must record read_sections/sections_read")
    if read_status == "full_text_read":
        missing = REQUIRED_FULL_TEXT_SECTIONS - sections
        if missing:
            problems.append(f"{label} full_text_read is missing sections: {sorted(missing)}")
    identity = entry.get("identity_triangulation")
    if not _is_obj(identity):
        problems.append(f"{label} must record citation identity triangulation")
    else:
        if identity.get("verdict") != "consistent":
            problems.append(f"{label}.identity_triangulation.verdict must be consistent")
        providers = _as_list(identity.get("providers"))
        if len(providers) < 2:
            problems.append(f"{label}.identity_triangulation.providers must contain at least two provider records")
        provider_names: list[str | None] = []
        titles: list[str | None] = []
        years: list[str | None] = []
        for provider_index, provider in enumerate(providers):
            if not _is_obj(provider):
                problems.append(f"{label}.identity_triangulation.providers[{provider_index}] must be an object")
                continue
            for field in ("provider", "title", "year", "identifier"):
                if not _non_empty_str(provider.get(field)) and not (
                    field in ("year", "identifier") and type(provider.get(field)) is int
                ):
                    problems.append(f"{label}.identity_triangulation.providers[{provider_index}].{field} must be present")
            provider_names.append(_provider_name(provider.get("provider")))
            if _non_empty_str(provider.get("title")):
                title = title_identity_key(provider["title"])
                if not title:
                    problems.append(f"{label}.identity_triangulation.providers[{provider_index}] has an unresolved title")
                titles.append(title)
            years.append(_canonical_year(provider.get("year")))
        known_provider_names = [name for name in provider_names if name]
        if len(set(known_provider_names)) != len(providers):
            problems.append(f"{label}.identity_triangulation.providers must be independent provider names")
        if identity.get("verdict") == "consistent":
            if _non_singleton(titles):
                problems.append(f"{label}.identity_triangulation.providers have conflicting titles despite verdict=consistent")
            if _non_singleton(years):
                problems.append(f"{label}.identity_triangulation.providers have conflicting years despite verdict=consistent")
            for kind, values in _source_identities(entry).items():
                if len(values) > 1:
                    problems.append(f"{label} providers, identifiers or source links have conflicting {kind} despite verdict=consistent")
    audit = entry.get("source_fidelity_audit")
    if not _is_obj(audit):
        problems.append(f"{label} must record source_fidelity_audit for the deep-read summary")
    else:
        if audit.get("status") != "pass":
            problems.append(f"{label}.source_fidelity_audit.status must be pass")
        if not _non_empty_str(audit.get("auditor")):
            problems.append(f"{label}.source_fidelity_audit.auditor must be present")
        if not any(map(_non_empty_str, _as_list(audit.get("checked_locators")))):
            problems.append(f"{label}.source_fidelity_audit.checked_locators must be non-empty")


def _validate_required_caveat_terms(entry: dict[str, Any], label: str, problems: list[str]) -> None:
    def term_key(value: str) -> str:
        return " ".join(unicodedata.normalize("NFC", value).lower().split())

    required = entry.get("required_late_caveat_terms") or entry.get("required_caveat_terms", [])
    if not isinstance(required, list) or not all(map(_non_empty_str, required)):
        problems.append(f"{label} required late-section caveat terms must be nonempty text entries")
        return
    terms = list(map(term_key, required))
    if not terms:
        return
    notes = [*_as_list(entry.get("key_caveats")), entry.get("caveat_summary")]
    caveats = [term_key(note) for note in notes if _non_empty_str(note)]
    missing_terms = [term for term in terms if not any(term in note for note in caveats)]
    if missing_terms:
        problems.append(
            f"{label} must record required late-section caveat terms; missing terms: {missing_terms}"
        )
    sections = set(x for x in _as_list(entry.get("sections_read") or entry.get("read_sections")) if isinstance(x, str))
    if "conclusion_outlook" not in sections and "results_discussion" not in sections:
        problems.append(f"{label} required late caveat terms need results_discussion or conclusion_outlook read coverage")


def _validate_matrix(matrix: Any, problems: list[str], *, survey: Any = None) -> tuple[str, bool, bool | None]:
    if not _is_obj(matrix):
        problems.append("close-prior matrix must be a JSON object")
        return "metadata_only", False, None
    entries = _as_list(matrix.get("entries"))
    if not entries:
        problems.append("close-prior matrix must contain at least one entry")
    source_read_links: set[str] = set()
    # Only an exact reference-key join makes two records comparable.
    survey_ids = {
        paper["ref_key"]: _source_identities(paper)
        for paper in _as_list(survey.get("papers") if _is_obj(survey) else None)
        if _is_obj(paper) and _non_empty_str(paper.get("ref_key"))
    }
    for index, entry in enumerate(entries):
        if not _is_obj(entry):
            problems.append(f"close-prior entries[{index}] must be an object")
            continue
        label = f"close-prior entries[{index}]"
        _validate_read_entry(entry, label, problems, require_source_read=False)
        key = entry.get("ref_key") or entry.get("reference")
        if _non_empty_str(key) and key in survey_ids:
            for kind, values in _source_identities(entry).items():
                other = survey_ids[key].get(kind)
                if other and values.isdisjoint(other):
                    problems.append(f"{label} and survey key {key!r} have conflicting {kind}")
        if entry.get("read_status") in {"metadata_only", "unavailable"} and _as_list(entry.get("gaia_anchor_refs")):
            problems.append(f"{label} is metadata_only/unavailable and cannot anchor Gaia likelihood")
        if entry.get("read_status") in {"metadata_only", "unavailable"}:
            if _as_list(entry.get("supports_subclaims")) or _as_list(entry.get("weakens_novelty_claims")):
                problems.append(f"{label} is metadata_only/unavailable and cannot support or weaken subclaims")
        scope = entry.get("same_scope", entry.get("same_scope_status"))
        if not isinstance(scope, bool) and not _non_empty_str(scope):
            problems.append(f"{label} must record same-scope status")
        if "supports_subclaims" not in entry:
            problems.append(f"{label} must record supported subclaims, even if empty")
        elif not isinstance(entry["supports_subclaims"], list):
            problems.append(f"{label}.supports_subclaims must be an array")
        else:
            for subclaim in entry["supports_subclaims"]:
                if not _non_empty_str(subclaim):
                    problems.append(f"{label}.supports_subclaims requires text identifiers")
                elif resource_field(subclaim):
                    problems.append(f"{label}: {subclaim} cannot support scientific merit")
        if not isinstance(entry.get("weakens_novelty_claims"), list):
            problems.append(f"{label} must record weakened novelty claims, even if empty")
        if not isinstance(entry.get("stale_or_provisional"), bool):
            problems.append(f"{label}.stale_or_provisional must record whether the score is stale/provisional as a boolean")
        elif entry["stale_or_provisional"] and matrix.get("coverage_status") == "saturated":
            problems.append(f"{label}.stale_or_provisional=true conflicts with saturated current writeback")
        _validate_required_caveat_terms(entry, label, problems)
        if entry.get("read_status") in SOURCE_READ_STATUSES:
            if isinstance(entry.get("source_link"), str):
                source_read_links.add(entry["source_link"])
            source_read_links.update(link for link in _as_list(entry.get("source_links")) if isinstance(link, str))

    critique = matrix.get("critique_search")
    if not _is_obj(critique) or not _non_empty_list(critique.get("queries")):
        problems.append("close-prior matrix must record critique_search.queries")
    if _is_obj(critique) and not _non_empty_list(critique.get("top_hits_reviewed")):
        problems.append("close-prior matrix must record critique_search.top_hits_reviewed")

    tension = matrix.get("tension_resolution")
    if _is_obj(tension):
        grade = tension.get("grade")
        if grade is not None and grade not in TENSION_GRADES:
            problems.append(
                "tension_resolution.grade must be weakest, substantial, or strong"
            )
        grades = tension.get("raising_likelihood_grades")
        if grades is not None and (
            not isinstance(grades, list)
            or any(item not in TENSION_GRADES for item in grades)
        ):
            problems.append(
                "tension_resolution.raising_likelihood_grades must be a list "
                "containing only weakest, substantial, or strong"
            )
    if _is_obj(tension) and tension.get("grade") not in {None, "weakest"}:
        if not _non_empty_list(tension.get("supporting_refs")):
            problems.append("tension_resolution above weakest must record supporting_refs")
        challenge_refs = tension.get("challenge_refs") or tension.get("competing_resolution_refs")
        if not _non_empty_list(challenge_refs):
            problems.append("tension_resolution above weakest must record challenge_refs or competing_resolution_refs")

    for index, claim in enumerate(_as_list(matrix.get("negative_novelty_claims"))):
        if not _is_obj(claim):
            problems.append(f"negative_novelty_claims[{index}] must be an object")
            continue
        gate = claim.get("reviewer_gate")
        if not _is_obj(gate):
            problems.append(f"negative_novelty_claims[{index}] requires reviewer_gate")
            continue
        for field in ("close_prior_matrix_checked", "critique_search_checked", "discussion_conclusion_checked"):
            if gate.get(field) is not True:
                problems.append(f"negative_novelty_claims[{index}].reviewer_gate.{field} must be true")
        if not _non_empty_list(gate.get("same_scope_exclusions")):
            problems.append(f"negative_novelty_claims[{index}] needs same_scope_exclusions for closest hits")

    if "gaia_anchors" in matrix and not isinstance(matrix["gaia_anchors"], list):
        problems.append("gaia_anchors must be an array")
    for index, anchor in enumerate(_as_list(matrix.get("gaia_anchors"))):
        if not _is_obj(anchor):
            problems.append(f"gaia_anchors[{index}] must be an object")
            continue
        if anchor.get("anchor_source") != "claim_grounding":
            problems.append(f"gaia_anchors[{index}] must come from claim_grounding, not paper/subagent-level synthesis")
        if resource_field(anchor.get("proposition")):
            problems.append(f"gaia_anchors[{index}]: a planning field cannot support scientific merit")
        for field in ("proposition", "quote", "locator", "source_link"):
            if not _non_empty_str(anchor.get(field)):
                problems.append(f"gaia_anchors[{index}].{field} must be a non-empty string")
        if _non_empty_str(anchor.get("source_link")) and anchor.get("source_link") not in source_read_links:
            problems.append(f"gaia_anchors[{index}].source_link must match a source-read close-prior entry")

    for index, item in enumerate(_as_list(matrix.get("subagent_inputs"))):
        if _is_obj(item) and item.get("used_in_gaia") is True and not _non_empty_str(item.get("claim_grounding_ref")):
            problems.append(f"subagent_inputs[{index}] was used in Gaia without claim_grounding_ref")

    status = matrix.get("coverage_status")
    if status not in ("saturated", "coverage_incomplete", "metadata_only"):
        problems.append("close-prior matrix.coverage_status must be saturated, coverage_incomplete, or metadata_only")
        status = "metadata_only"
    if not isinstance(matrix.get("exploratory_allocation", False), bool):
        problems.append("close-prior matrix.exploratory_allocation must be a boolean")
    exploratory = matrix.get("exploratory_allocation") is True
    if exploratory and status != "coverage_incomplete":
        problems.append("exploratory_allocation is only legal with coverage_incomplete")
    allocation_eligible = matrix.get("allocation_eligible")
    if "allocation_eligible" in matrix and not isinstance(allocation_eligible, bool):
        problems.append("close-prior matrix.allocation_eligible must be a boolean when provided")
        allocation_eligible = None
    posterior_status = matrix.get("posterior_status")
    if "posterior_status" in matrix and posterior_status not in ("current", "provisional", "stale"):
        problems.append("close-prior matrix.posterior_status must be current, provisional, or stale when provided")
    if status != "saturated" and posterior_status == "current":
        problems.append("coverage_incomplete/metadata_only cannot declare posterior_status current")
    if posterior_status == "stale":
        problems.append(
            "close-prior matrix.posterior_status stale cannot enter current "
            "posterior writeback; rebuild the matrix and graph, then declare "
            "the resulting readiness state"
        )
    if status == "saturated" and posterior_status == "provisional":
        problems.append(
            "saturated close-prior coverage cannot declare posterior_status "
            "provisional for current writeback; use current after rebuilding"
        )
    return status, exploratory, allocation_eligible


def validate_tension_resolution_consistency(
    matrix: Any, ir: Any
) -> list[str]:
    """Compare matrix raising-grade declarations with compiled Gaia updates.

    The matrix's singular ``grade`` covers one raising update. Packages with
    several raising updates additionally declare the exact multiset in
    ``raising_likelihood_grades``; this prevents one summary grade from hiding
    stronger or duplicated likelihoods in the graph.
    """
    problems: list[str] = []
    if not _is_obj(matrix) or not _is_obj(ir):
        return ["close-prior matrix and compiled Gaia IR must be JSON objects"]
    tension_nodes = [
        item
        for item in _as_list(ir.get("knowledges"))
        if _is_obj(item) and item.get("label") == "tension_resolution"
    ]
    if len(tension_nodes) > 1:
        return [
            "compiled Gaia IR must contain at most one claim labelled "
            "tension_resolution"
        ]
    actual: list[str] = []
    if tension_nodes:
        tension_id = tension_nodes[0].get("id")
        for index, strategy in enumerate(_as_list(ir.get("strategies"))):
            if not _is_obj(strategy) or strategy.get("type") != "infer":
                continue
            premises = _as_list(strategy.get("premises"))
            probabilities = _as_list(strategy.get("conditional_probabilities"))
            if premises != [tension_id] or len(probabilities) != 2:
                continue
            try:
                pair = (float(probabilities[1]), float(probabilities[0]))
            except (TypeError, ValueError):
                problems.append(
                    f"compiled tension_resolution infer[{index}] has non-numeric likelihoods"
                )
                continue
            if pair[0] <= pair[1]:
                continue
            grade = RAISING_GRADE_BY_PAIR.get(pair)
            if grade is None:
                problems.append(
                    f"compiled tension_resolution infer[{index}] uses off-grade "
                    f"raising likelihood pair {pair}"
                )
            else:
                actual.append(grade)
                rationale = " ".join(
                    str(step.get("reasoning") or "")
                    for step in _as_list(strategy.get("steps"))
                    if _is_obj(step)
                )
                if not has_resolution_evidence_clause(rationale):
                    problems.append(
                        f"compiled tension_resolution infer[{index}] raises successful "
                        "resolution without an idea-specific pre-anchor clause: use "
                        "resolution_evidence: mechanism, discriminating_test, or "
                        "demonstrated_partial_resolution; tension existence or a plan "
                        "alone is insufficient"
                    )
    actual.sort(key=TENSION_GRADE_ORDER.__getitem__)

    tension = matrix.get("tension_resolution")
    declared_grade = tension.get("grade") if _is_obj(tension) else None
    declared_many = (
        tension.get("raising_likelihood_grades") if _is_obj(tension) else None
    )
    if not actual:
        if declared_grade is not None or declared_many:
            problems.append(
                "close-prior matrix declares a tension_resolution raising grade, "
                "but the compiled Gaia IR has no raising infer targeting that criterion"
            )
        return problems
    if declared_grade is None:
        problems.append(
            "compiled Gaia IR raises tension_resolution, but the close-prior "
            "matrix has no tension_resolution.grade"
        )
    elif len(actual) == 1 and declared_grade != actual[0]:
        problems.append(
            "close-prior matrix tension_resolution.grade "
            f"{declared_grade!r} does not match compiled Gaia raising grade "
            f"{actual[0]!r}"
        )
    elif len(actual) > 1:
        strongest = actual[-1]
        if declared_grade != strongest:
            problems.append(
                "close-prior matrix tension_resolution.grade must equal the "
                f"strongest compiled raising grade {strongest!r}, got "
                f"{declared_grade!r}"
            )
        if not isinstance(declared_many, list):
            problems.append(
                "multiple compiled raising likelihoods target tension_resolution; "
                "the matrix must record their exact multiset in "
                "tension_resolution.raising_likelihood_grades"
            )
        else:
            normalized = sorted(
                declared_many,
                key=lambda grade: TENSION_GRADE_ORDER.get(grade, 99),
            )
            if normalized != actual:
                problems.append(
                    "close-prior matrix tension_resolution.raising_likelihood_grades "
                    f"{normalized!r} does not match compiled Gaia grades {actual!r}"
                )
    elif isinstance(declared_many, list) and declared_many != actual:
        problems.append(
            "close-prior matrix tension_resolution.raising_likelihood_grades "
            f"{declared_many!r} does not match compiled Gaia grades {actual!r}"
        )
    return problems


def validate_graph_consistency(matrix: Any, ir: Any) -> list[str]:
    """Join informative observations to the source records checked by validate_gate."""
    problems = validate_tension_resolution_consistency(matrix, ir)
    if not _is_obj(matrix) or not _is_obj(ir):
        return problems
    try:
        observations = audit_evidence_families(ir)
        knowledges = compiled_knowledge_map(ir)
    except ValueError as exc:
        return [*problems, str(exc)]

    # Keep case, signs, symbols and punctuation in propositions. The matrix
    # already checks each quote and locator is present on a source-read entry.
    anchors = _as_list(matrix.get("gaia_anchors"))
    entries = [entry for entry in _as_list(matrix.get("entries")) if _is_obj(entry)]
    paper_links = {
        link for entry in entries
        for link in (entry.get("source_link"), *_as_list(entry.get("source_links")))
        if _non_empty_str(link)
    }
    paper_ids = {
        (kind, token) for entry in entries
        for kind, tokens in _source_identities(entry).items() for token in tokens
    }
    for kid, record in observations.items():
        if record["criterion"] is None:
            continue
        label = f"observation {kid!r} on {record['criterion']}"
        parts = record["anchor"].split(maxsplit=1)
        if len(parts) != 2 or parts[0] not in {"artifact", "claim_grounding"}:
            problems.append(f"{label} requires 'anchor: claim_grounding <source_link>' "
                            "or 'anchor: artifact <non-literature reference>'")
            continue
        kind, source = parts
        if kind == "artifact":
            if source in paper_links or _source_identity(source) in paper_ids:
                problems.append(f"{label} cites a close-prior source as an artifact")
            continue
        content = knowledges[kid].get("content")
        matches = [
            row for row in anchors
            if _is_obj(row) and row.get("anchor_source") == "claim_grounding"
            and row.get("source_link") == source and _non_empty_str(content)
            and _non_empty_str(row.get("proposition"))
            and row["proposition"].split() == content.split()
        ]
        if len(matches) != 1:
            problems.append(f"{label} requires exactly one gaia_anchors proposition "
                            f"matching its content and source_link {source!r}")
    return problems


def _validate_report(report_text: str | None, matrix: Any, problems: list[str]) -> None:
    if report_text is None:
        problems.append("posterior_report_v1.md is required")
        return
    # _validate_matrix checks the structured comparison. A heading or a
    # column name cannot establish that the report discusses it faithfully.
    targets = report_targets(report_text)
    if not targets:
        problems.append("posterior report must use clickable Markdown links for source/artifact references")
    if _is_obj(matrix):
        for index, entry in enumerate(_as_list(matrix.get("entries"))):
            if not _is_obj(entry):
                continue
            links = [entry.get("source_link"), *_as_list(entry.get("source_links"))]
            if not any(_non_empty_str(link) and link in targets for link in links):
                problems.append(f"posterior report close-prior matrix is missing a clickable source link for entries[{index}]")


def validate_gate(
    survey: Any,
    matrix: Any,
    report_text: str | None,
    *,
    allow_exploratory: bool = False,
    project_root: Path | None = None,
) -> list[str]:
    problems: list[str] = []
    survey_status = _validate_survey(survey, problems)
    if _is_obj(survey) and _is_obj(survey.get("coverage")):
        if project_root is None:
            problems.append(
                "project_root is required to resolve and recompute the pinned detailed literature ledger"
            )
        else:
            problems.extend(validate_bound_coverage_closure(survey, project_root))
    matrix_status, exploratory, allocation_eligible = _validate_matrix(matrix, problems, survey=survey)
    _validate_report(report_text, matrix, problems)
    if matrix_status == "saturated" and survey_status != "saturated":
        problems.append("close-prior matrix claims saturated but literature_survey_v1 is not saturated")
    if exploratory and not allow_exploratory:
        problems.append("exploratory_allocation requires --allow-exploratory")
    if exploratory and allocation_eligible is not True:
        problems.append("exploratory_allocation requires explicit allocation_eligible=true")
    if matrix_status == "saturated" and allocation_eligible is False:
        problems.append("saturated current writeback conflicts with allocation_eligible=false")
    eligible_status = matrix_status == "saturated" or (
        matrix_status == "coverage_incomplete" and exploratory and allow_exploratory
    )
    if allocation_eligible is True and not eligible_status:
        problems.append("coverage_incomplete/metadata_only cannot be allocation_eligible unless explicit exploratory allocation is allowed")
    if matrix_status == "metadata_only":
        problems.append("metadata_only coverage cannot enter posterior writeback/allocation guidance")
    return problems


def literature_coverage_from_gate(
    matrix: dict[str, Any], materials: dict[str, Material], *, archive: bool = False
) -> dict[str, Any]:
    """Derive references from read bytes. Optional matrix locators are assertions."""
    coverage = {"status": matrix["coverage_status"]}
    if "exploratory_allocation" in matrix:
        coverage["exploratory_allocation"] = matrix["exploratory_allocation"]
    for key in ("survey_ref", "close_prior_matrix_ref", "report_ref"):
        item = materials[key]
        if key in matrix:
            # A matrix can name itself, but cannot contain its own byte hash.
            accepted = (item.source_ref, item.source_ref.partition("#")[0])
            if matrix[key] not in accepted:
                raise ValueError(f"matrix {key} does not match the supplied path and bytes")
        coverage[key] = item.ref if archive else item.source_ref
    return coverage


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--survey-json", required=True)
    parser.add_argument("--matrix-json", required=True)
    parser.add_argument("--report-md", required=True)
    parser.add_argument(
        "--project-root",
        help="project root used to resolve pinned detailed literature-ledger references; "
        "defaults to the nearest ancestor of --survey-json containing .nullius/",
    )
    parser.add_argument(
        "--gaia-ir-json",
        help="optional compiled .gaia/ir.json to check observation sources and tension grades",
    )
    parser.add_argument("--allow-exploratory", action="store_true")
    args = parser.parse_args(argv)

    survey_path = Path(args.survey_json)
    if args.project_root:
        project_root = Path(args.project_root).resolve()
    else:
        project_root = next(
            (
                candidate
                for candidate in (survey_path.resolve().parent, *survey_path.resolve().parents)
                if (candidate / ".nullius").is_dir()
            ),
            None,
        )
    try:
        if project_root is None:
            raise ValueError("project_root is required to resolve close-prior inputs")
        materials = coverage_materials(
            project_root, survey_path, Path(args.matrix_json), Path(args.report_md)
        )
        survey = json.loads(materials["survey_ref"].data)
        matrix = json.loads(materials["close_prior_matrix_ref"].data)
        report_text = materials["report_ref"].data.decode("utf-8")
        ir = load_json(Path(args.gaia_ir_json)) if args.gaia_ir_json else None
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    problems = validate_gate(
        survey,
        matrix,
        report_text,
        allow_exploratory=args.allow_exploratory,
        project_root=project_root,
    )
    if ir is not None:
        problems.extend(validate_graph_consistency(matrix, ir))
    if problems:
        print("close-prior gate failed:", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        return 2
    try:
        coverage = literature_coverage_from_gate(matrix, materials)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    print(json.dumps({"ok": True, "literature_coverage": coverage}, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
