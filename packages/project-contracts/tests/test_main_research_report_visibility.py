from __future__ import annotations

import pytest

from report_contract_fixtures import complete_report, error_codes, validate_single_report


def test_report_structure_inside_fenced_code_does_not_count() -> None:
    fenced = "# Accepted\n\n```markdown\n" + complete_report("report-a") + "\n```\n\nAccepted; all checks passed.\n"
    result = validate_single_report(fenced)

    assert result["status"] == "fail"
    assert {"missing_report_metadata", "missing_report_section"} <= error_codes(result)


def test_required_field_inside_html_comment_does_not_count() -> None:
    report = complete_report("report-a").replace(
        "- Definitions: Documented in the linked evidence with scope and rationale.",
        "<!--\n- Definitions: Hidden text must not satisfy the narrative contract.\n-->",
        1,
    )
    result = validate_single_report(report)

    assert result["status"] == "fail"
    assert "incomplete_report_field" in error_codes(result)


def test_visible_report_with_an_ordinary_code_example_still_passes() -> None:
    example = """
```markdown
Copy this template.
<!-- REPORT_SECTION_RESULTS_START -->
- Definitions: This code example is not report structure.
<!-- REPORT_SECTION_RESULTS_END -->
```
"""
    report = complete_report("report-a").replace(
        "<!-- REPORT_SECTION_METHOD_END -->",
        example + "\n<!-- REPORT_SECTION_METHOD_END -->",
    )

    assert validate_single_report(report)["status"] == "pass"


def test_registry_inside_fenced_code_does_not_count() -> None:
    result = validate_single_report(
        index_mutator=lambda text, _: "# project_index.md\n\n```markdown\n" + text + "```\n",
    )

    assert result["status"] == "fail"
    assert "invalid_registry_markers" in error_codes(result)


def test_registry_data_inside_html_comment_does_not_count() -> None:
    def hide_registry(text: str, _: str) -> str:
        return text.replace(
            "<!-- MAIN_RESEARCH_REPORT_REGISTRY_START -->",
            "<!-- MAIN_RESEARCH_REPORT_REGISTRY_START -->\n<!--",
        ).replace("<!-- MAIN_RESEARCH_REPORT_REGISTRY_END -->", "-->\n<!-- MAIN_RESEARCH_REPORT_REGISTRY_END -->")

    result = validate_single_report(index_mutator=hide_registry)

    assert result["status"] == "fail"
    assert {"current_report_pointer_not_unique", "no_current_report"} <= error_codes(result)


def test_hidden_contradictory_values_do_not_count() -> None:
    report = complete_report("report-a").replace(
        "<!-- MAIN_RESEARCH_REPORT_METADATA_END -->",
        "<!--\n- Report ID: `contradiction`\n-->\n<!-- MAIN_RESEARCH_REPORT_METADATA_END -->",
    ).replace(
        "- Classification: `independent`",
        "- Classification: `independent`\n<!-- - Classification: `replay` -->",
        1,
    )

    def hide_index_links(text: str, path: str) -> str:
        return text.replace(
            f"- Current report: [report-a]({path})",
            f"- Current report: [report-a]({path}) <!-- [contradiction](reports/contradiction.md) -->",
        ).replace(
            f"| `report-a` | [report-a]({path}) |",
            f"| `report-a` | [report-a]({path}) <!-- [contradiction](reports/contradiction.md) --> |",
        )

    assert validate_single_report(report, index_mutator=hide_index_links)["status"] == "pass"


@pytest.mark.parametrize("location,expected", [
    ("- Current report: ", "current_report_link_not_unique"),
    ("| `report-a` | ", "registry_report_link_not_unique"),
])
def test_escaped_pointer_and_registry_links_do_not_count(location: str, expected: str) -> None:
    result = validate_single_report(index_mutator=lambda text, _: text.replace(location + "[", location + r"\["))
    assert expected in error_codes(result)


@pytest.mark.parametrize("heading", [
    "## Archive",
    "## Main research report\n\nAn earlier section.\n\n## Archive",
    "## Main research report\n\nAn earlier section.\n\n## Main research report",
    "Main research report\n---\n\n## Main research report",
    "## Main **research** report\n\n## Main research report",
    "## __Main__ research report\n\n## Main research report",
    "## Main research report\n\n##",
    '<a id="main-research-report"></a>\n\n## Main research report',
    "<pre>\n## Main research report\n</pre>",
    "    ## Main research report",
    "<!-- ## Main research report -->",
    "```md\n## Main research report\n```",
])
def test_fragment_must_address_the_section_containing_both_registry_markers(heading: str) -> None:
    result = validate_single_report(index_mutator=lambda text, _: text.replace("## Main research report", heading))
    assert "invalid_registry_section" in error_codes(result)


def test_comments_and_examples_cannot_add_rows_or_shadow_the_registry_heading() -> None:
    def extra(text: str, _: str) -> str:
        fake = "| `hidden` | [example](reports/hidden.md) | bad | none | none |"
        return ("```example\n## Main research report\n```\n" +
                text.replace("<!-- MAIN_RESEARCH_REPORT_REGISTRY_END -->",
                             f"\n<!--\n{fake}\n-->\n<!-- MAIN_RESEARCH_REPORT_REGISTRY_END -->") +
                "\n## Main research report\n\nAnother section.\n")

    result = validate_single_report(index_mutator=extra)
    assert result["status"] == "pass"
    assert result["registered_report_count"] == 1


def test_a_table_cannot_be_a_list_continuation() -> None:
    result = validate_single_report(index_mutator=lambda text, _: text.replace("\n\n| Report ID", "\n| Report ID"))
    assert "invalid_registry_table" in error_codes(result)


def test_inline_marker_examples_neither_shadow_nor_supply_real_markers() -> None:
    marker = "<!-- MAIN_RESEARCH_REPORT_REGISTRY_START -->"
    example = f"Example: `{marker}`\n\n"
    assert validate_single_report(index_mutator=lambda text, _: example + text)["status"] == "pass"
    result = validate_single_report(index_mutator=lambda text, _: text.replace(marker, example))
    assert "invalid_registry_markers" in error_codes(result)


@pytest.mark.parametrize("opening, closing", [
    ('<div class="data">evidence\n', "\n</div>\n"),
    ("<div>\n", "\n</div>\n"), ("<template>\n\n", "\n\n</template>\n"),
    ('<div style="display:none">\n\n', "\n\n</div>\n"),
    ("<div style='visibility: hidden'>\n\n", "\n\n</div>\n"),
    ("<div hidden>\n\n", "\n\n</div>\n"),
])
def test_html_block_cannot_supply_readable_evidence(opening, closing):
    report = complete_report("report-a")
    line = next(line for line in report.splitlines() if line.startswith("- Human-readable validation evidence:"))
    hidden = report.replace(line, opening + line + closing)
    assert validate_single_report(hidden)["status"] == "fail"


def test_registry_inside_hidden_container_and_impossible_dates_are_rejected():
    assert validate_single_report(index_mutator=lambda text, _: "<div hidden>\n\n" + text + "\n\n</div>")["status"] == "fail"
    invalid = complete_report("report-a").replace("2026-07-21", "2026-02-29")
    assert "invalid_report_created_date" in error_codes(validate_single_report(invalid))
