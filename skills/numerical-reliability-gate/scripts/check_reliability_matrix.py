#!/usr/bin/env python3
"""Check a numerical_reliability_matrix_v1.json against the machine-readable rules of its contract.

Why this checker exists: an executing agent's default drift is to keep refining a
number long after it is accurate enough for its use, or to hold a correct result
back behind a check far stricter than anything the result is used for. The gate's
G0 rule fixes the stopping point before any refinement: every gated quantity
records the accuracy its use requires, and an error budget naming the dominant
error source and the total error combined by a stated rule. This script checks
that those records exist, are well formed, and are consistent with the verdict: a
quantity is foldable (`reliable`) only when its total error is at or below the
strictest accuracy its uses require.

It also checks the matrix bookkeeping the contract states (verdict vocabulary,
unique ids, the summary counts, and that only `reliable` rows carry a recorded
value), shared boundary controls, the declared basis for source comparisons, and
coverage of collective reproduction claims. Scientific assessment of the evidence
stays with the gate and its reviewers.

A total error far below the required accuracy (more than three orders of
magnitude) is reported as a non-blocking accuracy-margin warning. The margin
does not establish that refinement occurred or wasted work; naturally accurate
results need not be made less accurate. Warnings never change the exit status.

Exit status: 0 no findings; 1 findings; 2 the file is unreadable, is not one
unambiguous JSON object, or is not a version-1 matrix.
"""

from __future__ import annotations

import argparse
import decimal
import json
import sys
from decimal import Decimal
from fractions import Fraction
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1

VERDICTS = frozenset(
    {
        "reliable",
        "mirage",
        "unconverged",
        "method_disagreement",
        "fragile_method",
        "anchor_failed",
        "degenerate",
        "stale_artifact",
        "heterogeneous_series",
        "precondition_violated",
        "reference_mismatch",
        "reference_unresolved",
        "circular_validation",
        "overclaimed_heuristic",
    }
)
ACCURACY_KINDS = frozenset({"absolute", "relative"})
ACCURACY_SOURCES = frozenset({"display", "downstream_sensitivity", "comparison_uncertainty"})
TOTAL_ERROR_RULES = frozenset({"linear_sum", "quadrature"})

# A total error this many times smaller than the required accuracy is reported
# as a large accuracy margin, without inferring how much work produced it.
ACCURACY_MARGIN_FACTOR = 1000


class InputError(Exception):
    """The input cannot be judged at all (exit status 2)."""


def _reject_constant(name: str) -> Any:
    raise InputError(f"non-finite JSON constant {name} is not allowed")


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise InputError(f"duplicate JSON object key {key!r}")
        out[key] = value
    return out


# A numeric literal longer than this is refused before it is converted: every value the
# checker accepts (magnitude 1e-300..1e300) fits in far fewer characters, and refusing early
# keeps an extreme exponent or digit count from crashing the conversion.
_MAX_NUMBER_CHARS = 400


def _parse_int(lexeme: str) -> int:
    if len(lexeme) > _MAX_NUMBER_CHARS:
        raise InputError(f"numeric literal of {len(lexeme)} characters exceeds the {_MAX_NUMBER_CHARS}-character limit")
    return int(lexeme)


def _parse_float(lexeme: str) -> Decimal:
    if len(lexeme) > _MAX_NUMBER_CHARS:
        raise InputError(f"numeric literal of {len(lexeme)} characters exceeds the {_MAX_NUMBER_CHARS}-character limit")
    try:
        return Decimal(lexeme)
    except decimal.InvalidOperation as exc:
        raise InputError(f"numeric literal {lexeme[:40]!r} cannot be represented") from exc


def _show(value: Fraction) -> str:
    """Six significant digits of an exact rational, rounded up, for diagnostics."""
    with decimal.localcontext() as ctx:
        ctx.prec = 6
        ctx.rounding = decimal.ROUND_CEILING
        return f"{Decimal(value.numerator) / Decimal(value.denominator):.6g}"


def load_matrix(path: Path) -> dict[str, Any]:
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise InputError(f"cannot read {path}: {exc}") from exc
    try:
        # Non-integer numbers are read as exact decimals, so sums of the values written in the
        # file are exact (no binary rounding).
        data = json.loads(text, object_pairs_hook=_unique_object, parse_constant=_reject_constant,
                          parse_float=_parse_float, parse_int=_parse_int)
    except json.JSONDecodeError as exc:
        raise InputError(f"{path} is not valid JSON: {exc}") from exc
    except (ValueError, OverflowError, decimal.InvalidOperation) as exc:
        raise InputError(f"{path} holds a number that cannot be read: {exc}") from exc
    if not isinstance(data, dict):
        raise InputError("the matrix file must hold one JSON object")
    keys = list(data)
    if not keys or keys[0] != "schema_version":
        raise InputError("`schema_version` must be the first field")
    version = data["schema_version"]
    if isinstance(version, bool) or version != SCHEMA_VERSION:
        raise InputError(f"`schema_version` must be {SCHEMA_VERSION} (got {version!r})")
    if not isinstance(data.get("matrix"), list):
        raise InputError("`matrix` must be a list of rows")
    return data


# Accepted numbers: zero, or a magnitude between 1e-300 and 1e300. Inside that range every
# comparison below is exact: each value is converted to an exact rational, linear sums are
# exact rational sums, and quadrature totals are compared through their squares (no square
# root, no rounding). Values outside the range are refused as malformed rather than rounded.
_MAX_MAGNITUDE = Decimal("1e300")
_MIN_MAGNITUDE = Decimal("1e-300")


def _dec(value: Any) -> Decimal:
    """The exact decimal a JSON number denotes (a Python float maps to its shortest repr)."""
    if isinstance(value, Decimal):
        return value
    if isinstance(value, int):
        return Decimal(value)
    return Decimal(repr(value))


def _q(value: Any) -> Fraction:
    """The exact rational a JSON number denotes."""
    return Fraction(_dec(value))


def _is_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        return False
    number = _dec(value)
    if not number.is_finite():
        return False
    # copy_abs() is exact and ignores the decimal context; abs() would round to the context
    # precision, overflow on a huge exponent, or underflow a tiny value to zero.
    size = number.copy_abs()
    return size.is_zero() or _MIN_MAGNITUDE <= size <= _MAX_MAGNITUDE


def _in(value: Any, allowed: frozenset[str]) -> bool:
    """Membership test that never raises on unhashable JSON values (lists, objects)."""
    return isinstance(value, str) and value in allowed


def _is_count(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _is_text(value: Any) -> bool:
    """A non-empty single line: no line-boundary character of any kind (LF, CR, U+2028, ...)."""
    return isinstance(value, str) and value.strip() != "" and value.splitlines() == [value]


def _check_required_accuracy(row_id: str, row: dict[str, Any], findings: list[dict[str, str]]) -> dict[str, Any] | None:
    acc = row.get("required_accuracy")
    if acc is None:
        findings.append(_finding(row_id, "MISSING_REQUIRED_ACCURACY",
                                 "`required_accuracy` is required on every row: state the accuracy the quantity's uses require before any refinement"))
        return None
    problems = []
    if not isinstance(acc, dict):
        findings.append(_finding(row_id, "INVALID_REQUIRED_ACCURACY", "must be an object"))
        return None
    if not _in(acc.get("kind"), ACCURACY_KINDS):
        problems.append(f"`kind` must be one of {sorted(ACCURACY_KINDS)}")
    if not _is_number(acc.get("value")) or _dec(acc.get("value")) <= 0:
        problems.append("`value` must be a finite positive number")
    if "relative_scale" in acc:
        scale = acc["relative_scale"]
        if acc.get("kind") != "relative" or not _is_number(scale) or _dec(scale) <= 0:
            problems.append("`relative_scale` must be positive and applies only to relative budgets")
    extra = set(acc) - {"kind", "value", "uses", "relative_scale"}
    if extra:
        problems.append(f"unknown field(s) {sorted(extra)}")
    uses = acc.get("uses")
    use_values = []
    if not isinstance(uses, list) or not uses:
        problems.append("`uses` must be a non-empty list of every use the quantity serves")
    else:
        for index, use in enumerate(uses):
            where = f"use {index}"
            if not isinstance(use, dict):
                problems.append(f"{where} must be an object")
                continue
            if not _in(use.get("source"), ACCURACY_SOURCES):
                problems.append(f"{where}: `source` must be one of {sorted(ACCURACY_SOURCES)} (what the method can achieve is never a source)")
            if not _is_number(use.get("value")) or _dec(use.get("value")) <= 0:
                problems.append(f"{where}: `value` must be a finite positive number")
            else:
                use_values.append(_dec(use["value"]))
            if not _is_text(use.get("basis")):
                problems.append(f"{where}: `basis` must be a non-empty one-line string")
            extra = set(use) - {"source", "value", "basis"}
            if extra:
                problems.append(f"{where}: unknown field(s) {sorted(extra)}")
    if problems:
        findings.append(_finding(row_id, "INVALID_REQUIRED_ACCURACY", "; ".join(problems)))
        return None
    if _dec(acc["value"]) != min(use_values):
        findings.append(_finding(row_id, "REQUIRED_ACCURACY_NOT_STRICTEST",
                                 f"`required_accuracy.value` {acc['value']} must equal the strictest use ({min(use_values)})"))
        return None
    return acc


def _check_error_budget(row_id: str, row: dict[str, Any], findings: list[dict[str, str]]) -> list[dict[str, Any]] | None:
    budget = row.get("error_budget")
    if budget is None:
        findings.append(_finding(row_id, "MISSING_ERROR_BUDGET",
                                 "`error_budget` is required on every row: list the error sources with estimated sizes and name the dominant one"))
        return None
    if not isinstance(budget, list) or not budget:
        findings.append(_finding(row_id, "INVALID_ERROR_BUDGET", "`error_budget` must be a non-empty list"))
        return None
    problems = []
    for index, entry in enumerate(budget):
        where = f"entry {index}"
        if not isinstance(entry, dict):
            problems.append(f"{where} must be an object")
            continue
        if not _is_text(entry.get("source")):
            problems.append(f"{where}: `source` must be a non-empty one-line string")
        estimate = entry.get("estimate", "missing")
        if estimate is not None and (not _is_number(estimate) or _dec(estimate) < 0):
            problems.append(f"{where}: `estimate` must be a finite non-negative number or null")
        if not isinstance(entry.get("dominant"), bool):
            problems.append(f"{where}: `dominant` must be true or false")
        if "artificial_boundary" in entry and not isinstance(entry["artificial_boundary"], bool):
            problems.append(f"{where}: artificial_boundary must be true or false")
        extra = set(entry) - {"source", "estimate", "dominant", "artificial_boundary"}
        if extra:
            problems.append(f"{where}: unknown field(s) {sorted(extra)}")
    if problems:
        findings.append(_finding(row_id, "INVALID_ERROR_BUDGET", "; ".join(problems)))
        return None
    dominant = [entry for entry in budget if entry["dominant"]]
    if len(dominant) != 1:
        findings.append(_finding(row_id, "DOMINANT_SOURCE_COUNT",
                                 f"exactly one `error_budget` entry must be marked dominant (found {len(dominant)})"))
        return None
    top = None if dominant[0]["estimate"] is None else _dec(dominant[0]["estimate"])
    if top is not None:
        larger = [entry["source"] for entry in budget
                  if not entry["dominant"] and entry["estimate"] is not None and _dec(entry["estimate"]) > top]
        if larger:
            findings.append(_finding(row_id, "DOMINANT_NOT_LARGEST",
                                     f"the source marked dominant is smaller than {larger}; label the largest contribution accurately"))
            return None
    return budget


def _check_total_error(row_id: str, row: dict[str, Any], budget: list[dict[str, Any]], reliable: bool,
                       findings: list[dict[str, str]]) -> Fraction | None:
    total = row.get("total_error")
    if total is None:
        if reliable:
            findings.append(_finding(row_id, "MISSING_TOTAL_ERROR",
                                     "a `reliable` row needs `total_error`: the error sources combined by a stated rule"))
        return None
    problems = []
    if not isinstance(total, dict):
        findings.append(_finding(row_id, "INVALID_TOTAL_ERROR", "`total_error` must be an object or null"))
        return None
    rule = total.get("rule")
    if not _in(rule, TOTAL_ERROR_RULES):
        problems.append(f"`rule` must be one of {sorted(TOTAL_ERROR_RULES)}")
    if not _is_number(total.get("value")) or _dec(total.get("value")) < 0:
        problems.append("`value` must be a finite non-negative number")
    if rule == "quadrature" and not _is_text(total.get("basis")):
        problems.append("a quadrature sum needs a one-line `basis` stating why the sources are independent")
    extra = set(total) - {"rule", "value", "basis"}
    if extra:
        problems.append(f"unknown field(s) {sorted(extra)}")
    if problems:
        findings.append(_finding(row_id, "INVALID_TOTAL_ERROR", "; ".join(problems)))
        return None
    estimates = [entry["estimate"] for entry in budget]
    if any(e is None for e in estimates):
        findings.append(_finding(row_id, "INVALID_TOTAL_ERROR",
                                 "a total error cannot be formed while a source is unestimated; set `total_error` to null"))
        return None
    # Exact rational arithmetic. A linear total is compared with the exact sum; a quadrature
    # total is compared through squares, so no square root is ever rounded.
    values = [_q(e) for e in estimates]
    reported = _q(total["value"])
    if rule == "linear_sum":
        combined = sum(values, Fraction(0))
        understated = reported < combined
    else:
        combined_sq = sum((v * v for v in values), Fraction(0))
        understated = reported * reported < combined_sq
    if understated:
        findings.append(_finding(row_id, "TOTAL_ERROR_BELOW_ITS_RULE",
                                 f"`total_error.value` {total['value']} is smaller than the {rule} of the estimates"))
        return None
    # The reported total is never below its rule, so it is the value the stop rule uses.
    return reported


def _finding(row_id: str, code: str, message: str) -> dict[str, str]:
    return {"id": row_id, "code": code, "message": message}


def _check_boundaries(row: dict[str, Any], row_id: str, findings: list[dict[str, str]]) -> None:
    checks = row.get("boundary_checks")
    if not isinstance(checks, list):
        findings.append(_finding(row_id, "MISSING_BOUNDARY_CHECKS",
                                 "list the artificial boundaries and exterior prescriptions affecting this quantity; use [] if none"))
        return
    budget = row.get("error_budget")
    sources = [item.get("source") for item in budget if isinstance(item, dict)] if isinstance(budget, list) else []
    covered = [item.get("error_source") for item in checks if isinstance(item, dict)]
    for entry in budget if isinstance(budget, list) else []:
        if isinstance(entry, dict) and entry.get("artificial_boundary") is True and entry.get("source") not in covered:
            findings.append(_finding(row_id, "UNTESTED_BOUNDARY", "a declared artificial-boundary error source has no control"))
    totals: dict[str, Fraction] = {}
    for index, item in enumerate(checks):
        valid = isinstance(item, dict) and all(_is_text(item.get(k)) for k in ("production", "evidence", "error_source"))
        if valid:
            # A bound may be proved at the production setting. A comparison must change or remove it.
            varied = (_is_text(item.get("tested")) and item["tested"].strip() != item["production"].strip()
                      and _is_number(item.get("residual_estimate")) and _dec(item["residual_estimate"]) >= 0)
            bounded = _is_number(item.get("bound")) and _dec(item["bound"]) >= 0
            valid = ((varied and "bound" not in item) or (bounded and "tested" not in item and "residual_estimate" not in item)) and item["error_source"] in sources
        if not valid:
            findings.append(_finding(row_id, "UNTESTED_BOUNDARY",
                                     f"boundary_checks[{index}] needs a changed setting or independent error bound, its evidence and a G0 error source"))
        else:
            contribution = item["bound"] if "bound" in item else item["residual_estimate"]
            source = item["error_source"]
            totals[source] = totals.get(source, Fraction(0)) + _q(contribution)
    for source, total in totals.items():
        entries = [e for e in budget if isinstance(e, dict) and e.get("source") == source]
        if len(entries) != 1 or not _is_number(entries[0].get("estimate")) or _q(entries[0]["estimate"]) < total:
            findings.append(_finding(row_id, "BOUNDARY_BOUND_NOT_BUDGETED",
                                     f"{source}: one budget entry must cover the sum of its separate boundary errors"))


def _reference_decimal(value: Any, max_chars: int = _MAX_NUMBER_CHARS) -> Decimal | None:
    """Preserve the precision of scalar values written as numbers or decimal strings."""
    if isinstance(value, str):
        if len(value) > max_chars:
            return None
        try:
            value = Decimal(value)
        except decimal.InvalidOperation:
            return None
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        return None
    number = _dec(value)
    return number if number.is_finite() else None


def _reference_number(value: Any) -> Fraction | None:
    number = _reference_decimal(value)
    if number is None or not _is_number(number):
        return None
    return Fraction(0) if number.is_zero() else Fraction(number)


def _same_residual(value: Any, residual: Fraction) -> bool:
    # Both operands were finite decimals. Their difference is also a terminating
    # decimal, but can be smaller, larger or longer than either accepted operand.
    # For denominator d = 2^a 5^b, at most d.bit_length() digits suffice to
    # extend the numerator to the common power-of-ten denominator.
    digits = len(str(abs(residual.numerator))) + residual.denominator.bit_length()
    with decimal.localcontext() as ctx:
        ctx.prec = digits
        expected = Decimal(residual.numerator) / Decimal(residual.denominator)
    written = _reference_decimal(value, max(_MAX_NUMBER_CHARS, digits + 16))
    return written is not None and written == expected


def _same_json_value(left: Any, right: Any) -> bool:
    # JSON numbers may compare across numeric representations, while booleans
    # remain distinct even inside arrays and objects.
    if isinstance(left, bool) or isinstance(right, bool):
        return left is right
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_same_json_value(a, b) for a, b in zip(left, right))
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(_same_json_value(left[k], right[k]) for k in left)
    return left == right


def _check_reference_resolution(row: dict[str, Any], row_id: str, distance: Fraction, limit: Fraction,
                                findings: list[dict[str, str]]) -> None:
    accuracy, total = row.get("required_accuracy"), row.get("total_error")
    if not isinstance(accuracy, dict) or not isinstance(total, dict) or not _is_number(total.get("value")):
        findings.append(_finding(row_id, "UNRESOLVED_REFERENCE_PRECISION",
                                 "supply the production numerical error to resolve a scalar reference comparison"))
        return
    error = _q(total["value"])
    if accuracy.get("kind") == "relative":
        scale = accuracy.get("relative_scale")
        if not _is_number(scale) or _dec(scale) <= 0:
            findings.append(_finding(row_id, "UNRESOLVED_REFERENCE_PRECISION",
                                     "record the positive relative_scale used to normalize the production error"))
            return
        error *= _q(scale)
    # A mismatch must remain strictly outside the inclusive acceptance tolerance.
    resolved = distance + error <= limit if distance <= limit else distance - error > limit
    if not resolved:
        findings.append(_finding(row_id, "UNRESOLVED_REFERENCE_PRECISION",
                                 "the G0 numerical error can change the scalar decision; record reference_unresolved "
                                 "or supply a separately justified quantitative rule"))


def _reference_decision(match: dict[str, Any], row: dict[str, Any], row_id: str, findings: list[dict[str, str]]) -> None:
    rule = match.get("tolerance_or_rule")
    mismatch = row.get("verdict") == "reference_mismatch"
    unresolved = row.get("verdict") == "reference_unresolved"
    decided = match.get("matched") is True or mismatch
    if unresolved and not _is_text(row.get("notes")):
        findings.append(_finding(row_id, "UNEXPLAINED_REFERENCE_LIMIT", "identify the unavailable input, precision or comparability limit"))
    if not isinstance(rule, dict):
        findings.append(_finding(row_id, "INVALID_REFERENCE_RULE", "supply a quantitative rule for this comparison"))
        return
    kind = rule.get("kind")
    pub, comp = match.get("published_value"), match.get("computed_value")
    if decided and (pub is None or comp is None):
        findings.append(_finding(row_id, "INCOMPLETE_REFERENCE_MATCH", "a resolved comparison requires both published and computed values"))
        return
    if _in(kind, ACCURACY_KINDS):
        if not _is_number(rule.get("value")) or _dec(rule["value"]) < 0:
            findings.append(_finding(row_id, "INVALID_REFERENCE_RULE", "a scalar rule needs a non-negative tolerance"))
            return
        p, c = _reference_number(pub), _reference_number(comp)
        if p is None or c is None:
            if match.get("ratio_or_signed_diff") is not None:
                findings.append(_finding(row_id, "INCORRECT_REFERENCE_RESIDUAL", "an unavailable scalar input leaves its residual unknown"))
            if decided:
                findings.append(_finding(row_id, "INVALID_REFERENCE_RULE", "a resolved scalar comparison needs numeric inputs and a defined tolerance"))
            return
        residual = c - p
        if not _same_residual(match.get("ratio_or_signed_diff"), residual):
            findings.append(_finding(row_id, "INCORRECT_REFERENCE_RESIDUAL", "supply the signed computed minus published difference for these scalar values"))
        if kind == "relative" and p == 0:
            if decided:
                findings.append(_finding(row_id, "INVALID_REFERENCE_RULE", "a relative comparison requires a nonzero reference"))
            return
        limit = _q(rule["value"]) * (abs(p) if kind == "relative" else 1)
        distance = abs(residual)
        within = distance <= limit
        if (match.get("matched") is True and within) or (mismatch and not within):
            _check_reference_resolution(row, row_id, distance, limit, findings)
    elif kind == "statistic":
        if not all(_is_text(rule.get(k)) for k in ("definition", "evidence")) or not _is_number(rule.get("maximum")):
            findings.append(_finding(row_id, "INVALID_REFERENCE_RULE", "state the statistic, its evidence, and its numerical acceptance limit"))
            return
        if not _is_number(rule.get("statistic")):
            if decided:
                findings.append(_finding(row_id, "INVALID_REFERENCE_RULE", "a resolved comparison requires the computed statistic"))
            return
        within = _q(rule["statistic"]) <= _q(rule["maximum"])
    else:
        findings.append(_finding(row_id, "INVALID_REFERENCE_RULE", "rule kind must be absolute, relative, or statistic"))
        return
    if match.get("matched") is True and not within:
        findings.append(_finding(row_id, "REFERENCE_OUTSIDE_TOLERANCE", "the comparison fails the declared rule"))
    if mismatch and within:
        findings.append(_finding(row_id, "REFERENCE_WITHIN_TOLERANCE", "the declared rule does not establish a discrepancy"))


def _check_reference(row: dict[str, Any], row_id: str, findings: list[dict[str, str]]) -> None:
    match = row.get("reference_match")
    reliable = row.get("verdict") == "reliable"
    unresolved = row.get("verdict") in ("reference_unresolved", "reference_mismatch")
    if match is None:
        if unresolved:
            findings.append(_finding(row_id, "MISSING_REFERENCE_MATCH", "a reference verdict needs its comparison record"))
        elif reliable and "reference_match" not in row:
            findings.append(_finding(row_id, "MISSING_REFERENCE_MATCH", "state the published comparison, or null for no such claim"))
        return
    if not isinstance(match, dict):
        findings.append(_finding(row_id, "INVALID_REFERENCE_MATCH", "reference_match must be an object or null"))
        return
    kind = match.get("comparison_kind")
    if not _in(kind, frozenset({"source_reproduction", "conditional_reconstruction", "modified_calculation", "observable_comparison"})):
        findings.append(_finding(row_id, "INVALID_COMPARISON_KIND", "record which comparison with the published source was made"))
        return
    if not isinstance(match.get("matched"), bool) or (reliable and not match["matched"]) or (unresolved and match["matched"]):
        findings.append(_finding(row_id, "UNCONFIRMED_REFERENCE_MATCH", "a reliable external-match claim requires a resolved match"))
    _reference_decision(match, row, row_id, findings)
    if not all(_is_text(match.get(k)) for k in ("source_locator", "comparable_regime")):
        findings.append(_finding(row_id, "INCOMPLETE_REFERENCE_MATCH", "record the source location and the regime compared"))
    if reliable and match.get("matched") is True:
        recorded, computed = row.get("recorded_value"), match.get("computed_value")
        number = _reference_number(computed)
        same = _reference_number(recorded) == number if number is not None else _same_json_value(recorded, computed)
        if not same:
            findings.append(_finding(row_id, "DIFFERENT_REFERENCE_QUANTITY", "compare the recorded production value; use a separate row for another setting"))
    if kind == "observable_comparison":
        return
    statuses = []
    for axis in ("prescription", "fit"):
        entry = match.get(axis)
        allowed = {"matched", "unknown", "changed"}
        if axis == "fit":
            allowed.add("not_applicable")
        if not isinstance(entry, dict) or not _in(entry.get("status"), frozenset(allowed)) or not _is_text(entry.get("evidence")):
            findings.append(_finding(row_id, "UNSUPPORTED_REFERENCE_SETUP",
                                     f"identify the source and actual {axis} settings, with their status and evidence"))
            return
        statuses.append(entry["status"])
    expected = "source_reproduction"
    if "changed" in statuses:
        expected = "modified_calculation"
    elif "unknown" in statuses:
        expected = "conditional_reconstruction"
    if kind != expected:
        findings.append(_finding(row_id, "REFERENCE_SETUP_MISMATCH",
                                 f"the recorded prescription and fit support {expected}, not {kind}"))


def check(data: dict[str, Any], *, budget_only: bool = False) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    findings: list[dict[str, str]] = []
    warnings: list[dict[str, str]] = []
    seen: set[str] = set()
    reliable_ids: list[str] = []
    other_ids: list[str] = []

    reproduced: set[str] = set()
    has_comparison = False
    for index, row in enumerate(data["matrix"]):
        if not isinstance(row, dict):
            findings.append(_finding(f"row {index}", "INVALID_ROW", "each matrix row must be an object"))
            continue
        initial_findings = len(findings)
        row_id = row.get("id")
        if not _is_text(row_id):
            findings.append(_finding(f"row {index}", "INVALID_ID", "`id` must be a non-empty one-line string"))
            row_id = f"row {index}"
        elif row_id in seen:
            findings.append(_finding(row_id, "DUPLICATE_ID", "row ids must be unique"))
        seen.add(row_id)

        verdict = row.get("verdict")
        if not _in(verdict, VERDICTS):
            findings.append(_finding(row_id, "INVALID_VERDICT", f"`verdict` must be one of the contract's verdicts (got {verdict!r})"))
            verdict = None
        reliable = verdict == "reliable"
        (reliable_ids if reliable else other_ids).append(row_id)

        for field in ("recorded_value", "recorded_setting"):
            if reliable and row.get(field) is None:
                findings.append(_finding(row_id, "RECORDED_FIELD_MISMATCH", f"a `reliable` row must carry its `{field}`"))
            if verdict is not None and not reliable and row.get(field) is not None:
                findings.append(_finding(row_id, "RECORDED_FIELD_MISMATCH",
                                         f"only a `reliable` row may carry a `{field}`; every other row stays a labeled candidate"))

        for block in ("invariant_check", "method_precondition"):
            value = row.get(block)
            if value is not None and (not isinstance(value, dict) or not _is_text(value.get("threshold_basis"))):
                findings.append(_finding(row_id, "DIAGNOSTIC_WITHOUT_BASIS",
                                         f"a present `{block}` carries a one-line `threshold_basis`: what its threshold must detect, "
                                         "or how a defect of that size propagates into the quantity"))

        if not budget_only:
            match = row.get("reference_match")
            claims_match = isinstance(match, dict) and match.get("matched") is True
            if reliable or claims_match or verdict == "reference_mismatch":
                _check_boundaries(row, row_id, findings)
            _check_reference(row, row_id, findings)
            has_comparison = has_comparison or match is not None

        accuracy = _check_required_accuracy(row_id, row, findings)
        budget = _check_error_budget(row_id, row, findings)
        if budget is None:
            continue
        unestimated = [entry["source"] for entry in budget if entry["estimate"] is None]
        if reliable and unestimated:
            findings.append(_finding(row_id, "RELIABLE_WITH_UNESTIMATED_ERROR",
                                     f"a `reliable` row needs a numeric estimate for every error source (unestimated: {unestimated})"))
            continue
        total = _check_total_error(row_id, row, budget, reliable, findings)
        if accuracy is None or total is None:
            continue
        if reliable and total > _q(accuracy["value"]):
            findings.append(_finding(row_id, "TOTAL_ERROR_ABOVE_REQUIRED_ACCURACY",
                                     f"total error {_show(total)} exceeds the required accuracy {accuracy['value']}; the row is `unconverged`, "
                                     "choose a useful reduction by its effect on the total error or conclusion and its cost"))
        elif 0 < total * ACCURACY_MARGIN_FACTOR < _q(accuracy["value"]):
            warnings.append(_finding(row_id, "ACCURACY_MARGIN_LARGE",
                                     f"total error {_show(total)} is more than {ACCURACY_MARGIN_FACTOR:g} times below the "
                                     f"required accuracy {accuracy['value']}; this margin does not establish wasted refinement. "
                                     "Keep naturally accurate results; further refinement needs a task-based reason"))

        if not budget_only and reliable and len(findings) == initial_findings and isinstance(match, dict):
            if match.get("comparison_kind") == "source_reproduction" and match.get("matched") is True:
                reproduced.add(row_id)

    if not budget_only and (has_comparison or "reproduced_together" in data):
        scope = data.get("reproduced_together")
        if not isinstance(scope, list) or not all(_is_text(i) for i in scope) or len(set(scope)) != len(scope):
            findings.append(_finding("matrix", "INVALID_REPRODUCTION_SCOPE", "declare the distinct quantity ids covered by the collective claim, or [] for individual comparisons only"))
        else:
            missing = sorted(set(scope) - reproduced)
            if missing:
                findings.append(_finding("matrix", "INCOMPLETE_REPRODUCTION_SCOPE",
                                         f"quantities lacking a reliable source-prescription match: {missing}"))
    rows = len(data["matrix"])
    for field, expected in (("total", rows), ("reliable", len(reliable_ids))):
        value = data.get(field)
        if not _is_count(value):
            findings.append(_finding("matrix", "COUNT_MISMATCH", f"`{field}` is required and must be a non-negative integer (got {value!r})"))
        elif value != expected:
            findings.append(_finding("matrix", "COUNT_MISMATCH", f"`{field}` is {value} but the rows give {expected}"))
    not_reliable = data.get("not_reliable")
    if (not isinstance(not_reliable, list) or not all(isinstance(x, str) for x in not_reliable)
            or sorted(not_reliable) != sorted(other_ids)):
        findings.append(_finding("matrix", "COUNT_MISMATCH",
                                 "`not_reliable` is required and must list exactly the ids whose verdict is not `reliable`"))
    return findings, warnings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("matrix", type=Path, help="path to numerical_reliability_matrix_v1.json")
    parser.add_argument("--json", action="store_true", help="print the result as JSON")
    parser.add_argument("--budget-only", action="store_true", help="inspect the G0 budget and bookkeeping only, including historical matrices")
    args = parser.parse_args(argv)
    scope = "budget_and_bookkeeping" if args.budget_only else "matrix_contract"

    try:
        data = load_matrix(args.matrix)
    except InputError as exc:
        if args.json:
            print(json.dumps({"result": "invalid_input", "error": str(exc), "findings": [], "warnings": []}, indent=2))
        else:
            print(f"[check_reliability_matrix] invalid input: {exc}", file=sys.stderr)
        return 2

    findings, warnings = check(data, budget_only=args.budget_only)
    if args.json:
        print(json.dumps({"result": "findings" if findings else "pass", "scope": scope, "findings": findings, "warnings": warnings}, indent=2))
    else:
        for item in findings:
            print(f"FINDING {item['code']} [{item['id']}]: {item['message']}")
        for item in warnings:
            print(f"WARNING {item['code']} [{item['id']}]: {item['message']}")
        print(f"[check_reliability_matrix] {scope}: " + ("FAIL" if findings else "OK"))
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
