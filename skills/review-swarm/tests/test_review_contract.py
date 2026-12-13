from __future__ import annotations

import importlib.util
import json
from pathlib import Path


def _load_review_contract_module():
    repo_root = Path(__file__).resolve().parents[1]
    module_path = repo_root / "scripts" / "bin" / "review_contract.py"
    spec = importlib.util.spec_from_file_location("review_contract", module_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Failed to load module spec: {module_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_markdown_contract_validation_accepts_required_shape() -> None:
    mod = _load_review_contract_module()
    text = """VERDICT: READY

## Blockers
- none

## High-severity
- none

## Non-blocking
- none

## Real-research fit
- yes

## Robustness & safety
- yes

## Specific patch suggestions
- none
"""
    assert mod.check_review_contract_text(text) == []


def test_json_contract_validation_accepts_fenced_json() -> None:
    mod = _load_review_contract_module()
    text = """```json
{"verdict":"PASS","blocking_issues":[],"summary":"usable"}
```"""
    assert mod.check_review_contract_text(text) == []
    assert mod.first_verdict(Path(__file__)) is None  # smoke: nonexistent contract data isn't inferred from this file


def test_sanitize_contract_text_strips_preamble_before_verdict() -> None:
    mod = _load_review_contract_module()
    text = "\n\npreamble\nVERDICT: NOT_READY\n\n## Blockers\n- one\n"
    assert mod.sanitize_contract_text(text).startswith("VERDICT: NOT_READY\n")


def test_sanitize_gemini_output_recovers_json_payload(tmp_path: Path) -> None:
    mod = _load_review_contract_module()
    out = tmp_path / "gemini_output.txt"
    out.write_text(
        "MCP issues detected. Run /mcp list for status.\n"
        "thought: checking packet\n"
        '{"verdict":"PASS","blocking_issues":[],"summary":"usable"}\n',
        encoding="utf-8",
    )

    changed = mod.sanitize_gemini_output(out)

    assert changed is True
    assert out.read_text(encoding="utf-8") == '{"verdict":"PASS","blocking_issues":[],"summary":"usable"}\n'


def test_first_verdict_maps_json_pass_to_ready(tmp_path: Path) -> None:
    mod = _load_review_contract_module()
    out = tmp_path / "review.json"
    out.write_text('{"verdict":"PASS","blocking_issues":[],"summary":"ok"}\n', encoding="utf-8")
    assert mod.first_verdict(out) == "VERDICT: READY"


def _markdown(mod):
    return "VERDICT: READY\n" + "\n".join(h + "\n- none" for h in mod.REQUIRED_HEADERS)


def test_equivalent_markdown_is_one_explicit_review() -> None:
    mod = _load_review_contract_module()
    report = (_markdown(mod).replace("VERDICT: READY", "**Verdict:**  ready")
              .replace("## Blockers\n- none", "##  blockers (critical) ##\n+ **None.**")
              .replace("## High-severity", "## HIGH-SEVERITY"))
    report = report.rsplit("- none", 1)[0]
    report += "\n````\n```\nVERDICT: NOT_READY\n## Blockers\n```\n````"
    text = "\ufeff~~~markdown\r\n" + report + "\r\n~~~"
    assert mod.check_review_contract_text(text) == []
    assert mod.first_verdict_text(text) == "VERDICT: READY"
    assert mod.review_approval_state(text) == ("approved", "")


def test_markdown_requires_actual_sections_and_one_verdict() -> None:
    mod = _load_review_contract_module()
    report = _markdown(mod)
    for invalid in (
        "VERDICT: READY\nExample: " + ", ".join(mod.REQUIRED_HEADERS),
        "VERDICT: READY\n````\n```\n" + report + "\n```\n````",
        "VERDICT: READY\n<!--\n" + report + "\n-->",
        report.replace("## Blockers", "## BlockersElsewhere"),
        report.replace("- none", "", 1),
        report + "\n## BLOCKERS\n- another issue",
        report + "\nVERDICT: READY",
        report + "\n**VERDICT: NOT_READY**",
        "VERDICT: UNKNOWN\n" + report,
        "```markdown\n" + report,
        "~~~~\n```\n" + report + "\n```\n~~~~",
        "```markdown\n" + report + "\n```\nmore text",
    ):
        assert mod.review_approval_state(invalid)[0] == "unrecognized"
        assert mod.check_review_contract_text(mod.sanitize_gemini_text(invalid))
    for line in ("- unresolved finding", "    1. nested finding", "not checked", "None. Except one"):
        text = report.replace("- none", line, 1)
        assert mod.review_approval_state(text)[0] == "not_approved"
        assert mod.check_review_contract_text(text)
        assert mod.check_review_contract_text(text.replace(": READY", ": NOT_READY")) == []


def test_json_explicit_verdict_summary_and_consistency() -> None:
    mod = _load_review_contract_module()
    base = {"verdict": " pass ", "summary": "a\u2028b", "blocking_issues": []}
    text = json.dumps(base, ensure_ascii=False)
    assert mod.parse_review_report(mod.sanitize_contract_text(text)) == ("VERDICT: READY", [])
    for value in (None, 1, True, {}, [], "UNCLEAR", "PASS pending"):
        bad = json.dumps({**base, "verdict": value})
        assert mod.first_verdict_text(bad) is None
        assert mod.check_review_contract_text(bad)
    for invalid in (
        text.replace("{", '{"verdict":"FAIL",'),
        text.replace("{", '{"blocking_issues":["open"],'),
        text.replace("{", '{"data":NaN,'),
        json.dumps({**base, "summary": None}),
        json.dumps({**base, "summary": "  "}),
        "```json\n" + text,
        text + "\n```",
    ):
        assert mod.review_approval_state(invalid)[0] == "unrecognized"
    conflict = json.dumps({**base, "blocking_issues": ["missing evidence"]})
    assert mod.check_review_contract_text(conflict)
    assert mod.review_approval_state(conflict)[0] == "not_approved"
    refused = json.dumps({**base, "verdict":"fail"})
    assert mod.parse_review_report(refused) == ("VERDICT: NOT_READY", [])
    assert mod.review_approval_state(refused)[0] == "not_approved"


def test_notebook_decision_cannot_contradict_explicit_coverage():
    mod = _load_review_contract_module()
    report = dict(review_kind="notebook", schema_version=1, verdict="PASS",
                  blocking_issues=[], summary="The sections agree.", scope_sha256="a"*64,
                  cross_section_reasoning="The terms use the same definitions.",
                  sections=[], dependencies=[], missing_dependencies=[],
                  dependency_closure="complete", coverage_status="complete")
    assert mod.check_review_contract_text(json.dumps(report)) == []
    for change in (dict(schema_version=True), dict(coverage_status="incomplete"),
                   dict(dependency_closure="incomplete"), dict(missing_dependencies=["reference"])):
        assert mod.check_review_contract_text(json.dumps({**report, **change}))
    assert not mod.check_review_contract_text(json.dumps({**report, "verdict":"FAIL", "coverage_status":"incomplete"}))


def test_invalid_utf8_cannot_supply_a_review(tmp_path):
    mod = _load_review_contract_module()
    review = tmp_path / "review.json"
    review.write_bytes(b'{"verdict":"PASS","blocking_issues":[],"summary":"\xff"}')
    assert mod.check_review_contract_file(review)
    assert mod.first_verdict(review) is None


def test_visible_findings_and_verdicts_survive_comments_and_subheadings():
    mod = _load_review_contract_module()
    base = _markdown(mod)
    for finding in ("<!-- note --> unresolved issue", "<!-- note\n--> unresolved issue",
                    "<!-- one --> missing <!-- two --> input", "## Details\n- missing source",
                    "### Detail\n- missing source", "#### Unresolved issue"):
        text = base.replace("- none", "- none\n" + finding, 1)
        assert mod.review_approval_state(text)[0] == "not_approved"
    for other in ("<!-- note --> VERDICT: NOT_READY", "<!-- note\n--> **VERDICT:** NOT_READY",
                  "### VERDICT: NOT_READY", "- VERDICT: NOT_READY", "_VERDICT: NOT_READY_",
                  "- **VERDICT:** NOT_READY", "- **VERDICT**: NOT_READY",
                  "### 2. __Verdict:__ **NOT_READY**"):
        text = base + "\n" + other
        assert mod.first_verdict_text(text) is None
        assert mod.review_approval_state(text)[0] == "unrecognized"
    hidden = base + "\n<!--\nVERDICT: NOT_READY\n-->"
    assert mod.review_approval_state(hidden)[0] == "approved"


def test_markdown_declaration_and_sections_can_use_equivalent_heading_styles():
    mod = _load_review_contract_module()
    report = _markdown(mod).replace("VERDICT: READY", "## **Verdict:** **Ready**").replace("- none", "- *none*")
    labels = ("### 1. **Blockers:**", "# __2) High-severity__", "### (3) Non-blocking:",
              "**Real-research fit**:", "5. Robustness & safety", "#### *Specific patch suggestions*：")
    for header, label in zip(mod.REQUIRED_HEADERS, labels):
        report = report.replace(header, label)
    for prefix in ("", "<!-- note -->\n", "# Review\n\n", "<!-- internal -->\n# Review\n"):
        assert mod.review_approval_state(prefix + report)[0] == "approved"
    for prefix in ("### VERDICT: UNKNOWN\n", "## Blockers\n", "Here is a quoted example.\n"):
        assert mod.review_approval_state(prefix + report)[0] == "unrecognized"
    assert mod.review_approval_state(report + "\n### **Blockers**:\nnone")[0] == "unrecognized"


def test_notebook_batch_and_joint_decisions_respect_explicit_missing_evidence():
    mod = _load_review_contract_module()
    base = dict(schema_version=1, verdict="PASS", summary="Checks agree.", blocking_issues=[],
                coverage_status="complete", missing_dependencies=[], inventory_sha256="a"*64)
    for fields in (dict(review_kind="notebook_batch", units=[dict(status="complete")]),
                   dict(review_kind="notebook_cross_section", dependency_closure="complete",
                        original_unit_coverage=[], cross_section_reasoning="Terms agree.")):
        report = {**base, **fields}
        assert mod.review_approval_state(json.dumps(report))[0] == "approved"
        for change in (dict(coverage_status="incomplete"), dict(dependency_closure="incomplete"),
                       dict(missing_dependencies=["source"]), dict(additional_context_requests=["original"]),
                       dict(units=[dict(status="incomplete")]), dict(section_reviews=[dict(status="unavailable")]),
                       dict(opaque_sources=[dict(required_for_reasoning=True)])):
            case = {**report, **change}
            assert mod.review_approval_state(json.dumps(case))[0] != "approved"
            case["verdict"] = "FAIL"
            assert mod.review_approval_state(json.dumps(case))[0] == "not_approved"


def test_labeled_findings_remain_visible_before_and_after_the_verdict():
    mod = _load_review_contract_module()
    fields = "\n".join(h[3:] + ": none" for h in mod.REQUIRED_HEADERS)
    report = fields.replace("Blockers: none", "**Blockers:** none") + "\nVerdict： READY"
    for view in (str, mod.sanitize_contract_text, mod.sanitize_gemini_text):
        assert mod.review_approval_state(view(report)) == ("approved", "")
        wrong = report.replace("**Blockers:** none", "Blockers: missing source")
        assert mod.review_approval_state(view(wrong))[0] == "not_approved"
        for label in ("1. **Blockers:** none", "**Blockers:** No blockers identified.",
                      "**Blockers:** No blocking issues found."):
            assert mod.review_approval_state(view(report.replace("**Blockers:** none", label)))[0] == "approved"
        for extra in ("Blockers: wrong sign", "## Blockers： missing source", "VERDICT： NOT_READY",
                      "### 1. **Blockers:** [Other] wrong sign", "**Verdict :** NOT_READY",
                      "***Verdict: NOT_READY***", "Check `<!--`.\nVERDICT: NOT_READY\nSee `-->`."):
            for raw in (extra + "\n" + _markdown(mod), _markdown(mod) + "\n" + extra):
                assert mod.review_approval_state(view(raw))[0] != "approved"
        assert mod.review_approval_state(view(report.replace("Blockers:** none", "Blockers:**")))[0] != "approved"


def test_review_declarations_keep_meaning_across_intake_and_replay():
    mod = _load_review_contract_module()
    base = _markdown(mod)
    for view in (str, mod.sanitize_contract_text, mod.sanitize_gemini_text):
        for valid in (
            base.replace("READY", "**_READY_**").replace("- none", "- **_none_**"),
            base.replace("VERDICT: READY", "Overall verdict: Ready."),
            base.replace("READY", "**READY**."),
            base.replace("VERDICT: READY", "**VERDICT: READY**."),
            base.replace("Non-blocking", "Non-blocking issues").replace("- none", "No blockers were found."),
            '  {"verdict":"PASS","summary":"ok","blocking_issues":[]}',
        ):
            assert mod.review_approval_state(view(valid)) == ("approved", "")
        for invalid in (
            "    " + base, "\t" + base, base + "\nOverall verdict: NOT_READY",
            "Blocking: sign reversed\n" + base, base + "\n**Blocking issues:** missing calculations",
            base.replace("READY", "READY\nBlocking: sign reversed"),
            base.replace("READY", "READY. Pending further tests."),
            base.replace("VERDICT: READY", "**VERDICT: READY**. Pending further tests."),
            base.replace("READY", "READY\nFinal verdict: unknown"),
            '{"n":1e400,"verdict":"PASS","summary":"ok","blocking_issues":[]}',
        ):
            assert mod.review_approval_state(view(invalid))[0] != "approved"
        for note in ("the signs agree", "the signs disagree"):
            report = base.replace("- none", "- none — " + note, 1)
            assert mod.review_approval_state(view(report))[0] == "needs_context"
            assert mod.review_approval_state(view(report.replace("READY", "NOT_READY")))[0] == "not_approved"
