from __future__ import annotations

import argparse
import pathlib
import sys
import tempfile

from market_install_policy import check_audit_target, evaluate_auto_safe_closure, format_auto_safe_rejection, write_auto_safe_audit
from .install_flow import check_destination, copy_payload, install_payload
from .market_index import default_market_root, load_packages, pick_packages, report_optional_runners, resolve_dependency_order
from .package_contracts import ensure_install_policy, ensure_python_runtime, ensure_skill_source, platform_root
from .replacement import protect_sources, recover
from .source_payload import check_files, clone_source_repo, collect_payload_files, git_head, reviewed_files


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    script_path = pathlib.Path(__file__)
    parser = argparse.ArgumentParser(description="Install selected skills from skills-market metadata.")
    parser.add_argument("--platform", required=True, choices=["codex", "claude_code", "kimi_code", "opencode"])
    parser.add_argument("--package", action="append", default=[], help="Package id to install. Repeatable.")
    parser.add_argument("--all", action="store_true", help="Install all skill-pack packages from the market index.")
    parser.add_argument("--market-root", default=str(default_market_root(script_path)))
    parser.add_argument("--source-root", default=None, help="Use local source repo root instead of cloning from GitHub.")
    parser.add_argument("--target-root", default=None, help="Override target install root for the selected platform.")
    parser.add_argument("--no-deps", action="store_true", help="Do not auto-install skill-pack dependencies.")
    parser.add_argument(
        "--strict-deps",
        action="store_true",
        help="Fail if non-skill dependencies are detected (tool/workflow/engine/contract packs).",
    )
    parser.add_argument("--force", action="store_true", help="Replace existing installed skill directories.")
    parser.add_argument("--dry-run", action="store_true", help="Resolve and print installation plan without writing files.")
    parser.add_argument(
        "--auto-safe",
        action="store_true",
        help="Install only when the full requested skill closure satisfies the bounded auto-safe policy.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    installed: list[str] = []
    try:
        if args.auto_safe:
            if args.all:
                raise RuntimeError("--auto-safe requires explicit --package and does not allow --all")
            if not args.package:
                raise RuntimeError("--auto-safe requires at least one --package")
            if args.no_deps:
                raise RuntimeError("--auto-safe requires dependency closure and rejects --no-deps")

        market_root = pathlib.Path(args.market_root).expanduser().resolve()
        target_root = platform_root(
            args.platform,
            pathlib.Path(args.target_root).expanduser() if args.target_root else None,
        )
        packages = load_packages(market_root)
        selected = pick_packages(all_skills=args.all, package_ids=args.package, packages=packages)
        order, non_skill_deps = resolve_dependency_order(selected, packages=packages, install_deps=not args.no_deps)
        auto_safe_evaluation = None
        package_auto_safe_records: dict[str, dict[str, object]] = {}
        if args.auto_safe:
            auto_safe_evaluation = evaluate_auto_safe_closure(
                requested_packages=selected,
                ordered_packages=order,
                packages=packages,
                non_skill_deps=non_skill_deps,
            )
            if not auto_safe_evaluation["eligible"]:
                raise RuntimeError(format_auto_safe_rejection(auto_safe_evaluation))
            package_auto_safe_records = {
                str(entry["package_id"]): {
                    **entry,
                    "closure_package_ids": list(auto_safe_evaluation["resolved_packages"]),
                }
                for entry in auto_safe_evaluation["evaluated_packages"]
            }

        if non_skill_deps and not args.auto_safe:
            lines = [f"  - {package_id}: {', '.join(sorted(set(deps)))}" for package_id, deps in sorted(non_skill_deps.items())]
            message = "non-skill dependencies detected (must be installed/configured separately):\n" + "\n".join(lines)
            if args.strict_deps:
                raise RuntimeError(message)
            print(f"[warn] {message}", file=sys.stderr)

        local_source_root = pathlib.Path(args.source_root).expanduser().resolve() if args.source_root else None
        if any(package_id in {".", ".."} for package_id in order):
            raise RuntimeError("invalid installation target")
        sources = {
            package_id: ensure_skill_source(package_id, packages[package_id])
            for package_id in order if packages[package_id].get("package_type") == "skill-pack"
        }
        targets = [target_root / package_id for package_id in sources]
        if local_source_root is not None:
            protect_sources(
                [local_source_root / source["subpath"] for source in sources.values()],
                targets,
            )
        # Recover every manual target before reading the first dependency's
        # source. A checkout or remote can be unavailable after interruption.
        if not args.auto_safe and not args.dry_run:
            recover(*targets)
        clone_cache: dict[tuple[str, str], pathlib.Path] = {}
        with tempfile.TemporaryDirectory(prefix="skills-market-install-") as tmp:
            temp_dir = pathlib.Path(tmp).resolve()
            pending = []
            for package_id in order:
                package = packages[package_id]
                ensure_install_policy(package_id, package)
                if package.get("package_type") != "skill-pack":
                    print(f"[skip] {package_id}: package_type={package.get('package_type')} (not a skill-pack)")
                    continue

                source = sources[package_id]
                runtime = ensure_python_runtime(package_id, package)
                repo = str(source["repo"])
                ref = str(source["ref"])
                cache_key = (repo, ref)
                if local_source_root is not None:
                    repo_root_path = local_source_root
                else:
                    if cache_key not in clone_cache:
                        clone_cache[cache_key] = clone_source_repo(repo, ref, temp_dir)
                    repo_root_path = clone_cache[cache_key]

                source_dir = (repo_root_path / str(source["subpath"])).resolve()
                try:
                    source_dir.relative_to(repo_root_path.resolve())
                except Exception as exc:
                    raise RuntimeError(f"{package_id}: source.subpath escapes repository root: {source['subpath']}") from exc

                files = collect_payload_files(
                    source_dir,
                    [str(item) for item in source.get("include", [])],
                    [str(item) for item in source.get("exclude", [])],
                )
                metadata = {
                    "source_repo": repo,
                    "source_ref": ref,
                    "source_subpath": str(pathlib.Path(str(source["subpath"])).as_posix()),
                    "source_commit": ref if args.auto_safe else git_head(repo_root_path),
                }
                if args.auto_safe:
                    if source_dir != repo_root_path / source["subpath"]:
                        raise RuntimeError("auto-safe source must not use a symlinked subpath")
                    approved = reviewed_files(repo_root_path, source_dir, files, ref)
                    package_auto_safe_records[package_id]["source_files_sha256"] = approved
                    if not args.dry_run:
                        # Snapshot the entire closure outside the destination.
                        # No dependency may be installed before all sources pass.
                        snapshot = temp_dir / "reviewed" / package_id
                        copy_payload(snapshot, source_dir, files)
                        check_files(snapshot, approved)
                        if reviewed_files(repo_root_path, source_dir, files, ref) != approved:
                            raise RuntimeError(f"auto-safe source changed during copy: {package_id}")
                        source_dir = snapshot
                        files = [snapshot / name for name in approved]
                if args.dry_run:
                    report_optional_runners(package_id, source_dir, files, target_root, order)
                pending.append(dict(
                    package_id=package_id,
                    target_root=target_root,
                    source_dir=source_dir,
                    files=files,
                    metadata=metadata,
                    python_runtime=runtime,
                    install_mode="auto_safe" if args.auto_safe else "default",
                    auto_safe_evaluation=package_auto_safe_records.get(package_id),
                    force=args.force,
                    dry_run=args.dry_run,
                ))
            if args.auto_safe:
                audit_path = check_audit_target(target_root)
                if audit_path in targets:
                    raise RuntimeError("auto-safe audit path conflicts with a package target")
                if not args.dry_run:
                    recover(*targets)
                for destination in targets:
                    check_destination(destination, args.force)
            for payload in pending:
                install_payload(**payload)
                if args.auto_safe and not args.dry_run:
                    installed.append(payload["package_id"])
        if auto_safe_evaluation is not None and not args.dry_run:
            auto_safe_evaluation["evaluated_packages"] = list(package_auto_safe_records.values())
            write_auto_safe_audit(target_root, auto_safe_evaluation)
        return 0
    except (RuntimeError, OSError, ValueError) as exc:
        if installed:
            print(f"[warn] installed before failure: {', '.join(installed)}. "
                  "Check individual receipts. No new closure audit was confirmed.", file=sys.stderr)
        print(f"[error] {exc}", file=sys.stderr)
        return 1
