"""Offline witnesses for selective blind disclosure and claim-bound evidence."""
from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path

import pytest
from assessment_fixture import SUMMARY, assessed_comparison

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/run_multi_backend.py"
spec = importlib.util.spec_from_file_location("verified_inputs_executor", SCRIPT)
mb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mb)

CLAIM = {"id": "sum", "statement": "Add the first and second operands.", "report_format": "integer",
         "method0": "regroup", "method1": "decompose"}
CONTEXT = "The second operand is 25."
TEXT = "First operand = 17.\r\n"
EVIDENCE = "The independent count yielded seventeen units."


def put(path, text):
    data = text.encode("utf-8")
    path.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def claim_with_input(root, modify=None, *, role="premise"):
    subject = {"sha256": put(root / "operand", TEXT), "version": "edition 3", "scope": "integers", "role": role}
    declaration = {**subject, "path": "operand", "evidence_path": "audit.json"}
    evidence = {"target": {**CLAIM, "context": CONTEXT}, "subject": subject,
                "upstream_only": True, "independent_of_target": True, "unresolved_defects": [], "verdict": "accepted",
                "exclusions": {k: True for k in ("current_answer", "downstream_consequences", "kernel_under_test", "author_judgment")},
                "method": "Count raw units independently.", "criterion": "Exact equality.",
                "observation": EVIDENCE, "limits": "Only this operand is covered.", "source_span": "First operand = 17.",
                "dependency_analysis": "The raw units were inventoried before addition."}
    if modify:
        modify(declaration, evidence)
    declaration["evidence_sha256"] = put(root / "audit.json", json.dumps(evidence))
    return {**CLAIM, "verified_inputs": [declaration]}


def verify(root, claim, run, *, rounds=0):
    return mb.run_gate({"claims": [claim], "context": CONTEXT, "max_iter": rounds}, claims_dir=root,
                       pool=["fixture/model"], comparators=["fixture/judge"], run=run)["matrix"][0]


def assessor(claim, seen, change=None):
    def run(spec, system, prompt, tag):
        if system == mb._DERIVE_SYSTEM:
            seen.append(prompt)
            return json.dumps({"canonical_answer": "42", "derivation": SUMMARY, "confidence": "high"})
        assert EVIDENCE in prompt and "verified_input_reviews" in prompt
        reply = assessed_comparison({"majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1],
                                     "adjudicated_matches_majority": True, "correct_answer_adjudicated": "42",
                                     "adjudication_reason": "Exact addition."}, prompt)
        for review in reply["independence_assessments"]:
            review["verified_input_reviews"] = [{"sha256": claim["verified_inputs"][0]["sha256"],
                                                "source_span": "First operand = 17.", "evidence_span": EVIDENCE,
                                                "upstream_only": True, "applicable": True,
                                                "reason": "Counting the first integer is independent of summing it with the second."}]
        if change:
            change(reply)
        return json.dumps(reply)
    return run


@pytest.mark.parametrize("role", ["premise", "component"])
def test_exact_verified_material_without_verdict_or_prior_answers_even_on_tiebreak(tmp_path, role):
    claim = claim_with_input(tmp_path, role=role)
    seen = []
    def disagree_once(reply):
        if len(seen) == 2:
            reply["adjudicated_matches_majority"] = False
    row = verify(tmp_path, claim, assessor(claim, seen, disagree_once), rounds=1)
    assert row["converged"] and row["independent_confirmations"] == 2
    assert row["cross_family_confirmations"] == 0
    assert row["verified_inputs"] == claim["verified_inputs"]
    assert len(seen) == 3 and all(json.dumps(TEXT) in p for p in seen)
    assert all(EVIDENCE not in p and "audit.json" not in p and "42" not in p.replace(claim["verified_inputs"][0]["sha256"], "")
               for p in seen)
    for d in row["derivation_records"]:
        [record] = d["transport"]["verified_inputs"]
        assert record["role"] == role and record["text"] == TEXT and EVIDENCE in record["evidence_text"]
        assert mb.valid_derivation_transport(d)


@pytest.mark.parametrize("change", [
    lambda d, e: e.update(verdict="pending"),
    lambda d, e: e.update(rejected=True),
    lambda d, e: e.update(independent_of_target=False),
    lambda d, e: e.update(upstream_only=1),
    lambda d, e: e.update(unresolved_defects=["scope"]),
    lambda d, e: e.update(source_span="not present"),
    lambda d, e: e.update(observation=""),
    lambda d, e: e["subject"].update(version="stale"),
    lambda d, e: e["subject"].update(scope="other"),
    lambda d, e: e["target"].update(context="changed"),
    lambda d, e: e["target"].update(statement="a different question"),
    lambda d, e: d.update(role="kernel_under_test"),
    lambda d, e: d.update(path="../operand"),
    lambda d, e: d.update(undeclared="extra"),
    lambda d, e: d.update(sha256="0"*64),
    *[lambda d, e, key=key: e["exclusions"].update({key: False})
      for key in ("current_answer", "downstream_consequences", "kernel_under_test", "author_judgment")],
])
def test_invalid_input_never_dispatched(tmp_path, change):
    claim = claim_with_input(tmp_path, change)
    row = verify(tmp_path, claim, lambda *_: pytest.fail("invalid source dispatched"))
    assert row["status"] == "unavailable" and "verified_inputs" in row["failure_reason"]


@pytest.mark.parametrize("change", [
    lambda r: r.pop("verified_input_reviews"),
    lambda r: r["verified_input_reviews"][0].update(applicable=False),
    lambda r: r["verified_input_reviews"][0].update(upstream_only="true"),
    lambda r: r["verified_input_reviews"][0].update(reason=""),
    lambda r: r["verified_input_reviews"][0].update(sha256="0"*64),
    lambda r: r["verified_input_reviews"][0].update(evidence_span="invented"),
    lambda r: r["verified_input_reviews"][0].update(source_span="invented"),
    lambda r: r["verified_input_reviews"].extend(r["verified_input_reviews"]),
])
def test_reuse_requires_current_source_grounded_assessment_of_every_lane(tmp_path, change):
    claim = claim_with_input(tmp_path)
    run = assessor(claim, [], lambda reply: change(reply["independence_assessments"][0]))
    row = verify(tmp_path, claim, run)
    assert not row["converged"] and row["independent_confirmations"] == 0
    assert row["source_eligible_indices"] == [1]


@pytest.mark.parametrize("file", ["operand", "audit.json"])
def test_source_change_during_assessment_refuses_and_preserves_original(tmp_path, file):
    claim = claim_with_input(tmp_path)
    run = assessor(claim, [], lambda _: put(tmp_path / file, "changed"))
    row = verify(tmp_path, claim, run)
    assert not row["converged"] and row["source_eligible_indices"] == []
    assert row["derivation_records"][0]["transport"]["verified_inputs"][0]["text"] == TEXT
    stale = verify(tmp_path, claim, lambda *_: pytest.fail("stale receipt dispatched"))
    assert "stale" in stale["failure_reason"]


def test_symlink_does_not_extend_the_approved_source_set(tmp_path):
    claim = claim_with_input(tmp_path)
    (tmp_path / "link").symlink_to(tmp_path / "operand")
    claim["verified_inputs"][0]["path"] = "link"
    row = verify(tmp_path, claim, lambda *_: pytest.fail("link dispatched"))
    assert "symlinks" in row["failure_reason"]


@pytest.mark.parametrize("target", ["claims.json", "audit.json", "operand"])
def test_output_path_cannot_overwrite_original_evidence(tmp_path, target):
    path = tmp_path / "claims.json"
    put(path, json.dumps({"claims": [claim_with_input(tmp_path)]}))
    out = tmp_path / "overlap"
    out.hardlink_to(tmp_path / target)
    original = out.read_bytes()
    with pytest.raises(ValueError, match="overwrite"):
        mb.check_output_location(out, path, json.loads(path.read_text())["claims"])
    assert out.read_bytes() == original


@pytest.mark.parametrize("target", ["claims.json", "audit.json", "operand", "out.txt",
                                    "out.txt.runtime-observation.json", "prompt.txt", "part.txt"])
def test_matrix_cannot_replace_original_material_directly(tmp_path, target):
    path = tmp_path / "claims.json"
    claims = [claim_with_input(tmp_path)]
    put(path, json.dumps({"claims": claims}))
    for name in ("out.txt", "out.txt.runtime-observation.json", "prompt.txt", "part.txt"):
        put(tmp_path / name, "preserve")
    rows = [{"derivation_records": [{"transport": {"artifact_refs": [{"path": str(tmp_path / "prompt.txt")}]}}],
             "comparator_diagnostics": {"prior_artifact_refs": [{"path": str(tmp_path / "part.txt")}]}}]
    out = tmp_path / target
    original = out.read_bytes()
    with pytest.raises(ValueError, match="overwrite"):
        mb._publish_matrix(out, "new matrix", path, claims, rows)
    assert out.read_bytes() == original
    assert not list(tmp_path.glob(".derivation-matrix-*"))


@pytest.mark.parametrize("target", ["claims.json", "audit.json", "operand"])
@pytest.mark.parametrize("link", ["hardlink_to", "symlink_to"])
def test_atomic_publication_never_follows_an_alias_after_last_check(tmp_path, monkeypatch, target, link):
    path = tmp_path / "claims.json"
    claims = [claim_with_input(tmp_path)]
    put(path, json.dumps({"claims": claims}))
    out = tmp_path / "matrix.json"
    protected = tmp_path / target
    original = protected.read_bytes()
    replace = mb.os.replace

    def late_alias(staged, destination):
        assert staged.parent == destination.parent == tmp_path
        getattr(destination, link)(protected)
        replace(staged, destination)

    monkeypatch.setattr(mb.os, "replace", late_alias)
    mb._publish_matrix(out, "new matrix", path, claims, [])
    assert protected.read_bytes() == original
    assert out.read_text() == "new matrix" and not out.samefile(protected)
    assert not list(tmp_path.glob(".derivation-matrix-*"))


def test_later_claim_cannot_leave_an_earlier_source_change_accepted(tmp_path):
    claim = claim_with_input(tmp_path)
    run = assessor(claim, [])
    def mutate(spec, system, prompt, tag):
        if tag.startswith("later/"):
            put(tmp_path / "operand", "changed")
            return None
        return run(spec, system, prompt, tag)
    result = mb.run_gate({"claims": [claim, {**CLAIM, "id": "later"}], "context": CONTEXT, "max_iter": 0},
                         claims_dir=tmp_path, pool=["fixture/model"], comparators=["fixture/judge"], run=mutate)
    earlier = result["matrix"][0]
    assert earlier["status"] == "unavailable" and "stale" in earlier["failure_reason"]
    assert earlier["independent_confirmations"] == result["converged"] == 0
    assert earlier["agreed_answer"] is None and len(earlier["derivation_records"]) == 2


@pytest.mark.parametrize("replacement", ["Changed question.", object()])
def test_host_mutation_of_original_question_never_earns_credit(tmp_path, replacement):
    claim = claim_with_input(tmp_path)
    run = assessor(claim, [], lambda _: claim.update(statement=replacement))
    row = verify(tmp_path, claim, run)
    assert row["status"] == "unavailable" and "original claims" in row["failure_reason"]
    assert not row["converged"] and row["independent_confirmations"] == 0
    assert not row["families"] and len(row["derivation_records"]) == 2


@pytest.mark.parametrize("copy", [True, False, "wrapped", "scope", "version"])
@pytest.mark.parametrize("reverse", [True, False])
def test_assessment_and_copies_are_never_blind_inputs(tmp_path, copy, reverse):
    claim = claim_with_input(tmp_path)
    [first] = claim["verified_inputs"]
    evidence_text = (tmp_path / first["evidence_path"]).read_text()
    other = json.loads(evidence_text)
    other["subject"]["sha256"] = first["evidence_sha256"]
    if copy:
        content = evidence_text
        if copy == "wrapped":
            content = "Additional material\n" + evidence_text
        if copy in ("scope", "version"):
            other["subject"][copy] = "Details: " + evidence_text
            content = TEXT + "Additional material\n"
        other["subject"]["sha256"] = put(tmp_path / "copy", content)
    second = {**other["subject"], "path": "copy" if copy else first["evidence_path"], "evidence_path": "other.json",
              "evidence_sha256": put(tmp_path / "other.json", json.dumps(other))}
    claim["verified_inputs"] = [second, first] if reverse else [first, second]
    row = verify(tmp_path, claim, lambda *_: pytest.fail("examiner evidence leaked"))
    assert row["status"] == "unavailable" and "examiner-only" in row["failure_reason"]


@pytest.mark.parametrize("fields", [
    {"source_span": "="}, {"evidence_span": "{"}, {"reason": "TODO"}, {"reason": "待核。"},
    {"unresolved_defects": ["wrong count"]}, {"independent_of_target": False}, {"verdict": "rejected"},
])
def test_empty_or_contradictory_reuse_review_is_never_credit(tmp_path, fields):
    claim = claim_with_input(tmp_path)
    def unsupported(reply):
        reply["independence_assessments"][0]["verified_input_reviews"][0].update(fields)
    row = verify(tmp_path, claim, assessor(claim, [], unsupported))
    assert not row["converged"] and row["source_eligible_indices"] == [1]


@pytest.mark.parametrize("value", [False, None, "true", True])
def test_combined_request_must_respect_explicit_answer_support(tmp_path, value):
    claim = claim_with_input(tmp_path)
    def answer_support(reply):
        reply["independence_assessments"][0]["answer_support"]["supports_canonical_answer"] = value
    row = verify(tmp_path, claim, assessor(claim, [], answer_support))
    assert row["converged"] is (value is True)
    assert row["independent_confirmations"] == (2 if value is True else 0)


@pytest.mark.parametrize("key,value", [("scope", "TODO"), ("version", "TBD"), ("scope", "...")])
def test_unresolved_verified_input_identity_is_unavailable(tmp_path, key, value):
    def placeholder(declaration, evidence):
        declaration[key] = evidence["subject"][key] = value
    claim = claim_with_input(tmp_path, placeholder)
    row = verify(tmp_path, claim, lambda *_: pytest.fail("unresolved identity dispatched"))
    assert row["status"] == "unavailable"
