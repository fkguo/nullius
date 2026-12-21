#!/usr/bin/env python3
"""Verify that a review still applies to the current input bytes.

The reviewer judges the packet assembled at launch. This checker compares every
file-backed input and any git-diff target with the hashes recorded in
``inputs/review_input_manifest.json``. A changed, missing, or unreadable input
makes the review stale; it does not rewrite the model's historical verdict. The
manifest is the trusted launch record, not a signature: commit it or record its
hash outside the mutable review directory when deliberate co-editing is in scope.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
import threading
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional


MANIFEST_RELATIVE_PATH = Path("inputs") / "review_input_manifest.json"
REPORT_FILENAME = "post_review_freshness.json"


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _check_file_entry(entry: dict[str, Any]) -> dict[str, Any]:
    path = Path(str(entry.get("path", "")))
    reviewed_sha256 = str(entry.get("sha256", ""))
    result = {
        "kind": entry.get("kind"),
        "path": str(path),
        "reviewed_sha256": reviewed_sha256,
        "current_sha256": None,
        "status": "unreadable",
    }
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        result["status"] = "missing"
        return result
    except OSError as exc:
        result["status"] = "unreadable"
        result["error"] = str(exc)
        return result

    current_sha256 = _sha256(data)
    result["current_sha256"] = current_sha256
    result["status"] = "fresh" if current_sha256 == reviewed_sha256 else "changed"
    return result


def _check_diff_target(entry: dict[str, Any], *, working_directory: Path) -> dict[str, Any]:
    diff_range = str(entry.get("range", ""))
    reviewed_sha256 = str(entry.get("sha256", ""))
    result = {
        "range": diff_range,
        "working_directory": str(working_directory),
        "reviewed_sha256": reviewed_sha256,
        "current_sha256": None,
        "status": "unreadable",
    }
    if not diff_range or diff_range.startswith("-"):
        result["status"] = "invalid_range"
        result["error"] = "diff range is empty or starts with '-'"
        return result
    try:
        proc = subprocess.run(
            ["git", "diff", "--no-ext-diff", "--no-textconv", diff_range],
            cwd=working_directory,
            check=False,
            capture_output=True,
        )
    except OSError as exc:
        result["status"] = "unreadable"
        result["error"] = str(exc)
        return result
    if proc.returncode != 0:
        result["status"] = "diff_failed"
        result["error"] = proc.stderr.decode("utf-8", errors="replace").strip()
        return result

    current_sha256 = _sha256(proc.stdout)
    result["current_sha256"] = current_sha256
    result["status"] = "fresh" if current_sha256 == reviewed_sha256 else "changed"
    return result


def build_report(manifest: dict[str, Any]) -> dict[str, Any]:
    working_directory = Path(str(manifest.get("working_directory", "")))
    file_results = [
        _check_file_entry(entry) for entry in list(manifest.get("file_inputs") or [])
    ]
    diff_result = None
    diff_entry = manifest.get("target_diff")
    if isinstance(diff_entry, dict):
        diff_result = _check_diff_target(diff_entry, working_directory=working_directory)

    statuses = [entry["status"] for entry in file_results]
    if diff_result is not None:
        statuses.append(diff_result["status"])
    fresh = bool(statuses) and all(status == "fresh" for status in statuses)
    targets = [entry for entry in file_results if entry["kind"] in ("target_artifact", "declared_target")]
    if diff_result is not None:
        targets.append(diff_result)
    return {
        "schema_version": 1,
        "checked_at_utc": datetime.now(timezone.utc).isoformat(),
        "status": "FRESH" if fresh else "STALE",
        "target_status": ("UNTRACKED" if not targets else
                          "FRESH" if all(t["status"] == "fresh" for t in targets) else "STALE"),
        "role": manifest.get("role"),
        "file_inputs": file_results,
        "target_diff": diff_result,
    }


def verify_review_dir(review_dir: Path) -> tuple[dict[str, Any], Path]:
    review_dir = review_dir.expanduser().resolve()
    manifest_path = review_dir / MANIFEST_RELATIVE_PATH
    if not manifest_path.is_file():
        raise ValueError(f"review input manifest not found: {manifest_path}")
    try:
        manifest_bytes = manifest_path.read_bytes()
        manifest = json.loads(manifest_bytes.decode("utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"cannot read review input manifest {manifest_path}: {exc}") from exc
    if not isinstance(manifest, dict):
        raise ValueError("review input manifest must be an object")
    if manifest.get("schema_version") != 1:
        raise ValueError(
            f"unsupported review input manifest version: {manifest.get('schema_version')!r}"
        )
    file_inputs = manifest.get("file_inputs")
    if not isinstance(file_inputs, list) or any(
        not isinstance(entry, dict) for entry in file_inputs
    ):
        raise ValueError("review input manifest file_inputs must be a list of objects")
    target_diff = manifest.get("target_diff")
    if target_diff is not None and not isinstance(target_diff, dict):
        raise ValueError("review input manifest target_diff must be an object or null")
    working_directory = manifest.get("working_directory")
    if not isinstance(working_directory, str) or not working_directory:
        raise ValueError("review input manifest working_directory must be a non-empty string")
    report = build_report(manifest)
    report["manifest_sha256"] = _sha256(manifest_bytes)
    return report, manifest_path


class PanelInputs:
    """Bind the selected prompts and declared files without exposing targets to a seat.

    The initial manifest is durable before dispatch. Two-phase prompts and
    fallback overrides become available later and are bound before their own
    calls. Never regenerate earlier hashes from a possibly changed source.
    """

    def __init__(self, directory: Path, write: Callable[[Path, str], None]):
        self.directory = directory
        self.path = directory / MANIFEST_RELATIVE_PATH
        self.write = write
        self.entries: list[dict[str, Any]] = []
        self.lock = threading.Lock()
        self.digest: Optional[str] = None
        self.error: Optional[str] = None

    def bind(self, kind: str, path: Optional[Path], **seat: Any) -> None:
        if path is None:
            return
        with self.lock:
            try:
                data = path.read_bytes()
                entry = {"kind": kind, "path": str(path), "sha256": _sha256(data),
                         "bytes": len(data), **seat}
                if entry not in self.entries:
                    self.entries.append(entry)
                    if self.digest is not None:
                        self._persist()
            except (OSError, ValueError) as exc:
                self.error = str(exc)

    def _persist(self) -> None:
        if self.digest is not None and _sha256(self.path.read_bytes()) != self.digest:
            raise ValueError("review input manifest changed during dispatch")
        manifest = {"schema_version": 1, "role": "panel",
                    "working_directory": str(Path.cwd().resolve()),
                    "file_inputs": self.entries, "target_diff": None}
        text = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
        self.write(self.path, text)
        self.digest = _sha256(text.encode("utf-8"))

    def check(self, *, before: bool) -> dict[str, Any]:
        path = self.directory / ("pre_review_freshness.json" if before else REPORT_FILENAME)
        try:
            if self.error:
                raise ValueError(self.error)
            if before:
                self._persist()
            report, _ = verify_review_dir(self.directory)
            if report["manifest_sha256"] != self.digest:
                raise ValueError("review input manifest changed during dispatch")
        except (OSError, ValueError) as exc:
            report = {"schema_version": 1, "status": "UNVERIFIABLE",
                      "target_status": "UNVERIFIABLE", "error": str(exc)}
        report["manifest_path"] = str(self.path)
        try:
            self.write(path, json.dumps(report, indent=2, sort_keys=True) + "\n")
        except OSError as exc:
            report.update(status="UNVERIFIABLE", error=str(exc))
        return {"status": report["status"], "target_status": report["target_status"],
                "manifest": str(self.path), "manifest_sha256": self.digest, "report": str(path),
                **({"error": report["error"]} if "error" in report else {})}


def _parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--review-dir", required=True, type=Path)
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Optional JSON report path; stdout always receives the report.",
    )
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = _parse_args(argv)
    try:
        report, manifest_path = verify_review_dir(args.review_dir)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    report["manifest_path"] = str(manifest_path)
    rendered = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if args.output is not None:
        output_path = args.output.expanduser().resolve()
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(rendered, encoding="utf-8")
    print(rendered, end="")
    return 0 if report["status"] == "FRESH" else 3


if __name__ == "__main__":
    raise SystemExit(main())
