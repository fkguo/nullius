"""Read and preserve the exact project bytes used for a posterior decision."""

from __future__ import annotations

import hashlib
import os
import tempfile
from pathlib import Path
from urllib.parse import quote


class Material:
    """A project file read once, with separate source and immutable references."""

    def __init__(self, path: Path, project_root: Path, name: str):
        self.root = project_root.resolve(strict=True)
        source = path.resolve(strict=True)
        if not source.is_relative_to(self.root) or not source.is_file():
            raise ValueError(f"{name} is not a file inside the project: {path}")
        self.path = source
        self.data = source.read_bytes()
        digest = hashlib.sha256(self.data).hexdigest()
        relative = source.relative_to(self.root)
        self.source_ref = f"project://{quote(relative.as_posix())}#sha256:{digest}"
        # Reuse existing content-addressed files. Ordinary working files can
        # change in the next review, so a path plus a hash alone is not enough.
        if digest in relative.parts or source.stem == digest:
            dest = relative
        elif name == "report.md":
            # A byte-for-byte Markdown snapshot must keep its link base.
            dest = relative.with_name(f"posterior-report-{digest}.md")
        else:
            dest = Path("artifacts", "idea-posterior", digest, name)
        self.snapshot = self.root / dest
        self.ref = f"project://{quote(dest.as_posix())}#sha256:{digest}"

    def preserve(self) -> None:
        """Publish complete bytes without overwriting a conflicting record."""
        if self.path.resolve(strict=True) != self.path or self.path.read_bytes() != self.data:
            raise ValueError(f"input changed during validation: {self.path}")
        dest = self.snapshot
        if dest == self.path:
            return
        if dest.resolve() != dest:
            raise ValueError(f"refusing redirected posterior snapshot: {dest}")
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.exists():
            # The hard link publishes a fully written, private staging file.
            # A link to the working file would mutate historical bytes.
            with tempfile.NamedTemporaryFile(dir=dest.parent) as staged:
                staged.write(self.data)
                staged.flush()
                try:
                    os.link(staged.name, dest)
                except FileExistsError:
                    pass
        if dest.is_symlink() or not dest.is_file() or dest.read_bytes() != self.data:
            raise ValueError(f"conflicting posterior snapshot: {dest}")


def coverage_materials(
    project_root: Path, survey: Path, matrix: Path, report: Path
) -> dict[str, Material]:
    return {
        "survey_ref": Material(survey, project_root, "survey.json"),
        "close_prior_matrix_ref": Material(matrix, project_root, "matrix.json"),
        "report_ref": Material(report, project_root, "report.md"),
    }
