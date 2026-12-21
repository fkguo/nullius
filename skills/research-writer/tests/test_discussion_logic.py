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
    args = ["writer", "--out-dir", str(out), "--corpus-dir", str(corpus), "--models", "claude", "--claude-model", "fixture", "--resume"]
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


@pytest.mark.parametrize("options", [[], ["--stub-models", "--models", "codex,gemini", "--gemini-model", "custom model"]])
def test_progress_preserves_execution_choice(tmp_path, monkeypatch, options):
    import shlex
    corpus = tmp_path / "user's corpus"
    (corpus / "papers").mkdir(parents=True)
    out = tmp_path / "out"
    monkeypatch.setattr(sys, "argv", ["writer", "--out-dir", str(out), "--corpus-dir", str(corpus), *options])
    assert logic.main() == 0
    commands = [shlex.split(line) for line in (out / "PROGRESS.md").read_text().splitlines() if line.startswith("python3 ")]
    assert len(commands) == 2
    for cmd in commands:
        assert "--run-models" not in cmd
        assert ("--stub-models" in cmd) == bool(options)
        assert cmd[cmd.index("--corpus-dir") + 1] == str(corpus.resolve())
        assert all(x in cmd for x in options)


@pytest.mark.parametrize("family", logic._RUNNER_FAMILIES)
def test_explicit_model_matches_dispatch(tmp_path, monkeypatch, family):
    import json
    corpus = tmp_path / "corpus"
    out = tmp_path / "out"
    paper = corpus / "papers" / "example"
    paper.mkdir(parents=True)
    (paper / "main.tex").write_text(r"\begin{document}Example.\end{document}")
    args = ["writer", "--out-dir", str(out), "--corpus-dir", str(corpus), "--models", family]
    monkeypatch.setattr(sys, "argv", args)
    monkeypatch.setattr(logic, "_find_runner", lambda family: Path(__file__))
    calls = []

    def fake(cmd, **kwargs):
        calls.append(cmd)
        Path(cmd[cmd.index("--out") + 1]).write_text(logic._stub_output_for_family("example"))
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(logic.subprocess, "run", fake)
    assert logic.main() == 2
    assert not calls
    model = "provider/fixture" if family == "opencode" else "fixture"
    args.extend([f"--{family}-model", model])
    assert logic.main() == 0
    assert len(calls) == 1
    assert calls[0][calls[0].index("--model") + 1] == model
    assert json.loads((out / "meta.json").read_text())["resolved_models"] == {family: model}
    args[-1] += "-different"
    assert logic.main() == 2
    assert len(calls) == 1


def test_corpus_policy_and_missing_dependency(tmp_path, monkeypatch, capsys):
    import json
    corpus = tmp_path / "corpus"
    (corpus / "papers").mkdir(parents=True)
    (corpus / ".nullius").mkdir()
    (corpus / ".nullius/agents.json").write_text(json.dumps({"version": 1, "families": {
        "restricted": {"runner": "codex", "available": False, "models": {"default": "fixture"}}
    }}))
    monkeypatch.setattr(sys, "argv", ["writer", "--out-dir", str(tmp_path / "out"), "--corpus-dir",
                                     str(corpus), "--models", "codex", "--codex-model", "fixture"])
    assert logic.main() == 2
    assert "ERROR:" in capsys.readouterr().err
    real = logic._skill_root()
    monkeypatch.setattr(logic, "_skill_root", lambda: tmp_path / "writer")
    (tmp_path / "writer").mkdir()
    (tmp_path / "writer/assets").symlink_to(real / "assets", target_is_directory=True)
    assert logic.main() == 2
    assert "install review-swarm" in capsys.readouterr().err


@pytest.mark.parametrize("revoke", [False, True])
def test_writer_rechecks_pinned_model_at_dispatch(tmp_path, monkeypatch, revoke):
    import json
    # Exercise real family discovery without requiring a host installation.
    executable = tmp_path / "codex"
    executable.write_text("#!/bin/sh\nexit 1\n")
    executable.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    corpus = tmp_path / "corpus"
    paper = corpus / "papers" / "example"
    paper.mkdir(parents=True)
    (paper / "main.tex").write_text(r"\begin{document}Example.\end{document}")
    policy = corpus / ".nullius/agents.json"
    policy.parent.mkdir()
    out = tmp_path / "out"

    def configure(model, available):
        policy.write_text(json.dumps({"version": 1, "families": {
            "selection": {"runner": "codex", "available": available, "models": {"default": model}}
        }}))

    configure("first", True)
    monkeypatch.setattr(sys, "argv", ["writer", "--out-dir", str(out), "--corpus-dir", str(corpus),
                                     "--models", "codex", "--codex-model", "family:selection"])
    calls = []
    changes = []

    def locate(family):
        if family == "codex":
            changes.append(family)
            configure("first" if revoke else "second", not revoke)
        return Path(__file__)

    def fake(cmd, **kwargs):
        calls.append(cmd[cmd.index("--model") + 1])
        Path(cmd[cmd.index("--out") + 1]).write_text(logic._stub_output_for_family("example"))
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(logic, "_find_runner", locate)
    monkeypatch.setattr(logic.subprocess, "run", fake)
    assert logic.main() == (1 if revoke else 0)
    assert changes == ["codex"]
    assert calls == ([] if revoke else ["first"])
    errors = [e["error"] for e in map(json.loads, (out / "trace.jsonl").read_text().splitlines())
              if e["event"] == "paper_error"]
    if revoke:
        assert len(errors) == 1 and "unavailable family" in errors[0] and "selection" in errors[0]
    else:
        assert not errors
    assert json.loads((out / "meta.json").read_text())["resolved_models"] == {"codex": "first"}
    assert (out / "packs/example/codex.md").exists() == (not revoke)
