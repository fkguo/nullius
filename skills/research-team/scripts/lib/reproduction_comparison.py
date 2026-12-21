"""Freeze a neutral comparison contract and evaluate sealed member results."""
from __future__ import annotations

from dataclasses import dataclass, field, replace
from decimal import Decimal
from fractions import Fraction
import hashlib
import json
from pathlib import Path
import re
from typing import Any

from md_utils import report_field_values, report_sections, reviewer_text


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate comparison key {key!r}")
        result[key] = value
    return result


def _object(text: str) -> dict:
    value = json.loads(text, object_pairs_hook=_unique)
    if not isinstance(value, dict) or not value:
        raise ValueError("expected a nonempty JSON object")
    return value


def project_path(root: Path, path: Path) -> Path:
    """Canonicalize host aliases above the root. Reject links inside the project."""
    root, path = root.resolve(), path.absolute()
    if ".." in path.parts or path.is_symlink() or not path.resolve().is_relative_to(root):
        raise ValueError("reproduction path must remain inside the project without symlinks")
    for parent in path.parents:
        if parent.is_symlink():
            raise ValueError("reproduction path cannot traverse symlinks")
        if parent.resolve() == root:
            return root / path.relative_to(parent)
    raise ValueError("reproduction path must identify a project file")


def _load(root: Path, name: Any) -> tuple[dict, dict, bytes]:
    if not isinstance(name, str) or not name.strip() or Path(name).is_absolute():
        raise ValueError("independent_reproduction.comparison and candidate require project-relative paths")
    path = project_path(root, root / name)
    if path.relative_to(root).as_posix() != name or not path.is_file():
        raise ValueError(f"missing or noncanonical comparison input: {name}")
    raw = path.read_bytes()
    return _object(raw.decode("utf-8")), {"path": name, "sha256": hashlib.sha256(raw).hexdigest()}, raw


def _decimal(text: Any) -> Fraction:
    # Bound exponent growth before converting to exact rationals. Binary floats
    # and the default decimal arithmetic context can both round a miss to a hit.
    if (not isinstance(text, str) or len(text) > 256
            or not re.fullmatch(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]{1,4})?", text)):
        raise ValueError("absolute comparisons require finite decimal strings")
    return Fraction(Decimal(text))


def _validate_results(results: dict, criteria: dict) -> None:
    if set(results) != set(criteria):
        raise ValueError("comparison requires exactly the declared result fields")
    for name, value in results.items():
        if (not isinstance(value, str) or not value.strip() or value != value.strip()
                or value.casefold() in {"unavailable", "unknown", "n/a", "null", "nan", "inf", "infinity"}):
            raise ValueError(f"missing or unavailable comparison value for {name}")
        if criteria[name]["mode"] == "absolute":
            _decimal(value)


_BLIND_INSTRUCTIONS = "\nRequired blind output fields and comparison criteria (JSON)\n"


@dataclass(frozen=True)
class Comparison:
    criteria: dict
    candidate: dict
    refs: dict
    private_inputs: tuple[bytes, ...] = field(repr=False)
    packet_refs: tuple[dict, ...] = ()

    def instructions(self) -> str:
        # No candidate values, hashes, paths or author judgments in model inputs.
        return _BLIND_INSTRUCTIONS + json.dumps(
            self.criteria, sort_keys=True, ensure_ascii=False) + "\n"

    def withheld(self, path: str, digest: str) -> bool:
        return any(ref["path"] == path or ref["sha256"] == digest
                   for ref in (*self.refs.values(), *self.packet_refs))

    def with_packets(self, root: Path, refs: list[dict]) -> Comparison:
        if not isinstance(refs, list) or not refs:
            raise ValueError("missing withheld packet references")
        inputs = list(self.private_inputs)
        for ref in refs:
            if not isinstance(ref, dict) or set(ref) != {"path", "sha256"}:
                raise ValueError("invalid withheld packet reference")
            if ref["path"] is None:
                # External packets can be identified by digest only. Never
                # follow an external path supplied by a mutable receipt.
                continue
            path = project_path(root, root / ref["path"])
            if not path.is_file():
                raise ValueError("missing withheld packet")
            raw = path.read_bytes()
            if hashlib.sha256(raw).hexdigest() != ref["sha256"]:
                raise ValueError("stale withheld packet")
            if raw.strip():
                inputs.append(raw)
        return replace(self, packet_refs=tuple(refs), private_inputs=tuple(inputs))

    def check_visible(self, root: Path, path: Path, raw: bytes, *, screen_values: bool = True) -> None:
        # Check before concatenation and again at the actual dispatch boundary.
        # Complete embedded originals can also expose the answer under a new name.
        resolved = path.resolve()
        relative = resolved.relative_to(root).as_posix() if resolved.is_relative_to(root) else ""
        if (self.withheld(relative, hashlib.sha256(raw).hexdigest())
                or any(body.strip() in raw for body in self.private_inputs)):
            raise ValueError("blind input includes the withheld candidate or comparison plan")

        # An independently computed output may legitimately equal the target.
        # Screen original inputs before execution, never score an answer by
        # whether its value occurs in that member's own computed output.
        if screen_values:
            text = raw.decode("utf-8")
            if any(ref["path"] and ref["path"] in text for ref in (*self.refs.values(), *self.packet_refs)):
                raise ValueError("blind input names a withheld file")
            for value in self.candidate.values():
                token = re.escape(value)
                if re.fullmatch(r"[+-]?[0-9]+(?:\.[0-9]+)?", value):
                    integer, _, fraction = value.partition(".")
                    fraction = fraction.rstrip("0")
                    token = re.escape(integer) + (r"\." + fraction + "0*" if fraction else r"(?:\.0+)?")
                if re.search(r"(?<![\w.])" + token + r"(?!\w|\.\d)", text):
                    raise ValueError("blind input contains a withheld result literal")

    def compare(self, reports: dict[str, str]) -> dict:
        outcomes = {}
        for member, raw in reports.items():
            text = reviewer_text(raw)
            # A claim about the withheld answer cannot stand in for a sealed result.
            if len(report_field_values(text, "comparison")) != 2:
                raise ValueError(f"{member} must declare both withheld comparisons unavailable")
            for section in ("Derivation Replication", "Computation Replication"):
                bodies = report_sections(text, section)
                if len(bodies) != 1 or report_field_values(bodies[0], "comparison", paragraph=True) != ["unavailable"]:
                    raise ValueError(f"{member} requires Comparison: unavailable in {section}")
            values = report_field_values(text, "blind results")
            if len(values) != 1:
                raise ValueError(f"{member} requires one Blind results JSON field")
            results = _object(values[0])
            _validate_results(results, self.criteria)
            outcomes[member] = {}
            for name, rule in self.criteria.items():
                actual, expected = results[name], self.candidate[name]
                if rule["mode"] == "exact":
                    match = actual == expected
                else:
                    match = abs(_decimal(actual) - _decimal(expected)) <= _decimal(rule["tolerance"])
                outcomes[member][name] = "match" if match else "mismatch"
        if set(outcomes) != {"member_a", "member_b"}:
            raise ValueError("comparison requires both original member reports")
        success = all(value == "match" for row in outcomes.values() for value in row.values())
        return {"status": "match" if success else "mismatch", "fields": outcomes, **self.refs}


def load_comparison(root: Path, name: Any) -> Comparison:
    root = root.resolve()
    plan, plan_ref, raw_plan = _load(root, name)
    criteria = plan.get("criteria")
    if set(plan) != {"criteria", "candidate"} or not isinstance(criteria, dict) or not criteria:
        raise ValueError("comparison plan must specify candidate and nonempty criteria")
    for key, rule in criteria.items():
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]*", key):
            raise ValueError("comparison fields require neutral identifiers")
        if rule == {"mode": "exact"}:
            continue
        if (not isinstance(rule, dict) or set(rule) != {"mode", "tolerance", "error_scale"}
                or rule["mode"] != "absolute"
                or not 0 < _decimal(rule["tolerance"]) <= _decimal(rule["error_scale"])):
            raise ValueError(f"unsupported or non-diagnostic criterion for {key}")
    candidate, candidate_ref, raw_candidate = _load(root, plan["candidate"])
    _validate_results(candidate, criteria)
    return Comparison(criteria, candidate, {"plan": plan_ref, "candidate": candidate_ref}, (raw_plan, raw_candidate))


def check_question(root: Path, question: dict, packet_sha256: str) -> None:
    if (not isinstance(question, dict) or not isinstance(question.get("path"), str)
            or question.get("selection") not in ("configured", "explicit")):
        raise ValueError("missing original question identity")
    source = project_path(root, root / question["path"])
    if (source.relative_to(root).as_posix() != question["path"] or not source.is_file()
            or question.get("sha256") != packet_sha256
            or hashlib.sha256(source.read_bytes()).hexdigest() != packet_sha256):
        raise ValueError("stale original question or differing packet bytes")


def current_inputs(root: Path, requirement: dict, transports: list[dict]) -> tuple[Comparison, dict]:
    """Both observed episodes must still refer to one live, unchanged question."""
    root = root.resolve()
    plan = load_comparison(root, requirement.get("comparison"))
    if len(transports) != 2 or any(t.get("comparison") != plan.refs for t in transports):
        raise ValueError("missing, inconsistent or stale frozen comparison plan or candidate")
    question = transports[0].get("question")
    for transport in transports:
        check_question(root, transport.get("question"), transport["packet"]["sha256"])
        if transport["question"] != question:
            raise ValueError("members received different original questions")
    if question["selection"] == "configured":
        configured = requirement.get("blind_packet")
        if (not isinstance(configured, str)
                or project_path(root, root / configured) != root / question["path"]):
            raise ValueError("configured question differs from the frozen source")
    return plan, question


def comparison_for_member(root: Path, packet: Path, system: Path) -> tuple[Comparison | None, dict | None]:
    origin = packet.with_suffix(packet.suffix + ".origin.json")
    receipt = _object(origin.read_text(encoding="utf-8")) if origin.exists() else {}
    if "comparison" not in receipt:
        if _BLIND_INSTRUCTIONS.encode("utf-8") in system.read_bytes():
            raise ValueError("prepared blind comparison is missing its original receipt")
        return None, None
    refs = receipt["comparison"]
    plan = load_comparison(root, refs["plan"]["path"]).with_packets(root, receipt["withheld_packets"])
    raw = packet.read_bytes()
    system_raw = system.read_bytes()
    plan.check_visible(root, packet, raw)
    plan.check_visible(root, system, system_raw)
    question = {"path": receipt["source_path"], "sha256": receipt["sha256"],
                "selection": receipt["source_selection"]}
    check_question(root, question, hashlib.sha256(raw).hexdigest())
    if (refs != plan.refs or packet != root / receipt["packet_path"]
            or not system_raw.decode("utf-8").endswith(plan.instructions())):
        raise ValueError("stale reproduction packet, criteria or candidate")
    return plan, question
