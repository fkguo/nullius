from __future__ import annotations

import tempfile
from pathlib import Path

import pytest

from report_contract_fixtures import (
    complete_report,
    error_codes,
    validate_main_research_report,
    validate_single_report,
    write_registry,
    write_report,
)


def test_superseding_report_requires_current_entry_point_switch() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        (root / "evidence.md").write_text("# Evidence\n", encoding="utf-8")
        old_path, old_hash = write_report(root, "report-old")
        new_path, new_hash = write_report(root, "report-new", supersedes="report-old")
        write_registry(
            root,
            "report-old",
            [
                ("report-old", old_path, old_hash, "none", "report-new"),
                ("report-new", new_path, new_hash, "report-old", "none"),
            ],
        )
        result = validate_main_research_report(root)

    assert result["status"] == "fail"
    assert "current_report_not_chain_head" in error_codes(result)


def test_current_report_can_supersede_a_structurally_incomplete_history() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        (root / "evidence.md").write_text("# Evidence\n", encoding="utf-8")
        old = """# Earlier report

<!-- MAIN_RESEARCH_REPORT_METADATA_START -->
- Report kind: `main_research_report`
- Report ID: `report-old`
- Created: `2026-07-20`
- Supersedes report ID: `none`
- Relation registry: [registry](../project_index.md#main-research-report)
<!-- MAIN_RESEARCH_REPORT_METADATA_END -->

Earlier account.
"""
        old_path, old_hash = write_report(root, "report-old", text=old)
        new_path, new_hash = write_report(root, "report-new", supersedes="report-old")
        write_registry(
            root,
            "report-new",
            [
                ("report-old", old_path, old_hash, "none", "report-new"),
                ("report-new", new_path, new_hash, "report-old", "none"),
            ],
        )
        result = validate_main_research_report(root)

    assert result["status"] == "pass"


def test_current_report_id_must_be_declared_once() -> None:
    result = validate_single_report(
        index_mutator=lambda text, _: text.replace(
            "- Current report ID: `report-a`",
            "- Current report ID: `report-a`\n- Current report ID: `report-a`",
        ),
    )

    assert result["status"] == "fail"
    assert "current_report_pointer_not_unique" in error_codes(result)


def test_unselected_scaffold_pointer_is_unambiguous() -> None:
    def empty(text: str, path: str) -> str:
        return text.replace(f"- Current report: [report-a]({path})", "- Current report: `(none yet)`")

    assert error_codes(validate_single_report(index_mutator=empty)) == {"no_current_report"}


def test_index_must_be_the_projects_own_file(tmp_path: Path) -> None:
    index = _two_reports(tmp_path, superseding=True)
    alias = index.with_name("archive_project_index.md")
    index.rename(alias)
    index.symlink_to(alias)
    assert error_codes(validate_main_research_report(tmp_path)) == {"invalid_project_index"}


def test_current_report_pointer_must_contain_one_markdown_link() -> None:
    result = validate_single_report(
        index_mutator=lambda text, path: text.replace(
            f"- Current report: [report-a]({path})",
            f"- Current report: [report-a]({path}) [contradiction](reports/contradiction.md)",
        ),
    )

    assert result["status"] == "fail"
    assert "current_report_link_not_unique" in error_codes(result)


def test_empty_duplicate_current_report_pointer_fails_closed() -> None:
    result = validate_single_report(
        index_mutator=lambda text, path: text.replace(
            f"- Current report: [report-a]({path})",
            f"- Current report: [report-a]({path})\n- Current report:",
        ),
    )

    assert result["status"] == "fail"
    assert "current_report_pointer_not_unique" in error_codes(result)


def test_registry_report_cell_must_contain_one_markdown_link() -> None:
    result = validate_single_report(
        index_mutator=lambda text, path: text.replace(
            f"| `report-a` | [report-a]({path}) |",
            f"| `report-a` | [report-a]({path}) [contradiction](reports/contradiction.md) |",
        ),
    )

    assert result["status"] == "fail"
    assert "registry_report_link_not_unique" in error_codes(result)


def test_registered_historical_report_is_immutable() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        (root / "evidence.md").write_text("# Evidence\n", encoding="utf-8")
        path, digest = write_report(root, "report-a")
        write_registry(root, "report-a", [("report-a", path, digest, "none", "none")])
        report_path = root / path
        report_path.write_text(report_path.read_text(encoding="utf-8") + "\nChanged.\n", encoding="utf-8")
        result = validate_main_research_report(root)

    assert result["status"] == "fail"
    assert "registered_report_mutated" in error_codes(result)


def _two_reports(root: Path, *, superseding: bool = False) -> Path:
    (root / "evidence.md").write_text("# Evidence\n", encoding="utf-8")
    prior = "old" if superseding else "none"
    successor = "current" if superseding else "none"
    current = write_report(root, "current", supersedes=prior)
    other = write_report(root, "old")
    write_registry(root, "current", [
        ("current", *current, prior, "none"),
        ("old", *other, "none", successor),
    ])
    return root / "project_index.md"


@pytest.mark.parametrize("borders", ["left", "right", "neither", "both"])
def test_second_head_checks_every_visible_row(tmp_path: Path, borders: str) -> None:
    index = _two_reports(tmp_path)
    text = index.read_text(encoding="utf-8")
    line = next(line for line in text.splitlines() if line.startswith("| `old`"))
    changed = line
    if borders in {"right", "neither"}:
        changed = changed.lstrip("| ")
    if borders in {"left", "neither"}:
        changed = changed.rstrip("| ")
    index.write_text(text.replace(line, changed), encoding="utf-8")
    result = validate_main_research_report(tmp_path)
    assert result["registered_report_count"] == 2
    assert error_codes(result) == {"current_report_not_chain_head"}
    other = tmp_path / "reports/old.md"
    other.write_text(other.read_text(encoding="utf-8") + "\nChanged.\n", encoding="utf-8")
    assert "registered_report_mutated" in error_codes(validate_main_research_report(tmp_path))
    other.unlink()
    assert "invalid_report_file" in error_codes(validate_main_research_report(tmp_path))


@pytest.mark.parametrize("edit", ["extra", "empty-extra", "missing", "blank-before", "no-pipes"])
def test_bad_registry_rows_are_reported_at_source_lines(tmp_path: Path, edit: str) -> None:
    index = _two_reports(tmp_path)
    text = index.read_text(encoding="utf-8")
    line = next(line for line in text.splitlines() if line.startswith("| `old`"))
    changed = {
        "extra": line + " extra |",
        "empty-extra": line + "|",
        "missing": line.rsplit("|", 2)[0] + "|",
        "blank-before": "\n" + line,
        "no-pipes": "old",
    }[edit]
    text = text.replace(line, changed)
    index.write_text(text, encoding="utf-8")
    result = validate_main_research_report(tmp_path)
    line_no = text.splitlines().index(changed.strip()) + 1
    assert any(entry["code"] == "invalid_registry_row" and f"line {line_no}:" in entry["message"]
               for entry in result["errors"])
    if edit in {"extra", "empty-extra"}:
        assert "current_report_not_chain_head" in error_codes(result)
    assert index.read_text(encoding="utf-8") == text


def test_table_borders_escaped_pipes_and_link_titles_preserve_history(tmp_path: Path) -> None:
    index = _two_reports(tmp_path, superseding=True)
    text = index.read_text(encoding="utf-8")
    text = "\n".join(line.strip("| ") if line.startswith("|") else line for line in text.splitlines())
    text = text.replace("[old](reports/old.md)", r"[old \| first](reports/old.md 'report (old)')")
    text = text.replace("---|---|---|---|---", ":---|---|---:|:---:|---")
    index.write_text(text, encoding="utf-8")
    result = validate_main_research_report(tmp_path)
    assert result["status"] == "pass"
    assert result["registered_report_count"] == 2


@pytest.mark.parametrize("change", [
    "Report | Report ID | SHA-256 | Supersedes | Superseded by",
    "Report ID | Report | Supersedes | Superseded by",
])
def test_registry_requires_the_declared_columns_in_order(change: str) -> None:
    result = validate_single_report(index_mutator=lambda text, _: text.replace(
        "Report ID | Report | SHA-256 | Supersedes | Superseded by", change))
    assert "invalid_registry_table" in error_codes(result)


def test_report_directory_determines_backlink_for_every_version(tmp_path: Path) -> None:
    (tmp_path / "evidence.md").write_text("Evidence", encoding="utf-8")
    old = write_report(tmp_path, "old")
    text = complete_report("current", "old").replace("../", "../../")
    path, digest = write_report(tmp_path, "current", text=text)
    nested = "reports/updates/current.md"
    (tmp_path / nested).parent.mkdir()
    (tmp_path / path).rename(tmp_path / nested)
    write_registry(tmp_path, "current", [
        ("current", nested, digest, "old", "none"),
        ("old", *old, "none", "current"),
    ])
    assert validate_main_research_report(tmp_path)["status"] == "pass"
    # An otherwise valid historical registration must have its own backlink.
    old = write_report(tmp_path, "old", text=complete_report("old").replace("../project_index.md", "../archive_project_index.md"))
    (tmp_path / "archive_project_index.md").write_text("## Main research report\n", encoding="utf-8")
    write_registry(tmp_path, "current", [
        ("current", nested, digest, "old", "none"),
        ("old", *old, "none", "current"),
    ])
    result = validate_main_research_report(tmp_path)
    assert error_codes(result) == {"missing_relation_registry_link"}
    assert result["errors"][0]["path"] == "reports/old.md"
