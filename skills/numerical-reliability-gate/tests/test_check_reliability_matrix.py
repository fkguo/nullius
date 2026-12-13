"""Behavior tests for the reliability-matrix checker (G0 required accuracy, error budget, total error).

Each rule is exercised by a passing matrix and by a minimal edit that must make it
fail, so a rule that silently stopped firing would be caught. The contract's own
example matrix is also fed to the checker, so the contract and the checker cannot
drift apart.
"""

from __future__ import annotations

import copy
import importlib.util
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

SKILL_DIR = Path(__file__).resolve().parents[1]
CHECKER = SKILL_DIR / "scripts" / "check_reliability_matrix.py"
CONTRACT = SKILL_DIR / "references" / "contract.md"


def _load():
    spec = importlib.util.spec_from_file_location("check_reliability_matrix", CHECKER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


crm = _load()


def _acc(value=0.02, uses=None, **extra):
    acc = {
        "kind": "absolute",
        "value": value,
        "uses": uses if uses is not None else [{"source": "display", "value": value, "basis": "shown to two decimals"}],
    }
    acc.update(extra)
    return acc


def _row(**overrides):
    row = {
        "id": "q1",
        "quantity": "a fitted observable",
        "verdict": "reliable",
        "recorded_value": "1.92",
        "recorded_setting": "converged setting",
        "boundary_checks": [],
        "reference_match": None,
        "required_accuracy": _acc(
            0.02,
            [
                {"source": "comparison_uncertainty", "value": 0.02, "basis": "compared against a value quoted to 0.02"},
                {"source": "display", "value": 0.05, "basis": "shown to one decimal"},
            ],
        ),
        "error_budget": [
            {"source": "integration grid", "estimate": 0.007, "dominant": True},
            {"source": "continuation order", "estimate": 0.001, "dominant": False},
        ],
        "total_error": {"rule": "linear_sum", "value": 0.008},
    }
    row.update(overrides)
    return row


def _candidate(**overrides):
    """A non-reliable row: no recorded value or setting."""
    base = dict(verdict="unconverged", recorded_value=None, recorded_setting=None)
    base.update(overrides)
    return _row(**base)


def _matrix(*rows):
    rows = list(rows) or [_row()]
    return {
        "schema_version": 1,
        "total": len(rows),
        "reproduced_together": [],
        "reliable": sum(1 for r in rows if r.get("verdict") == "reliable"),
        "not_reliable": [r["id"] for r in rows if r.get("verdict") != "reliable"],
        "matrix": rows,
    }


def _codes(data):
    findings, _ = crm.check(data)
    return [f["code"] for f in findings]


REFUSALS = {"TOTAL_ERROR_ABOVE_REQUIRED_ACCURACY", "TOTAL_ERROR_BELOW_ITS_RULE"}


def _refused(data):
    """The row may not pass as reliable: either its total exceeds the target, or it was reported below its rule."""
    return bool(REFUSALS & set(_codes(data)))


def _run(tmp_path, data, *extra, raw=None):
    path = tmp_path / "numerical_reliability_matrix_v1.json"
    path.write_text(raw if raw is not None else json.dumps(data), encoding="utf-8")
    # A hang (an accepted extreme value turned into a gigantic integer) must fail, not stall.
    return subprocess.run([sys.executable, str(CHECKER), str(path), *extra], capture_output=True, text=True, timeout=60)


# --- the passing baseline -------------------------------------------------------------------


def test_well_formed_matrix_passes(tmp_path):
    unestimated = _candidate(
        id="q2",
        error_budget=[{"source": "seed dependence", "estimate": None, "dominant": True}],
        total_error=None,
    )
    proc = _run(tmp_path, _matrix(_row(), unestimated))
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "OK" in proc.stdout


# --- required accuracy: every use, the strictest one governs --------------------------------


def test_missing_required_accuracy_fails(tmp_path):
    row = _row()
    del row["required_accuracy"]
    proc = _run(tmp_path, _matrix(row))
    assert proc.returncode == 1
    assert "MISSING_REQUIRED_ACCURACY" in proc.stdout


@pytest.mark.parametrize(
    "acc",
    [
        _acc(kind="percent"),
        _acc(value=0),
        _acc(value=-1.0),
        _acc(value=True),
        _acc(uses=[]),
        _acc(uses=[{"source": "method_capability", "value": 0.02, "basis": "what the solver reaches"}]),
        _acc(uses=[{"source": "display", "value": 0.02, "basis": ""}]),
        _acc(uses=[{"source": "display", "value": 0.02, "basis": "two\nlines"}]),
        _acc(uses=[{"source": "display", "value": 0.02, "basis": "ok", "note": "x"}]),
        _acc(source="display"),
        "0.02",
    ],
)
def test_malformed_required_accuracy_fails(acc):
    assert "INVALID_REQUIRED_ACCURACY" in _codes(_matrix(_row(required_accuracy=acc)))


def test_required_accuracy_is_the_strictest_use():
    uses = [
        {"source": "display", "value": 0.05, "basis": "shown to one decimal"},
        {"source": "downstream_sensitivity", "value": 0.004, "basis": "a threshold decision moves at 0.004"},
    ]
    # Choosing the coarse display requirement while a finer use exists is refused.
    assert "REQUIRED_ACCURACY_NOT_STRICTEST" in _codes(_matrix(_row(required_accuracy=_acc(0.05, uses))))
    # Taking the strictest use makes the same row fail on its total error, as it should.
    assert "TOTAL_ERROR_ABOVE_REQUIRED_ACCURACY" in _codes(_matrix(_row(required_accuracy=_acc(0.004, uses))))


# --- error budget: one dominant source, the largest ------------------------------------------


def test_missing_error_budget_fails():
    row = _row()
    del row["error_budget"]
    assert "MISSING_ERROR_BUDGET" in _codes(_matrix(row))


@pytest.mark.parametrize(
    "budget",
    [
        [],
        [{"source": "grid", "estimate": -0.1, "dominant": True}],
        [{"source": "grid", "dominant": True}],
        [{"source": "grid", "estimate": 0.001, "dominant": "yes"}],
        [{"source": "", "estimate": 0.001, "dominant": True}],
        [{"source": "grid", "estimate": 0.001, "dominant": True, "note": "x"}],
    ],
)
def test_malformed_error_budget_fails(budget):
    assert "INVALID_ERROR_BUDGET" in _codes(_matrix(_row(error_budget=budget)))


def test_exactly_one_dominant_source():
    two = [
        {"source": "grid", "estimate": 0.001, "dominant": True},
        {"source": "order", "estimate": 0.001, "dominant": True},
    ]
    none = [{"source": "grid", "estimate": 0.001, "dominant": False}]
    assert "DOMINANT_SOURCE_COUNT" in _codes(_matrix(_row(error_budget=two)))
    assert "DOMINANT_SOURCE_COUNT" in _codes(_matrix(_row(error_budget=none)))


def test_dominant_must_be_the_largest_source():
    budget = [
        {"source": "integration precision", "estimate": 1e-9, "dominant": True},
        {"source": "basis truncation", "estimate": 4e-3, "dominant": False},
    ]
    assert "DOMINANT_NOT_LARGEST" in _codes(_matrix(_row(error_budget=budget)))


def test_reliable_row_needs_every_error_estimated():
    budget = [
        {"source": "grid", "estimate": 0.001, "dominant": True},
        {"source": "model choice", "estimate": None, "dominant": False},
    ]
    assert "RELIABLE_WITH_UNESTIMATED_ERROR" in _codes(_matrix(_row(error_budget=budget)))


# --- total error and the stop rule -----------------------------------------------------------


def test_stop_rule_uses_the_total_error_not_only_the_dominant_source():
    # Two sources of 0.015 each: the largest is within 0.02, the total is not.
    budget = [
        {"source": "grid", "estimate": 0.015, "dominant": True},
        {"source": "truncation", "estimate": 0.015, "dominant": False},
    ]
    linear = _row(error_budget=budget, total_error={"rule": "linear_sum", "value": 0.03})
    assert "TOTAL_ERROR_ABOVE_REQUIRED_ACCURACY" in _codes(_matrix(linear))
    quad = _row(error_budget=budget, total_error={"rule": "quadrature", "value": 0.0213, "basis": "independent knobs"})
    assert "TOTAL_ERROR_ABOVE_REQUIRED_ACCURACY" in _codes(_matrix(quad))
    # Understating the total below its own rule is refused.
    understated = _row(error_budget=budget, total_error={"rule": "linear_sum", "value": 0.015})
    assert "TOTAL_ERROR_BELOW_ITS_RULE" in _codes(_matrix(understated))


def test_total_within_or_at_target_passes():
    at = _row(error_budget=[{"source": "grid", "estimate": 0.02, "dominant": True}],
              total_error={"rule": "linear_sum", "value": 0.02})
    assert _codes(_matrix(at)) == []
    assert _codes(_matrix(_row())) == []


def test_subdominant_refinement_can_meet_target_with_fixed_dominant_error(tmp_path):
    # The largest contribution is irreducible at this stage. Reducing the smaller
    # numerical contribution still changes the total from above to below the target.
    before = _row(
        required_accuracy=_acc(1.0),
        error_budget=[
            {"source": "irreducible model error", "estimate": 0.8, "dominant": True},
            {"source": "numerical integration", "estimate": 0.4, "dominant": False},
        ],
        total_error={"rule": "linear_sum", "value": 1.2},
    )
    rejected = _run(tmp_path, _matrix(before))
    assert rejected.returncode == 1
    assert "TOTAL_ERROR_ABOVE_REQUIRED_ACCURACY" in rejected.stdout
    assert "next refinement goes to the dominant" not in rejected.stdout

    after = copy.deepcopy(before)
    after["error_budget"][1]["estimate"] = 0.1
    after["total_error"]["value"] = 0.9
    assert after["error_budget"][0] == before["error_budget"][0]
    accepted = _run(tmp_path, _matrix(after))
    assert accepted.returncode == 0
    assert _codes(_matrix(after)) == []


@pytest.mark.parametrize(
    "total",
    [
        {"rule": "quadrature", "value": 0.0071},
        {"rule": "rms", "value": 0.008},
        {"rule": "linear_sum", "value": -1},
        {"rule": "linear_sum", "value": 0.008, "note": "x"},
        {"rule": ["linear_sum"], "value": 0.008},
        "0.008",
    ],
)
def test_malformed_total_error_fails(total):
    assert "INVALID_TOTAL_ERROR" in _codes(_matrix(_row(total_error=total)))


def test_quadrature_with_independence_basis_passes():
    row = _row(total_error={"rule": "quadrature", "value": 0.0071, "basis": "grid and order errors come from independent knobs"})
    assert _codes(_matrix(row)) == []


def test_reliable_row_needs_a_total_error():
    assert "MISSING_TOTAL_ERROR" in _codes(_matrix(_row(total_error=None)))


def test_total_error_cannot_be_formed_from_unestimated_sources():
    row = _candidate(error_budget=[{"source": "seed", "estimate": None, "dominant": True}],
                     total_error={"rule": "linear_sum", "value": 0.0})
    assert "INVALID_TOTAL_ERROR" in _codes(_matrix(row))


def test_candidate_row_may_carry_a_total_above_the_target():
    row = _candidate(error_budget=[{"source": "grid", "estimate": 0.03, "dominant": True}],
                     total_error={"rule": "linear_sum", "value": 0.03})
    assert _codes(_matrix(row)) == []


def test_large_accuracy_margin_warns_without_claiming_wasted_refinement(tmp_path):
    # A direct formula can have a large accuracy margin without a refinement loop.
    tiny = dict(error_budget=[{"source": "direct formula rounding", "estimate": 1e-9, "dominant": True}],
                total_error={"rule": "linear_sum", "value": 1e-9})
    findings, warnings = crm.check(_matrix(_row(**tiny)))
    assert findings == []
    assert [w["code"] for w in warnings] == ["ACCURACY_MARGIN_LARGE"]
    assert "does not establish wasted refinement" in warnings[0]["message"]
    proc = _run(tmp_path, _matrix(_row(**tiny)))
    assert proc.returncode == 0
    assert "WARNING ACCURACY_MARGIN_LARGE" in proc.stdout
    assert "Keep naturally accurate results" in proc.stdout
    # The same measured margin is reported on a non-reliable candidate.
    assert [w["code"] for w in crm.check(_matrix(_candidate(**tiny)))[1]] == ["ACCURACY_MARGIN_LARGE"]
    # Within three orders of the target, or an exactly zero error, is not flagged.
    close = _row(error_budget=[{"source": "grid", "estimate": 1e-4, "dominant": True}],
                 total_error={"rule": "linear_sum", "value": 1e-4})
    zero = _row(error_budget=[{"source": "exact identity", "estimate": 0, "dominant": True}],
                total_error={"rule": "linear_sum", "value": 0})
    assert crm.check(_matrix(close))[1] == []
    assert crm.check(_matrix(zero)) == ([], [])


def test_understated_total_cannot_reverse_the_verdict():
    # A reported total a hair below its rule (inside the rounding allowance) must not let a
    # total that truly exceeds the target pass: the stop rule uses the recomputed value.
    big = 1_000_000_000_000
    row = _row(
        required_accuracy=_acc(999_999_999_999.75),
        error_budget=[{"source": "grid", "estimate": big, "dominant": True}],
        total_error={"rule": "linear_sum", "value": 999_999_999_999.5},
    )
    assert _refused(_matrix(row))


def test_large_integers_keep_their_exact_ordering():
    # 2**53 + 1 rounds to 2**53 as a float; the checker must not let that hide a total above target.
    row = _row(
        required_accuracy=_acc(2**53),
        error_budget=[{"source": "grid", "estimate": 2**53 + 1, "dominant": True}],
        total_error={"rule": "linear_sum", "value": 2**53 + 1},
    )
    assert _refused(_matrix(row))
    # A total reported as 2**53 understates the exact sum by one unit; it is refused exactly.
    understated = dict(row, total_error={"rule": "linear_sum", "value": 2**53})
    assert _refused(_matrix(understated))


def test_mixed_integer_and_decimal_sums_stay_exact(tmp_path):
    # 2**53 + 1 plus 0.0 must not round to 2**53 (in-process and from a JSON file).
    row = _row(
        required_accuracy=_acc(2**53),
        error_budget=[
            {"source": "grid", "estimate": 2**53 + 1, "dominant": True},
            {"source": "order", "estimate": 0.0, "dominant": False},
        ],
        total_error={"rule": "linear_sum", "value": 2**53},
    )
    assert _refused(_matrix(row))
    proc = _run(tmp_path, _matrix(row))
    assert proc.returncode == 1 and any(code in proc.stdout for code in REFUSALS)


def test_decimal_sums_hit_the_target_exactly(tmp_path):
    # 0.1 + 0.2 is exactly 0.3 as written; binary floats would put it above 0.3.
    row = _row(
        required_accuracy=_acc(0.3),
        error_budget=[
            {"source": "grid", "estimate": 0.2, "dominant": True},
            {"source": "order", "estimate": 0.1, "dominant": False},
        ],
        total_error={"rule": "linear_sum", "value": 0.3},
    )
    proc = _run(tmp_path, _matrix(row))
    assert proc.returncode == 0, proc.stdout
    # The same holds for values handed over in-process as Python floats.
    assert _codes(_matrix(row)) == []


def test_written_digits_beyond_binary_precision_are_kept(tmp_path):
    # 0.30000000000000000001 exceeds 0.3 by 1e-20; a binary float would erase the excess.
    row = _row(
        required_accuracy=_acc(0.3),
        error_budget=[{"source": "grid", "estimate": 0.3, "dominant": True}],
        total_error={"rule": "linear_sum", "value": 0.3},
    )
    raw = json.dumps(_matrix(row)).replace('"estimate": 0.3', '"estimate": 0.30000000000000000001')
    raw = raw.replace('"total_error": {"rule": "linear_sum", "value": 0.3}', '"total_error": {"rule": "linear_sum", "value": 0.30000000000000000001}')
    proc = _run(tmp_path, None, raw=raw)
    assert proc.returncode == 1 and "TOTAL_ERROR_ABOVE_REQUIRED_ACCURACY" in proc.stdout, proc.stdout


def test_tiny_addends_are_never_rounded_away():
    # 1 + 1e-300 exceeds a target of 1; no fixed working precision may drop the small addend.
    row = _row(
        required_accuracy=_acc(1),
        error_budget=[
            {"source": "grid", "estimate": 1, "dominant": True},
            {"source": "order", "estimate": 1e-300, "dominant": False},
        ],
        total_error={"rule": "linear_sum", "value": 1},
    )
    assert _refused(_matrix(row))


def test_quadrature_of_tiny_estimates_does_not_underflow():
    # Squares of 1e-300 are compared exactly; a reported total of zero is refused.
    row = _candidate(
        error_budget=[{"source": "grid", "estimate": 1e-300, "dominant": True}],
        total_error={"rule": "quadrature", "value": 0, "basis": "single source"},
    )
    assert "TOTAL_ERROR_BELOW_ITS_RULE" in _codes(_matrix(row))


@pytest.mark.parametrize("value", ["1e-1001", "1e-1000000", "1e301"])
def test_numbers_outside_the_accepted_range_are_refused(tmp_path, value):
    raw = json.dumps(_matrix(_row())).replace('"estimate": 0.001', '"estimate": ' + value)
    proc = _run(tmp_path, None, raw=raw)
    assert proc.returncode == 1 and "INVALID_ERROR_BUDGET" in proc.stdout, proc.stdout


def test_quadrature_of_large_accepted_estimates_does_not_overflow():
    budget = [
        {"source": "grid", "estimate": 1e200, "dominant": True},
        {"source": "order", "estimate": 1e200, "dominant": False},
    ]
    row = _row(
        required_accuracy=_acc(2e200),
        error_budget=budget,
        total_error={"rule": "quadrature", "value": 1.5e200, "basis": "independent knobs"},
    )
    assert _codes(_matrix(row)) == []


@pytest.mark.parametrize("bad", ["two\rlines", "two\u2028lines", "trailing\n"])
def test_one_line_fields_reject_every_line_break(bad):
    assert "DIAGNOSTIC_WITHOUT_BASIS" in _codes(_matrix(_row(invariant_check={"passed": True, "threshold_basis": bad})))


@pytest.mark.parametrize(
    "overrides",
    [
        {"required_accuracy": _acc(10**400)},
        {"error_budget": [{"source": "grid", "estimate": 10**400, "dominant": True}]},
        {"total_error": {"rule": "linear_sum", "value": 10**400}},
    ],
)
def test_oversized_integers_are_findings_not_crashes(overrides):
    assert _codes(_matrix(_row(**overrides)))


@pytest.mark.parametrize("block", ["invariant_check", "method_precondition"])
def test_diagnostic_threshold_needs_a_machine_readable_basis(block):
    without = {"passed": True, "residual": 0, "threshold": 1e-10}
    if block == "method_precondition":
        without.update(tested_setting="converged setting", production_setting="converged setting")
    assert "DIAGNOSTIC_WITHOUT_BASIS" in _codes(_matrix(_row(**{block: without})))
    assert "DIAGNOSTIC_WITHOUT_BASIS" in _codes(_matrix(_row(**{block: "passed"})))
    with_basis = dict(without, threshold_basis="a residual of that size moves the quantity by less than 1e-4")
    assert _codes(_matrix(_row(**{block: with_basis}))) == []


# --- matrix bookkeeping ----------------------------------------------------------------------


@pytest.mark.parametrize("field", ["recorded_value", "recorded_setting"])
def test_only_reliable_rows_carry_recorded_fields(field):
    assert "RECORDED_FIELD_MISMATCH" in _codes(_matrix(_row(**{field: None})))
    assert "RECORDED_FIELD_MISMATCH" in _codes(_matrix(_candidate(**{field: "something"})))


def test_verdict_vocabulary_and_unique_ids():
    assert "INVALID_VERDICT" in _codes(_matrix(_row(verdict="good_enough")))
    assert "DUPLICATE_ID" in _codes(_matrix(_row(), _row()))


@pytest.mark.parametrize("verdict", ["reference_mismatch", "reference_unresolved"])
def test_unconfirmed_reference_verdict_stays_a_candidate(verdict):
    comparison = _comparison(matched=False, computed_value=3, ratio_or_signed_diff=1)
    assert _codes(_matrix(_candidate(verdict=verdict, notes="source precision is limited", reference_match=comparison))) == []
    assert "RECORDED_FIELD_MISMATCH" in _codes(_matrix(_row(verdict=verdict)))


@pytest.mark.parametrize(
    "overrides",
    [
        {"verdict": []},
        {"verdict": {}},
        {"required_accuracy": {"kind": {}, "value": 0.02, "uses": [{"source": [], "value": 0.02, "basis": "x"}]}},
        {"total_error": {"rule": {}, "value": 0.008}},
        {"id": ["q1"]},
    ],
)
def test_unhashable_field_values_are_findings_not_crashes(overrides):
    assert _codes(_matrix(_row(**overrides)))


@pytest.mark.parametrize(
    "mutate",
    [
        lambda d: d.update(total=2),
        lambda d: d.update(total=True),
        lambda d: d.update(reliable=None),
        lambda d: d.pop("total"),
        lambda d: d.pop("not_reliable"),
        lambda d: d.update(not_reliable=["q1"]),
        lambda d: d.update(not_reliable=[1]),
    ],
)
def test_summary_counts_are_required_and_must_match_rows(mutate):
    data = _matrix(_row())
    mutate(data)
    assert "COUNT_MISMATCH" in _codes(data)


@pytest.mark.parametrize(
    "raw",
    [
        "not json",
        "[]",
        '{"matrix": [], "schema_version": 1}',
        '{"schema_version": 2, "matrix": []}',
        '{"schema_version": true, "matrix": []}',
        '{"schema_version": 1, "matrix": {}}',
        '{"schema_version": 1, "matrix": [], "matrix": []}',
        '{"schema_version": 1, "matrix": [{"id": "q", "estimate": NaN}]}',
    ],
)
def test_unjudgeable_input_exits_2(tmp_path, raw):
    proc = _run(tmp_path, None, raw=raw)
    assert proc.returncode == 2, proc.stdout + proc.stderr


@pytest.mark.parametrize(
    "literal",
    ["1e999999999999999999999", "9" * 5000, "0." + "1" * 500],
)
def test_extreme_numeric_literals_are_refused_not_crashed(tmp_path, literal):
    raw = json.dumps(_matrix(_row())).replace('"estimate": 0.001', '"estimate": ' + literal)
    proc = _run(tmp_path, None, "--json", raw=raw)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "Traceback" not in proc.stderr
    assert json.loads(proc.stdout)["result"] == "invalid_input"


@pytest.mark.parametrize(
    "literal",
    [
        "1e1000000",                            # huge exponent: abs() would overflow
        "1e-999999999999999999",                # nonzero far below the range: abs() would underflow to 0
        "1.0000000000000000000000000001e300",   # just above the maximum: abs() would round to 1e300
        "9.9999999999999999999999999999e-301",  # just below the minimum: abs() would round to 1e-300
    ],
)
def test_range_check_is_exact_at_any_decimal_context(tmp_path, literal):
    raw = json.dumps(_matrix(_row())).replace('"estimate": 0.001', '"estimate": ' + literal)
    proc = _run(tmp_path, None, raw=raw)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "Traceback" not in proc.stderr
    assert "INVALID_ERROR_BUDGET" in proc.stdout


@pytest.mark.parametrize(
    "parse,lexeme",
    [
        (crm._parse_int, "1" * 400),
        (crm._parse_float, "0." + "1" * 398),
    ],
)
def test_numeric_literal_length_boundary(parse, lexeme):
    assert len(lexeme) == 400
    parse(lexeme)  # exactly at the limit: accepted
    with pytest.raises(crm.InputError):
        parse(lexeme + "1")  # one character over: refused


def test_json_output_reports_findings(tmp_path):
    row = _row()
    del row["required_accuracy"]
    proc = _run(tmp_path, _matrix(row), "--json")
    assert proc.returncode == 1
    payload = json.loads(proc.stdout)
    assert payload["result"] == "findings"
    assert payload["findings"][0]["code"] == "MISSING_REQUIRED_ACCURACY"


# --- the contract and the checker stay in step -----------------------------------------------


def _strip_line_comments(text: str) -> str:
    """Remove // comments outside JSON strings (the contract example is JSON with comments)."""
    out, in_string, escaped, i = [], False, False, 0
    while i < len(text):
        ch = text[i]
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if text.startswith("//", i):
            while i < len(text) and text[i] != "\n":
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _contract_example():
    contract = CONTRACT.read_text(encoding="utf-8")
    block = re.search(r"```jsonc\n(.*?)\n```", contract, re.S)
    assert block, "contract.md must keep its jsonc example matrix"
    return json.loads(_strip_line_comments(block.group(1)))


def _comparison(**overrides):
    match = {
        "comparison_kind": "source_reproduction", "source_locator": "Table 1, column 2",
        "comparable_regime": "same sample and interval",
        "prescription": {"status": "matched", "evidence": "Eq. 1 evaluated with the terms of Table 1"},
        "fit": {"status": "matched", "evidence": "Table 1 uses the fixed coefficients of Eq. 2"},
        "published_value": 2, "computed_value": 2, "ratio_or_signed_diff": 0,
        "tolerance_or_rule": {"kind": "absolute", "value": 0.01}, "matched": True,
    }
    return dict(match, **overrides)


def test_shared_truncation_is_invisible_to_two_evaluators(tmp_path):
    # Two ways of summing the geometric series agree exactly at each shared endpoint.
    def truncated(n):
        direct = sum(2 ** -k for k in range(1, n + 1))
        assert direct == 1 - 2 ** -n
        return direct

    n = 4
    control = {"production": "n=4", "tested": "n=4", "residual_estimate": 0,
               "evidence": "direct sum and closed finite sum", "error_source": "omitted tail"}
    budget = {"source": "omitted tail", "artificial_boundary": True, "dominant": True, "estimate": 0}
    row = _row(recorded_value=truncated(n), boundary_checks=[control], error_budget=[budget],
               total_error={"rule": "linear_sum", "value": 0}, methods_agree=True, tolerance="exact",
               cross_method=[dict(method=m, value=truncated(n), raw_input_provenance="n=4", execution_independence=m,
                                  input_independence="same raw index", applicability="finite sum",
                                  known_defects="same cutoff", diagnostic_limits="cannot detect tail")
                             for m in ("direct", "closed form")])
    run = _run(tmp_path, _matrix(row), "--json")
    assert run.returncode == 1
    assert "UNTESTED_BOUNDARY" in {f["code"] for f in json.loads(run.stdout)["findings"]}
    assert "UNTESTED_BOUNDARY" in _codes(_matrix(dict(row, boundary_checks=[])))

    control.update(tested="infinite sum", residual_estimate=1 - truncated(n), evidence="geometric series remainder")
    assert "BOUNDARY_BOUND_NOT_BUDGETED" in _codes(_matrix(row))
    budget["estimate"] = row["total_error"]["value"] = control["residual_estimate"]
    assert "TOTAL_ERROR_ABOVE_REQUIRED_ACCURACY" in _codes(_matrix(row))

    n = 8
    row["recorded_value"] = truncated(n)
    for check in row["cross_method"]:
        check.update(value=truncated(n), raw_input_provenance="n=8")
    control.update(production="n=8", residual_estimate=1 - truncated(n))
    budget["estimate"] = row["total_error"]["value"] = control["residual_estimate"]
    assert not _codes(_matrix(row))
    del control["tested"], control["residual_estimate"]
    control["bound"] = 2 ** -n
    assert not _codes(_matrix(row))


@pytest.mark.parametrize("axis,status,kind", [
    ("prescription", "changed", "modified_calculation"), ("fit", "changed", "modified_calculation"),
    ("prescription", "unknown", "conditional_reconstruction"), ("fit", "unknown", "conditional_reconstruction"),
])
def test_agreement_with_changed_or_unknown_source_setup(axis, status, kind):
    comparison = _comparison()
    comparison[axis] = {"status": status, "evidence": "Table 1 settings versus the comparison input"}
    row = _row(recorded_value=2, reference_match=comparison)
    assert "REFERENCE_SETUP_MISMATCH" in _codes(_matrix(row))
    comparison["comparison_kind"] = kind
    assert not _codes(_matrix(row))
    assert "INCOMPLETE_REPRODUCTION_SCOPE" in _codes(dict(_matrix(row), reproduced_together=["q1"]))


def test_no_fit_and_observable_only_comparisons():
    assert not _codes(_matrix(_row(recorded_value=2, reference_match=_comparison(fit={"status": "not_applicable", "evidence": "Eq. 1 has no fitted inputs"}))))
    match = _comparison(comparison_kind="observable_comparison")
    del match["fit"], match["prescription"]
    assert not _codes(_matrix(_row(recorded_value=2, reference_match=match)))
    match["comparison_kind"] = "source_reproduction"
    assert "UNSUPPORTED_REFERENCE_SETUP" in _codes(_matrix(_row(recorded_value=2, reference_match=match)))


def test_equal_sum_cannot_certify_individual_components():
    published, computed = [2, 3], [1, 4]
    scope = ["sum", "first", "second"]
    total = _row(id="sum", recorded_value=sum(computed), reference_match=_comparison(published_value=sum(published), computed_value=sum(computed)))
    assert not _codes(dict(_matrix(total), reproduced_together=["sum"]))
    assert "INCOMPLETE_REPRODUCTION_SCOPE" in _codes(dict(_matrix(total), reproduced_together=scope))
    parts = [_row(id=name, recorded_value=c, reference_match=_comparison(published_value=p, computed_value=c, ratio_or_signed_diff=c-p))
             for name, p, c in zip(scope[1:], published, computed)]
    assert _codes(dict(_matrix(total, *parts), reproduced_together=scope)).count("REFERENCE_OUTSIDE_TOLERANCE") == 2
    for part in parts:
        part["recorded_value"] = part["reference_match"]["computed_value"] = part["reference_match"]["published_value"]
        part["reference_match"]["ratio_or_signed_diff"] = 0
    assert not _codes(dict(_matrix(total, *parts), reproduced_together=scope))
    parts[1]["reference_match"] = None
    assert "INCOMPLETE_REPRODUCTION_SCOPE" in _codes(dict(_matrix(total, *parts), reproduced_together=scope))


def test_reference_decision_binds_input_residual_and_rule(tmp_path):
    def codes(row):
        run = _run(tmp_path, _matrix(row), "--json")
        assert run.returncode == 1
        return {f["code"] for f in json.loads(run.stdout)["findings"]}

    assert "INVALID_REFERENCE_RULE" in codes(_row(recorded_value=1.2, reference_match=_comparison(
        published_value=1, computed_value=1.2, tolerance_or_rule="abs <= 0.01")))
    assert "DIFFERENT_REFERENCE_QUANTITY" in codes(_row(recorded_value=2, reference_match=_comparison(
        published_value=1, computed_value=1.005, ratio_or_signed_diff=0.005)))
    assert "INCORRECT_REFERENCE_RESIDUAL" in codes(_row(recorded_value=2, reference_match=_comparison(ratio_or_signed_diff=None)))
    assert "REFERENCE_WITHIN_TOLERANCE" in codes(_candidate(verdict="reference_mismatch", reference_match=_comparison(matched=False)))
    assert "INCOMPLETE_REFERENCE_MATCH" in codes(_candidate(verdict="reference_mismatch", reference_match=_comparison(
        matched=False, published_value=None, computed_value=None)))
    assert not _codes(_matrix(_candidate(verdict="reference_unresolved", notes="the source omits the input",
                                         reference_match=_comparison(matched=False, computed_value=None, ratio_or_signed_diff=None))))


@pytest.mark.parametrize(("computed", "residual", "matched", "resolved"), [
    ("2", "0", True, False),
    ("2.00002", "0.00002", False, False),
    ("2.00801", "0.00801", False, False),  # The lower edge reaches the inclusive tolerance.
    ("2.00802", "0.00802", False, True),
])
def test_scalar_reference_decision_has_numerical_resolution(computed, residual, matched, resolved):
    match = _comparison(computed_value=computed, ratio_or_signed_diff=residual, matched=matched,
                        tolerance_or_rule={"kind": "absolute", "value": 0.00001})
    row = _row(recorded_value=computed) if matched else _candidate(verdict="reference_mismatch")
    row["reference_match"] = match
    row["error_budget"][0]["artificial_boundary"] = True
    row["boundary_checks"] = [{"production": "extent 5", "tested": "extent 10",
                               "evidence": "evaluated tail sum", "residual_estimate": 0.007,
                               "error_source": "integration grid"}]
    data = _matrix(row)
    if matched:
        data["reproduced_together"] = ["q1"]
    codes = _codes(data)
    assert ("UNRESOLVED_REFERENCE_PRECISION" in codes) == (not resolved)
    assert ("INCOMPLETE_REPRODUCTION_SCOPE" in codes) == (matched and not resolved)
    if not resolved:
        row.update(verdict="reference_unresolved", notes="budget overlaps the tolerance", recorded_value=None,
                   recorded_setting=None)
        match["matched"] = False
        assert not _codes(_matrix(row))


def test_budget_scale_and_reference_denominator_are_independent():
    # e = 0.008 x 10 = 0.08, while L = 0.001 x 100 = 0.1. The upper edge is included.
    match = _comparison(published_value=100, computed_value="100.02", ratio_or_signed_diff="0.02",
                        tolerance_or_rule={"kind": "relative", "value": 0.001})
    accuracy = _acc(kind="relative", relative_scale=10)
    row = _row(reference_match=match, recorded_value="100.02", required_accuracy=accuracy)
    assert not _codes(_matrix(row))
    accuracy["relative_scale"] = 11
    assert "UNRESOLVED_REFERENCE_PRECISION" in _codes(_matrix(row))
    del accuracy["relative_scale"]
    assert "UNRESOLVED_REFERENCE_PRECISION" in _codes(_matrix(row))
    row["reference_match"] = None
    assert not _codes(_matrix(row))


def test_resolved_mismatch_must_budget_the_measured_boundary_error(tmp_path):
    match = _comparison(published_value=4, computed_value=5, ratio_or_signed_diff=1, matched=False,
                        tolerance_or_rule={"kind": "absolute", "value": 0.8})
    source = {"source": "tail", "estimate": 0.04, "dominant": True, "artificial_boundary": True}
    control = {"production": "extent 5", "tested": "extent 10", "residual_estimate": 0.7,
               "evidence": "tail evaluated by integration", "error_source": "tail"}
    row = _candidate(verdict="reference_mismatch", reference_match=match, error_budget=[source],
                     boundary_checks=[control], total_error={"rule": "linear_sum", "value": 0.04})
    data = _matrix(row)
    run = _run(tmp_path, data, "--json")
    assert run.returncode == 1
    assert "BOUNDARY_BOUND_NOT_BUDGETED" in {f["code"] for f in json.loads(run.stdout)["findings"]}
    row["boundary_checks"] = []
    assert "UNTESTED_BOUNDARY" in _codes(data)
    row.update(verdict="reference_unresolved", notes="exterior continuation is untested")
    assert not _codes(data)

    row.update(verdict="reference_mismatch", boundary_checks=[control])
    source["estimate"] = 0.7
    assert "TOTAL_ERROR_BELOW_ITS_RULE" in _codes(data)
    row["total_error"]["value"] = 0.7
    assert "UNRESOLVED_REFERENCE_PRECISION" in _codes(data)
    # A larger difference is resolved even though this candidate cannot be promoted.
    match.update(computed_value=6, ratio_or_signed_diff=2)
    assert not _codes(data)
    # Other candidate verdicts can report a comparison, but a claimed match also needs its control.
    row.update(verdict="unconverged", boundary_checks=[])
    match.update(computed_value=4, ratio_or_signed_diff=0, matched=True)
    assert "UNTESTED_BOUNDARY" in _codes(data)


def test_resolved_scalar_mismatch_requires_an_estimated_error():
    row = _candidate(verdict="reference_mismatch", total_error=None,
                     reference_match=_comparison(computed_value=3, ratio_or_signed_diff=1, matched=False))
    assert "UNRESOLVED_REFERENCE_PRECISION" in _codes(_matrix(row))


@pytest.mark.parametrize(("pub", "comp", "delta"), [
    ("1e-300", "1.1e-300", "1e-301"),
    ("1e300", "-1e300", "-2e300"),
])
def test_exact_scalar_residual_can_extend_outside_operand_range(tmp_path, pub, comp, delta):
    match = _comparison(published_value=pub, computed_value=comp, ratio_or_signed_diff=delta,
                        tolerance_or_rule={"kind": "relative", "value": 2})
    row = _row(recorded_value=comp, reference_match=match,
               error_budget=[{"source": "exact arithmetic", "estimate": 0, "dominant": True}],
               total_error={"rule": "linear_sum", "value": 0})
    assert _run(tmp_path, _matrix(row)).returncode == 0
    match["ratio_or_signed_diff"] = "0"
    assert "INCORRECT_REFERENCE_RESIDUAL" in _codes(_matrix(row))


def test_collective_intent_must_be_explicit_for_comparisons():
    data = _matrix(_row(recorded_value=2, reference_match=_comparison()),
                   _candidate(id="second", verdict="reference_mismatch",
                              reference_match=_comparison(matched=False, computed_value=4, ratio_or_signed_diff=2)))
    assert not _codes(data)
    del data["reproduced_together"]
    assert "INVALID_REPRODUCTION_SCOPE" in _codes(data)
    data["reproduced_together"] = ["q1", "second"]
    assert "INCOMPLETE_REPRODUCTION_SCOPE" in _codes(data)


def test_distinct_boundary_errors_in_one_budget_entry():
    controls = [{"production": setting, "bound": 0.006, "error_source": "integration grid",
                 "evidence": "bound on the indicated omitted part"} for setting in ("left boundary", "right boundary")]
    assert "BOUNDARY_BOUND_NOT_BUDGETED" in _codes(_matrix(_row(boundary_checks=controls)))
    joint = dict(controls[0], production="both omitted regions", evidence="joint bound on both omitted regions")
    assert not _codes(_matrix(_row(boundary_checks=[joint])))


def test_reference_statistic_preserves_nonscalar_comparisons():
    statistic = {"kind": "statistic", "definition": "sum of the squared component differences",
                 "maximum": 2, "statistic": 1, "evidence": "component differences in Table 2"}
    match = _comparison(published_value=[1, 1], computed_value=[1, 2], tolerance_or_rule=statistic,
                        ratio_or_signed_diff=None)
    row = _row(recorded_value=[1, 2], reference_match=match)
    assert not _codes(_matrix(row))
    statistic["maximum"] = 0.5
    assert "REFERENCE_OUTSIDE_TOLERANCE" in _codes(_matrix(row))


def test_statistic_compares_json_booleans_and_numbers_by_type():
    value = {"series": [1, {"retained": False}]}
    match = _comparison(published_value=value, computed_value=value, ratio_or_signed_diff=None,
                        tolerance_or_rule={"kind": "statistic", "definition": "sum of component errors",
                                           "evidence": "component table", "statistic": 0, "maximum": 0})
    row = _row(recorded_value={"series": [1.0, {"retained": False}]}, reference_match=match)
    assert not _codes(_matrix(row))
    row["recorded_value"] = {"series": [True, {"retained": False}]}
    assert "DIFFERENT_REFERENCE_QUANTITY" in _codes(_matrix(row))
    row["recorded_value"] = {"series": [1.0, {"retained": 0}]}
    assert "DIFFERENT_REFERENCE_QUANTITY" in _codes(_matrix(row))


def test_missing_declarations_leave_old_budget_inspectable(tmp_path):
    row = _row()
    del row["boundary_checks"], row["reference_match"]
    assert set(_codes(_matrix(row))) == {"MISSING_BOUNDARY_CHECKS", "MISSING_REFERENCE_MATCH"}
    run = _run(tmp_path, _matrix(row), "--budget-only", "--json")
    assert run.returncode == 0
    assert json.loads(run.stdout)["scope"] == "budget_and_bookkeeping"
    assert not _codes(_matrix(_row()))


def test_contract_example_matrix_satisfies_the_checker():
    data = _contract_example()
    findings, _ = crm.check(data)
    assert findings == [], findings
    rows = data["matrix"]
    assert all("required_accuracy" in r and "error_budget" in r and "total_error" in r for r in rows)
    assert any(len(r["required_accuracy"]["uses"]) > 1 for r in rows)
    assert any(e["estimate"] is None for r in rows for e in r["error_budget"])
    # The example demonstrates a diagnostic threshold stricter than its row's required accuracy,
    # carrying its machine-readable basis.
    diagnostic = [r for r in rows if isinstance(r.get("invariant_check"), dict)]
    assert diagnostic and all(r["invariant_check"].get("threshold_basis") for r in diagnostic)
    assert any(r["invariant_check"]["integer_residual_threshold"] < r["required_accuracy"]["value"] for r in diagnostic)
    # Every cross-method entry of a reliable example row records the contract's mandatory G2 evidence.
    for row in rows:
        if row["verdict"] == "reliable":
            for entry in row["cross_method"]:
                for field in ("method_diversity", "model_family", "execution_independence", "input_independence",
                              "raw_input_provenance", "applicability", "known_defects", "diagnostic_limits"):
                    assert entry.get(field), (row["id"], entry["method"], field)


def test_contract_example_with_g0_removed_fails():
    broken = copy.deepcopy(_contract_example())
    del broken["matrix"][0]["required_accuracy"]
    assert "MISSING_REQUIRED_ACCURACY" in _codes(broken)


def _validation_gate(*controls):
    return dict(negative_controls=list(controls), reference_independent=True, disputed_dof_retained=True,
                production_path=True, reference_provenance="separate reference calculation", covers="production value")


def _acceleration(**change):
    return dict(guarantee_scoped=True, auto_selected_when_cheap=True, unconditional_path="direct",
                fast_path="iteration", precondition="nonzero overlap", failure_mode="zero overlap",
                precondition_validated=_diagnostic(structural_argument="unique solution",
                                                   cross_check="largest affordable case, gap reported separately", **change))


def _diagnostic(**change):
    return dict({"passed": True, "threshold_basis": "larger defects invalidate the transformation",
                 "residual": 0, "threshold": 1e-5, "tested_setting": "converged setting",
                 "production_setting": "converged setting"}, **change)


@pytest.mark.parametrize(("change", "code"), [
    ({"converged": False}, "NOT_CONVERGED"),
    ({"methods_agree": False}, "METHOD_DISAGREEMENT"),
    ({"methods_agree": False, "cross_method": [{"value": 2}, {"value": 3}]}, "METHOD_DISAGREEMENT"),
    ({"invariant_check": _diagnostic(passed=False)}, "DIAGNOSTIC_NOT_PASSED"),
    ({"invariant_check": _diagnostic(integer_residual=0.1, integer_residual_threshold=0.09)}, "DIAGNOSTIC_OUTSIDE_THRESHOLD"),
    ({"regression_anchor": {"reproduced": False}}, "ANCHOR_NOT_REPRODUCED"),
    ({"method_precondition": _diagnostic(residual=1)}, "DIAGNOSTIC_OUTSIDE_THRESHOLD"),
    ({"method_precondition": _diagnostic(tested_setting="coarser")}, "PRODUCTION_SETTING_UNCONFIRMED"),
    ({"method_precondition": _diagnostic(tested_setting="other", production_setting="other")}, "PRODUCTION_SETTING_UNCONFIRMED"),
    ({"heuristic_scoping": _acceleration(passed=False)}, "DIAGNOSTIC_NOT_PASSED"),
    ({"heuristic_scoping": _acceleration(residual=-1)}, "DIAGNOSTIC_OUTSIDE_THRESHOLD"),
    ({"gate_validity": _validation_gate({"variant": "wrong sign", "rejected": False, "margin": 0})}, "NO_REJECTED_CONTROL"),
])
def test_reliability_conflicts_invalidate_only_the_affected_member(tmp_path, change, code):
    first = _row(recorded_value=2, reference_match=_comparison())
    second = dict(first, id="q2", **change)
    data = _matrix(first, second)
    data["reproduced_together"] = ["q1", "q2"]
    result = _run(tmp_path, data, "--json")
    assert result.returncode == 1
    row_error, scope = json.loads(result.stdout)["findings"]
    assert (row_error["id"], row_error["code"]) == ("q2", code)
    assert scope["code"] == "INCOMPLETE_REPRODUCTION_SCOPE"
    assert "q2" in scope["message"] and "q1" not in scope["message"]
    assert not crm.check(data, budget_only=True)[0]
    candidate = _candidate(id="q2", **change)
    assert not _codes(_matrix(first, candidate))


def test_new_calculations_and_internal_baselines():
    prediction = _contract_example()["matrix"][0]
    prediction.update(regression_anchor=None, notes="Extra digits varied in an exploratory test")
    variation = _row(id="q2", regression_anchor={"expected": "2.0", "observed": 2, "reproduced": True})
    data = _matrix(prediction, variation)
    del data["reproduced_together"]
    assert crm.check(data) == ([], [])
    variation["regression_anchor"]["reproduced"] = False
    assert _codes(data) == ["ANCHOR_NOT_REPRODUCED"]


def test_setting_identity_and_diagnostic_resolution(tmp_path):
    setting = {"label": "run", "fingerprint": "c" * 64, "order": 12}
    method = _diagnostic(production_setting=setting, tested_setting=dict(setting, label="verification"),
                         residual="0.00001", threshold=1e-5)
    data = _matrix(_row(recorded_setting=setting, method_precondition=method))
    assert not _codes(data)
    method["tested_setting"]["order"] = 6
    assert _codes(data) == ["PRODUCTION_SETTING_UNCONFIRMED"]
    method["tested_setting"]["order"] = 12
    raw = json.dumps(data).replace('"0.00001"', '0.0000100000000000000000000000000000001')
    assert "DIAGNOSTIC_OUTSIDE_THRESHOLD" in _run(tmp_path, data, raw=raw).stdout
    method.update(passed=False, residual=1)
    assert set(_codes(data)) == {"DIAGNOSTIC_NOT_PASSED", "DIAGNOSTIC_OUTSIDE_THRESHOLD"}


def test_connected_configurations_are_checked_per_series():
    def series(*digests, complete=True, homogeneous=True):
        return dict(unique_fingerprints=list(digests), homogeneous=homogeneous, all_points_fingerprinted=complete)
    a, b = "a" * 64, "sha256:" + "b" * 64
    assert not _codes(_matrix(_row(configuration_provenance=series(a)),
                              _row(id="q2", configuration_provenance=series(b))))
    for record in [series(a, b), series(a, homogeneous=False), series(b, complete=False), series(""), series("bad")]:
        assert _codes(_matrix(_row(configuration_provenance=record))) == ["INCONSISTENT_SERIES"]


def test_known_wrong_variant_and_acceleration_checks_are_conditional():
    control = {"variant": "missing term", "rejected": True, "margin": "2"}
    fast = _acceleration()
    assert not _codes(_matrix(_row(gate_validity=_validation_gate(control), heuristic_scoping=fast)))
    for controls in [[], [dict(control, variant=" ")], [dict(control, rejected="true")], [dict(control, margin=0)]]:
        assert _codes(_matrix(_row(gate_validity=_validation_gate(*controls)))) == ["NO_REJECTED_CONTROL"]
    assert "DIAGNOSTIC_NOT_PASSED" in _codes(_matrix(_row(heuristic_scoping={"precondition_validated": False})))


def test_transcription_review_is_distinct_from_a_numerical_match():
    row = _row(recorded_value=2, reference_match=_comparison())
    data = _matrix(row)
    for text in (None, "  ", []):
        row["notes"] = text
        findings, warnings = crm.check(data)
        assert not findings and [w["code"] for w in warnings] == ["TRANSCRIPTION_REVIEW_NEEDED"]
    for text in ("Input mapping unchecked, no printed example", "Input mapping checked against Example 1"):
        row["notes"] = text
        assert crm.check(data) == ([], [])
    row.pop("notes")
    row["reference_match"]["comparison_kind"] = "observable_comparison"
    assert crm.check(data) == ([], [])


@pytest.mark.parametrize(("limit", "resolved"), [(0.01, False), (0.05, True)])
def test_comparison_resolution_is_separate_from_the_use_budget(limit, resolved):
    row = _row(recorded_value=2, error_budget=[dict(source="integration", estimate=0.016, dominant=True)],
               total_error={"rule": "linear_sum", "value": 0.016},
               reference_match=_comparison(tolerance_or_rule={"kind": "absolute", "value": limit}))
    data = _matrix(row)
    assert not crm.check(data, budget_only=True)[0]
    assert (not _codes(data)) == resolved


@pytest.mark.parametrize(("field", "value", "code"), [
    ("mirage", True, "REFINEMENT_MIRAGE"),
    ("refinement", [dict(setting=1, value=2)], "NO_REFINEMENT_COMPARISON"),
    ("refinement", [dict(setting="same", value=2)] * 2, "NO_REFINEMENT_COMPARISON"),
    ("cross_method", [], "NO_METHOD_COMPARISON"),
    ("heuristic_scoping", dict(_acceleration(), unconditional_path=""), "UNSUPPORTED_FAST_PATH"),
    ("gate_validity", dict(_validation_gate(dict(variant="sign", rejected=True, margin=3)),
                           production_path=False), "INVALID_VALIDATION_GATE"),
])
def test_declared_checks_must_contain_the_comparison(field, value, code):
    row = _contract_example()["matrix"][0]
    row[field] = value
    assert code in _codes(_matrix(row))


def test_repeated_method_name_is_not_a_repeated_record():
    row = _contract_example()["matrix"][0]
    left, right = row["cross_method"]
    right["method"] = left["method"]
    data = _matrix(row)
    assert not _codes(data)
    right["raw_input_provenance"] = " "
    assert "NO_METHOD_COMPARISON" in _codes(data)
    row["cross_method"] = [left, left.copy()]
    assert "NO_METHOD_COMPARISON" in _codes(data)


@pytest.mark.parametrize("field", ["refinement", "converged", "cross_method", "methods_agree", "tolerance", "recorded_value", "recorded_setting"])
def test_missing_declared_evidence(field):
    row = _contract_example()["matrix"][0]
    row[field] = ""
    assert _codes(_matrix(row))
    del row[field]
    assert _codes(_matrix(row))


def test_coverage_and_acceptance_have_different_scopes(tmp_path):
    rejected = _candidate(id="alternate")
    only_candidates = _matrix(_candidate(id="primary"), rejected)
    run = _run(tmp_path, only_candidates, "--json")
    assert run.returncode == 0
    result = json.loads(run.stdout)
    assert result["scope"] == "matrix_contract"
    assert result["coverage"] == {
        "total": 2, "declared_reliable": 0, "required_ids": None,
        "not_reliable": [{"id": name, "verdict": "unconverged"} for name in ("primary", "alternate")],
    }
    out = _run(tmp_path, only_candidates).stdout
    assert "0/2" in out and "alternate" in out and "unconverged" in out
    primary = dict(_contract_example()["matrix"][0], id="primary")
    mixed = _matrix(primary, rejected)
    for names, rc in [(("primary",), 0), (("primary", "alternate"), 1), (("absent",), 1)]:
        run = _run(tmp_path, mixed, "--json", "--require-reliable", *names)
        assert run.returncode == rc, run.stdout
        result = json.loads(run.stdout)
        assert result["scope"] == "required_results" and result["coverage"]["required_ids"] == list(names)
        assert result["coverage"]["declared_reliable"] == 1
        if rc:
            assert result["findings"][0]["id"] == names[-1]
    assert _run(tmp_path, mixed, "--budget-only", "--require-reliable", "primary").returncode == 2
    for first, last in [("primary", "alternate"), ("alternate", "primary")]:
        run = _run(tmp_path, mixed, "--require-reliable", first, "--require-reliable", last)
        assert run.returncode == 1 and "REQUIRED_RESULT_UNAVAILABLE [alternate]" in run.stdout
    assert _run(tmp_path, only_candidates, "--require-reliable", "primary").returncode == 1
    assert _run(tmp_path, _matrix(_row()), "--require-reliable", "q1").returncode == 1
    assert _run(tmp_path, _matrix(primary, primary), "--require-reliable", "primary").returncode == 1


def test_a_display_label_cannot_supply_an_execution_or_mask_disagreement():
    row = _contract_example()["matrix"][0]
    left, right = row["cross_method"]
    row["cross_method"] = [left, dict(left, display="alternate")]
    assert "NO_METHOD_COMPARISON" in _codes(_matrix(row))
    row["cross_method"] = [left, right]
    row["recorded_value"] = "1"
    left["value"], right["value"] = "1", "3"
    assert "METHOD_DISAGREEMENT" in _codes(_matrix(row))
    right["value"] = "1.02"
    assert "METHOD_DISAGREEMENT" in _codes(_matrix(row))
    row["tolerance"] = "abs ≤ 0.02"
    assert not _codes(_matrix(row))
    row["recorded_value"] = "3"
    assert "METHOD_DISAGREEMENT" in _codes(_matrix(row))
    row["recorded_value"] = "1"
    for value in ("NaN", "-Inf", "Infinity", "1e-301", 1e301):
        right["value"] = value
        assert "INVALID_METHOD_COMPARISON" in _codes(_matrix(row))
    right["value"] = "1"
    row["tolerance"] = "abs < NaN"
    assert "INVALID_METHOD_COMPARISON" in _codes(_matrix(row))


def test_reconstruct_inputs_from_definition_before_relying_on_the_solver():
    from decimal import Decimal, localcontext

    # Three equally spaced samples on a closed unit interval, in percent.
    expected = [(0, 0), (1, 50), (2, 100)]

    def generate(divisor):
        return [(i, Decimal(i) * 100 / divisor) for i in range(3)]

    assert generate(2) == expected
    wrong = generate(4)
    with localcontext() as context:
        context.prec *= 2
        assert generate(4) == wrong  # Higher precision repeats the wrong endpoint.
    cases = {"endpoint": wrong, "coverage": expected[::2], "index": [(i, 100 - x) for i, x in expected],
             "units": [(i, x / 100) for i, x in expected]}
    controls = [dict(variant=name, rejected=rows != expected, margin=int(rows != expected))
                for name, rows in cases.items()]
    assert not _codes(_matrix(_row(gate_validity=_validation_gate(*controls))))
    # Endpoint and coverage checks alone miss a reversal of the assignment.
    missed = dict(controls[2], rejected=False, margin=0)
    for items in ([controls[0], missed], [missed, controls[0]]):
        assert _codes(_matrix(_row(gate_validity=_validation_gate(*items)))) == ["NO_REJECTED_CONTROL"]


def test_rank_and_symmetry_do_not_certify_elimination():
    from fractions import Fraction

    # Identical equations leave a null direction. A diagonal shift removes it
    # by changing the equations. A constraint would need independent support.
    shift = Fraction(1, 8)
    assert (1 + shift) ** 2 - 1 > 0
    x = 2 / (2 + shift)
    assert (2 + shift) * x == 2 and 2 * x != 2
    # In a symmetric, full-rank pair, eliminate with and without a row swap.
    small = Fraction.from_float(sys.float_info.epsilon) / 8
    equations = [(small, 1, small + 1), (1, 1, 2)]
    assert small - 1 != 0

    def original_residual(rows):
        (a, b, c), (d, e, f) = [map(float, row) for row in rows]
        y = (f - d / a * c) / (e - d / a * b)
        x = (c - b * y) / a
        return max(abs(u * Fraction(x) + v * Fraction(y) - w) for u, v, w in equations)

    assert original_residual(equations[::-1]) == 0 < original_residual(equations)


def test_a_local_replay_and_a_global_error_do_not_bound_an_individual_target():
    from fractions import Fraction as F

    # The same observed prefix admits tails of either sign.
    prefix = sum(F(1, 2 ** k) for k in range(1, 4))
    assert prefix == 1 - F(1, 8)
    assert prefix - F(1, 8) < prefix < prefix + F(1, 8)
    # Changing the equation or its output conversion can give the same error.
    def errors(target, conversion, steps):
        finite = target * prefix
        evaluated = target * (1 - F(1, 2 ** steps))
        terms = (target - 1, finite - target, evaluated - finite, (conversion - 1) * evaluated)
        assert sum(terms) == conversion * evaluated - 1
        return terms

    assert errors(1, 1, 3) == (0, -F(1, 8), 0, 0)
    assert errors(1, 1, 2)[2] != 0
    a, b = errors(2, 1, 3), errors(1, 2, 3)
    assert sum(a) == sum(b) and a != b
    limit = F(1, 400)
    deviation = F(1, 250)
    assert round(1 + deviation, 2) == 1
    assert deviation ** 2 / 4 < limit ** 2 < deviation ** 2  # One miss among four.
