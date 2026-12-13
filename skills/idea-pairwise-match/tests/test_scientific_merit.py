"""Exercise the same frozen material and parser as a real reviewer."""
import json
import unicodedata

import pytest

import assemble_match
import commit_criteria
import run_panel
from test_run_panel_mock import CARD_A, CARD_A_COMP, CRITERIA, IDEA_A, IDEA_B, build_materials, vote_reply


@pytest.fixture
def panel(tmp_path):
    materials, _ = build_materials(tmp_path)
    texts, _ = run_panel.load_materials(materials)
    return materials, texts["_review"]


def parse(review, payload):
    raw = payload if isinstance(payload, str) else json.dumps(payload)
    return run_panel.parse_reply(raw.encode(), "prompt", review)


def assessment():
    return json.loads(vote_reply("a", "prompt"))


def test_statement_layout_does_not_change_node_or_rubric(panel):
    materials, review = panel
    path = materials / "statement_a.md"
    original, commitment = run_panel.load_materials(materials)
    first, second, body = path.read_text().split("\n", 2)
    path.write_text(
        f"\ufeff# Statement\n\n- **Idea_node_id:** `{IDEA_A}`\n"
        f"**Criteria_commitment** ： {commitment['commitment_hash']}\n"
        + body.replace("## novelty", "## 2. **Novelty**：")
    )
    actual, _ = run_panel.load_materials(materials)
    assert actual["statement_a"] == original["statement_a"]
    binding = assemble_match.cross_check_materials(materials, commitment, IDEA_A, IDEA_B)
    assert binding["a"]["content_sha256"] == run_panel.sha256(path.read_bytes())
    assert actual["_review"] == review
    for field in (first.replace(commitment["commitment_hash"], "sha256:" + "0" * 64),
                  second.replace(IDEA_A, IDEA_B), "idea_node_id: "):
        base = path.read_text()
        path.write_text(base + "\n" + field)
        with pytest.raises(run_panel.PanelError):
            run_panel.load_materials(materials)
        with pytest.raises(assemble_match.MatchError):
            assemble_match.cross_check_materials(materials, commitment, IDEA_A, IDEA_B)
        path.write_text(base)


def test_distinct_rubric_labels_required_after_display_normalization(panel):
    _, review = panel
    entry = assessment()
    expected = parse(review, entry)
    entry["vote"] = " A "
    label = "  Problem  Significance "
    entry["scores"][label] = entry["scores"].pop("problem significance")
    assert parse(review, entry) == expected
    assert commit_criteria.build_commitment([label])["criteria"] == ["problem significance"]
    entry["scores"]["problem significance"] = entry["scores"][label]
    assert parse(review, entry)[0] is None
    with pytest.raises(commit_criteria.CriteriaError):
        commit_criteria.build_commitment([label, "problem significance"])


def test_mixed_and_missing_do_not_decide_or_compensate(panel):
    _, review = panel
    entry = assessment()
    assert parse(review, entry)[1] is None
    for value in (2, None):
        entry["scores"]["novelty"]["b"]["score"] = value
        entry["vote"] = "a"
        assert parse(review, entry)[0] is None
        entry["vote"] = "tie"
        assert parse(review, entry)[1] is None


@pytest.mark.parametrize("path,value", [
    ("research.a.quote", "The"), ("research.a.question", "\u200b"),
    ("research.a.locator", "Table 7"), ("research.b.challenge", "..."),
    ("research.b.finding", ""), ("scores.novelty.b.reason", "。"),
    ("scores.novelty.a.score", True), ("scores.novelty.a.score", 3),
    ("scores.novelty.a.score", 1.5), ("vote", "b"), ("extra_comment", "Actually B"),
])
def test_reject_invalid_scores_or_readings(panel, path, value):
    _, review = panel
    entry = target = assessment()
    *fields, last = path.split(".")
    for key in fields:
        target = target[key]
    target[last] = value
    assert parse(review, entry)[0] is None


def test_unambiguous_single_reply(panel):
    _, review = panel
    raw = vote_reply("a", "prompt")
    fenced = "```json\n" + raw + "\n```"
    assert parse(review, fenced)[1] is None
    for wrapper in ("\ufeff%s", "~~~JSON %s ~~~", "~~~JSON\n%s\n~~~~", "```` Json\r\n%s\r\n````"):
        assert parse(review, wrapper % raw) == parse(review, raw)
    for text in ("~~~~JSON\n" + raw + "\n~~~", "Prose before.\n" + fenced, fenced + "\nCorrection:\n" + vote_reply("b", "prompt"),
                 raw[:-1] + ', "vote":"b"}'):
        assert parse(review, text)[0] is None


@pytest.mark.parametrize("empty", [None, "", " \n "])
def test_agent_layout_does_not_change_the_record(panel, empty):
    _, review = panel
    entry = assessment()
    expected, error = parse(review, entry)
    assert not error
    entry["research"]["b"]["quote"] = empty
    anchor = entry["anchored_arguments"][0]
    anchor["anchor_ref"] += "\n"
    anchor["anchor_type"] = " Literature "
    assert parse(review, entry) == (expected, None)
    anchor["anchor_ref"] = "file:unlisted"
    assert parse(review, entry)[0] is None


def test_reviewer_selects_source_without_retyping_it(panel):
    materials, _ = panel
    path = materials / "sources.json"
    sources = json.loads(path.read_text())
    source = dict(sources["a"][0], locator="Sec. 3", text="The result\nrequires x² ≥ 3.")
    sources["a"].append(source)
    path.write_text(json.dumps(sources))
    texts, commitment = run_panel.load_materials(materials)
    prompt = run_panel.render_judge_prompt(texts, commitment)
    assert "collector retrieves the source text" in prompt
    assert "one full line" not in prompt
    review = texts["_review"]
    entry = assessment()
    for row in entry["research"].values():
        del row["quote"]
    a = entry["research"]["a"]
    a.update(ref=" " + source["ref"], locator="Sec. 3\n")
    result, error = parse(review, entry)
    assert not error and result["research"]["a"]["quote"] == source["text"]
    assert result["research"]["b"]["quote"] == sources["b"][0]["text"]
    # A stored vote still needs its evidence. Only fresh replies are bound.
    assert run_panel.validate_vote_payload(entry, review)
    for field in ("question", "finding", "challenge", "ref", "locator"):
        value = a.pop(field)
        assert parse(review, entry)[0] is None
        a[field] = value
    a["locator"] = "Sec. 9"
    error = parse(review, entry)[1]
    assert "locator" in error and "quote" not in error
    sources["a"].append(dict(source, locator=" Sec. 3 ", text="A different passage."))
    path.write_text(json.dumps(sources))
    with pytest.raises(run_panel.PanelError, match="ambiguous source location"):
        run_panel.load_materials(materials)


@pytest.mark.parametrize("quote", [
    "The café result is not significant at 0.02.",
    "“The café result is not\nsignificant at 0.02”",
    "结论待核", "「结论待核。」",
    unicodedata.normalize("NFD", "The café result is not significant at 0.02."),
])
def test_optional_quote_selects_content_across_layout(panel, quote):
    _, review = panel
    entry = assessment()
    a = entry["research"]["a"]
    original = "Test case. The café result is not\nsignificant at 0.02. 结论待核。"
    review["sources"]["a", a["ref"], a["locator"]] = original
    a["quote"] = quote
    result, error = parse(review, entry)
    assert not error and result["research"]["a"]["quote"] == original


def test_quote_marks_in_the_original_sentence(panel):
    _, review = panel
    entry = assessment()
    a = entry["research"]["a"]
    original = "First check. “The slope was 2.5.” Another check."
    review["sources"]["a", a["ref"], a["locator"]] = original
    a["quote"] = "“The slope was 2.5.”"
    result, error = parse(review, entry)
    assert not error and result["research"]["a"]["quote"] == original
    for wrong in ("“The slope was 2.6.”", "“The slope was 2”", "2.5."):
        a["quote"] = wrong
        assert parse(review, entry)[0] is None
    review["sources"]["a", a["ref"], a["locator"]] = 'The report states "It works." Next.'
    a["quote"] = '"It works."'
    assert parse(review, entry)[0] is not None
    a["quote"] = '"It fails."'
    assert parse(review, entry)[0] is None
    entry["second_vote"] = "b"
    assert "unexpected fields" in parse(review, entry)[1]


@pytest.mark.parametrize("original,quote", [
    ("A test. The result is exact. End.", "The resultis exact."),
    ("The effect is now here.", "The effect is nowhere."),
    ("The cases are 1 2.", "The cases are 12."),
    ("The rate is 2 m s.", "The rate is 2 ms."),
])
def test_spacing_changes_require_context_before_tally(panel, original, quote):
    _, review = panel
    entry = assessment()
    a = entry["research"]["a"]
    review["sources"]["a", a["ref"], a["locator"]] = original
    a["quote"] = quote
    result, error = parse(review, entry)
    assert not error and set(result["spacing_review"]) == {"a"}
    assert result["research"]["a"]["quote"] == original
    # A new answer, even with the same cited passage, needs its own decision.
    a["finding"] = "A different interpretation."
    assert parse(review, entry)[0]["spacing_review"] != result["spacing_review"]


@pytest.mark.parametrize("original,quote", [
    ("Results are not\npositive.", "positive."),
    ("The effect is not significant.", "The effect is significant."),
    ("The bound is 0.02.", "The bound is 0"),
    ("The bound is 0.02.", "The bound is 0.2."),
    ("The shift is −3.", "The shift is 3."),
    ("The bound uses x².", "The bound uses x2."),
    ("Results are not\npositive.", "posit ive."),
    ("Cases 1 2.", "Cases 13."),
])
def test_no_silent_repair_of_content(panel, original, quote):
    _, review = panel
    entry = assessment()
    a = entry["research"]["a"]
    review["sources"]["a", a["ref"], a["locator"]] = original
    a["quote"] = quote
    assert parse(review, entry)[0] is None


def test_each_score_needs_support_on_the_correct_side(panel):
    materials, _ = panel
    statement = materials / "statement_a.md"
    statement.write_text(statement.read_text().replace(CARD_A_COMP, "absent"))
    texts, _ = run_panel.load_materials(materials)
    entry = assessment()
    assert parse(texts["_review"], entry)[0] is None
    entry["scores"]["novelty"]["a"]["score"] = None
    entry["vote"] = "tie"
    assert parse(texts["_review"], entry)[1] is None
    (materials / "sources.json").unlink()
    with pytest.raises(run_panel.PanelError):
        run_panel.load_materials(materials)


def test_resource_estimates_neither_criteria_nor_judge_inputs(panel):
    _, review = panel
    for name in ("verification cost", "equipment", "timing"):
        with pytest.raises(commit_criteria.CriteriaError):
            commit_criteria.build_commitment(CRITERIA + [name])
        entry = assessment()
        entry["scores"][name] = entry["scores"]["novelty"]
        assert parse(review, entry)[0] is None
    base = run_panel.render_card_summary("a", CARD_A.read_text())
    card = json.loads(CARD_A.read_text())
    card.update(verification_cost="large", minimal_compute_plan=[{"machine_hours": 1000000}])
    assert run_panel.render_card_summary("a", json.dumps(card)) == base


def test_grounding_and_state_checked_before_comparison(panel):
    materials, _ = panel
    card = json.loads(CARD_A.read_text())
    card["grounding_audit"] = {"status": "pass", "failures": []}
    run_panel.render_card_summary("a", json.dumps(card))
    for audit in ({"status": "partial", "failures": []}, {"status": "fail"},
                  {"status": "pass", "failures": ["unresolved"]}, {}, "fail"):
        with pytest.raises(run_panel.PanelError):
            run_panel.render_card_summary("a", json.dumps(dict(card, grounding_audit=audit)))
    summary = materials / "card_summary_a.md"
    summary.write_text(summary.read_text().replace("status: open", "status: archived"))
    with pytest.raises(run_panel.PanelError):
        run_panel.load_materials(materials)


def test_shared_goal_is_bound_and_requires_reasoned_estimates(panel):
    materials, _ = panel
    axis = "algorithmic performance"
    goal = {"task": "estimate a mean", "scale": "large samples", "quality": "same error bound"}
    with pytest.raises(commit_criteria.CriteriaError):
        commit_criteria.build_commitment([axis])
    commitment = commit_criteria.build_commitment(CRITERIA, same_goal=goal)
    assert axis in commitment["criteria"]
    assert not commit_criteria.validate_commitment(commitment)
    assert commit_criteria.validate_commitment(dict(commitment, same_goal=dict(goal, scale="few samples")))
    assert commit_criteria.validate_commitment(dict(commitment, same_goal=None))
    old = json.loads((materials / "commitment.json").read_text())
    commit_criteria.write_json_atomic(materials / "commitment.json", commitment)
    for side in "ab":
        statement = materials / f"statement_{side}.md"
        text = statement.read_text().replace(old["commitment_hash"], commitment["commitment_hash"])
        # Use each card's own source for the additional argument.
        tagged = next(line for line in text.splitlines() if "anchor: computation" in line)
        statement.write_text(text.replace("## Honest weaknesses", f"## {axis}\n{tagged}\n## Honest weaknesses"))
    texts, _ = run_panel.load_materials(materials)
    review = texts["_review"]
    prompt = run_panel.render_judge_prompt(texts, commitment)
    assert goal["scale"] in prompt and "Do not run or require a benchmark" in prompt
    entry = json.loads(vote_reply("tie", "prompt"))
    entry["scores"][axis] = {
        "a": {"score": 2, "reason": "Same accuracy in one pass", "estimate": "Constant storage",
              "uncertainty": "Assumes independent samples"},
        "b": {"score": 0, "reason": "Retains the entire sample", "estimate": "Linear storage",
              "uncertainty": "May compress repeated values"},
    }
    assert parse(review, entry)[0] is None
    entry["vote"] = "a"
    assert parse(review, entry)[1] is None
    del entry["scores"][axis]["a"]["uncertainty"]
    assert parse(review, entry)[0] is None
    entry["scores"][axis]["a"] = {"score": None, "reason": "Precision requirement may change the scaling"}
    entry["vote"] = "tie"
    assert parse(review, entry)[1] is None


def test_separate_render_calls_cannot_mix_revisions_or_replace_history(panel, tmp_path):
    from test_run_panel_mock import CARD_B, run_panel_cli

    materials, _ = panel
    originals = {p: p.read_bytes() for p in materials.iterdir()}
    for mode in ("--render-card-summaries", "--render-statement-prompts"):
        revised = tmp_path / "revised.json"
        revised.write_text(json.dumps(dict(json.loads(CARD_B.read_text()), revision=7)))
        result = run_panel_cli(materials, tmp_path / "unused", [
            mode, "--card-a", str(CARD_A), "--card-b", str(revised)])
        assert result.returncode != 0 and "new match directory" in result.stderr
        assert {p: p.read_bytes() for p in materials.iterdir()} == originals
