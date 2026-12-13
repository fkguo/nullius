"""Equivalent presentation, ambiguous decisions and evidence binding."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path[:0] = [str(SCRIPTS / name) for name in ("gates", "lib", "bin")]

import build_team_packet as packet
import check_branch_completeness as branches
import check_convergence_registration as registration
import check_draft_convergence as draft
import check_problem_framing_snapshot as framing
import check_reproducibility_capsule as capsule
import check_research_plan as plan
import check_scan_dependency as scans
import check_team_convergence as team
import information_membrane as membrane
import member_evidence
import run_member_review as intake
import summarize_team_reports as summary
from agent_reply import read_answer
from md_utils import finding_items
from semantic_packet_curator import CandidateRecord, curate_candidates


def tool(name, *args):
    subprocess.run([sys.executable, str(SCRIPTS / "bin" / name), *map(str, args)], check=True, timeout=30)


def test_preserve_short_and_partly_written_plans(tmp_path):
    (tmp_path / "project_brief.md").write_text("Check whether the sign changes.")
    notes = tmp_path / "research_plan.md"
    concise = "## 目标\n比较两种估计量的偏差。\n"
    assert not plan._looks_like_template(concise)
    assert plan._looks_like_template("## Goal\n<!-- draft -->\n~~~\n" + concise * 100 + "~~~\n")
    for text in [concise, concise + "Last updated: <YYYY-MM-DD>\n"]:
        notes.write_text(text)
        tool("auto_fill_research_plan.py", "--root", tmp_path, "--deterministic")
        assert notes.read_text() == text
    notes.unlink()
    tool("auto_fill_research_plan.py", "--root", tmp_path, "--deterministic")
    assert plan._looks_like_template(notes.read_text())


def test_preflight_does_not_invent_verified_results(tmp_path):
    (tmp_path / "project_brief.md").write_text("Check whether the sign changes.")
    (tmp_path / "research_team_config.json").write_text('{"prework":{"notes_path":"work/preflight.md"}}')
    tool("auto_fill_prework.py", "--root", tmp_path, "--deterministic")
    note = tmp_path / "work/preflight.md"
    assert "Verification: spot-checked" not in note.read_text()
    assert framing._framing_issues(framing._extract_problem_framing_section(note.read_text()))
    text = """### **Problem Framing Snapshot**
Problem sentence: 误差是否变号？
**Inputs**：
  原始记录
- Outputs: 残差
+ Scope: 观测区间
* Anti-scope: 外推
Falsification / kill criteria: 负残差可否定非负性。
- P1: 原始定义 | **Source:** [推导](proof.md)
- D1: 将数据代入原式。
"""
    note.write_text(text)
    tool("auto_fill_prework.py", "--root", tmp_path, "--deterministic")
    assert note.read_text() == text
    assert not framing._framing_issues(framing._extract_problem_framing_section(text))
    for bad in (text + "Scope: other", text.replace("[推导](proof.md)", "not supplied"),
                text.replace("原始记录", ""), text.replace("将数据代入原式。", "TODO")):
        assert framing._framing_issues(framing._extract_problem_framing_section(bad))


def test_receipt_replay_and_selection_require_one_answer(tmp_path):
    assert intake.read_answer is member_evidence.read_answer is read_answer
    assert read_answer('~~~JSON\n{"requests":{}}\n~~~~') == {"requests": {}}
    assert read_answer('{"x":1e3,"y":0.0e-400}') == {"x": 1000, "y": 0}
    for raw in ['{"a":{"files_read":[],"files_read":[1]}}', "~~~json\n{}\n~~~\n{}", '{"x":NaN}',
                '{"x":1e400}', '{"x":-1e-400}']:
        with pytest.raises(ValueError):
            read_answer(raw)
    choice = tmp_path / "choice.json"
    candidates = [CandidateRecord(k, "section", k, "raw", i, i, k, k, {}, i)
                  for i, k in enumerate(["A", "B"], 1)]
    vote = {"decisions": [{"candidate_id": "B", "status": "selected", "rationale": "Raw data"}]}
    for payload, expected in [(vote, "semantic_selected"), ({}, "candidate_fallback"),
                              (dict(vote, status="unavailable"), "candidate_fallback")]:
        choice.write_text("~~~json\n" + json.dumps(payload) + "\n~~~~")
        result = curate_candidates(selection_kind="draft_focus_sections", candidates=candidates,
                                   adjudication_path=choice, max_primary=1, fallback_count=1)
        assert result["render_plan"]["mode"] == expected


def test_membrane_allows_case_variation_only_for_valid_decisions(monkeypatch):
    config = membrane.MembraneConfig(api_key="test", api_base_url="https://test.invalid", model="fixture")
    vote = {"decision": " pass ", "segment_index": 1}
    for items, expected in [([vote], "PASS"), ([dict(vote, segment_index=True)], "BLOCK"),
                            ([vote, dict(vote, decision="block")], "BLOCK")]:
        monkeypatch.setattr(membrane, "_call_llm", lambda *a, **kw: {"classifications": items})
        assert membrane._classify_segments(["raw"], config=config)[0]["decision"] == expected


def test_sections_and_dispositions_survive_the_whole_template(tmp_path):
    report = tmp_path / "member.md"
    text = """## Minor Issues
1) clarify the
   data source
### **2. Verdict**
needs revision
## Minor Issues
None.
### Major Gaps
Missing evidence
"""
    report.write_text(text)
    assert finding_items(text, "Minor Issues") == ["clarify the data source"]
    assert summary._parse(report).major_gaps == "Missing evidence"
    assert team._parse_blocking_count(text) == 1
    out = tmp_path / "response.md"
    tool("build_adjudication_response.py", "--member-a", report, "--member-b", report, "--out", out, "--tag", "fixture")
    rendered = out.read_text().replace("Headline result: (fill)", "Headline result: none — method only")
    rendered = rendered.replace("Supersedes: (fill)", "Supersedes: none").replace("Rewritten sections: (fill)", "Rewritten sections: none")
    assert "clarify the data source" in rendered
    section = registration.extract_registration_section(rendered)
    assert not registration.parse_declaration(section).errors
    assert registration.extract_registration_section(rendered + "\n### Result registration\n") is None


def test_contradictions_remain_visible(tmp_path):
    assert team._parse_comparison("Comparison: match failed") != "pass"
    assert team._parse_blocking_count("### Verdict\nBlocking issues: **none** except one issue") != 0
    assert not team._validate_nontriviality("## Computation Replication\nTriviality classification: NONTRIVIAL\n"
                                           "Falsification pathway:\nFailure mode targeted:\nNontriviality reason: INDEPENDENT_PATH")
    review = tmp_path / "review.md"
    text = "~~~md\n### **Verdict**\n**Verdict:** ready for review cycle\n%s\n### Blocking Issues\n- none\n~~~"
    for extra in ["", "- needs revision", "Blocking issues: unresolved", "Blocking count: 1"]:
        review.write_text(text % extra)
        assert bool(draft._parse_report("A", review).errors) == bool(extra)


def test_inline_decisions_and_literal_comment_delimiters(tmp_path):
    review = tmp_path / "draft.md"
    text = "## Decision\n**Decision:** ready for review cycle\n1. **Blockers:** No blocking issues found."
    review.write_text(text)
    assert not draft._parse_report("A", review).errors
    for extra in ("## Decision\nneeds revision", "## Blockers\n- Missing source", "Blockers: unresolved"):
        review.write_text(text + "\nCheck `<!--`.\n" + extra + "\nThen `-->`.")
        assert draft._parse_report("A", review).errors
    assert team._parse_blocking_count("## Decision\nBlockers: No blockers identified.") == 0
    assert team._parse_blocking_count("## Verdict\nBlocking issues: none\nBlockers: missing source") != 0


def test_step_ranges_agree_with_blind_packet():
    text = ("### **1. Step 1：First**\n#### Check\nhidden\nStep verdict: CHALLENGED\n"
            "### Step 2: Next\nretained\nStep verdict: CONFIRMED\n")
    assert [v for _, v in team._parse_step_verdicts(text)] == ["CHALLENGED", "CONFIRMED"]
    masked = packet._redact_critical_steps(text, ["1"])
    assert "hidden" not in masked and "retained" in masked


CAPSULE = """<!-- REPRO_CAPSULE_START -->
+ **Milestone kind:** dataset  # table only
#### A) Model
Retained terms: all
Dropped terms: none
#### B) Exact inputs
Name | Value
--- | ---
a | 3
#### C) One-command reproduction
~~~sh
python run.py --pattern "<!-- tag -->"
~~~~
#### D) Expected outputs
1. `data.json` — original
2. table.csv
#### E) Headline numbers
- Min headline numbers: 1
1) **H1**： [T2] value = 3.125 (from data.json:x) (exact)
#### F) Environment
Python: 3.12
- run.py (git=0123456)
#### G) Sweep semantics / parameter dependence
* **Scanned variables**： a
Dependent recomputations: none
Held-fixed constants: b
#### H) Branch Semantics / Multi-root Contract
**Multi-root quantities:** none
Bands shown: no
#### J) Method-validity preconditions
Not applicable: 直接读取数据
<!-- REPRO_CAPSULE_END -->
"""


def test_capsule_checks_declared_results_and_blind_outputs(tmp_path, monkeypatch):
    note = tmp_path / "notes.md"
    (tmp_path / "data.json").write_text('{"x":3.125,"y":true}')
    (tmp_path / "table.csv").write_text("a\n3\n")
    note.write_text(CAPSULE)
    assert capsule.check_capsule(note).ok
    assert not branches.parse_branch_contract(note).applicable
    assert scans._parse_scanned_vars_from_g_section(CAPSULE) == ["a"]
    assert packet._parse_capsule_commands(CAPSULE) == ['python run.py --pattern "<!-- tag -->"']
    hidden = "<!--\n~~~sh\nexample only\n~~~\n-->\n"
    with_example = CAPSULE.replace("~~~sh", hidden + "~~~sh")
    assert packet._parse_capsule_commands(with_example) == packet._parse_capsule_commands(CAPSULE)
    assert not packet._parse_capsule_commands("### C) One-command reproduction\n" + hidden)
    assert packet._parse_capsule_outputs(CAPSULE) == ["data.json", "table.csv"]
    monkeypatch.setattr(packet, "_git_info", lambda *args, **kwargs: (None, None))
    monkeypatch.setattr(packet, "_git_changed_files", lambda *args, **kwargs: [])
    monkeypatch.setattr(packet, "_run_pointer_lint", lambda *args, **kwargs: ("", 0))
    for blind in (False, True):
        out = tmp_path / "packet.md"
        args = ["build_team_packet.py", "--tag", "fixture", "--out", str(out), "--notes", str(note)]
        monkeypatch.setattr(sys, "argv", args + (["--workflow-mode", "asymmetric", "--blind-numerics"] if blind else []))
        assert packet.main() == 0
        assert ("3.125" in out.read_text()) != blind
    for expr in ("value(a=2) = 3.125", "value ≈ 312.5 × 10^−2", "value = 3.125 (tol=1e−6)"):
        note.write_text(CAPSULE.replace("value = 3.125", expr))
        assert capsule.check_capsule(note).ok, expr
    for bad in ["~~~md\n" + CAPSULE + "~~~", CAPSULE.replace("table.csv", "./data.json"),
                CAPSULE.replace("table.csv", "`missing.csv` (data)"), CAPSULE.replace("dataset", "computational"),
                CAPSULE.replace("直接读取数据", "**TBD**"), CAPSULE.replace("直接读取数据", "none"),
                CAPSULE.replace("Dropped terms: none", "Dropped terms:"), CAPSULE.replace("Scanned variables**： a", "Scanned variables**："),
                CAPSULE.replace("value = 3.125", "value = 9, other = 3.125"),
                CAPSULE.replace("3.125", "3.125 × 10^0.5"),
                CAPSULE.replace("(exact)", "(tol=bad)"), CAPSULE.replace("(exact)", "(tol=1) (tol=0)"),
                CAPSULE.replace("value = 3.125", "value(a=3.125) = 1"), CAPSULE.replace("3.125", "3.125 × 10^4"),
                CAPSULE.replace("value = 3.125", "value (tol=3.125)"), CAPSULE.replace("3.125", "1").replace("json:x", "json:y"),
                CAPSULE.replace("3.125", "3.125001").replace("(exact)", "(tol=1e-9)"),
                CAPSULE.replace("#### F)", "- H2: [T1] wrong = 9 (from data.json:x)\n#### F)")]:
        note.write_text(bad)
        assert not capsule.check_capsule(note).ok, bad


def test_output_emphasis_preserves_file_identity_for_all_readers(tmp_path):
    note = tmp_path / "notes.md"
    (tmp_path / "data.json").write_text('{"x":3.125}')
    table = tmp_path / "_table.csv"
    table.write_text("a,x\n3,3.125\n")
    for token in ["_table.csv", "**_table.csv**", "__`_table.csv`__"]:
        text = CAPSULE.replace("table.csv", token)
        note.write_text(text)
        assert capsule.check_capsule(note).ok
        assert packet._parse_capsule_outputs(text) == ["data.json", table.name]
        assert scans._guess_artifacts_from_capsule(text, tmp_path)[0] == table
    literal = CAPSULE.replace("table.csv", "`**_table.csv**`")
    note.write_text(literal)
    assert packet._parse_capsule_outputs(literal)[1] == "**_table.csv**"
    assert not capsule.check_capsule(note).ok


def test_packet_keeps_all_declared_shell_commands_in_order():
    text = """### C) One-command reproduction
~~~bash -e
# previous settings
python run.py --previous
~~~
~~~console
$ ignored transcript
~~~
~~~sh
python run.py --current
~~~
"""
    assert packet._parse_capsule_commands(text) == [
        "# previous settings", "python run.py --previous", "python run.py --current",
    ]
    assert not packet._parse_capsule_commands("### C) One-command reproduction\n~~~console\n$ echo test\n~~~")


@pytest.mark.parametrize("value", [
    "5.1 · 10^-3", "5.1 x 10^-3", "5.1⋅10⁻³", "5.1(2) × 10^-3", "5.1(2)e-3",
    r"5.1 \cdot 10^{-3}", "5.1×10^−3",
])
def test_capsule_compares_the_full_magnitude(tmp_path, value):
    note = tmp_path / "notes.md"
    note.write_text(CAPSULE.replace("3.125", value))
    (tmp_path / "table.csv").write_text("a\n3\n")
    result = tmp_path / "data.json"
    result.write_text('{"x":5.1}')
    assert not capsule.check_capsule(note).ok
    result.write_text('{"x":0.0051}')
    assert capsule.check_capsule(note).ok
    line, = capsule.headlines(note.read_text())
    assert packet._parse_headline_from_pointer(line) == ("H1", 0.0051, "data.json:x")


@pytest.mark.parametrize("claim,valid", [
    ("3.125 (from table.csv?where=a:3&field=x) (rtol=0)", True),
    ("3.125 (from data.json:x), other = 2", False),
    ("3.125 (from data.json:x) (other = 2)", False),
    ("3.125 (rtol=0), other ≈ 2 (from data.json:x)", False),
    ("1e400 (from data.json:x)", False),
    ("1e-400 (from data.json:x)", False),
    ("3.125 · 10^0.5 (from data.json:x)", False),
    ("3.125 (from data.json:x) (tol=0, value=8)", False),
    ("3.125 ± 0.1 × 10^-3 (from data.json:x)", False),
    ("3.125 ± 0.1 (from data.json:x)", True),
    ("3.125 e -3 (from data.json:x)", False),
    ("3,125 (from data.json:x)", False),
])
def test_evidence_annotations_do_not_truncate_headline_claims(tmp_path, claim, valid):
    note = tmp_path / "notes.md"
    (tmp_path / "data.json").write_text('{"x":3.125}')
    (tmp_path / "table.csv").write_text("a,x\n3,3.125\n")
    text = CAPSULE.replace("3.125 (from data.json:x) (exact)", claim)
    note.write_text(text)
    assert capsule.check_capsule(note).ok is valid
    table, warnings = packet._build_headline_check_table(capsule.headlines(text), tmp_path)
    assert bool(table) is valid and bool(warnings) is not valid
