"""Offline tests for build_portfolio_status_report.py (no Gaia install needed)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

import build_portfolio_status_report as report


def _write_package(
    root: Path,
    rel: str,
    *,
    worth_value: float,
    with_graph_page: bool = True,
) -> str:
    """Create a minimal compiled package under root/rel; return its project:// ref."""
    pkg = root / rel
    (pkg / ".gaia").mkdir(parents=True)
    ir = {
        "ir_hash": "sha256:" + "a" * 64,
        "knowledges": [
            {
                "id": "p:x::worth",
                "label": "worth",
                "title": "worth",
                "type": "claim",
                "content": (
                    "The recorded comparison merits verification because it "
                    "can distinguish the two stated responses."
                ),
                "exported": True,
            },
            {
                "id": "p:x::tension_resolution",
                "label": "tension_resolution",
                "type": "claim",
                "content": "The comparison resolves one stated part of the recorded disagreement.",
                "exported": False,
            },
            {
                "id": "p:x::generality",
                "label": "generality",
                "type": "claim",
                "content": "The distinction survives substitution of the alternative response model.",
                "exported": False,
            },
            {
                "id": "p:x::mechanism_insight",
                "label": "mechanism_insight",
                "type": "claim",
                "content": "The compared mechanisms predict distinct recorded responses.",
                "exported": False,
            },
            {
                "id": "p:x::testability",
                "label": "testability",
                "type": "claim",
                "content": "The explanations predict opposite signs for the recorded response.",
                "exported": False,
            },
            {
                "id": "p:x::new_applications",
                "label": "new_applications",
                "type": "claim",
                "content": "The response sign would distinguish two interpretations of a second measurement.",
                "exported": False,
            },
            {
                "id": "p:x::novelty",
                "label": "novelty",
                "type": "claim",
                "content": "The retrieved comparison leaves the response sign undetermined.",
                "exported": False,
            },
            {"id": "p:x::sub_a", "label": "criterion_a", "title": "criterion_a", "type": "claim", "exported": False},
            {"id": "p:x::ev_b", "label": "evidence_b", "title": "evidence_b", "type": "claim", "exported": False},
            {"id": "p:x::ev_lower", "label": "evidence_lower", "title": "evidence_lower", "type": "claim", "exported": False},
        ],
        "strategies": [
            {
                "type": "infer",
                "premises": ["p:x::ev_b"],
                "conclusion": "p:x::sub_a",
                "conditional_probabilities": [0.09, 0.9],
                "steps": [{"reasoning": "reader_reasoning: Substantial: the check directly supports criterion_a. resolution_evidence: demonstrated_partial_resolution. anchor: fixture"}],
            },
            {
                "type": "infer",
                "premises": ["p:x::ev_b"],
                "conclusion": "p:x::ev_lower",
                "conditional_probabilities": [0.9, 0.09],
                "steps": [{"reasoning": "reader_reasoning: Substantial lowering: a close prior already covers this. anchor: fixture"}],
            },
            {
                # unscored form: no conditional probabilities -> never a driver
                "type": "support",
                "premises": ["p:x::ev_b"],
                "conclusion": "p:x::sub_a",
                "steps": [{"reasoning": "Unscored support step."}],
            },
        ],
    }
    beliefs = {
        "beliefs": [
            {"knowledge_id": "p:x::worth", "label": "worth", "belief": worth_value},
            {"knowledge_id": "p:x::sub_a", "label": "criterion_a", "belief": 0.7},
        ]
    }
    ir_bytes = json.dumps(ir).encode("utf-8")
    (pkg / ".gaia" / "ir.json").write_bytes(ir_bytes)
    (pkg / ".gaia" / "beliefs.json").write_text(json.dumps(beliefs), encoding="utf-8")
    if with_graph_page:
        (pkg / "argument-graph.html").write_text("<!doctype html>", encoding="utf-8")
    return f"project://{rel}#sha256:{hashlib.sha256(ir_bytes).hexdigest()}"


def _node(node_id: str, *, ref: str | None, value: float | None) -> dict:
    posterior: dict | None
    if value is None and ref is None:
        posterior = None
    else:
        posterior = {"value": value, "evidence_count": 3, "status": "current"}
        if ref is not None:
            posterior["gaia_package_ref"] = ref
    return {
        "node_id": node_id,
        "idea_card": {"thesis_statement": f"Thesis for {node_id}."},
        "lifecycle_state": "admission_review",
        "literature_coverage": {"status": "saturated"},
        "posterior": posterior,
    }


def _run(tmp_path: Path, nodes_payload: object, top: int = 2) -> tuple[str, dict, int]:
    nodes_path = tmp_path / "nodes_latest.json"
    nodes_path.write_text(json.dumps(nodes_payload), encoding="utf-8")
    out_md = tmp_path / "reports" / "portfolio_status.md"
    out_json = tmp_path / "reports" / "portfolio_status.json"
    code = report.main(
        [
            "--nodes", str(nodes_path),
            "--project-root", str(tmp_path),
            "--out-md", str(out_md),
            "--out-json", str(out_json),
            "--top", str(top),
        ]
    )
    return out_md.read_text(encoding="utf-8"), json.loads(out_json.read_text(encoding="utf-8")), code


def test_report_renders_drivers_links_and_rounding(tmp_path: Path) -> None:
    ref = _write_package(tmp_path, "ideas/graphs/idea-one", worth_value=0.6417)
    md, payload, code = _run(tmp_path, {"nd000001": _node("nd000001", ref=ref, value=0.6417)})
    assert code == 0

    # Table row: 3-decimal display, relative graph link, machine ref as code span only.
    assert "| `nd000001` | admission_review | saturated | 0.642 |" in md
    assert "[graph](../ideas/graphs/idea-one/argument-graph.html)" in md
    assert f"Machine ref: `{ref}`" in md
    assert f"[{ref}]" not in md  # machine refs are never clickable links

    # A local increase need not increase the root posterior.
    assert "Largest local increases" in md and "Largest local decreases" in md
    assert "Top support" not in md and "Top lowering" not in md
    assert "target node’s conditional probability" in md
    assert "premise changes from false to true" in md
    assert "do not measure the change in the root posterior" in md
    assert "evidence_b +0.81 → criterion_a: Substantial: the check directly supports criterion_a." in md
    assert "reader_reasoning:" not in md
    assert "resolution_evidence:" not in md
    assert "evidence_b -0.81 → evidence_lower: Substantial lowering: a close prior already covers this." in md

    # Exact machine value survives in JSON while the md shows 3 decimals.
    row = payload["rows"][0]
    edge = row["support_drivers"][0]
    assert edge["metric"] == "local_probability_given_true_minus_false"
    assert (edge["premise_id"], edge["conclusion_id"]) == ("p:x::ev_b", "p:x::sub_a")
    assert (edge["premise"], edge["conclusion"]) == ("evidence_b", "criterion_a")
    assert row["posterior_value"] == 0.6417
    assert row["graph_root_belief"] == 0.6417
    assert row["store_graph_mismatch"] is False
    assert payload["warnings"] == []


def test_multi_premise_probability_table_is_not_scored_as_one_driver() -> None:
    strategy = {
        "type": "infer",
        "premises": ["p::one", "p::two"],
        "conditional_probabilities": [0.1, 0.2, 0.3, 0.9],
    }
    assert report.strategy_effect(strategy) is None


@pytest.mark.parametrize("cp", [[True, 0.0], [0.0, 1.1], [-0.1, 0.8], [0.5, float("nan")]])
def test_invalid_probabilities_are_not_scored_as_local_edges(cp) -> None:
    assert report.strategy_effect({"premises": ["p::one"], "conditional_probabilities": cp}) is None


def test_store_graph_mismatch_flagged_as_stale(tmp_path: Path) -> None:
    ref = _write_package(tmp_path, "ideas/graphs/idea-two", worth_value=0.401)
    md, payload, _ = _run(tmp_path, {"nd000002": _node("nd000002", ref=ref, value=0.868)})
    row = payload["rows"][0]
    assert row["store_graph_mismatch"] is True
    assert "⚠ stale?" in md
    assert "store/graph mismatch — re-extract before allocation" in md
    assert any("historical evidence" in w for w in payload["warnings"])


def test_nodes_without_package_or_posterior_render_placeholders(tmp_path: Path) -> None:
    md, payload, code = _run(tmp_path, {"nd000003": _node("nd000003", ref=None, value=None)})
    assert code == 0
    assert "| `nd000003` | admission_review | saturated | — | — |" in md
    assert payload["rows"][0]["support_drivers"] == []


def test_wrapper_shapes_accepted(tmp_path: Path) -> None:
    ref = _write_package(tmp_path, "ideas/graphs/idea-four", worth_value=0.5)
    wrapped = {"campaign_id": "cmpn0001", "nodes": [_node("nd000004", ref=ref, value=0.5)]}
    md, payload, code = _run(tmp_path, wrapped)
    assert code == 0
    assert "`nd000004`" in md
    assert len(payload["rows"]) == 1


def test_unresolvable_ref_warns_but_still_reports(tmp_path: Path) -> None:
    ghost = f"project://ideas/graphs/missing#sha256:{'b' * 64}"
    md, payload, code = _run(tmp_path, {"nd000005": _node("nd000005", ref=ghost, value=0.3)})
    assert code == 0
    assert "| `nd000005` |" in md
    assert any("does not resolve" in w for w in payload["warnings"])


def test_percent_encoded_ref_resolves(tmp_path: Path) -> None:
    """The extractor percent-encodes ref paths; the canonical encoded form must resolve."""
    ref = _write_package(tmp_path, "ideas/graphs/idea one", worth_value=0.5)
    encoded = ref.replace("idea one", "idea%20one")
    md, payload, code = _run(tmp_path, {"nd000006": _node("nd000006", ref=encoded, value=0.5)})
    assert code == 0
    assert payload["warnings"] == []
    assert "+0.81 →" in md  # drivers were read, so the package resolved


def test_stale_exact_ir_pin_withholds_graph_data(tmp_path: Path) -> None:
    ref = _write_package(tmp_path, "ideas/graphs/idea-stale", worth_value=0.5)
    stale = ref.rsplit("#", 1)[0] + f"#sha256:{'e' * 64}"
    md, payload, code = _run(
        tmp_path,
        {"nd000008": _node("nd000008", ref=stale, value=0.5)},
    )
    assert code == 0
    row = payload["rows"][0]
    assert row["support_drivers"] == []
    assert row["graph_root_belief"] is None
    assert any("exact compiled ir.json" in warning for warning in payload["warnings"])
    assert "+0.81 →" not in md


def test_stale_unexported_root_withholds_graph_data(tmp_path: Path) -> None:
    ref = _write_package(tmp_path, "ideas/graphs/idea-unexported", worth_value=0.5)
    ir_path = tmp_path / "ideas/graphs/idea-unexported/.gaia/ir.json"
    ir = json.loads(ir_path.read_text(encoding="utf-8"))
    ir["knowledges"][0]["exported"] = False
    ir_bytes = json.dumps(ir).encode("utf-8")
    ir_path.write_bytes(ir_bytes)
    current_ref = ref.rsplit("#", 1)[0] + f"#sha256:{hashlib.sha256(ir_bytes).hexdigest()}"
    _, payload, code = _run(
        tmp_path,
        {"nd000009": _node("nd000009", ref=current_ref, value=0.5)},
    )
    assert code == 0
    assert payload["rows"][0]["support_drivers"] == []
    assert any('__all__ = ["worth"]' in warning for warning in payload["warnings"])


def test_root_escaping_ref_is_refused(tmp_path: Path) -> None:
    """'..' segments must never resolve outside the project root (writeback grammar)."""
    outside = tmp_path.parent / "outside-pkg"
    (outside / ".gaia").mkdir(parents=True, exist_ok=True)
    escape = f"project://../{outside.name}#sha256:{'d' * 64}"
    _, payload, code = _run(tmp_path, {"nd000007": _node("nd000007", ref=escape, value=0.5)})
    assert code == 0
    assert payload["rows"][0]["package_dir"] is None
    assert any("does not resolve" in w for w in payload["warnings"])


def test_package_directory_symlink_cannot_escape_project_root(tmp_path: Path) -> None:
    outside_rel = f"{tmp_path.name}-outside-report-package"
    outside_ref = _write_package(tmp_path.parent, outside_rel, worth_value=0.5)
    link = tmp_path / "ideas" / "graphs" / "linked-package"
    link.parent.mkdir(parents=True)
    try:
        link.symlink_to(tmp_path.parent / outside_rel, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"directory symlinks unavailable: {exc}")
    pin = outside_ref.rsplit("#", 1)[1]
    ref = f"project://ideas/graphs/linked-package#{pin}"

    _, payload, code = _run(
        tmp_path, {"nd000010": _node("nd000010", ref=ref, value=0.5)}
    )
    assert code == 0
    assert payload["rows"][0]["package_dir"] is None
    assert any("does not resolve" in warning for warning in payload["warnings"])


def test_package_input_symlink_cannot_escape_package(tmp_path: Path) -> None:
    ref = _write_package(tmp_path, "ideas/graphs/contained", worth_value=0.5)
    beliefs_path = tmp_path / "ideas/graphs/contained/.gaia/beliefs.json"
    outside = tmp_path.parent / f"{tmp_path.name}-outside-beliefs.json"
    beliefs_path.replace(outside)
    try:
        beliefs_path.symlink_to(outside)
    except OSError as exc:
        pytest.skip(f"file symlinks unavailable: {exc}")

    _, payload, code = _run(
        tmp_path, {"nd000011": _node("nd000011", ref=ref, value=0.5)}
    )
    assert code == 0
    row = payload["rows"][0]
    assert row["support_drivers"] == []
    assert row["graph_root_belief"] is None
    assert any("cannot read" in warning for warning in payload["warnings"])
    assert any("beliefs.json" in warning for warning in payload["warnings"])


def _extracted_node(tmp_path):
    from run_infer_and_extract import extract_posterior

    package = tmp_path / "project-graph"
    ref = _write_package(tmp_path, package.name, worth_value=0.5)
    node = _node("nd000008", ref=ref, value=0.5)
    node.update(campaign_id="01234567", revision=4)
    report_path = tmp_path / "posterior report.md"
    report_path.write_text("Posterior value: 0.500.\n")
    pin = hashlib.sha256(report_path.read_bytes()).hexdigest()
    node["literature_coverage"]["report_ref"] = f"project://posterior%20report.md#sha256:{pin}"
    materials = {}
    node["posterior"].update(extract_posterior(
        package, "worth", tmp_path, campaign_id="01234567",
        node_id=node["node_id"], revision=2, materials=materials,
    ))
    for item in materials.values():
        item.preserve()
    return node, package, materials


@pytest.mark.parametrize("change", ["ir.json", "beliefs.json", "count", "missing"])
def test_report_warns_and_names_original_snapshots_even_without_thesis(tmp_path, change):
    node, package, materials = _extracted_node(tmp_path)
    del node["idea_card"]
    before = {node["node_id"]: node}
    md, payload, _ = _run(tmp_path, before)
    row = payload["rows"][0]
    assert not row["store_graph_mismatch"] and row["posterior_status"] == "current"
    assert row["graph_evidence_count"] == row["raw_observation_count"] == 0
    assert "[graph]" in md and "⚠" not in md
    if change == "count":
        node["posterior"]["evidence_count"] += 1
    elif change == "missing":
        (package / ".gaia" / "ir.json").unlink()
    else:
        path = package / ".gaia" / change
        path.write_bytes(path.read_bytes() + b"\n")
    md, payload, _ = _run(tmp_path, before)
    row = payload["rows"][0]
    assert row["store_graph_mismatch"] and row["posterior_status"] == "stale"
    assert row["stored_posterior_status"] == "current"
    assert "⚠" in md and "status current" not in md
    assert "re-extract before allocation" in md
    assert "[graph]" not in md and not row["support_drivers"]
    for item in materials.values():
        assert item.ref in md
        assert item.snapshot.read_bytes() == item.data
    assert json.loads((tmp_path / "nodes_latest.json").read_bytes()) == before


def test_manual_posterior_without_graph_is_preserved(tmp_path):
    node = _node("nd000009", ref=None, value=0.67)
    md, payload, code = _run(tmp_path, {"nd000009": node})
    assert code == 0 and "status current" in md and "⚠" not in md
    assert not payload["warnings"]


@pytest.mark.parametrize("change", [
    "node_id", "campaign_id", "same_revision", "future", "digest", "version", "boolean_version",
    "missing_report", "unbound_report", "changed_report", "null_extraction", "wrapper", "map_key",
])
def test_extraction_mismatch_is_visible_without_changing_the_store(tmp_path, change):
    node, package, materials = _extracted_node(tmp_path)
    extraction = node["posterior"]["extraction"]
    nodes = {node["node_id"]: node}
    if change in ("node_id", "campaign_id", "same_revision", "future"):
        # Recompute the digest too, to isolate target and revision checks.
        from run_infer_and_extract import extract_posterior
        target = {key: extraction[key] for key in ("node_id", "campaign_id", "revision")}
        if change in ("node_id", "campaign_id"):
            target[change] = "00000000"
        else:
            target["revision"] = node["revision"] + int(change == "future")
        node["posterior"].update(extract_posterior(package, "worth", tmp_path, **target))
    elif change == "digest":
        extraction["digest"] = "sha256:" + "0" * 64
    elif change in ("version", "boolean_version"):
        extraction["version"] = True if change == "boolean_version" else 2
    elif change == "missing_report":
        del node["literature_coverage"]["report_ref"]
    elif change == "unbound_report":
        node["literature_coverage"]["report_ref"] = "project://posterior%20report.md"
    elif change == "changed_report":
        (tmp_path / "posterior report.md").write_text("Posterior value: 0.998.\n")
    elif change == "null_extraction":
        node["posterior"]["extraction"] = None
    elif change == "wrapper":
        nodes = {"campaign_id": "00000000", "nodes": [node]}
    else:
        nodes = {"00000000": node}

    md, payload, code = _run(tmp_path, nodes)
    assert code == 0 and payload["warnings"]
    row = payload["rows"][0]
    assert row["stored_posterior_status"] == "current" and row["posterior_status"] == "stale"
    assert row["store_graph_mismatch"] and row["graph_root_belief"] is None
    assert not row["support_drivers"] and not row["lowering_drivers"]
    assert "⚠" in md and "status current" not in md and "[graph]" not in md
    if change != "null_extraction":
        assert all(item.ref in md for item in materials.values())
    assert json.loads((tmp_path / "nodes_latest.json").read_bytes()) == nodes


def test_extracted_score_uses_wrapper_identity_and_allows_later_review(tmp_path):
    node, _, _ = _extracted_node(tmp_path)
    campaign = node.pop("campaign_id")
    md, payload, code = _run(tmp_path, {"campaign_id": campaign, "nodes": [node]})
    assert code == 0 and not payload["warnings"]
    assert node["posterior"]["extraction"]["revision"] < node["revision"] - 1
    assert "status current" in md and "[graph]" in md and "⚠" not in md
    assert payload["rows"][0]["support_drivers"]


def test_report_cannot_use_an_outside_snapshot_even_with_matching_bytes(tmp_path):
    node, _, _ = _extracted_node(tmp_path)
    report_path = tmp_path / "posterior report.md"
    outside = tmp_path.parent / f"{tmp_path.name}-outside-report.md"
    report_path.replace(outside)
    try:
        report_path.symlink_to(outside)
    except OSError as exc:
        pytest.skip(f"file symlinks unavailable: {exc}")
    md, payload, code = _run(tmp_path, {node["node_id"]: node})
    assert code == 0 and "report_ref" in md and "status current" not in md
    assert payload["rows"][0]["posterior_status"] == "stale"


def test_unbound_historical_graph_keeps_its_original_display_tolerance(tmp_path):
    ref = _write_package(tmp_path, "older graph", worth_value=0.5)
    node = _node("nd000012", ref=ref, value=0.50000000001)
    del node["posterior"]["status"]
    md, payload, code = _run(tmp_path, {node["node_id"]: node})
    assert code == 0 and not payload["warnings"]
    assert "[graph]" in md and "status current" not in md
    assert payload["rows"][0]["posterior_value"] == 0.50000000001


@pytest.mark.parametrize(("status", "failures", "blocked"), [
    ("fail", [], True),
    ("partial", ["missing source"], True),
    ("pass", ["missing source"], True),
    ("pass", [], False),
])
def test_grounding_objections_block_investment_without_relabeling_the_score(
    tmp_path, status, failures, blocked,
):
    node = _node("nd000013", ref=None, value=0.998)
    del node["idea_card"]
    node["lifecycle_state"] = "admitted"
    node["grounding_audit"] = {"status": status, "failures": failures}
    md, payload, code = _run(tmp_path, {node["node_id"]: node})
    row = payload["rows"][0]
    assert code == 0 and row["lifecycle_state"] == "admitted"
    assert row["posterior_status"] == row["stored_posterior_status"] == "current"
    assert row["posterior_value"] == 0.998 and not row["store_graph_mismatch"]
    assert ("0.998 ⚠ grounding unresolved" in md) == blocked
    assert ("Formal ranking and deep investment are blocked" in md) == blocked
    if blocked:
        reason = "Grounding audit failed" if status == "fail" else "Unresolved grounding objections"
        assert reason in md and reason in row["grounding_warning"]
        assert any(row["grounding_warning"] in w for w in payload["warnings"])
    else:
        assert not row.get("grounding_warning") and payload["warnings"] == []
