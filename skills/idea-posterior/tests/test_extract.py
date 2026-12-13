"""Tests for run_infer_and_extract.py parsing against checked-in fixtures."""

from __future__ import annotations

import json
import hashlib
import shutil

import pytest

from idea_package_contract import observation_rationale_parts
import run_infer_and_extract as extract


@pytest.fixture()
def beliefs(fixtures_dir) -> dict:
    return json.loads((fixtures_dir / "beliefs_sample.json").read_text())


@pytest.fixture()
def ir(fixtures_dir) -> dict:
    return json.loads((fixtures_dir / "ir_sample.json").read_text())


def test_worth_belief_extracted_by_label(beliefs) -> None:
    value = extract.extract_worth_belief(beliefs, "worth")
    assert value == pytest.approx(0.8499370175790979)


def test_custom_worth_label(beliefs) -> None:
    value = extract.extract_worth_belief(beliefs, "tension_resolution")
    assert value == pytest.approx(0.9374212719738726)


def test_missing_worth_label_lists_available_labels(beliefs) -> None:
    for entry in beliefs["beliefs"]:
        if entry["label"] == "worth":
            entry["label"] = "renamed"
    with pytest.raises(ValueError) as excinfo:
        extract.extract_worth_belief(beliefs, "worth")
    message = str(excinfo.value)
    assert "ev_tension" in message and "renamed" in message


def test_out_of_range_belief_rejected(beliefs) -> None:
    for entry in beliefs["beliefs"]:
        if entry["label"] == "worth":
            entry["belief"] = 1.7
    with pytest.raises(ValueError, match="not in"):
        extract.extract_worth_belief(beliefs, "worth")


def test_observation_count_from_ir(ir) -> None:
    assert extract.count_observations(ir) == 2


def test_observation_count_ignores_non_observation_supports(ir) -> None:
    ir["knowledges"][2]["metadata"]["supported_by"][0]["pattern"] = "inference"
    assert extract.count_observations(ir) == 1


def evidence_family_ir(*, modeled_shared: bool) -> dict:
    worth = "p::worth"
    criterion = "p::criterion"
    other = "p::other"
    shared = "p::shared_input"
    ev_one = "p::ev_one"
    ev_two = "p::ev_two"
    model = "single"

    def observation(kid: str, label: str) -> dict:
        return {
            "id": kid,
            "label": label,
            "type": "claim",
            "exported": False,
            "metadata": {
                "supported_by": [
                    {
                        "pattern": "observation",
                        "rationale": (
                            f"evidence_family: reused-result; "
                            f"correlation_model: {model}; anchor: fixture"
                        ),
                    }
                ]
            },
        }

    knowledges = [
        {
            "id": worth,
            "label": "worth",
            "type": "claim",
            "content": (
                "The repeated-result comparison merits verification because "
                "it can distinguish the recorded alternatives."
            ),
            "exported": True,
        },
        {"id": criterion, "label": "generality", "type": "claim", "content": "The response sign also distinguishes a second pair of explanations.", "exported": False},
        {"id": other, "label": "novelty", "type": "claim", "content": "The prior study leaves the sign of the response open.", "exported": False},
        observation(ev_one, "ev_one"),
        observation(ev_two, "ev_two"),
        {
            "id": "p::tension_resolution",
            "label": "tension_resolution",
            "type": "claim",
            "content": "The repeated-result comparison resolves one stated part of the recorded disagreement.",
            "exported": False,
        },
        {
            "id": "p::mechanism_insight",
            "label": "mechanism_insight",
            "type": "claim",
            "content": "The compared mechanisms predict distinguishable responses under the recorded condition.",
            "exported": False,
        },
        {
            "id": "p::testability",
            "label": "testability",
            "type": "claim",
            "content": "The explanations predict opposite signs for the recorded response.",
            "exported": False,
        },
        {
            "id": "p::new_applications",
            "label": "new_applications",
            "type": "claim",
            "content": "The response sign would distinguish two interpretations of a second measurement.",
            "exported": False,
        },
    ]
    strategies = []

    def add(source: str, target: str, index: int) -> None:
        strategies.append(
            {
                "type": "infer",
                "premises": [target],
                "conclusion": source,
                "conditional_probabilities": [0.09, 0.9],
                "steps": [
                    {
                        "reasoning": "reader_reasoning: the source updates the "
                        f"target. anchor: fixture {index}"
                    }
                ],
                "strategy_id": f"infer_{index}",
            }
        )

    if modeled_shared:
        knowledges.append(
            {"id": shared, "label": "shared_input", "type": "claim", "exported": False}
        )
        add(ev_one, shared, 1)
        add(ev_two, shared, 2)
        add(shared, criterion, 3)
        add(criterion, worth, 4)
    else:
        add(ev_one, criterion, 1)
        add(criterion, worth, 2)
        add(ev_two, other, 3)
        add(other, worth, 4)
    return {
        "ir_hash": "sha256:" + "a" * 64,
        "knowledges": knowledges,
        "strategies": strategies,
    }


def test_rephrased_observations_from_one_family_are_not_independent_votes() -> None:
    with pytest.raises(ValueError, match="evidence family 'reused-result' is reused"):
        extract.audit_evidence_families(evidence_family_ir(modeled_shared=False))


def test_gaia_generative_infer_is_inverted_for_reader_evidence_flow() -> None:
    ir = evidence_family_ir(modeled_shared=False)
    ir["knowledges"] = [
        item for item in ir["knowledges"] if item.get("id") != "p::ev_two"
    ]
    ir["strategies"] = [
        strategy
        for strategy in ir["strategies"]
        if strategy.get("conclusion") != "p::ev_two"
        and strategy.get("conclusion") != "p::other"
    ]
    records = extract.audit_evidence_families(ir)
    # Gaia stores hypothesis -> possible evidence as premise -> conclusion.
    # The audit intentionally follows the inverse ev_one -> criterion -> worth.
    assert records["p::ev_one"]["root_target"] == "p::criterion"
    assert records["p::ev_one"]["root_path_count"] == 1


def test_reused_evidence_family_still_fails_when_arrows_meet_at_one_claim() -> None:
    with pytest.raises(ValueError, match="would multiply those likelihoods"):
        extract.audit_evidence_families(evidence_family_ir(modeled_shared=True))


@pytest.mark.parametrize(
    "rationale",
    (
        "evidence_family: good; evidence_family: BAD; "
        "correlation_model: single; anchor: fixture",
        "evidence_family: good; correlation_model: single; "
        "correlation_model: bogus; anchor: fixture",
    ),
)
def test_evidence_family_parser_rejects_malformed_duplicate_declarations(
    rationale,
) -> None:
    with pytest.raises(ValueError, match="exactly one"):
        extract.parse_evidence_family_rationale(rationale)


@pytest.mark.parametrize(
    "rationale",
    (
        "evidence_family: valid-family; correlation_model: single-extra; anchor: fixture",
        "evidence_family: invalid-; correlation_model: single; anchor: fixture",
    ),
)
def test_evidence_family_parser_rejects_valid_prefix_with_invalid_suffix(
    rationale,
) -> None:
    with pytest.raises(ValueError, match="exactly one"):
        extract.parse_evidence_family_rationale(rationale)


def test_evidence_family_parser_accepts_spacing_around_sentinel_colons() -> None:
    assert extract.parse_evidence_family_rationale(
        "evidence_family : spaced-token; correlation_model : single; "
        "anchor: fixture"
    ) == ("spaced-token", "single")


def test_observation_rationale_parts_hide_contract_sentinels_from_context() -> None:
    assert observation_rationale_parts(
        "evidence_family: checked-result; correlation_model: single; "
        "The calculation resolves the scoped comparison. anchor: report.md"
    ) == (
        "checked-result",
        "single",
        "The calculation resolves the scoped comparison.",
        "report.md",
    )


@pytest.mark.parametrize(
    "rationale",
    (
        "evidence_family: checked-result; correlation_model: single; no anchor",
        "evidence_family: checked-result; correlation_model: single; anchor:   ",
    ),
)
def test_observation_rationale_requires_nonempty_anchor(rationale) -> None:
    with pytest.raises(ValueError, match="non-empty anchor"):
        observation_rationale_parts(rationale)


def test_correlation_model_rejects_unsupported_shared_declaration() -> None:
    ir = evidence_family_ir(modeled_shared=False)
    ir["knowledges"] = [
        item for item in ir["knowledges"] if item.get("id") != "p::ev_two"
    ]
    ir["strategies"] = [
        strategy
        for strategy in ir["strategies"]
        if strategy.get("conclusion") != "p::ev_two"
    ]
    rationale = ir["knowledges"][3]["metadata"]["supported_by"][0]["rationale"]
    ir["knowledges"][3]["metadata"]["supported_by"][0]["rationale"] = (
        rationale.replace("correlation_model: single", "correlation_model: shared:missing")
    )
    with pytest.raises(ValueError, match="does not encode a joint likelihood"):
        extract.audit_evidence_families(ir)


def test_one_observation_cannot_branch_into_multiple_worth_updates() -> None:
    ir = evidence_family_ir(modeled_shared=True)
    ir["knowledges"] = [
        item for item in ir["knowledges"] if item.get("id") != "p::ev_two"
    ]
    ir["strategies"] = [
        strategy
        for strategy in ir["strategies"]
        if strategy.get("conclusion") != "p::ev_two"
    ]
    ir["strategies"].extend(
        [
            {
                "type": "infer",
                "premises": ["p::other"],
                "conclusion": "p::shared_input",
                "conditional_probabilities": [0.25, 0.75],
                "steps": [
                    {
                        "reasoning": "reader_reasoning: the same evidence path "
                        "branches to another criterion. anchor: fixture"
                    }
                ],
            },
            {
                "type": "infer",
                "premises": ["p::worth"],
                "conclusion": "p::other",
                "conditional_probabilities": [0.25, 0.75],
                "steps": [
                    {
                        "reasoning": "reader_reasoning: the second criterion also "
                        "updates worth. anchor: fixture"
                    }
                ],
            },
        ]
    )
    with pytest.raises(ValueError, match="more than one likelihood-bearing path"):
        extract.audit_evidence_families(ir)


def test_evidence_family_audit_rejects_any_reader_flow_cycle() -> None:
    ir = evidence_family_ir(modeled_shared=True)
    ir["strategies"].append(
        {
            "type": "infer",
            "premises": ["p::shared_input"],
            "conclusion": "p::criterion",
            "conditional_probabilities": [0.09, 0.9],
            "steps": [
                {
                    "reasoning": "reader_reasoning: the back edge creates a "
                    "cycle. anchor: fixture"
                }
            ],
        }
    )
    with pytest.raises(ValueError, match="contains a cycle"):
        extract.audit_evidence_families(ir)


@pytest.mark.parametrize("bad_id", (123, ["not", "scalar"], ""))
def test_compiled_knowledge_ids_must_be_nonempty_strings(bad_id) -> None:
    ir = evidence_family_ir(modeled_shared=False)
    ir["knowledges"][0]["id"] = bad_id
    with pytest.raises(ValueError, match="id must be a non-empty string"):
        extract.audit_evidence_families(ir)


@pytest.mark.parametrize("bad_probability", ("0.9", True, -0.1, 1.1, float("inf")))
def test_compiled_infer_probabilities_must_be_finite_unit_interval(
    bad_probability,
) -> None:
    ir = evidence_family_ir(modeled_shared=False)
    ir["strategies"][0]["conditional_probabilities"][0] = bad_probability
    with pytest.raises(ValueError, match="finite conditional probabilities"):
        extract.audit_evidence_families(ir)


def test_extract_posterior_end_shape(tmp_path, fixtures_dir) -> None:
    gaia_dir = tmp_path / "pkg" / ".gaia"
    gaia_dir.mkdir(parents=True)
    shutil.copy(fixtures_dir / "beliefs_sample.json", gaia_dir / "beliefs.json")
    shutil.copy(fixtures_dir / "ir_sample.json", gaia_dir / "ir.json")

    posterior = extract.extract_posterior(tmp_path / "pkg", "worth", tmp_path)

    assert set(posterior) == {"value", "evidence_count", "gaia_package_ref"}
    assert posterior["value"] == pytest.approx(0.8499370175790979)
    assert posterior["evidence_count"] == 2
    # Machine-portable on purpose: project-relative, never this machine's
    # absolute path (synced projects land at different absolute paths).
    assert posterior["gaia_package_ref"] == (
        "project://pkg"
        "#sha256:"
        + hashlib.sha256((gaia_dir / "ir.json").read_bytes()).hexdigest()
    )


@pytest.mark.parametrize("claim", [
    "The idea merits sustained verification effort.",
    "The idea would make a substantive\nscientific contribution.",
    "The idea would make a\t substantive\u00a0scientific contribution.",
])
def test_extract_posterior_rejects_unchanged_scaffold_claim(
    tmp_path, fixtures_dir, claim
) -> None:
    gaia_dir = tmp_path / "pkg" / ".gaia"
    gaia_dir.mkdir(parents=True)
    shutil.copy(fixtures_dir / "beliefs_sample.json", gaia_dir / "beliefs.json")
    ir = json.loads((fixtures_dir / "ir_sample.json").read_text(encoding="utf-8"))
    next(item for item in ir["knowledges"] if item.get("label") == "worth")[
        "content"
    ] = claim
    (gaia_dir / "ir.json").write_text(json.dumps(ir), encoding="utf-8")

    with pytest.raises(ValueError, match="generic axis text"):
        extract.extract_posterior(tmp_path / "pkg", "worth", tmp_path)


def test_scaffold_check_preserves_a_qualified_proposition(ir) -> None:
    worth = next(item for item in ir["knowledges"] if item.get("label") == "worth")
    claim = "The idea would make a substantive\nscientific contribution by predicting a sign reversal."
    worth["content"] = claim
    extract.require_idea_specific_reasoning_claims(ir)
    assert worth["content"] == claim


def test_extract_posterior_requires_artifacts(tmp_path) -> None:
    (tmp_path / "pkg").mkdir()
    with pytest.raises(FileNotFoundError, match="run the inference stages"):
        extract.extract_posterior(tmp_path / "pkg", "worth", tmp_path)


def test_extract_posterior_rejects_unmarked_infer_reasoning(
    tmp_path, fixtures_dir
) -> None:
    gaia_dir = tmp_path / "pkg" / ".gaia"
    gaia_dir.mkdir(parents=True)
    shutil.copy(fixtures_dir / "beliefs_sample.json", gaia_dir / "beliefs.json")
    ir = json.loads((fixtures_dir / "ir_sample.json").read_text(encoding="utf-8"))
    ir["strategies"][0]["steps"][0]["reasoning"] = (
        "The criterion is satisfied. anchor: fixture"
    )
    (gaia_dir / "ir.json").write_text(json.dumps(ir), encoding="utf-8")

    with pytest.raises(ValueError, match="reader_reasoning:"):
        extract.extract_posterior(tmp_path / "pkg", "worth", tmp_path)


def test_extract_posterior_requires_canonical_gaia_ir_hash(
    tmp_path, fixtures_dir
) -> None:
    gaia_dir = tmp_path / "pkg" / ".gaia"
    gaia_dir.mkdir(parents=True)
    shutil.copy(fixtures_dir / "beliefs_sample.json", gaia_dir / "beliefs.json")
    ir = json.loads((fixtures_dir / "ir_sample.json").read_text(encoding="utf-8"))
    ir.pop("ir_hash")
    (gaia_dir / "ir.json").write_text(json.dumps(ir), encoding="utf-8")

    with pytest.raises(ValueError, match="canonical Gaia ir_hash"):
        extract.extract_posterior(tmp_path / "pkg", "worth", tmp_path)


def test_package_ref_is_project_relative_and_quoted(tmp_path) -> None:
    pkg = tmp_path / "argument graphs" / "my-idea-gaia"  # space on purpose
    pkg.mkdir(parents=True)
    ref = extract.package_ref(pkg, tmp_path, "sha256:" + "a" * 64)
    assert ref == (
        "project://argument%20graphs/my-idea-gaia#sha256:" + "a" * 64
    )


def test_package_ref_refuses_escape_and_root_package(tmp_path) -> None:
    outside = tmp_path / "elsewhere" / "pkg"
    outside.mkdir(parents=True)
    root = tmp_path / "proj"
    root.mkdir()
    with pytest.raises(ValueError, match="not under the project root"):
        extract.package_ref(outside, root, "sha256:" + "a" * 64)
    with pytest.raises(ValueError, match="IS the project root"):
        extract.package_ref(root, root, "sha256:" + "a" * 64)


def test_find_project_root_walks_up_to_nullius_marker(tmp_path) -> None:
    (tmp_path / ".nullius").mkdir()
    nested = tmp_path / "argument-graphs" / "x-gaia"
    nested.mkdir(parents=True)
    assert extract.find_project_root(nested) == tmp_path


def test_find_project_root_none_without_marker(project_without_marker) -> None:
    tmp_path = project_without_marker
    nested = tmp_path / "argument-graphs" / "x-gaia"
    nested.mkdir(parents=True)
    assert extract.find_project_root(nested) is None


def test_main_requires_a_project_root(project_without_marker, capsys) -> None:
    tmp_path = project_without_marker
    # Checked before gaia is even resolved: without a portable base there
    # is nothing worth extracting into the store.
    package = tmp_path / "pkg"
    package.mkdir()
    code = extract.main(
        ["--package", str(package), "--gaia-bin", str(tmp_path / "no-gaia")]
    )
    assert code == 2
    assert "no project root found" in capsys.readouterr().err


CLEAN_MODULE = '''
from gaia.engine.lang import claim, infer, observe, register_prior

worth = claim("The idea merits sustained verification effort.", title="worth")
sub = claim("A sub-criterion holds.", title="sub")
ev = observe("An anchored fact.", rationale="evidence_family: anchored-fact; correlation_model: single; context. anchor: survey artifact")
infer(ev, hypothesis=sub, p_e_given_h=0.90, p_e_given_not_h=0.09,
      rationale="reader_reasoning: the checked fact is expected under the sub-criterion; substantial grade. anchor: survey artifact")
register_prior(sub, value=0.7,
               justification="external estimate. anchor: cited source")
'''


def test_discipline_scan_passes_clean_module() -> None:
    assert extract.scan_discipline(CLEAN_MODULE) == ([], [])


def test_rationale_markers_agree_across_source_compiled_graph_and_readers(ir):
    import render_argument_graph as graph
    import render_detailed_reasoning as details
    from validate_close_prior_gate import validate_tension_resolution_consistency

    source = CLEAN_MODULE.replace("anchor:", "Anchor ：").replace("reader_reasoning:", "Reader_reasoning :")
    assert extract.scan_discipline(source) == ([], [])
    observation = "Evidence_family ： result-2； Correlation_model : single； 依据见原文。Anchor ： artifact Trial²"
    assert observation_rationale_parts(observation) == ("result-2", "single", "依据见原文。", "artifact Trial²")
    note = "Reader_reasoning ： The signs differ. Resolution_evidence : mechanism. Anchor ： Trial²"
    ir["strategies"][0]["steps"][0]["reasoning"] = note
    extract.require_authored_infer_rationales(ir)
    matrix = {"tension_resolution": {"grade": "substantial"}}
    assert validate_tension_resolution_consistency(matrix, ir) == []
    assert details._rationale_parts(note) == ("The signs differ.", "Trial²")
    assert graph.split_anchors(note) == ("The signs differ.", ["Trial²"])


@pytest.mark.parametrize("marker", ["nonanchor:", "anchor: different. Anchor ："])
def test_rationale_rejects_ambiguous_or_accidental_anchors(ir, marker):
    assert extract.scan_discipline(CLEAN_MODULE.replace("anchor:", marker))[0]
    step = ir["strategies"][0]["steps"][0]
    step["reasoning"] = step["reasoning"].replace("anchor:", marker)
    with pytest.raises(ValueError):
        extract.require_authored_infer_rationales(ir)


def test_classification_alone_is_not_an_explanation(ir):
    ir["strategies"][0]["steps"][0]["reasoning"] = "reader_reasoning: resolution_evidence: mechanism. anchor: source"
    with pytest.raises(ValueError):
        extract.require_authored_infer_rationales(ir)
    for label in ("unrelated_resolution_evidence: mechanism", "resolution_evidence: mechanism-extra",
                  "resolution_evidence: mechanism. Resolution_evidence ： discriminating_test"):
        assert not extract.has_resolution_evidence_clause(f"{label}. anchor: reference")


def test_discipline_scan_flags_off_grade_pair() -> None:
    source = CLEAN_MODULE.replace("p_e_given_h=0.90", "p_e_given_h=0.85")
    violations, _ = extract.scan_discipline(source)
    assert any("off-grade pair" in v for v in violations)


def test_discipline_scan_flags_missing_anchor_note() -> None:
    source = CLEAN_MODULE.replace(
        'rationale="evidence_family: anchored-fact; correlation_model: single; context. anchor: survey artifact"',
        'rationale="context with no note"',
    )
    violations, _ = extract.scan_discipline(source)
    assert any("does not end with an 'anchor:" in v for v in violations)


def test_discipline_scan_rejects_anchor_only_infer_rationale() -> None:
    source = CLEAN_MODULE.replace(
        'rationale="reader_reasoning: the checked fact is expected under the sub-criterion; substantial grade. anchor: survey artifact"',
        'rationale="anchor: survey artifact"',
    )
    violations, _ = extract.scan_discipline(source)
    assert any("authored likelihood explanation" in v for v in violations)


def test_discipline_scan_rejects_unmarked_generic_criterion_as_reasoning() -> None:
    source = CLEAN_MODULE.replace(
        "reader_reasoning: the checked fact is expected under the sub-criterion; substantial grade.",
        "The sub-criterion holds.",
    )
    violations, _ = extract.scan_discipline(source)
    assert any("reader_reasoning:" in problem for problem in violations)


def test_discipline_scan_requires_observation_family_and_correlation_model() -> None:
    source = CLEAN_MODULE.replace(
        "evidence_family: anchored-fact; correlation_model: single; ", ""
    )
    violations, _ = extract.scan_discipline(source)
    assert any("evidence_family:" in problem for problem in violations)
    assert any("correlation_model:" in problem for problem in violations)


@pytest.mark.parametrize(
    "rationale",
    (
        "The survey proves the tension exists. anchor: survey artifact",
        "A future check is planned. anchor: compute plan",
    ),
)
def test_tension_existence_or_plan_cannot_raise_resolution(rationale) -> None:
    source = f'''\
from gaia.engine.lang import claim, infer, observe
tension = claim("The idea resolves an open tension.", title="tension_resolution")
ev = observe("The open tension is documented.", rationale="evidence_family: tension-record; correlation_model: single; anchor: survey artifact")
infer(ev, hypothesis=tension, p_e_given_h=0.90, p_e_given_not_h=0.09,
      rationale={rationale!r})
'''
    violations, _ = extract.scan_discipline(source)
    assert any("resolution_evidence:" in problem for problem in violations)


@pytest.mark.parametrize(
    "evidence_class",
    ("mechanism", "discriminating_test", "demonstrated_partial_resolution"),
)
def test_raising_tension_resolution_requires_explicit_resolution_class(
    evidence_class,
) -> None:
    source = f'''\
from gaia.engine.lang import claim, infer, observe
tension = claim("The idea resolves an open tension.", title="tension_resolution")
ev = observe("An idea-specific result resolves a stated part of the tension.",
             rationale="evidence_family: executed-result; correlation_model: single; anchor: executed result")
infer(ev, hypothesis=tension, p_e_given_h=0.90, p_e_given_not_h=0.09,
      rationale="reader_reasoning: The executed result bears on resolution. "
                "resolution_evidence: {evidence_class}. anchor: executed result")
'''
    violations, _ = extract.scan_discipline(source)
    assert not any("raising tension_resolution" in problem for problem in violations)


def test_discipline_scan_requires_anchor_on_the_last_line() -> None:
    # An anchor note followed by a further line is statically decidable as
    # non-trailing (same-line trailing words are indistinguishable from a
    # multi-word reference and stay a reviewer question).
    source = CLEAN_MODULE.replace(
        'rationale="evidence_family: anchored-fact; correlation_model: single; context. anchor: survey artifact"',
        'rationale="evidence_family: anchored-fact; correlation_model: single; anchor: survey artifact\\nplus a second line of prose"',
    )
    violations, _ = extract.scan_discipline(source)
    assert any("does not end with an 'anchor:" in v for v in violations)


def test_discipline_scan_flags_missing_justification_anchor() -> None:
    source = CLEAN_MODULE.replace(
        'justification="external estimate. anchor: cited source"',
        'justification="just a feeling"',
    )
    violations, _ = extract.scan_discipline(source)
    assert any(
        "register_prior" in v and "anchor" in v for v in violations
    )


def test_discipline_scan_rejects_non_literal_note() -> None:
    # The discipline requires literal notes; indirection is a violation,
    # not a pass-through.
    source = CLEAN_MODULE + "\nnote = 'anchor: x'\nobserve('More.', rationale=note)\n"
    violations, _ = extract.scan_discipline(source)
    assert any("not a literal string" in v for v in violations)


def test_discipline_scan_rejects_non_literal_probabilities() -> None:
    source = CLEAN_MODULE.replace(
        "p_e_given_h=0.90, p_e_given_not_h=0.09",
        "p_e_given_h=grade, p_e_given_not_h=0.09",
    )
    violations, _ = extract.scan_discipline(source)
    assert any("not literal numbers" in v for v in violations)


def test_discipline_scan_resolves_import_aliases() -> None:
    source = (
        "from gaia.engine.lang import claim, infer as i\n"
        "h = claim('H.', title='h')\n"
        "e = claim('E.', title='e')\n"
        "i(e, hypothesis=h, p_e_given_h=0.85, p_e_given_not_h=0.15,\n"
        "  rationale='off grade. anchor: x')\n"
    )
    violations, _ = extract.scan_discipline(source)
    assert any("off-grade pair" in v for v in violations)


def test_discipline_scan_resolves_module_aliases() -> None:
    source = (
        "import gaia.engine.lang as lang\n"
        "h = lang.claim('H.', title='h')\n"
        "lang.observe('Fact.', rationale='no note here')\n"
    )
    violations, _ = extract.scan_discipline(source)
    assert any("does not end with an 'anchor:" in v for v in violations)


STRONG_REACH = (
    "from gaia.engine.lang import claim, infer, observe\n"
    "worth = claim('Worth.', title='worth')\n"
    "generality = claim('Reach.', title='generality')\n"
    "ev = observe('Chains recorded.', rationale='evidence_family: reach-chain; correlation_model: single; ctx. anchor: idea card')\n"
    "infer(ev, hypothesis=generality, p_e_given_h=0.90,\n"
    "      p_e_given_not_h=0.03,\n"
    "      rationale='reader_reasoning: {clause}broad reach. anchor: idea card')\n"
)


def test_strong_reach_requires_domains_clause() -> None:
    violations, _ = extract.scan_discipline(STRONG_REACH.format(clause=""))
    assert any("domains:" in v for v in violations)


def test_strong_reach_with_three_domains_passes() -> None:
    source = STRONG_REACH.format(
        clause="domains: first domain; second domain; third domain. "
    )
    violations, _ = extract.scan_discipline(source)
    assert violations == []


def test_strong_reach_with_two_domains_is_rejected() -> None:
    source = STRONG_REACH.format(clause="domains: first domain; second domain. ")
    violations, _ = extract.scan_discipline(source)
    assert any("domains:" in v for v in violations)


def test_domains_clause_does_not_count_the_anchor_as_a_domain() -> None:
    # "domains: one; two; anchor: ref" is two domains, not three.
    assert not extract.has_domains_clause(
        "domains: first domain; second domain; anchor: idea card"
    )
    assert extract.has_domains_clause(
        "domains: first domain; second domain; third domain. anchor: idea card"
    )


def test_scan_rejects_assignment_aliases() -> None:
    source = (
        "from gaia.engine.lang import claim, infer\n"
        "h = claim('H.', title='h')\n"
        "e = claim('E.', title='e')\n"
        "i = infer\n"
        "i(e, hypothesis=h, p_e_given_h=0.85, p_e_given_not_h=0.15,\n"
        "  rationale='off grade. anchor: x')\n"
    )
    violations, _ = extract.scan_discipline(source)
    assert any("without being called" in v for v in violations)


def test_scan_rejects_passing_statements_as_values() -> None:
    source = (
        "from gaia.engine.lang import observe\n"
        "helpers = {'obs': observe}\n"
    )
    violations, _ = extract.scan_discipline(source)
    assert any("without being called" in v for v in violations)


def test_scan_rejects_non_literal_prior_value() -> None:
    source = CLEAN_MODULE.replace("value=0.7", "value=prior_guess")
    violations, _ = extract.scan_discipline(source)
    assert any("register_prior value" in v for v in violations)


def test_strong_grade_on_other_claims_needs_no_domains() -> None:
    source = STRONG_REACH.replace("generality", "mechanism_insight")
    violations, _ = extract.scan_discipline(source.format(clause=""))
    assert violations == []


def test_strong_raise_requires_plain_hypothesis_variable() -> None:
    source = STRONG_REACH.format(clause="").replace(
        "hypothesis=generality", "hypothesis=claims['reach']"
    )
    violations, _ = extract.scan_discipline(source)
    assert any("plain claim variable" in v for v in violations)


def test_non_strong_indirect_hypothesis_is_a_review_flag() -> None:
    source = CLEAN_MODULE.replace("hypothesis=sub", "hypothesis=graph['sub']")
    violations, review_flags = extract.scan_discipline(source)
    assert violations == []
    assert any("confirm the update target" in f for f in review_flags)


def test_discipline_scan_accepts_reversed_grades() -> None:
    source = CLEAN_MODULE.replace(
        "p_e_given_h=0.90, p_e_given_not_h=0.09",
        "p_e_given_h=0.09, p_e_given_not_h=0.90",
    )
    assert extract.scan_discipline(source) == ([], [])


def test_discipline_scan_covers_generated_template() -> None:
    import gaia_package_scaffold as scaffold

    assert extract.scan_discipline(scaffold.render_template("x-idea")) == ([], [])


# --- Regressions for the round-5 static-scan bypasses -----------------------
#
# Each of the three cases below leaked before the fix (the scan returned no
# violation) and must now be caught. Each is paired with a legitimate variant
# that must stay clean, so the fix binds to the whole bypass class and not to
# one literal string.


def test_scan_rejects_module_attribute_assignment_alias() -> None:
    # Bypass 1: an alias built from a module attribute (`i = lang.infer`) let
    # an off-grade, unanchored call through, because the reference lived in an
    # ast.Attribute rather than a scanned bare name.
    source = (
        "import gaia.engine.lang as lang\n"
        "h = lang.claim('H.', title='h')\n"
        "e = lang.claim('E.', title='e')\n"
        "i = lang.infer\n"
        "i(e, hypothesis=h, p_e_given_h=0.85, p_e_given_not_h=0.15,\n"
        "  rationale='off grade no anchor')\n"
    )
    violations, _ = extract.scan_discipline(source)
    assert any("without being called" in v for v in violations)


def test_scan_still_allows_direct_module_attribute_call() -> None:
    # The fix must not flag a legitimate direct call through a module alias:
    # there the attribute sits in the call's function position.
    source = (
        "import gaia.engine.lang as lang\n"
        "h = lang.claim('H.', title='h')\n"
        "e = lang.observe('Fact.', rationale='evidence_family: direct-fact; correlation_model: single; ctx. anchor: x')\n"
        "lang.infer(e, hypothesis=h, p_e_given_h=0.90, p_e_given_not_h=0.09,\n"
        "           rationale='reader_reasoning: the fact supports h. anchor: x')\n"
    )
    assert extract.scan_discipline(source) == ([], [])


def test_strong_reach_identified_by_claim_title_needs_domains() -> None:
    # Bypass 2: naming the claim variable anything but generality
    # (`reach = claim(..., title="generality")`) skipped the >= 3-domain
    # gate, which keyed only on the variable name. Identity is the title.
    source = (
        "from gaia.engine.lang import claim, infer, observe\n"
        "worth = claim('Worth.', title='worth')\n"
        "reach = claim('Reach.', title='generality')\n"
        "ev = observe('Chains.', rationale='evidence_family: titled-reach; correlation_model: single; ctx. anchor: idea card')\n"
        "infer(ev, hypothesis=reach, p_e_given_h=0.90, p_e_given_not_h=0.03,\n"
        "      rationale='broad reach. anchor: idea card')\n"
    )
    violations, _ = extract.scan_discipline(source)
    assert any("generality update without" in v for v in violations)


def test_strong_reach_by_title_with_domains_passes() -> None:
    # Same title-based identity, but now with a proper domains clause: it is a
    # genuine three-domain reach update and must pass.
    source = (
        "from gaia.engine.lang import claim, infer, observe\n"
        "worth = claim('Worth.', title='worth')\n"
        "reach = claim('Reach.', title='generality')\n"
        "ev = observe('Chains.', rationale='evidence_family: titled-reach; correlation_model: single; ctx. anchor: idea card')\n"
        "infer(ev, hypothesis=reach, p_e_given_h=0.90, p_e_given_not_h=0.03,\n"
        "      rationale='reader_reasoning: domains: first; second; third. "
        "broad reach. anchor: idea card')\n"
    )
    assert extract.scan_discipline(source) == ([], [])


def test_domains_clause_inside_anchor_note_does_not_count() -> None:
    # Bypass 3: SKILL.md requires the domains clause BEFORE the trailing
    # anchor note. A domains clause embedded inside the anchor note must not
    # satisfy the gate.
    assert not extract.has_domains_clause(
        "broad reach. anchor: idea card; domains: first; second; third"
    )
    # A clause that genuinely precedes the anchor note still counts.
    assert extract.has_domains_clause(
        "domains: first; second; third. anchor: idea card"
    )


def test_strong_reach_with_domains_hidden_in_anchor_is_rejected() -> None:
    # The same bypass exercised through the full scan: hiding the domains
    # inside the anchor note leaves the strong reach update unsupported.
    source = (
        "from gaia.engine.lang import claim, infer, observe\n"
        "worth = claim('Worth.', title='worth')\n"
        "generality = claim('Reach.', title='generality')\n"
        "ev = observe('Chains.', rationale='evidence_family: hidden-domain; correlation_model: single; ctx. anchor: idea card')\n"
        "infer(ev, hypothesis=generality, p_e_given_h=0.90,\n"
        "      p_e_given_not_h=0.03,\n"
        "      rationale='reach. anchor: idea card; domains: a; b; c')\n"
    )
    violations, _ = extract.scan_discipline(source)
    assert any("generality update without" in v for v in violations)


def write_fake_gaia(tmp_path, fixtures_dir=None):
    """Stub gaia: correct version banner; optionally fakes `run infer` by
    copying fixture artifacts into the package's .gaia directory."""
    fake = tmp_path / "fake-gaia"
    lines = [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "gaia-lang 0.5.0a4"; exit 0; fi',
    ]
    if fixtures_dir is not None:
        lines += [
            'eval "last=\\${$#}"',
            'if [ "$1" = "build" ] && [ "$2" = "compile" ]; then',
            '  mkdir -p "$last/.gaia"',
            f'  cp "{fixtures_dir}/ir_sample.json" "$last/.gaia/ir.json"',
            "fi",
            'if [ "$1" = "run" ]; then',
            '  mkdir -p "$last/.gaia"',
            f'  cp "{fixtures_dir}/beliefs_sample.json" "$last/.gaia/beliefs.json"',
            f'  cp "{fixtures_dir}/ir_sample.json" "$last/.gaia/ir.json"',
            "fi",
        ]
    lines.append("exit 0")
    fake.write_text("\n".join(lines) + "\n", encoding="utf-8")
    fake.chmod(0o755)
    return fake


def write_violating_package(tmp_path):
    module = tmp_path / "pkg" / "src" / "bad_idea"
    module.mkdir(parents=True)
    (module / "__init__.py").write_text(
        CLEAN_MODULE.replace("p_e_given_h=0.90", "p_e_given_h=0.85"),
        encoding="utf-8",
    )
    return tmp_path / "pkg"


def test_main_refuses_on_discipline_violation(tmp_path, capsys) -> None:
    package = write_violating_package(tmp_path)
    fake_gaia = write_fake_gaia(tmp_path)
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
        ]
    )
    assert code == 2
    err = capsys.readouterr().err
    assert "discipline violation" in err
    assert "Refusing to extract" in err
    assert "ok: build compile" not in err  # stopped before any gaia stage


def test_main_explicit_exception_marks_exploration_only(
    tmp_path, fixtures_dir, capsys
) -> None:
    package = write_violating_package(tmp_path)
    fake_gaia = write_fake_gaia(tmp_path, fixtures_dir=fixtures_dir)
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
            "--allow-discipline-warnings",
            "--campaign-id", "01234567", "--node-id", "01234568", "--revision", "2",
        ]
    )
    out = capsys.readouterr()
    assert "allowed by --allow-discipline-warnings" in out.err
    assert code == 0
    posterior = json.loads(out.out)
    # The exception is explicit and the product is quarantined: the
    # reference is marked so the writeback contract refuses it.
    assert posterior["gaia_package_ref"].startswith("exploration-only:")
    assert "assessment_scope" not in posterior and "extraction" not in posterior
    assert posterior["value"] == pytest.approx(0.8499370175790979)


def test_exact_ir_pin_binds_export_metadata_omitted_by_gaia_ir_hash(
    tmp_path, fixtures_dir
) -> None:
    gaia_dir = tmp_path / "pkg" / ".gaia"
    gaia_dir.mkdir(parents=True)
    shutil.copy(fixtures_dir / "beliefs_sample.json", gaia_dir / "beliefs.json")
    ir = json.loads((fixtures_dir / "ir_sample.json").read_text())
    current_path = gaia_dir / "ir.json"
    current_path.write_text(json.dumps(ir, sort_keys=True), encoding="utf-8")
    current = extract.extract_posterior(tmp_path / "pkg", "worth", tmp_path)

    for item in ir["knowledges"]:
        if item.get("label") == "worth":
            item["exported"] = False
    stale_bytes = (json.dumps(ir, sort_keys=True)).encode("utf-8")
    assert ir["ir_hash"] == json.loads(current_path.read_text())["ir_hash"]
    assert hashlib.sha256(stale_bytes).hexdigest() not in current["gaia_package_ref"]
    current_path.write_bytes(stale_bytes)
    with pytest.raises(ValueError, match=r'__all__ = \["worth"\]'):
        extract.extract_posterior(tmp_path / "pkg", "worth", tmp_path)


def test_extract_refuses_multiple_exported_conclusions(tmp_path, fixtures_dir) -> None:
    gaia_dir = tmp_path / "pkg" / ".gaia"
    gaia_dir.mkdir(parents=True)
    shutil.copy(fixtures_dir / "beliefs_sample.json", gaia_dir / "beliefs.json")
    ir = json.loads((fixtures_dir / "ir_sample.json").read_text())
    for item in ir["knowledges"]:
        if item.get("label") == "tension_resolution":
            item["exported"] = True
    (gaia_dir / "ir.json").write_text(json.dumps(ir), encoding="utf-8")
    with pytest.raises(ValueError, match="exactly one exported conclusion"):
        extract.extract_posterior(tmp_path / "pkg", "worth", tmp_path)


def write_clean_package(tmp_path):
    """A discipline-clean package whose posterior extracts successfully."""
    module = tmp_path / "pkg" / "src" / "good_idea"
    module.mkdir(parents=True)
    (module / "__init__.py").write_text(CLEAN_MODULE, encoding="utf-8")
    return tmp_path / "pkg"


def write_fake_gaia_render(tmp_path, fixtures_dir, *, render_fails, docs_writes=False):
    """Fake gaia that succeeds through infer (copying fixtures) and, for the
    render subcommands (`inspect starmap`, `run render`), either writes its
    `--out` target or exits non-zero, per `render_fails`. With `docs_writes`
    the docs render actually writes docs/detailed-reasoning.md (the default
    keeps the zero-exit/no-output shape the staleness test relies on)."""
    if render_fails:
        render_branch = '  echo "boom: renderer unavailable" >&2\n  exit 1'
    else:
        render_branch = '  [ -n "$out" ] && printf "<html></html>" > "$out"\n  exit 0'
    if docs_writes and not render_fails:
        docs_branch = (
            '  mkdir -p "$last/docs"\n'
            '  printf \'%s\\n\' \'<a id="worth"></a>\' \'\' \'#### worth\' '
            '\'\' \'## Knowledge Graph\' \'\' \'```mermaid\' '
            '\'flowchart LR\' \'  worth["worth (0.85)"]:::premise\' '
            '\'```\' > "$last/docs/detailed-reasoning.md"\n'
            "  exit 0"
        )
    else:
        docs_branch = render_branch
    fake = tmp_path / "fake-gaia-render"
    fake.write_text(
        "\n".join(
            [
                "#!/bin/sh",
                'if [ "$1" = "--version" ]; then echo "gaia-lang 0.5.0a4"; exit 0; fi',
                'out=""; prev=""',
                'for a in "$@"; do',
                '  if [ "$prev" = "--out" ]; then out="$a"; fi',
                '  prev="$a"',
                "done",
                'for a in "$@"; do last="$a"; done',
                'if [ "$1" = "build" ] && [ "$2" = "compile" ]; then',
                '  mkdir -p "$last/.gaia"',
                f'  cp "{fixtures_dir}/ir_sample.json" "$last/.gaia/ir.json"',
                "fi",
                'if [ "$1" = "inspect" ]; then',
                render_branch,
                "fi",
                'if [ "$1" = "run" ] && [ "$2" = "render" ]; then',
                docs_branch,
                "fi",
                'if [ "$1" = "run" ] && [ "$2" = "infer" ]; then',
                '  mkdir -p "$last/.gaia"',
                f'  cp "{fixtures_dir}/beliefs_sample.json" "$last/.gaia/beliefs.json"',
                f'  cp "{fixtures_dir}/ir_sample.json" "$last/.gaia/ir.json"',
                "fi",
                "exit 0",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    fake.chmod(0o755)
    return fake


def test_render_failure_is_non_fatal(tmp_path, fixtures_dir, capsys) -> None:
    # A render failure must never withhold a sound posterior.
    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(tmp_path, fixtures_dir, render_fails=True)
    # Stale renders from a prior run must not survive a failed re-render, or
    # the report would mislink them as "the graph the posterior came from".
    stale_svg = package / "starmap.svg"
    stale_svg.write_text("STALE", encoding="utf-8")
    stale_page = package / "argument-graph.html"
    stale_page.write_text("STALE", encoding="utf-8")
    legacy = package / "starmap.html"
    legacy.write_text("LEGACY", encoding="utf-8")
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
        ]
    )
    out = capsys.readouterr()
    assert code == 0
    posterior = json.loads(out.out)
    assert posterior["value"] == pytest.approx(0.8499370175790979)
    assert "render skipped" in out.err  # reported, not fatal
    assert not posterior["gaia_package_ref"].startswith("exploration-only:")
    # The gaia-side svg render failed: its stale output is removed, never
    # left to mislead. The interactive page renders from .gaia and is fresh.
    assert not stale_svg.exists()
    assert stale_page.read_text(encoding="utf-8") != "STALE"
    assert not legacy.exists()  # superseded render name never lingers


def test_render_writes_graph_pages(tmp_path, fixtures_dir) -> None:
    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(tmp_path, fixtures_dir, render_fails=False)
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
        ]
    )
    assert code == 0
    page = package / "argument-graph.html"
    assert page.is_file()
    # The interactive page is the sibling renderer's output, built from the
    # package's own .gaia state, not a gaia starmap.
    assert "graph-data" in page.read_text(encoding="utf-8")
    assert (package / "starmap.svg").is_file()
    assert not (package / "starmap.html").exists()


def test_no_render_skips_rendering(tmp_path, fixtures_dir, capsys) -> None:
    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(tmp_path, fixtures_dir, render_fails=False)
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
            "--no-render",
        ]
    )
    out = capsys.readouterr()
    assert code == 0
    assert not (package / "argument-graph.html").exists()
    assert not (package / "starmap.html").exists()
    assert "render" not in out.err


def test_zero_exit_no_output_docs_render_leaves_no_stale_reasoning(
    tmp_path, fixtures_dir, capsys
) -> None:
    # The fake gaia's success branch writes only --out targets; the docs
    # render has no --out, so it exits 0 WITHOUT writing anything -- exactly
    # the zero-exit/no-output shape. A stale detailed-reasoning.md seeded
    # from "last run" must not survive it (it is removed before the render),
    # so the fresh graph carries no deep-dive links to outdated reasoning.
    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(tmp_path, fixtures_dir, render_fails=False)
    docs = package / "docs"
    docs.mkdir()
    (docs / "detailed-reasoning.md").write_text("STALE", encoding="utf-8")
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
        ]
    )
    capsys.readouterr()
    assert code == 0
    assert not (docs / "detailed-reasoning.md").exists()
    page = (package / "argument-graph.html").read_text(encoding="utf-8")
    # The static JS template always mentions node.doc_href; the JSON key
    # form only appears when some node actually carries a link.
    assert '"doc_href":' not in page


def test_cleanup_oserror_never_withholds_the_posterior(
    tmp_path, fixtures_dir, capsys
) -> None:
    # Directories squatting on the cleanup targets make every unlink raise
    # a real OSError (a non-empty directory cannot be unlinked). Optional
    # rendering must warn and continue: the run still exits 0 and prints
    # the sound posterior.
    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(tmp_path, fixtures_dir, render_fails=False)
    docs = package / "docs"
    (docs / "detailed-reasoning.md").mkdir(parents=True)
    (docs / "detailed-reasoning.md" / "occupant.txt").write_text("x", encoding="utf-8")
    (package / "starmap.html").mkdir()
    (package / "starmap.html" / "occupant.txt").write_text("x", encoding="utf-8")
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
        ]
    )
    out = capsys.readouterr()
    assert code == 0
    posterior = json.loads(out.out)
    assert posterior["value"] == pytest.approx(0.8499370175790979)
    assert "could not remove" in out.err
    # The squatting directories genuinely remain; nothing pretended otherwise.
    assert (docs / "detailed-reasoning.md").is_dir()
    assert (package / "starmap.html").is_dir()


def test_successful_docs_render_publishes_four_hash_bound_html(
    tmp_path, fixtures_dir, capsys
) -> None:
    # After a successful Gaia docs render the standalone static renderer
    # publishes HTML plus a manifest binding CURRENT beliefs, exact IR,
    # exact Markdown, and exact HTML bytes; the fresh graph links the page.
    import hashlib

    missing = [tool for tool in ("uv", "pandoc", "mmdc") if not shutil.which(tool)]
    if missing:
        pytest.skip(f"optional browser-render tools unavailable: {missing}")

    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(
        tmp_path, fixtures_dir, render_fails=False, docs_writes=True
    )
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
        ]
    )
    capsys.readouterr()
    assert code == 0
    docs = package / "docs"
    manifest = json.loads(
        (docs / "detailed-reasoning.manifest.json").read_text(encoding="utf-8")
    )
    expected_beliefs = (
        "sha256:"
        + hashlib.sha256((package / ".gaia" / "beliefs.json").read_bytes()).hexdigest()
    )
    expected_markdown = (
        "sha256:"
        + hashlib.sha256((docs / "detailed-reasoning.md").read_bytes()).hexdigest()
    )
    expected_html = (
        "sha256:"
        + hashlib.sha256((docs / "detailed-reasoning.html").read_bytes()).hexdigest()
    )
    assert manifest["beliefs_sha256"] == expected_beliefs
    assert manifest["ir_sha256"] == (
        "sha256:"
        + hashlib.sha256((package / ".gaia" / "ir.json").read_bytes()).hexdigest()
    )
    assert manifest["markdown_sha256"] == expected_markdown
    assert manifest["html_sha256"] == expected_html
    page = (package / "argument-graph.html").read_text(encoding="utf-8")
    assert '"doc_href":' in page
    assert "docs/detailed-reasoning.html#worth" in page
    assert "detailed-reasoning.md#" not in page


def test_unsafe_docs_symlink_is_never_cleaned_or_rendered(
    tmp_path, fixtures_dir, capsys
) -> None:
    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(
        tmp_path, fixtures_dir, render_fails=False, docs_writes=True
    )
    external_docs = tmp_path / "external-docs"
    external_docs.mkdir()
    html_sentinel = external_docs / "detailed-reasoning.html"
    manifest_sentinel = external_docs / "detailed-reasoning.manifest.json"
    html_sentinel.write_text("external html sentinel\n", encoding="utf-8")
    manifest_sentinel.write_text("external manifest sentinel\n", encoding="utf-8")
    try:
        (package / "docs").symlink_to(external_docs, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"directory symlinks unavailable: {exc}")

    code = extract.main(
        [
            "--package",
            str(package),
            "--project-root",
            str(tmp_path),
            "--gaia-bin",
            str(fake_gaia),
        ]
    )
    captured = capsys.readouterr()
    assert code == 0
    assert "unsafe docs directory" in captured.err
    assert html_sentinel.read_text(encoding="utf-8") == "external html sentinel\n"
    assert manifest_sentinel.read_text(encoding="utf-8") == (
        "external manifest sentinel\n"
    )
    page = (package / "argument-graph.html").read_text(encoding="utf-8")
    assert '"doc_href":' not in page


def test_missing_uv_withholds_browser_page_and_uses_multistage_budget(
    tmp_path, fixtures_dir, capsys, monkeypatch
) -> None:
    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(
        tmp_path, fixtures_dir, render_fails=False, docs_writes=True
    )
    original_render_optional = extract.render_optional
    browser_calls: list[tuple[list[str], int]] = []

    def without_uv(cmd, note, timeout=120):
        if note.startswith("detailed reasoning HTML"):
            browser_calls.append((cmd, timeout))
            return False
        return original_render_optional(cmd, note, timeout)

    monkeypatch.setattr(extract, "render_optional", without_uv)
    code = extract.main(
        [
            "--package",
            str(package),
            "--project-root",
            str(tmp_path),
            "--gaia-bin",
            str(fake_gaia),
        ]
    )
    capsys.readouterr()
    assert code == 0
    assert len(browser_calls) == 1
    command, outer_timeout = browser_calls[0]
    assert command[:4] == ["uv", "run", "--quiet", "--script"]
    assert outer_timeout > 120
    docs = package / "docs"
    assert (docs / extract.DETAILED_MARKDOWN_NAME).is_file()
    assert not (docs / "detailed-reasoning.html").exists()
    assert not (docs / "detailed-reasoning.manifest.json").exists()
    page = (package / "argument-graph.html").read_text(encoding="utf-8")
    assert '"doc_href":' not in page


def test_unremovable_survivor_is_never_reauthorized(
    tmp_path, fixtures_dir, capsys, monkeypatch
):
    # The cross-generation trap: the pre-render cleanup FAILS while the
    # directory stays writable (an immutable-flagged file, say), leaving
    # last generation's document in place, and the zero-exit renderer
    # writes nothing. The pipeline must recognize that the surviving bytes
    # were not written by this run and refuse to publish HTML/manifest -- so
    # the fresh graph carries no deep-dive link
    # into another generation's reasoning. The unlink failure is injected
    # for exactly one path (deletion fails, writing works), decoupling the
    # two directions a directory-permission simulation would tie together.
    from pathlib import Path as _Path

    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(tmp_path, fixtures_dir, render_fails=False)
    docs = package / "docs"
    docs.mkdir()
    survivor = docs / "detailed-reasoning.md"
    survivor.write_text(
        "#### worth\nLast generation's reasoning.\n", encoding="utf-8"
    )

    real_unlink = _Path.unlink

    def stubborn_unlink(self, *args, **kwargs):
        if self.name == "detailed-reasoning.md":
            raise PermissionError(1, "Operation not permitted", str(self))
        return real_unlink(self, *args, **kwargs)

    monkeypatch.setattr(_Path, "unlink", stubborn_unlink)
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
        ]
    )
    out = capsys.readouterr()
    assert code == 0
    assert "could not remove" in out.err
    # The survivor is still there (cleanup failed) but was not authorized.
    assert survivor.is_file()
    assert not (docs / "detailed-reasoning.html").exists()
    assert not (docs / "detailed-reasoning.manifest.json").exists()
    page = (package / "argument-graph.html").read_text(encoding="utf-8")
    assert '"doc_href":' not in page


def test_transient_preread_failure_never_authorizes_the_survivor(
    tmp_path, fixtures_dir, capsys, monkeypatch
):
    # The three-valued fingerprint: unlink fails (survivor stays), the
    # PRE-render fingerprint read fails transiently (unknown state, not
    # confirmed absence), the zero-exit renderer writes nothing, and the
    # POST-render read succeeds. An unknown pre-state proves nothing, so
    # the unchanged survivor must not be rendered or authorized as fresh.
    from pathlib import Path as _Path

    package = write_clean_package(tmp_path)
    fake_gaia = write_fake_gaia_render(tmp_path, fixtures_dir, render_fails=False)
    docs = package / "docs"
    docs.mkdir()
    survivor = docs / "detailed-reasoning.md"
    survivor.write_text(
        "#### worth\nLast generation's reasoning.\n", encoding="utf-8"
    )

    real_unlink = _Path.unlink
    real_read_bytes = _Path.read_bytes
    reads = {"n": 0}

    def stubborn_unlink(self, *args, **kwargs):
        if self.name == "detailed-reasoning.md":
            raise PermissionError(1, "Operation not permitted", str(self))
        return real_unlink(self, *args, **kwargs)

    def flaky_read_bytes(self):
        if self.name == "detailed-reasoning.md":
            reads["n"] += 1
            if reads["n"] == 1:  # the pre-render fingerprint only
                raise OSError(5, "Input/output error", str(self))
        return real_read_bytes(self)

    monkeypatch.setattr(_Path, "unlink", stubborn_unlink)
    monkeypatch.setattr(_Path, "read_bytes", flaky_read_bytes)
    code = extract.main(
        [
            "--package", str(package),
            "--project-root", str(tmp_path),
            "--gaia-bin", str(fake_gaia),
        ]
    )
    capsys.readouterr()
    assert code == 0
    assert survivor.is_file()
    assert not (docs / "detailed-reasoning.html").exists()
    assert not (docs / "detailed-reasoning.manifest.json").exists()
    page = (package / "argument-graph.html").read_text(encoding="utf-8")
    assert '"doc_href":' not in page


def test_bound_cli_preserves_graph_and_beliefs_and_rejects_unchanged_inference(
    tmp_path, fixtures_dir, capsys
):
    package = write_clean_package(tmp_path)
    fake = write_fake_gaia(tmp_path, fixtures_dir)
    args = [
        "--package", str(package), "--project-root", str(tmp_path),
        "--gaia-bin", str(fake), "--no-render",
        "--campaign-id", "01234567", "--node-id", "01234568", "--revision", "2",
    ]
    assert extract.main(args) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["extraction"]["revision"] == 2
    assert result["assessment_scope"] == "scientific_merit"
    assert "assessment_scope" not in result["extraction"]
    for key, name in [("ir_ref", "ir.json"), ("beliefs_ref", "beliefs.json")]:
        rel, digest = result["extraction"][key].removeprefix("project://").split("#sha256:")
        data = (tmp_path / rel).read_bytes()
        assert data == (package / ".gaia" / name).read_bytes()
        assert hashlib.sha256(data).hexdigest() == digest
    assert extract.main(args) == 0
    assert json.loads(capsys.readouterr().out) == result

    fake.write_text(fake.read_text().replace('if [ "$1" = "run" ]; then', 'if false; then'))
    assert extract.main(args) == 2
    captured = capsys.readouterr()
    assert not captured.out
    assert "did not refresh" in captured.err


def test_incomplete_write_target_rejected_before_inference(tmp_path):
    with pytest.raises(SystemExit) as error:
        extract.main(["--package", str(tmp_path), "--node-id", "01234567"])
    assert error.value.code == 2


def test_package_outside_project_rejected_before_compile(tmp_path, fixtures_dir, capsys):
    project = tmp_path / "project"
    project.mkdir()
    package = write_clean_package(tmp_path)
    fake = write_fake_gaia(tmp_path, fixtures_dir)
    assert extract.main([
        "--package", str(package), "--project-root", str(project),
        "--gaia-bin", str(fake), "--no-render",
    ]) == 2
    assert not (package / ".gaia" / "ir.json").exists()
    assert "project root" in capsys.readouterr().err


@pytest.mark.parametrize("extra", ["detached", "detached_repeat", "neutral", "connected_repeat"])
def test_count_only_unique_likelihood_paths(ir, beliefs, tmp_path, capsys, extra):
    gaia_dir = tmp_path / "pkg" / ".gaia"
    gaia_dir.mkdir(parents=True)
    note = json.loads(json.dumps(ir["knowledges"][2]))
    note.update(id="p::note", label="note")
    if extra in {"detached", "neutral"}:
        support = note["metadata"]["supported_by"][0]
        support["rationale"] = support["rationale"].replace("executed-check", "other-note")
    ir["knowledges"].append(note)
    if extra in {"connected_repeat", "neutral"}:
        edge = dict(ir["strategies"][0], conclusion=note["id"], strategy_id="infer_note")
        if extra == "neutral":
            edge["conditional_probabilities"] = [0.5, 0.5]
        ir["strategies"].append(edge)
    (gaia_dir / "ir.json").write_text(json.dumps(ir))
    (gaia_dir / "beliefs.json").write_text(json.dumps(beliefs))
    assert extract.count_observations(ir) == 3
    if extra == "connected_repeat":
        with pytest.raises(ValueError, match="is reused"):
            extract.extract_posterior(gaia_dir.parent, "worth", tmp_path)
    else:
        posterior = extract.extract_posterior(gaia_dir.parent, "worth", tmp_path)
        assert posterior["evidence_count"] == 2
        assert "raw_observation_count=3, evidence_count=2" in capsys.readouterr().err


def test_neutral_step_on_an_indirect_path_cannot_add_a_vote(ir):
    ir["strategies"][1]["conditional_probabilities"] = [0.4, 0.4]
    records = extract.audit_evidence_families(ir)
    assert extract.count_root_evidence_families(records) == 1
    assert len(records) == 2
