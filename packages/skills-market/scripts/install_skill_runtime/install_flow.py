from __future__ import annotations

import datetime as dt
import json
import pathlib
import shutil
import tempfile
from typing import Any

from .python_runtime import create_isolated_venv, python_bin_relative_path, verify_isolated_venv
from .replacement import identity, protect_sources, publish, recover
from .skill_note import inject_python_runtime_note
from .source_payload import check_files, file_digest


def copy_payload(stage_root: pathlib.Path, source_dir: pathlib.Path, files: list[pathlib.Path]) -> None:
    for source_file in files:
        if source_file.is_symlink():
            raise RuntimeError(f"refuse to copy symlink payload file: {source_file}")
        rel = source_file.relative_to(source_dir)
        out = stage_root / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source_file, out, follow_symlinks=False)


def check_destination(destination: pathlib.Path, force: bool) -> list[int] | None:
    original = identity(destination)
    if original is None:
        return None
    if not force:
        raise RuntimeError(f"target already exists: {destination} (use --force to replace)")
    marker = destination / "SKILL.md"
    if destination.is_symlink() or marker.is_symlink() or not marker.is_file():
        raise RuntimeError(f"refuse to replace a non-skill target: {destination}")
    return original


def install_payload(
    *,
    package_id: str,
    target_root: pathlib.Path,
    source_dir: pathlib.Path,
    files: list[pathlib.Path],
    metadata: dict[str, Any],
    python_runtime: dict[str, Any] | None,
    install_mode: str,
    auto_safe_evaluation: dict[str, Any] | None,
    force: bool,
    dry_run: bool,
) -> None:
    destination = target_root / package_id
    if package_id in {".", ".."} or destination.parent != target_root:
        raise RuntimeError(f"invalid installation target: {package_id}")
    protect_sources([source_dir], [destination])
    if not dry_run:
        recover(destination)
    if dry_run and not force and identity(destination) is not None:
        print(f"[dry-run] {package_id}: target exists and would fail without --force: {destination}")
        return
    original = check_destination(destination, force)

    if dry_run:
        runtime_msg = ""
        if python_runtime is not None:
            runtime_msg = f" with isolated Python runtime ({len(python_runtime['packages'])} package(s))"
        print(f"[dry-run] {package_id}: would install {len(files)} files to {destination}{runtime_msg}")
        return

    target_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=f".{package_id}-stage-", dir=str(target_root)) as tmp:
        stage_dir = pathlib.Path(tmp)
        stage_root = stage_dir / "payload"
        stage_root.mkdir()
        expected = {file.relative_to(source_dir).as_posix(): file_digest(file) for file in files}
        if auto_safe_evaluation is not None and expected != auto_safe_evaluation["source_files_sha256"]:
            raise RuntimeError(f"auto-safe source changed before installation: {package_id}")
        copy_payload(stage_root, source_dir, files)
        check_files(stage_root, expected)

        install_record = {
            "package_id": package_id,
            "installed_at_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
            "install_mode": install_mode,
            **metadata,
            "file_count": len(files),
        }
        if auto_safe_evaluation is not None:
            install_record["auto_safe_evaluation"] = auto_safe_evaluation

        if python_runtime is not None:
            inject_python_runtime_note(stage_root / "SKILL.md", python_bin_relative_path().as_posix())
            expected["SKILL.md"] = file_digest(stage_root / "SKILL.md")

        def finish_install() -> None:
            # Virtual environments embed absolute paths in console scripts and
            # activation files. Create them only at their final location.
            if python_runtime is not None:
                install_record["python_runtime"] = create_isolated_venv(destination, python_runtime["packages"])
                verify_isolated_venv(destination)
            check_files(destination, expected)
            install_record["files_sha256"] = expected
            receipt = destination / ".market_install.json"
            with receipt.open("x", encoding="utf-8") as stream:
                json.dump(install_record, stream, ensure_ascii=False, indent=2)
                stream.write("\n")
            if json.loads(receipt.read_text(encoding="utf-8")) != install_record:
                raise RuntimeError(f"installed metadata mismatch: {package_id}")

        publish(stage_root, destination, original, finish_install)
    print(f"[ok] installed {package_id} -> {destination}")
