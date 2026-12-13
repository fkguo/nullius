"""Offline regression tests for reading packs and repair."""
from pathlib import Path
import subprocess
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "bin"))
import research_writer_learn_discussion_logic as logic


def test_repair_checks_full_sections_without_scoring_by_length(tmp_path):
    path = tmp_path / "model.md"
    report = "## MOVES  ##\nA\n## Diagnostics\nB\n## Reusable general lessons\nC"
    path.write_text("preamble " * 900 + "\n" + report)
    assert logic._model_output_ok(path)
    for malformed in ("~~~\n" + report + "\n~~~", report.replace("\nB", ""), report.replace("## MOVES", "> ## Moves")):
        path.write_text(malformed)
        assert not logic._model_output_ok(path)


def test_diagnostic_candidates_include_short_and_long_passages_at_original_lines():
    raw = "\n".join([
        "%" + "comment" * 100,
        r"\begin{document}", r"\section{ INTRODUCTION }",
        r"\begin{equation}", "x" * 500, r"\end{equation}", "",
        "No shift.", "", "Long paragraph. " * 200, "",
        r"\section{ conclusions }", "Limitations.", r"\end{document}",
    ])
    segments, evidence = logic._extract_segments_text(
        raw, evidence_name="source.tex", mask_math=True, mask_cites=True, semantic_selection_path=None)
    assert any(s.evidence.startswith("source.tex#L3 ") for s in segments)
    assert any(s.evidence.startswith("source.tex#L12 ") for s in segments)
    candidates = evidence["semantic_selection"]["candidates"]
    for preview, line in (("No shift.", 8), ("Long paragraph.", 10)):
        candidate = next(c for c in candidates if c["preview"].startswith(preview))
        assert candidate["source"]["start_line"] == line


@pytest.mark.parametrize("code,complete", [(1, True), (0, False), (0, True)])
def test_failed_model_never_becomes_resume_input(tmp_path, monkeypatch, code, complete):
    corpus = tmp_path / "corpus"
    paper = corpus / "papers" / "example"
    paper.mkdir(parents=True)
    (paper / "main.tex").write_text("\\begin{document}\nExample.\n\\end{document}\n")
    out = tmp_path / "out"
    monkeypatch.setattr(logic, "_find_runner", lambda family: Path(__file__))
    calls = []

    def fake(cmd, **kwargs):
        calls.append(cmd)
        Path(cmd[cmd.index("--out") + 1]).write_text(logic._stub_output_for_family("example") if complete else "")
        return subprocess.CompletedProcess(cmd, code)

    monkeypatch.setattr(logic.subprocess, "run", fake)
    args = ["writer", "--out-dir", str(out), "--corpus-dir", str(corpus), "--models", "claude", "--resume"]
    monkeypatch.setattr(sys, "argv", args)
    success = complete and code == 0
    assert logic.main() == (0 if success else 1)
    assert (out / "packs" / "example" / "claude.md").exists() == success
    assert len(calls) == 1
    if success:
        assert logic.main() == 0
        assert len(calls) == 1
        monkeypatch.setattr(sys, "argv", args + ["--stub-models"])
        assert logic.main() == 2
