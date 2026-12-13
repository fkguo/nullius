# CONTRACT-EXEMPT: CODE-01.1 sunset:2026-10-31 Pre-existing writeback suite; this change adds exact ledger-binding coverage.
"""Tests for posterior_writeback.py against the stand-in RPC caller."""

from __future__ import annotations

import hashlib
import json
import re
import sys

import pytest

import posterior_writeback as writeback
from run_infer_and_extract import extract_posterior
from test_close_prior_gate import _write_bound_ledger

GAIA_IR_HASH = "sha256:e314d88c63c80b8845d2c1347e0f20b77db5825076d847ecd1c143a925afc676"


def package_ir(ir_hash=GAIA_IR_HASH, *, exported=True):
    return {
        "ir_hash": ir_hash,
        "knowledges": [
            {
                "id": "github:example_idea::worth",
                "label": "worth",
                "type": "claim",
                "content": "The example comparison merits verification because it can distinguish two recorded explanations.",
                "exported": exported,
            },
            {
                "id": "github:example_idea::tension_resolution",
                "label": "tension_resolution",
                "type": "claim",
                "content": "The comparison resolves one stated part of the disagreement between the two explanations.",
                "exported": False,
            },
            {
                "id": "github:example_idea::generality",
                "label": "generality",
                "type": "claim",
                "content": "The distinction survives substitution of the alternative response model.",
                "exported": False,
            },
            {
                "id": "github:example_idea::mechanism_insight",
                "label": "mechanism_insight",
                "type": "claim",
                "content": "The compared mechanisms predict distinct responses under the recorded condition.",
                "exported": False,
            },
            {
                "id": "github:example_idea::testability",
                "label": "testability",
                "type": "claim",
                "content": "The explanations predict opposite signs for the recorded response.",
                "exported": False,
            },
            {
                "id": "github:example_idea::new_applications",
                "label": "new_applications",
                "type": "claim",
                "content": "The response sign would distinguish two interpretations of a second measurement.",
                "exported": False,
            },
            {
                "id": "github:example_idea::novelty",
                "label": "novelty",
                "type": "claim",
                "content": "The retrieved comparison leaves the response sign undetermined.",
                "exported": False,
            },
        ],
        "strategies": [],
    }


def package_ir_with_tension_grade(p_nh=0.09, p_h=0.9):
    ir = package_ir()
    tension_id = "github:example_idea::tension_resolution"
    evidence_id = "github:example_idea::resolution_evidence"
    next(
        item for item in ir["knowledges"] if item.get("id") == tension_id
    )["content"] = (
        "The executed comparison resolves one stated part of the disagreement "
        "between the two explanations."
    )
    ir["knowledges"].append(
            {
                "id": evidence_id,
                "label": "resolution_evidence",
                "type": "claim",
                "content": "An executed discriminating test resolves a stated part of the tension.",
                "exported": False,
            }
    )
    ir["strategies"].append(
        {
            "type": "infer",
            "premises": [tension_id],
            "conclusion": evidence_id,
            "conditional_probabilities": [p_nh, p_h],
            "steps": [
                {
                    "reasoning": "reader_reasoning: The executed test bears directly on resolution. "
                    "resolution_evidence: discriminating_test. anchor: fixture"
                }
            ],
        }
    )
    return ir


PACKAGE_IR_BYTES = json.dumps(package_ir(), sort_keys=True).encode("utf-8")
PIN = "sha256:" + hashlib.sha256(PACKAGE_IR_BYTES).hexdigest()

POSTERIOR = {
    "value": 0.8499370175790979,
    "evidence_count": 0,
    # Machine-portable: relative to the project root, pinned by content.
    "gaia_package_ref": f"project://example-idea-gaia#{PIN}",
}


def identity_triangulation():
    return {
        "verdict": "consistent",
        "providers": [
            {
                "provider": "arxiv",
                "title": "Source-grounded example paper",
                "year": 2026,
                "identifier": "2601.00001",
            },
            {
                "provider": "inspire",
                "title": "Source-grounded example paper",
                "year": 2026,
                "identifier": "recid:2601001",
            },
        ],
    }


def write_close_prior_bundle(tmp_path):
    survey = {
        "version": 1,
        "generated_at": "2026-07-05T00:00:00Z",
        "topic": "writeback close-prior fixture",
        "papers": [
            {
                "ref_key": "Example2026",
                "domain": "hep",
                "read_status": "full_text_read",
                "source_links": ["https://arxiv.org/abs/2601.00001"],
                "read_locators": ["source.tex lines 10-70"],
                "read_sections": [
                    "introduction",
                    "formalism_method",
                    "results_discussion",
                    "conclusion_outlook",
                ],
                "role": "core",
                "one_line": "Anchors the close-prior test fixture.",
                "identity_triangulation": identity_triangulation(),
                "source_fidelity_audit": {
                    "status": "pass",
                    "auditor": "fixture-reviewer",
                    "checked_locators": ["source.tex lines 10-70"],
                },
            }
        ],
        "synthesis": {"consensus": [], "tensions": [], "gaps": []},
        "coverage": {
            "total_papers": 1,
            "deep_read": 1,
            "core_total": 1,
            "core_deep_read": 1,
            "saturation": "saturated",
            "bibliography_reconciliation": {
                "status": "reconciled",
                "artifact_ref": "project://artifacts/literature/literature-ledger.json#sha256:" + "0" * 64,
                "core_sources_total": 1,
                "core_sources_reconciled": 1,
                "candidates_total": 1,
                "candidates_dispositioned": 1,
                "unresolved_candidates": 0,
                "coverage_debt_candidates": 0,
            },
            "method_family_audit": {
                "status": "audited",
                "artifact_ref": "project://artifacts/literature/literature-ledger.json#sha256:" + "0" * 64,
                "core_sources_total": 1,
                "core_sources_audited": 1,
                "taxonomy_families": 1,
                "source_method_descriptions_audited": 1,
                "cited_method_descriptions_audited": 1,
                "unresolved_method_family_gaps": 0,
            },
            "saturation_evidence": [
                {
                    "round": 1,
                    "expansion_candidates_screened": 8,
                    "new_core_papers": 1,
                    "discovery_methods": [
                        "seed_search",
                        "backward_references",
                    ],
                },
                {
                    "round": 2,
                    "expansion_candidates_screened": 6,
                    "new_core_papers": 0,
                    "discovery_methods": [
                        "forward_citations",
                        "critique_specific_search",
                    ],
                },
            ],
        },
    }
    # The production writeback must dereference this exact-byte-pinned detailed
    # ledger and recompute the compact survey receipts before it may call RPC.
    survey, _ = _write_bound_ledger(tmp_path)
    matrix = {
        "coverage_status": "saturated",
        "critique_search": {
            "queries": ["example competing resolution"],
            "top_hits_reviewed": ["Example2026"],
        },
        "entries": [
            {
                "reference": "Example2026",
                "source_link": "https://arxiv.org/abs/2601.00001",
                "read_status": "full_text_read",
                "locator": "source.tex lines 10-70",
                "sections_read": [
                    "introduction",
                    "formalism_method",
                    "results_discussion",
                    "conclusion_outlook",
                ],
                "same_scope": "not_same_scope",
                "supports_subclaims": ["testability"],
                "weakens_novelty_claims": [],
                "stale_or_provisional": False,
                "identity_triangulation": identity_triangulation(),
                "source_fidelity_audit": {
                    "status": "pass",
                    "auditor": "fixture-reviewer",
                    "checked_locators": ["source.tex lines 10-70"],
                },
            }
        ],
        "gaia_anchors": [
            {
                "anchor_source": "claim_grounding",
                "proposition": "The close-prior fixture supports the proposed discriminating test.",
                "quote": "short checked source span",
                "locator": "source.tex lines 42-45",
                "source_link": "https://arxiv.org/abs/2601.00001",
            }
        ],
    }
    report = "\n".join(
        [
            "# posterior_report_v1",
            "",
            "## Close-Prior Matrix",
            "",
            "| reference | read status | same-scope | supports | weakens | stale |",
            "|---|---|---|---|---|---|",
            "| [Example2026](https://arxiv.org/abs/2601.00001) | full_text_read | not_same_scope | testability | none | no |",
            "",
        ]
    )
    survey_path = tmp_path / "literature_survey_v1.json"
    matrix_path = tmp_path / "close_prior_matrix.json"
    report_path = tmp_path / "posterior_report.md"
    survey_path.write_text(json.dumps(survey), encoding="utf-8")
    matrix_path.write_text(json.dumps(matrix), encoding="utf-8")
    report_path.write_text(report, encoding="utf-8")
    return survey_path, matrix_path, report_path


def write_posterior_file(tmp_path):
    path = tmp_path / "posterior.json"
    package = tmp_path / "example-idea-gaia"
    ir = package / ".gaia" / "ir.json"
    # Broken-graph tests intentionally keep a stale package reference.
    data = POSTERIOR
    if ir.is_file() and ir.read_bytes() == PACKAGE_IR_BYTES:
        data = extract_posterior(
            package, "worth", tmp_path,
            campaign_id="campaign-1", node_id="node-7", revision=2,
        )
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


def make_package(tmp_path, rel="example-idea-gaia", ir_hash=GAIA_IR_HASH, *, exported=True):
    """A package on disk that the reference under test resolves to."""
    gaia_dir = tmp_path / rel / ".gaia"
    gaia_dir.mkdir(parents=True, exist_ok=True)
    (gaia_dir / "beliefs.json").write_text(json.dumps({"beliefs": [{
        "knowledge_id": "github:example_idea::worth",
        "label": "worth", "belief": POSTERIOR["value"],
    }]}))
    (gaia_dir / "ir.json").write_text(
        json.dumps(package_ir(ir_hash, exported=exported), sort_keys=True),
        encoding="utf-8",
    )


def run_main(tmp_path, fixtures_dir, extra_args=(), *, package=True,
             project_root=True, close_prior_mutator=None):
    if package:
        make_package(tmp_path)
    posterior_file = write_posterior_file(tmp_path)
    survey_path, matrix_path, report_path = write_close_prior_bundle(tmp_path)
    if close_prior_mutator is not None:
        close_prior_mutator(tmp_path, survey_path, matrix_path, report_path)
    root_args = ("--project-root", str(tmp_path)) if project_root else ()
    return writeback.main(
        [
            "--posterior-json", str(posterior_file),
            "--campaign-id", "campaign-1",
            "--node-id", "node-7",
            "--store-root", str(tmp_path / "store"),
            "--literature-survey-json", str(survey_path),
            "--close-prior-matrix-json", str(matrix_path),
            "--posterior-report-md", str(report_path),
            *root_args,
            "--idea-rpc", str(fixtures_dir / "fake_rpc.py"),
            "--runner", sys.executable,
            *extra_args,
        ]
    )


def test_successful_writeback_request_shape(tmp_path, fixtures_dir, capsys) -> None:
    assert run_main(tmp_path, fixtures_dir) == 0
    out = capsys.readouterr()
    response = json.loads(out.out)
    echo = response["result"]["echo"]
    assert echo["method"] == "node.set_posterior"
    assert echo["store_root"] == str(tmp_path / "store")
    params = echo["params"]
    assert params["campaign_id"] == "campaign-1"
    assert params["node_id"] == "node-7"
    assert params["idempotency_key"].startswith("idea-posterior-")
    extraction = json.loads((tmp_path / "posterior.json").read_text())
    assert extraction["assessment_scope"] == "scientific_merit"
    assert "assessment_scope" not in extraction["extraction"]
    assert params["posterior"] == {
        **extraction, "status": "current", "assessment_scope": "scientific_merit",
    }
    assert params["literature_coverage"]["status"] == "saturated"
    assert params["literature_coverage"]["survey_ref"].startswith("project://artifacts/idea-posterior/")
    assert "posterior written" in out.err


def test_writeback_refuses_missing_detailed_literature_ledger(
    tmp_path, fixtures_dir, capsys
) -> None:
    def remove_ledger(root, *_paths):
        (root / "artifacts" / "literature" / "literature-ledger.json").unlink()

    assert run_main(
        tmp_path,
        fixtures_dir,
        close_prior_mutator=remove_ledger,
    ) == 2
    assert "does not resolve" in capsys.readouterr().err


def test_writeback_refuses_stale_detailed_literature_ledger_pin(
    tmp_path, fixtures_dir, capsys
) -> None:
    def mutate_ledger(root, *_paths):
        path = root / "artifacts" / "literature" / "literature-ledger.json"
        path.write_bytes(path.read_bytes() + b"\n")

    assert run_main(
        tmp_path,
        fixtures_dir,
        close_prior_mutator=mutate_ledger,
    ) == 2
    assert "pin" in capsys.readouterr().err


def test_writeback_recomputes_literature_receipts_before_rpc(
    tmp_path, fixtures_dir, capsys
) -> None:
    def inflate_summary(_root, survey_path, *_paths):
        survey = json.loads(survey_path.read_text(encoding="utf-8"))
        survey["coverage"]["bibliography_reconciliation"]["candidates_total"] = 99
        survey_path.write_text(json.dumps(survey), encoding="utf-8")

    assert run_main(
        tmp_path,
        fixtures_dir,
        close_prior_mutator=inflate_summary,
    ) == 2
    assert "does not match detailed ledger" in capsys.readouterr().err


def test_error_response_fails_loudly(tmp_path, fixtures_dir, capsys, monkeypatch) -> None:
    # The fake mirrors the real caller: error envelope on stdout AND exit 1.
    # A store rejection must be reported as such (exit 1), not as an
    # infrastructure failure of the caller (exit 2).
    monkeypatch.setenv("FAKE_RPC_FAIL", "1")
    assert run_main(tmp_path, fixtures_dir) == 1
    err = capsys.readouterr().err
    assert "store rejected" in err


def test_caller_crash_is_infrastructure_failure(
    tmp_path, fixtures_dir, capsys, monkeypatch
) -> None:
    monkeypatch.setenv("FAKE_RPC_CRASH", "1")
    assert run_main(tmp_path, fixtures_dir) == 2
    err = capsys.readouterr().err
    assert "RPC caller exited 3" in err


def test_key_is_printed_before_the_write_attempt(
    tmp_path, fixtures_dir, capsys, monkeypatch
) -> None:
    # If the caller dies after the store committed but before the response
    # was read, the pre-write key line is the only way to retry THAT write
    # via --idempotency-key — a --new-write salt cannot be re-derived.
    monkeypatch.setenv("FAKE_RPC_FAIL", "1")
    assert run_main(tmp_path, fixtures_dir, ("--new-write",)) == 1
    err = capsys.readouterr().err
    match = re.search(r"using idempotency key (\S+)", err)
    assert match is not None
    assert "-fresh-" in match.group(1)


def test_explicit_idempotency_key_wins(tmp_path, fixtures_dir, capsys) -> None:
    assert run_main(
        tmp_path, fixtures_dir, ("--idempotency-key", "explicit-key-1")
    ) == 0
    response = json.loads(capsys.readouterr().out)
    assert response["result"]["echo"]["params"]["idempotency_key"] == "explicit-key-1"


def test_new_write_mints_unique_keys(tmp_path, fixtures_dir, capsys) -> None:
    assert run_main(tmp_path, fixtures_dir) == 0
    deterministic = json.loads(capsys.readouterr().out)["result"]["echo"]["params"]["idempotency_key"]
    keys = []
    for _ in range(2):
        assert run_main(tmp_path, fixtures_dir, ("--new-write",)) == 0
        response = json.loads(capsys.readouterr().out)
        keys.append(response["result"]["echo"]["params"]["idempotency_key"])
    # Distinct per invocation (a fresh write each time), but still carrying
    # the deterministic digest as an auditable prefix.
    assert keys[0] != keys[1]
    for key in keys:
        assert key.startswith(deterministic + "-fresh-")


def test_new_write_conflicts_with_explicit_key(tmp_path, fixtures_dir) -> None:
    with pytest.raises(SystemExit) as excinfo:
        run_main(
            tmp_path,
            fixtures_dir,
            ("--new-write", "--idempotency-key", "explicit-key-1"),
        )
    assert excinfo.value.code == 2


def test_replayed_write_is_surfaced(
    tmp_path, fixtures_dir, capsys, monkeypatch
) -> None:
    # A duplicate-key hit is NOT silent: the store replays the archived
    # response (no new revision), and the script must say so and point at
    # --new-write instead of reporting a fresh write.
    monkeypatch.setenv("FAKE_RPC_REPLAY", "1")
    assert run_main(tmp_path, fixtures_dir) == 0
    out = capsys.readouterr()
    assert "REPLAYED" in out.err
    assert "--new-write" in out.err
    assert "posterior written" not in out.err


def test_idempotency_key_is_deterministic_and_sensitive() -> None:
    key_a = writeback.derive_idempotency_key("c", "n", POSTERIOR, {})
    key_b = writeback.derive_idempotency_key("c", "n", POSTERIOR, {})
    assert key_a == key_b
    changed = dict(POSTERIOR, value=0.5)
    assert writeback.derive_idempotency_key("c", "n", changed, {}) != key_a
    assert writeback.derive_idempotency_key("c2", "n", POSTERIOR, {}) != key_a


def test_idempotency_key_distinguishes_any_two_float_values() -> None:
    # repr() is the shortest round-trip float representation: even values
    # differing in the last bit must yield different keys.
    close_a = dict(POSTERIOR, value=0.5)
    close_b = dict(POSTERIOR, value=0.5000000000000001)
    assert close_a["value"] != close_b["value"]
    assert writeback.derive_idempotency_key(
        "c", "n", close_a, {}
    ) != writeback.derive_idempotency_key("c", "n", close_b, {})


def test_validate_posterior_requires_pinned_ref() -> None:
    for bad_ref in (
        "project://example-idea-gaia",  # no hash at all
        "project://example-idea-gaia#sha256:abc123",  # hash too short
        "project://example-idea-gaia#sha256:" + "A" * 64,  # uppercase not canonical
        "project://example-idea-gaia#md5:" + "a" * 32,  # wrong algorithm tag
        "project:///#sha256:" + "a" * 64,  # absolute path smuggled in
        # Machine-absolute forms are refused outright: synced projects land
        # at different absolute paths, so a file:// URI or a bare path goes
        # stale on every machine but this one (live-project feedback,
        # 2026-07). The relative form plus the content pin stays valid.
        "file:///tmp/example-idea-gaia#sha256:" + "a" * 64,
        "/tmp/example-idea-gaia#sha256:" + "a" * 64,
    ):
        with pytest.raises(ValueError, match="pin the compiled graph"):
            writeback.validate_posterior(
                dict(POSTERIOR, gaia_package_ref=bad_ref)
            )


def test_validate_posterior_rejects_path_escapes() -> None:
    for bad_ref in (
        f"project://../outside-gaia#{PIN}",
        f"project://a/../../outside-gaia#{PIN}",
        f"project://a/./outside-gaia#{PIN}",
        f"project://a//b#{PIN}",
    ):
        with pytest.raises(ValueError, match="segments"):
            writeback.validate_posterior(
                dict(POSTERIOR, gaia_package_ref=bad_ref)
            )


def test_validate_posterior_rejects_hand_written_metacharacters() -> None:
    # Raw URI metacharacters pass a naive check here but throw inside the
    # engine's URL parsing (the first segment sits in host position) —
    # refuse locally with a usable message. The extractor never emits
    # these: quote(safe='/') percent-encodes them.
    for bad_ref in (
        f"project://a:b/pkg#{PIN}",
        f"project://a[b]/pkg#{PIN}",
        f"project://a|b#{PIN}",
    ):
        with pytest.raises(ValueError, match="percent-encoded form"):
            writeback.validate_posterior(
                dict(POSTERIOR, gaia_package_ref=bad_ref)
            )


def test_non_object_ir_json_is_a_clean_refusal(
    tmp_path, fixtures_dir, capsys
) -> None:
    make_package(tmp_path)
    ir_path = tmp_path / "example-idea-gaia" / ".gaia" / "ir.json"
    ir_path.write_text(json.dumps("not an object"), encoding="utf-8")
    assert run_main(tmp_path, fixtures_dir, package=False) == 2
    assert "not a JSON object" in capsys.readouterr().err


def test_ref_must_resolve_under_the_project_root(
    tmp_path, fixtures_dir, capsys
) -> None:
    # No package on disk: archiving a reference nobody can follow is
    # refused, with the refresh command in the message.
    assert run_main(tmp_path, fixtures_dir, package=False) == 2
    err = capsys.readouterr().err
    assert "does not resolve" in err
    assert "run_infer_and_extract.py" in err


def test_ref_symlink_cannot_escape_project_root(tmp_path) -> None:
    outside = tmp_path.parent / f"{tmp_path.name}-outside-package"
    gaia_dir = outside / ".gaia"
    gaia_dir.mkdir(parents=True)
    (gaia_dir / "ir.json").write_bytes(PACKAGE_IR_BYTES)
    link = tmp_path / "example-idea-gaia"
    try:
        link.symlink_to(outside, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"directory symlinks unavailable: {exc}")

    with pytest.raises(ValueError, match="escapes"):
        writeback.verify_package_ref(
            POSTERIOR["gaia_package_ref"], tmp_path
        )


def test_writeback_refuses_parallel_votes_from_reused_evidence_family(
    tmp_path,
) -> None:
    from test_extract import evidence_family_ir

    package = tmp_path / "reused-family-gaia"
    gaia_dir = package / ".gaia"
    gaia_dir.mkdir(parents=True)
    ir_bytes = json.dumps(
        evidence_family_ir(modeled_shared=False), sort_keys=True
    ).encode("utf-8")
    (gaia_dir / "ir.json").write_bytes(ir_bytes)
    ref = (
        "project://reused-family-gaia#sha256:"
        + hashlib.sha256(ir_bytes).hexdigest()
    )

    with pytest.raises(ValueError, match="evidence family 'reused-result' is reused"):
        writeback.verify_package_ref(ref, tmp_path)


def test_ref_pin_must_match_package_state(
    tmp_path, fixtures_dir, capsys
) -> None:
    make_package(tmp_path, ir_hash="sha256:" + "b" * 64)
    assert run_main(tmp_path, fixtures_dir, package=False) == 2
    err = capsys.readouterr().err
    assert "does not match the package's current compiled state" in err


def test_writeback_refuses_stale_package_without_exported_worth(
    tmp_path, fixtures_dir, capsys
) -> None:
    make_package(tmp_path, exported=False)
    stale_path = tmp_path / "example-idea-gaia" / ".gaia" / "ir.json"
    stale_pin = "sha256:" + hashlib.sha256(stale_path.read_bytes()).hexdigest()
    posterior_path = write_posterior_file(tmp_path)
    posterior = json.loads(posterior_path.read_text(encoding="utf-8"))
    posterior["gaia_package_ref"] = f"project://example-idea-gaia#{stale_pin}"
    posterior_path.write_text(json.dumps(posterior), encoding="utf-8")
    survey_path, matrix_path, report_path = write_close_prior_bundle(tmp_path)
    code = writeback.main(
        [
            "--posterior-json", str(posterior_path),
            "--campaign-id", "campaign-1",
            "--node-id", "node-7",
            "--store-root", str(tmp_path / "store"),
            "--literature-survey-json", str(survey_path),
            "--close-prior-matrix-json", str(matrix_path),
            "--posterior-report-md", str(report_path),
            "--project-root", str(tmp_path),
            "--idea-rpc", str(fixtures_dir / "fake_rpc.py"),
            "--runner", sys.executable,
        ]
    )
    assert code == 2
    err = capsys.readouterr().err
    assert '__all__ = ["worth"]' in err
    assert "re-run run_infer_and_extract.py" in err


def test_writeback_refuses_matrix_gaia_tension_grade_mismatch(
    tmp_path, fixtures_dir, capsys
) -> None:
    gaia_dir = tmp_path / "example-idea-gaia" / ".gaia"
    gaia_dir.mkdir(parents=True)
    ir_bytes = json.dumps(
        package_ir_with_tension_grade(), sort_keys=True
    ).encode("utf-8")
    (gaia_dir / "ir.json").write_bytes(ir_bytes)
    pin = "sha256:" + hashlib.sha256(ir_bytes).hexdigest()
    posterior_path = tmp_path / "posterior.json"
    posterior_path.write_text(
        json.dumps(
            dict(
                POSTERIOR,
                gaia_package_ref=f"project://example-idea-gaia#{pin}",
            )
        ),
        encoding="utf-8",
    )
    survey_path, matrix_path, report_path = write_close_prior_bundle(tmp_path)
    matrix = json.loads(matrix_path.read_text(encoding="utf-8"))
    matrix["tension_resolution"] = {
        "grade": "weakest",
        "supporting_refs": ["Example2026"],
        "challenge_refs": ["Example2026"],
    }
    matrix_path.write_text(json.dumps(matrix), encoding="utf-8")

    code = writeback.main(
        [
            "--posterior-json", str(posterior_path),
            "--campaign-id", "campaign-1",
            "--node-id", "node-7",
            "--store-root", str(tmp_path / "store"),
            "--literature-survey-json", str(survey_path),
            "--close-prior-matrix-json", str(matrix_path),
            "--posterior-report-md", str(report_path),
            "--project-root", str(tmp_path),
            "--idea-rpc", str(fixtures_dir / "fake_rpc.py"),
            "--runner", sys.executable,
        ]
    )
    assert code == 2
    err = capsys.readouterr().err
    assert "close-prior/Gaia consistency gate failed" in err
    assert "does not match compiled Gaia raising grade 'substantial'" in err


def test_writeback_refuses_resolution_raise_without_resolution_evidence_class(
    tmp_path, fixtures_dir, capsys
) -> None:
    gaia_dir = tmp_path / "example-idea-gaia" / ".gaia"
    gaia_dir.mkdir(parents=True)
    ir = package_ir_with_tension_grade()
    ir["strategies"][0]["steps"][0]["reasoning"] = (
        "reader_reasoning: The observation establishes an open tension and proposes a future check. "
        "anchor: fixture"
    )
    ir_bytes = json.dumps(ir, sort_keys=True).encode("utf-8")
    (gaia_dir / "ir.json").write_bytes(ir_bytes)
    pin = "sha256:" + hashlib.sha256(ir_bytes).hexdigest()
    posterior_path = tmp_path / "posterior.json"
    posterior_path.write_text(
        json.dumps(
            dict(
                POSTERIOR,
                gaia_package_ref=f"project://example-idea-gaia#{pin}",
            )
        ),
        encoding="utf-8",
    )
    survey_path, matrix_path, report_path = write_close_prior_bundle(tmp_path)
    matrix = json.loads(matrix_path.read_text(encoding="utf-8"))
    matrix["tension_resolution"] = {
        "grade": "substantial",
        "supporting_refs": ["Example2026"],
        "challenge_refs": ["Example2026"],
    }
    matrix_path.write_text(json.dumps(matrix), encoding="utf-8")

    code = writeback.main(
        [
            "--posterior-json", str(posterior_path),
            "--campaign-id", "campaign-1",
            "--node-id", "node-7",
            "--store-root", str(tmp_path / "store"),
            "--literature-survey-json", str(survey_path),
            "--close-prior-matrix-json", str(matrix_path),
            "--posterior-report-md", str(report_path),
            "--project-root", str(tmp_path),
            "--idea-rpc", str(fixtures_dir / "fake_rpc.py"),
            "--runner", sys.executable,
        ]
    )
    assert code == 2
    assert "tension existence or a plan alone is insufficient" in capsys.readouterr().err


def test_project_root_defaults_to_nullius_ancestor_of_store(
    tmp_path, fixtures_dir, capsys
) -> None:
    (tmp_path / ".nullius").mkdir()
    assert run_main(tmp_path, fixtures_dir, project_root=False) == 0
    assert "posterior written" in capsys.readouterr().err


def test_missing_project_root_fails_with_guidance(
    project_without_marker, fixtures_dir, capsys
) -> None:
    tmp_path = project_without_marker
    assert run_main(tmp_path, fixtures_dir, project_root=False) == 2
    assert "no project root found" in capsys.readouterr().err


def test_writeback_refuses_missing_close_prior_matrix(tmp_path, fixtures_dir, capsys) -> None:
    make_package(tmp_path)
    survey_path, matrix_path, report_path = write_close_prior_bundle(tmp_path)
    matrix_path.unlink()
    code = writeback.main(
        [
            "--posterior-json", str(write_posterior_file(tmp_path)),
            "--campaign-id", "campaign-1",
            "--node-id", "node-7",
            "--store-root", str(tmp_path / "store"),
            "--literature-survey-json", str(survey_path),
            "--close-prior-matrix-json", str(matrix_path),
            "--posterior-report-md", str(report_path),
            "--project-root", str(tmp_path),
            "--idea-rpc", str(fixtures_dir / "fake_rpc.py"),
            "--runner", sys.executable,
        ]
    )
    assert code == 2
    assert "close-prior gate input" in capsys.readouterr().err


def test_writeback_refuses_unrounded_posterior_report_display(tmp_path, fixtures_dir, capsys) -> None:
    make_package(tmp_path)
    survey_path, matrix_path, report_path = write_close_prior_bundle(tmp_path)
    report_path.write_text(
        report_path.read_text(encoding="utf-8") + "\nPosterior value: `0.9255435028366992`.\n",
        encoding="utf-8",
    )

    code = writeback.main(
        [
            "--posterior-json", str(write_posterior_file(tmp_path)),
            "--campaign-id", "campaign-1",
            "--node-id", "node-7",
            "--store-root", str(tmp_path / "store"),
            "--literature-survey-json", str(survey_path),
            "--close-prior-matrix-json", str(matrix_path),
            "--posterior-report-md", str(report_path),
            "--project-root", str(tmp_path),
            "--idea-rpc", str(fixtures_dir / "fake_rpc.py"),
            "--runner", sys.executable,
        ]
    )

    assert code == 2
    err = capsys.readouterr().err
    assert "display values are not rounded" in err
    assert "normalize_report_posteriors.py" in err


def test_writeback_refuses_unnormalized_report_links(tmp_path, fixtures_dir, capsys) -> None:
    make_package(tmp_path)
    survey_path, matrix_path, _report_path = write_close_prior_bundle(tmp_path)
    starmap = tmp_path / "ideas" / "gaia" / "demo-gaia" / "starmap.html"
    starmap.parent.mkdir(parents=True)
    starmap.write_text("html", encoding="utf-8")
    report_dir = tmp_path / "artifacts" / "campaign"
    report_dir.mkdir(parents=True)
    report_path = report_dir / "posterior_report.md"
    report_path.write_text(
        "\n".join(
            [
                "# posterior_report_v1",
                "",
                "## Close-Prior Matrix",
                "",
                "[Starmap](ideas/gaia/demo-gaia/starmap.html)",
                "",
                "| reference | read status | same-scope | supports | weakens | stale |",
                "|---|---|---|---|---|---|",
                "| [Example2026](https://arxiv.org/abs/2601.00001) | full_text_read | not_same_scope | testability | none | no |",
                "",
            ]
        ),
        encoding="utf-8",
    )

    code = writeback.main(
        [
            "--posterior-json", str(write_posterior_file(tmp_path)),
            "--campaign-id", "campaign-1",
            "--node-id", "node-7",
            "--store-root", str(tmp_path / "store"),
            "--literature-survey-json", str(survey_path),
            "--close-prior-matrix-json", str(matrix_path),
            "--posterior-report-md", str(report_path),
            "--project-root", str(tmp_path),
            "--idea-rpc", str(fixtures_dir / "fake_rpc.py"),
            "--runner", sys.executable,
        ]
    )

    assert code == 2
    err = capsys.readouterr().err
    assert "posterior report links" in err
    assert "normalize_report_links.py" in err


def test_writeback_refuses_broken_report_links(tmp_path, fixtures_dir, capsys) -> None:
    make_package(tmp_path)
    survey_path, matrix_path, _report_path = write_close_prior_bundle(tmp_path)
    report_dir = tmp_path / "artifacts" / "campaign"
    report_dir.mkdir(parents=True)
    report_path = report_dir / "posterior_report.md"
    report_path.write_text(
        "\n".join(
            [
                "# posterior_report_v1",
                "",
                "## Close-Prior Matrix",
                "",
                "[Missing starmap](../../ideas/gaia/demo-gaia/starmap.html)",
                "",
                "| reference | read status | same-scope | supports | weakens | stale |",
                "|---|---|---|---|---|---|",
                "| [Example2026](https://arxiv.org/abs/2601.00001) | full_text_read | not_same_scope | testability | none | no |",
                "",
            ]
        ),
        encoding="utf-8",
    )

    code = writeback.main(
        [
            "--posterior-json", str(write_posterior_file(tmp_path)),
            "--campaign-id", "campaign-1",
            "--node-id", "node-7",
            "--store-root", str(tmp_path / "store"),
            "--literature-survey-json", str(survey_path),
            "--close-prior-matrix-json", str(matrix_path),
            "--posterior-report-md", str(report_path),
            "--project-root", str(tmp_path),
            "--idea-rpc", str(fixtures_dir / "fake_rpc.py"),
            "--runner", sys.executable,
        ]
    )

    assert code == 2
    err = capsys.readouterr().err
    assert "broken local links" in err
    assert "Missing starmap" not in err
    assert "ideas/gaia/demo-gaia/starmap.html" in err


def test_validate_posterior_refuses_exploration_only_refs() -> None:
    ref = "exploration-only:" + POSTERIOR["gaia_package_ref"]
    with pytest.raises(ValueError, match="not writable to the idea store"):
        writeback.validate_posterior(dict(POSTERIOR, gaia_package_ref=ref))


def test_idempotency_key_immune_to_delimiter_injection() -> None:
    # A newline inside one field must not be confusable with the field
    # boundary: ("a\nb", "c") and ("a", "b\nc") are different writes.
    key_one = writeback.derive_idempotency_key("a\nb", "c", POSTERIOR, {})
    key_two = writeback.derive_idempotency_key("a", "b\nc", POSTERIOR, {})
    assert key_one != key_two


def test_validate_posterior_rejects_bad_payloads() -> None:
    with pytest.raises(ValueError, match="missing fields"):
        writeback.validate_posterior({"value": 0.5})
    with pytest.raises(ValueError, match="in \\[0, 1\\]"):
        writeback.validate_posterior(dict(POSTERIOR, value=1.5))
    with pytest.raises(ValueError, match="in \\[0, 1\\]"):
        writeback.validate_posterior(dict(POSTERIOR, value=True))
    with pytest.raises(ValueError, match="non-negative integer"):
        writeback.validate_posterior(dict(POSTERIOR, evidence_count=-1))
    with pytest.raises(ValueError, match="non-negative integer"):
        writeback.validate_posterior(dict(POSTERIOR, evidence_count=2.0))
    with pytest.raises(ValueError, match="non-empty string"):
        writeback.validate_posterior(dict(POSTERIOR, gaia_package_ref="  "))


def test_validate_posterior_drops_extra_fields() -> None:
    cleaned = writeback.validate_posterior(dict(POSTERIOR, stray="x"))
    assert set(cleaned) == {"value", "evidence_count", "gaia_package_ref"}


def test_missing_rpc_caller_is_diagnosed(tmp_path, capsys) -> None:
    make_package(tmp_path)
    survey_path, matrix_path, report_path = write_close_prior_bundle(tmp_path)
    code = writeback.main(
        [
            "--posterior-json", str(write_posterior_file(tmp_path)),
            "--campaign-id", "c",
            "--node-id", "n",
            "--store-root", str(tmp_path),
            "--literature-survey-json", str(survey_path),
            "--close-prior-matrix-json", str(matrix_path),
            "--posterior-report-md", str(report_path),
            "--project-root", str(tmp_path),
            "--idea-rpc", str(tmp_path / "missing-rpc.mjs"),
        ]
    )
    assert code == 2
    assert "RPC caller not found" in capsys.readouterr().err


@pytest.mark.parametrize("field,bad", [
    ("value", 0.849937017579098),
    ("evidence_count", 5),
    ("gaia_package_ref", "project://example-idea-gaia#sha256:" + "0" * 64),
    ("revision", 3),
    ("node_id", "other"),
    ("campaign_id", "other"),
    ("root_label", "tension_resolution"),
    ("version", 2),
    ("digest", "sha256:" + "0" * 64),
    ("status", "provisional"),
])
def test_one_field_change_never_invokes_rpc(field, bad, tmp_path, fixtures_dir, capsys):
    def change(root, *_):
        path = root / "posterior.json"
        p = json.loads(path.read_bytes())
        obj = p["extraction"] if field in p["extraction"] else p
        obj[field] = bad
        path.write_text(json.dumps(p))
    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=change) == 2
    err = capsys.readouterr().err
    assert any(reason in err for reason in ("extraction inputs", "compiled state", "status conflicts"))
    assert "using idempotency key" not in err
    assert not (tmp_path / "artifacts" / "idea-posterior").exists()


@pytest.mark.parametrize("change", ["belief", "format", "root", "ir", "missing", "unbound"])
def test_changed_inference_inputs_block_writeback(change, tmp_path, fixtures_dir, capsys):
    def edit(root, *_):
        gaia = root / "example-idea-gaia" / ".gaia"
        path = gaia / "beliefs.json"
        beliefs = json.loads(path.read_bytes())
        if change == "missing":
            path.unlink()
        elif change == "format":
            path.write_bytes(path.read_bytes() + b"\n")
        elif change == "ir":
            path = gaia / "ir.json"
            path.write_bytes(path.read_bytes() + b"\n")
        elif change == "unbound":
            (root / "posterior.json").write_text(json.dumps(POSTERIOR))
        else:
            beliefs["beliefs"][0]["belief" if change == "belief" else "knowledge_id"] = (
                0.12 if change == "belief" else "other::worth"
            )
            path.write_text(json.dumps(beliefs))
    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=edit) == 2
    err = capsys.readouterr().err
    assert "using idempotency key" not in err
    assert any(msg in err for msg in (
        "beliefs.json", "extraction inputs", "compiled state", "missing extraction record",
    ))


def read_pin(root, ref):
    from urllib.parse import unquote
    assert ref.startswith("project://")
    target, pin = ref[len("project://"):].split("#sha256:")
    path = root / unquote(target)
    assert path.resolve().is_relative_to(root)
    data = path.read_bytes()
    assert hashlib.sha256(data).hexdigest() == pin
    return data


@pytest.mark.parametrize("changed", ["survey_ref", "close_prior_matrix_ref", "report_ref"])
def test_evidence_identity_and_historical_bytes(changed, tmp_path, fixtures_dir, capsys):
    def submit(mutator=None):
        assert run_main(tmp_path, fixtures_dir, close_prior_mutator=mutator) == 0
        return json.loads(capsys.readouterr().out)["result"]["echo"]["params"]

    first = submit()
    assert submit() == first
    files = {
        "ir_ref": tmp_path / "example-idea-gaia" / ".gaia" / "ir.json",
        "beliefs_ref": tmp_path / "example-idea-gaia" / ".gaia" / "beliefs.json",
        "survey_ref": tmp_path / "literature_survey_v1.json",
        "close_prior_matrix_ref": tmp_path / "close_prior_matrix.json",
        "report_ref": tmp_path / "posterior_report.md",
    }
    original = {k: path.read_bytes() for k, path in files.items()}

    def edit(*_):
        files[changed].write_bytes(original[changed] + b"\r\n")

    second = submit(edit)
    assert first["idempotency_key"] != second["idempotency_key"]
    assert first["posterior"] == second["posterior"]
    assert second == submit(edit)
    refs = first["literature_coverage"] | first["posterior"]["extraction"]
    assert read_pin(tmp_path, second["literature_coverage"][changed]) == files[changed].read_bytes()
    for key, path in files.items():
        path.write_bytes(b"later edits")
        assert read_pin(tmp_path, refs[key]) == original[key]


@pytest.mark.parametrize("key,target", [
    ("survey_ref", "project://missing.json"),
    ("survey_ref", "project://literature_survey_v1.json#sha256:" + "e" * 64),
    ("close_prior_matrix_ref", "project://literature_survey_v1.json"),
    ("close_prior_matrix_ref", "project://close_prior_matrix.json#sha256:" + "e" * 64),
    ("report_ref", "project://missing.md"),
])
def test_embedded_reference_must_match_real_inputs(key, target, tmp_path, fixtures_dir, capsys):
    def edit(root, survey, matrix, report):
        matrix.write_text(json.dumps({**json.loads(matrix.read_bytes()), key: target}))
    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=edit) == 2
    assert f"matrix {key} does not match" in capsys.readouterr().err


def test_coverage_uses_actual_inputs_without_a_matrix_self_hash(tmp_path, fixtures_dir, capsys):
    def edit(root, survey, matrix, report):
        data = json.loads(matrix.read_bytes())
        data["survey_ref"] = "project://" + survey.name + "#sha256:" + hashlib.sha256(survey.read_bytes()).hexdigest()
        data["close_prior_matrix_ref"] = "project://" + matrix.name
        matrix.write_text(json.dumps(data))
    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=edit) == 0
    coverage = json.loads(capsys.readouterr().out)["result"]["echo"]["params"]["literature_coverage"]
    assert read_pin(tmp_path, coverage["close_prior_matrix_ref"]) == (tmp_path / "close_prior_matrix.json").read_bytes()


def test_conflicting_or_redirected_archive_is_never_overwritten(tmp_path, fixtures_dir, capsys):
    assert run_main(tmp_path, fixtures_dir) == 0
    coverage = json.loads(capsys.readouterr().out)["result"]["echo"]["params"]["literature_coverage"]
    target = tmp_path / coverage["report_ref"].split("#")[0].removeprefix("project://")
    target.write_bytes(b"conflict")
    assert run_main(tmp_path, fixtures_dir) == 2
    assert "conflicting posterior snapshot" in capsys.readouterr().err
    assert target.read_bytes() == b"conflict"
    target.unlink()
    target.symlink_to(tmp_path / "posterior_report.md")
    assert run_main(tmp_path, fixtures_dir) == 2
    assert "redirected posterior snapshot" in capsys.readouterr().err


@pytest.mark.parametrize("flag,eligible,expected", [
    (False, False, 2), (True, False, 2), (False, True, 2), (True, True, 0),
])
def test_exploration_stays_provisional(flag, eligible, expected, tmp_path, fixtures_dir, capsys):
    def edit(root, survey, matrix, report):
        data = json.loads(matrix.read_bytes())
        data.update(coverage_status="coverage_incomplete", posterior_status="provisional",
                    allocation_eligible=eligible, exploratory_allocation=True)
        matrix.write_text(json.dumps(data))
    args = ["--allow-exploratory-allocation"] if flag else []
    assert run_main(tmp_path, fixtures_dir, args, close_prior_mutator=edit) == expected
    captured = capsys.readouterr()
    if expected:
        assert "close-prior gate failed" in captured.err
        assert "using idempotency key" not in captured.err
    else:
        params = json.loads(captured.out)["result"]["echo"]["params"]
        assert params["posterior"]["status"] == "provisional"
        assert params["literature_coverage"]["exploratory_allocation"] is True


def test_rounded_report_must_match_and_archived_links_must_resolve(tmp_path, fixtures_dir, capsys):
    def append(root, survey, matrix, report, value):
        report.write_text(report.read_text() + f"\nPosterior value: {value}\n\n[Survey]({survey.name})\n")

    def wrong(*args):
        append(*args, "0.851")

    def right(*args):
        append(*args, "0.850")

    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=wrong) == 2
    assert "display does not match" in capsys.readouterr().err
    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=right) == 0
    coverage = json.loads(capsys.readouterr().out)["result"]["echo"]["params"]["literature_coverage"]
    archived = tmp_path / coverage["report_ref"].removeprefix("project://").split("#")[0]
    assert archived != tmp_path / "posterior_report.md"
    assert archived.parent == tmp_path
    assert writeback.report_link_issues(archived, tmp_path) == []


def test_escaped_report_is_rejected_without_an_external_snapshot(tmp_path, fixtures_dir, capsys):
    outside = tmp_path.parent / (tmp_path.name + "-elsewhere")
    outside.mkdir()

    def redirect(root, survey, matrix, report):
        report.rename(outside / "report.md")
        report.symlink_to(outside / "report.md")

    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=redirect) == 2
    assert "inside the project" in capsys.readouterr().err
    assert [path.name for path in outside.iterdir()] == ["report.md"]


@pytest.mark.parametrize("declaration", [
    {"allocation_eligible": False},
    {"literature_coverage": {"status": "coverage_incomplete"}},
    {"posterior_status": "stale"},
])
def test_misplaced_gate_decisions_cannot_be_silently_discarded(
    declaration, tmp_path, fixtures_dir, capsys,
):
    def edit(root, *_):
        path = root / "posterior.json"
        path.write_text(json.dumps(json.loads(path.read_bytes()) | declaration))
    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=edit) == 2
    assert "close-prior matrix" in capsys.readouterr().err


@pytest.mark.parametrize("declaration", [
    "Posterior value: **0.999**",
    "- **Posterior value:** *0.999*",
    "Posterior value: 0.850. Posterior value: 0.999.",
    "Posterior value: ``invalid``",
    "Posterior value: ",
    "Posterior value: 0.850. Graph: `project://other#sha256:" + "0" * 64 + "`.",
])
def test_inconsistent_display_cannot_be_hidden_by_markup(
    declaration, tmp_path, fixtures_dir, capsys,
):
    def edit(root, survey, matrix, report):
        report.write_text(report.read_text() + f"\n{declaration}\n")
    assert run_main(tmp_path, fixtures_dir, close_prior_mutator=edit) == 2
    err = capsys.readouterr().err
    assert "does not match" in err or "must declare a numeric probability" in err
    assert "using idempotency key" not in err


def test_absent_display_discloses_the_limit_without_blocking_narrative_reports(
    tmp_path, fixtures_dir, capsys,
):
    assert run_main(tmp_path, fixtures_dir) == 0
    assert "no explicit Posterior value field" in capsys.readouterr().err


@pytest.mark.parametrize("fault", [
    "empty", "wrong_campaign", "wrong_node", "wrong_key", "wrong_payload", "ambiguous",
    "replay_type", "revision", "score", "scope", "coverage", "incomplete", "missing_idea", "nonzero", "mixed_output",
])
def test_writeback_requires_one_matching_rpc_receipt(
    fault, tmp_path, fixtures_dir, capsys, monkeypatch,
):
    bridge = writeback.subprocess.run
    calls = []

    def corrupt(*args, **kwargs):
        proc = bridge(*args, **kwargs)
        calls.append(json.loads(kwargs["input"])["params"]["idempotency_key"])
        reply = json.loads(proc.stdout)
        result = reply["result"]
        if fault == "empty":
            reply = {}
        elif fault == "wrong_campaign":
            result["campaign_id"] = "other"
        elif fault == "wrong_node":
            result["node"]["node_id"] = "other"
        elif fault == "wrong_key":
            result["idempotency"]["idempotency_key"] = "other"
        elif fault == "wrong_payload":
            result["idempotency"]["payload_hash"] = "sha256:" + "e" * 64
        elif fault == "ambiguous":
            reply["error"] = {"code": -32000, "message": "also rejected"}
        elif fault == "replay_type":
            result["idempotency"]["is_replay"] = "false"
        elif fault == "revision":
            result["node"]["revision"] += 1
        elif fault == "score":
            result["node"]["posterior"]["value"] = 0.2
        elif fault == "scope":
            del result["node"]["posterior"]["assessment_scope"]
        elif fault == "coverage":
            del result["node"]["literature_coverage"]["report_ref"]
        elif fault == "incomplete":
            del result["budget_snapshot"]
        elif fault == "missing_idea":
            del result["node"]["idea_id"]
        elif fault == "nonzero":
            proc.returncode = 7
        proc.stdout = ("{}\n" if fault == "mixed_output" else "") + json.dumps(reply)
        return proc

    monkeypatch.setattr(writeback.subprocess, "run", corrupt)
    assert run_main(tmp_path, fixtures_dir, ("--new-write",)) == 2
    output = capsys.readouterr()
    assert len(calls) == 1 and not output.out
    assert "outcome unknown" in output.err and "posterior written" not in output.err
    assert f"same --idempotency-key {calls[0]}" in output.err


@pytest.mark.parametrize(("probability", "rendered"), [
    (0.0, "0"), (1.0, "1"), (1e-6, "0.000001"), (1e-7, "1e-7"),
    (5e-324, "5e-324"), (0.8499370175790979, "0.8499370175790979"),
])
def test_receipt_hash_matches_engine_probability_serialization(probability, rendered):
    # Expected numeric lexemes from JSON.stringify in the engine runtime.
    expected = '{"posterior":{"value":' + rendered + '}}'
    params = {"posterior": {"value": probability}, "idempotency_key": "retry"}
    assert writeback._payload_hash(params) == "sha256:" + hashlib.sha256(expected.encode()).hexdigest()
