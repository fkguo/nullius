from __future__ import annotations

import pytest
import re

from report_contract_fixtures import complete_report, error_codes, validate_single_report
from project_contracts.scaffold_template_loader import load_scaffold_template


def test_complete_main_report_passes_structural_validation() -> None:
    result = validate_single_report()

    assert result["status"] == "pass"
    assert result["registered_report_count"] == 1


@pytest.mark.parametrize("title", ['"nullius-navigation"', "'Registry navigation'"])
def test_markdown_titles_do_not_change_report_link_targets(title: str) -> None:
    report = complete_report("report-a").replace('"nullius-navigation"', title)
    assert validate_single_report(report)["status"] == "pass"
    broken = report.replace("../project_index.md#main-research-report", "../absent.md#main-research-report")
    assert "missing_relation_registry_link" in error_codes(validate_single_report(broken))


@pytest.mark.parametrize("link", [
    r"\[note](../evidence.md)",
    r"[note\](../evidence.md)",
    r"[note]\(../evidence.md)",
    r"\\\[note](../evidence.md)",
    r"\``[note](../evidence.md)`",
    "`[note](../evidence.md)\n  more code`",
    "[note]<!-- gap -->(../evidence.md)",
    "[note](<!-- gap -->../evidence.md)",
    "<!-- [note](../evidence.md) -->",
    "![alt](../evidence.md)",
    "![alt [note](../evidence.md)](../image.png)",
    "[ ](../evidence.md)",
    "[\u200b](../evidence.md)",
    "[![ ](../image.png)](../evidence.md)",
    "[` `](../evidence.md)",
    "note <!-- [note](../evidence.md) -->",
    "[note](../missing.md)",
    "[note](../%2fevidence.md)",
    "[note](../evidence.md%00.txt)",
    "[note](http://)",
    "[note](https://example.org/data%2Ejson)",
])
def test_only_clickable_human_links_satisfy_both_evidence_fields(link: str) -> None:
    report = re.sub(r"\[[^\]]+\]\(\.\./evidence\.md\)", lambda _: link, complete_report("report-a"))
    result = validate_single_report(report)
    assert {"validation_evidence_not_human_readable", "machine_provenance_substitutes_for_human_evidence"} <= error_codes(result)
    assert "registered_report_mutated" not in error_codes(result)


@pytest.mark.parametrize("link", [
    r"\\[note](../evidence.md)",
    r"\![note](../evidence.md)",
    r"[note \[final\]](../evidence.md)",
    "[`note`](../evidence.md 'human evidence')",
    "[note](../evidence.md 'notes with a ` character')",
    '[note](../evidence(2).md "details (final)")',
    r"[note](../evidence\(2\).md)",
    "[note](../evidence%20note.md)",
    "[note](<../evidence note.md>)",
    "[note](https://example.org/notes?id=1#details)",
])
def test_visible_evidence_link_syntax(link: str) -> None:
    report = re.sub(r"\[[^\]]+\]\(\.\./evidence\.md\)", lambda _: link, complete_report("report-a"))
    assert validate_single_report(report, extra_files={"evidence(2).md": "note", "evidence note.md": "note"})["status"] == "pass"


@pytest.mark.parametrize("target", [
    "../archive_project_index.md#main-research-report",
    "../archive/project_index.md#main-research-report",
    "../project_index.md#unrelated",
    "../missing/project_index.md#main-research-report",
    "https://example.org/project_index.md#main-research-report",
])
def test_relation_registry_requires_the_exact_root_index_and_section(target: str) -> None:
    report = complete_report("report-a").replace("../project_index.md#main-research-report", target)
    result = validate_single_report(report, extra_files={
        "archive_project_index.md": "## Main research report\n",
        "archive/project_index.md": "## Main research report\n",
    })
    issue = next(item for item in result["errors"] if item["code"] == "missing_relation_registry_link")
    assert target in issue["message"]
    assert issue["path"] == "reports/report-a.md"


@pytest.mark.parametrize("replacement", [
    r"\[registry](../project_index.md#main-research-report)",
    "`[registry](../project_index.md#main-research-report)`",
    '<span title="[registry](../project_index.md#main-research-report)">title</span>',
    "[one](../project_index.md#main-research-report) [two](../evidence.md)",
    "[one](../project_index.md#main-research-report) [two][other]\n\n[other]: ../evidence.md",
])
def test_relation_registry_requires_exactly_one_visible_link(replacement: str) -> None:
    report = re.sub(r"(?m)^- Relation registry: .*", lambda _: "- Relation registry: " + replacement, complete_report("report-a"))
    assert "missing_relation_registry_link" in error_codes(validate_single_report(report))


@pytest.mark.parametrize("delimiter", ["`", "``"])
def test_code_examples_cannot_supply_clickable_report_evidence(delimiter: str) -> None:
    report = complete_report("report-a")
    report = re.sub(r"\[[^\]]+\]\(\.\./evidence\.md\)", lambda m: delimiter + m.group() + delimiter, report)
    result = validate_single_report(report)
    assert result["status"] == "fail"
    assert "validation_evidence_not_human_readable" in error_codes(result)
    assert "machine_provenance_substitutes_for_human_evidence" in error_codes(result)


@pytest.mark.parametrize(
    ("old", "new", "code"),
    [
        ("# Main research report: report-a\n", "", "main_report_title_not_unique"),
        ("# Main research report: report-a", "# Main research report: <REPORT_TITLE>", "incomplete_main_report_title"),
        (
            "# Main research report: report-a",
            "# Main research report: report-a\n# Main research report: contradiction",
            "main_report_title_not_unique",
        ),
        (
            "# Main research report: report-a",
            "# Main research report: report-a\n# Main research report:",
            "main_report_title_not_unique",
        ),
    ],
)
def test_main_report_title_failures(old: str, new: str, code: str) -> None:
    result = validate_single_report(complete_report("report-a").replace(old, new, 1))

    assert result["status"] == "fail"
    assert code in error_codes(result)


def test_template_instructions_do_not_leak_into_researcher_facing_report() -> None:
    template = load_scaffold_template("main_research_report_template.md")
    report = complete_report("report-a")
    for phrase in (
        "Copy this template",
        "Do not promote this template",
        "Passing the structural validator",
        "Add one record per validation",
        "For a replay record",
    ):
        assert phrase not in template
        assert phrase not in report


@pytest.mark.parametrize("extra", ["`contradiction`", ""])
def test_duplicate_visible_report_id_in_metadata_fails_closed(extra: str) -> None:
    report = complete_report("report-a").replace(
        "- Report ID: `report-a`",
        f"- Report ID: `report-a`\n- Report ID: {extra}",
        1,
    )
    result = validate_single_report(report)

    assert result["status"] == "fail"
    assert "report_metadata_field_not_unique" in error_codes(result)


def test_authoring_process_prose_cannot_survive_report_promotion() -> None:
    report = complete_report("report-a").replace(
        "<!-- REPORT_SECTION_ORIGIN_START -->",
        "Copy this template before promotion.\n\n<!-- REPORT_SECTION_ORIGIN_START -->",
    )
    result = validate_single_report(report)

    assert result["status"] == "fail"
    assert "authoring_process_leaked_into_report" in error_codes(result)


@pytest.mark.parametrize(("move", "code"), [(True, "report_field_wrong_section"), (False, "report_field_not_unique")])
def test_required_field_is_bound_to_one_authoritative_section(move: bool, code: str) -> None:
    field = "- Derivation chain: Documented in the linked evidence with scope and rationale."
    report = complete_report("report-a")
    if move:
        report = report.replace(field, "", 1)
    report = report.replace("<!-- REPORT_SECTION_ORIGIN_END -->", field + "\n<!-- REPORT_SECTION_ORIGIN_END -->")
    result = validate_single_report(report)

    assert result["status"] == "fail"
    assert code in error_codes(result)


def test_short_closeout_summary_cannot_masquerade_as_main_report() -> None:
    summary = """# Accepted

<!-- MAIN_RESEARCH_REPORT_METADATA_START -->
- Report kind: `main_research_report`
- Report ID: `report-a`
- Created: `2026-07-21`
- Supersedes report ID: `none`
- Relation registry: [registry](../project_index.md#main-research-report)
<!-- MAIN_RESEARCH_REPORT_METADATA_END -->

Accepted; all checks passed.
"""
    result = validate_single_report(summary)

    assert result["status"] == "fail"
    assert "missing_report_section" in error_codes(result)
