"""Offline public-script checks. Every HTTP request must match a local fixture."""
import gzip
import hashlib
import io
import json
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path
from urllib.parse import urlencode

import pytest


SKILLS = Path(__file__).resolve().parents[2]
BIN = SKILLS / "research-team/scripts/bin"
FETCH = BIN / "literature_fetch.py"
PLAN = SKILLS / "paper-reviser/scripts/bin/build_verification_plan.py"
ID = "2401.01234"
TEX = b"\\input paper\n\\bye\n"


def _run(root, *args, script=FETCH):
    return subprocess.run(
        [sys.executable, "-B", str(script), *args], cwd=root, text=True, capture_output=True,
        env={"PATH": "/usr/bin:/bin", "RESEARCH_TEAM_HTTP_FIXTURES": str(root)},
    )


def _http(root, url, body):
    (root / (hashlib.sha256(url.encode()).hexdigest() + ".bin")).write_bytes(body)


def _tar(*files):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        for name, content in files:
            info = tarfile.TarInfo(name)
            info.size = len(content)
            tf.addfile(info, io.BytesIO(content))
    return buf.getvalue()


def _zip(*files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content in files:
            zf.writestr(name, content)
    return buf.getvalue()


def _source(root, aid, body):
    _http(root, "https://arxiv.org/e-print/" + aid, body)
    return _run(root, "arxiv-source", "--arxiv-id", aid, "--out-dir", "refs")


@pytest.mark.parametrize("aid", [ID + "v1", "hep-ph/0109056v12"])
def test_revision_reaches_download_name_and_archive(tmp_path, aid):
    unpinned = aid.split("v")[0]
    _http(tmp_path, "https://arxiv.org/e-print/" + unpinned, gzip.compress(b"\\bye % different"))
    body = gzip.compress(_tar(("text/main.tex", TEX)))
    proc = _source(tmp_path, aid, body)
    assert proc.returncode == 0, proc.stderr
    target = tmp_path / "refs" / aid.replace("/", "_")
    assert (target / "src/text/main.tex").read_bytes() == TEX
    assert (target / f"arXiv-{target.name}.tar.gz").read_bytes() == body
    assert not (tmp_path / "refs" / unpinned.replace("/", "_")).exists()
    record = json.loads((target / "source.json").read_text())
    assert record["requested_url"] == "https://arxiv.org/e-print/" + aid
    assert record["sha256"] == hashlib.sha256(body).hexdigest()
    assert record["requested_revision"] == aid[aid.rindex("v"):]
    assert "--source-root" in proc.stdout


@pytest.mark.parametrize(("body", "name"), [
    (gzip.compress(TEX), "source.tex"),
    (_tar(("article", TEX)), "article"),
    (_zip(("chapter/main.tex", TEX)), "chapter/main.tex"),
], ids=["single-tex-gzip", "extensionless-tar", "zip"])
def test_unversioned_source_does_not_claim_a_revision(tmp_path, body, name):
    proc = _source(tmp_path, ID, body)
    assert proc.returncode == 0, proc.stderr
    target = tmp_path / "refs" / ID
    assert (target / "src" / name).read_bytes() == TEX
    assert json.loads((target / "source.json").read_text())["requested_revision"] is None
    assert "unversioned" in proc.stdout


def test_repeated_fetch_never_rewrites_or_merges_prior_evidence(tmp_path):
    first = gzip.compress(_tar(("old.tex", TEX)))
    assert _source(tmp_path, ID, first).returncode == 0
    target = tmp_path / "refs" / ID
    before = {p: p.read_bytes() for p in target.rglob("*") if p.is_file()}
    proc = _source(tmp_path, ID, gzip.compress(_tar(("new.tex", TEX))))
    assert proc.returncode != 0 and "--out-dir" in proc.stderr
    assert {p: p.read_bytes() for p in target.rglob("*") if p.is_file()} == before
    assert _source(tmp_path, ID + "v2", gzip.compress(TEX)).returncode == 0
    assert not (target.with_name(ID + "v2") / "src/old.tex").exists()


def test_preexisting_target_without_manifest_stays_intact(tmp_path):
    target = tmp_path / "refs" / ID
    (target / "src").mkdir(parents=True)
    archive = target / f"arXiv-{ID}.tar.gz"
    archive.write_bytes(b"historical download")
    proc = _source(tmp_path, ID, gzip.compress(TEX))
    assert proc.returncode != 0
    assert archive.read_bytes() == b"historical download"
    assert not list((target / "src").iterdir())


def test_reject_linked_target(tmp_path):
    (tmp_path / "refs").mkdir()
    original = tmp_path / "old"
    original.mkdir()
    (tmp_path / "refs" / ID).symlink_to(original, target_is_directory=True)
    assert _source(tmp_path, ID, gzip.compress(TEX)).returncode != 0
    assert not list(original.iterdir())


@pytest.mark.parametrize("data", [
    b"", b"Service unavailable", gzip.compress(b""), gzip.compress(b"Service unavailable"),
    gzip.compress(b"<html>\\input bad</html>"), gzip.compress(TEX)[:-2],
    _tar(), _zip(), _tar(("main.tex", b"")), _zip(("file.pdf", b"%PDF-")),
    _tar(("a.tex", TEX), ("./a.tex", b"\\bye")),
    _tar(("a.tex", TEX), ("../other.tex", TEX)),
    _zip(("a.tex", TEX), ("../other.tex", TEX)),
    _tar(("a.tex", TEX))[:1024],
    gzip.compress(_tar(("a.tex", TEX)))[:-1],
    gzip.compress(_tar(("a.tex", TEX), ("b.tex", TEX))[:1536]),
], ids=["empty", "text", "gzip-empty", "gzip-error", "gzip-html", "gzip-truncated",
        "empty-tar", "empty-zip", "empty-tex", "no-tex", "duplicate", "unsafe-tar",
        "unsafe-zip", "missing-tar-end", "gzip-tar-truncated", "tar-body-truncated"])
def test_invalid_source_never_publishes_even_partial_files(tmp_path, data):
    proc = _source(tmp_path, ID, data)
    assert proc.returncode != 0
    assert "[ok]" not in proc.stdout and "latex_source" not in proc.stdout
    assert not (tmp_path / "refs").exists() or not list((tmp_path / "refs").iterdir())


def _atom(root, requested, answered):
    url = "https://export.arxiv.org/api/query?" + urlencode({"id_list": requested})
    entry = f"<entry><id>https://arxiv.org/abs/{answered}</id><title>Title</title></entry>"
    _http(root, url, f'<feed xmlns="http://www.w3.org/2005/Atom">{entry}</feed>'.encode())


@pytest.mark.parametrize("answered", [ID, ID + "v3", "2401.01235v2"])
def test_arxiv_get_rejects_missing_or_different_revision(tmp_path, answered):
    for aid in (ID, ID + "v2"):
        _atom(tmp_path, aid, answered)
    proc = _run(tmp_path, "arxiv-get", "-a", ID + "v2", "--write-note")
    assert proc.returncode != 0
    assert not (tmp_path / "knowledge_base").exists()


@pytest.mark.parametrize("record", [
    {"metadata": {"control_number": 43}},
    {"id": "43", "metadata": {"control_number": 42}},
    {"id": 42, "metadata": {"control_number": "43"}},
    {"metadata": {"titles": [{"title": "Missing identity"}]}},
    {"id": 42, "metadata": {}},
])
def test_wrong_inspire_response_cannot_create_note_or_trace(tmp_path, record):
    _http(tmp_path, "https://inspirehep.net/api/literature/42", json.dumps(record).encode())
    proc = _run(tmp_path, "inspire-get", "-r", "42", "--write-note")
    assert proc.returncode != 0
    assert not (tmp_path / "knowledge_base").exists()


def test_inspire_matching_record(tmp_path):
    record = {"id": "42", "metadata": {"control_number": 42, "titles": [{"title": "Matched"}]}}
    _http(tmp_path, "https://inspirehep.net/api/literature/42", json.dumps(record).encode())
    proc = _run(tmp_path, "inspire-get", "-r", "42", "--write-note")
    assert proc.returncode == 0, proc.stderr
    assert "Matched" in (tmp_path / "knowledge_base/literature/recid-42.md").read_text()


def test_verification_plan_download_note_and_index_preserve_revisions(tmp_path):
    ids = [ID + "v2", ID + "v3", "hep-ph/0109056v12"]
    requests = {"schema_version": 1, "items": [
        {"id": "one", "kind": "literature", "candidate_refs": ids + ids[:1]},
    ]}
    (tmp_path / "requests.json").write_text(json.dumps(requests))
    result = _run(tmp_path, "--in", "requests.json", "--skills-dir", str(SKILLS), script=PLAN)
    assert result.returncode == 0, result.stderr
    tasks = json.loads((tmp_path / "verification_plan.json").read_text())["tasks"]
    assert sorted((t["cmd"], t["meta"]["arxiv_id"]) for t in tasks) == sorted(
        (cmd, aid) for aid in ids for cmd in ("arxiv-get", "arxiv-source")
    )
    for aid in ids:
        _atom(tmp_path, aid, aid)
        _http(tmp_path, "https://arxiv.org/e-print/" + aid, gzip.compress(TEX))
    for task in tasks:
        result = _run(tmp_path, *task["argv_resolved"][2:])
        assert result.returncode == 0, result.stderr
    kb = tmp_path / "knowledge_base"
    (kb / "literature/from-link.md").write_text(f"Links:\n- https://arxiv.org/pdf/{ids[0]}.pdf\n")
    (tmp_path / "references/arxiv_src" / ID).mkdir()
    result = _run(tmp_path, "kb-index", "--project-root", str(tmp_path), script=BIN / "kb_export.py")
    assert result.returncode == 0, result.stderr
    records = json.loads((kb / "kb_index.json").read_text())["entries"]
    notes = [r for r in records if r["layer"] == "Library"]
    assert len(notes) == len(ids) + 1
    for record in notes:
        link = record["links"]["arxiv"][0]
        aid = link.split("/abs/")[-1]
        assert aid in ids
        assert record["evidence_paths"] == [record["path"], "references/arxiv_src/" + aid.replace("/", "_")]


def test_plan_does_not_infer_ids_from_unrelated_url_parts(tmp_path):
    refs = [
        "https://inspirehep.net/literature/1234567 arXiv:2401.01234",
        "INSPIRE recid: 2345678, https://arxiv.org/pdf/math.GT/0109056v2.pdf",
    ]
    payload = {"schema_version": 1, "items": [{"kind": "literature", "candidate_refs": refs}]}
    (tmp_path / "requests.json").write_text(json.dumps(payload))
    result = _run(tmp_path, "--in", "requests.json", "--skills-dir", str(SKILLS), script=PLAN)
    assert result.returncode == 0, result.stderr
    tasks = json.loads((tmp_path / "verification_plan.json").read_text())["tasks"]
    assert sorted(t["meta"]["arxiv_id"] for t in tasks if t["cmd"] == "arxiv-source") == [
        ID, "math.GT/0109056v2",
    ]
    assert sorted(t["meta"]["recid"] for t in tasks if t["cmd"] == "inspire-get") == ["1234567", "2345678"]


def test_unversioned_metadata_cites_returned_revision_without_binding_unpinned_bytes(tmp_path):
    _atom(tmp_path, ID, ID + "v4")
    result = _run(tmp_path, "arxiv-get", "-a", ID, "--write-note")
    assert result.returncode == 0, result.stderr
    kb = tmp_path / "knowledge_base"
    assert f"arXiv: {ID}v4" in (kb / f"literature/arxiv-{ID}.md").read_text()
    (tmp_path / "references/arxiv_src" / ID).mkdir(parents=True)
    result = _run(tmp_path, "kb-index", "--project-root", str(tmp_path), script=BIN / "kb_export.py")
    assert result.returncode == 0, result.stderr
    entries = json.loads((kb / "kb_index.json").read_text())["entries"]
    note = next(r for r in entries if r["layer"] == "Library")
    assert note["evidence_paths"] == [note["path"]]


def test_allow_stub_only_handles_failed_fetch_not_conflicting_record(tmp_path):
    record = {"id": 43, "metadata": {"control_number": 43}}
    _http(tmp_path, "https://inspirehep.net/api/literature/42", json.dumps(record).encode())
    args = ["--write-note", "--allow-stub"]
    result = _run(tmp_path, "inspire-get", "-r", "42", *args)
    assert result.returncode != 0
    assert not (tmp_path / "knowledge_base").exists()
    result = _run(tmp_path, "arxiv-get", "-a", ID + "v2", *args)
    assert result.returncode == 0, result.stderr
    kb = tmp_path / "knowledge_base"
    assert "STUB" in (kb / f"literature/arxiv-{ID}v2.md").read_text()
    trace = (kb / "methodology_traces/literature_queries.md").read_text()
    assert "Fetch failed (stub only)" in trace and "Accepted (KB note written)" not in trace


@pytest.mark.parametrize("destination", [ID, ID + "v1", "2401.01235v2", ID + "v2"])
def test_source_redirect_must_preserve_requested_revision(tmp_path, monkeypatch, destination):
    import runpy

    monkeypatch.setattr(sys, "path", sys.path.copy())
    monkeypatch.delenv("RESEARCH_TEAM_HTTP_FIXTURES", raising=False)
    calls = []

    def fake_curl(argv):
        calls.append(argv[-1])
        if len(calls) == 1:
            headers = Path(argv[argv.index("-D") + 1])
            headers.write_text(f"Location: https://arxiv.org/src/{destination}\n")
            return b"302"
        Path(argv[argv.index("-o") + 1]).write_bytes(gzip.compress(TEX))
        return b"200"

    monkeypatch.setattr(subprocess, "check_output", fake_curl)
    fetch = runpy.run_path(str(FETCH))["arxiv_source"]
    target = tmp_path / "out"
    if destination == ID + "v2":
        assert (fetch(ID + "v2", target) / "source.tex").read_bytes() == TEX
    else:
        with pytest.raises(ValueError, match="redirect"):
            fetch(ID + "v2", target)
        assert len(calls) == 1 and not target.exists()


@pytest.mark.parametrize("aid", [ID, "hep-ph/0109056"])
def test_full_target_with_other_revision_cannot_nest_download(tmp_path, aid):
    pinned = aid + "v2"
    _http(tmp_path, "https://arxiv.org/e-print/" + pinned, gzip.compress(TEX))
    prior = tmp_path / "refs" / aid
    prior.mkdir(parents=True)
    args = ["arxiv-source", "-a", pinned, "--out-dir"]
    refused = _run(tmp_path, *args, str(prior))
    assert refused.returncode != 0 and not list(prior.iterdir())
    target = tmp_path / "refs" / pinned
    target.mkdir()
    result = _run(tmp_path, *args, str(target))
    assert result.returncode == 0, result.stderr
    assert (target / "src/source.tex").read_bytes() == TEX


def test_pinned_link_does_not_bind_unversioned_directory_or_alias(tmp_path):
    kb = tmp_path / "knowledge_base"
    (kb / "literature").mkdir(parents=True)
    note = kb / "literature/example.md"
    note.write_text(f"arXiv: {ID}\nLinks:\n- https://arxiv.org/abs/{ID}v2\n")
    root = tmp_path / "references/arxiv_src"
    (root / ID).mkdir(parents=True)
    (root / (ID + "v2")).symlink_to(root / ID, target_is_directory=True)
    result = _run(tmp_path, "kb-index", "--project-root", str(tmp_path), script=BIN / "kb_export.py")
    assert result.returncode == 0, result.stderr
    record = json.loads((kb / "kb_index.json").read_text())["entries"][0]
    assert record["links"]["arxiv"] == [f"https://arxiv.org/abs/{ID}v2"]
    assert record["evidence_paths"] == [record["path"]]


@pytest.mark.parametrize("queries", [
    ["a:Doe, Jane"],
    ["q1,q2"],
    ["q1", "q2"],
    ['a:"Doe, Jane"', "t:results, methods"],
])
def test_saturation_query_arguments_are_indivisible(tmp_path, queries):
    import runpy

    log = [
        {"query": q, "page_or_cursor": "page:1", "returned_count": 1, "continuation": "exhausted"}
        for q in queries
    ]
    proc = _run(
        tmp_path, "saturation-add-provider", "--provider", "catalog", "--status", "queried",
        *(arg for q in queries for arg in ("--query", q)),
        "--returned-count", str(len(log)), "--total-count-unknown", "--max-requests", "2",
        "--max-records", "2", "--request-log-json", json.dumps(log),
        "--stop-reason", "exhausted", "--path", "coverage.json",
    )
    assert proc.returncode == 0, proc.stderr
    providers = json.loads((tmp_path / "coverage.json").read_text())["providers"]
    assert providers["catalog"]["queries"] == queries
    assert providers["catalog"]["request_log"] == log
    check = runpy.run_path(str(BIN.parent / "lib/literature_coverage.py"))["validate_bounded_provider_accounting"]
    errors = []
    assert check(providers, errors), errors


def test_provider_help_explains_literal_query_boundaries(tmp_path):
    help_text = _run(tmp_path, "saturation-add-provider", "--help")
    assert help_text.returncode == 0
    assert "including any commas. Repeat --query" in " ".join(help_text.stdout.split())
