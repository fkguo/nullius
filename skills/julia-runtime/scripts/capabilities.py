"""Discover Julia sources without importing them. Provision only a pinned tool tree."""
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import tomllib
import urllib.request

RELEASE = "2026-12-12"
URL = f"https://codeload.github.com/aviatesk/JETLS.jl/tar.gz/refs/tags/{RELEASE}"
ARCHIVE_SHA256 = "ba7c8a0788fad133f20ed15051190e9c254b380c124a0183f3b6c345eca05e50"
VENDOR_SHA256 = "95c1537a7b690fe3cb96030706282b142494d7f20bd1ad7b21164ab656262e6f"


def verified(vendor):
    """Only regular file content belongs to the pinned package directory."""
    if vendor.is_symlink() or not vendor.is_dir():
        return False
    digest = hashlib.sha256()
    for path in sorted(vendor.rglob("*"), key=lambda p: p.relative_to(vendor).as_posix()):
        if path.is_dir():
            # Previously unpacked releases can have internal directory aliases.
            if path.is_symlink() and not path.resolve().is_relative_to(vendor.resolve()):
                return False
            continue
        if path.is_symlink() or not path.is_file():
            return False
        digest.update(path.relative_to(vendor).as_posix().encode() + b"\0")
        with path.open("rb") as stream:
            digest.update(hashlib.file_digest(stream, "sha256").digest())
    return digest.hexdigest() == VENDOR_SHA256


def unpack(source, stage):
    if hashlib.file_digest(source, "sha256").hexdigest() != ARCHIVE_SHA256:
        raise ValueError("JETLS archive SHA-256 mismatch")
    source.seek(0)
    prefix = f"JETLS.jl-{RELEASE}/"
    with tarfile.open(fileobj=source, mode="r:gz") as archive:
        for entry in archive:
            if not entry.isfile() or not entry.name.startswith(prefix):
                continue
            relative = Path(entry.name.removeprefix(prefix))
            if relative.parts[0] != "vendor" and str(relative) not in ("LICENSE.md", "JETLS_VERSION"):
                continue
            if ".." in relative.parts or relative.is_absolute():
                raise ValueError("invalid archive path")
            dest = stage / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(entry) as src, dest.open("xb") as target:
                shutil.copyfileobj(src, target)
    if not verified(stage / "vendor"):
        raise ValueError("JETLS tool tree mismatch")
    (stage / "source.txt").write_text(f"{URL}\nSHA256 {ARCHIVE_SHA256}\n")


def provision(root, args):
    root.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (root.parent / f".{root.name}.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError("tool installation in progress, rerun doctor after it finishes") from exc
        if root.exists() or root.is_symlink():
            if root.is_symlink() or not verified(root / "vendor"):
                raise ValueError("existing tool directory differs from the pinned release, refusing replacement")
            return "reused"
        with tempfile.TemporaryDirectory(dir=root.parent) as tmp:
            stage = Path(tmp) / "release"
            if args.archive:
                with args.archive.open("rb") as src:
                    unpack(src, stage)
            else:
                with tempfile.TemporaryFile(dir=tmp) as src:
                    with urllib.request.urlopen(URL, timeout=60) as response:
                        shutil.copyfileobj(response, src)
                    src.seek(0)
                    unpack(src, stage)
            stage.rename(root)
    return "installed"


def inspect(args, data, julia, depot, binary, result):
    project = args.project.resolve(strict=True)
    if not any((project / name).is_file() for name in ("Project.toml", "JuliaProject.toml")):
        raise ValueError("expected a Julia project directory")
    root = data.parent / "julia-debug" / f"jetls-{RELEASE}"
    managed = root / "vendor"
    if os.pathsep in str(managed) or not root.is_absolute():
        raise ValueError("use an absolute XDG_DATA_HOME without path separators")
    explicit = getattr(args, "tools", None)
    if explicit and explicit.resolve() == managed.resolve():
        if root.is_symlink() or not verified(managed):
            raise ValueError("pinned tool directory is unavailable or has changed")
        tools, origin = managed, "pinned"
    elif explicit:
        tools = explicit.resolve()
        if os.pathsep in str(tools) or not tools.is_dir():
            raise ValueError("expected an existing --tools directory without path separators")
        origin = "explicit"
    elif not root.is_symlink() and verified(managed):
        tools, origin = managed, "pinned"
    else:
        tools, origin = None, "ambient"
    result.update(project=str(project), julia=julia, host_checks=["Kaimon", "JuliaMCP"],
                  fallback="native Julia command or julia-debug call probe",
                  bundle={"release": RELEASE, "path": str(managed),
                          "status": "verified" if origin == "pinned" else
                          "not_checked" if explicit else "invalid" if root.exists() else "missing"})
    cmd = [julia, "--startup-file=no", "--history-file=no", "--compiled-modules=no", "--compile=min", "-O0",
           f"--project={project}", str(Path(__file__).with_name("doctor.jl")), str(tools or ""), str(depot), origin]
    proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True,
                          env=dict(os.environ, JULIA_PKG_OFFLINE="true"),
                          text=True, timeout=30)
    if proc.returncode:
        raise ValueError(proc.stderr.strip()[:450] or "Julia discovery failed")
    info = tomllib.loads(proc.stdout)
    if Path(info["project_file"]).parent != project:
        raise ValueError("Julia selected a different project")
    if args.action == "prepare":
        if not info["bundle_supported"]:
            raise ValueError("pinned tools require Julia 1.12.2 through 1.13, use native Julia or compatible --tools")
        if root.resolve().is_relative_to(project) or root.parent.resolve().is_relative_to(project):
            raise ValueError("tool storage must be outside the target project")
        result.update(status=provision(root, args), tools=str(managed), version=info["version"])
        result["bundle"]["status"] = "verified"
        return
    daemon = info["daemon"]
    daemon["jld"] = shutil.which(binary)
    daemon["status"] = ("located" if daemon["jld"] and daemon["prepared"] and
                        daemon["version_supported"] and daemon["Revise"]["status"] == "located"
                        else "use_fresh")
    if origin == "pinned" and not info["bundle_supported"]:
        tools, origin = None, "ambient"
        result["bundle"]["status"] = "incompatible"
    result.update(info, status="inspected", tools=str(tools) if tools else None, origin=origin)
