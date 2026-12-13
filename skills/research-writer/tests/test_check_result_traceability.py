"""Tests for the fail-closed manuscript result-traceability gate."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

_MOD = Path(__file__).resolve().parent.parent / "scripts" / "bin" / "check_result_traceability.py"
_spec = importlib.util.spec_from_file_location("check_result_traceability", _MOD)
cpb = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = cpb  # dataclasses on 3.12 needs the module registered
_spec.loader.exec_module(cpb)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _write_manifest(paper: Path, entries: list[dict], version: int = 1) -> Path:
    p = paper / "traceability_manifest.json"
    p.write_text(json.dumps({"version": version, "entries": entries}, indent=2), encoding="utf-8")
    return p


def _paper(tmp_path: Path, tex: str) -> Path:
    paper = tmp_path / "paper"
    (paper / "figures").mkdir(parents=True)
    (paper / "main.tex").write_text(tex, encoding="utf-8")
    return paper


_GREEN_TEX = r"""
\documentclass{revtex4-2}
\begin{document}
The fitted width is 12.3(4) units. % origin: num:fitted-width
\begin{figure}
  \includegraphics[width=0.8\linewidth]{figures/scan.pdf}
\end{figure}
\end{document}
"""


def _green_paper(tmp_path: Path) -> tuple[Path, Path]:
    paper = _paper(tmp_path, _GREEN_TEX)
    fig = paper / "figures" / "scan.pdf"
    fig.write_bytes(b"%PDF-1.4 fake figure bytes\n")
    manifest = _write_manifest(
        paper,
        [
            {
                "id": "fig:scan",
                "kind": "figure",
                "artifact": "figures/scan.pdf",
                "run_id": "M1-r2",
                "code_rev": "abc123def456",
                "env_fingerprint": "lockfile-sha256:deadbeef",
                "checksum": "sha256:" + _sha256(fig),
            },
            {
                "id": "num:fitted-width",
                "kind": "number",
                "run_id": "M1-r2",
                "code_rev": "abc123def456",
                "env_fingerprint": "lockfile-sha256:deadbeef",
                "notes": "headline width from summary.json",
            },
        ],
    )
    return paper, manifest


def _run_cli(args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(_MOD), *args],
        capture_output=True,
        text=True,
        check=False,
    )


# --- green path ---

def test_green_path_ready(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=manifest,
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert res.ready
    assert res.violations == []
    assert res.n_figure_entries == 1
    assert res.n_number_entries == 1


def test_green_path_cli_exit_zero_and_report(tmp_path):
    paper, _ = _green_paper(tmp_path)
    report = tmp_path / "out" / "traceability_report.md"
    r = _run_cli(["--root", str(paper), "--report", str(report)])
    assert r.returncode == 0, r.stdout + r.stderr
    assert "READY" in r.stdout
    text = report.read_text(encoding="utf-8")
    assert "- status: READY" in text


# --- fail-closed: manifest problems ---

def test_missing_manifest_is_not_ready(tmp_path):
    paper = _paper(tmp_path, _GREEN_TEX)
    r = _run_cli(["--root", str(paper)])
    assert r.returncode == 2
    assert "NOT_READY" in r.stdout
    assert "manifest_missing" in r.stdout


def test_missing_manifest_not_exemptible(tmp_path):
    paper = _paper(tmp_path, _GREEN_TEX)
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids={"num:fitted-width", "figures/scan.pdf", "manifest_missing"},
        strict_unused=True,
    )
    assert not res.ready
    assert any(v.kind == "manifest_missing" for v in res.violations)


def test_invalid_json_manifest(tmp_path):
    paper = _paper(tmp_path, _GREEN_TEX)
    (paper / "traceability_manifest.json").write_text("{not json", encoding="utf-8")
    r = _run_cli(["--root", str(paper)])
    assert r.returncode == 2
    assert "manifest_invalid" in r.stdout


def test_wrong_manifest_version_rejected(tmp_path):
    paper = _paper(tmp_path, _GREEN_TEX)
    _write_manifest(paper, [], version=2)
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert any(v.kind == "manifest_invalid" for v in res.violations)


# --- fail-closed: incomplete / malformed entries ---

def test_missing_required_run_fields(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    data = json.loads(manifest.read_text(encoding="utf-8"))
    for ent in data["entries"]:
        if ent["kind"] == "number":
            del ent["env_fingerprint"]
            ent["code_rev"] = "   "  # whitespace-only must not count
    manifest.write_text(json.dumps(data), encoding="utf-8")
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=manifest,
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    kinds = [v.kind for v in res.violations]
    assert "missing_fields" in kinds
    v = next(v for v in res.violations if v.kind == "missing_fields")
    assert "env_fingerprint" in v.detail and "code_rev" in v.detail


def test_unknown_kind_and_duplicate_id(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["entries"].append(dict(data["entries"][1]))  # duplicate num:fitted-width
    data["entries"].append(
        {"id": "x:weird", "kind": "table", "run_id": "r", "code_rev": "c", "env_fingerprint": "e"}
    )
    manifest.write_text(json.dumps(data), encoding="utf-8")
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=manifest,
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    kinds = {v.kind for v in res.violations}
    assert "duplicate_id" in kinds
    assert "invalid_entry" in kinds


def test_number_entry_rejects_checksum_and_artifact(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    data = json.loads(manifest.read_text(encoding="utf-8"))
    for ent in data["entries"]:
        if ent["kind"] == "number":
            ent["checksum"] = "sha256:" + "0" * 64
            ent["artifact"] = "figures/scan.pdf"
    manifest.write_text(json.dumps(data), encoding="utf-8")
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=manifest,
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    details = "\n".join(v.detail for v in res.violations if v.kind == "invalid_entry")
    assert "checksum" in details
    assert "artifact" in details


# --- checksum verification ---

def test_checksum_mismatch(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    (paper / "figures" / "scan.pdf").write_bytes(b"regenerated with different bytes")
    r = _run_cli(["--root", str(paper)])
    assert r.returncode == 2
    assert "checksum_mismatch" in r.stdout


def test_checksum_artifact_missing_on_disk(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    (paper / "figures" / "scan.pdf").unlink()
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=manifest,
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert any(v.kind == "artifact_missing" for v in res.violations)


def test_bad_checksum_format_is_invalid_entry(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    data = json.loads(manifest.read_text(encoding="utf-8"))
    for ent in data["entries"]:
        if ent["kind"] == "figure":
            ent["checksum"] = "md5:abcd"
    manifest.write_text(json.dumps(data), encoding="utf-8")
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=manifest,
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert any(v.kind == "invalid_entry" and "checksum" in v.detail for v in res.violations)


def test_figure_without_checksum_passes_without_file_hashing(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    data = json.loads(manifest.read_text(encoding="utf-8"))
    for ent in data["entries"]:
        ent.pop("checksum", None)
    manifest.write_text(json.dumps(data), encoding="utf-8")
    (paper / "figures" / "scan.pdf").unlink()  # no checksum => no on-disk verification
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=manifest,
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert res.ready, [v.detail for v in res.violations]


def test_checksum_resolves_against_paper_root_not_manifest_dir(tmp_path):
    # With an out-of-tree --manifest, artifacts must hash the bytes inside the
    # paper root (what LaTeX embeds), not a same-named file next to the manifest.
    paper, _ = _green_paper(tmp_path)
    elsewhere = tmp_path / "elsewhere"
    (elsewhere / "figures").mkdir(parents=True)
    manifest = elsewhere / "traceability_manifest.json"
    manifest.write_text((paper / "traceability_manifest.json").read_text(encoding="utf-8"), encoding="utf-8")
    # Decoy next to the manifest with DIFFERENT bytes: must not be consulted.
    (elsewhere / "figures" / "scan.pdf").write_bytes(b"decoy bytes, not the manuscript figure")
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=manifest,
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert res.ready, [v.detail for v in res.violations]
    # Inverse: corrupt the paper-root bytes; the decoy still matches the
    # manifest checksum, but the gate must report the mismatch.
    (paper / "figures" / "scan.pdf").write_bytes(b"decoy bytes, not the manuscript figure")
    res2 = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=manifest,
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert any(v.kind == "checksum_mismatch" for v in res2.violations), [v.detail for v in res2.violations]


def test_symlink_escaping_paper_root_is_violation(tmp_path):
    # Lexical containment cannot stop a symlink; the resolved artifact must
    # stay inside the paper root even when the outside bytes match the checksum.
    outside = tmp_path / "outside.pdf"
    outside.write_bytes(b"bytes kept outside the paper root")
    paper = _paper(tmp_path, "\\includegraphics{figures/scan.pdf}\n")
    (paper / "figures" / "scan.pdf").symlink_to(outside)
    _write_manifest(
        paper,
        [
            {"id": "fig:scan", "kind": "figure", "artifact": "figures/scan.pdf",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e",
             "checksum": _sha256(outside)},
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    kinds = [v.kind for v in res.violations]
    assert "artifact_outside_root" in kinds
    assert "checksum_mismatch" not in kinds  # no out-of-root hashing happened


def test_symlink_escape_is_violation_even_without_checksum(tmp_path):
    # Resolved containment applies to every bound artifact that exists on
    # disk, checksummed or not: the delivered paper directory must carry the
    # real bytes.
    outside = tmp_path / "outside.pdf"
    outside.write_bytes(b"bytes kept outside the paper root")
    paper = _paper(tmp_path, "\\includegraphics{figures/scan.pdf}\n")
    (paper / "figures" / "scan.pdf").symlink_to(outside)
    _write_manifest(
        paper,
        [
            {"id": "fig:scan", "kind": "figure", "artifact": "figures/scan.pdf",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e"},
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert any(v.kind == "artifact_outside_root" for v in res.violations)


def test_symlink_inside_paper_root_is_allowed(tmp_path):
    paper = _paper(tmp_path, "\\includegraphics{figures/scan.pdf}\n")
    real = paper / "figures" / "real_scan.pdf"
    real.write_bytes(b"real in-root bytes")
    (paper / "figures" / "scan.pdf").symlink_to(real)
    _write_manifest(
        paper,
        [
            {"id": "fig:scan", "kind": "figure", "artifact": "figures/scan.pdf",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e",
             "checksum": _sha256(real)},
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert res.ready, [v.detail for v in res.violations]


# --- unbound references ---

def test_unbound_figure_and_anchor(tmp_path):
    paper = _paper(tmp_path, _GREEN_TEX)
    _write_manifest(paper, [])
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    kinds = {v.kind for v in res.violations}
    assert "unbound_figure" in kinds
    assert "unbound_anchor" in kinds


def test_anchor_kind_mismatch(tmp_path):
    paper = _paper(
        tmp_path,
        "Value 3.14 % origin: fig:scan\n",
    )
    _write_manifest(
        paper,
        [
            {
                "id": "fig:scan",
                "kind": "figure",
                "artifact": "figures/scan.pdf",
                "run_id": "r",
                "code_rev": "c",
                "env_fingerprint": "e",
            }
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    kinds = {v.kind for v in res.violations}
    assert "kind_mismatch" in kinds


# --- anchor / includegraphics parsing edges ---

def test_commented_out_includegraphics_is_ignored(tmp_path):
    paper = _paper(
        tmp_path,
        "% \\includegraphics{figures/old.pdf}\nplain text\n",
    )
    _write_manifest(paper, [])
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert res.ready, [v.detail for v in res.violations]


def test_escaped_percent_is_not_an_anchor_or_comment(tmp_path):
    tex = tmp_path / "t.tex"
    tex.write_text(
        "a 5\\% origin: not-an-anchor\n"
        "b \\includegraphics{figures/real.pdf} % origin: from-trailing-comment\n",
        encoding="utf-8",
    )
    graphics, anchors = cpb.scan_tex_file(tex)
    assert [g.path_as_written for g in graphics] == ["figures/real.pdf"]
    # line 1: the '%' is escaped => literal text, not a comment, no anchor;
    # line 2: the trailing comment is a valid anchor.
    assert [a.anchor_id for a in anchors] == ["from-trailing-comment"]


def test_multiline_includegraphics_with_percent_continuation_is_bound(tmp_path):
    # A trailing '%' line-continuation before the brace group is a common
    # LaTeX idiom; the figure must not silently escape the gate.
    paper = _paper(
        tmp_path,
        "\\includegraphics[width=0.8\\linewidth]%\n{figures/split.pdf}\n",
    )
    _write_manifest(paper, [])
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    unbound = [v for v in res.violations if v.kind == "unbound_figure"]
    assert len(unbound) == 1
    assert "figures/split.pdf" in unbound[0].detail


def test_multiline_includegraphics_binds_to_manifest_entry(tmp_path):
    paper = _paper(
        tmp_path,
        "\\includegraphics%\n[width=\\linewidth]%\n{figures/split.pdf}\n",
    )
    _write_manifest(
        paper,
        [
            {"id": "fig:split", "kind": "figure", "artifact": "figures/split.pdf",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e"},
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert res.ready, [v.detail for v in res.violations]


def test_double_percent_anchor_and_trailing_prose(tmp_path):
    tex = tmp_path / "t.tex"
    tex.write_text(
        "x = 1.0 %% origin: num:x (from the final fit)\n",
        encoding="utf-8",
    )
    _, anchors = cpb.scan_tex_file(tex)
    assert [a.anchor_id for a in anchors] == ["num:x"]


def test_invalid_anchor_charset_flagged_and_not_exemptible(tmp_path):
    # A malformed anchor id can never name a manifest entry: structural parse
    # failure, never exemptible — even by the malformed token itself.
    paper = _paper(tmp_path, "v % origin: bad,id\n")
    _write_manifest(paper, [])
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids={"bad,id"},
        strict_unused=True,
    )
    bad = [v for v in res.violations if v.kind == "invalid_anchor"]
    assert len(bad) == 1
    assert bad[0].exemption_key is None


def test_empty_anchor_id_fails_closed_and_is_not_exemptible(tmp_path):
    paper = _paper(tmp_path, "v = 1.2 % origin:\n")
    _write_manifest(paper, [])
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids={""},  # even a (nonsensical) empty exemption cannot cover it
        strict_unused=True,
    )
    bad = [v for v in res.violations if v.kind == "invalid_anchor"]
    assert len(bad) == 1
    assert bad[0].exemption_key is None


def test_escaping_artifact_paths_rejected_and_never_bind(tmp_path):
    # Absolute and '..'-escaping artifact paths are invalid entries and are
    # excluded from binding, so the checksum can never be computed outside
    # the paper root.
    outside = tmp_path / "outside.pdf"
    outside.write_bytes(b"outside bytes")
    paper = _paper(tmp_path, "\\includegraphics{../outside.pdf}\n")
    _write_manifest(
        paper,
        [
            {"id": "fig:escape", "kind": "figure", "artifact": "../outside.pdf",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e",
             "checksum": _sha256(outside)},
            {"id": "fig:abs", "kind": "figure", "artifact": str(outside),
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e"},
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    kinds = [v.kind for v in res.violations]
    assert kinds.count("invalid_entry") == 2  # both escaping artifacts flagged
    assert "unbound_figure" in kinds  # the \includegraphics never binds
    assert "checksum_mismatch" not in kinds  # and no out-of-root hashing happened


def test_extensionless_includegraphics_matches_manifest_artifact(tmp_path):
    paper = _paper(tmp_path, "\\includegraphics{figures/scan}\n")
    fig = paper / "figures" / "scan.pdf"
    fig.write_bytes(b"bytes")
    _write_manifest(
        paper,
        [
            {
                "id": "fig:scan",
                "kind": "figure",
                "artifact": "figures/scan.pdf",
                "run_id": "r",
                "code_rev": "c",
                "env_fingerprint": "e",
                "checksum": _sha256(fig),  # bare hex accepted too
            }
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert res.ready, [v.detail for v in res.violations]


def test_ambiguous_extensionless_match_is_violation(tmp_path):
    paper = _paper(tmp_path, "\\includegraphics{figures/scan}\n")
    _write_manifest(
        paper,
        [
            {"id": "fig:a", "kind": "figure", "artifact": "figures/scan.pdf",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e"},
            {"id": "fig:b", "kind": "figure", "artifact": "figures/scan.png",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e"},
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    kinds = [v.kind for v in res.violations]
    assert "ambiguous_figure_binding" in kinds
    # the ambiguity is the single actionable violation; candidates are not
    # additionally reported as unused entries
    assert "unused_entry" not in kinds


def test_ambiguous_same_path_match_is_violation(tmp_path):
    paper = _paper(tmp_path, "\\includegraphics{figures/scan.pdf}\n")
    _write_manifest(
        paper,
        [
            {"id": "fig:a", "kind": "figure", "artifact": "figures/scan.pdf",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e"},
            {"id": "fig:b", "kind": "figure", "artifact": "figures/scan.pdf",
             "run_id": "r2", "code_rev": "c2", "env_fingerprint": "e2"},
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert any(v.kind == "ambiguous_figure_binding" for v in res.violations)


# --- unused entries: strict under --root, warning under --tex ---

def test_unused_entries_strict_in_root_mode(tmp_path):
    paper = _paper(tmp_path, "no figures, no anchors\n")
    _write_manifest(
        paper,
        [
            {"id": "num:orphan", "kind": "number",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e"},
            {"id": "fig:orphan", "kind": "figure", "artifact": "figures/x.pdf",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e"},
        ],
    )
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids=set(),
        strict_unused=True,
    )
    assert sum(1 for v in res.violations if v.kind == "unused_entry") == 2


def test_unused_entries_warn_only_in_tex_mode(tmp_path):
    paper = _paper(tmp_path, "no figures, no anchors\n")
    _write_manifest(
        paper,
        [
            {"id": "num:orphan", "kind": "number",
             "run_id": "r", "code_rev": "c", "env_fingerprint": "e"},
        ],
    )
    r = _run_cli(["--tex", str(paper / "main.tex")])
    assert r.returncode == 0, r.stdout + r.stderr
    assert "unused_entry" in r.stdout
    assert "READY" in r.stdout


# --- exemptions ---

def test_exemptions_cover_exactly_listed_ids(tmp_path):
    paper = _paper(tmp_path, _GREEN_TEX)
    _write_manifest(paper, [])
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids={"figures/scan.pdf", "num:fitted-width"},
        strict_unused=True,
    )
    assert res.ready
    assert {v.kind for v in res.exempted} == {"unbound_figure", "unbound_anchor"}


def test_partial_exemption_still_fails(tmp_path):
    paper = _paper(tmp_path, _GREEN_TEX)
    _write_manifest(paper, [])
    res = cpb.evaluate(
        tex_files=[paper / "main.tex"],
        manifest_path=paper / "traceability_manifest.json",
        paper_root=paper,
        exempt_ids={"figures/scan.pdf"},
        strict_unused=True,
    )
    assert not res.ready
    assert any(v.kind == "unbound_anchor" for v in res.violations)


def test_wildcard_exemption_rejected_by_cli(tmp_path):
    paper, _ = _green_paper(tmp_path)
    r = _run_cli(["--root", str(paper), "--exempt-id", "*"])
    assert r.returncode == 2
    assert "no wildcards" in (r.stdout + r.stderr)


def test_exempt_file_parsing_and_unused_exemption_warning(tmp_path):
    paper, _ = _green_paper(tmp_path)
    ex = tmp_path / "exempt.txt"
    ex.write_text("# baseline exemptions\nnum:never-used  # stale token\n", encoding="utf-8")
    r = _run_cli(["--root", str(paper), "--exempt-file", str(ex)])
    assert r.returncode == 0, r.stdout + r.stderr
    assert "unused_exemption" in r.stdout


def test_cli_missing_fields_exit_2_and_exemption_restores_ready(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    data = json.loads(manifest.read_text(encoding="utf-8"))
    for ent in data["entries"]:
        if ent["kind"] == "number":
            del ent["run_id"]
    manifest.write_text(json.dumps(data), encoding="utf-8")
    r = _run_cli(["--root", str(paper)])
    assert r.returncode == 2
    assert "missing_fields" in r.stdout and "NOT_READY" in r.stdout
    # exempting exactly that id restores READY (exit 0) and logs the exemption
    r2 = _run_cli(["--root", str(paper), "--exempt-id", "num:fitted-width"])
    assert r2.returncode == 0, r2.stdout + r2.stderr
    assert "READY" in r2.stdout and "exempted" in r2.stdout


def test_cli_invalid_entry_shape_exit_2(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["entries"].append("not-an-object")
    manifest.write_text(json.dumps(data), encoding="utf-8")
    r = _run_cli(["--root", str(paper)])
    assert r.returncode == 2
    assert "invalid_entry" in r.stdout


# --- report file ---

def test_not_ready_report_written_atomically(tmp_path):
    paper = _paper(tmp_path, _GREEN_TEX)
    report = tmp_path / "report.md"
    r = _run_cli(["--root", str(paper), "--report", str(report)])
    assert r.returncode == 2
    text = report.read_text(encoding="utf-8")
    assert "- status: NOT_READY" in text
    assert "manifest_missing" in text
    leftovers = [p for p in tmp_path.iterdir() if p.name.startswith("report.md.tmp")]
    assert leftovers == []


def _figure_entry(paper: Path, name: str) -> dict:
    return {"id": "fig:plot", "kind": "figure", "artifact": name,
            "run_id": "r", "code_rev": "c", "env_fingerprint": "e", "checksum": _sha256(paper / name)}


def test_literal_spaces_and_ordinary_linebreaks_do_not_join_names(tmp_path):
    paper = _paper(tmp_path, "")
    (paper / "plot.pdf").write_bytes(b"first")
    (paper / "pl ot.pdf").write_bytes(b"second")
    for argument in ("pl ot.pdf", "pl\n  ot.pdf", "pl % text\n ot.pdf"):
        (paper / "main.tex").write_text("% header\n% second\n\\includegraphics{" + argument + "}\n")
        _write_manifest(paper, [_figure_entry(paper, "plot.pdf")])
        wrong = _run_cli(["--root", str(paper)])
        assert wrong.returncode == 2
        assert "unbound_figure" in wrong.stdout and "main.tex:3" in wrong.stdout
        _write_manifest(paper, [_figure_entry(paper, "pl ot.pdf")])
        right = _run_cli(["--root", str(paper)])
        assert right.returncode == 0 and "compiled figures: pending" in right.stdout


def test_comment_joins_only_the_filename_and_preserves_physical_lines(tmp_path):
    tex = tmp_path / "article.tex"
    tex.write_text("A 5\\% change.\n\\includegraphics{pl% text\n % skip\n ot.pdf}\n"
                   "% ignored\n\\includegraphics{unbound.pdf} % origin: sum\n")
    refs, anchors = cpb.scan_tex_file(tex)
    assert [(ref.path_as_written, ref.line) for ref in refs] == [("plot.pdf", 2), ("unbound.pdf", 6)]
    assert [(ref.anchor_id, ref.line) for ref in anchors] == [("sum", 6)]


def test_macro_name_does_not_become_a_literal_path(tmp_path):
    paper = _paper(tmp_path, r"\includegraphics{figures\name.pdf}")
    (paper / "figures/name.pdf").write_bytes(b"a")
    _write_manifest(paper, [_figure_entry(paper, "figures/name.pdf")])
    result = _run_cli(["--root", str(paper)])
    assert result.returncode == 2 and "unresolved_figure" in result.stdout
    assert "compiled figures: pending" in result.stdout


def test_extensionless_lookup_checks_disk_and_literal_search_directories(tmp_path):
    paper = _paper(tmp_path, "")
    (paper / "figures/plot.pdf").write_bytes(b"pdf")
    (paper / "figures/plot.png").write_bytes(b"png")
    (paper / "figures/plot.csv").write_bytes(b"data")
    for order in (".png,.pdf", ".pdf,.png"):
        (paper / "main.tex").write_text(
            r"\graphicspath{{figures/}}\DeclareGraphicsExtensions{" + order + r"}\includegraphics{plot}")
        for ext in (".pdf", ".png"):
            _write_manifest(paper, [_figure_entry(paper, "figures/plot" + ext)])
            result = _run_cli(["--root", str(paper)])
            assert result.returncode == 2 and "ambiguous_figure_binding" in result.stdout
    (paper / "figures/plot.pdf").unlink()
    assert _run_cli(["--root", str(paper)]).returncode == 0
    (paper / "plot.png").write_bytes(b"another png")
    assert _run_cli(["--root", str(paper)]).returncode == 2
    (paper / "main.tex").write_text(r"\includegraphics{figures/plot.png}")
    assert _run_cli(["--root", str(paper)]).returncode == 0


def test_static_scan_needs_no_build_and_distinguishes_missing_checksums(tmp_path):
    paper = _paper(tmp_path, r"\includegraphics{figure.pdf}")
    (paper / "figure.pdf").write_bytes(b"figure")
    entry = _figure_entry(paper, "figure.pdf")
    del entry["checksum"]
    _write_manifest(paper, [entry])
    result = _run_cli(["--root", str(paper)])
    assert result.returncode == 0 and "compiled figures: pending" in result.stdout
    checked = _run_cli(["--root", str(paper), "--compile", "main.tex"])
    assert checked.returncode == 2 and "require checksums" in checked.stdout
    (paper / "main.tex").write_text("A prediction.\n")
    _write_manifest(paper, [])
    draft = _run_cli(["--root", str(paper)])
    assert draft.returncode == 0 and "compiled figures: not_applicable" in draft.stdout
    assert not (paper / "main.pdf").exists()


def test_ordinary_paper_build_checks_actual_recorded_bytes(tmp_path):
    import shutil
    import pytest

    if not all(shutil.which(cmd) for cmd in ("latexmk", "pdflatex", "pdftotext")):
        pytest.skip("requires latexmk, pdfLaTeX and pdftotext")
    for name, label in (("a b", "SELECTED"), ("ab", "DECOY")):
        (tmp_path / f"{name}.tex").write_text(
            r"\documentclass{article}\pagestyle{empty}\begin{document}" + label + r"\end{document}")
        subprocess.run(["pdflatex", "-no-shell-escape", "-halt-on-error", "-interaction=batchmode",
                        f"{name}.tex"], cwd=tmp_path, check=True)
    paper = _paper(tmp_path, "\\documentclass{article}\\usepackage{graphicx}\\begin{document}\n"
                             "\\includegraphics[width=200pt]{figures/a\n b.pdf}\\end{document}\n")
    for name in ("a b.pdf", "ab.pdf"):
        (tmp_path / name).rename(paper / "figures" / name)
    _write_manifest(paper, [_figure_entry(paper, "figures/a b.pdf")])
    result = _run_cli(["--root", str(paper), "--compile", "main.tex"])
    assert result.returncode == 0 and "compiled figures: verified" in result.stdout, result.stdout + result.stderr
    text = subprocess.check_output(["pdftotext", paper / "main.pdf", "-"], text=True)
    assert "SELECTED" in text and "DECOY" not in text
    assert "figures/a b.pdf" in (paper / "main.fls").read_text()
    assert not (paper / "paper_manifest.json").exists()
    assert not (paper / "export_manifest.json").exists()


def test_report_may_refresh_its_own_output_but_never_overwrite_evidence(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    report = paper / "check.md"
    args = ["--root", str(paper), "--report"]
    assert _run_cli([*args, str(report)]).returncode == 0
    original = report.read_bytes()
    manifest.write_text("{invalid")
    unrelated = paper / "notes.md"
    unrelated.write_bytes(b"earlier observation")
    symlink = paper / "linked.md"
    symlink.symlink_to(unrelated)
    for target in (unrelated, symlink, paper / "main.pdf", paper / "artifacts/runs/old/check.md"):
        r = _run_cli([*args, str(target)])
        assert r.returncode == 2
    assert unrelated.read_bytes() == b"earlier observation" and symlink.is_symlink()
    assert not (paper / "main.pdf").exists() and not (paper / "artifacts").exists()
    assert report.read_bytes() == original
    # A previous report can itself be the input of a (now stale) build.
    receipt = paper / "export_manifest.json"
    receipt.write_text(json.dumps({"input_hashes": {report.name: _sha256(report)}}))
    assert _run_cli([*args, str(report)]).returncode == 2
    assert report.read_bytes() == original
    receipt.unlink()
    assert _run_cli([*args, str(report)]).returncode == 2
    assert "NOT_READY" in report.read_text() and "manifest_invalid" in report.read_text()


def test_origin_marker_spacing_cannot_hide_a_number(tmp_path):
    paper = _paper(tmp_path, "Result 3 % origin : num:k\n")
    _write_manifest(paper, [])
    assert _run_cli(["--root", str(paper)]).returncode != 0
    _, anchors = cpb.scan_tex_file(paper / "main.tex")
    assert [a.anchor_id for a in anchors] == ["num:k"]


def test_conflicting_run_ids_are_not_last_one_wins(tmp_path):
    paper, manifest = _green_paper(tmp_path)
    assert _run_cli(["--root", str(paper)]).returncode == 0
    raw = manifest.read_text()
    manifest.write_text(raw.replace('"run_id":', '"run_id":"other","run_id":', 1))
    assert _run_cli(["--root", str(paper)]).returncode == 2
