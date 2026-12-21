#!/usr/bin/env python3
"""
derivation-verify — Executor 2 (CLI multi-backend) — cross-model convergence gate.

Use the same evidence requirements as the host executor (../references/contract.md).
The CLI can additionally bind verified upstream inputs to their current bytes.

At least two independently constructed/executed blind evidence lanes must agree after a
fresh source-grounded applicability/provenance assessment. Method diversity and model-family
diversity are separate records, not generic rejection predicates. A comparator checks actual
steps, input visibility, known defects and diagnostic power; CAS agreement alone never approves
unassessed evidence. Diversity-first tie-break scheduling remains bounded by max_iter.

It reuses review-swarm's multi-backend runner (skills/review-swarm/scripts/bin/run_multi_task.py)
as the per-backend launcher: each deriver/comparator is one runner invocation pinned to one model
spec, writing its raw text to a known path which we parse into the JSON verdict contract.

INPUT (see the contract for optional claim-local verified_inputs):
  { "context": str, "max_iter": int?, "claims": [ {id, statement, report_format, method0, method1, decimal_semantics?} ] }

OUTPUT: the verification matrix (Executor 1 schema + cross-model fields). See _summarize().

Usage:
    python3 run_multi_backend.py --claims claims.json \
        --backends "family:$DERIVER" --comparator "family:$COMPARATOR" --out matrix.json
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import hashlib
import io
import tokenize
import os
import re
import subprocess
import sys
import tempfile
import threading
from collections import Counter
from itertools import combinations
from pathlib import Path
from typing import Callable, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))
from verified_inputs import REVIEW, blind_material, check_output_location, freeze_inputs, meaningful, reviewed_inputs
from read_coverage import NOT_READ, WRAP_CHARS, freeze_material, read_coverage, unchanged
from independence import (
    assessed_indices, derivation_body, exact_scalar, independence_record, invalid_scalar,
    method_risk_passes, observe_runtime_derivation,
    packet_transport, quoted_in_derivation, valid_derivation_transport, valid_method_risks,
)

_THIS = Path(__file__).resolve()
_SKILLS_ROOT = _THIS.parents[2]  # skills/derivation-verify/scripts/run_multi_backend.py -> skills/
_DEFAULT_RUNNER = _SKILLS_ROOT / "review-swarm" / "scripts" / "bin" / "run_multi_task.py"
_REVIEW_BIN = _DEFAULT_RUNNER.parent
if str(_REVIEW_BIN) not in sys.path:
    sys.path.insert(0, str(_REVIEW_BIN))
import run_multi_task as launcher
from review_contract import normalize_newlines, strip_markdown_fences
from request_capacity import OUTPUT_RESERVE, request_budgets, validate_request_bytes, validate_request_capacity


def _resolve_runner(explicit):
    """Locate review-swarm's run_multi_task.py (Executor 2's per-backend launcher). Order, all
    host-neutral: explicit --runner > $DERIVATION_VERIFY_RUNNER > the review-swarm skill installed
    ALONGSIDE this one (the declared market dependency). Returns a Path or None."""
    for cand in (explicit, os.environ.get("DERIVATION_VERIFY_RUNNER"), _DEFAULT_RUNNER):
        if cand:
            p = Path(cand)
            if p.exists():
                # Absolute so the launcher subprocess resolves the same file regardless of any
                # cwd differences between this gate and the environment it was invoked from.
                return p.resolve()
    return None

# Only runners with a non-browsing mode and verifiable request/output capture.
_BLIND_BACKENDS = {"kimi", "opencode", "claude"}
# No hard deadline by default, matching the review-swarm launcher: a long blind derivation that
# is still producing output is not killed by a fixed wall clock. The launcher's soft expected
# duration is recorded instead; pass --timeout-secs only for a cap sized from earlier runs.
_DEFAULT_TIMEOUT = 0
_CONFIDENCE = {"high", "medium", "low"}


# --------------------------------------------------------------------------------------
# Use the review-swarm launcher for roster discovery, authorization, routing and identity.
# Module-level roster set once by main() (or tests via set_agents_roster); when None,
# routing still works but model-family identity remains unknown.
_AGENTS_ROSTER: Optional[dict] = None
_AGENTS_SOURCE: str = "none"
_AGENTS_PATH: Optional[Path] = None


def set_agents_roster(roster: Optional[dict], *, source: str = "none", path: Optional[Path] = None) -> None:
    global _AGENTS_ROSTER, _AGENTS_SOURCE, _AGENTS_PATH
    _AGENTS_ROSTER = roster
    _AGENTS_SOURCE = source
    _AGENTS_PATH = path


def roster_family(backend: str, model: str, roster: Optional[dict]) -> str:
    """The launcher owns identity normalization and exact, unambiguous attribution."""
    return launcher._roster_family(backend, model, roster)


def roster_family_of(spec: str) -> str:
    backend, model = launcher._classify_model(spec)
    return roster_family(backend, model or "", _AGENTS_ROSTER)


def known_families(families):
    return sorted(set(families) - {"unknown", "", None})


def independence_summary(participating: list) -> dict:
    """Independence record for the matrix: which families actually produced usable
    derivations, at which level, and — when an agents file is in force — how that
    compares to declared availability and the cross-family minimum. A degraded gate
    run remains visible. A native host requires a separate prompt-only capability."""
    participating = known_families(participating)
    if len(participating) >= 2:
        level = "cross_family"
    elif len(participating) == 1:
        level = "single_family"
    else:
        level = "none"
    # The field set is identical on every path. Without an agents file the
    # declaration-relative fields are null — "nothing was declared", which is
    # different from an empty list ("everything declared participated").
    info = {
        "level": level,
        "participating_families": participating,
        "declared_available_families": None,
        "absent_families": None,
        "cross_family_minimum": None,
        "below_minimum": None,
        "machine_below_minimum": None,
        "when_below_minimum": None,
    }
    if _AGENTS_ROSTER:
        declared = sorted(_AGENTS_ROSTER.get("families") or {})
        usable = launcher._usable_families(_AGENTS_ROSTER)
        policy = _AGENTS_ROSTER.get("policy") or {}
        minimum = policy.get("cross_family_minimum", 3)
        info.update(
            {
                "declared_available_families": usable,
                "absent_families": [f for f in declared if f not in participating],
                "cross_family_minimum": int(minimum),
                "below_minimum": len(participating) < int(minimum),
                "machine_below_minimum": len(usable) < int(minimum),
                "when_below_minimum": str(policy.get("when_below_minimum", "native_subagents")),
            }
        )
    return info


# --------------------------------------------------------------------------------------
# Pure helpers (no I/O, no subprocess) — unit-tested directly.
# --------------------------------------------------------------------------------------
def family_of(spec: str) -> str:
    """Launcher route only. A route alone never identifies a model family."""
    return launcher._classify_model(spec or "")[0]


def normalize_family(tag: str) -> str:
    """Native labels are descriptive only. Never infer an identity from a CLI alias."""
    value = (tag or "").strip()
    if "/" in value:
        return roster_family_of(value)
    name = value.lower()
    return name if name in (_AGENTS_ROSTER or {}).get("families", {}) else "unknown"


_FENCE_RE = re.compile(r"```(?:json)?\s*\n?(.*?)```", re.DOTALL)


def extract_json(text: Optional[str], prefer_keys: Optional[set] = None) -> Optional[dict]:
    """Pull the intended JSON object a CLI model emitted, robust to surrounding/trailing prose.

    Gathers every parseable dict from (a) fenced ```json blocks (last first — the final answer block),
    (b) the whole/ fence-stripped string, (c) balanced top-level {...} in document order; then, when
    ``prefer_keys`` is given, returns the FIRST candidate that contains all required keys (so a real
    verdict block wins over a stray ``{...}`` in trailing prose — the asymmetry that a naive
    last-balanced-wins scan got wrong). Falls back to the best partial / first candidate otherwise.
    """
    if not text:
        return None
    cleaned = normalize_newlines(text)
    raw_candidates: list[str] = list(reversed(_FENCE_RE.findall(cleaned)))
    raw_candidates += [strip_markdown_fences(cleaned), cleaned]
    for start in (i for i, ch in enumerate(cleaned) if ch == "{"):
        depth = 0
        for j in range(start, len(cleaned)):
            if cleaned[j] == "{":
                depth += 1
            elif cleaned[j] == "}":
                depth -= 1
                if depth == 0:
                    raw_candidates.append(cleaned[start:j + 1])
                    break
    parsed: list[dict] = []
    for cand in raw_candidates:
        try:
            obj = json.loads(cand, object_pairs_hook=_unique_keys)
        except json.JSONDecodeError:
            continue
        except (ValueError, RecursionError):
            # Do not fall back to an earlier draft when the final object is ambiguous.
            return None
        if isinstance(obj, dict):
            parsed.append(obj)
    if not parsed:
        return None
    if prefer_keys:
        complete = [o for o in parsed if prefer_keys.issubset(o.keys())]
        if complete:
            return complete[0]
        parsed.sort(key=lambda o: len(prefer_keys & set(o.keys())), reverse=True)
    return parsed[0]


def parse_derivation(text: Optional[str]) -> Optional[dict]:
    """Validate a deriver's JSON verdict {canonical_answer, derivation_summary, confidence}."""
    obj = extract_json(text, prefer_keys={"canonical_answer"})
    if not isinstance(obj, dict):
        return None
    ans = obj.get("canonical_answer")
    summ = obj.get("derivation_summary")
    conf = str(obj.get("confidence", "")).strip().lower()
    if not isinstance(ans, str) or not ans.strip():
        return None
    form = obj.get("checkable_form")
    try:
        whole = json.loads(strip_markdown_fences(normalize_newlines(text)).strip())
        additional_text = whole != obj
    except (ValueError, TypeError):
        additional_text = True
    return {
        "original_assistant_output": text,
        "additional_assistant_text_present": additional_text,
        "canonical_answer": ans,  # Raw transport equality is byte-sensitive. Trim only for comparison.
        "derivation_summary": summ.strip() if isinstance(summ, str) else "",
        "derivation": obj.get("derivation", "") if isinstance(obj.get("derivation"), str) else "",
        "confidence": conf if conf in _CONFIDENCE else "low",
        # optional strict-sympy rewrite of the answer for deterministic equivalence; "" if not a
        # closed-form/number (asymptotic bound, set, prose) -> CAS abstains, gate falls back to LLM.
        "checkable_form": form.strip() if isinstance(form, str) else "",
    }


def parse_native_derivation(d) -> Optional[dict]:
    """Normalize an externally supplied native record for readable provenance.
    Author transport and observation flags are stripped: no validated external capture authority is
    supported, so this record cannot count as a runtime-observed confirmation.
    Returns None when its canonical answer or family is absent."""
    if not isinstance(d, dict):
        return None
    ans, fam = d.get("canonical_answer"), d.get("family")
    if not isinstance(ans, str) or not ans.strip() or not isinstance(fam, str) or not fam.strip():
        return None
    summ, form = d.get("derivation_summary"), d.get("checkable_form")
    conf = str(d.get("confidence", "")).strip().lower()
    return {
        "canonical_answer": ans.strip(),
        "derivation_summary": summ.strip() if isinstance(summ, str) else "",
        "derivation": d.get("derivation", "") if isinstance(d.get("derivation"), str) else "",
        "transport": None,  # External author fields are not a runtime observation authority.
        "confidence": conf if conf in _CONFIDENCE else "high",  # host-native default: high
        "checkable_form": form.strip() if isinstance(form, str) else "",
        "execution_id": d.get("execution_id", ""),
        "method": d.get("method", "unspecified"),
        "family": normalize_family(fam),  # canonical namespace, so it dedups/excludes vs CLI families
    }


def _answer_text(value) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if invalid_scalar(text):
        return ""
    if re.fullmatch(r"(?i)\(?(?:unadjudicated|unavailable|undecided|unknown|pending|not adjudicated|"
                    r"not available|n/a|null|tbd|未裁定|待核)(?:\s*[-:—].*)?\)?", text):
        return ""
    return text


_VERDICT_FIELDS = {"majority_answer", "majority_size", "majority_indices", "adjudicated_matches_majority",
                   "correct_answer_adjudicated", "adjudication_reason", "independence_assessments",
                   "method_risk_assessments", "all_equivalent", "outliers"}


def _unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("repeated JSON key")
    return obj


def comparison_object(text: Optional[str]) -> Optional[dict]:
    """One ballot per request. Preserve noisy CLI prefixes, but never select among competing replies."""
    if not isinstance(text, str):
        return None

    decoder = json.JSONDecoder(object_pairs_hook=_unique_keys)
    verdict = None
    cursor = 0
    while (start := text.find("{", cursor)) >= 0:
        try:
            obj, cursor = decoder.raw_decode(text, start)
        except json.JSONDecodeError:
            cursor = start + 1
            continue
        except (ValueError, RecursionError):
            return None
        if _VERDICT_FIELDS.intersection(obj):
            if verdict is not None:
                return None
            verdict = obj
    return verdict


def parse_comparison(text: Optional[str], n_derivations: int) -> Optional[dict]:
    """Validate the comparator JSON, incl. the Executor-2 extensions majority_indices + veto flag."""
    obj = comparison_object(text)
    if not isinstance(obj, dict):
        return None
    majority_size = obj.get("majority_size")
    if type(majority_size) is not int or majority_size < 0:
        return None
    raw_idx = obj.get("majority_indices")
    if (not isinstance(raw_idx, list) or any(type(i) is not int or not 0 <= i < n_derivations for i in raw_idx)
            or len(set(raw_idx)) != len(raw_idx) or majority_size != len(raw_idx)):
        return None
    indices = sorted(raw_idx)
    return {
        "majority_answer": _answer_text(obj.get("majority_answer")),
        "majority_size": majority_size,
        "majority_indices": indices,
        "independence_assessments": obj["independence_assessments"] if isinstance(obj.get("independence_assessments"), list) else [],
        "method_risk_assessments": obj.get("method_risk_assessments", []),
        "all_equivalent": obj.get("all_equivalent") is True,
        "adjudicated_matches_majority": obj.get("adjudicated_matches_majority") is True and majority_size == len(indices),
        "outliers": str(obj.get("outliers", "")).strip() or "none",
        "correct_answer_adjudicated": _answer_text(obj.get("correct_answer_adjudicated")),
        "adjudication_reason": _answer_text(obj.get("adjudication_reason")),
    }


def parse_lane_assessment(text: Optional[str], index: int) -> Optional[list]:
    """The assessments a per-lane request returned for ITS lane. Entries naming any other index are dropped:
    that request did not hold the other lanes' material. Keep duplicates until the request checks uniqueness."""
    obj = comparison_object(text)
    records = obj.get("independence_assessments") if isinstance(obj, dict) else None
    if not isinstance(records, list):
        return None
    own = [a for a in records if isinstance(a, dict) and type(a.get("index")) is int and a["index"] == index]
    return own or None


def answer_supported(d: dict, assessment: dict) -> bool:
    """A per-lane assessment never sees the other lanes, and the joint request sees only canonical answers, so
    the lane request must itself state that the lane's body supports its stated canonical answer, quoting
    the concluding steps under the construction rule."""
    support = assessment.get("answer_support") if isinstance(assessment, dict) else None
    if not isinstance(support, dict) or support.get("supports_canonical_answer") is not True:
        return False
    span, reason = support.get("source_span"), support.get("reason")
    return (meaningful(span) and meaningful(reason) and support.get("unresolved_defects", []) == []
            and quoted_in_derivation(span, d))


def parse_pair_risk(text: Optional[str], pair: tuple) -> Optional[list]:
    """The method-risk assessments a per-pair request returned for ITS pair only."""
    obj = comparison_object(text)
    records = obj.get("method_risk_assessments") if isinstance(obj, dict) else None
    if not isinstance(records, list):
        return None
    own = [r for r in records if isinstance(r, dict) and isinstance(r.get("indices"), list)
           and sorted(i for i in r["indices"] if type(i) is int) == sorted(pair) and len(r["indices"]) == 2]
    return own or None


# A dead/garbled comparator must degrade THIS claim to unconverged, never crash the run (cf.
# contract.md: "transient executor failures must NOT count; report unconverged honestly").
SAFE_CMP = {
    "majority_answer": "(comparator unavailable)", "majority_size": 0, "majority_indices": [],
    "all_equivalent": False, "adjudicated_matches_majority": False,
    "independence_assessments": [],
    "outliers": "comparator backend produced no parseable verdict",
    "correct_answer_adjudicated": "", "adjudication_reason": "",
}


def cross_family_confirmations(cmp: dict, families: list[str]) -> int:
    """# of DISTINCT model families in the final accepted evidence."""
    fams = {families[i] for i in cmp.get("accepted_indices", []) if type(i) is int and 0 <= i < len(families)}
    return len(known_families(fams))


def decide_converged(cmp: dict, families: list[str], native_count: int = 0,
                     derivations: Optional[list[dict]] = None, decimal_semantics=None) -> bool:
    """Use the same answer-bound acceptance policy as the runtime consumer."""
    return claim_status(cmp, derivations or [], families, native_count, decimal_semantics)[0]


def pick_next_spec(pool: list[str], used: list[str]) -> Optional[str]:
    """Diversity-first tie-break (R3): a spec whose FAMILY is unused; else least-used family; else None.
    Family identity is roster-aware, so two specs the agents file attributes to one family never count
    as diversity."""
    used_fams = [roster_family_of(s) for s in used]
    def priority(spec):
        family = roster_family_of(spec)
        known = family != "unknown"
        return (not (known and family not in used_fams), used_fams.count(family) if known else used.count(spec),
                used.count(spec))
    return min(pool, key=priority, default=None)


# --------------------------------------------------------------------------------------
# Capability-first deterministic equivalence (LLM-INDEPENDENT; abstains unless confident).
# Cluster each deriver's strict checkable_form. Canonical answers can also establish a
# binding when they already have strict expression syntax. Never infer implicit products
# or translate prose into an expression.
# This establishes equivalence of declared forms only. Convergence still requires >=2 assessed
# independent lanes and agreeing adjudicator recomputation; CAS cannot override a comparator veto.
# Any doubt in the deterministic comparison -> abstain.
# --------------------------------------------------------------------------------------
try:
    import sympy as _sp
    from sympy.parsing.sympy_parser import parse_expr as _parse_expr, standard_transformations, rationalize
    from sympy.core.function import AppliedUndef as _AppliedUndef
    _SYMPY_OK = True
    # Math-only eval namespace for parse_expr (parse_expr eval()s its input, so a hostile checkable_form
    # could execute code DURING parsing). builtins blanked -> __import__/open/exec/eval are absent; and
    # we drop side-effecting callables from sympy's plotting/printing/interactive/utilities modules
    # (plot()/preview()/pprint()/lambdify() would render, shell out to latex, or pollute stdout when
    # eval'd) — keeping only the mathematical functions/constants we actually compare.
    _UNSAFE_MODS = ("plotting", "printing", "interactive", "utilities")
    _SYMPY_NS = {
        k: v for k, v in ((n, getattr(_sp, n)) for n in dir(_sp) if not n.startswith("_"))
        if not (callable(v) and any(m in getattr(v, "__module__", "") for m in _UNSAFE_MODS))
    }
    _SYMPY_NS["__builtins__"] = {}
except Exception:  # pragma: no cover - CAS path simply abstains if sympy is unavailable
    _SYMPY_OK = False

# Pre-parse denylist: code-execution gadgets (dunders / builtins) AND compute-heavy or value-ambiguous
# sympy heads we refuse to CAS-compare. Defense-in-depth for the restricted namespace (security), and
# it also fixes indefinite-integral "+C" false-refutation and parse-time DoS (integrate/solve/factor).
_FORM_DENY = re.compile(
    r"__|\b(import|lambda|exec|eval|open|getattr|setattr|globals|locals|compile|input|"
    r"subprocess|system|integrate|solve|factor|diff|limit|series|summation|"
    r"Integral|Sum|Product|Derivative|Matrix|lambdify)\b"
)
# Quote chars get their own structural rule because the restricted namespace does NOT cover the worst
# vector: a string literal lets the form call S("...")/sympify("...")/parse_expr("..."), which RE-ENTER
# sympy's parser with its OWN default globals (builtins exposed) and eval the inner payload — bypassing
# _SYMPY_NS entirely. A genuine math answer is digits/names/operators only and never needs a quote, so
# any quote/backtick means "not a value, possibly a re-entry payload" -> abstain before parsing.
_FORM_QUOTES = ("'", '"', "`")


def _strict_expr(form, decimal_semantics=None):
    """Strict-parse a model-declared sympy form (NO implicit multiplication) inside a builtins-free
    namespace. Return a sympy Expr only if it is a genuine finite algebraic/numeric value we can
    compare; else None (abstain). Rejects code-execution gadgets, string-literal re-entry, undefined
    functions (f(...), Θ(...)), big-O/asymptotic, unevaluated Integral/Sum/Product/Derivative,
    booleans/relations, lists, non-finite.

    SECURITY: `form` is untrusted backend/LLM output and parse_expr eval()s it, so a hostile/hallucinated
    checkable_form could execute code DURING parsing. Three layers stop it: the structural pre-parse gate
    here (no quotes -> no S("...")/sympify("...") re-entry; no dunders/builtin names -> no gadget chain),
    the sympy-only _SYMPY_NS with __builtins__ blanked, and the post-parse type/atom checks below."""
    if not _SYMPY_OK or not isinstance(form, str):
        return None
    s = form.strip().replace("^", "**")
    if not s or len(s) > 4000 or any(q in s for q in _FORM_QUOTES) or _FORM_DENY.search(s):
        return None
    try:
        # Inspect the spelling before evaluating any operation. SymPy's rationalize
        # transforms auto_number's decimal strings directly, without a Float roundtrip.
        for token in tokenize.generate_tokens(io.StringIO(s).readline):
            if token.type == tokenize.COMMENT or (token.type == tokenize.OP and token.string == "."):
                return None
            if token.type == tokenize.NAME and token.string in ("Float", "N", "evalf"):
                return None
            if token.type != tokenize.NUMBER:
                continue
            number = token.string.lower().replace("_", "")
            if "." in number or "e" in number:
                mantissa, _, exponent = number.partition("e")
                if (decimal_semantics != "exact" or number.endswith("j")
                        or abs(int(exponent or "0")) + len(mantissa) > 4000):
                    return None
        e = _parse_expr(s, transformations=standard_transformations + (rationalize,), evaluate=True,
                        global_dict=_SYMPY_NS, local_dict={})
    except Exception:
        return None
    if not isinstance(e, _sp.Expr):
        return None
    if (e.atoms(_AppliedUndef, _sp.Float)
            or e.has(_sp.Order, _sp.Integral, _sp.Sum, _sp.Product, _sp.Derivative)
            or e.has(_sp.zoo, _sp.nan, _sp.oo)):
        return None
    return e


def equivalent_forms(a_form, b_form, decimal_semantics=None):
    """True/False if a CAS can confidently decide a==b; None to abstain (unparseable / undecidable).

    Uses sympy `simplify(a-b)==0` (sound True) then `Expr.equals` (symbolic + internal high-precision
    random-point testing — True/False/None). We deliberately do NOT roll our own numeric sampling:
    fixed integer points give false-positives for periodic functions (e.g. sin(pi*x) is 0 at every
    integer), whereas `.equals` samples generic points and returns False there. Undecided -> abstain;
    never guess (a wrong CAS verdict is worse than falling back to the LLM path)."""
    ea, eb = _strict_expr(a_form, decimal_semantics), _strict_expr(b_form, decimal_semantics)
    if ea is None or eb is None or (ea.free_symbols ^ eb.free_symbols):
        return None
    try:
        if _sp.simplify(ea - eb) == 0:
            return True
    except Exception:
        pass
    try:
        eq = ea.equals(eb)
        if eq is True:
            return True
        if eq is False:
            return False
    except Exception:
        pass
    return None


def verified_cross_family(forms: list[str], families: list[str], native_count: int = 0, decimal_semantics=None) -> tuple[int, bool]:
    """Max # of DISTINCT families in any CAS-verified-equal cluster THAT CONTAINS >=1 independent (non-
    native, i.e. CLI-derived) member, and whether ANY pair was CAS-decided. A natives-only cluster (all
    member indices < native_count) does NOT count — host-supplied derivations cannot self-certify without
    an independent engine. decidable=False => CAS abstained entirely (fall back to the LLM path)."""
    n = len(forms)
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    decidable = False
    for i in range(n):
        for j in range(i + 1, n):
            r = equivalent_forms(forms[i], forms[j], decimal_semantics)
            if r is not None:
                decidable = True
            if r is True:
                parent[find(i)] = find(j)
    members: dict[int, list] = {}
    for i in range(n):
        members.setdefault(find(i), []).append(i)
    xfam = 0
    for idxs in members.values():
        if any(i >= native_count for i in idxs):  # require >=1 independent CLI member in the cluster
            xfam = max(xfam, len(known_families(families[i] for i in idxs)))
    return xfam, decidable


def _eligible_indices(derivations, assessments):
    # Check duplicates on the unfiltered records. The method field is specific
    # to this executor, while assessed_indices is shared with other consumers.
    if not isinstance(assessments, list):
        return []
    assessed = assessed_indices(derivations, assessments)
    methods = {a["index"] for a in assessments if isinstance(a, dict) and type(a.get("index")) is int
               and isinstance(a.get("observed_method"), str) and a["observed_method"].strip()
               and 0 <= a["index"] < len(derivations) and reviewed_inputs(derivations[a["index"]], a)
               and ("answer_support" not in a or answer_supported(derivations[a["index"]], a))}
    return [i for i in assessed if i in methods and valid_derivation_transport(derivations[i])]


def _cluster_answer(answer, derivations, indices, decimal_semantics):
    # A representative alone cannot authorize a second, explicitly contradictory
    # scalar. Other canonical formats still require substantive equivalence review.
    answers = [_answer_text(derivations[i].get("canonical_answer")) for i in indices]
    if not answers or not all(answers):
        return False
    values = {exact_scalar(text, decimal_semantics) for text in [answer, *answers]}
    if len(values - {None}) > 1:
        return False
    represented = False
    for text in set(answers):
        agreement = _answer_agreement(answer, text, decimal_semantics)
        if agreement is False:
            return False
        represented |= agreement is True
    return represented


def _answer_agreement(a, b, decimal_semantics):
    left, right = _answer_text(a), _answer_text(b)
    if not left or not right:
        return False
    if left == right:
        return True
    x, y = exact_scalar(left, decimal_semantics), exact_scalar(right, decimal_semantics)
    if x is not None and y is not None:
        return x == y
    return equivalent_forms(left, right, decimal_semantics)


def _same_answer(a, b, decimal_semantics):
    return _answer_agreement(a, b, decimal_semantics) is True


def _supports_answer(cmp, decimal_semantics):
    return (cmp.get("adjudicated_matches_majority") is True and bool(_answer_text(cmp.get("adjudication_reason")))
            and _same_answer(cmp.get("majority_answer"), cmp.get("correct_answer_adjudicated"), decimal_semantics))


def claim_status(cmp: dict, derivations: list[dict], families: list[str],
                 native_count: int = 0, decimal_semantics=None) -> tuple[bool, str, int]:
    eligible = _eligible_indices(derivations, cmp.get("independence_assessments", []))
    if cmp.get("assessment_input_sha256") != hashlib.sha256(json.dumps(derivations, ensure_ascii=False, sort_keys=True).encode()).hexdigest():
        eligible = []
    raw_indices = cmp.get("majority_indices", [])
    valid_indices = (isinstance(raw_indices, list) and all(type(i) is int and 0 <= i < len(derivations) for i in raw_indices)
                     and len(set(raw_indices)) == len(raw_indices))
    idx = sorted(i for i in raw_indices if i in eligible) if valid_indices else []
    answer = _answer_text(cmp.get("majority_answer"))
    representative = _cluster_answer(answer, derivations, idx, decimal_semantics)
    adjudicated = len(idx) >= 2 and type(cmp.get("majority_size")) is int and cmp["majority_size"] == len(raw_indices) and _supports_answer(cmp, decimal_semantics)
    # A missing form neither vetoes a reviewed lane nor extends CAS coverage to it.
    # Only selected evidence can substantiate or contradict the proposed answer.
    forms = [derivations[i].get("checkable_form", "") for i in idx]
    checks = [equivalent_forms(a, b, decimal_semantics) for a, b in combinations(forms, 2)]
    bindings = [equivalent_forms(answer, form, decimal_semantics) for form in forms]
    bindings.extend(equivalent_forms(derivations[i].get("canonical_answer"), form, decimal_semantics)
                    for i, form in zip(idx, forms))
    conflict = False in checks or False in bindings
    verified = bool(checks) and all(checks) and all(bindings)
    accepted = idx if adjudicated and representative and not conflict else []
    cmp["accepted_indices"] = accepted
    return bool(accepted), "cas" if verified or conflict else "llm", len(known_families(families[i] for i in accepted))


# --------------------------------------------------------------------------------------
# Prompts (mirror Executor 1's vPrompt/cmpPrompt/tiePrompt; comparator schema extended for R1/R2).
# --------------------------------------------------------------------------------------
_DERIVE_SYSTEM = (
    "Derive the requested result blindly from the neutral question and raw inputs. Do not assume any answer. "
    "Return ONLY one JSON object with canonical_answer, derivation (the full written derivation, as it would "
    "appear in a paper appendix: every mathematical step stated explicitly, with all premises, conventions, "
    "applicability and diagnostic limits; do not abbreviate it), derivation_summary "
    "(optional navigation summary), confidence (high|medium|low), and checkable_form (strict sympy expression "
    "or empty for non-algebraic answers). Include complete computation source and actual output if used; "
    "say unavailable when actual execution records are unavailable. Never invent execution or provenance."
)
_COMPARE_SYSTEM = (
    "You are an impartial comparator+adjudicator. You are given the canonical answers of candidate derivations of one "
    "claim. Decide which are MATHEMATICALLY EQUIVALENT (not string-equal; e.g. -pi/(4mu) == -(1/4)pi/mu). "
    "Then INDEPENDENTLY RECOMPUTE the answer yourself. Use the same canonical format as majority_answer when equal. Output ONLY a single fenced ```json block with "
    'EXACTLY these keys: "majority_answer" (canonical answer of the largest equivalent cluster), '
    '"majority_size" (int), "majority_indices" (array of the 0-based input indices in that cluster), '
    '"all_equivalent" (bool), "outliers" (each non-majority index + its specific error, or "none"), '
    '"correct_answer_adjudicated" (your independently recomputed canonical answer alone in the requested format), '
    '"adjudication_reason" (one sentence explaining the recomputation), '
    '"adjudicated_matches_majority" (bool: does YOUR recomputed answer equal majority_answer?). '
    "No prose outside the json block."
)
_COMBINED_SYSTEM = (
    "You are an impartial comparator+adjudicator. You are given candidate derivations of one "
    "claim. Decide which are MATHEMATICALLY EQUIVALENT (not string-equal; e.g. -pi/(4mu) == -(1/4)pi/mu). "
    "Then INDEPENDENTLY RECOMPUTE the answer yourself. Use the same canonical format as majority_answer when equal. Output ONLY a single fenced ```json block with "
    'EXACTLY these keys: "majority_answer" (canonical answer of the largest equivalent cluster), '
    '"majority_size" (int), "majority_indices" (array of the 0-based input indices in that cluster), '
    '"all_equivalent" (bool), "outliers" (each non-majority index + its specific error, or "none"), '
    '"correct_answer_adjudicated" (your independently recomputed canonical answer alone in the requested format), '
    '"adjudication_reason" (one sentence explaining the recomputation), '
    '"adjudicated_matches_majority" (bool: does YOUR recomputed answer equal majority_answer?). '
    "Include independence_assessments and method_risk_assessments as required by the user prompt. No prose outside the json block."
)
_ASSESS_SYSTEM = (
    "You review one written derivation of a claim, supplied as a document. "
    "Read the whole document before writing your assessment. Output ONLY a single fenced ```json block with the key \"independence_assessments\": "
    "an array holding exactly one assessment, for the lane index named in the user prompt. No prose outside the json block."
)
_RISK_SYSTEM = (
    "You review a declared shared failure mode across two written derivations of a claim, supplied as documents. "
    "Read both documents completely before writing your assessment. Output ONLY a single fenced ```json block with the key "
    "\"method_risk_assessments\": an array holding exactly one assessment, for the index pair named in the user prompt. "
    "No prose outside the json block."
)


def _derive_prompt(ctx: str, c: dict, method: str) -> str:
    return (
        f"{ctx}\n\nBLIND TASK (derive from scratch; the answer is NOT given):\n{c['statement']}\n\n"
        f"Suggested route: {method or '(choose any rigorous route)'}\n\n"
        f"Report canonical_answer in EXACTLY this format: {c['report_format']}\n"
        "Use only these inputs. No browsing, other sessions, tools or original implementation reruns."
    )


def _tiebreak_prompt(ctx: str, c: dict, method: str, prior: list[dict]) -> str:
    # Prior answers are deliberately withheld: asking a reader to ignore them does not un-anchor input.
    return _derive_prompt(ctx, c, method)


_CONTIGUOUS_SPAN = ("Every source_span is one contiguous exact copy of text as read: never join separate passages, never shorten "
                    "it with \"...\" or an ellipsis, never paraphrase; quote a shorter passage instead. ")


def _lane_entry(d: dict, family: str, index: int) -> dict:
    """One lane as every comparator request carries it. Byte-identical copies only consume the request
    budget: original_assistant_output equals transport.raw_output; derivation_context appears only when it
    differs from the structured derivation, and then the lane's transport names it instead of repeating
    the same raw output (packet_transport). No concatenated assessment_source is shipped: source_material()
    is the span check, reading the same texts. Entries are encoded with sorted keys so the transport
    appears to the comparator byte for byte as that check encodes it. transport.captured_records are
    carried per record by packet_transport: a record whose bytes are proven equal to a shipped field or to
    the stream's terminal event goes by reference (path, sha256, size from artifact_refs); a live stream
    is shown as its content, the lane's own text replaced by a reference to the shipped field it is proven
    equal to, every other block and field verbatim; only ids, timing/usage/cost counters, status,
    token-counter and rate-limit events, stream markers, empty thinking and thinking signatures are left
    out; anything else stays inline."""
    entry = {k: v for k, v in d.items() if k != "original_assistant_output"}
    entry.update(index=index, family=family, transport=packet_transport(d))
    context = derivation_body(d)
    if context != d.get("derivation"):
        entry["derivation_context"] = context
    return entry


def _encoded(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


_MATERIAL_RULES = (
    "Read the complete written derivation together with its recorded request, recorded output text and run records. "
    "The structured derivation field is unchanged; transport.raw_output is the recorded output text exactly as returned. "
    "derivation_context is present only when that output holds assistant text outside the selected JSON object; it is then that complete "
    "recorded output text, and the lane's transport marks raw_output_given_as=derivation_context instead of repeating the same bytes. "
    "transport.captured_records states for each captured file how it is carried: inline (content verbatim), by_reference "
    "(ref = path, sha256, size, with the equality proven at assembly), or content_blocks for a run's event log: its entries in "
    "recorded order, where a text value given as {equals, sha256} is exactly the complete named shipped field (proven equal at "
    "assembly) and every other entry and field is verbatim; only bookkeeping is not shown (ids, timestamps, usage, cost and "
    "timing counters, status, counter and rate-limit entries, start/stop markers, empty blocks of the model's internal notes and opaque signature fields). "
    "Check whether earlier text contains necessary steps, contradictions, repetitions or unrelated commentary. "
    "Do not assume all text is a derivation, or that one selected JSON field contains every necessary step. "
    "If the JSON already contains the complete derivation, retain that contract and substantively explain coverage of earlier text. "
    "Summaries, author assertions of freshness and labels cannot substitute for the written material itself. "
)


def _material_section(entries: list[dict], frozen: Optional[dict] = None) -> str:
    """The lane material of one request: inline as JSON, or, when it does not fit one request, as frozen part
    files the comparator reads completely with the Read tool."""
    if frozen is None:
        return "FULL_DERIVATION_RECORDS_JSON:\n" + _encoded(entries) + "\n\n"
    lines = ["FULL_DERIVATION_RECORDS_FILES:"]
    for entry in entries:
        parts = frozen[entry["index"]]
        lines.append(f"lane #{entry['index']}: {len(parts)} part files; joined, they are this lane's record encoded as one JSON object")
        lines += [f"  {f['path']} (sha256 {f['sha256']}, {f['size']} bytes, {f['lines']} lines)" for f in parts]
    return "\n".join(lines) + (
        "\n\nThis document is too long for one message, so it is stored on disk as the part files listed above, whose bytes "
        "and sha256 were fixed before you started. Open every listed part with the Read tool so that each line of each part is "
        "shown to you, from the first line to the last (one Read call holds a part; offset and limit are fine as long as every line "
        "is shown). The parts are consecutive pieces of one JSON text: put the lines of all parts of a lane together in the listed "
        "order with nothing between them (a piece ends after each \\n escape or after at most "
        f"{WRAP_CHARS} characters, never inside an escape). The assessment is used only if every line of every listed file was "
        "shown to you by the Read tool, so finish reading all parts first and write the assessment in your last message, after the "
        "last Read. Do not use other files or tools instead.\n\n")


def _assess_prompt(ctx: str, c: dict, entry: dict, frozen: Optional[dict] = None) -> str:
    i = entry["index"]
    return (
        f"{ctx}\n\nClaim:\n{c['statement']}\nExpected canonical format: {c['report_format']}\n\n"
        f"This request holds the complete material of ONE candidate derivation, lane #{i} (recorded model family {entry['family']}). "
        "Each lane is assessed in its own request holding that lane's complete material; equivalence and adjudication are decided separately.\n\n"
        + _material_section([entry], frozen) + _MATERIAL_RULES + (REVIEW if c.get("verified_inputs") else "") +
        f"Provide independence_assessments with exactly one entry, index {i}. "
        "It has booleans input_independent, execution_independent, construction_independent, method_applicable, diagnostic; "
        "unresolved_defects (array); observed_method (source-grounded description, not the hint); evidence with input, execution, "
        "construction, applicability, diagnostic. Each entry quotes an exact source_span plus a substantive reason: construction/applicability/diagnostic MUST quote, when derivation_context is present, its text OUTSIDE every answer-shaped JSON object (the selected one and any other decodable JSON object with a canonical_answer or derivation_summary key, e.g. drafts or wrappers), or the COMPLETE structured derivation body as read; the fields of those objects are never derivation steps; input/execution may also quote the transport record exactly as shown (request, raw_output, invocation, captured_records) or any of its decoded string values, or derivation_summary. "
        + _CONTIGUOUS_SPAN + "Equivalence between answers is decided elsewhere from the stated answers only, so say here whether the written steps of this "
        "derivation arrive at its stated canonical_answer: answer_support {supports_canonical_answer:boolean, source_span (the concluding "
        "steps as written, quoted under the construction rule), reason}; false when the written steps reach a different result, "
        "contradict it or do not reach it. "
        "Reject missing written steps or records, failed invocations, copied text (from another lane, the inputs, or any supplied or known solution), reruns of the original code, contaminated inputs, "
        "known relevant defects and non-diagnostic checks. Same/similar methods, same family and shared legitimate libraries alone do not reject. "
        "Missing material is unavailable, never approval."
    )


def _risk_prompt(ctx: str, c: dict, entries: list[dict], frozen: Optional[dict] = None) -> str:
    pair = [e["index"] for e in entries]
    return (
        f"{ctx}\n\nClaim:\n{c['statement']}\nExpected canonical format: {c['report_format']}\n\n"
        f"This request holds the complete material of TWO candidate derivations, lanes #{pair[0]} and #{pair[1]}.\n\n"
        + _material_section(entries, frozen) + _MATERIAL_RULES +
        f"Explicit method risk required: {c.get('requires_method_diversity') is True}. Declared risk: {json.dumps(c.get('method_diversity_risk', ''), ensure_ascii=False)}. "
        f"Provide method_risk_assessments with exactly one entry, indices {pair}: {{indices:[i,j], addresses_shared_failure:boolean, methods_distinct:boolean (actual mechanisms, never hint labels), risk:string, method_analysis:string, "
        "evidence:[{index,source_span,reason} from each lane's derivation_context text outside every decodable answer-shaped JSON object when present or its COMPLETE structured derivation BODY as read, never fields of those objects, request or metadata]}. " + _CONTIGUOUS_SPAN + "Approval must explain with both actual derivations why the declared shared "
        "failure mode is independently tested or avoided through substantively distinct mechanisms; differently named hints or rewordings do not establish orthogonality. "
        "When required, copy the declared risk verbatim into risk once per unordered pair and explain the test in method_analysis. "
        "Missing material or unsupported risk assessment is unavailable, never approval."
    )


def _combined_prompt(ctx: str, c: dict, derivations: list[dict], families: list[str]) -> str:
    """One request holding every lane's complete material: clustering, recomputation, every lane's assessment
    and any method risk in one comparator context, as when every lane fits one request."""
    listing = "\n".join(f'[#{i}] (family={families[i]}) canonical_answer="{d["canonical_answer"]}" | {d["derivation_summary"]}'
                        for i, d in enumerate(derivations))
    # Entries exactly as the earlier single request carried them: the listing above names each index.
    packet = [{k: v for k, v in _lane_entry(d, families[i], i).items() if k != "index"} | ({"index": d["index"]} if "index" in d else {})
              for i, d in enumerate(derivations)]
    return (
        f"{ctx}\n\nClaim:\n{c['statement']}\nExpected canonical format: {c['report_format']}\n\n"
        f"{len(derivations)} candidate derivations with recorded model-family metadata:\n{listing}\n\n"
        "FULL_DERIVATION_RECORDS_JSON:\n" + json.dumps(packet, ensure_ascii=False, sort_keys=True) + "\n\n"
        "Read the COMPLETE original derivations and runtime-observed requests, raw outputs and execution records. "
        "The structured derivation field is unchanged; transport.raw_output is the exact original assistant output. "
        "derivation_context is present only when that output holds assistant text outside the selected JSON object; it is then that complete "
        "original output, and the lane's transport marks raw_output_given_as=derivation_context instead of repeating the same bytes. "
        "transport.captured_records states for each captured file how it is carried: inline (content verbatim), by_reference "
        "(ref = path, sha256, size, with the equality proven at assembly), or content_blocks for a live stream: its content in "
        "emission order, where a text value given as {equals, sha256} is exactly the complete named shipped field (proven equal at "
        "assembly) and every other block and field is verbatim; only ids, timestamps, usage, cost and timing counters, status, "
        "token-counter and rate-limit events, stream markers, empty thinking blocks and thinking signatures are not shown. "
        "Check whether earlier text contains necessary steps, contradictions, repetitions or unrelated commentary. "
        "Do not assume all text is a derivation, or that one selected JSON field contains every necessary step. "
        "If the JSON already contains the complete derivation, retain that contract and substantively explain coverage of earlier text. "
        "Summaries, author assertions of freshness and labels cannot substitute for original material. "
        + (REVIEW if c.get("verified_inputs") else "") +
        "Cluster by mathematical equivalence, independently recompute, and provide independence_assessments for EVERY index. "
        "majority_answer must be an exact canonical_answer representative from its majority_indices; no empty or unenumerated cluster can converge. "
        "Each has booleans input_independent, execution_independent, construction_independent, method_applicable, diagnostic; "
        "unresolved_defects (array); observed_method (source-grounded description, not the hint); evidence with input, execution, "
        "construction, applicability, diagnostic. Each entry quotes an exact source_span plus a substantive reason: construction/applicability/diagnostic MUST quote, when derivation_context is present, its text OUTSIDE every answer-shaped JSON object (the selected one and any other decodable JSON object with a canonical_answer or derivation_summary key, e.g. drafts or wrappers), or the COMPLETE structured derivation body as read; the fields of those objects are never derivation steps; input/execution may also quote the transport record exactly as shown (request, raw_output, invocation, captured_records) or any of its decoded string values, or derivation_summary. "
        "Reject absent original steps/transport, failed invocations, copied reasoning, original-code reruns, contaminated inputs, "
        "known relevant defects and non-diagnostic checks. Same/similar methods, same family and shared legitimate libraries alone do not reject. "
        f"Explicit method risk required: {c.get('requires_method_diversity') is True}. Declared risk: {json.dumps(c.get('method_diversity_risk', ''), ensure_ascii=False)}. "
        "Provide method_risk_assessments: array of {indices:[i,j], addresses_shared_failure:boolean, methods_distinct:boolean (actual mechanisms, never hint labels), risk:string, method_analysis:string, "
        "evidence:[{index,source_span,reason} from each lane's derivation_context text outside every decodable answer-shaped JSON object when present or its COMPLETE structured derivation BODY as read, never fields of those objects, request or metadata]}. " + _CONTIGUOUS_SPAN + "Approval must explain with both actual derivations why the declared shared "
        "failure mode is independently tested or avoided through substantively distinct mechanisms; differently named hints or rewordings do not establish orthogonality. "
        "When required, copy the declared risk verbatim into risk once per unordered pair and explain the test in method_analysis. "
        "Missing material or unsupported risk assessment is unavailable, never approval."
    )


def _joint_prompt(ctx: str, c: dict, derivations: list[dict], families: list[str]) -> str:
    listing = "\n".join(f'[#{i}] (family={families[i]}) canonical_answer="{d["canonical_answer"]}" | {d["derivation_summary"]}'
                        for i, d in enumerate(derivations))
    return (
        f"{ctx}\n\nClaim:\n{c['statement']}\nExpected canonical format: {c['report_format']}\n\n"
        f"{len(derivations)} candidate answers with recorded model-family metadata:\n{listing}\n\n"
        "Cluster these canonical answers by mathematical equivalence and independently recompute the answer. "
        "majority_answer must be an exact canonical_answer representative from its majority_indices; no empty or unenumerated cluster can converge. "
        "The complete original material of each lane is assessed in separate requests, one lane per request, and the summaries above are "
        "navigation only; do not assess independence here."
    )


# --------------------------------------------------------------------------------------
# Backend runner adapter — invokes review-swarm's run_multi_task.py once per (spec, prompt).
# Injectable: the gate takes any callable run(spec, system, prompt, tag) -> str|None.
# --------------------------------------------------------------------------------------
RunFn = Callable[[str, str, str, str], Optional[str]]

# A provider safeguard stop is a refusal of this request, not an empty derivation and not an
# infrastructure failure. The CLI reports it as stop_reason "refusal" in the stream and, when it
# gives up, as an "API Error: ... safeguards flagged this message ... Details: `[code]`" text.
_PROVIDER_STOP_TEXT = re.compile(r"safeguards flagged this message")
_PROVIDER_STOP_DETAIL = re.compile(r"Details:\s*`?\[(\w+)\]")


def provider_stop(raw: Optional[str] = None, attempts: Optional[Path] = None) -> Optional[dict]:
    """Return the provider refusal recorded in returned text or captured stream records, else None."""
    texts, stopped, details = [], False, set()
    if isinstance(raw, str) and not parse_derivation(raw):
        texts.append(raw)  # a returned derivation is never read as an error message
    for path in sorted(attempts.glob("run.*/*")) if attempts is not None else []:
        try:
            body = path.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            continue
        if path.suffix == ".log":  # error and stderr logs; answer text files are not scanned
            texts.append(body)
            continue
        if path.suffix != ".jsonl":
            continue
        for line in body.splitlines():
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if not isinstance(record, dict):
                continue
            event = record.get("event") if record.get("type") == "stream_event" else None
            delta = event.get("delta") if isinstance(event, dict) else None
            message = record.get("message") if record.get("type") == "assistant" else None
            for carrier in (delta, message, record if record.get("type") == "result" else None):
                if isinstance(carrier, dict) and carrier.get("stop_reason") == "refusal":
                    stopped = True
                    category = (carrier.get("stop_details") or {}).get("category") if isinstance(carrier.get("stop_details"), dict) else None
                    if isinstance(category, str) and category:
                        details.add(category)
            if record.get("type") == "result" and record.get("is_error") and isinstance(record.get("result"), str):
                texts.append(record["result"])
    lines = [line.strip() for t in texts for line in t.splitlines() if _PROVIDER_STOP_TEXT.search(line)]
    if not stopped and not lines:
        return None
    details |= {m for t in texts if _PROVIDER_STOP_TEXT.search(t) for m in _PROVIDER_STOP_DETAIL.findall(t)}
    return {"stop_reason": "provider_refusal", "details": sorted(details),
            "message": lines[0] if lines else None}


def _check_blind_command(directory, output, model):
    """Match the mode and model to the command in the verified capture, not a label in meta."""
    payload = json.loads(Path(str(output) + ".runtime-observation.json").read_bytes(),
                         object_pairs_hook=_unique_keys)["payload"]
    trace = directory / "trace.jsonl"
    events = (json.loads(line, object_pairs_hook=_unique_keys)
              for line in trace.read_text(encoding="utf-8").split("\n") if line)
    commands = [event["cmd"] for event in events if isinstance(event, dict) and "cmd" in event]
    if len(commands) != 1 or not isinstance(commands[0], list):
        raise ValueError("missing or ambiguous blind runner command")
    cmd = commands[0]
    encoded = json.dumps(cmd, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    if (hashlib.sha256(encoded).hexdigest() != payload["command_sha256"] or payload.get("workspace")
            or cmd.count("--tool-mode") != 1 or ("--tool-mode", "none") not in zip(cmd, cmd[1:])
            or cmd.count("--model") != int(bool(model))
            or (model and ("--model", model) not in zip(cmd, cmd[1:]))
            or set(cmd) & {"--workspace-dir", "--add-dir", "--tools", "--include-operator-context", "--load-operator-context"}):
        raise ValueError("observed command does not establish blind delivery on the requested model")
    return str(trace)


class MultiTaskRunner:
    def __init__(self, *, runner_path: Path, work_dir: Path, timeout: int, tools: bool,
                 config: Optional[str], python_exe: str = sys.executable, live_capture: bool = True,
                 context_tokens: int = 200000, context_bytes: Optional[int] = None,
                 agents_file: Optional[Path] = None):
        self.agents_file = str(agents_file.resolve()) if agents_file else None
        self.runner_path = runner_path.resolve()
        self.work_dir = work_dir.resolve()
        self.timeout = timeout
        self.tools = tools
        self.config = config
        self.python_exe = python_exe
        self.live_capture = live_capture
        self.request_budgets = request_budgets(context_tokens, context_bytes)
        self.invocations: dict[str, dict] = {}
        self._sessions = set()
        self._session_lock = threading.Lock()

    def register_session(self, capacity: dict) -> None:
        # An observed continuation belongs to one invocation. A different
        # invocation must not inherit its context, even across roles or claims.
        identity = capacity.get("session_identity")
        if identity:
            with self._session_lock:
                key = tuple(identity)
                if key in self._sessions:
                    raise ValueError("unavailable: reused reviewer session across independent invocations")
                self._sessions.add(key)

    def run(self, spec: str, system: str, prompt: str, tag: str) -> Optional[str]:
        return self._invoke(spec, system, prompt, tag, blind=system == _DERIVE_SYSTEM)

    def run_blind(self, spec, system, prompt, tag):
        return self._invoke(spec, system, prompt, tag, blind=True)

    def run_reading(self, spec: str, system: str, prompt: str, tag: str, material_dir: Path) -> Optional[str]:
        """A comparator call that reads frozen lane material: only read-only file tools (Read, Glob, Grep),
        working directory = the frozen material directory, live capture so every read and its returned
        content is recorded."""
        return self._invoke(spec, system, prompt, tag, cwd=Path(material_dir), read_only_tools=True)

    def _invoke(self, spec: str, system: str, prompt: str, tag: str, *, cwd: Optional[Path] = None,
                read_only_tools: bool = False, blind: bool = False) -> Optional[str]:
        try:
            spec = launcher.authorize_model(spec, agents_file=self.agents_file)
            backend = family_of(spec)
            if self.config or self.tools:
                raise ValueError("non-browsing runner disallows tool or config overrides")
            if blind:
                if backend not in _BLIND_BACKENDS or read_only_tools:
                    raise ValueError("blind derivation requires a non-browsing runner without config overrides")
                bound = validate_request_bytes(system, prompt, self.request_budgets)
                if bound + OUTPUT_RESERVE > self.request_budgets["context_tokens"]:
                    raise ValueError("blind input exceeds the complete request budget")
        except (OSError, ValueError) as exc:
            self.invocations[tag] = {"exit_code": None, "model": spec, "unavailable": str(exc)}
            print(f"unavailable: {exc}", file=sys.stderr)
            return None
        parent = self.work_dir / tag.replace("/", "__")
        parent.mkdir(parents=True, exist_ok=True)
        d = Path(tempfile.mkdtemp(prefix="invocation-", dir=parent))
        sysf, promptf, outf = d / "system.txt", d / "prompt.txt", d / "out.txt"
        outf.unlink(missing_ok=True)
        sysf.write_text(system, encoding="utf-8")
        promptf.write_text(prompt, encoding="utf-8")
        cmd = [
            self.python_exe, str(self.runner_path),
            "--out-dir", str(d), "--system", str(sysf), "--prompt", str(promptf),
            "--models", spec, "--backend-output", f"{backend}={outf}",
            "--output-prefix", "d", "--timeout-secs", str(self.timeout), "--max-attempts", "1", "--no-parallel",
            "--context-tokens", str(self.request_budgets["context_tokens"]),
        ]
        agents_file = self.agents_file
        if blind:
            # Preserve the project roster when launching outside its checkout.
            # The outer call has already checked all applicable policy layers.
            if not agents_file:
                roster_path, _ = launcher._find_agents_file()
                if roster_path:
                    agents_file = str(roster_path)
        if agents_file:
            cmd += ["--agents-file", agents_file]
        if (blind or self.live_capture) and backend == "claude":
            cmd.append("--claude-live-capture")
        if blind:
            cmd += ["--backend-tool-mode", f"{backend}=none"]
        elif read_only_tools:
            cmd += ["--backend-tool-mode", f"{backend}=review"]
        # Hermetic run: the runner otherwise auto-discovers .nullius/review-swarm.json up the git
        # tree (exactly where this skill runs) and would bleed REVIEW config — flipping on the review
        # contract sanitizers + injecting tool modes — into the derivation pass. Disabling auto-config
        # leaves the user and project model authorization rules active.
        env = {**os.environ, "REVIEW_SWARM_NO_AUTO_CONFIG": "1"}
        try:
            # The launcher owns the deadline and process-group cleanup. A
            # competing timer here can kill it before it stops its children.
            if blind:
                with tempfile.TemporaryDirectory(prefix="blind-") as scratch:
                    cwd = Path(scratch).resolve()
                    proc = subprocess.run(cmd, capture_output=True, text=True, check=False, env=env, cwd=cwd)
            else:
                proc = subprocess.run(cmd, capture_output=True, text=True, check=False, env=env, cwd=cwd)
            self.invocations[tag] = {"exit_code": proc.returncode, "model": spec, "stdout": proc.stdout, "stderr": proc.stderr,
                                     "system": str(sysf), "prompt": str(promptf), "output": str(outf),
                                     "work_dir": str(d), "meta": str(d / "meta.json")}
            # Checked before the exit code: after a stop the CLI may continue once and exit 0.
            stop = provider_stop(attempts=Path(str(outf) + ".attempts"))
            if stop:
                self.invocations[tag]["provider_stop"] = stop
                return None
            if proc.returncode != 0:
                try:
                    agents = json.loads((d / "meta.json").read_text(encoding="utf-8")).get("agents", [])
                except (OSError, ValueError, AttributeError):
                    agents = []
                if isinstance(agents, list) and any(isinstance(agent, dict) and
                        agent.get("failure_reason") == "response_token_limit" for agent in agents):
                    self.invocations[tag]["response_token_limit"] = True
                return None
        except (OSError, UnicodeError) as exc:
            self.invocations[tag] = {"exit_code": None, "model": spec, "work_dir": str(d),
                                     "meta": str(d / "meta.json"), "unavailable": str(exc)}
            return None
        if blind:
            invocation = self.invocations[tag]
            try:
                [agent] = json.loads((d / "meta.json").read_text(encoding="utf-8"), object_pairs_hook=_unique_keys)["agents"]
                expected = launcher._classify_model(spec)
                if (not isinstance(agent, dict) or agent.get("success") is not True
                        or agent.get("variant") != "canonical" or agent.get("fallback_reason")
                        or agent.get("execution_tool_mode") != "none" or agent.get("input_truncated") is not False
                        or agent.get("resolved") != {"backend": backend, "model": expected[1]}
                        or agent.get("backend") != backend or not agent.get("capture_receipt")):
                    raise ValueError("blind lane lacks an untruncated no-tool execution on the requested route")
                capacity = validate_request_capacity(system, prompt, invocation, self.request_budgets,
                                                     expected_working_directory=cwd)
                self.register_session(capacity)
                trace = _check_blind_command(d, outf, expected[1])
                invocation.update(execution_tool_mode="none", trace=trace, reported_model=agent.get("reported_model"),
                                  resolved=agent["resolved"], capacity=capacity)
            except (OSError, KeyError, ValueError, TypeError) as exc:
                invocation["unavailable"] = str(exc)
                return None
        if not outf.exists():
            return None
        try:
            txt = outf.read_bytes().decode("utf-8")
        except (OSError, UnicodeError):
            return None
        return txt if txt.strip() else None


# --------------------------------------------------------------------------------------
# The gate (per claim) — cross-model derive -> adjudicate -> diversity-first tie-break to converge.
# --------------------------------------------------------------------------------------
def _aggregate_judges(verdicts: list, n_derivations: int, derivations: Optional[list[dict]] = None,
                      decimal_semantics=None, *, declared_risk=None) -> tuple:
    """Require a majority of the entire panel for one cluster, assessed subset and answer.

    The reply count is descriptive only. Unavailable seats remain in the denominator.
    A single reply retains its assessments for diagnostics even on a veto.
    """
    ok = [v for v in verdicts if v]
    if len(verdicts) == 1 and ok:
        result = dict(ok[0])
        result["adjudicated_matches_majority"] = _supports_answer(result, decimal_semantics)
        return result, 1
    need = len(verdicts) // 2 + 1
    ballots = []
    clusters = {}
    for v in ok:
        raw = v.get("majority_indices")
        if (not isinstance(raw, list) or type(v.get("majority_size")) is not int
                or len(raw) != v["majority_size"] or len(raw) < 2
                or any(type(i) is not int or not 0 <= i < n_derivations for i in raw)
                or len(set(raw)) != len(raw)):
            continue
        cluster = tuple(sorted(raw))
        clusters[cluster] = clusters.get(cluster, 0) + 1
        if not _supports_answer(v, decimal_semantics):
            continue
        lanes = cluster
        if derivations is not None:
            eligible = _eligible_indices(derivations, v.get("independence_assessments", []))
            lanes = tuple(i for i in eligible if i in cluster)
            if len(lanes) < 2 or not _cluster_answer(v["majority_answer"], derivations, lanes, decimal_semantics):
                continue
        ballots.append((cluster, lanes, v))

    for cluster, lanes, candidate in ballots:
        backers = [v for other, assessed, v in ballots if other == cluster and assessed == lanes
                   and _same_answer(candidate["majority_answer"], v["majority_answer"], decimal_semantics)]
        if len(backers) < need:
            continue
        # Keep one complete winning ballot. A risk pair also needs a majority
        # of the original panel among these same backers, once per judge.
        result = dict(candidate)
        if derivations is not None:
            pair_votes = {}
            for v in backers:
                risks = v.get("method_risk_assessments", [])
                for r in valid_method_risks(derivations, list(lanes), risks, declared_risk=declared_risk):
                    pair_votes.setdefault(tuple(sorted(r["indices"])), []).append((v, r))
            winning = [votes for votes in pair_votes.values() if len(votes) >= need]
            # The published answer, reason and pair evidence come from the same examiner.
            witness = winning[0][0][0] if winning else candidate
            result = dict(witness)
            result["method_risk_assessments"] = [r for votes in winning for v, r in votes if v is witness]
        result["all_equivalent"] = sum(v.get("all_equivalent") is True for v in backers) >= need
        result["outliers"] = " || ".join(f"judge{j}: {v.get('outliers', '')}" for j, v in enumerate(ok))
        return result, len(ok)
    # Retain a proposed majority cluster for diagnostics even if its adjudication failed.
    proposed = next((list(k) for k, count in clusters.items() if count >= need), [])
    return {**SAFE_CMP, "majority_indices": proposed, "majority_size": len(proposed),
            "outliers": f"no complete joint majority across {len(verdicts)} judges"}, len(ok)


# Carriage only, never acceptance: material is read from frozen files only when its bytes exceed the token
# window even at this many bytes per token; below that it travels inline and observed usage decides.
INLINE_BYTES_PER_TOKEN = 4


def _plan_requests(c, ctx, derivations, families, budgets, material_root, single_observed: bool = False):
    """Every comparator request of one comparison, decided before any comparator starts. When every lane fits
    one request, that single request holds every lane's complete material (clustering, recomputation, every
    assessment and any method risk in one context, as before). Otherwise there is a joint
    equivalence/adjudication request over the canonical answers, one assessment request per lane holding that
    lane's complete material, and, for an explicit method risk, one request per lane pair holding both complete
    materials. Such a request carries its material inline when it fits the byte budget; above it, still inline
    ("inline_observed") and admitted only on the comparator's observed token usage within the window with no
    compaction; only material whose bytes exceed INLINE_BYTES_PER_TOKEN times the token window is frozen to
    read-only part files (bytes + sha256) in a directory of that request's own, holding only its lanes.
    Length decides only how material is carried, never whether it is assessed."""
    combined = _combined_prompt(ctx, c, derivations, families)
    try:
        validate_request_bytes(_COMBINED_SYSTEM, combined, budgets)
        return [{"kind": "combined", "lanes": tuple(range(len(derivations))), "system": _COMBINED_SYSTEM,
                 "mode": "inline", "prompt": combined}]
    except ValueError:
        pass
    # Above the byte budget the single request still holds every lane when every judge observes token usage;
    # _compare falls back to the split form only when its observed usage exceeds the window.
    if single_observed and len((_COMBINED_SYSTEM + combined).encode("utf-8")) <= INLINE_BYTES_PER_TOKEN * budgets["context_tokens"]:
        return [{"kind": "combined", "lanes": tuple(range(len(derivations))), "system": _COMBINED_SYSTEM,
                 "mode": "inline_observed", "prompt": combined}]
    entries = [_lane_entry(d, families[i], i) for i, d in enumerate(derivations)]
    plans = [{"kind": "joint", "lanes": (), "system": _COMPARE_SYSTEM, "mode": "inline",
              "prompt": _joint_prompt(ctx, c, derivations, families)}]
    groups = [("lane", (i,)) for i in range(len(entries))]
    if c.get("requires_method_diversity") is True:
        groups += [("pair", pair) for pair in combinations(range(len(entries)), 2)]
    for kind, lanes in groups:
        chosen = [entries[i] for i in lanes]
        system = _ASSESS_SYSTEM if kind == "lane" else _RISK_SYSTEM
        build = (lambda f, chosen=chosen: _assess_prompt(ctx, c, chosen[0], f)) if kind == "lane" else (lambda f, chosen=chosen: _risk_prompt(ctx, c, chosen, f))
        prompt = build(None)
        try:
            validate_request_bytes(system, prompt, budgets)
            plans.append({"kind": kind, "lanes": lanes, "system": system, "mode": "inline", "prompt": prompt})
            continue
        except ValueError:
            pass
        # Above the conservative byte budget the complete material still travels inline unless even a lower
        # estimate of its tokens exceeds the window; whether it fitted is then decided by observed usage.
        if len((system + prompt).encode("utf-8")) <= INLINE_BYTES_PER_TOKEN * budgets["context_tokens"]:
            plans.append({"kind": kind, "lanes": lanes, "system": system, "mode": "inline_observed", "prompt": prompt})
            continue
        plan = {"kind": kind, "lanes": lanes, "system": system, "mode": "files", "prompt": None}
        if material_root is not None:
            directory = material_root / ("-".join([kind] + [str(i) for i in lanes]))
            frozen = {i: freeze_material(_encoded(entries[i]), directory, f"lane-{i}") for i in lanes}
            plan.update(prompt=build(frozen), frozen=[f for i in lanes for f in frozen[i]], directory=directory.resolve())
        plans.append(plan)
    return plans


def _reference(path, data):
    return {"path": str(path), "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}


def _invocation_artifacts(invocation, system, prompt, raw, *, text_suffixes=()):
    """Freeze originals for both roles when each response first enters the gate.

    Only derivation streams are copied into comparator packets. Comparator
    captures and the other originals need just their exact byte identities.
    """
    artifacts, captured = [], {}
    output = Path(invocation["output"]) if invocation.get("output") else None
    expected = {"system": system, "prompt": prompt, "output": raw}
    for key, filename in (("system", "system.txt"), ("prompt", "prompt.txt"), ("output", "out.txt"),
                          ("meta", "meta.json"), ("trace", "trace.jsonl")):
        if invocation.get(key):
            path = Path(invocation[key])
        elif output and (output.parent / filename).is_file():
            path = output.parent / filename
        else:
            continue
        data = path.read_bytes()
        if key in expected and data != expected[key].encode("utf-8"):
            raise ValueError(f"unavailable: changed original {key} for {path}")
        artifacts.append(_reference(path, data))
    if output:
        observation = Path(str(output) + ".runtime-observation.json")
        if observation.is_file() or invocation.get("work_dir"):
            artifacts.append(_reference(observation, observation.read_bytes()))
        for path in sorted(Path(str(output) + ".attempts").glob("run.*/*")):
            if path.is_file():
                data = path.read_bytes()
                artifacts.append(_reference(path, data))
                if path.suffix in text_suffixes:
                    captured[str(path)] = data.decode("utf-8")
    return artifacts, captured


def _comparison_refs(capacity):
    for key in ("judges", "single_request_attempt"):
        for judge in (capacity or {}).get(key, []):
            for request in judge["requests"]:
                yield from request.get("artifact_refs", [])


def _compare(c, ctx, derivations, families, comparators: list, run: RunFn, *, tag: str, allow_single_observed: bool = True) -> tuple:
    """Run the comparator PANEL (>=1 model families) and meta-aggregate. When every lane fits one request, each
    judge makes that single request holding every lane, as before. Otherwise each judge makes one joint request
    (equivalence + independent recomputation over the canonical answers) and one assessment request per lane
    (plus one per lane pair for an explicit method risk), each holding the complete material it assesses; a
    lane assessment then counts only with span-backed answer support. A judge's verdict is assembled from its
    own requests only, then aggregated exactly as before. A judge counts in n_ok once its joint request gave a
    verdict. The denominator always includes every requested judge."""
    if not derivations:
        return dict(SAFE_CMP), 0
    owner = getattr(run, "__self__", None)
    configured = getattr(run, "request_budgets", getattr(owner, "request_budgets", {}))
    budgets = request_budgets(configured.get("context_tokens", 200000), configured.get("context_bytes"))
    receipts = getattr(run, "invocations", getattr(owner, "invocations", None))
    reader = getattr(run, "run_reading", getattr(owner, "run_reading", None))
    work_dir = getattr(run, "work_dir", getattr(owner, "work_dir", None))
    material_root = None
    if reader is not None and receipts is not None and work_dir is not None:
        Path(work_dir).mkdir(parents=True, exist_ok=True)
        material_root = Path(tempfile.mkdtemp(prefix=tag.replace("/", "__") + ".material-", dir=work_dir)).resolve()
    live_capture = getattr(run, "live_capture", getattr(owner, "live_capture", True)) is not False
    observes_usage = lambda spec: receipts is not None and live_capture and family_of(spec) == "claude"
    plans = _plan_requests(c, ctx, derivations, families, budgets, material_root,
                           single_observed=allow_single_observed and all(observes_usage(spec) for spec in comparators))
    if material_root is not None and not any(p["mode"] == "files" for p in plans):
        material_root.rmdir()
    evidence = [{"tag": f"{tag}_j{j}_{family_of(spec)}", "model": spec, "requests": []} for j, spec in enumerate(comparators)]

    def _unreadable(spec, plan):
        """Why this judge cannot be shown a request's material completely, decided before dispatch."""
        if plan["mode"] == "inline_observed":
            if not observes_usage(spec):
                return (NOT_READ + ": the complete material is above the conservative byte budget and this runner "
                        "observes no token usage that could show it fitted the window; nothing is truncated")
            return None
        if plan["mode"] != "files":
            return None
        if plan["prompt"] is None or reader is None or receipts is None:
            return (NOT_READ + ": the lane material exceeds one request and this runner cannot show "
                    "the comparator's file reads; nothing is truncated")
        if family_of(spec) != "claude":
            return (NOT_READ + ": only a comparator whose capture records each file read and the content "
                    "returned to it (Claude CLI live capture) can read material larger than one request")
        return None

    # A judge that can assess fewer than two lanes completely cannot support any convergence: none of its
    # requests is sent, and each records why.
    hopeless = set() if plans[0]["kind"] == "combined" else {j for j, spec in enumerate(comparators)
                if sum(1 for p in plans if p["kind"] == "lane" and _unreadable(spec, p) is None) < 2}

    def _request(job):
        j, spec, k, plan = job
        call_tag = evidence[j]["tag"] + ("" if plan["kind"] in ("joint", "combined") else
                                         f"_lane{plan['lanes'][0]}" if plan["kind"] == "lane" else f"_pair{plan['lanes'][0]}-{plan['lanes'][1]}")
        record = {"kind": plan["kind"], "lanes": list(plan["lanes"]), "tag": call_tag, "carried": plan["mode"]}
        system, prompt = plan["system"], plan["prompt"]
        raw = None
        try:  # one request's failure must drop to None, not abort the panel (ex.map re-raises)
            reason = _unreadable(spec, plan)
            if reason is None and j in hopeless:
                reason = "unavailable: fewer than two lanes can be shown completely to this comparator; no request was sent"
            if reason is not None:
                raise ValueError(reason)
            if plan["mode"] == "files":
                validate_request_bytes(system, prompt, budgets)
                raw = reader(spec, system, prompt, call_tag, plan["directory"])
                # The CLI's stop message carries no JSON; a verdict may quote lane text that mentions it.
                if isinstance(raw, str) and "{" not in raw and provider_stop(raw):
                    raise ValueError("unavailable: provider safeguard stopped the comparator")
                invocation = receipts.get(call_tag, {})
                capacity = validate_request_capacity(system, prompt, invocation, budgets,
                    expected_working_directory=str(plan["directory"]), usage_per_call=True)
                if any(item["output_tokens"] > OUTPUT_RESERVE for item in capacity["observed_usage"]):
                    raise ValueError("unavailable: observed comparator output exceeds configured output budget")
                if not isinstance(raw, str) or Path(invocation["output"]).read_bytes().decode("utf-8") != raw:
                    raise ValueError("unavailable: comparator return differs from observed current report")
                if not capacity.get("capture_stream"):
                    raise ValueError(NOT_READ + ": no captured stream of the comparator's reads")
                coverage = read_coverage(Path(capacity["capture_stream"]).read_text(encoding="utf-8"), plan["frozen"], plan["directory"])
                record["read_coverage"] = {k: v for k, v in coverage.items() if k != "final_text"}
                if not coverage["complete"]:
                    raise ValueError(coverage["reason"])
                final = comparison_object(coverage["final_text"])
                if final is None or json.dumps(final, sort_keys=True) != json.dumps(comparison_object(raw), sort_keys=True):
                    raise ValueError(NOT_READ + ": the verdict was not given in a final message after the last read")
            elif plan["mode"] == "inline_observed":
                raw = run(spec, system, prompt, call_tag)
                if isinstance(raw, str) and "{" not in raw and provider_stop(raw):
                    raise ValueError("unavailable: provider safeguard stopped the comparator")
                invocation = receipts.get(call_tag, {})
                capacity = validate_request_capacity(system, prompt, invocation, budgets,
                    expected_working_directory=str(Path.cwd().resolve()), above_byte_budget=True)
                if any(item["output_tokens"] > OUTPUT_RESERVE for item in capacity["observed_usage"]):
                    raise ValueError("unavailable: observed comparator output exceeds configured output budget")
                if not isinstance(raw, str) or Path(invocation["output"]).read_bytes().decode("utf-8") != raw:
                    raise ValueError("unavailable: comparator return differs from observed current report")
            else:
                bound = validate_request_bytes(system, prompt, budgets)
                # The injected host callable has no CLI capture/token protocol. Its
                # full input plus output reserve must fit conservatively before call.
                if receipts is None and bound + OUTPUT_RESERVE > budgets["context_tokens"]:
                    raise ValueError("unavailable: host comparator request exceeds conservative token window")
                working_directory = str(Path.cwd().resolve())
                raw = run(spec, system, prompt, call_tag)
                if isinstance(raw, str) and "{" not in raw and provider_stop(raw):
                    raise ValueError("unavailable: provider safeguard stopped the comparator")
                if receipts is not None:
                    invocation = receipts.get(call_tag, {})
                    capacity = validate_request_capacity(system, prompt, invocation, budgets,
                        expected_working_directory=working_directory)
                    if any(item["output_tokens"] > OUTPUT_RESERVE for item in capacity["observed_usage"]):
                        raise ValueError("unavailable: observed comparator output exceeds configured output budget")
                    if not isinstance(raw, str) or Path(invocation["output"]).read_bytes().decode("utf-8") != raw:
                        raise ValueError("unavailable: comparator return differs from observed current report")
                else:
                    if not isinstance(raw, str) or not raw.strip():
                        raise ValueError("unavailable: host comparator invocation returned no output")
                    emitted_bound = len(raw.encode("utf-8"))
                    if emitted_bound > OUTPUT_RESERVE or bound + emitted_bound > budgets["context_tokens"]:
                        raise ValueError("unavailable: host comparator output exceeds conservative output/window budget")
                    capacity = {**budgets, "conservative_input_bound": bound,
                        "conservative_output_bound": emitted_bound, "capacity_evidence": "conservative_host_bound",
                        "observed_usage": [], "compaction_witness": "unavailable", "capture_observation": "unavailable"}
            register = getattr(run, "register_session", getattr(owner, "register_session", None))
            if register:
                register(capacity)
            if receipts is not None:
                artifacts, _ = _invocation_artifacts(invocation, system, prompt, raw)
                record["artifact_refs"] = artifacts + plan.get("frozen", [])
            record["raw_response"] = raw
            if plan["kind"] in ("joint", "combined"):
                parsed = parse_comparison(raw, len(derivations))
                if parsed and plan["kind"] == "combined":
                    reported = [a.get("index") for a in parsed["independence_assessments"]
                                if isinstance(a, dict) and type(a.get("index")) is int]
                    duplicates = [i for i in plan["lanes"] if reported.count(i) > 1]
                    if duplicates:
                        record.update(assessment_rejection="duplicate_target", duplicate_indices=duplicates)
            elif plan["kind"] == "lane":
                index = plan["lanes"][0]
                parsed = parse_lane_assessment(raw, index)
                if not parsed or len(parsed) != 1:
                    record["assessment_rejection"] = "duplicate_target" if parsed else "missing_target"
                    parsed = None
                elif not answer_supported(derivations[index], parsed[0]):
                    record["assessment_rejection"] = "unsupported_answer"
                    parsed = None
            else:
                parsed = parse_pair_risk(raw, plan["lanes"])
                if not parsed or len(parsed) != 1:
                    record["assessment_rejection"] = "duplicate_target" if parsed else "missing_target"
                    parsed = None
            if parsed is None and "assessment_rejection" not in record:
                record["assessment_rejection"] = "invalid_or_ambiguous_verdict"
            record.update(status="completed", capacity=capacity)
            return j, k, parsed
        except Exception as exc:
            receipts_now = getattr(run, "invocations", getattr(owner, "invocations", None))
            stop = (receipts_now.get(call_tag, {}).get("provider_stop") if isinstance(receipts_now, dict) else None) or (
                provider_stop(raw) if isinstance(raw, str) and "{" not in raw else None)
            if stop:
                record.update(status="provider_refusal", **stop)
            elif isinstance(receipts_now, dict) and receipts_now.get(call_tag, {}).get("response_token_limit"):
                record.update(status="unavailable", reason="response_token_limit")
            else:
                record.update(status="unavailable", reason=str(exc))
            return j, k, None
        finally:
            evidence[j]["requests"].append(record)

    jobs = [(j, spec, k, plan) for j, spec in enumerate(comparators) for k, plan in enumerate(plans)]
    with cf.ThreadPoolExecutor(max_workers=max(1, min(8, len(jobs)))) as ex:
        results = list(ex.map(_request, jobs))
    verdicts = []
    for j, judge in enumerate(evidence):
        order = [(p["kind"], list(p["lanes"])) for p in plans]
        judge["requests"].sort(key=lambda r: order.index((r["kind"], r["lanes"])))
        own = {k: parsed for jj, k, parsed in results if jj == j}
        joint = own.get(0)
        unavailable = [r["reason"] for r in judge["requests"] if r["status"] == "unavailable"]
        refused = [r for r in judge["requests"] if r["status"] == "provider_refusal"]
        judge.update(status="provider_refusal" if refused else "unavailable" if unavailable else "completed",
                     capacity=judge["requests"][0].get("capacity"))
        if refused:
            judge.update({k: v for k, v in refused[0].items() if k not in ("kind", "lanes", "tag", "carried", "status")})
        if unavailable:
            judge["reason"] = "; ".join(dict.fromkeys(unavailable))
        if not isinstance(joint, dict):
            verdicts.append(None)
            continue
        if plans[0]["kind"] == "combined":
            verdicts.append(joint)  # one request held every lane's complete material: its verdict as returned
            continue
        # A split comparison can have usable evidence despite an unavailable
        # lane. Keep each refusal and failure visible on the request it affects.
        if (unavailable or refused) and any(plan["kind"] == "lane" and own.get(k) for k, plan in enumerate(plans)):
            judge["status"] = "partial"
        # The joint request holds no lane material: any assessment it volunteers is discarded, never merged.
        verdicts.append({**joint,
            "independence_assessments": [a for k, plan in enumerate(plans) if plan["kind"] == "lane" for a in (own.get(k) or [])],
            "method_risk_assessments": [r for k, plan in enumerate(plans) if plan["kind"] == "pair" for r in (own.get(k) or [])]})
    if plans[0]["kind"] == "combined" and plans[0]["mode"] == "inline_observed" and all(v is None for v in verdicts):
        # No judge's single request above the byte budget gave a counted verdict (over the window by observed
        # usage, rejected by the provider as too long, or otherwise unavailable): compare again in the split
        # form, the form used without this attempt, keeping the attempt's record.
        cmp, n_ok = _compare(c, ctx, derivations, families, comparators, run, tag=tag + "_split", allow_single_observed=False)
        cmp["request_capacity"]["single_request_attempt"] = evidence
        return cmp, n_ok
    cmp, n_ok = _aggregate_judges(verdicts, len(derivations), derivations, c.get("decimal_semantics"),
        declared_risk=c.get("method_diversity_risk", "") if c.get("requires_method_diversity") is True else None)
    cmp["assessment_input_sha256"] = hashlib.sha256(json.dumps(derivations, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    # comparison_form says whether one request held every lane, or lanes were assessed one per request; in
    # the latter no request reads two lanes' bodies except pair requests for an explicit method risk.
    cmp["request_capacity"] = {"configured": budgets, "judges": evidence,
                               "comparison_form": "single_request" if plans[0]["kind"] == "combined" else "per_lane",
                               "material": str(material_root) if material_root is not None and material_root.exists() else None}
    return cmp, n_ok


def _execute_derivation(run, spec, system, prompt, tag, refusals: Optional[list] = None,
                        response_limits: Optional[list] = None, verified_inputs=None, failures=None):
    owner = getattr(run, "__self__", None)
    invoke = getattr(run, "run_blind", getattr(owner, "run_blind", run))
    raw = invoke(spec, system, prompt, tag)
    invocations = getattr(run, "invocations", getattr(owner, "invocations", None))
    invocation = invocations.get(tag, {}) if isinstance(invocations, dict) else {}
    if invocation.get("unavailable"):
        if failures is not None:
            failures.append({"execution_id": tag, "model": spec, "reason": invocation["unavailable"],
                             "receipt": invocation.get("meta")})
        return None
    if invocation.get("response_token_limit"):
        if response_limits is not None:
            response_limits.append({"execution_id": tag, "model": spec, "receipt": invocation.get("meta")})
        return None
    stop = invocation.get("provider_stop") or provider_stop(raw)
    if stop:
        # Recorded as a refusal of this lane; it never enters the derivations or their families.
        if refusals is not None:
            refusals.append({"execution_id": tag, "model": spec, "family": roster_family_of(spec), **stop})
        return None
    result = parse_derivation(raw)
    if not result:
        if failures is not None:
            code = invocation.get("exit_code")
            reason = (f"runner exited with code {code}" if code else
                      "missing or unreadable response" if not raw else "empty or invalid derivation")
            failures.append({"execution_id": tag, "model": spec, "reason": reason, "receipt": invocation.get("meta")})
        return None
    request = {"system": system, "prompt": prompt}
    # Real adapters must furnish their observed successful process receipt. An injected host RunFn
    # has the documented str=success / None=terminal-failure interface and is tested separately.
    exit_code = invocation.get("exit_code") if invocations is not None else 0
    text_suffixes = {".json", ".jsonl", ".log"}
    if family_of(invocation.get("model") or spec) in {"kimi", "opencode"}:
        text_suffixes.update({".stdout", ".stderr"})
    artifacts, captured = _invocation_artifacts(invocation, system, prompt, raw, text_suffixes=text_suffixes)
    for item in verified_inputs or []:
        artifacts.extend([item["source"], item["evidence"]])
    routed = invocation.get("model") or spec
    model = invocation.get("reported_model") or launcher._classify_model(routed)[1]
    family = roster_family(family_of(routed), model, _AGENTS_ROSTER) if isinstance(model, str) else "unknown"
    result.update(execution_id=tag, transport={"execution_id": tag, "exit_code": exit_code,
        "verified_inputs": verified_inputs or [], "tool_exposure": invocation.get("execution_tool_mode", "host_protocol"),
        "family_evidence": {"family": family, "model": model, "reported_by_cli": bool(invocation.get("reported_model")),
                            "source": "roster_exact_model" if family != "unknown" else "unknown"},
        "request": request, "raw_output": raw, "request_sha256": hashlib.sha256(json.dumps(request, ensure_ascii=False, sort_keys=True).encode()).hexdigest(),
        "output_sha256": hashlib.sha256(raw.encode()).hexdigest(), "invocation": invocation, "captured_records": captured, "artifact_refs": artifacts})
    return observe_runtime_derivation(result)


def _method_risk_satisfied(c, derivations, cmp):
    return c.get("requires_method_diversity") is not True or method_risk_passes(
        derivations, cmp.get("accepted_indices", []), cmp.get("method_risk_assessments", []),
        declared_risk=c.get("method_diversity_risk", ""))


def _native_entries(c):
    entries = c.get("native_derivations")
    return entries if isinstance(entries, list) else []


def verify_claim(c: dict, *, ctx: str, pool: list[str], comparators: list, max_iter: int, run: RunFn,
                 unavailable: Optional[Callable[[str], bool]] = None, duplicate_id: bool = False,
                 claims_dir: Optional[Path] = None) -> dict:
    if not isinstance(c, dict):
        c = {}
    required = ["id", "statement", "report_format"]
    if c.get("requires_method_diversity") is True:
        required.append("method_diversity_risk")
    invalid = [k for k in required if not isinstance(c.get(k), str) or not c[k].strip()]
    for key, expected in (("requires_method_diversity", bool), ("method_diversity_risk", str), ("native_derivations", list)):
        if key in c and type(c[key]) is not expected and key not in invalid:
            invalid.append(key)
    for field in ("method0", "method1"):
        if field in c and not isinstance(c[field], str):
            invalid.append(field)
    try:
        inputs = freeze_inputs(c, ctx, claims_dir)
    except (ValueError, OSError, RecursionError) as exc:
        invalid.append(f"verified_inputs ({exc})")
    if duplicate_id:
        invalid.append("duplicate id")
    if "decimal_semantics" in c and c["decimal_semantics"] not in ("exact", "approximate"):
        invalid.append("decimal_semantics")
    if invalid:
        return _unavailable_row(c.get("id"), "invalid_claim_controls", "Invalid claim controls: " + ", ".join(invalid))
    ctx += blind_material(inputs)
    semantics = c.get("decimal_semantics")
    if semantics:
        ctx += f"\nDecimal literals in this claim are {semantics}."
    methods = [c.get("method0", ""), c.get("method1", "")]
    derivations: list[dict] = []
    families: list[str] = []
    used: list[str] = []
    refusals: list[dict] = []
    response_limits: list[dict] = []
    failures: list[dict] = []

    # External records remain readable. JSON cannot authorize an execution or suppress a lane.
    native_dropped, native_unavailable = [], []
    for raw in _native_entries(c):
        nat = parse_native_derivation(raw)
        if nat:
            native_dropped.append(raw["family"])
            native_unavailable.append({"family": nat["family"], "reason": "External native seeds lack runtime-owned invocation observation."})

    is_down = unavailable or (lambda _spec: False)
    cli_pool = [s for s in pool if not is_down(s)]
    # Prefer distinct identified families, then fresh executions from available routes.
    seed_specs: list[str] = []
    picked = set()
    for spec in cli_pool:
        family = roster_family_of(spec)
        if family != "unknown" and family not in picked:
            seed_specs.append(spec)
            picked.add(family)
        if len(seed_specs) == 2:
            break
    if len(seed_specs) < 2:
        seed_specs.extend(s for s in cli_pool if s not in seed_specs)
        seed_specs = (seed_specs * 2)[:2]
    judges = comparators

    def _derive(idx_spec):
        i, spec = idx_spec
        tag = f"{c['id']}/derive{i}_{family_of(spec)}"
        result = _execute_derivation(run, spec, _DERIVE_SYSTEM, _derive_prompt(ctx, c, methods[i % 2]), tag,
                                     refusals, response_limits, inputs, failures)
        if result:
            result.update(execution_id=tag, method=methods[i % 2] or "unspecified")
        return spec, result

    with cf.ThreadPoolExecutor(max_workers=max(1, len(seed_specs))) as ex:
        for spec, d in ex.map(_derive, list(enumerate(seed_specs))):
            used.append(spec)
            if d:
                derivations.append(d)
                families.append(d["transport"]["family_evidence"]["family"])

    cmp, n_judges = _compare(c, ctx, derivations, families, judges, run, tag=f"{c['id']}/compare0")
    converged, verification, _ = claim_status(cmp, derivations, families, 0, semantics)
    converged = converged and _method_risk_satisfied(c, derivations, cmp)
    rounds = 0
    prior_comparison_refs = []
    while not converged and rounds < max_iter:
        # Re-filter each round: a backend can cross the failure threshold mid-claim, and re-trying
        # it every tie-break round is exactly the waste the tracker exists to stop.
        capacity_limited = {failure["model"] for failure in response_limits}
        spec = pick_next_spec([s for s in cli_pool if not is_down(s) and s not in capacity_limited], used)
        if spec is None:
            break
        rounds += 1
        used.append(spec)
        method = methods[rounds % 2]
        d = _execute_derivation(run, spec, _DERIVE_SYSTEM,
                                 _tiebreak_prompt(ctx, c, method, derivations),
                                 tag=f"{c['id']}/tiebreak{rounds}_{family_of(spec)}",
                                 refusals=refusals, response_limits=response_limits, verified_inputs=inputs, failures=failures)
        if d:
            d.update(execution_id=f"{c['id']}/tiebreak{rounds}_{family_of(spec)}", method=method or "unspecified")
            derivations.append(d)
            families.append(d["transport"]["family_evidence"]["family"])
        prior_comparison_refs.extend(_comparison_refs(cmp.get("request_capacity")))
        cmp, n_judges = _compare(c, ctx, derivations, families, judges, run, tag=f"{c['id']}/compare{rounds}")
        converged, verification, _ = claim_status(cmp, derivations, families, 0, semantics)
        converged = converged and _method_risk_satisfied(c, derivations, cmp)

    risk_satisfied = _method_risk_satisfied(c, derivations, cmp)
    if not converged:
        cmp["accepted_indices"] = []
    # Published confirmations count accepted evidence only; rejected candidate
    # observations remain separately visible in independence_evidence.
    xfam = cross_family_confirmations(cmp, families)
    independent_confirmations = len(cmp.get("accepted_indices", []))
    observed = [a for a in cmp.get("independence_assessments", []) if isinstance(a, dict)
                and type(a.get("index")) is int and 0 <= a["index"] < len(derivations)]
    incomplete = len(derivations) < 2 or n_judges < len(judges) // 2 + 1
    return {
        "claim": c["id"],
        "status": "converged" if converged else "unavailable" if incomplete else "unconverged",
        "failure_reason": "Insufficient completed derivations or comparator responses." if incomplete else None,
        "converged": converged,
        # CAS or comparator clustering establishes agreement; either path still
        # requires source eligibility, adjudication and declared method risks.
        "verification": verification,
        "independent_confirmations": independent_confirmations,
        "independence_evidence": independence_record(derivations, families, cmp.get("accepted_indices", []), observed),
        "independence_assessments": observed,
        "source_eligible_indices": _eligible_indices(derivations, cmp.get("independence_assessments", [])),
        "method_risk_satisfied": risk_satisfied,
        "method_risk_assessments": cmp.get("method_risk_assessments", []),
        "cross_family_confirmations": xfam,
        "judges": n_judges,  # parseable replies, including vetoes
        "requested_judges": len(judges),
        "native_seeded": 0,
        "native_dropped": native_dropped,
        "native_unavailable": native_unavailable,
        "families": sorted(set(families)),
        "unavailable_derivations": sorted(failures, key=lambda r: r["execution_id"]),
        "verified_inputs": c.get("verified_inputs", []),
        # Lanes the provider refused: their families are absent from `families` unless another
        # lane of the same family produced a derivation.
        "provider_refusals": sorted(refusals, key=lambda r: r["execution_id"]),
        "response_token_limits": sorted(response_limits, key=lambda r: r["execution_id"]),
        "total_derivations": len(derivations),
        "derivation_records": derivations,
        "iterate_rounds": rounds,
        "agreed_answer": cmp["majority_answer"] if converged else None,
        "adjudicated_correct": cmp["correct_answer_adjudicated"] if converged else None,
        "adjudication_reason": cmp["adjudication_reason"] if converged else None,
        "decimal_semantics": semantics,
        "comparator_diagnostics": {"majority_answer": cmp["majority_answer"],
                                   "prior_artifact_refs": prior_comparison_refs,
                                   "adjudication_reason": cmp.get("adjudication_reason"),
                                   "correct_answer_adjudicated": cmp["correct_answer_adjudicated"],
                                   "request_capacity": cmp.get("request_capacity")},
        "adjudicated_matches_majority": cmp["adjudicated_matches_majority"],
        "outliers": cmp["outliers"],
    }


def _summarize(rows: list[dict], n_claims: int, family_pool: list[str],
               unavailable_backends: Optional[list[dict]] = None) -> dict:
    unconverged = [r["claim"] for r in rows if not r["converged"]]
    participating = [fam for r in rows for fam in (r.get("families") or [])]
    return {
        "total_claims": len(rows),
        "converged": sum(1 for r in rows if r["converged"]),
        "unconverged": unconverged,
        "clean_first_pass": sum(1 for r in rows if r["converged"] and r["iterate_rounds"] == 0),
        "needed_iteration": [{"claim": r["claim"], "rounds": r["iterate_rounds"]} for r in rows if r["iterate_rounds"] > 0],
        "dropped_claims": n_claims - len(rows),
        # Available family diversity is reported separately from assessed independence.
        "family_pool": family_pool,
        # Which agents file was in force and which families actually produced usable
        # derivations, at which independence level. A gate run below the cross-family
        # minimum is allowed but must be visible as degraded, never silent.
        "agents_file": {"path": str(_AGENTS_PATH) if _AGENTS_PATH else None, "source": _AGENTS_SOURCE},
        "independence": independence_summary(participating),
        # Backends dropped from the deriver pool after repeated infrastructure-level failures
        # (blank output / timeout / crash). Recorded so a degraded run is legible as
        # "backend down", never mistaken for a mathematical disagreement.
        "unavailable_backends": unavailable_backends or [],
        # Provider safeguard refusals are listed apart from infrastructure failures and from
        # mathematical disagreement; a refused family did not take part in the comparison.
        "provider_refusals": [{"claim": r["claim"], **x} for r in rows for x in (r.get("provider_refusals") or [])],
        "response_token_limits": [{"claim": r["claim"], **x} for r in rows for x in r.get("response_token_limits", [])],
        "matrix": rows,
    }


# Consecutive infrastructure-level failures (blank output / timeout / crash) after which a backend
# spec is dropped from the deriver pool for the rest of the gate. Any success resets its counter.
_BACKEND_DISABLE_AFTER = 2


def _check_row_sources(row, claim, context, claims_dir):
    """Check all successful calls, including earlier rounds and split judge packets."""
    if row.get("verified_inputs"):
        freeze_inputs(claim, context, claims_dir)
    for lane in row.get("derivation_records", []):
        if not unchanged(lane["transport"]["artifact_refs"]):
            raise ValueError(f"stale blind derivation record: {lane['execution_id']}")
    diagnostics = row.get("comparator_diagnostics", {})
    if (not unchanged(diagnostics.get("prior_artifact_refs", []))
            or not unchanged(_comparison_refs(diagnostics.get("request_capacity")))):
        raise ValueError("stale comparator request, verdict or execution record")


def _matrix_records(rows):
    for row in rows:
        for lane in row.get("derivation_records", []):
            transport = lane["transport"]
            yield from transport["artifact_refs"]
            for item in transport.get("verified_inputs", []):
                yield item["source"]
                yield item["evidence"]
        diagnostics = row.get("comparator_diagnostics", {})
        yield from diagnostics.get("prior_artifact_refs", [])
        yield from _comparison_refs(diagnostics.get("request_capacity"))


def _publish_matrix(output, text, claims_file, claims, rows):
    """Stage locally and replace the directory entry without following a late alias."""
    staged = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=output.parent,
                                         prefix=".derivation-matrix-", delete=False) as stream:
            staged = Path(stream.name)
            stream.write(text)
        check_output_location(output, claims_file, claims, records=_matrix_records(rows))
        os.replace(staged, output)
    except BaseException:
        if staged is not None:
            staged.unlink(missing_ok=True)
        raise


def _unavailable_row(claim, verification, reason):
    row = {"claim": claim, "judges": 0, "native_seeded": 0, "native_dropped": [], "native_unavailable": [],
           "total_derivations": 0, "derivation_records": [], "provider_refusals": [], "iterate_rounds": 0,
           "response_token_limits": [], "unavailable_derivations": [], "independence_assessments": [],
           "method_risk_assessments": [], "outliers": None}
    _invalidate_row(row, reason)
    row["verification"] = verification
    return row


def _invalidate_row(row, reason):
    row.update(status="unavailable", verification="unavailable", failure_reason=reason, converged=False,
               independent_confirmations=0, cross_family_confirmations=0, agreed_answer=None, families=[],
               adjudicated_correct=None, adjudication_reason=None, adjudicated_matches_majority=False,
               source_eligible_indices=[], method_risk_satisfied=False,
               independence_evidence=independence_record(row.get("derivation_records", []), [], []))


def run_gate(spec: dict, *, pool: list[str], comparators: list, run: RunFn,
             max_iter_override: Optional[int] = None, claims_dir: Optional[Path] = None,
             claims_file_ref: Optional[dict] = None) -> dict:
    # The host may keep a reference to the original object. Run on the initial
    # immutable input snapshot and reject a changed question before publication.
    supplied = spec
    snapshot = _encoded(supplied)
    spec = json.loads(snapshot)
    ctx = str(spec.get("context", ""))
    claims = spec.get("claims") or []
    mi = spec.get("max_iter")
    max_iter = max_iter_override if max_iter_override is not None else (mi if type(mi) is int and mi >= 0 else 3)

    # Per-backend consecutive-failure tracker. `run` returning None means the backend itself failed
    # (timeout / blank output / crash) — parse failures on non-empty output do NOT go through here.
    # After _BACKEND_DISABLE_AFTER consecutive failures a spec stops being SELECTED as a deriver
    # (comparator panels keep their own None-tolerant fallback and are not filtered). The lock keeps
    # the counter exact under the ThreadPoolExecutor fan-outs (seed derivers, comparator panels).
    fail_streak: dict[str, int] = {}
    announced: set = set()
    streak_lock = threading.Lock()

    def tracked_run(model_spec: str, system: str, prompt: str, tag: str, *, invoke=run) -> Optional[str]:
        out = invoke(model_spec, system, prompt, tag)
        receipts = getattr(tracked_run, "invocations", None)
        receipt = receipts.get(tag, {}) if isinstance(receipts, dict) else {}
        with streak_lock:
            if receipt.get("provider_stop") or receipt.get("response_token_limit"):
                pass  # a request-level limit says nothing about backend availability
            elif out is None:
                fail_streak[model_spec] = fail_streak.get(model_spec, 0) + 1
                if fail_streak[model_spec] == _BACKEND_DISABLE_AFTER and model_spec not in announced:
                    announced.add(model_spec)
                    print(f"warning: backend {model_spec} dropped from the deriver pool after "
                          f"{_BACKEND_DISABLE_AFTER} consecutive failures (timeout/blank/crash)",
                          file=sys.stderr)
            else:
                fail_streak[model_spec] = 0
        return out

    owner = getattr(run, "__self__", None)
    run_blind = getattr(run, "run_blind", getattr(owner, "run_blind", None))
    if run_blind:
        tracked_run.run_blind = lambda *args: tracked_run(*args, invoke=run_blind)
    if hasattr(run, "invocations") or hasattr(owner, "invocations"):
        tracked_run.invocations = getattr(run, "invocations", getattr(owner, "invocations", {}))
    if hasattr(run, "request_budgets") or hasattr(owner, "request_budgets"):
        tracked_run.request_budgets = getattr(run, "request_budgets", getattr(owner, "request_budgets", {}))
    # Comparators reading frozen lane material keep the runner's file-reading call and record directory.
    for name in ("run_reading", "work_dir", "live_capture", "register_session"):
        if hasattr(run, name) or hasattr(owner, name):
            setattr(tracked_run, name, getattr(run, name, getattr(owner, name, None)))

    def unavailable(model_spec: str) -> bool:
        return fail_streak.get(model_spec, 0) >= _BACKEND_DISABLE_AFTER

    rows: list[dict] = []
    ids = Counter(c["id"].strip() for c in claims if isinstance(c, dict) and isinstance(c.get("id"), str))
    for c in claims:
        if not isinstance(c, dict):
            c = {}
        duplicate = isinstance(c.get("id"), str) and ids[c["id"].strip()] > 1
        try:
            rows.append(verify_claim(c, duplicate_id=duplicate, ctx=ctx, pool=pool, comparators=comparators, max_iter=max_iter,
                                     run=tracked_run, unavailable=unavailable, claims_dir=claims_dir))
        except Exception as exc:  # never let one claim crash the whole matrix
            rows.append(_unavailable_row(c.get("id", "?"), "error", str(exc)))
    # A later claim may run for hours. Verify all originals again before
    # producing any counts. A changed common question invalidates the matrix.
    for row, claim in zip(rows, claims):
        try:
            _check_row_sources(row, claim, ctx, claims_dir)
        except (ValueError, OSError, RecursionError) as exc:
            _invalidate_row(row, f"stale or missing original evidence ({exc})")
    try:
        question_unchanged = _encoded(supplied) == snapshot
    except (TypeError, ValueError, RecursionError):
        question_unchanged = False
    if not question_unchanged or (claims_file_ref and not unchanged([claims_file_ref])):
        for row in rows:
            _invalidate_row(row, "stale or missing original claims input")
    family_pool = known_families(roster_family_of(s) for s in pool)
    downed = sorted(
        ({"spec": s, "consecutive_failures": n} for s, n in fail_streak.items()
         if n >= _BACKEND_DISABLE_AFTER),
        key=lambda d: str(d["spec"]),
    )
    result = _summarize(rows, len(claims), family_pool, unavailable_backends=downed)
    if claims_file_ref:
        result["claims_file"] = claims_file_ref
    return result


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="derivation-verify Executor 2 — cross-model convergence gate")
    ap.add_argument("--claims", required=True, type=Path, help="claims.json (context, max_iter?, claims[])")
    ap.add_argument("--backends", default="", help="explicit comma-separated non-browsing model specs, e.g. family:<name>")
    ap.add_argument("--comparator", default="", help="single comparator model spec (default: first backend)")
    ap.add_argument("--comparators", default="",
                    help="comma model-spec PANEL of cross-family judges; consensus de-biases any single "
                         "judge (overrides --comparator). Default: one judge (= --comparator).")
    ap.add_argument("--out", type=Path, default=None, help="write matrix JSON here (default: stdout)")
    ap.add_argument("--work-dir", type=Path, default=None, help="durable invocation records (default: beside --out, or beside --claims for stdout)")
    ap.add_argument("--timeout-secs", type=int, default=_DEFAULT_TIMEOUT,
                    help="per-backend hard deadline in seconds; 0 (default) means none — size an explicit cap from earlier runs")
    ap.add_argument("--context-tokens", type=int, default=200000, help="configured comparator context window including output reserve")
    ap.add_argument("--context-bytes", type=int, default=None, help="complete comparator request byte budget; oversized original input is refused")
    ap.add_argument("--max-iter", type=int, default=None, help="override claims.max_iter")
    ap.add_argument("--runner", type=Path, default=None,
                    help="path to review-swarm's run_multi_task.py (default: $DERIVATION_VERIFY_RUNNER, "
                         "else the review-swarm skill installed alongside this one)")
    ap.add_argument("--config", default=None, help="invalid for blind derivation")
    ap.add_argument("--tools", action="store_true", help="invalid for blind derivation")
    ap.add_argument("--agents-file", default=None,
                    help="third-party agents file (family -> runner -> model mapping; see "
                         "docs/AGENTS_FILE.md). If omitted, auto-discovers .nullius/agents.json from "
                         "the git root, then ~/.nullius/agents.json; a missing file is the pure-native "
                         "configuration. User restrictions always apply.")
    args = ap.parse_args(argv)
    try:
        request_budgets(args.context_tokens, args.context_bytes)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    if args.tools or args.config or args.timeout_secs < 0:
        print("blind derivation disallows --tools, --config and negative timeouts", file=sys.stderr)
        return 2
    if not args.claims.exists():
        print(f"claims file not found: {args.claims}", file=sys.stderr)
        return 2
    try:
        roster, roster_source, roster_path = launcher._load_agents_file(args.agents_file)
    except Exception as exc:
        print(f"agents file error: {exc}", file=sys.stderr)
        return 2
    set_agents_roster(roster, source=roster_source, path=roster_path)
    try:
        original = args.claims.read_bytes()
        claims_file_ref = _reference(args.claims.absolute(), original)
        spec = json.loads(original.decode("utf-8"), object_pairs_hook=_unique_keys)
        if not isinstance(spec, dict) or not isinstance(spec.get("claims"), list):
            raise ValueError("expected a claims array")
        if "verified_inputs" in spec:
            raise ValueError("verified_inputs belongs to an individual claim")
        if args.out:
            check_output_location(args.out, args.claims, spec["claims"])
    except (OSError, ValueError, RecursionError) as exc:
        print(f"invalid claims file: {exc}", file=sys.stderr)
        return 2

    def _resolve_specs(raw: str, *, flag: str) -> Optional[list[str]]:
        out = []
        for s in (x.strip() for x in raw.split(",")):
            if not s:
                continue
            try:
                resolved = launcher.authorize_model(s, agents_file=str(roster_path) if roster_path else None)
                if flag == "--backends" and family_of(resolved) not in _BLIND_BACKENDS:
                    raise ValueError(f"{s} lacks a non-browsing blind execution mode")
                out.append(resolved)
            except (OSError, ValueError) as exc:
                print(f"{flag}: {exc}", file=sys.stderr)
                return None
        return out

    pool = _resolve_specs(args.backends, flag="--backends")
    if pool is None:
        return 2
    if not pool:
        print("need >=1 backend spec", file=sys.stderr)
        return 2
    if len(known_families(roster_family_of(s) for s in pool)) < 2:
        print("warning: backend pool has <2 distinct model families; independence is degraded", file=sys.stderr)
    comparators = _resolve_specs(args.comparators, flag="--comparators")
    if comparators is None:
        return 2
    if not comparators:
        single = _resolve_specs(args.comparator, flag="--comparator")
        if single is None:
            return 2
        comparators = single or [pool[0]]
    runner_path = _resolve_runner(args.runner)
    if runner_path is None:
        print(
            "Executor 2 needs review-swarm's run_multi_task.py and it was not found. The review-swarm "
            "skill is a declared dependency — install it alongside derivation-verify (e.g. "
            "`install_skill.py --package derivation-verify` pulls it in), set $DERIVATION_VERIFY_RUNNER, "
            f"or pass --runner. Looked for: {args.runner or _DEFAULT_RUNNER}",
            file=sys.stderr,
        )
        return 2

    work_dir = args.work_dir
    if work_dir is None:
        anchor = (args.out or args.claims).expanduser().resolve()
        work_dir = anchor.parent / (anchor.name + ".derivation-records")
    # Absolutize before anything is spawned: per-backend paths derived from work_dir are passed to
    # subprocess runners, and a relative work-dir has produced outputs written under nested paths
    # the gate never read back — a silently wasted cross-family round.
    work_dir = work_dir.expanduser().resolve()
    work_dir.mkdir(parents=True, exist_ok=True)
    runner = MultiTaskRunner(runner_path=runner_path, work_dir=work_dir, timeout=args.timeout_secs,
                             tools=False, config=None, agents_file=roster_path,
                             context_tokens=args.context_tokens, context_bytes=args.context_bytes)
    result = run_gate(spec, pool=pool, comparators=comparators, run=runner.run,
                      max_iter_override=args.max_iter, claims_dir=args.claims.resolve().parent,
                      claims_file_ref=claims_file_ref)

    text = json.dumps(result, indent=2, sort_keys=True) + "\n"
    if args.out:
        try:
            _publish_matrix(args.out, text, args.claims, spec["claims"], result["matrix"])
        except (OSError, ValueError, RuntimeError) as exc:
            print(f"cannot publish matrix: {exc}", file=sys.stderr)
            return 2
        print(f"[ok] {result['converged']}/{result['total_claims']} converged, wrote {args.out}", file=sys.stderr)
    else:
        sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
