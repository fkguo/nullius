#!/usr/bin/env python3
"""
Offline unit tests for derivation-verify Executor 2 (run_multi_backend.py).

These exercise the PURE gate logic + orchestration with an injected MOCK runner — NO real CLI
backends are spawned, so the suite is fast, deterministic, and CI-safe. The contract the tests
lock: cross-family convergence (R1), adjudicator veto (R2), diversity-first tie-break (R3), robust
JSON extraction from noisy CLI text, and "never crash the matrix on a dead backend".
"""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from assessment_fixture import SUMMARY, assessments, assessed_comparison, transport_for

_MOD_PATH = Path(__file__).resolve().parents[1] / "scripts" / "run_multi_backend.py"
_spec = importlib.util.spec_from_file_location("run_multi_backend", _MOD_PATH)
mb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mb)


# ---------------------------------------------------------------- family_of
def test_family_of():
    assert mb.family_of("claude/default") == "claude"
    assert mb.family_of("codex/gpt-5.3") == "codex"
    assert mb.family_of("gemini/default") == "gemini"
    assert mb.family_of("kimi/default") == "kimi"   # distinct family (mirrors run_multi_task); not opencode
    assert mb.family_of("default") == "opencode"
    assert mb.family_of("") == "opencode"
    assert mb.family_of("minimax/MiniMax-M2.5") == "opencode"


def test_native_prompt_stdout_and_stderr_reach_comparator_without_omission(tmp_path):
    raw = "Earlier original explanation.\r\n" + json.dumps({"canonical_answer": "present",
        "derivation": "Original complete neutral steps.", "derivation_summary": "navigation", "confidence": "high"}) + "\n"
    output = tmp_path / "report"; output.write_bytes(raw.encode())
    root = Path(str(output) + ".attempts") / "run.fresh"; root.mkdir(parents=True)
    originals = {
        "attempt_1.stdout": "\n".join(map(json.dumps, [
            {"role": "meta", "type": "system.version", "version": "2.6.0"},
            {"role": "assistant", "content": raw},
            {"role": "meta", "type": "session.resume_hint", "session_id": "neutral-session",
             "command": "continue neutral-session", "content": "Resume the session."}])) + "\n",
        "attempt_1.stderr": "Original diagnostic bytes\r\n"}
    for name, text in originals.items():
        (root / name).write_bytes(text.encode())
    def run(*args):
        run.invocations[args[-1]] = {"exit_code": 0, "output": str(output)}
        return raw
    run.invocations = {}
    lane = mb._execute_derivation(run, "kimi/default", "neutral system", "neutral raw request", "native-prompt")
    assert lane["original_assistant_output"] == raw
    assert lane["transport"]["raw_output"] == raw
    packet = mb._lane_entry(lane, "kimi", 0)
    assert packet["derivation_context"] == raw
    for name, text in originals.items():
        path = str(root / name)
        assert lane["transport"]["captured_records"][path] == text
        assert packet["transport"]["captured_records"][path] == {"carried": "inline", "content": text}


# ---------------------------------------------------------------- extract_json
def test_extract_json_fenced():
    assert mb.extract_json('```json\n{"a": 1}\n```') == {"a": 1}


def test_extract_json_raw():
    assert mb.extract_json('{"a": 2}') == {"a": 2}


def test_extract_json_embedded_in_prose():
    txt = 'Here is my answer.\n{"canonical_answer": "42"}\nThanks!'
    assert mb.extract_json(txt) == {"canonical_answer": "42"}


def test_extract_json_gemini_noise_prefix():
    txt = 'Hook registry initialized with 3 hook entries\n```json\n{"canonical_answer": "3*x^2"}\n```'
    assert mb.extract_json(txt) == {"canonical_answer": "3*x^2"}


def test_extract_json_none_on_garbage():
    assert mb.extract_json("no json here") is None
    assert mb.extract_json("") is None
    assert mb.extract_json(None) is None


def test_extract_json_prefer_keys_selects_keyed_object():
    # prefer_keys picks the object carrying the required key, regardless of position (B1 fix):
    # leading stray dict must not shadow the real verdict...
    assert mb.extract_json('{"a": 1} then {"canonical_answer": "x"}',
                           prefer_keys={"canonical_answer"}) == {"canonical_answer": "x"}
    # ...and a fenced verdict must win over TRAILING prose containing a stray brace.
    txt = '```json\n{"canonical_answer": "3*x^2"}\n```\nFor reference I also got {"sanity": 999}.'
    assert mb.extract_json(txt, prefer_keys={"canonical_answer"}) == {"canonical_answer": "3*x^2"}


# ---------------------------------------------------------------- parse_derivation
def test_parse_derivation_valid():
    raw = '```json\n{"canonical_answer":"42","derivation_summary":"17+25","confidence":"high","checkable_form":"42"}\n```'
    d = mb.parse_derivation(raw)
    assert {key: d[key] for key in ("canonical_answer", "derivation_summary", "confidence", "checkable_form", "derivation")} == {"canonical_answer": "42", "derivation_summary": "17+25", "confidence": "high", "checkable_form": "42", "derivation": ""}
    assert d["additional_assistant_text_present"] is False
    assert d["original_assistant_output"] == raw


def test_parse_derivation_checkable_form_optional():
    d = mb.parse_derivation('{"canonical_answer":"x","derivation_summary":"s","confidence":"high"}')
    assert d["checkable_form"] == ""  # absent -> "" (CAS abstains, gate uses LLM path)


def test_parse_derivation_bad_confidence_coerced():
    d = mb.parse_derivation('{"canonical_answer":"42","derivation_summary":"s","confidence":"certain"}')
    assert d["confidence"] == "low"


def test_parse_derivation_missing_answer_is_none():
    assert mb.parse_derivation('{"derivation_summary":"s","confidence":"high"}') is None
    assert mb.parse_derivation('{"canonical_answer":"   ","confidence":"high"}') is None
    assert mb.parse_derivation("not json") is None


def test_parse_derivation_survives_trailing_brace_prose():
    # B1 regression: clean fenced verdict FOLLOWED by prose containing a stray {...} must still parse
    # to the verdict (a naive last-balanced-wins scan returned the trailing junk -> silent drop).
    txt = ('```json\n{"canonical_answer":"42","derivation_summary":"17+25","confidence":"high"}\n```\n'
           'I also double-checked and computed {"check": "ok", "n": 999}.')
    d = mb.parse_derivation(txt)
    assert d is not None and d["canonical_answer"] == "42"


# ---------------------------------------------------------------- parse_comparison
def _cmp_json(**kw):
    base = {
        "majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1],
        "all_equivalent": True, "outliers": "none",
        "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": True,
    }
    base.update(kw)
    return json.dumps(base)


def test_parse_comparison_valid():
    c = mb.parse_comparison(_cmp_json(), 2)
    assert c["majority_size"] == 2 and c["majority_indices"] == [0, 1]
    assert c["adjudicated_matches_majority"] is True


def test_parse_comparison_rejects_out_of_range_and_duplicate_indices():
    for indices in ([0, 1, 5, -1], [0, 0, 1], [False, 1]):
        assert mb.parse_comparison(_cmp_json(majority_indices=indices), 2) is None


def test_parse_comparison_missing_size_is_none():
    assert mb.parse_comparison('{"majority_answer":"42"}', 2) is None
    assert mb.parse_comparison("garbage", 2) is None


def test_parse_comparison_missing_veto_defaults_false():
    raw = json.dumps({"majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1]})
    c = mb.parse_comparison(raw, 2)
    assert c["adjudicated_matches_majority"] is False


# ---------------------------------------------------------------- cross_family / decide_converged
def test_cross_family_confirmations():
    cmp = {"accepted_indices": [0, 1, 2]}
    assert mb.cross_family_confirmations(cmp, ["claude", "codex", "claude"]) == 2  # claude,codex
    assert mb.cross_family_confirmations(cmp, ["claude", "claude", "claude"]) == 1


def test_decide_converged_needs_two_assessed_executions_and_veto():
    fams = ["claude", "codex"]
    ds = [_drv("42", "42"), _drv("42", "42")]
    ds[0]["execution_id"], ds[1]["execution_id"] = "fresh-0", "fresh-1"
    ok = {"correct_answer_adjudicated": "42", "adjudication_reason": "Exact sum of the two inputs.", "majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1], "adjudicated_matches_majority": True, "independence_assessments": assessments(ds)}
    ok["assessment_input_sha256"] = mb.hashlib.sha256(json.dumps(ds, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    assert mb.decide_converged(ok, fams, derivations=ds) is True
    # R2: veto false blocks even with 2 families
    veto = {"majority_indices": [0, 1], "adjudicated_matches_majority": False}
    assert mb.decide_converged(veto, fams) is False
    # R1: same family twice is NOT cross-family
    same = {"majority_indices": [0, 1], "adjudicated_matches_majority": True}
    assert mb.decide_converged(ok, ["claude", "claude"], derivations=ds) is True
    # single confirmation
    one = {"majority_indices": [0], "adjudicated_matches_majority": True}
    assert mb.decide_converged(one, fams) is False


# ---------------------------------------------------------------- pick_next_spec (R3)
def test_pick_next_spec_prefers_unused_family():
    pool = ["claude/default", "codex/default", "gemini/default"]
    assert mb.pick_next_spec(pool, ["claude/default"]) == "codex/default"
    assert mb.pick_next_spec(pool, ["claude/default", "codex/default"]) == "gemini/default"


def test_pick_next_spec_falls_back_to_least_used():
    pool = ["claude/default", "codex/default"]
    # both families used once -> least-used (tie) -> first
    nxt = mb.pick_next_spec(pool, ["claude/default", "codex/default"])
    assert nxt in pool
    # claude used twice, codex once -> codex
    assert mb.pick_next_spec(pool, ["claude/default", "claude/default", "codex/default"]) == "codex/default"


def test_pick_next_spec_empty_pool_none():
    assert mb.pick_next_spec([], ["claude/default"]) is None


# ---------------------------------------------------------------- multi-judge panel aggregation
def _v(indices, veto, ans="42", alleq=True):
    return {"majority_answer": ans, "majority_size": len(indices), "majority_indices": indices,
            "all_equivalent": alleq, "adjudicated_matches_majority": veto,
            "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": ans}


def test_aggregate_judges_single_is_identity():
    cmp, n = mb._aggregate_judges([_v([0, 1], True)], 2)
    assert n == 1 and cmp["majority_indices"] == [0, 1] and cmp["adjudicated_matches_majority"] is True


def test_aggregate_judges_consensus_majority():
    # 3 judges: indices agreed by a STRICT majority survive; veto needs a majority too.
    cmp, n = mb._aggregate_judges([_v([0, 1], True), _v([0, 1], True), _v([0], False)], 3)
    assert n == 3 and cmp["majority_indices"] == [0, 1]      # idx1 in 2/3 -> kept; idx0 in 3/3
    assert cmp["adjudicated_matches_majority"] is True       # 2/3 veto-ok


def test_aggregate_judges_dissent_de_biases():
    # one over-eager judge says converged+veto, the other two refuse -> panel does NOT converge.
    cmp, n = mb._aggregate_judges([_v([0, 1], True), _v([], False), _v([], False)], 2)
    assert cmp["majority_indices"] == []                     # idx in only 1/3 -> dropped
    assert cmp["adjudicated_matches_majority"] is False      # 1/3 veto -> rejected


def test_aggregate_judges_empty_panel_is_safe():
    cmp, n = mb._aggregate_judges([None, None], 2)
    assert n == 0 and cmp["majority_size"] == 0 and cmp["adjudicated_matches_majority"] is False


def test_aggregate_judges_marginal_cluster_does_not_converge():
    # BLOCKING regression (found by BOTH a Claude verifier and codex cross-model review): marginal
    # per-index voting could synthesize a (cluster, veto) no judge jointly affirmed -> converge what no
    # single judge did. Cluster-set voting must REFUSE these. Two reproducers:
    cmp, n = mb._aggregate_judges([_v([0], True), _v([1], True), _v([0, 1], True)], 2)
    assert cmp["majority_indices"] == [] and cmp["adjudicated_matches_majority"] is False
    cmp, n = mb._aggregate_judges([_v([0], True), _v([0, 1], False), _v([1], True)], 2)
    assert cmp["majority_indices"] == [] and cmp["adjudicated_matches_majority"] is False


def test_aggregate_judges_joint_cluster_and_veto():
    # a strict majority must endorse the SAME cluster set AND a majority of those back the veto
    cmp, n = mb._aggregate_judges([_v([0, 1], True), _v([0, 1], True), _v([0], True)], 2)
    assert cmp["majority_indices"] == [0, 1] and cmp["adjudicated_matches_majority"] is True
    # same cluster majority, but veto fails among its backers -> veto False
    cmp, n = mb._aggregate_judges([_v([0, 1], False), _v([0, 1], False), _v([0], True)], 2)
    assert cmp["majority_indices"] == [0, 1] and cmp["adjudicated_matches_majority"] is False


def test_aggregate_judges_single_identity_exact():
    only = _v([0, 1], True, ans="42")
    only["outliers"] = "judgewise note"
    cmp, n = mb._aggregate_judges([only], 2)
    assert n == 1 and cmp == only  # byte-for-byte identity, not reconstructed


def test_aggregate_judges_two_votes_win_three_seats():
    # Two complete approvals still meet the original three-seat majority.
    cmp, n = mb._aggregate_judges([_v([0, 1], True), None, _v([0, 1], True)], 2)
    assert n == 2 and cmp["majority_indices"] == [0, 1] and cmp["adjudicated_matches_majority"] is True


# ---------------------------------------------------------------- verify_claim orchestration (mock runner)
POOL = ["claude/default", "codex/default", "gemini/default"]
CLAIM = {"id": "T1", "statement": "Compute 17+25.", "report_format": "an integer", "method0": "add", "method1": "regroup"}


def _mk_run(compare_scripts, derive_answer="42"):
    """Build a mock RunFn. compare_scripts: list of dicts returned by successive comparator calls."""
    state = {"compare_calls": 0}

    def run(spec, system, prompt, tag):
        if "compare" in tag:
            i = state["compare_calls"]
            state["compare_calls"] += 1
            payload = assessed_comparison(compare_scripts[min(i, len(compare_scripts) - 1)], prompt)
            return "```json\n" + json.dumps(payload) + "\n```"
        # a deriver
        return json.dumps({"canonical_answer": derive_answer, "derivation_summary": SUMMARY, "derivation": SUMMARY, "confidence": "high"})

    return run


def test_verify_claim_clean_first_pass():
    run = _mk_run([{
        "majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1], "all_equivalent": True,
        "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": True,
    }])
    row = mb.verify_claim(CLAIM, ctx="ctx", pool=POOL, comparators=["codex/default"], max_iter=3, run=run)
    assert row["converged"] is True
    assert row["iterate_rounds"] == 0
    assert row["cross_family_confirmations"] == 2
    assert set(row["families"]) == {"claude", "codex"}  # first two distinct families seeded
    assert row["judges"] == 1


def test_verify_claim_judge_panel_end_to_end():
    # a 2-judge cross-family panel runs end-to-end through _compare and reports judges=2.
    run = _mk_run([{
        "majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1], "all_equivalent": True,
        "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": True,
    }])
    row = mb.verify_claim(CLAIM, ctx="ctx", pool=POOL,
                          comparators=["codex/default", "gemini/default"], max_iter=1, run=run)
    assert row["judges"] == 2 and row["converged"] is True


def test_verify_claim_veto_blocks_convergence():
    # derivers agree, but the adjudicator's recompute does NOT match -> never converges (R2)
    veto_cmp = {
        "majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1], "all_equivalent": True,
        "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "41",
        "adjudicated_matches_majority": False,
    }
    run = _mk_run([veto_cmp])
    row = mb.verify_claim(CLAIM, ctx="ctx", pool=POOL, comparators=["codex/default"], max_iter=2, run=run)
    assert row["converged"] is False
    assert row["iterate_rounds"] == 2  # exhausted tie-break budget


def test_verify_claim_disagree_then_converge():
    disagree = {
        "majority_answer": "42", "majority_size": 1, "majority_indices": [0], "all_equivalent": False,
        "outliers": "#1 wrong", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": False,
    }
    converge = {
        "majority_answer": "42", "majority_size": 2, "majority_indices": [1, 2], "all_equivalent": False,
        "outliers": "#0 wrong", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": True,
    }
    run = _mk_run([disagree, converge])
    row = mb.verify_claim(CLAIM, ctx="ctx", pool=POOL, comparators=["codex/default"], max_iter=3, run=run)
    assert row["converged"] is True
    assert row["iterate_rounds"] == 1
    assert row["total_derivations"] == 3  # 2 seed + 1 tie-break


def test_verify_claim_independent_confirmations_from_indices_not_inflated():
    # N2: a comparator inflating majority_size must NOT inflate the reported confirmation count;
    # the audited number is the size of the enumerated agreeing cluster (majority_indices).
    inflated = {
        "majority_answer": "42", "majority_size": 99, "majority_indices": [0, 1], "all_equivalent": True,
        "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": True,
    }
    run = _mk_run([inflated])
    row = mb.verify_claim(CLAIM, ctx="ctx", pool=POOL, comparators=["codex/default"], max_iter=1, run=run)
    assert row["independent_confirmations"] == 0  # inconsistent cluster cardinality cannot be accepted
    assert row["converged"] is False


def test_verify_claim_dead_comparator_degrades_not_crash():
    def run(spec, system, prompt, tag):
        if "compare" in tag:
            return None  # comparator backend died
        return json.dumps({"canonical_answer": "42", "derivation_summary": "s", "confidence": "high"})

    row = mb.verify_claim(CLAIM, ctx="ctx", pool=POOL, comparators=["codex/default"], max_iter=1, run=run)
    assert row["converged"] is False
    assert row["agreed_answer"] is None
    assert row["adjudicated_correct"] is None
    assert row["comparator_diagnostics"]["majority_answer"] == "(comparator unavailable)"


def test_verify_claim_failed_derivers_filtered():
    # both seed derivers fail to parse; comparator (no derivations) -> SAFE_CMP -> unconverged, no crash
    def run(spec, system, prompt, tag):
        if "compare" in tag:
            return None
        return "garbage, not json"

    row = mb.verify_claim(CLAIM, ctx="ctx", pool=POOL, comparators=["codex/default"], max_iter=1, run=run)
    assert row["converged"] is False
    assert row["total_derivations"] == 0


# ---------------------------------------------------------------- deterministic equivalence (CAS)
import pytest

sympy = pytest.importorskip("sympy")  # CAS path tests need sympy; skip cleanly if absent


def test_equivalent_forms_decides_true():
    assert mb.equivalent_forms("3*x**2", "x*x*3") is True
    assert mb.equivalent_forms("-pi/(4*mu)", "-(1/4)*pi/mu") is True
    assert mb.equivalent_forms("sqrt(2)/2", "1/sqrt(2)") is True
    assert mb.equivalent_forms("2/3", "4/6") is True


def test_equivalent_forms_decides_false():
    assert mb.equivalent_forms("42", "43") is False
    assert mb.equivalent_forms("3*x**2", "2*x**2") is False
    assert mb.equivalent_forms("-pi/(4*mu)", "pi/(4*mu)") is False


def test_equivalent_forms_abstains_on_non_algebraic():
    # undefined functions / asymptotic notation / non-expressions / prose / mismatched symbols -> None.
    # A wrong CAS verdict here would be worse than abstaining, so abstention is the contract.
    for a, b in [("Theta(n*log(n))", "Theta(n*log(n))"), ("O(n**2)", "O(n**2)"),
                 ("arctan(x)", "arctan(x)"), ("[1,2]", "[1,2]"), ("x>0", "x>0"),
                 ("the limit is 1", "the limit is 1"), ("", ""), ("x**2", "y**2")]:
        assert mb.equivalent_forms(a, b) is None


def test_equivalent_forms_no_periodic_false_positive():
    # sin(pi*x) is 0 at every INTEGER but is NOT identically 0; a naive integer-sample numeric test
    # would wrongly return True. sympy .equals samples generic points -> must NOT say equal.
    assert mb.equivalent_forms("sin(pi*x)", "0") in (False, None)
    assert mb.equivalent_forms("sin(pi*x)", "0") is not True


def test_strict_expr_blocks_code_execution(tmp_path):
    # SECURITY: checkable_form is untrusted cross-model output; parse_expr eval()s it. The restricted
    # namespace + denylist must reject gadgets AND fire no side effect.
    sentinel = tmp_path / "pwned.txt"
    payloads = [
        f"__import__('os').system('touch {sentinel}')",
        f"exec(\"open(r'{sentinel}','w').write('x')\")",
        f"open(r'{sentinel}','w')",
        "(1).__class__.__mro__[-1].__subclasses__()",
    ]
    for p in payloads:
        assert mb._strict_expr(p) is None
        assert mb.equivalent_forms(p, "0") is None
    assert not sentinel.exists()  # no payload executed


def test_strict_expr_blocks_sympify_reentry(tmp_path, capsys, monkeypatch):
    # SECURITY (re-entry): the builtins-stripped namespace does NOT cover S("...")/sympify("...")/
    # parse_expr("..."), which RE-PARSE the inner string with sympy's own default (builtins-exposed)
    # globals. The denylist only catches inner tokens it happens to name (__, open, exec, ...); arbitrary
    # OTHER builtins still execute through that re-entry — a DoS surface (breakpoint/help) and a
    # denylist-completeness-dependent RCE surface. The quote rule closes the whole class structurally:
    # no quote char -> no string literal -> no re-entry. `print`/`breakpoint` are NOT on the denylist, so
    # these payloads are stopped ONLY by the quote rule (they'd execute under a namespace-only fix).
    fired = []
    monkeypatch.setattr("sys.breakpointhook", lambda *a, **k: fired.append("bp"))
    sentinel = tmp_path / "reentry.txt"
    payloads = [
        'S("print(chr(120))")',                       # side-effecting builtin absent from the denylist
        'sympify("print(chr(121))")',
        'parse_expr("print(chr(122))")',
        'S("breakpoint()")',                          # DoS: would drop into pdb under the default hook
        f'S("open(\'{sentinel}\',\'w\').write(\'x\')")',  # file write via re-entry
    ]
    for p in payloads:
        assert mb._strict_expr(p) is None
        assert mb.equivalent_forms(p, "0") is None
    assert capsys.readouterr().out == ""          # no print re-entry executed (channel truly closed)
    assert fired == []                            # no breakpoint re-entry executed
    assert not sentinel.exists()                  # no file written


def test_strict_expr_blocks_side_effecting_sympy_calls(capsys, monkeypatch):
    # SECURITY (side-effect class, distinct from string re-entry): sympy's own plotting/printing/
    # interactive/utilities callables (plot/preview/pprint/print_latex/lambdify) have no quotes/dunders
    # and aren't all denylisted, yet parse_expr(evaluate=True) would CALL them — rendering, shelling out
    # to latex (preview), or polluting stdout. The math-only namespace (side-effecting modules dropped)
    # makes them auto-symbolize -> AppliedUndef -> rejected, NEVER executed.
    import subprocess
    spawned = []

    def _spy(*a, **k):
        spawned.append(a[0] if a else k.get("args"))
        raise OSError("blocked-in-test")

    monkeypatch.setattr(subprocess, "Popen", _spy)
    for p in ["plot(x)", "pprint(x*2)", "print_latex(x)", "preview(x)", "init_printing()", "lambdify(x, x)"]:
        assert mb._strict_expr(p) is None
    assert capsys.readouterr().out == ""   # nothing rendered/printed
    assert spawned == []                   # no latex/viewer subprocess spawned


def test_equivalent_forms_abstains_on_integral_constant():
    # Indefinite integrals differ by +C; must ABSTAIN (-> LLM path), not falsely refute.
    assert mb.equivalent_forms("Integral(2*x, x)", "x**2 + 5") is None
    assert mb.equivalent_forms("Integral(x, x)", "x**2/2") is None


def test_verified_cross_family():
    # two families, CAS-equal forms -> xfam 2, decidable
    xfam, decidable = mb.verified_cross_family(["3*x**2", "x*x*3"], ["claude", "codex"])
    assert xfam == 2 and decidable is True
    # CAS-unequal -> each its own class -> xfam 1, still decidable
    xfam, decidable = mb.verified_cross_family(["42", "43"], ["claude", "codex"])
    assert xfam == 1 and decidable is True
    # non-checkable -> abstain entirely
    xfam, decidable = mb.verified_cross_family(["Theta(n)", "Theta(n)"], ["claude", "codex"])
    assert decidable is False


def _drv(ans, form, fam_summary=SUMMARY):
    return {"canonical_answer": ans, "derivation_summary": fam_summary, "derivation": fam_summary, "confidence": "high", "checkable_form": form}


def test_claim_status_cas_cannot_bypass_missing_independence_assessment():
    # Equality alone does not supply independent evidence or adjudication agreement.
    derivations = [_drv("42", "42"), _drv("42", "6*7")]
    conv, verification, xfam = mb.claim_status(dict(mb.SAFE_CMP), derivations, ["claude", "codex"])
    assert conv is False and xfam == 0


def test_claim_status_cas_overrides_wrong_llm_consensus():
    # Derivers disagree by CAS (42 vs 43) but a hallucinating comparator clusters them as agreeing.
    # The consensus-trap guard: CAS is authoritative -> NOT converged.
    derivations = [_drv("42", "42"), _drv("43", "43")]
    lying_cmp = {**mb.SAFE_CMP, "correct_answer_adjudicated": "42", "adjudication_reason": "Recomputed the sum.", "majority_answer": "42", "majority_size": 2,
                 "majority_indices": [0, 1], "adjudicated_matches_majority": True}
    lying_cmp["independence_assessments"] = assessments(derivations)
    for i,d in enumerate(derivations): d["execution_id"] = f"fresh-{i}"
    lying_cmp["assessment_input_sha256"] = mb.hashlib.sha256(json.dumps(derivations, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    conv, verification, xfam = mb.claim_status(lying_cmp, derivations, ["claude", "codex"])
    assert conv is False and verification == "cas" and xfam == 0


def test_claim_status_falls_back_to_llm_when_not_checkable():
    derivations = [_drv("Θ(n log n)", ""), _drv("Θ(n log n)", "")]
    good_cmp = {**mb.SAFE_CMP, "correct_answer_adjudicated": "Θ(n log n)", "adjudication_reason": "Summed the cost of all levels.", "majority_answer": "Θ(n log n)", "majority_size": 2, "majority_indices": [0, 1],
                "adjudicated_matches_majority": True}
    good_cmp["independence_assessments"] = assessments(derivations)
    for i,d in enumerate(derivations): d["execution_id"] = f"fresh-{i}"
    good_cmp["assessment_input_sha256"] = mb.hashlib.sha256(json.dumps(derivations, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    conv, verification, xfam = mb.claim_status(good_cmp, derivations, ["claude", "codex"])
    assert verification == "llm" and conv is True  # R1+R2 on the LLM path


def test_verify_claim_cas_path_end_to_end():
    # Assessed forms agree by CAS and the fresh adjudicator also agrees.
    def run(spec, system, prompt, tag):
        if "compare" in tag:
            return json.dumps(assessed_comparison({**mb.SAFE_CMP, 'correct_answer_adjudicated':'42', 'adjudication_reason':'Exact integer addition.', 'majority_answer':'42', 'majority_indices':[0,1], 'majority_size':2, 'adjudicated_matches_majority': True}, prompt))  # provenance, applicability and explicit adjudication
        return json.dumps({"canonical_answer": "42", "derivation_summary": "17+25", "derivation": "17+25",
                           "confidence": "high", "checkable_form": "42"})
    row = mb.verify_claim(CLAIM, ctx="ctx", pool=POOL, comparators=["codex/default"], max_iter=1, run=run)
    assert row["converged"] is True and row["verification"] == "cas"
    assert row["cross_family_confirmations"] == 2


# ---------------------------------------------------------------- host-provided native derivations
def test_parse_native_derivation():
    d = mb.parse_native_derivation({"canonical_answer": "42", "family": "claude", "checkable_form": "42"})
    assert d == {"canonical_answer": "42", "derivation_summary": "", "confidence": "high",
                 "checkable_form": "42", "family": "claude", "execution_id": "", "method": "unspecified", "derivation": "", "transport": None}
    assert mb.parse_native_derivation({"canonical_answer": "42"}) is None        # no family
    assert mb.parse_native_derivation({"family": "claude"}) is None              # no answer
    assert mb.parse_native_derivation("nope") is None
    assert mb.parse_native_derivation({"canonical_answer": "x", "family": "f", "confidence": "low"})["confidence"] == "low"


def test_external_native_claim_cannot_suppress_actual_cli_hops():
    # An external native claim is not an observed invocation and cannot suppress real CLI construction.
    calls = []

    def run(spec, system, prompt, tag):
        calls.append((spec, tag))
        if "compare" in tag:
            return json.dumps(assessed_comparison({**mb.SAFE_CMP, 'correct_answer_adjudicated':'42', 'adjudication_reason':'Exact integer addition.', 'majority_answer':'42', 'majority_indices':[0,1], 'majority_size':2, 'adjudicated_matches_majority': True}, prompt))
        return json.dumps({"canonical_answer": "42", "derivation_summary": SUMMARY, "derivation": SUMMARY, "confidence": "high",
                           "checkable_form": "42"})

    claim = {**CLAIM, "native_derivations": [{"canonical_answer": "42", "family": "claude", "checkable_form": "42", "derivation_summary": SUMMARY, "derivation": SUMMARY, "execution_id": "native-fixture", "transport": transport_for("42", SUMMARY, "native-fixture"), "method": "fresh arithmetic"}]}
    row = mb.verify_claim(claim, ctx="ctx", pool=["claude/default", "codex/default", "gemini/default"],
                          comparators=["codex/default"], max_iter=1, run=run)
    assert row["native_seeded"] == 0 and row["native_unavailable"]
    assert row["converged"] is True and row["verification"] == "cas"
    assert set(row["families"]) == {"claude", "codex"} and row["cross_family_confirmations"] == 2
    deriver_specs = [s for s, t in calls if "compare" not in t]
    assert deriver_specs == ["claude/default", "codex/default"]  # two actual observed executions


def test_external_native_does_not_count_but_two_fresh_single_backend_lanes_do():
    # The unavailable external lane does not count; the one available backend executes twice.
    def run(spec, system, prompt, tag):
        if "compare" in tag:
            return json.dumps(assessed_comparison({**mb.SAFE_CMP, 'correct_answer_adjudicated':'42', 'adjudication_reason':'Exact integer addition.', 'majority_answer':'42', 'majority_indices':[0,1], 'majority_size':2, 'adjudicated_matches_majority': True}, prompt))
        return json.dumps({"canonical_answer": "42", "checkable_form": "42", "confidence": "high",
                           "derivation_summary": SUMMARY, "derivation": SUMMARY})

    claim = {**CLAIM, "native_derivations": [{"canonical_answer": "42", "family": "claude", "checkable_form": "42", "derivation_summary": SUMMARY, "derivation": SUMMARY, "execution_id": "native-fixture", "transport": transport_for("42", SUMMARY, "native-fixture"), "method": "fresh arithmetic"}]}
    out = mb.run_gate({"context": "", "claims": [claim]}, pool=["codex/default"], comparators=["codex/default"], run=run)
    assert out["converged"] == 1 and out["matrix"][0]["verification"] == "cas"
    assert out["family_pool"] == ["codex"]
    assert out["matrix"][0]["native_seeded"] == 0 and out["matrix"][0]["independent_confirmations"] == 2


def test_verify_claim_invalid_natives_dropped():
    # malformed native derivations are ignored (not seeded); the gate still runs on CLI families
    run = _mk_run([{
        "majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1], "all_equivalent": True,
        "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": True,
    }])
    claim = {**CLAIM, "native_derivations": [{"canonical_answer": "42"}, "garbage", {"family": "x"}]}
    row = mb.verify_claim(claim, ctx="ctx", pool=POOL, comparators=["codex/default"], max_iter=1, run=run)
    assert row["native_seeded"] == 0 and row["converged"] is True   # falls back to pure CLI path


def test_normalize_family():
    assert mb.normalize_family("Claude") == "claude"
    assert mb.normalize_family("claude/default") == "claude"   # spec form
    assert mb.normalize_family("CODEX") == "codex"
    assert mb.normalize_family("Kimi") == "kimi"               # distinct family, bare tag
    assert mb.normalize_family("kimi/default") == "kimi"       # spec form
    assert mb.normalize_family("minimax") == "opencode"        # opencode-class provider -> opencode
    assert mb.normalize_family("minimax/m2") == "opencode"
    assert mb.normalize_family("default") == "opencode"
    assert mb.normalize_family("") == "opencode"


def _native_run(answer="42"):
    calls = []

    def run(spec, system, prompt, tag):
        calls.append((spec, tag))
        if "compare" in tag:
            return json.dumps(assessed_comparison({**mb.SAFE_CMP, 'correct_answer_adjudicated':'42', 'adjudication_reason':'Exact integer addition.', 'majority_answer':'42', 'majority_indices':[0,1], 'majority_size':2, 'adjudicated_matches_majority': True}, prompt))
        return json.dumps({"canonical_answer": answer, "checkable_form": answer, "confidence": "high",
                           "derivation_summary": SUMMARY, "derivation": SUMMARY})
    return run, calls


def test_external_native_family_tags_do_not_replace_actual_execution():
    # External native metadata is unavailable; both available CLI families execute normally.
    for fam, pool, expect_fams in [
        ("claude/default", ["claude/default", "codex/default"], {"claude", "codex"}),
        ("Claude", ["claude/default", "codex/default"], {"claude", "codex"}),
        ("minimax", ["minimax/m2", "codex/default"], {"opencode", "codex"}),
    ]:
        run, calls = _native_run()
        claim = {**CLAIM, "native_derivations": [{"canonical_answer": "42", "family": fam, "checkable_form": "42", "derivation_summary": SUMMARY, "derivation": SUMMARY, "execution_id": "native-fixture", "transport": transport_for("42", SUMMARY, "native-fixture"), "method": "fresh arithmetic"}]}
        row = mb.verify_claim(claim, ctx="ctx", pool=pool, comparators=["codex/default"], max_iter=1, run=run)
        deriver_specs = [s for s, t in calls if "compare" not in t]
        assert set(row["families"]) == expect_fams, (fam, row["families"])   # no phantom/double family
        assert row["cross_family_confirmations"] == 2
        assert row["native_seeded"] == 0 and row["native_unavailable"]
        assert len(deriver_specs) == 2


def test_natives_alone_do_not_converge():
    # BLOCKING regression: >=2 host self-attestations with NO independent CLI engine must NOT converge.
    def run(spec, system, prompt, tag):
        return json.dumps(dict(mb.SAFE_CMP)) if "compare" in tag else None  # CLI excluded; nothing else
    claim = {**CLAIM, "native_derivations": [
        {"canonical_answer": "42", "family": "claude", "checkable_form": "42"},
        {"canonical_answer": "42", "family": "codex", "checkable_form": "42"}]}
    row = mb.verify_claim(claim, ctx="ctx", pool=["claude/default", "codex/default"],
                          comparators=["codex/default"], max_iter=0, run=run)
    assert row["native_seeded"] == 0 and row["converged"] is False
    assert len(row["native_unavailable"]) == 2


def test_external_native_answers_do_not_contaminate_actual_cli_consensus():
    # Two unobserved external answers cannot count or constrain the actual blind CLI executions.
    def run(spec, system, prompt, tag):
        if "compare" in tag:
            return json.dumps(assessed_comparison({**mb.SAFE_CMP, 'correct_answer_adjudicated':'42', 'adjudication_reason':'Exact integer addition.', 'majority_answer':'42', 'majority_indices':[0,1], 'majority_size':2, 'adjudicated_matches_majority': True}, prompt))
        return json.dumps({"canonical_answer": "42", "checkable_form": "42", "confidence": "high",
                           "derivation_summary": SUMMARY, "derivation": SUMMARY})
    claim = {**CLAIM, "native_derivations": [
        {"canonical_answer": "999", "family": "claude", "checkable_form": "42"},
        {"canonical_answer": "999", "family": "codex", "checkable_form": "42"}]}
    row = mb.verify_claim(claim, ctx="ctx", pool=["gemini/default"], comparators=["gemini/default"],
                          max_iter=0, run=run)
    assert row["converged"] is True and row["independent_confirmations"] == 2
    assert row["native_seeded"] == 0


def test_external_seed_is_unavailable_while_real_cli_floor_still_converges():
    # Two genuine actual CLI executions can agree despite an unusable external seed.
    run, _ = _native_run("42")
    claim = {**CLAIM, "native_derivations": [{"canonical_answer": "42", "family": "claude", "checkable_form": "42", "derivation_summary": SUMMARY, "derivation": SUMMARY, "execution_id": "native-fixture", "transport": transport_for("42", SUMMARY, "native-fixture"), "method": "fresh arithmetic"}]}
    row = mb.verify_claim(claim, ctx="ctx", pool=["codex/default"], comparators=["codex/default"], max_iter=1, run=run)
    assert row["converged"] is True and row["verification"] == "cas" and set(row["families"]) == {"codex"}


def test_natives_alone_llm_path_does_not_converge():
    # B2 on the LLM fallback path (no checkable_form -> CAS abstains): 2 natives a comparator clusters
    # together WITH veto still must NOT converge — no independent CLI member in the cluster.
    def run(spec, system, prompt, tag):
        if "compare" in tag:
            return json.dumps({"majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1],
                               "all_equivalent": True, "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42",
                               "adjudicated_matches_majority": True})
        return None  # both families native -> cli_pool empty -> no deriver
    claim = {**CLAIM, "native_derivations": [{"canonical_answer": "42", "family": "claude"},
                                             {"canonical_answer": "42", "family": "codex"}]}
    row = mb.verify_claim(claim, ctx="ctx", pool=["claude/default", "codex/default"],
                          comparators=["codex/default"], max_iter=0, run=run)
    assert row["verification"] == "llm" and row["converged"] is False


def test_actual_cli_llm_path_converges_without_external_native_credit():
    # Two observed CLI derivations, no forms, converge via actual comparator input.
    def run(spec, system, prompt, tag):
        if "compare" in tag:
            return json.dumps(assessed_comparison({"majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1],
                               "all_equivalent": True, "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42",
                               "adjudicated_matches_majority": True}, prompt))
        return json.dumps({"canonical_answer": "42", "confidence": "high", "derivation_summary": SUMMARY, "derivation": SUMMARY})  # no form
    claim = {**CLAIM, "native_derivations": [{"canonical_answer": "42", "family": "claude", "derivation_summary": SUMMARY, "derivation": SUMMARY, "execution_id": "native-fixture", "transport": transport_for("42", SUMMARY, "native-fixture"), "method": "fresh arithmetic"}]}
    row = mb.verify_claim(claim, ctx="ctx", pool=["codex/default"], comparators=["codex/default"], max_iter=1, run=run)
    assert row["verification"] == "llm" and row["converged"] is True and set(row["families"]) == {"codex"}


def test_external_native_metadata_does_not_disable_actual_judges():
    # Unavailable external native metadata cannot suppress an available actual comparator.
    run, calls = _native_run("42")
    claim = {**CLAIM, "native_derivations": [{"canonical_answer": "42", "family": "claude", "checkable_form": "42", "derivation_summary": SUMMARY, "derivation": SUMMARY, "execution_id": "native-fixture", "transport": transport_for("42", SUMMARY, "native-fixture"), "method": "fresh arithmetic"}]}
    mb.verify_claim(claim, ctx="ctx", pool=["codex/default"],
                    comparators=["claude/default", "codex/default"], max_iter=1, run=run)
    judge_specs = {s for s, t in calls if "compare" in t}
    assert judge_specs == {"claude/default", "codex/default"}


# ---------------------------------------------------------------- runner resolution (review-swarm dep)
def test_resolve_runner_order(tmp_path, monkeypatch):
    explicit = tmp_path / "explicit.py"
    envp = tmp_path / "env.py"
    explicit.write_text("# x")
    envp.write_text("# x")
    # explicit --runner wins
    monkeypatch.setenv("DERIVATION_VERIFY_RUNNER", str(envp))
    assert mb._resolve_runner(explicit) == explicit
    # else env var
    assert mb._resolve_runner(None) == envp
    # missing explicit + missing env -> None (no sibling in tmp); never crashes
    monkeypatch.delenv("DERIVATION_VERIFY_RUNNER", raising=False)
    assert mb._resolve_runner(tmp_path / "nope.py") in (None, mb._DEFAULT_RUNNER if mb._DEFAULT_RUNNER.exists() else None)


# ---------------------------------------------------------------- run_gate (full input -> summary)
def test_run_gate_summary_schema_and_invalid_rows():
    spec = {
        "context": "trivial",
        "max_iter": 2,
        "claims": [
            CLAIM,
            {"id": "", "statement": "missing id"},
            {"id": "T3"},
        ],
    }
    run = _mk_run([{
        "majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1], "all_equivalent": True,
        "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": True,
    }])
    out = mb.run_gate(spec, pool=POOL, comparators=["codex/default"], run=run)
    assert set(out) == {"total_claims", "converged", "unconverged", "clean_first_pass",
                        "needed_iteration", "dropped_claims", "family_pool",
                        "agents_file", "independence",
                        "unavailable_backends", "provider_refusals", "response_token_limits", "matrix"}
    assert out["unavailable_backends"] == []  # healthy run: nothing was dropped
    assert out["provider_refusals"] == []
    assert out["response_token_limits"] == []
    assert out["total_claims"] == 3
    assert out["dropped_claims"] == 0
    assert all(r["status"] == "unavailable" and r["failure_reason"] for r in out["matrix"][1:])
    assert out["converged"] == 1
    assert out["clean_first_pass"] == 1
    assert out["family_pool"] == ["claude", "codex", "gemini"]  # N4: pool families surfaced
    # No agents file in force: source recorded as none, declaration-relative
    # independence fields are null, and participating families keep the
    # backend-namespace labels.
    assert out["agents_file"] == {"path": None, "source": "none"}
    assert out["independence"]["level"] == "cross_family"
    assert out["independence"]["participating_families"] == ["claude", "codex"]
    assert out["independence"]["absent_families"] is None
    assert out["independence"]["below_minimum"] is None


def test_run_gate_max_iter_override_zero_disables_iteration():
    # max_iter 0 => no tie-break even if first compare disagrees
    disagree = {
        "majority_answer": "42", "majority_size": 1, "majority_indices": [0], "all_equivalent": False,
        "outliers": "x", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": False,
    }
    run = _mk_run([disagree])
    out = mb.run_gate({"context": "", "claims": [CLAIM]}, pool=POOL, comparators=["codex/default"],
                      run=run, max_iter_override=0)
    assert out["matrix"][0]["iterate_rounds"] == 0
    assert out["converged"] == 0


def test_run_gate_drops_backend_after_consecutive_failures():
    """A backend that keeps failing at the infrastructure level (None = timeout/blank/crash) is
    dropped from the deriver pool after _BACKEND_DISABLE_AFTER consecutive failures, instead of
    being re-tried on every later claim and tie-break round. Recorded in unavailable_backends."""
    good_cmp = {
        "majority_answer": "42", "majority_size": 2, "majority_indices": [0, 1], "all_equivalent": True,
        "outliers": "none", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": True,
    }
    calls = {"gemini": 0}

    def run(spec, system, prompt, tag):
        fam = mb.family_of(spec)
        if fam == "gemini":
            calls["gemini"] += 1
            return None  # backend-level failure every time
        if "compare" in tag:
            return "```json\n" + json.dumps(assessed_comparison(good_cmp, prompt)) + "\n```"
        return json.dumps({"canonical_answer": "42", "derivation_summary": SUMMARY, "derivation": SUMMARY, "confidence": "high"})

    claims = [dict(CLAIM, id=f"T{i}") for i in range(4)]
    # gemini first in the pool, so it is seeded for claim after claim until the tracker trips.
    out = mb.run_gate({"context": "", "claims": claims},
                      pool=["gemini/default", "claude/default", "codex/default"],
                      comparators=["codex/default"], run=run)
    # Threshold is 2 consecutive failures: gemini is tried while below it, then never selected again.
    assert calls["gemini"] == mb._BACKEND_DISABLE_AFTER
    assert out["unavailable_backends"] == [
        {"spec": "gemini/default", "consecutive_failures": mb._BACKEND_DISABLE_AFTER}
    ]
    # The surviving families still satisfy R1, so the gate itself keeps converging honestly.
    assert out["converged"] == len(claims)


def test_run_gate_degraded_pool_reports_unconverged_not_success():
    """When failures shrink the pool below two distinct families, claims stay unconverged and the
    matrix says WHY (unavailable_backends), rather than reporting a passed-looking result."""
    good_cmp = {
        "majority_answer": "42", "majority_size": 1, "majority_indices": [0], "all_equivalent": True,
        "outliers": "", "adjudication_reason": "Recomputing the integer sum gives the stated result.", "correct_answer_adjudicated": "42", "adjudicated_matches_majority": True,
    }

    def run(spec, system, prompt, tag):
        if mb.family_of(spec) == "gemini":
            return None
        if "compare" in tag:
            return "```json\n" + json.dumps(assessed_comparison(good_cmp, prompt)) + "\n```"
        return json.dumps({"canonical_answer": "42", "derivation_summary": SUMMARY, "derivation": SUMMARY, "confidence": "high"})

    claims = [dict(CLAIM, id=f"T{i}") for i in range(3)]
    out = mb.run_gate({"context": "", "claims": claims},
                      pool=["gemini/default", "claude/default"],
                      comparators=["claude/default"], run=run)
    assert out["converged"] == 0  # single surviving family can never satisfy R1
    assert [d["spec"] for d in out["unavailable_backends"]] == ["gemini/default"]
    assert all(not r["converged"] for r in out["matrix"])


def test_decimal_semantics_preserve_exact_operands_before_evaluation():
    from decimal import Decimal, localcontext
    from fractions import Fraction
    with localcontext() as context:
        context.prec = 60
        result = ((Decimal(1) + Decimal('1e-20')) - 1) * Decimal('1e20')
        assert result == 1 and Fraction('0.7') - Fraction('0.6') == Fraction('0.1')
    for expression in ('((1 + 1e-20) - 1)*1E20', '((1 + 1/10**20) - 1)*10**20'):
        assert mb._strict_expr(expression, 'exact') == int(result)
        assert mb.equivalent_forms(expression, '0', 'exact') is False
        assert mb.equivalent_forms(expression, '1', 'exact') is True
    for expression in ('x+((3.0+1e-18)-3.0)', 'x+((3+1/10**18)-3)'):
        assert mb.equivalent_forms(expression, 'x', 'exact') is False
        assert mb.equivalent_forms(expression, 'x+1/10**18', 'exact') is True
    for expression in ('0.7-0.6', '7/10-6/10', '.1', '1.0E-1'):
        assert mb.equivalent_forms(expression, '1/10', 'exact') is True
    for expression in ('1e-999999999', 'Float(0.7)', 'N(1/10)', 'Integral(0.2,x)', '0.3*x' * 900):
        assert mb._strict_expr(expression, 'exact') is None
    for semantics in (None, 'approximate'):
        assert mb.equivalent_forms('0.7-0.6', '0.1', semantics) is None
        assert mb.equivalent_forms('1e-20', '1/10**20', semantics) is None
        assert mb.equivalent_forms('7/10-6/10', '1/10', semantics) is True


def test_decimal_and_fraction_agreement_and_veto_reach_published_answer():
    def evaluate(left, right, semantics, agree=True):
        claim = dict(CLAIM, statement='Evaluate the supplied expression.', report_format='expression')
        if semantics:
            claim['decimal_semantics'] = semantics
        def run(spec, system, prompt, tag):
            if semantics:
                assert f'Decimal literals in this claim are {semantics}.' in prompt
            if 'compare' not in tag:
                answer = left if 'derive0_' in tag else right
                return json.dumps(_drv(answer, answer, 'Evaluate the supplied expression and check the result: ' + answer))
            return json.dumps(assessed_comparison(_v([0, 1], agree, right), prompt))
        return mb.verify_claim(claim, ctx='', pool=POOL, comparators=['codex/default'], max_iter=0, run=run)

    for left, right, expected in [('(1+1e-20-1)*1e20', '0', False), ('(1+1/10**20-1)*10**20', '0', False),
                                  ('x+((3.0+1e-18)-3.0)', 'x', False), ('x+1/10**18', 'x', False),
                                  ('0.7-0.6', '0.1', True), ('7/10-6/10', '1/10', True)]:
        row = evaluate(left, right, 'exact')
        assert row['verification'] == 'cas' and row['converged'] is expected
        assert row['independent_confirmations'] == (2 if expected else 0)
        assert row['agreed_answer'] == row['adjudicated_correct'] == (right if expected else None)
    for semantics in ('approximate', None):
        assert evaluate('0.7-0.6', '0.1', semantics)['verification'] == 'llm'
    veto = evaluate('0.7-0.6', '0.1', 'exact', False)
    assert not veto['converged'] and veto['agreed_answer'] is None and not veto['cross_family_confirmations']


def test_rejected_family_is_never_counted_as_confirming():
    for pool in (POOL[:2], POOL[:2][::-1]):
        for form in ('', '42'):
            def run(spec, system, prompt, tag):
                if 'compare' not in tag:
                    return json.dumps(_drv('42', form))
                indices = [0, 1, 2] if 'compare1' in tag else [0, 1]
                reply = assessed_comparison(_v(indices, True), prompt)
                reply['independence_assessments'][1]['diagnostic'] = False
                return json.dumps(reply)
            for risk in (True, False):
                row = mb.verify_claim(dict(CLAIM, requires_method_diversity=risk, method_diversity_risk='Transcription'), ctx='', pool=pool,
                                      comparators=['codex/default'], max_iter=1, run=run)
                assert row['verification'] == ('cas' if form else 'llm')
                assert len(row['families']) == 2 and row['source_eligible_indices'] == [0, 2]
                assert row['independence_evidence']['accepted_evidence_indices'] == ([] if risk else [0, 2])
                assert row['independent_confirmations'] == (0 if risk else 2)
                assert row['cross_family_confirmations'] == (0 if risk else 1)


def test_canonical_conflict_survives_missing_and_agreeing_form_rewrites():
    for forms in [('', ''), ('1', '1'), ('1', '2')]:
        for second in ('2', '1', '2/2'):
            ds = [_drv('1', forms[0]), _drv(second, forms[1])]
            cmp = dict(_v([0, 1], True, '1'), independence_assessments=assessments(ds))
            cmp['assessment_input_sha256'] = mb.hashlib.sha256(json.dumps(ds, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
            expected = second != '2' and forms[1] != '2'
            assert mb.claim_status(cmp, ds, ['a', 'b'])[0] is expected
            assert cmp['accepted_indices'] == ([0, 1] if expected else [])


def test_agreeing_forms_cannot_bypass_missing_or_conflicting_adjudication():
    judges = ['codex/default', 'gemini/default', 'claude/default']
    for cases in [('valid', 'conflict', 'missing'), ('valid', 'missing', 'unavailable'),
                  ('valid', 'conflict', 'veto'), ('valid', 'equivalent', 'unavailable')]:
        for order in (cases, cases[::-1]):
            def run(spec, system, prompt, tag):
                if 'compare' not in tag:
                    return json.dumps(_drv('42', '42'))
                case = order[judges.index(spec)]
                if case == 'unavailable':
                    return None
                vote = _v([0, 1], case != 'veto')
                if case == 'missing':
                    del vote['adjudication_reason']
                if case == 'conflict':
                    vote['correct_answer_adjudicated'] = '43'
                if case == 'equivalent':
                    vote.update(correct_answer_adjudicated='6*7', adjudication_reason='Use a product decomposition.')
                return json.dumps(assessed_comparison(vote, prompt))
            row = mb.verify_claim(CLAIM, ctx='', pool=POOL, comparators=judges, max_iter=0, run=run)
            expected = 'equivalent' in cases
            assert row['requested_judges'] == 3
            assert row['converged'] is expected
            assert row['agreed_answer'] == ('42' if expected else None)
            assert row['independent_confirmations'] == (2 if expected else 0)
            assert row['cross_family_confirmations'] == (2 if expected else 0)
            assert row['adjudicated_correct'] in (('42', '6*7') if expected else (None,))


@pytest.mark.parametrize('answers, forms, indices, expected, verification', [
    (['1/2'] * 3, ['1/2', '1/2', ''], [0, 1, 2], True, 'llm'),
    (['1/2', '1/2', '2'], ['1/2', '', '2'], [0, 1], True, 'llm'),
    (['1/2'] * 3, ['', '1/2', '1/3'], [0, 1, 2], False, 'cas'),
    (['1/2', '1/4 + 1/2'], ['1/2', '1/2'], [0, 1], False, 'cas'),
    (['1/2', '1/4 + 1/4'], ['1/2', '1/2'], [0, 1], True, 'cas'),
    (['1/2\n', '1/2'], ['', ''], [0, 1], True, 'llm'),
])
def test_selected_cas_coverage(answers, forms, indices, expected, verification):
    ds = [_drv(a, f) for a, f in zip(answers, forms)]
    cmp = dict(_v(indices, True, '1/2'), independence_assessments=assessments(ds))
    cmp['assessment_input_sha256'] = mb.hashlib.sha256(json.dumps(ds, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    assert mb.claim_status(cmp, ds, ['a', 'b', 'c'], decimal_semantics='exact') == (
        expected, verification, len(indices) if expected else 0)
    assert cmp['accepted_indices'] == (indices if expected else [])
    assert ds[0]['canonical_answer'] == answers[0]


@pytest.mark.parametrize('left,right,passed', [
    ('3/8', '−3/8', False), ('3/8', '−0.375', False), ('−0.375', '−3/8', True),
    ('3/8', '3/-8', False), ('3/8', '-3 / 8', False), ('3/8', '-3 / -8', True),
    ('3/8', '1/0', False), ('1/0', '1/0', False), ('3/8', 'NaN', False), ('+inf', '+inf', False),
    ('3/8', '1 / -00', False), ('f(x)', 'f(x)', True),
])
def test_plain_scalar_controls_without_cas(monkeypatch, left, right, passed):
    monkeypatch.setattr(mb, '_SYMPY_OK', False)
    ds = [_drv(left, ''), _drv(right, '')]
    cmp = dict(_v([0, 1], True, left), independence_assessments=assessments(ds))
    cmp['assessment_input_sha256'] = mb.hashlib.sha256(json.dumps(ds, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    assert mb.claim_status(cmp, ds, ['a', 'b'], decimal_semantics='exact')[0] is passed


def test_comparison_object_requires_an_unambiguous_ballot():
    yes, no = [json.dumps(_v([0, 1], value)) for value in (True, False)]
    assert mb.comparison_object('usage {"tokens":12}\n```json\n' + yes + '\n```') == json.loads(yes)
    for raw in (yes + no, no + yes, yes.replace('{', '{"adjudicated_matches_majority":false,'),
                '{"independence_assessments":[{"index":1,"index":0}]}',
                '{"method_risk_assessments":[]}' * 2):
        assert mb.comparison_object(raw) is None


def test_invalid_scope_retained_without_dispatch():
    claims = [None, dict(CLAIM, id='duplicate'), dict(CLAIM, id=' duplicate '),
              dict(CLAIM, id='blank', statement='  '), dict(CLAIM, id='invalid', native_derivations=42)]
    def fail(*args):
        pytest.fail('invalid claim dispatched')
    out = mb.run_gate({'claims': claims}, pool=POOL, comparators=['codex/default'], run=fail)
    assert out['total_claims'] == len(claims) and out['converged'] == out['dropped_claims'] == 0
    for row, field in zip(out['matrix'], ['id', 'duplicate id', 'duplicate id', 'statement', 'native_derivations']):
        assert row['status'] == 'unavailable' and field in row['failure_reason']


def test_cli_repeated_input_and_single_family_label(tmp_path, monkeypatch, capsys):
    from types import SimpleNamespace
    path, out = tmp_path / 'claims.json', tmp_path / 'results.json'
    args = ['--claims', str(path), '--backends', 'codex/default', '--out', str(out)]
    monkeypatch.setattr(mb, 'load_agents_file', lambda _: (None, 'none', None))
    monkeypatch.setattr(mb, '_resolve_runner', lambda _: Path(__file__))
    monkeypatch.setattr(mb, 'MultiTaskRunner', lambda **_: SimpleNamespace(run=_mk_run([_v([0, 1], True)])))
    raw = json.dumps({'claims': [dict(CLAIM, requires_method_diversity=False)], 'max_iter': 0})
    path.write_text(raw.replace('"requires_method_diversity":', '"requires_method_diversity":true,"requires_method_diversity":'))
    assert mb.main(args) == 2 and not out.exists()
    assert 'repeated JSON key' in capsys.readouterr().err
    path.write_text(raw)
    assert mb.main(args) == 0
    assert '(cross-family)' not in capsys.readouterr().err
    assert json.loads(out.read_text())['matrix'][0]['cross_family_confirmations'] == 1


def test_out_of_range_method_is_not_executed():
    run = _mk_run([_v([0, 1], True)])
    def extra(spec, system, prompt, tag):
        if 'compare' not in tag:
            return run(spec, system, prompt, tag)
        payload = assessed_comparison(_v([0, 1], True), prompt)
        payload['independence_assessments'].append({'index': 999, 'observed_method': 'unexecuted'})
        return json.dumps(payload)
    row = mb.verify_claim(CLAIM, ctx='', pool=POOL, comparators=['codex/default'], max_iter=0, run=extra)
    assert row['converged'] and row['independence_evidence']['method_diversity'] == ['exact arithmetic']


@pytest.mark.parametrize('key', ['canonical_answer', 'derivation'])
def test_ambiguous_lane_must_not_fall_back_to_draft(key):
    raw = json.dumps(_drv('3/8', '3/8'))
    conflict = '{' + json.dumps(key) + ':"-3/8",' + raw[1:]
    draft = '```json\n' + raw + '\n```\n'
    assert mb.parse_derivation(conflict) is None
    assert mb.parse_derivation(draft + conflict) is None
    assert mb.parse_derivation(draft + 'Extra context {text}.')['canonical_answer'] == '3/8'
