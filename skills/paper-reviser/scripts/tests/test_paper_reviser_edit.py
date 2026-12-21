#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import textwrap
import unittest
from unittest import mock
from pathlib import Path


def _load_module():
    path = Path(__file__).resolve().parents[1] / "bin" / "paper_reviser_edit.py"
    spec = importlib.util.spec_from_file_location("paper_reviser_edit", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


paper_reviser_edit = _load_module()


class PaperReviserEditTests(unittest.TestCase):
    def setUp(self) -> None:
        # unittest discovery and standalone smoke runs may not load the suite's
        # pytest fixtures. Keep all simulated identities local to each test.
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        env = mock.patch.dict(os.environ, {"HOME": home.name})
        env.start()
        self.addCleanup(env.stop)

    def _write_stub_runner(self, path: Path) -> None:
        path.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
        path.chmod(0o755)

    def test_extract_block_end_only_allows_implicit_begin(self) -> None:
        raw = (
            "VERDICT: READY\n\n"
            "## Non-blocking\n- none\n"
            "%%__CODEX_BLOCK__AUDIT_MD__END__\n"
        )
        got = paper_reviser_edit._extract_block(raw, name="AUDIT_MD", allow_implicit_begin=True)
        self.assertTrue(got.startswith("VERDICT: READY"))
        self.assertTrue(got.endswith("\n"))

    def test_extract_block_strict_mode_still_rejects_end_only(self) -> None:
        raw = "hello\n%%__CODEX_BLOCK__AUDIT_MD__END__\n"
        with self.assertRaises(paper_reviser_edit.BlockParseError):
            paper_reviser_edit._extract_block(raw, name="AUDIT_MD")

    def test_extract_block_end_only_does_not_swallow_previous_blocks(self) -> None:
        raw = (
            "%%__CODEX_BLOCK__VERIFICATION_REQUESTS_MD__BEGIN__\n"
            "previous block\n"
            "%%__CODEX_BLOCK__VERIFICATION_REQUESTS_MD__END__\n"
            "VERDICT: READY\n"
            "%%__CODEX_BLOCK__AUDIT_MD__END__\n"
        )
        got = paper_reviser_edit._extract_block(raw, name="AUDIT_MD", allow_implicit_begin=True)
        self.assertEqual(got, "VERDICT: READY\n")

    def test_clean_size_ratio_ignores_comment_only_shrink(self) -> None:
        original = (
            "% long archival note 1\n"
            "% long archival note 2\n"
            "\\section{Setup}\n"
            "Body text.\n"
        )
        clean = "\\section{Setup}\nBody text.\n"
        ratio = paper_reviser_edit._compute_clean_size_ratio(original, clean)
        self.assertGreaterEqual(ratio, 0.95)

    def test_count_non_comment_bytes_ignores_commented_comment_env_markers(self) -> None:
        tex = (
            "% \\begin{comment}\n"
            "visible text\n"
            "% \\end{comment}\n"
        )
        non_comment_bytes = paper_reviser_edit._count_non_comment_bytes(tex)
        self.assertGreater(non_comment_bytes, 0)

    def test_deep_verifier_timeout_stub_is_not_ready(self) -> None:
        md = paper_reviser_edit._build_deep_verification_timeout_stub(stage="deep_verify", timeout_seconds=120)
        self.assertIn("VERDICT: NOT_READY", md)
        self.assertIn("timed out", md.lower())
        self.assertIn("120", md)

    def test_timeout_fallback_accepts_secondary_ready_when_enabled(self) -> None:
        ok = paper_reviser_edit._deep_verifier_accepts_timeout_fallback(
            codex_verify=True,
            deep_verdict="NOT_READY",
            deep_verifier_timed_out=True,
            codex_timeout_policy="allow-secondary",
            secondary_backend_enabled=True,
            secondary_deep_verdict="READY",
        )
        self.assertTrue(ok)

    def test_timeout_fallback_rejects_when_secondary_not_ready(self) -> None:
        ok = paper_reviser_edit._deep_verifier_accepts_timeout_fallback(
            codex_verify=True,
            deep_verdict="NOT_READY",
            deep_verifier_timed_out=True,
            codex_timeout_policy="allow-secondary",
            secondary_backend_enabled=True,
            secondary_deep_verdict="NOT_READY",
        )
        self.assertFalse(ok)

    def test_timeout_fallback_rejects_when_policy_stub(self) -> None:
        ok = paper_reviser_edit._deep_verifier_accepts_timeout_fallback(
            codex_verify=True,
            deep_verdict="NOT_READY",
            deep_verifier_timed_out=True,
            codex_timeout_policy="stub",
            secondary_backend_enabled=True,
            secondary_deep_verdict="READY",
        )
        self.assertFalse(ok)

    def test_revision_scope_comes_from_reading_instead_of_headings(self) -> None:
        for mode in ("referee_response", "paper_revision"):
            read = f"document_mode : {mode.upper()}\nThe text discusses replies to referees."
            ctx = paper_reviser_edit._detect_revision_context(readthrough_md=read)
            self.assertEqual(ctx["mode"], mode)
        for read in ("Referee reply", "DOCUMENT_MODE: UNCERTAIN",
                     "DOCUMENT_MODE: referee_response\nDOCUMENT_MODE: paper_revision"):
            with self.assertRaises(ValueError):
                paper_reviser_edit._detect_revision_context(readthrough_md=read)

    def test_complete_single_verdict_required(self) -> None:
        parse = paper_reviser_edit._parse_verdict
        self.assertEqual(parse("\ufeff verdict : Ready\n"), "READY")
        self.assertEqual(parse("verdict： not_ready"), "NOT_READY")
        for text in ("READY|NOT_READY", "READYish", "READY unless corrected",
                     "READY\nVERDICT: NOT_READY", "READY\n- verdict: READY"):
            with self.assertRaises(ValueError):
                parse("VERDICT: " + text)

    def test_response_localization_reads_auditor_mapping_and_preserves_it(self) -> None:
        base = "VERDICT: READY\nclaim_strength : pass\nnovelty_support: na\ncorrection_convergence: Pass\n"
        evidence = "作者回复第二段 → 第三节末段"
        declaration = "response_localization: verified\nlocalization_evidence: " + evidence
        for fields, accepted in [(declaration, True), ("Section 1 revised", False),
                                 ("RESPONSE_LOCALIZATION: VERIFIED", False),
                                 ("~~~example\n" + declaration + "\n~~~", False),
                                 (declaration + "\nRESPONSE_LOCALIZATION: NOT_VERIFIED", False),
                                 (declaration + "\n- CLAIM_STRENGTH: FAIL", False)]:
            audit = base + fields
            response = paper_reviser_edit._build_response_localization_audit(
                document_mode="referee_response", audit_md=audit, clean_tex="作者回复", tracked_tex="")
            blockers = paper_reviser_edit._collect_contract_blockers(
                document_mode="referee_response", audit_md=audit, response_revision_audit_md=response, tracked_delivery={})
            self.assertEqual(not blockers, accepted, fields)
            if accepted:
                self.assertIn(evidence, response)

    def test_writer_prompt_in_referee_mode_makes_comments_read_only_and_demands_localization(self) -> None:
        prompt = paper_reviser_edit._system_prompt_writer(
            full_document=True,
            is_repair=True,
            document_mode="referee_response",
            correction_constraints=["Do not weaken author responses by generic politeness smoothing."],
        )
        self.assertIn("evidence-calibrated", prompt.lower())
        self.assertIn("referee comments are read-only", prompt.lower())
        self.assertIn("only modify author responses", prompt.lower())
        self.assertIn("localize every modification declaration", prompt.lower())
        self.assertIn("temporary global constraint", prompt.lower())

    def test_auditor_prompt_requires_claim_strength_and_full_text_literature_gate(self) -> None:
        prompt = paper_reviser_edit._system_prompt_auditor(document_mode="referee_response")
        self.assertIn("claim-strength audit", prompt.lower())
        self.assertIn("full text", prompt.lower())
        self.assertIn("title/abstract/metadata-only", prompt.lower())
        self.assertIn("response localization", prompt.lower())
        self.assertIn("referee comments remain read-only", prompt.lower())

    def test_postprocess_latexdiff_rewrites_default_palette_to_distinct_colors(self) -> None:
        raw = textwrap.dedent(
            r"""
            \RequirePackage{color}\definecolor{RED}{rgb}{1,0,0}\definecolor{BLUE}{rgb}{0,0,1}
            \providecommand{\DIFadd}[1]{{\protect\color{blue}\uwave{#1}}}
            \providecommand{\DIFdel}[1]{{\protect\color{red}\sout{#1}}}
            \textcolor{red}{Author text \DIFadd{new}.}
            """
        ).strip() + "\n"
        cooked = paper_reviser_edit._postprocess_latexdiff_tex(raw)
        self.assertIn("DIFADDCOLOR", cooked)
        self.assertIn("DIFDELCOLOR", cooked)
        self.assertIn(r"\providecommand{\DIFadd}[1]{{\protect\color{DIFADDCOLOR}\uwave{#1}}}", cooked)
        self.assertIn(r"\providecommand{\DIFdel}[1]{{\protect\color{DIFDELCOLOR}\sout{#1}}}", cooked)

    def test_postprocess_latexdiff_preserves_author_raw_color_usage(self) -> None:
        raw = textwrap.dedent(
            r"""
            \RequirePackage{color}
            \providecommand{\DIFadd}[1]{{\protect\color{blue}\uwave{#1}}}
            \providecommand{\DIFdel}[1]{{\protect\color{red}\sout{#1}}}
            {\color{red}Author raw red}
            {\color{blue}Author raw blue}
            """
        ).strip() + "\n"
        cooked = paper_reviser_edit._postprocess_latexdiff_tex(raw)
        self.assertIn(r"{\color{red}Author raw red}", cooked)
        self.assertIn(r"{\color{blue}Author raw blue}", cooked)
        self.assertIn(r"\color{DIFADDCOLOR}", cooked)
        self.assertIn(r"\color{DIFDELCOLOR}", cooked)

    def test_postprocess_latexdiff_preserves_same_line_author_red_with_difadd(self) -> None:
        raw = textwrap.dedent(
            r"""
            \RequirePackage{color}
            \providecommand{\DIFadd}[1]{{\protect\color{blue}\uwave{#1}}}
            {\color{red}Author raw \DIFadd{new}}
            """
        ).strip() + "\n"
        cooked = paper_reviser_edit._postprocess_latexdiff_tex(raw)
        self.assertIn(r"{\color{red}Author raw \DIFadd{new}}", cooked)
        self.assertIn(r"\providecommand{\DIFadd}[1]{{\protect\color{DIFADDCOLOR}\uwave{#1}}}", cooked)

    def test_postprocess_latexdiff_preserves_same_line_author_blue_with_difdel(self) -> None:
        raw = textwrap.dedent(
            r"""
            \RequirePackage{color}
            \providecommand{\DIFdel}[1]{{\protect\color{red}\sout{#1}}}
            {\color{blue}Author raw \DIFdel{old}}
            """
        ).strip() + "\n"
        cooked = paper_reviser_edit._postprocess_latexdiff_tex(raw)
        self.assertIn(r"{\color{blue}Author raw \DIFdel{old}}", cooked)
        self.assertIn(r"\providecommand{\DIFdel}[1]{{\protect\color{DIFDELCOLOR}\sout{#1}}}", cooked)

    def test_audit_color_diff_visibility_flags_missing_markers_inside_colored_change(self) -> None:
        original = r"\textcolor{red}{old statement}" + "\n"
        clean = r"\textcolor{red}{new statement}" + "\n"
        tracked = r"\textcolor{red}{new statement}" + "\n"
        warnings = paper_reviser_edit._audit_latexdiff_color_visibility(
            original=original,
            clean=clean,
            tracked=tracked,
        )
        self.assertTrue(any("colored revision" in w.lower() for w in warnings))

    def test_build_latexdiff_artifacts_refuses_comment_only_fallback_when_binary_missing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            original_path = tmp / "original.tex"
            clean_path = tmp / "clean.tex"
            original_path.write_text("\\documentclass{article}\n\\begin{document}\nOld.\n\\end{document}\n", encoding="utf-8")
            clean_path.write_text("\\documentclass{article}\n\\begin{document}\nNew.\n\\end{document}\n", encoding="utf-8")
            with mock.patch.object(paper_reviser_edit.shutil, "which", side_effect=lambda name: None if name == "latexdiff" else "/bin/true"):
                with self.assertRaises(RuntimeError):
                    paper_reviser_edit._build_latexdiff_artifacts(
                        original_path=original_path,
                        clean_path=clean_path,
                        original=original_path.read_text(encoding="utf-8"),
                        clean=clean_path.read_text(encoding="utf-8"),
                        out_dir=tmp,
                        full_document=True,
                    )

    def test_build_latexdiff_artifacts_generates_real_diff_for_colored_text(self) -> None:
        if not paper_reviser_edit.shutil.which("latexdiff"):
            self.skipTest("latexdiff not installed")
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            original = textwrap.dedent(
                r"""
                \documentclass{article}
                \usepackage{xcolor}
                \begin{document}
                \textcolor{red}{Author colored old text.}
                \end{document}
                """
            ).strip() + "\n"
            clean = textwrap.dedent(
                r"""
                \documentclass{article}
                \usepackage{xcolor}
                \begin{document}
                \textcolor{red}{Author colored new text.}
                \end{document}
                """
            ).strip() + "\n"
            original_path = tmp / "original.tex"
            clean_path = tmp / "clean.tex"
            original_path.write_text(original, encoding="utf-8")
            clean_path.write_text(clean, encoding="utf-8")
            audit = paper_reviser_edit._build_latexdiff_artifacts(
                original_path=original_path,
                clean_path=clean_path,
                original=original,
                clean=clean,
                out_dir=tmp,
                full_document=True,
            )
            tracked = (tmp / "tracked.tex").read_text(encoding="utf-8")
            self.assertIn(r"\DIFadd", tracked)
            self.assertIn(r"\textcolor{red}{Author colored", tracked)
            self.assertIn("DIFADDCOLOR", tracked)
            self.assertEqual(audit["status"], "ready")
            self.assertEqual(audit["compile_verification"]["status"], "not_run")
            self.assertFalse(audit["compile_verification"]["clean_pdf_verified"])
            self.assertFalse(audit["compile_verification"]["latexdiff_pdf_verified"])

    def test_response_localization_audit_marks_missing_anchor_as_not_verified(self) -> None:
        audit_md = paper_reviser_edit._build_response_localization_audit(
            document_mode="referee_response",
            audit_md="# Changes\n- Revised the response in Section 1.\n",
            clean_tex="\\section{Intro}\nText.\n",
            tracked_tex="\\section{Intro}\nText.\n",
        )
        self.assertIn("NOT VERIFIED", audit_md)
        self.assertIn("referee_response", audit_md)

    def test_contract_blockers_fail_on_metadata_only_novelty_support(self) -> None:
        audit_md = textwrap.dedent(
            """
            VERDICT: READY

            NOVELTY_SUPPORT: METADATA_ONLY
            CLAIM_STRENGTH: PASS
            CORRECTION_CONVERGENCE: PASS
            """
        ).strip() + "\n"
        response_audit_md = textwrap.dedent(
            """
            # Response Revision Audit

            - document_mode: referee_response
            - localization_status: VERIFIED
            """
        ).strip() + "\n"
        blockers = paper_reviser_edit._collect_contract_blockers(
            document_mode="referee_response",
            audit_md=audit_md,
            response_revision_audit_md=response_audit_md,
            tracked_delivery={"status": "ready", "required": True},
        )
        self.assertTrue(any("metadata-only" in blocker.lower() for blocker in blockers))

    def test_contract_blockers_fail_on_unsupported_weakening_and_convergence_failure(self) -> None:
        audit_md = textwrap.dedent(
            """
            VERDICT: READY

            CLAIM_STRENGTH: FAIL
            CLAIM_STRENGTH_REASON: unsupported weakening of author response
            NOVELTY_SUPPORT: FULL_TEXT
            CORRECTION_CONVERGENCE: FAIL
            """
        ).strip() + "\n"
        response_audit_md = textwrap.dedent(
            """
            # Response Revision Audit

            - document_mode: referee_response
            - localization_status: VERIFIED
            """
        ).strip() + "\n"
        blockers = paper_reviser_edit._collect_contract_blockers(
            document_mode="referee_response",
            audit_md=audit_md,
            response_revision_audit_md=response_audit_md,
            tracked_delivery={"status": "ready", "required": True},
        )
        self.assertTrue(any("unsupported weakening" in blocker.lower() for blocker in blockers))
        self.assertTrue(any("correction-convergence" in blocker.lower() for blocker in blockers))

    def test_contract_blockers_fail_when_required_contract_fields_missing(self) -> None:
        audit_md = "VERDICT: READY\n\n## Non-blocking\n- none\n"
        response_audit_md = textwrap.dedent(
            """
            # Response Revision Audit

            - document_mode: paper_revision
            - localization_status: VERIFIED
            """
        ).strip() + "\n"
        blockers = paper_reviser_edit._collect_contract_blockers(
            document_mode="paper_revision",
            audit_md=audit_md,
            response_revision_audit_md=response_audit_md,
            tracked_delivery={"status": "ready", "required": True},
        )
        joined = "\n".join(blockers).lower()
        self.assertIn("claim_strength", joined)
        self.assertIn("novelty_support", joined)
        self.assertIn("correction_convergence", joined)

    def test_contract_blockers_fail_when_required_contract_fields_illegal(self) -> None:
        audit_md = textwrap.dedent(
            """
            VERDICT: READY
            CLAIM_STRENGTH: MAYBE
            NOVELTY_SUPPORT: PARTIAL
            CORRECTION_CONVERGENCE: UNKNOWN
            """
        ).strip() + "\n"
        response_audit_md = textwrap.dedent(
            """
            # Response Revision Audit

            - document_mode: paper_revision
            - localization_status: VERIFIED
            """
        ).strip() + "\n"
        blockers = paper_reviser_edit._collect_contract_blockers(
            document_mode="paper_revision",
            audit_md=audit_md,
            response_revision_audit_md=response_audit_md,
            tracked_delivery={"status": "ready", "required": True},
        )
        joined = "\n".join(blockers).lower()
        self.assertIn("illegal", joined)
        self.assertIn("claim_strength", joined)
        self.assertIn("novelty_support", joined)
        self.assertIn("correction_convergence", joined)

    def test_shorter_candidate_and_nonzero_auditor_are_not_silent_successes(self) -> None:
        def block(name, value):
            return f"%%__CODEX_BLOCK__{name}__BEGIN__\n{value}\n%%__CODEX_BLOCK__{name}__END__\n"
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            draft = root / "input.tex"
            draft.write_text("A repeated sentence. " * 5 + "\n")
            runner = root / "unused.sh"
            self._write_stub_runner(runner)
            for name, exit_code, expected in (("reviewed", 0, 0), ("unreviewed", 0, 1), ("failed", 1, 2),
                                               ("missing", 0, 1), ("duplicate", 0, 1), ("incomplete", 0, 1)):
                out = root / name
                argv = ["reviser", "--in", str(draft), "--out-dir", str(out), "--run-models", "--mode", "fast",
                        "--max-rounds", "1", "--writer-backend", "claude", "--writer-model", "mock-writer",
                        "--auditor-backend", "gemini", "--auditor-model", "mock-auditor",
                        "--claude-runner", str(runner), "--gemini-runner", str(runner)]

                def backend(*, stage, out_file, **kwargs):
                    if stage == "readthrough":
                        body = block("READTHROUGH_MD", "DOCUMENT_MODE: paper_revision") + block("RISK_FLAGS_MD", "None") + block("GLOBAL_STYLE_NOTES_MD", "None")
                    elif stage == "writer" or stage.startswith("repair_"):
                        body = block("CHANGES_MD", "Removed repetition.") + block("OPEN_QUESTIONS_MD", "None") + block("CLEAN_TEX", "A repeated sentence.")
                    else:
                        self.assertTrue(stage.startswith("auditor"))
                        audit = "VERDICT: READY\nCLAIM_STRENGTH: PASS\nNOVELTY_SUPPORT: NA\nCORRECTION_CONVERGENCE: PASS"
                        if name != "unreviewed":
                            audit += "\nCONTENT_PRESERVED: PASS\nREMOVAL_REVIEW: Removed four identical copies of the first sentence."
                        body = block("AUDIT_MD", audit) + block("VERIFICATION_REQUESTS_MD", "None")
                        if name != "missing":
                            requests = {"duplicate": '{"schema_version":1,"items":[{}],"items":[]}',
                                        "incomplete": '{"schema_version":1,"items":[{}]}'}
                            body += block("VERIFICATION_REQUESTS_JSON", requests.get(name, '{"schema_version":1,"items":[]}'))
                    out_file.write_text(body)
                    return exit_code if stage.startswith("auditor") else 0

                with mock.patch.object(sys, "argv", argv), mock.patch.object(paper_reviser_edit, "_run_backend", backend):
                    self.assertEqual(paper_reviser_edit.main(), expected)
                run = json.loads((out / "run.json").read_text())
                if expected != 2:
                    self.assertEqual(run["deep_verifier_verdict"], "SKIPPED")
                    self.assertEqual(run["converged"], expected == 0)
                    self.assertFalse(run["scientific_review_eligible"])
                if name in {"missing", "duplicate", "incomplete"}:
                    requests = json.loads((out / "verification_requests.json").read_text())
                    self.assertEqual(requests["status"], "unavailable")
                    self.assertNotIn("items", requests)

    def test_main_marks_full_document_latexdiff_missing_as_not_ready(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            input_tex = tmp / "draft.tex"
            input_tex.write_text(
                "\\documentclass{article}\n\\begin{document}\nOld.\n\\end{document}\n",
                encoding="utf-8",
            )
            out_dir = tmp / "out"
            claude_runner = tmp / "claude.sh"
            gemini_runner = tmp / "gemini.sh"
            self._write_stub_runner(claude_runner)
            self._write_stub_runner(gemini_runner)

            argv = [
                "paper_reviser_edit.py",
                "--in",
                str(input_tex),
                "--out-dir",
                str(out_dir),
                "--stub-models",
                "--claude-runner",
                str(claude_runner),
                "--gemini-runner",
                str(gemini_runner),
            ]
            with mock.patch.object(sys, "argv", argv):
                with mock.patch.object(
                    paper_reviser_edit.shutil,
                    "which",
                    side_effect=lambda name: None if name == "latexdiff" else "/bin/true",
                ):
                    rc = paper_reviser_edit.main()

            self.assertEqual(rc, 1)
            run = json.loads((out_dir / "run.json").read_text(encoding="utf-8"))
            self.assertFalse(run["converged"])
            self.assertEqual(run["tracked_delivery"]["status"], "not_ready")
            self.assertTrue(run["tracked_delivery"]["required"])
            self.assertIsNone(run["tracked_delivery"]["artifact_path"])
            self.assertEqual(run["tracked_delivery"]["delivery_kind"], "latexdiff_required")
            self.assertEqual(run["auditor_verdict"], "NOT_READY")
            self.assertFalse((out_dir / "tracked.tex").exists())
            self.assertIn("latexdiff", (out_dir / "audit.md").read_text(encoding="utf-8").lower())
            self.assertIn("response_revision_audit.md", run["artifacts"])

    def test_main_referee_response_missing_anchor_forces_not_ready(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            input_tex = tmp / "draft.tex"
            input_tex.write_text(
                "\\documentclass{article}\n\\begin{document}\nOld.\n\\end{document}\n",
                encoding="utf-8",
            )
            out_dir = tmp / "out"
            claude_runner = tmp / "claude.sh"
            gemini_runner = tmp / "gemini.sh"
            self._write_stub_runner(claude_runner)
            self._write_stub_runner(gemini_runner)
            argv = [
                "paper_reviser_edit.py",
                "--in",
                str(input_tex),
                "--out-dir",
                str(out_dir),
                "--stub-models",
                "--claude-runner",
                str(claude_runner),
                "--gemini-runner",
                str(gemini_runner),
            ]
            fake_response_audit = (
                "# Response Revision Audit\n\n"
                "- document_mode: referee_response\n"
                "- localization_status: NOT VERIFIED\n"
            )
            with mock.patch.object(sys, "argv", argv):
                with mock.patch.object(
                    paper_reviser_edit,
                    "_detect_revision_context",
                    return_value={"mode": "referee_response", "signals": ["test"], "score": 3},
                ):
                    with mock.patch.object(
                        paper_reviser_edit,
                        "_build_response_localization_audit",
                        return_value=fake_response_audit,
                    ):
                        rc = paper_reviser_edit.main()

            self.assertEqual(rc, 1)
            run = json.loads((out_dir / "run.json").read_text(encoding="utf-8"))
            self.assertFalse(run["converged"])
            self.assertEqual(run["auditor_verdict"], "NOT_READY")
            audit_md = (out_dir / "audit.md").read_text(encoding="utf-8")
            self.assertIn("response localization", audit_md.lower())

    def test_main_marks_fragment_audit_view_as_non_delivery(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            input_tex = tmp / "fragment.tex"
            input_tex.write_text("\\section{Intro}\nOld.\n", encoding="utf-8")
            out_dir = tmp / "out"
            claude_runner = tmp / "claude.sh"
            gemini_runner = tmp / "gemini.sh"
            self._write_stub_runner(claude_runner)
            self._write_stub_runner(gemini_runner)

            argv = [
                "paper_reviser_edit.py",
                "--in",
                str(input_tex),
                "--out-dir",
                str(out_dir),
                "--stub-models",
                "--claude-runner",
                str(claude_runner),
                "--gemini-runner",
                str(gemini_runner),
            ]
            with mock.patch.object(sys, "argv", argv):
                rc = paper_reviser_edit.main()

            self.assertEqual(rc, 0)
            run = json.loads((out_dir / "run.json").read_text(encoding="utf-8"))
            self.assertEqual(run["tracked_delivery"]["status"], "audit_only")
            self.assertFalse(run["tracked_delivery"]["valid_tracked_delivery"])
            self.assertEqual(run["tracked_delivery"]["delivery_kind"], "fragment_audit_view")
            self.assertFalse((out_dir / "tracked.tex").exists())
            fragment_audit = out_dir / "tracked_fragment_audit.tex"
            self.assertTrue(fragment_audit.is_file())
            self.assertEqual(Path(run["tracked_delivery"]["artifact_path"]).resolve(), fragment_audit.resolve())

    def test_main_marks_full_document_latexdiff_nonzero_as_not_ready(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            input_tex = tmp / "draft.tex"
            input_tex.write_text("\\documentclass{article}\n\\begin{document}\nOld.\n\\end{document}\n", encoding="utf-8")
            out_dir = tmp / "out"
            claude_runner = tmp / "claude.sh"
            gemini_runner = tmp / "gemini.sh"
            self._write_stub_runner(claude_runner)
            self._write_stub_runner(gemini_runner)
            argv = [
                "paper_reviser_edit.py",
                "--in",
                str(input_tex),
                "--out-dir",
                str(out_dir),
                "--stub-models",
                "--claude-runner",
                str(claude_runner),
                "--gemini-runner",
                str(gemini_runner),
            ]
            fake_proc = mock.Mock(returncode=2, stdout="", stderr="boom")
            with mock.patch.object(sys, "argv", argv):
                with mock.patch.object(
                    paper_reviser_edit.shutil,
                    "which",
                    side_effect=lambda name: "/usr/bin/latexdiff" if name == "latexdiff" else "/bin/true",
                ):
                    with mock.patch.object(paper_reviser_edit.subprocess, "run", return_value=fake_proc):
                        rc = paper_reviser_edit.main()
            run = json.loads((out_dir / "run.json").read_text(encoding="utf-8"))
            self.assertEqual(rc, 1)
            self.assertFalse(run["converged"])
            self.assertEqual(run["tracked_delivery"]["status"], "not_ready")
            self.assertEqual(run["auditor_verdict"], "NOT_READY")
            self.assertFalse((out_dir / "tracked.tex").exists())

    def test_main_marks_full_document_latexdiff_empty_stdout_as_not_ready(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            input_tex = tmp / "draft.tex"
            input_tex.write_text("\\documentclass{article}\n\\begin{document}\nOld.\n\\end{document}\n", encoding="utf-8")
            out_dir = tmp / "out"
            claude_runner = tmp / "claude.sh"
            gemini_runner = tmp / "gemini.sh"
            self._write_stub_runner(claude_runner)
            self._write_stub_runner(gemini_runner)
            argv = [
                "paper_reviser_edit.py",
                "--in",
                str(input_tex),
                "--out-dir",
                str(out_dir),
                "--stub-models",
                "--claude-runner",
                str(claude_runner),
                "--gemini-runner",
                str(gemini_runner),
            ]
            fake_proc = mock.Mock(returncode=0, stdout="   ", stderr="")
            with mock.patch.object(sys, "argv", argv):
                with mock.patch.object(
                    paper_reviser_edit.shutil,
                    "which",
                    side_effect=lambda name: "/usr/bin/latexdiff" if name == "latexdiff" else "/bin/true",
                ):
                    with mock.patch.object(paper_reviser_edit.subprocess, "run", return_value=fake_proc):
                        rc = paper_reviser_edit.main()
            run = json.loads((out_dir / "run.json").read_text(encoding="utf-8"))
            self.assertEqual(rc, 1)
            self.assertFalse(run["converged"])
            self.assertEqual(run["tracked_delivery"]["status"], "not_ready")
            self.assertEqual(run["auditor_verdict"], "NOT_READY")
            self.assertFalse((out_dir / "tracked.tex").exists())

    def test_backend_families_cover_all_five_cli_runners(self) -> None:
        self.assertEqual(
            set(paper_reviser_edit.BACKEND_FAMILIES),
            {"claude", "gemini", "codex", "opencode", "kimi"},
        )

    def test_resolve_family_runner_maps_family_to_run_script(self) -> None:
        base = paper_reviser_edit._skill_root().parent
        for family in paper_reviser_edit.BACKEND_FAMILIES:
            expected = base / f"{family}-cli-runner" / "scripts" / f"run_{family}.sh"
            resolved = paper_reviser_edit._resolve_family_runner(family)
            # Resolver returns the exact family path when present, else None.
            if resolved is not None:
                self.assertEqual(resolved, expected)

    def test_run_backend_dispatches_generically_with_core_flags(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            captured: dict[str, list[str]] = {}

            def fake_run_cmd(cmd: list[str], *, trace_path: Path, stage: str) -> int:
                captured["cmd"] = cmd
                return 0

            for family in paper_reviser_edit.BACKEND_FAMILIES:
                runner = tmp / f"run_{family}.sh"
                runner.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
                sys_f = tmp / "sys.txt"
                usr_f = tmp / "usr.txt"
                out_f = tmp / "out.txt"
                sys_f.write_text("sys", encoding="utf-8")
                usr_f.write_text("usr", encoding="utf-8")
                with mock.patch.object(paper_reviser_edit, "_run_cmd", side_effect=fake_run_cmd):
                    code = paper_reviser_edit._run_backend(
                        project_root=tmp,
                        backend=family,
                        runners={family: runner},
                        model="some-model",
                        system_prompt_file=sys_f,
                        prompt_file=usr_f,
                        out_file=out_f,
                        trace_path=tmp / "trace.jsonl",
                        stage="stage",
                    )
                self.assertEqual(code, 0)
                cmd = captured["cmd"]
                self.assertEqual(cmd[:2], ["bash", str(runner)])
                self.assertEqual("--no-fallback" in cmd, family in {"opencode", "kimi", "gemini"})
                # Uniform four core flags for every family.
                self.assertIn("--model", cmd)
                self.assertEqual(cmd[cmd.index("--model") + 1], "some-model")
                self.assertEqual(cmd[cmd.index("--system-prompt-file") + 1], str(sys_f))
                self.assertEqual(cmd[cmd.index("--prompt-file") + 1], str(usr_f))
                self.assertEqual(cmd[cmd.index("--out") + 1], str(out_f))

    def test_run_backend_rejects_unresolved_backend(self) -> None:
        with self.assertRaises(ValueError):
            paper_reviser_edit._run_backend(
                project_root=Path.cwd(),
                backend="codex",
                runners={"claude": Path("/nope")},
                model="m",
                system_prompt_file=Path("/s"),
                prompt_file=Path("/u"),
                out_file=Path("/o"),
                trace_path=Path("/t"),
                stage="stage",
            )

    def test_stub_and_dry_runs_do_not_resolve_runners_or_issue_verdicts(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            draft = root / "input.tex"
            draft.write_text("A simple passage.\n")
            for flag, mode in (("--stub-models", "stub"), ("--dry-run", "dry_run")):
                out = root / mode
                argv = ["reviser", "--in", str(draft), "--out-dir", str(out), flag]
                with mock.patch.object(sys, "argv", argv), mock.patch.object(
                        paper_reviser_edit, "_resolve_family_runner", side_effect=AssertionError):
                    self.assertEqual(paper_reviser_edit.main(), 0)
                run = json.loads((out / "run.json").read_text())
                self.assertEqual(run["execution_mode"], mode)
                self.assertEqual(run["stub"], mode == "stub")
                self.assertFalse(run["scientific_review_eligible"])
                self.assertFalse(run["converged"])
                if mode == "stub":
                    self.assertTrue(run["simulation_passed"])
                    self.assertFalse(run["correction_convergence"]["converged"])
                    self.assertEqual(run["auditor_verdict"], "SIMULATED")
                    self.assertEqual(run["deep_verifier_verdict"], "SIMULATED")
                    for artifact in ("audit.md", "deep_verification.md"):
                        self.assertNotIn("VERDICT: READY", (out / artifact).read_text())

    def test_deep_verification_rejects_route_replacement_and_model_reuse(self):
        from argparse import Namespace
        with tempfile.TemporaryDirectory() as td:
            args = Namespace(writer_backend="opencode", writer_model="provider/write",
                             auditor_backend="opencode", auditor_model="provider/check",
                             fallback_auditor="off", secondary_deep_verify_backend="opencode",
                             secondary_deep_verify_model="provider/deep", codex_verify=True,
                             codex_model="deep", codex_config=["model=other"])
            with self.assertRaisesRegex(ValueError, "route overrides"):
                paper_reviser_edit._authorize_roles(args, Path(td))
            args.codex_config = []
            with self.assertRaisesRegex(ValueError, "distinct models"):
                paper_reviser_edit._authorize_roles(args, Path(td))
            args.secondary_deep_verify_model = "provider/second"
            paper_reviser_edit._authorize_roles(args, Path(td))

    def test_live_routes_require_explicit_distinct_authorized_models_before_dispatch(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            draft = root / "input.tex"
            draft.write_text("A simple passage.\n")
            policy = root / ".nullius" / "agents.json"
            policy.parent.mkdir()
            policy.write_text(json.dumps({"version": 1, "families": {
                "disabled": {"runner": "opencode", "models": {"default": "provider/disabled"}, "available": False},
                "blocked": {"runner": "codex", "models": {"default": "deep"}, "available": False},
            }}))
            routes = ["--writer-backend", "opencode", "--writer-model", "provider/write",
                      "--auditor-backend", "opencode", "--auditor-model", "provider/audit"]
            blocked = "provider/disabled"
            cases = [[], routes, routes + ["--codex-model", "deep"],
                     routes + ["--mode", "fast", "--fallback-auditor", "opencode"],
                     routes + ["--mode", "fast", "--fallback-auditor", "opencode",
                               "--fallback-auditor-model", "other/write"],
                     routes + ["--mode", "fast", "--fallback-auditor", "opencode",
                               "--fallback-auditor-model", blocked],
                     routes + ["--no-codex-verify", "--secondary-deep-verify-backend", "opencode",
                               "--secondary-deep-verify-model", blocked],
                     routes + ["--mode", "fast", "--writer-model", blocked],
                     routes + ["--mode", "fast", "--auditor-model", "family:disabled"],
                     routes + ["--mode", "fast", "--auditor-model", "provider/write"],
                     routes + ["--codex-model", "deep", "--codex-config", "model=other"]]
            for index, case in enumerate(cases):
                out = root / str(index)
                argv = ["reviser", "--in", str(draft), "--out-dir", str(out), "--run-models", *case]
                with self.subTest(args=case), mock.patch.object(sys, "argv", argv), mock.patch.object(
                        paper_reviser_edit, "_resolve_family_runner", side_effect=AssertionError):
                    self.assertEqual(paper_reviser_edit.main(), 2)
                    run = json.loads((out / "run.json").read_text())
                    self.assertEqual(run["execution_mode"], "live")
                    self.assertFalse(run["scientific_review_eligible"])
                    self.assertFalse(run["converged"])
                    self.assertFalse(run["audit_routes"])

    def test_main_errors_when_selected_family_runner_missing(self) -> None:
        # Selecting a family whose runner cannot be resolved fails closed.
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            input_tex = tmp / "fragment.tex"
            input_tex.write_text("\\section{Intro}\nOld.\n", encoding="utf-8")
            out_dir = tmp / "out"
            claude_runner = tmp / "claude.sh"
            gemini_runner = tmp / "gemini.sh"
            self._write_stub_runner(claude_runner)
            self._write_stub_runner(gemini_runner)

            argv = [
                "paper_reviser_edit.py",
                "--in",
                str(input_tex),
                "--out-dir",
                str(out_dir),
                "--run-models", "--mode", "fast",
                "--writer-backend", "codex", "--writer-model", "mock-writer",
                "--auditor-model", "provider/mock-check",
                "--auditor-backend",
                "opencode",
                "--claude-runner",
                str(claude_runner),
                "--gemini-runner",
                str(gemini_runner),
            ]
            with mock.patch.object(sys, "argv", argv):
                with mock.patch.object(paper_reviser_edit, "_resolve_family_runner", return_value=None):
                    rc = paper_reviser_edit.main()
            self.assertEqual(rc, 2)

    def test_fallback_rechecks_authorization_and_records_the_actual_route(self) -> None:
        def block(name, text):
            return f"%%__CODEX_BLOCK__{name}__BEGIN__\n{text}\n%%__CODEX_BLOCK__{name}__END__\n"

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            draft = root / "fragment.tex"
            draft.write_text("An example sentence.\n")
            # Family selection checks PATH before the mocked runner is invoked.
            runner = root / "opencode"
            self._write_stub_runner(runner)
            policy = root / ".nullius" / "agents.json"
            policy.parent.mkdir()

            def set_policy(enabled):
                policy.write_text(json.dumps({"version": 1, "families": {
                    "backup": {"runner": "opencode", "models": {"default": "provider/backup"}, "available": enabled}
                }}))

            for revoke in (False, True):
                set_policy(True)
                out = root / f"run-{revoke}"
                argv = ["reviser", "--in", str(draft), "--out-dir", str(out), "--mode", "fast", "--run-models",
                        "--writer-backend", "opencode", "--writer-model", "provider/write",
                        "--auditor-backend", "opencode", "--auditor-model", "provider/primary",
                        "--fallback-auditor", "opencode", "--fallback-auditor-model", "family:backup"]
                calls = []

                def offline(cmd, *, stage, **kwargs):
                    self.assertIn("--no-fallback", cmd)
                    route = cmd[cmd.index("--model") + 1]
                    calls.append(route)
                    target = Path(cmd[cmd.index("--out") + 1])
                    if stage == "readthrough":
                        body = (block("READTHROUGH_MD", "DOCUMENT_MODE: paper_revision")
                                + block("RISK_FLAGS_MD", "None") + block("GLOBAL_STYLE_NOTES_MD", "None"))
                    elif stage == "writer":
                        body = (block("CHANGES_MD", "No changes.") + block("OPEN_QUESTIONS_MD", "None")
                                + block("CLEAN_TEX", draft.read_text()))
                    elif route == "provider/primary":
                        if revoke:
                            set_policy(False)
                        return 1
                    else:
                        self.assertEqual(route, "provider/backup")
                        body = (block("AUDIT_MD", "VERDICT: READY\nCLAIM_STRENGTH: PASS\nNOVELTY_SUPPORT: NA\nCORRECTION_CONVERGENCE: PASS")
                                + block("VERIFICATION_REQUESTS_MD", "None")
                                + block("VERIFICATION_REQUESTS_JSON", '{"schema_version":1,"items":[]}'))
                    target.write_text(body)
                    return 0

                with mock.patch.dict(os.environ, {"PATH": str(root)}), mock.patch.object(
                        sys, "argv", argv), mock.patch.object(
                        paper_reviser_edit, "_resolve_family_runner", return_value=runner), mock.patch.object(
                        paper_reviser_edit, "_run_cmd", side_effect=offline):
                    self.assertEqual(paper_reviser_edit.main(), 2 if revoke else 0)
                run = json.loads((out / "run.json").read_text())
                self.assertEqual(run["converged"], not revoke)
                self.assertEqual(calls[:4], ["provider/write"] * 2 + ["provider/primary"] * 2)
                self.assertEqual(calls[4:], [] if revoke else ["provider/backup"])
                self.assertEqual([a["model"] for a in run["audit_routes"]], calls[2:])

    def test_explicit_deep_and_secondary_models_and_timeout_scope(self) -> None:
        def block(name, text):
            return f"%%__CODEX_BLOCK__{name}__BEGIN__\n{text}\n%%__CODEX_BLOCK__{name}__END__\n"

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            draft = root / "fragment.tex"
            draft.write_text("An example sentence.\n")
            runner = root / "offline.sh"
            self._write_stub_runner(runner)
            policy = root / ".nullius" / "agents.json"
            policy.parent.mkdir()
            policy.write_text(json.dumps({"version": 1, "families": {
                "checker": {"runner": "codex", "models": {"default": "local-check"}},
                "secondary": {"runner": "opencode", "models": {"default": "provider/secondary"}},
            }}))
            for timeout in (False, True):
                out = root / f"run-{timeout}"
                argv = ["reviser", "--in", str(draft), "--out-dir", str(out), "--run-models",
                        "--writer-backend", "opencode", "--writer-model", "provider/write",
                        "--auditor-backend", "opencode", "--auditor-model", "provider/audit",
                        "--codex-model", "family:checker", "--codex-timeout-policy", "allow-secondary",
                        "--secondary-deep-verify-backend", "opencode",
                        "--secondary-deep-verify-model", "family:secondary"]
                calls = []

                def offline(cmd, **kwargs):
                    route = cmd[cmd.index("--model") + 1]
                    calls.append(route)
                    if cmd[0] == "mock-codex":
                        self.assertEqual(route, "local-check")
                        if timeout:
                            raise paper_reviser_edit.subprocess.TimeoutExpired(cmd, 1)
                        target = Path(cmd[cmd.index("--output-last-message") + 1])
                        body = block("DEEP_VERIFICATION_MD", "VERDICT: READY")
                    else:
                        self.assertIn("--no-fallback", cmd)
                        target = Path(cmd[cmd.index("--out") + 1])
                        if route == "provider/write" and "readthrough" in target.name:
                            body = (block("READTHROUGH_MD", "DOCUMENT_MODE: paper_revision")
                                    + block("RISK_FLAGS_MD", "None") + block("GLOBAL_STYLE_NOTES_MD", "None"))
                        elif route == "provider/write":
                            body = (block("CHANGES_MD", "No changes.") + block("OPEN_QUESTIONS_MD", "None")
                                    + block("CLEAN_TEX", draft.read_text()))
                        elif route == "provider/secondary":
                            body = block("DEEP_VERIFICATION_SECONDARY_MD", "VERDICT: READY")
                        else:
                            body = (block("AUDIT_MD", "VERDICT: READY\nCLAIM_STRENGTH: PASS\nNOVELTY_SUPPORT: NA\nCORRECTION_CONVERGENCE: PASS")
                                    + block("VERIFICATION_REQUESTS_MD", "None")
                                    + block("VERIFICATION_REQUESTS_JSON", '{"schema_version":1,"items":[]}'))
                    target.write_text(body)
                    return paper_reviser_edit.subprocess.CompletedProcess(cmd, 0, "", "")

                with mock.patch.object(sys, "argv", argv), mock.patch.object(
                        paper_reviser_edit, "_resolve_family_runner", return_value=runner), mock.patch.object(
                        paper_reviser_edit.shutil, "which", return_value="mock-codex"), mock.patch.object(
                        paper_reviser_edit.subprocess, "run", side_effect=offline):
                    self.assertEqual(paper_reviser_edit.main(), 0)
                run = json.loads((out / "run.json").read_text())
                self.assertEqual(run["scientific_review_eligible"], not timeout)
                self.assertEqual(run["deep_verifier_verdict"], "NOT_READY" if timeout else "READY")
                self.assertEqual(calls, ["provider/write"] * 2 + ["provider/audit", "local-check", "provider/secondary"])

    def test_skill_docs_and_marketplace_describe_new_contracts(self) -> None:
        skill_dir = Path(__file__).resolve().parents[2]
        md = (skill_dir / "SKILL.md").read_text(encoding="utf-8")
        zh = (skill_dir / "SKILL.zh.md").read_text(encoding="utf-8")
        market = (Path(__file__).resolve().parents[4] / "packages" / "skills-market" / "packages" / "paper-reviser.json").read_text(
            encoding="utf-8"
        )

        combined = "\n".join([md.lower(), zh.lower(), market.lower()])
        self.assertIn("evidence-calibrated", combined)
        self.assertIn("claim-strength", combined)
        self.assertIn("referee comments", combined)
        self.assertIn("read-only", combined)
        self.assertIn("author color", combined)
        self.assertIn("latexdiff", combined)
        self.assertIn("novelty", combined)
        self.assertIn("correction-convergence", combined)
        self.assertIn("response_revision_audit.md", combined)
        self.assertIn("does not provide a generic tex compile/fix runtime", md.lower())
        self.assertIn("substitute the clean pdf for the diff pdf", md.lower())
        self.assertIn("通用 TeX 编译/修复引擎", zh)
        self.assertIn("冒充 diff PDF", zh)


if __name__ == "__main__":
    unittest.main()
