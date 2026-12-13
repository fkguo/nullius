"""Recoverable directory replacement shared by copied skills and personal plugins."""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import sys
import tempfile
from typing import Callable, Iterator


def identity(path: Path) -> list[int] | None:
    try:
        stat = path.lstat()
    except FileNotFoundError:
        return None
    return [stat.st_dev, stat.st_ino]


@contextmanager
def _exclusive(parent: Path) -> Iterator[None]:
    # Keep other installers from treating an active verification as a crash.
    if os.name == "nt":
        import msvcrt

        with (parent / ".market-install.lock").open("a+b") as lock:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            yield
    else:
        import fcntl

        fd = os.open(parent, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(fd)


def _journal(target: Path) -> Path:
    return target.parent / f".{target.name}.replacing"


def protect_sources(sources: list[Path], targets: list[Path]) -> None:
    """Check every target and recovery area before touching any member of the plan."""
    def keys(path: Path) -> Iterator[Path | tuple[int, ...]]:
        yield path
        file_id = identity(path)
        if file_id is not None:
            yield tuple(file_id)

    def contains(roots: set[Path], paths: set[Path]) -> bool:
        # Spelling alone can miss case-insensitive aliases or mounted directories.
        protected = {key for root in roots for key in keys(root)}
        ancestors = {p for path in paths for p in (path, *path.parents)}
        return any(key in protected for path in ancestors for key in keys(path))

    reads = {source.resolve() for source in sources}
    writes = {p.resolve() for target in targets for p in (target, _journal(target))}
    if contains(reads, writes) or contains(writes, reads):
        raise ValueError("installation target and recovery area must be outside the source checkout")


def _finish(target: Path) -> None:
    journal = _journal(target)
    backup = journal / "previous"
    pending = journal / "pending.json"
    committed = journal / "verified.json"
    state = pending if pending.exists() else committed
    conflict = RuntimeError(f"installation conflict at {target}; preserve {journal} for manual recovery")
    if (journal.is_symlink() or state.is_symlink() or not state.is_file()
            or (state == pending and committed.exists())):
        raise conflict
    record = json.loads(state.read_text(encoding="utf-8"))
    if not isinstance(record, dict) or record.get("target") != target.name:
        raise conflict
    old = record.get("original")
    candidate = record.get("candidate")
    live = identity(target)
    saved = identity(backup)
    allowed = {state.name, "payload", "previous", "interrupted"}
    if not candidate or "original" not in record or (saved is not None and saved != old):
        raise conflict
    if any(child.name not in allowed or child.is_symlink() for child in journal.iterdir()):
        raise conflict
    for name in ("payload", "interrupted"):
        if identity(journal / name) not in (None, candidate):
            raise conflict
    if candidate not in (live, identity(journal / "payload"), identity(journal / "interrupted")):
        raise conflict
    if state == committed:
        if live != candidate:
            raise conflict
    else:
        if old is not None and saved is None and live != old:
            raise conflict
        if live == candidate:
            if identity(journal / "interrupted") is not None:
                raise conflict
            target.rename(journal / "interrupted")
        elif live is not None and live != old:
            raise conflict
        if saved is not None:
            if identity(target) is not None:
                raise conflict
            backup.rename(target)
        if identity(target) != old:
            raise conflict
    # Once visible, even a briefly active payload may contain user additions.
    # Keep it on rollback and propagate the original verification error.
    if (journal / "interrupted").exists():
        retained = Path(tempfile.mkdtemp(prefix=f".{target.name}-interrupted-", dir=target.parent))
        journal.rename(retained / "snapshot")
        print(f"[warn] restored previous state of {target}; interrupted payload retained at {retained}", file=sys.stderr)
        return
    with tempfile.TemporaryDirectory(prefix=".market-cleanup-", dir=target.parent) as tmp:
        journal.rename(Path(tmp) / "retired")


def recover(*targets: Path) -> None:
    restored = []
    for target in targets:
        if identity(_journal(target)) is None:
            continue
        with _exclusive(target.parent):
            if identity(_journal(target)) is not None:
                _finish(target)
                restored.append(str(target))
    if restored:
        raise RuntimeError(f"recovered interrupted installation at {', '.join(restored)}; inspect before retrying")


def publish(stage: Path, target: Path, original: list[int] | None, verify: Callable[[], None]) -> None:
    """Publish a staged directory, verify in place, then release the previous one."""
    journal = _journal(target)
    candidate = identity(stage)
    if stage.name != "payload" or stage.parent.parent != target.parent or candidate is None:
        raise RuntimeError("expected a staged payload under the installation root")
    with _exclusive(target.parent):
        if identity(journal) is not None or identity(target) != original:
            raise RuntimeError(f"installation target changed while preparing {target}; retry")
        # Publish the intent and candidate together. The caller's temporary
        # directory cleanup must never own the only backup of an old install.
        with (stage.parent / "pending.json").open("x", encoding="utf-8") as handle:
            json.dump({"target": target.name, "original": original, "candidate": candidate}, handle)
            handle.flush()
            os.fsync(handle.fileno())
        stage.parent.rename(journal)
        try:
            if original is not None:
                target.rename(journal / "previous")
            if identity(target) is not None:
                raise RuntimeError(f"installation target occupied: {target}")
            (journal / stage.name).rename(target)
            verify()
            if identity(target) != candidate:
                raise RuntimeError(f"installation target changed during verification: {target}")
            (journal / "pending.json").rename(journal / "verified.json")
        finally:
            _finish(target)
