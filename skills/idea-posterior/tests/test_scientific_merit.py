"""Scientific criteria, observation accounting and historical reports, offline."""

from __future__ import annotations

import ast
import hashlib
import json
import struct

import pytest

import gaia_package_scaffold as scaffold
import idea_package_contract as contract
import posterior_writeback as writer
import render_detailed_reasoning as details
import run_infer_and_extract as extract
from test_close_prior_gate import problems, valid_matrix
from test_end_to_end import IDEA_SPECIFIC_CLAIMS
from test_extract import STRONG_REACH, write_clean_package, write_fake_gaia
from test_render_argument_graph import base_beliefs, base_ir, payload_of, run_renderer, write_package
from test_writeback import POSTERIOR, package_ir, run_main


def example(fixtures_dir):
    return json.loads((fixtures_dir / "ir_sample.json").read_bytes())


def test_six_scientific_questions_defined_before_evidence():
    expected = {
        "mechanism_insight", "novelty", "generality", "new_applications",
        "tension_resolution", "testability",
    }
    source = scaffold.render_template("comparison")
    calls = {
        n.targets[0].id: n.value for n in ast.parse(source).body
        if isinstance(n, ast.Assign) and isinstance(n.value, ast.Call)
    }
    assert set(calls) == {"worth", *expected}
    assert set(contract.SCIENTIFIC_CRITERIA) == expected
    texts = {ast.literal_eval(node.args[0]) for node in calls.values()}
    assert texts == set(IDEA_SPECIFIC_CLAIMS)
    assert texts <= contract.STOCK_REASONING_CONTENT
    assert not any(name in source for name in contract.RESOURCE_FIELDS)


@pytest.mark.parametrize("label", contract.SCIENTIFIC_CRITERIA)
def test_missing_or_duplicate_scientific_question_fails(fixtures_dir, label):
    graph = example(fixtures_dir)
    item = next(k for k in graph["knowledges"] if k.get("label") == label)
    graph["knowledges"].remove(item)
    with pytest.raises(ValueError, match=label):
        contract.require_idea_specific_reasoning_claims(graph)
    graph["knowledges"].extend([item, {**item, "id": "p::duplicate"}])
    with pytest.raises(ValueError, match=label):
        contract.require_idea_specific_reasoning_claims(graph)


def test_one_supported_axis_can_be_extracted_without_manufacturing_other_updates(
    tmp_path, fixtures_dir, capsys,
):
    graph = example(fixtures_dir)
    graph["strategies"] = graph["strategies"][:2]
    beliefs = json.loads((fixtures_dir / "beliefs_sample.json").read_bytes())
    package = write_package(tmp_path, graph, beliefs)
    result = extract.extract_posterior(package, "worth", tmp_path)
    assert result["evidence_count"] == 1
    missing = contract.unassessed_criteria(contract.audit_evidence_families(graph))
    assert set(missing) == set(contract.SCIENTIFIC_CRITERIA) - {"tension_resolution"}
    warning = capsys.readouterr().err
    assert all(name in warning for name in missing)
    assert "tension_resolution" not in warning
    assert "Unknown from the recorded observations" in details._reader_reasoning_markdown(graph)
    assert run_renderer(package).returncode == 0
    assert "Historical assessment" not in (package / "argument-graph.html").read_text()


@pytest.mark.parametrize("field", ["verification_cost", "testability_timing"])
@pytest.mark.parametrize("route", ["direct", "indirect", "title", "anchor", "id", "metadata"])
def test_old_resource_fields_never_add_scientific_evidence(tmp_path, fixtures_dir, field, route):
    graph = example(fixtures_dir)
    observation = graph["knowledges"][2]
    if route in {"direct", "indirect"}:
        observation["label"] = field
        if route == "direct":
            graph["strategies"][0]["premises"] = ["github:trial_idea::worth"]
    elif route == "title":
        observation["title"] = field.upper().replace("_", " ")
    elif route == "anchor":
        observation["metadata"]["supported_by"][0]["rationale"] += f" idea_card.{field}"
    elif route == "id":
        observation["id"] = graph["strategies"][0]["conclusion"] = "demo::" + field
    else:
        observation["metadata"][field] = 1
    package = write_package(tmp_path, graph, base_beliefs())
    data = (package / ".gaia" / "ir.json").read_bytes()
    ref = f"project://{package.name}#sha256:{hashlib.sha256(data).hexdigest()}"
    with pytest.raises(ValueError, match=field):
        contract.audit_evidence_families(graph)
    with pytest.raises(ValueError, match=field):
        extract.extract_posterior(package, "worth", tmp_path)
    with pytest.raises(ValueError, match=field):
        writer.verify_package_ref(ref, tmp_path)


@pytest.mark.parametrize("field", ["verification_cost", "testability_timing", "estimated_compute_hours_log10"])
def test_planning_advice_cannot_enter_close_prior_or_posterior(field):
    matrix = valid_matrix()
    matrix["entries"][0]["supports_subclaims"].append(field)
    assert any(field in issue for issue in problems(matrix))
    with pytest.raises(ValueError, match="verification estimates"):
        writer.validate_posterior({**POSTERIOR, field: 1})


def test_raw_preference_cannot_update_worth_directly(fixtures_dir):
    graph = example(fixtures_dir)
    graph["strategies"][0]["premises"] = ["github:trial_idea::worth"]
    with pytest.raises(ValueError, match="scientific criterion"):
        contract.require_idea_specific_reasoning_claims(graph)


@pytest.mark.parametrize("source", [
    'verification_cost = claim("One trial", title="trial")',
    'trial = claim("A trial", title="testability_timing")',
])
def test_named_resource_axis_blocks_compile_even_for_exploration(tmp_path, source, capsys):
    package = write_clean_package(tmp_path)
    next((package / "src").rglob("*.py")).write_text(source)
    assert extract.main([
        "--package", str(package), "--project-root", str(tmp_path),
        "--allow-discipline-warnings", "--gaia-bin", str(tmp_path / "absent"),
    ]) == 2
    assert "planning only" in capsys.readouterr().err


def test_compiled_graph_stops_before_inference_even_for_exploration(tmp_path, capsys):
    package = write_clean_package(tmp_path)
    (tmp_path / "ir_sample.json").write_text(json.dumps(base_ir()))
    fake = write_fake_gaia(tmp_path, tmp_path)
    assert extract.main([
        "--package", str(package), "--project-root", str(tmp_path),
        "--allow-discipline-warnings", "--gaia-bin", str(fake),
    ]) == 2
    err = capsys.readouterr().err
    assert "planning only" in err and "ok: build check" not in err
    assert not (package / ".gaia" / "beliefs.json").exists()


def test_historical_graph_remains_visible_and_cannot_be_recompiled(tmp_path, capsys):
    package = write_package(tmp_path, base_ir(), base_beliefs())
    original = {p: p.read_bytes() for p in (package / ".gaia").iterdir()}
    output = tmp_path / "historical.html"
    result = run_renderer(package, "--out", str(output))
    assert result.returncode == 0, result.stderr
    assert "Historical assessment" in output.read_text()
    assert extract.main([
        "--package", str(package), "--project-root", str(tmp_path),
        "--gaia-bin", str(tmp_path / "absent"),
    ]) == 2
    assert "planning only" in capsys.readouterr().err
    assert {p: p.read_bytes() for p in (package / ".gaia").iterdir()} == original


def test_stale_beliefs_cannot_reintroduce_an_old_axis(tmp_path, fixtures_dir):
    beliefs = json.loads((fixtures_dir / "beliefs_sample.json").read_bytes())
    beliefs["beliefs"].append({"label": "verification_cost", "belief": 0.9})
    package = write_package(tmp_path, example(fixtures_dir), beliefs)
    with pytest.raises(ValueError, match="historical planning criteria"):
        extract.extract_posterior(package, "worth", tmp_path)


def test_writeback_rechecks_science_matrix_before_rpc(tmp_path, fixtures_dir, capsys):
    def mutate(_, survey, matrix, report):
        data = json.loads(matrix.read_bytes())
        data["gaia_anchors"][0]["proposition"] = "Use idea_card.minimal_compute_plan"
        matrix.write_text(json.dumps(data))
    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=mutate) == 2
    output = capsys.readouterr()
    assert "planning field" in output.err and not output.out


def test_resource_note_does_not_change_scientific_extraction(tmp_path, fixtures_dir):
    package = write_package(
        tmp_path, example(fixtures_dir),
        json.loads((fixtures_dir / "beliefs_sample.json").read_bytes()),
    )
    target = {"campaign_id": "12345678", "node_id": "11223344", "revision": 2}
    note = tmp_path / "researcher-note.json"
    scores = []
    for hours, equipment in [(-2, "laptop"), (5, "not_yet_feasible")]:
        note.write_text(json.dumps({"minimal_compute_plan": [{
            "estimated_compute_hours_log10": hours,
            "required_infrastructure": equipment,
        }]}))
        scores.append(extract.extract_posterior(package, "worth", tmp_path, **target))
    assert scores[0]["evidence_count"] == 2
    assert scores[0] == scores[1]


def test_mixed_portfolio_reports_old_value_without_refreshing_or_counting_it(
    tmp_path, fixtures_dir,
):
    from test_portfolio_status_report import _node, _run

    history = write_package(tmp_path / "history", base_ir(), base_beliefs())
    active = write_package(
        tmp_path / "active", example(fixtures_dir),
        json.loads((fixtures_dir / "beliefs_sample.json").read_bytes()),
    )
    nodes = {}
    for node_id, package, value in [
        ("nd000001", history, 0.847), ("nd000002", active, 0.8499370175790979),
    ]:
        pin = contract.compiled_ir_pin((package / ".gaia" / "ir.json").read_bytes())
        ref = f"project://{package.relative_to(tmp_path)}#{pin}"
        nodes[node_id] = _node(node_id, ref=ref, value=value)
    before = {file: file.read_bytes() for file in history.rglob("*") if file.is_file()}
    md, rows, code = _run(tmp_path, nodes)
    assert code == 0
    historical, current = rows["rows"]
    assert historical["stored_posterior_status"] == "current"
    assert historical["posterior_status"] == "stale"
    assert historical["posterior_value"] == 0.847
    assert historical["graph_evidence_count"] is None
    assert "planning only" in md and "0.847" in md
    assert current["posterior_status"] == "current"
    assert current["graph_evidence_count"] == 2
    assert set(current["unknown_from_observations"]) == {
        "mechanism_insight", "novelty", "generality", "new_applications",
    }
    assert {file: file.read_bytes() for file in history.rglob("*") if file.is_file()} == before
    assert json.loads((tmp_path / "nodes_latest.json").read_bytes()) == nodes


def test_historical_detailed_reader_marks_prior_assessment(tmp_path):
    graph = base_ir()
    for item in graph["knowledges"]:
        for support in item.get("metadata", {}).get("supported_by", []):
            support["rationale"] = support["rationale"].replace("graph-demo", item["label"])
    package = write_package(tmp_path, graph, base_beliefs())
    data = (package / ".gaia" / "ir.json").read_bytes()
    assert contract.HISTORICAL_NOTICE in details._reader_reasoning_markdown(json.loads(data))
    assert (package / ".gaia" / "ir.json").read_bytes() == data


@pytest.mark.parametrize("kind", ["observation", "prior", "reverse", "extra_factor"])
def test_root_bypasses_block_counting_extraction_and_writeback(tmp_path, fixtures_dir, kind):
    graph = example(fixtures_dir)
    root = graph["knowledges"][0]
    criterion = graph["knowledges"][1]
    edge = graph["strategies"][1]
    graph["strategies"] = []
    if kind == "observation":
        root["metadata"]["supported_by"] = [{
            "pattern": "observation",
            "rationale": "evidence_family: direct; correlation_model: single; anchor: trial",
        }]
    elif kind == "prior":
        root["metadata"]["prior"] = 0.9
    elif kind == "reverse":
        graph["strategies"].append({
            **edge, "premises": [criterion["id"]], "conclusion": root["id"],
        })
    else:
        graph["strategies"].append({**edge, "type": "exclusive"})
    beliefs = json.loads((fixtures_dir / "beliefs_sample.json").read_bytes())
    package = write_package(tmp_path, graph, beliefs)
    digest = contract.compiled_ir_pin((package / ".gaia" / "ir.json").read_bytes())
    ref = f"project://{package.name}#{digest}"
    with pytest.raises(ValueError, match="worth"):
        contract.require_idea_specific_reasoning_claims(graph)
    with pytest.raises(ValueError, match="worth"):
        contract.audit_evidence_families(graph)
    with pytest.raises(ValueError, match="worth"):
        extract.extract_posterior(package, "worth", tmp_path)
    with pytest.raises(ValueError, match="worth"):
        writer.verify_package_ref(ref, tmp_path)


@pytest.mark.parametrize("call", [
    'observe(result, rationale="evidence_family: direct; correlation_model: single; anchor: test")',
    'register_prior(result, value=0.9, justification="anchor: test")',
    'infer(result, hypothesis=novelty, p_e_given_h=0.75, p_e_given_not_h=0.25, '
    'rationale="reader_reasoning: reverse. anchor: test")',
])
def test_authoring_scan_checks_worth_by_title(call):
    source = 'result = claim("A precise scientific advance.", title="worth")\n' + call
    issues, _ = extract.scan_discipline(source)
    assert any("worth may only" in issue for issue in issues)


def test_unobserved_root_and_criterion_prior_remain_legal(fixtures_dir):
    graph = example(fixtures_dir)
    graph["strategies"] = []
    graph["knowledges"][1]["metadata"]["prior"] = 0.7
    contract.require_idea_specific_reasoning_claims(graph)
    records = contract.audit_evidence_families(graph)
    assert contract.unassessed_criteria(records) == list(contract.SCIENTIFIC_CRITERIA)
    assert contract.count_root_evidence_families(records) == 0


def test_unbound_score_cannot_declare_scientific_scope():
    with pytest.raises(ValueError, match="assessment_scope"):
        writer.validate_posterior({**POSTERIOR, "assessment_scope": "scientific_merit"})


def receipt_digest(posterior, *, scoped):
    """Reconstruct the canonical payload independently of the extractor."""
    fields = dict(posterior["extraction"])
    del fields["digest"]
    fields.update(
        gaia_package_ref=posterior["gaia_package_ref"],
        evidence_count=posterior["evidence_count"],
        value_hex=struct.pack("!d", posterior["value"]).hex(),
    )
    if scoped:
        fields["assessment_scope"] = "scientific_merit"
    data = json.dumps(fields, sort_keys=True, separators=(",", ":")).encode()
    return "sha256:" + hashlib.sha256(data).hexdigest()


@pytest.mark.parametrize("change", ["old", "relabelled", "removed", "other"])
def test_no_scientific_writeback_without_a_scope_bound_digest(
    tmp_path, fixtures_dir, capsys, change,
):
    def alter(root, *_):
        path = root / "posterior.json"
        p = json.loads(path.read_bytes())
        assert p["assessment_scope"] == "scientific_merit"
        assert p["extraction"]["digest"] == receipt_digest(p, scoped=True)
        if change in ("old", "relabelled"):
            p["extraction"]["digest"] = receipt_digest(p, scoped=False)
        if change in ("old", "removed"):
            del p["assessment_scope"]
        if change == "other":
            p["assessment_scope"] = "planning"
        path.write_text(json.dumps(p))

    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=alter) == 2
    err = capsys.readouterr().err
    assert "assessment_scope" in err or "extraction inputs" in err
    assert "using idempotency key" not in err
    assert not (tmp_path / "artifacts" / "idea-posterior").exists()


def test_portfolio_retains_old_receipt_without_assigning_scientific_scope(tmp_path):
    from test_portfolio_status_report import _extracted_node, _run

    node, _, _ = _extracted_node(tmp_path)
    data = {node["node_id"]: node}
    p = node["posterior"]
    del p["assessment_scope"]
    p["extraction"]["digest"] = receipt_digest(p, scoped=False)
    md, payload, code = _run(tmp_path, data)
    row = payload["rows"][0]
    assert code == 0 and not payload["warnings"]
    assert row["assessment_scope"] is None and "historical only" in md
    assert json.loads((tmp_path / "nodes_latest.json").read_bytes()) == data
    p["assessment_scope"] = "scientific_merit"
    _, payload, _ = _run(tmp_path, data)
    assert payload["rows"][0]["store_graph_mismatch"]
    assert any("digest" in warning for warning in payload["warnings"])


@pytest.mark.parametrize("names,distinct", [
    ("first; first; first.", False),
    ("First  area; FIRST area; first area.", False),
    ("A | Ａ | B.", False),
    ("项一；项二；项一。", False),
    ("first; second; second. Other prose; extra.", False),
    ("first; second; third.", True),
    ("first | first | second | third.", True),
    ("项一；项二；项三。", True),
])
def test_generality_counts_distinct_names_at_authoring_and_extraction(
    names, distinct, fixtures_dir, tmp_path,
):
    clause = f"domains: {names} "
    issues, _ = extract.scan_discipline(STRONG_REACH.format(clause=clause))
    assert (not issues) == distinct
    graph = example(fixtures_dir)
    edge, link = graph["strategies"][2:]
    link["conclusion"] = "github:trial_idea::generality"
    edge["premises"] = [link["conclusion"]]
    edge["conditional_probabilities"] = [0.03, 0.9]
    edge["steps"][0]["reasoning"] = f"reader_reasoning: {clause}broad reach. anchor: trial"
    package = write_package(tmp_path, graph, json.loads((fixtures_dir / "beliefs_sample.json").read_bytes()))
    if distinct:
        assert extract.extract_posterior(package, "worth", tmp_path)["evidence_count"] == 2
    else:
        with pytest.raises(ValueError, match="three distinct"):
            extract.extract_posterior(package, "worth", tmp_path)
        assert contract.display_evidence_families(graph)
        edge["conditional_probabilities"] = [0.9, 0.03]
        assert contract.audit_evidence_families(graph)  # lowering is not promotion


@pytest.mark.parametrize("case,expected_count", [
    ("paper", 1), ("artifact", 1), ("disconnected", 0), ("neutral", 0),
    ("missing", None), ("ambiguous", None), ("untyped", None),
    ("wrong_source", None), ("wrong_proposition", None), ("missing_quote", None),
    ("missing_locator", None), ("paper_as_artifact", None),
    ("version_as_artifact", None), ("doi_as_artifact", None),
])
def test_writeback_checks_observation_sources_only_on_informative_paths(
    case, expected_count, tmp_path, fixtures_dir, capsys,
):
    def change(root, survey, matrix_file, report):
        matrix = json.loads(matrix_file.read_bytes())
        row = matrix["gaia_anchors"][0]
        source = row["source_link"]
        anchor = f"claim_grounding {source}"
        text = row["proposition"].replace(" ", "  ")
        if case in {"artifact", "disconnected", "neutral", "missing"}:
            del matrix["gaia_anchors"]
        if case == "artifact":
            anchor = "artifact runs/trial/response.json"
        elif case == "paper_as_artifact":
            anchor = f"artifact {source}"
        elif case == "version_as_artifact":
            anchor = "artifact https://arxiv.org/pdf/2601.00001v3.pdf"
        elif case == "doi_as_artifact":
            anchor = "artifact https://doi.org/10.48550/arXiv.2601.00001"
        elif case == "ambiguous":
            matrix["gaia_anchors"].append({**row, "locator": "section 4"})
        elif case == "untyped":
            anchor = source
        elif case == "wrong_proposition":
            text = "The same comparison leaves the result undecided."
        elif case == "wrong_source":
            anchor = "claim_grounding https://source.example/another"
        elif case in {"missing_quote", "missing_locator"}:
            del row[case.removeprefix("missing_")]
        matrix_file.write_text(json.dumps(matrix))

        graph = package_ir()
        ids = {k["label"]: k["id"] for k in graph["knowledges"]}
        worth, testability = ids["worth"], ids["testability"]
        obs, intermediate = "pkg::result", "pkg::support"
        graph["knowledges"].extend([
            {"id": obs, "type": "claim", "content": text, "metadata": {"supported_by": [{
                "pattern": "observation",
                "rationale": f"evidence_family: trial; correlation_model: single; anchor: {anchor}",
            }]}},
            {"id": intermediate, "type": "claim", "content": "The two outputs are distinguishable."},
        ])
        for hypothesis, evidence in [(intermediate, obs), (testability, intermediate), (worth, testability)]:
            if case == "disconnected" and hypothesis == worth:
                continue
            neutral = case == "neutral" and hypothesis == testability
            graph["strategies"].append({
                "type": "infer", "premises": [hypothesis], "conclusion": evidence,
                "conditional_probabilities": [0.5, 0.5] if neutral else [0.25, 0.75],
                "steps": [{"reasoning": "reader_reasoning: The predictions differ. anchor: comparison"}],
            })
        pkg = root / "example-idea-gaia"
        (pkg / ".gaia" / "ir.json").write_text(json.dumps(graph))
        value = extract.extract_posterior(
            pkg, "worth", root, campaign_id="campaign-1", node_id="node-7", revision=2,
        )
        (root / "posterior.json").write_text(json.dumps(value))

    code = run_main(tmp_path, fixtures_dir, close_prior_mutator=change)
    out = capsys.readouterr()
    if expected_count is None:
        assert code == 2 and not out.out and "using idempotency key" not in out.err
        assert "gaia_anchors" in out.err or "observation 'pkg::result' on testability" in out.err
        assert not (tmp_path / "artifacts" / "idea-posterior").exists()
    else:
        assert code == 0, out.err
        params = json.loads(out.out)["result"]["echo"]["params"]
        assert params["posterior"]["evidence_count"] == expected_count


@pytest.mark.parametrize("change", [
    "duplicate", "reversed", "missing_label", "wrong_id", "wrong_hash", "boolean",
])
def test_readers_and_extractor_refuse_the_same_conflicting_beliefs(
    tmp_path, fixtures_dir, capsys, change,
):
    graph = example(fixtures_dir)
    beliefs = json.loads((fixtures_dir / "beliefs_sample.json").read_bytes())
    root = next(row for row in beliefs["beliefs"] if row.get("label") == "worth")
    root["belief"] = 0.2
    if change in {"duplicate", "reversed"}:
        beliefs["beliefs"].append({**root, "label": "other", "belief": 0.9})
        if change == "reversed":
            beliefs["beliefs"].reverse()
    elif change == "missing_label":
        del root["label"]
    elif change == "wrong_id":
        root["knowledge_id"] = "different::worth"
    elif change == "boolean":
        root["belief"] = True
    else:
        beliefs["ir_hash"] = "sha256:" + "f" * 64
    package = write_package(tmp_path, graph, beliefs)
    with pytest.raises(ValueError) as exc:
        extract.extract_posterior(package, "worth", tmp_path)
    capsys.readouterr()
    result = run_renderer(package)
    assert result.returncode == 2 and str(exc.value) in result.stderr
    assert not (package / "argument-graph.html").exists()
    docs = package / "docs"
    docs.mkdir()
    (docs / details.MARKDOWN_NAME).write_text("# Example")
    assert details.main(["--package", str(package), "--pandoc-bin", "absent"]) == 2
    assert str(exc.value) in capsys.readouterr().err
    assert not (docs / details.MANIFEST_NAME).exists()
    assert not (docs / details.HTML_NAME).exists()


@pytest.mark.parametrize("change", ["duplicate", "wrong_hash"])
def test_writeback_rejects_conflicting_beliefs_before_sending(tmp_path, fixtures_dir, capsys, change):
    def mutate(root, *_):
        path = root / "example-idea-gaia" / ".gaia" / "beliefs.json"
        beliefs = json.loads(path.read_bytes())
        if change == "duplicate":
            beliefs["beliefs"].append({**beliefs["beliefs"][0], "label": "other", "belief": 0.9})
        else:
            beliefs["ir_hash"] = "sha256:" + "0" * 64
        path.write_text(json.dumps(beliefs))

    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=mutate) == 2
    caught = capsys.readouterr()
    assert "beliefs.json" in caught.err and "using idempotency key" not in caught.err
    assert not caught.out and not (tmp_path / "artifacts" / "idea-posterior").exists()


def test_reader_uses_export_even_if_another_component_has_a_higher_belief(tmp_path, fixtures_dir):
    graph = example(fixtures_dir)
    graph["strategies"] = graph["strategies"][:1]  # a disconnected criterion has an incoming edge
    beliefs = json.loads((fixtures_dir / "beliefs_sample.json").read_bytes())
    beliefs["ir_hash"] = graph["ir_hash"]
    root = next(row for row in beliefs["beliefs"] if row.get("label") == "worth")
    root["belief"] = 0.2
    package = write_package(tmp_path, graph, beliefs)
    assert extract.extract_posterior(package, "worth", tmp_path)["value"] == 0.2
    rendered = run_renderer(package)
    assert rendered.returncode == 0, rendered.stderr
    page = (package / "argument-graph.html").read_text()
    nodes = payload_of(page)["nodes"]
    assert [kid for kid, row in nodes.items() if row["role"] == "root"] == [root["knowledge_id"]]
    assert nodes[root["knowledge_id"]]["belief"] == 0.2
    assert '<span class="posterior-pill">worth 0.200</span>' in page
    (package / ".gaia" / "compile_metadata.json").write_text(json.dumps({"ir_hash": "stale"}))
    refused = run_renderer(package)
    assert refused.returncode == 2 and "compile_metadata.json" in refused.stderr
    assert (package / "argument-graph.html").read_text() == page


def test_rendering_cannot_overwrite_historical_pages_even_on_failure(tmp_path, capsys):
    package = write_package(tmp_path, base_ir(), base_beliefs())
    graph_page = package / "argument-graph.html"
    graph_page.write_bytes(b"archived graph")
    docs = package / "docs"
    docs.mkdir()
    for name in (details.HTML_NAME, details.MANIFEST_NAME, details.MARKDOWN_NAME):
        (docs / name).write_bytes(b"archived page")
    before = {p: p.read_bytes() for p in package.rglob("*") if p.is_file()}
    for args in ((), ("--out", str(graph_page)), ("--out", str(docs / details.HTML_NAME))):
        result = run_renderer(package, *args)
        assert result.returncode == 2 and "fresh path" in result.stderr
    assert details.main(["--package", str(package)]) == 2
    assert "historical detailed page" in capsys.readouterr().err
    assert {p: p.read_bytes() for p in package.rglob("*") if p.is_file()} == before
    assert run_renderer(package, "--out", str(tmp_path / "fresh.html")).returncode == 0
    assert "Historical assessment" in (tmp_path / "fresh.html").read_text()


@pytest.mark.parametrize("case", ["missing_labels", "wrong_label", "ambiguous"])
def test_only_history_can_display_an_unambiguous_id_without_a_label(tmp_path, case):
    beliefs = base_beliefs()
    for row in beliefs["beliefs"]:
        del row["label"]
    root = beliefs["beliefs"][0]
    if case == "wrong_label":
        root["label"] = "other"
    if case == "ambiguous":
        beliefs["beliefs"].append({**root, "belief": 0.12})
    with pytest.raises(ValueError):
        extract.extract_worth_belief(beliefs, "worth", root_id=root["knowledge_id"])
    package = write_package(tmp_path, base_ir(), beliefs)
    output = tmp_path / "history.html"
    result = run_renderer(package, "--out", str(output))
    if case == "missing_labels":
        assert result.returncode == 0, result.stderr
        assert payload_of(output.read_text())["nodes"][root["knowledge_id"]]["belief"] == root["belief"]
    else:
        assert result.returncode == 2 and not output.exists()


@pytest.mark.parametrize("case", ["missing_ir", "missing_hash", "bad_hash", "malformed", "current"])
def test_cleanup_requires_a_known_writable_package(tmp_path, fixtures_dir, capsys, case):
    graph = example(fixtures_dir) if case == "current" else base_ir()
    package = write_package(tmp_path, graph, base_beliefs())
    ir = package / ".gaia" / "ir.json"
    if case == "missing_ir":
        ir.unlink()
    elif case == "malformed":
        ir.write_text("{")
    elif case in ("bad_hash", "missing_hash"):
        del graph["ir_hash"]
        if case == "bad_hash":
            graph["ir_hash"] = "invalid"
        ir.write_text(json.dumps(graph))
    docs = package / "docs"
    docs.mkdir()
    originals = {
        docs / filename: filename.encode()
        for filename in (details.MANIFEST_NAME, details.HTML_NAME, details.LEGACY_STAMP_NAME)
    }
    for path, data in originals.items():
        path.write_bytes(data)
    # A current package with missing Markdown must invalidate the stale page.
    assert details.main(["--package", str(package)]) == 2
    error = capsys.readouterr().err
    if case == "current":
        assert "missing or escaping fresh detailed-reasoning Markdown" in error
        assert all(not path.exists() for path in originals)
    else:
        assert "IR" in error or "ir.json" in error
        assert {path: path.read_bytes() for path in originals} == originals
