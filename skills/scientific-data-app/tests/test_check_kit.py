"""Offline checks for the design kit's structure, without application data."""
import runpy
from pathlib import Path

kit = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/check_kit.py"))


def failures(tmp_path, rel, text):
    path = tmp_path / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    checks = kit["check_file"](tmp_path, rel, kit["FILES"][rel])
    return {check["check"] for check in checks if not check["ok"]}


def test_concise_atlas_and_empty_or_quoted_sections(tmp_path):
    atlas = "## 范围\n全库\n## 表结构\n附表\n## 身份\n唯一键\n## 无法提供\n无时间序列\n## 核验\n按日清点"
    rel = "docs/00-data-atlas.md"
    assert not failures(tmp_path, rel, atlas)
    for body in ("", "<!-- pending -->", "   "):
        assert "section:cannot provide" in failures(tmp_path, rel, atlas.replace("无时间序列", body) + "x" * 500)
    assert "section:cannot provide" in failures(tmp_path, rel, atlas.replace("## 无法提供\n无时间序列", "```md\n## 无法提供\n无时间序列\n```"))
    assert "no_placeholders" in failures(tmp_path, rel, atlas.replace("无时间序列", "TODO."))


def test_counts_and_paths_belong_to_the_sections_they_support(tmp_path):
    rules = "# Frozen rules 2026\nold.json\n## Layers\nraw\n## Rules\nretain\n## Partition\n共3条\n## Fixture\nrows.csv\n## Change control\nreview"
    rel = "docs/03-frozen-rules.md"
    assert not failures(tmp_path, rel, rules)
    assert "signal:partition_count" in failures(tmp_path, rel, rules.replace("共3条", "missing"))
    assert "signal:fixture_path" in failures(tmp_path, rel, rules.replace("rows.csv", "missing"))
    assert "section:rules" in failures(tmp_path, rel, rules.replace("## Rules", "## Notes"))


def test_markdown_table_need_not_have_outer_pipes(tmp_path):
    rel = "docs/04-acceptance-matrix.md"
    matrix = "## Real-data examples\nID | Output\n---|---\n3 | A\n## Failure states\nempty\n## Exhaustive\nall\n## Synthetic\nnone"
    assert not failures(tmp_path, rel, matrix)
    assert "signal:table_rows" in failures(tmp_path, rel, matrix.replace("3 | A", ""))
