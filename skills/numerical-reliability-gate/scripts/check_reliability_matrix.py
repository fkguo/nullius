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
import re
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
    if not _is_count(version) or version != SCHEMA_VERSION:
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


def _same_setting(a: Any, b: Any) -> bool:
    # Compare identifiers or the actual configuration. Never infer equivalence
    # from similar names, rounded numbers, or a smaller verification run.
    if isinstance(a, str) and isinstance(b, str):
        return _is_text(a) and a.strip() == b.strip()
    if isinstance(a, dict) and isinstance(b, dict):
        if _is_text(a.get("fingerprint")) and a.get("fingerprint") == b.get("fingerprint"):
            a, b = ({k: v for k, v in setting.items() if k != "label"} for setting in (a, b))
        return bool(a) and _same_json_value(a, b)
    return _is_number(a) and _is_number(b) and _q(a) == _q(b)


def _check_diagnostic(block: Any, name: str, row_id: str, findings: list[dict[str, str]]) -> None:
    if not isinstance(block, dict) or block.get("passed") is not True:
        findings.append(_finding(row_id, "DIAGNOSTIC_NOT_PASSED", f"{name} needs a passing result for this quantity"))
    if not isinstance(block, dict):
        return
    pairs = [("residual", "threshold")]
    if name == "invariant_check":
        # An invariant can also have a purely discrete pass condition.
        pairs.append(("integer_residual", "integer_residual_threshold"))
    for key, limit in pairs:
        if name == "invariant_check" and key not in block and limit not in block:
            continue
        residual, threshold = _reference_number(block.get(key)), _reference_number(block.get(limit))
        if residual is None or threshold is None or threshold < 0:
            findings.append(_finding(row_id, "INVALID_DIAGNOSTIC", f"{name} needs numeric {key} and non-negative {limit}"))
        elif abs(residual) > threshold:
            findings.append(_finding(row_id, "DIAGNOSTIC_OUTSIDE_THRESHOLD", f"{name}.{key} exceeds its own {limit} in magnitude"))


def _rejected_control(control: Any) -> bool:
    if not isinstance(control, dict) or not _is_text(control.get("variant")) or control.get("rejected") is not True:
        return False
    margin = _reference_number(control.get("margin"))
    return margin is not None and margin > 0


def _present(value: Any) -> bool:
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, (dict, list)):
        return bool(value)
    return value is not None and not isinstance(value, bool)


def _has_comparison(checks: Any) -> bool:
    # Identical method names are legitimate. A copy of the entire record
    # cannot supply evidence for an additional execution.
    if not isinstance(checks, list):
        return False
    required = ("method", "raw_input_provenance", "execution_independence", "input_independence",
                "applicability", "known_defects", "diagnostic_limits")
    first = None
    distinct = False
    for entry in checks:
        if not (isinstance(entry, dict) and all(_present(entry.get(k)) for k in required)
                and _present(entry.get("value"))):
            return False
        # A different display label or reported value cannot establish another execution.
        evidence = {k: entry[k] for k in ("method", "raw_input_provenance", "execution_independence", "input_independence")}
        if first is None:
            first = evidence
        elif not _same_json_value(first, evidence):
            distinct = True
    return distinct


def _check_scalar_agreement(row: dict[str, Any], row_id: str, findings: list[dict[str, str]]) -> None:
    """Check the simple absolute rule in the contract. Other metrics need their own evidence."""
    tolerance = row["tolerance"]
    rule = re.fullmatch(r"abs(?:olute)?\s*(<=|≤|<)\s*(\S+)", tolerance.strip(), re.I) if isinstance(tolerance, str) else None
    raw = [row.get("recorded_value"), *(entry["value"] for entry in row["cross_method"])]
    for value in [*raw, rule[2] if rule else tolerance]:
        number = _reference_decimal(value)
        if ((number is not None and not _is_number(number)) or
                (isinstance(value, str) and re.fullmatch(r"[+\-−]?(?:s?nan|inf(?:inity)?|∞)", value.strip(), re.I))):
            findings.append(_finding(row_id, "INVALID_METHOD_COMPARISON", "non-finite or out-of-range comparison value or tolerance"))
            return
    if not rule:
        return
    limit = _reference_number(rule[2])
    values = [number for item in raw if (number := _reference_number(item)) is not None]
    if limit is None or len(values) < 2:
        return  # Do not guess units, coordinate maps, or norms from prose.
    spread = max(values) - min(values)
    if limit < 0 or spread > limit or (spread == limit and rule[1] == "<"):
        findings.append(_finding(row_id, "METHOD_DISAGREEMENT",
                                 f"reported spread {_show(spread)} contradicts {tolerance}"))


def _check_reliability(row: dict[str, Any], row_id: str, findings: list[dict[str, str]]) -> None:
    """Check evidence declared on this row without inferring which methods the study used."""
    for field, evidence, code in (("converged", "refinement", "NOT_CONVERGED"),
                                  ("methods_agree", "cross_method", "METHOD_DISAGREEMENT")):
        if (field in row or evidence in row) and row.get(field) is not True:
            findings.append(_finding(row_id, code, f"{field} conflicts with a reliable verdict"))
    if "mirage" in row and row["mirage"] is not False:
        findings.append(_finding(row_id, "REFINEMENT_MIRAGE", "a feature lost under refinement cannot be reliable"))
    if "refinement" in row or row.get("converged") is True:
        ladder = row.get("refinement")
        settings = []
        for step in ladder if isinstance(ladder, list) else []:
            if isinstance(step, dict) and _present(step.get("value")):
                setting = step.get("setting")
                if _is_text(setting) or _is_number(setting) or (isinstance(setting, dict) and setting):
                    settings.append(setting)
        if not settings or not any(not _same_setting(settings[0], s) for s in settings[1:]):
            findings.append(_finding(row_id, "NO_REFINEMENT_COMPARISON", "report values at two or more distinct settings"))
    if row.get("methods_agree") is True:
        if not _has_comparison(row.get("cross_method")) or not _present(row.get("tolerance")):
            findings.append(_finding(row_id, "NO_METHOD_COMPARISON", "report the tolerance and two independent check records with values and provenance"))
        else:
            _check_scalar_agreement(row, row_id, findings)
    invariant = row.get("invariant_check")
    if invariant is not None:
        _check_diagnostic(invariant, "invariant_check", row_id, findings)
    anchor = row.get("regression_anchor")
    if anchor is not None and (not isinstance(anchor, dict) or anchor.get("reproduced") is not True):
        findings.append(_finding(row_id, "ANCHOR_NOT_REPRODUCED", "the regression anchor for this variation was not reproduced"))
    series = row.get("configuration_provenance")
    if series is not None:
        digests = series.get("unique_fingerprints") if isinstance(series, dict) else None
        if not (isinstance(digests, list) and len(digests) == 1 and _is_text(digests[0])
                and re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", digests[0].strip(), re.I)
                and series.get("homogeneous") is True and series.get("all_points_fingerprinted") is True):
            findings.append(_finding(row_id, "INCONSISTENT_SERIES", "the series record must cover all points with one configuration digest"))
    method = row.get("method_precondition")
    if method is not None:
        _check_diagnostic(method, "method_precondition", row_id, findings)
        if isinstance(method, dict) and not all(_same_setting(method.get(key), row.get("recorded_setting"))
                                                for key in ("tested_setting", "production_setting")):
            findings.append(_finding(row_id, "PRODUCTION_SETTING_UNCONFIRMED",
                                     "verify the precondition at the recorded setting and identify the same configuration in all three fields"))
    gate = row.get("gate_validity")
    if gate is not None:
        controls = gate.get("negative_controls") if isinstance(gate, dict) else None
        if not isinstance(controls, list) or not controls:
            findings.append(_finding(row_id, "NO_REJECTED_CONTROL", "identify a known-wrong variant rejected with a positive margin"))
        else:
            for index, control in enumerate(controls):
                if not _rejected_control(control):
                    findings.append(_finding(row_id, "NO_REJECTED_CONTROL",
                                             f"negative_controls[{index}] lacks a rejection with positive margin"))
        if isinstance(gate, dict):
            if not all(_is_text(gate.get(k)) for k in ("reference_provenance", "covers")):
                findings.append(_finding(row_id, "INVALID_VALIDATION_GATE", "identify the independent reference and the scope it checks"))
            for key in ("reference_independent", "disputed_dof_retained", "production_path"):
                if gate.get(key) is not True:
                    findings.append(_finding(row_id, "INVALID_VALIDATION_GATE", f"gate_validity.{key} contradicts reliance on this gate"))
    fast = row.get("heuristic_scoping")
    if fast is not None:
        validation = fast.get("precondition_validated") if isinstance(fast, dict) else None
        _check_diagnostic(validation, "heuristic_scoping.precondition_validated", row_id, findings)
        if isinstance(fast, dict):
            if not (all(_is_text(fast.get(k)) for k in ("fast_path", "precondition", "failure_mode", "unconditional_path"))
                    and isinstance(validation, dict)
                    and all(_is_text(validation.get(k)) for k in ("cross_check", "structural_argument"))):
                findings.append(_finding(row_id, "UNSUPPORTED_FAST_PATH", "identify the direct path, structural argument, comparison and any extrapolation gap"))
            for key in ("guarantee_scoped", "auto_selected_when_cheap"):
                if fast.get(key) is not True:
                    findings.append(_finding(row_id, "UNSUPPORTED_FAST_PATH", f"heuristic_scoping.{key} conflicts with reliance on this acceleration"))


def check(data: dict[str, Any], *, budget_only: bool = False,
          required_ids: list[str] | None = None) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    findings: list[dict[str, str]] = []
    warnings: list[dict[str, str]] = []
    seen: set[str] = set()
    reliable_ids: list[str] = []
    other_ids: list[str] = []
    required = set(required_ids or [])
    if required_ids is not None and (budget_only or not required):
        findings.append(_finding("matrix", "INVALID_CLAIM_SCOPE", "a claim needs a nonempty selection and a full check"))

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
            if reliable and (row.get(field) is None or (not budget_only and not _present(row.get(field)))):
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
            if reliable:
                _check_reliability(row, row_id, findings)
                if row_id in required and row.get("methods_agree") is not True:
                    findings.append(_finding(row_id, "NO_METHOD_COMPARISON", "a claimed result needs independent confirmation"))
            _check_reference(row, row_id, findings)
            if isinstance(match, dict) and match.get("comparison_kind") == "source_reproduction" and not _is_text(row.get("notes")):
                warnings.append(_finding(row_id, "TRANSCRIPTION_REVIEW_NEEDED",
                                         "source transcription is unconfirmed: state in notes what was checked against the original and any remaining limitations"))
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
    for missing_id in sorted(required.difference(reliable_ids)):
        findings.append(_finding(missing_id, "REQUIRED_RESULT_UNAVAILABLE",
                                 "quantity is not reliable" if missing_id in seen else "quantity is missing from the matrix"))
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
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--budget-only", action="store_true", help="inspect the G0 budget and bookkeeping only, including historical matrices")
    mode.add_argument("--require-reliable", action="extend", nargs="+", metavar="ID",
                      help="require reliable rows with independent comparisons for these claim IDs")
    args = parser.parse_args(argv)
    scope = "budget_and_bookkeeping" if args.budget_only else "matrix_contract"
    if args.require_reliable:
        scope = "required_results"

    try:
        data = load_matrix(args.matrix)
    except InputError as exc:
        if args.json:
            print(json.dumps({"result": "invalid_input", "error": str(exc), "findings": [], "warnings": []}, indent=2))
        else:
            print(f"[check_reliability_matrix] invalid input: {exc}", file=sys.stderr)
        return 2

    findings, warnings = check(data, budget_only=args.budget_only, required_ids=args.require_reliable)
    rows = data["matrix"]
    other = []
    for i, row in enumerate(rows):
        if not isinstance(row, dict) or not _is_text(row.get("id")) or not _in(row.get("verdict"), VERDICTS):
            other.append({"id": f"row {i}", "verdict": "invalid"})
        elif row["verdict"] != "reliable":
            other.append({"id": row["id"], "verdict": row["verdict"]})
    coverage = {"total": len(rows), "declared_reliable": len(rows) - len(other),
                "not_reliable": other, "required_ids": args.require_reliable}
    if args.json:
        print(json.dumps({"result": "findings" if findings else "pass", "scope": scope, "coverage": coverage,
                          "findings": findings, "warnings": warnings}, indent=2))
    else:
        print(f"Declared reliable: {coverage['declared_reliable']}/{len(rows)}. "
              + ("Required: " + ", ".join(args.require_reliable) if args.require_reliable else "No result acceptance requested."))
        for item in other:
            print(f"NOT RELIABLE [{item['id']}]: {item['verdict']}")
        for item in findings:
            print(f"FINDING {item['code']} [{item['id']}]: {item['message']}")
        for item in warnings:
            print(f"WARNING {item['code']} [{item['id']}]: {item['message']}")
        print(f"[check_reliability_matrix] {scope}: " + ("FAIL" if findings else "OK"))
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
