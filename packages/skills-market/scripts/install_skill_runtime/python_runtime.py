from __future__ import annotations

import os
import pathlib
import sys
from typing import Any

from .source_payload import run_checked


def python_bin_relative_path() -> pathlib.PurePosixPath:
    if os.name == "nt":
        return pathlib.PurePosixPath(".venv/Scripts/python.exe")
    return pathlib.PurePosixPath(".venv/bin/python")


def resolve_base_python() -> pathlib.Path:
    current = pathlib.Path(sys.executable).resolve()
    prefix = pathlib.Path(sys.prefix).resolve()
    base_prefix = pathlib.Path(sys.base_prefix).resolve()
    if prefix == base_prefix:
        return current

    candidates: list[pathlib.Path] = []
    try:
        candidates.append(base_prefix / current.relative_to(prefix))
    except ValueError:
        pass

    subdir = "Scripts" if os.name == "nt" else "bin"
    candidates.extend(
        [
            base_prefix / subdir / current.name,
            base_prefix / subdir / "python3",
            base_prefix / subdir / "python",
        ]
    )
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise RuntimeError(
        "installer is running inside a virtual environment but could not locate a base interpreter "
        f"under {base_prefix}"
    )


def create_isolated_venv(skill_root: pathlib.Path, packages: list[str]) -> dict[str, Any]:
    venv_dir = skill_root / ".venv"
    python_executable = resolve_base_python()
    run_checked([str(python_executable), "-m", "venv", str(venv_dir)])
    venv_python = skill_root / python_bin_relative_path()
    if not venv_python.is_file():
        raise RuntimeError(f"created venv is missing interpreter: {venv_python}")
    if packages:
        run_checked(
            [
                str(venv_python),
                "-m",
                "pip",
                "install",
                "--disable-pip-version-check",
                "--no-input",
                "--no-cache-dir",
                *packages,
            ]
        )

    return {
        "mode": "isolated-venv",
        "venv_dir": ".venv",
        "venv_python": python_bin_relative_path().as_posix(),
        # Dependency inputs may be private wheel paths or authenticated URLs.
        # Keep those install-time values out of copied installation metadata.
        "requested_package_count": len(packages),
    }


def verify_isolated_venv(skill_root: pathlib.Path) -> None:
    """Check the interpreter, pip launcher and POSIX activation after installation."""
    python = skill_root / python_bin_relative_path()
    venv = python.parent.parent
    pip = python.with_name("pip.exe" if os.name == "nt" else "pip")
    module = run_checked([str(python), "-I", "-m", "pip", "--version"])
    launcher = run_checked([str(pip), "--version"])
    if str(venv) + os.sep not in module.stdout or launcher.stdout != module.stdout:
        raise RuntimeError("pip does not resolve to the installed virtual environment")
    if os.name == "posix":
        run_checked([
            "/bin/sh", "-c",
            '. "$1" && [ "$VIRTUAL_ENV" = "$2" ] && [ "$(command -v python)" = "$2/bin/python" ]',
            "verify-activation", str(python.with_name("activate")), str(venv),
        ])
