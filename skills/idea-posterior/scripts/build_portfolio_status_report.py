#!/usr/bin/env python3
"""Build a portfolio status report across a campaign's idea nodes.

One table row per node — lifecycle state, literature coverage, store
posterior — plus, for every node with a compiled argument-graph package, the
largest local changes in conditional probability along individual edges
(strategy conditional probabilities + the author's recorded reasoning). This
is the report layer a reader uses to decide where to invest next; per-idea
graph views stay what they are: topology and audit surfaces.

Inputs are engine-shaped only:

- ``--nodes``: the campaign's ``nodes_latest.json`` — either the engine's
  native top-level ``{node_id: node}`` map or an explicit
  ``{"campaign_id": ..., "nodes": [...]}`` wrapper (list or map), the same
  two shapes the allocation reader accepts.
- ``--project-root``: absolute project root used to resolve
  ``project://<relative>#sha256:<hex>`` package refs.

Report conventions:

- Human-facing posterior values are rounded to three decimals; exact machine
  values go to the JSON artifact only.
- Human-readable files (the graph page) are rendered as relative links;
  machine refs (``project://...#sha256``) stay in code spans, never links.
- For extracted scores, verify the target, extraction, graph and pinned
  posterior report before displaying current guidance. Keep the original
  score and status in the JSON row even when the verification fails.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from idea_package_contract import (
    audit_evidence_families, load_compiled_ir, reader_rationale_text, unassessed_criteria,
)
from run_infer_and_extract import (
    ASSESSMENT_SCOPE, count_observations, extract_posterior, extraction_digest,
)

# External scores may have been rounded. Script extractions compare exactly.
MISMATCH_TOLERANCE = 1e-9

# Truncation for one driver's reasoning text in the report body.
REASON_MAX_CHARS = 240

PROJECT_REF_PREFIX = "project://"
PACKAGE_PIN_RE = re.compile(r"^sha256:[0-9a-f]{64}$")


def load_nodes(path: Path) -> list[dict[str, Any]]:
    """Read nodes from the engine's native map or the explicit wrapper shape."""
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"nodes file must hold a JSON object, got {type(raw).__name__}")
    container: Any = raw.get("nodes") if "nodes" in raw else raw
    campaign = raw.get("campaign_id") if "nodes" in raw else None
    nodes: list[dict[str, Any]] = []
    if isinstance(container, list):
        entries = list(enumerate(container))
    elif isinstance(container, dict):
        entries = sorted(container.items())  # type: ignore[assignment]
    else:
        raise ValueError("nodes container must be a list or an object")
    for key, entry in entries:
        if not isinstance(entry, dict):
            raise ValueError(f"nodes[{key!r}] must be an object, got {type(entry).__name__}")
        node = dict(entry)
        if isinstance(key, str):
            node.setdefault("node_id", key)
        if campaign is not None:
            node.setdefault("campaign_id", campaign)
        node["_target_conflict"] = (
            (isinstance(key, str) and node.get("node_id") != key)
            or (campaign is not None and node["campaign_id"] != campaign)
        )
        nodes.append(node)
    return nodes


def project_path_from_ref(ref: Any, project_root: Path) -> Path | None:
    """Resolve a ``project://<relative>#sha256:<hex>`` package or report ref.

    Mirrors the writeback validator's ref grammar (``split_package_ref`` in
    ``posterior_writeback.py``): the path part is percent-decoded — the
    extractor deliberately percent-encodes, so an encoded ref is the canonical
    form — and empty / ``.`` / ``..`` segments are refused so the reference
    can never name a location outside the project root it is resolved
    against.
    """
    if not isinstance(ref, str) or not ref.startswith(PROJECT_REF_PREFIX):
        return None
    parts = ref[len(PROJECT_REF_PREFIX):].split("#", 1)
    if len(parts) != 2 or PACKAGE_PIN_RE.fullmatch(parts[1]) is None:
        return None
    encoded = parts[0]
    if not encoded:
        return None
    relative = unquote(encoded)
    if any(segment in ("", ".", "..") for segment in relative.split("/")):
        return None
    root = project_root.resolve()
    try:
        candidate = (root / relative).resolve()
        candidate.relative_to(root)
    except (OSError, RuntimeError, ValueError):
        return None
    return candidate


def strategy_effect(strategy: dict[str, Any]) -> float | None:
    """Local probability difference for a single premise, true minus false."""
    premises = strategy.get("premises")
    cp = strategy.get("conditional_probabilities")
    if (not isinstance(premises, list) or len(premises) != 1
            or not isinstance(premises[0], str) or not premises[0].strip()):
        return None
    if (not isinstance(cp, list) or len(cp) != 2
            or any(type(p) not in (int, float) or not 0 <= p <= 1 for p in cp)):
        return None
    return float(cp[1]) - float(cp[0])


def strategy_reason(strategy: dict[str, Any]) -> str:
    """The author's recorded reasoning: steps[].reasoning, else metadata.reason."""
    parts: list[str] = []
    for step in strategy.get("steps") or []:
        if isinstance(step, dict):
            reasoning = step.get("reasoning")
            if isinstance(reasoning, str) and reasoning.strip():
                parts.append(reasoning.strip())
    if parts:
        return reader_rationale_text(" ".join(parts))
    metadata = strategy.get("metadata") or {}
    reason = metadata.get("reason") if isinstance(metadata, dict) else None
    return reason.strip() if isinstance(reason, str) else ""


def _knowledge_titles(ir: dict[str, Any]) -> dict[str, str]:
    titles: dict[str, str] = {}
    for k in ir.get("knowledges", []):
        kid = k.get("id")
        if isinstance(kid, str):
            title = k.get("title") or k.get("label") or kid
            titles[kid] = str(title)
    return titles


def graph_drivers(ir: dict[str, Any], *, top: int) -> dict[str, list[dict[str, Any]]]:
    """Rank each edge by the change at its own conclusion, regardless of root connectivity."""
    titles = _knowledge_titles(ir)
    scored: list[dict[str, Any]] = []
    for strategy in ir.get("strategies", []):
        if not isinstance(strategy, dict):
            continue
        effect = strategy_effect(strategy)
        conclusion = strategy.get("conclusion")
        if effect is None or not isinstance(conclusion, str) or not conclusion.strip():
            continue
        premise = strategy["premises"][0]
        scored.append(
            {
                "metric": "local_probability_given_true_minus_false",
                "effect": effect,
                "premise_id": premise,
                "premise": titles.get(premise, premise),
                "conclusion_id": conclusion,
                "conclusion": titles.get(conclusion, conclusion),
                "reason": strategy_reason(strategy),
            }
        )
    support = sorted((s for s in scored if s["effect"] > 0), key=lambda s: -s["effect"])
    lowering = sorted((s for s in scored if s["effect"] < 0), key=lambda s: s["effect"])
    return {"support": support[:top], "lowering": lowering[:top]}


def _thesis(node: dict[str, Any]) -> str:
    card = node.get("idea_card")
    if isinstance(card, dict):
        thesis = card.get("thesis_statement")
        if isinstance(thesis, str) and thesis.strip():
            return thesis.strip()
    return ""


def _posterior_fields(node: dict[str, Any]) -> tuple[float | None, str, int | None]:
    posterior = node.get("posterior")
    if not isinstance(posterior, dict):
        return None, "", None
    value = posterior.get("value")
    status = posterior.get("status")
    count = posterior.get("evidence_count")
    return (
        float(value) if type(value) in (int, float) and 0 <= value <= 1 else None,
        str(status) if isinstance(status, str) else "",
        count if type(count) is int else None,
    )


def _coverage_status(node: dict[str, Any]) -> str:
    coverage = node.get("literature_coverage")
    if isinstance(coverage, dict) and isinstance(coverage.get("status"), str):
        return str(coverage["status"])
    return ""


def collect_row(
    node: dict[str, Any],
    *,
    project_root: Path,
    top: int,
    worth_label: str,
    warnings: list[str],
) -> dict[str, Any]:
    """Assemble one report row: store fields + graph drivers when a package resolves."""
    node_id = str(node.get("node_id", ""))
    posterior_value, posterior_status, evidence_count = _posterior_fields(node)
    posterior = node.get("posterior") if isinstance(node.get("posterior"), dict) else {}
    ref = posterior.get("gaia_package_ref")
    extraction = posterior.get("extraction")

    row: dict[str, Any] = {
        "node_id": node_id,
        "thesis": _thesis(node),
        "lifecycle_state": str(node.get("lifecycle_state", "")),
        "literature_coverage_status": _coverage_status(node),
        "posterior_value": posterior_value,
        "stored_posterior_status": posterior_status,
        "posterior_status": posterior_status,
        "assessment_scope": posterior.get("assessment_scope"),
        "evidence_count": evidence_count,
        "raw_observation_count": None,
        "graph_evidence_count": None,
        "ir_ref": extraction.get("ir_ref") if isinstance(extraction, dict) else None,
        "beliefs_ref": extraction.get("beliefs_ref") if isinstance(extraction, dict) else None,
        "package_ref": ref if isinstance(ref, str) else None,
        "package_dir": None,
        "graph_root_belief": None,
        "store_graph_mismatch": False,
        "support_drivers": [],
        "lowering_drivers": [],
    }

    audit = node.get("grounding_audit")
    if isinstance(audit, dict) and (audit.get("status") == "fail" or audit.get("failures")):
        reason = "Grounding audit failed" if audit.get("status") == "fail" else "Unresolved grounding objections"
        row["grounding_warning"] = f"{reason}. Formal ranking and deep investment are blocked."
        warnings.append(f"{node_id}: {row['grounding_warning']}")

    def warn_unverified(reason: str) -> dict[str, Any]:
        warnings.append(f"{node_id}: {reason}")
        row["store_graph_mismatch"] = True
        row["graph_warning"] = reason
        if posterior_status == "current":
            row["posterior_status"] = "stale"
        return row

    if "assessment_scope" in posterior and posterior["assessment_scope"] != ASSESSMENT_SCOPE:
        return warn_unverified("unknown assessment_scope")
    package_dir = project_path_from_ref(ref, project_root)
    if package_dir is None or not package_dir.is_dir():
        if ref is not None or "extraction" in posterior:
            return warn_unverified(f"package ref does not resolve under the project root: {ref}")
        return row  # A manual score need not declare a graph.
    row["package_dir"] = str(package_dir)
    target = {}
    if "extraction" in posterior:
        campaign = node.get("campaign_id")
        reviewed = extraction.get("revision") if isinstance(extraction, dict) else None
        if (node.get("_target_conflict") or not isinstance(campaign, str) or not campaign
                or not isinstance(node.get("node_id"), str) or not node_id
                or type(reviewed) is not int or type(node.get("revision")) is not int
                or not 1 <= reviewed < node["revision"]):
            return warn_unverified("unverified extraction target or revision")
        target = {"campaign_id": campaign, "node_id": node_id, "revision": reviewed}
    try:
        # Reuse the writer's exact graph and belief checks. Render the same
        # bytes that produced the extraction, without publishing snapshots.
        materials = {}
        actual = extract_posterior(package_dir, worth_label, project_root, materials=materials, **target)
        package_ref = actual["gaia_package_ref"]
        if (package_ref.rsplit("#", 1)[1] != ref.rsplit("#", 1)[1]
                or (target and package_ref != ref)):
            return warn_unverified(
                f"package ref {ref} differs from the exact compiled ir.json "
                f"reference {actual['gaia_package_ref']}. Review the original graph before re-extracting."
            )
        ir = load_compiled_ir(materials["ir_ref"].data)
        row["raw_observation_count"] = count_observations(ir)
        row["graph_evidence_count"] = actual["evidence_count"]
        if target:
            if "assessment_scope" not in posterior:
                # Read existing receipts against their original digest only.
                del actual["assessment_scope"]
                actual["extraction"]["digest"] = extraction_digest(actual)
            if json.dumps(extraction, sort_keys=True) != json.dumps(actual["extraction"], sort_keys=True):
                return warn_unverified("extraction target, version, file references or digest differ from the current graph")
            if evidence_count != actual["evidence_count"]:
                return warn_unverified("stored evidence count differs from the graph's unique connected families")
            coverage = node.get("literature_coverage")
            report_ref = coverage.get("report_ref") if isinstance(coverage, dict) else None
            report = project_path_from_ref(report_ref, project_root)
            if (report is None or not report.is_file() or re.search(r"\s", report_ref)
                    or not report_ref.endswith("#sha256:" + hashlib.sha256(report.read_bytes()).hexdigest())):
                return warn_unverified("posterior report_ref is missing, outside the project or does not match its file")
    except (OSError, ValueError, TypeError, OverflowError) as exc:
        return warn_unverified(f"cannot read graph or posterior report: {exc}")
    root_belief = actual["value"]
    tolerance = 0 if target else MISMATCH_TOLERANCE
    if ((target and posterior_value is None)
            or (posterior_value is not None and abs(root_belief - posterior_value) > tolerance)):
        return warn_unverified(
            f"store posterior {posterior_value!r} differs from the graph's current "
            f"root belief {root_belief!r}. The stored value is historical evidence."
        )
    row["graph_root_belief"] = root_belief
    row["unknown_from_observations"] = unassessed_criteria(audit_evidence_families(ir))
    drivers = graph_drivers(ir, top=top)
    row["support_drivers"] = drivers["support"]
    row["lowering_drivers"] = drivers["lowering"]
    return row


def _fmt_posterior(value: float | None) -> str:
    return f"{value:.3f}" if value is not None else "—"


def _truncate(text: str, limit: int = REASON_MAX_CHARS) -> str:
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _graph_link(row: dict[str, Any], out_md: Path) -> str:
    package_dir = row.get("package_dir")
    if not package_dir or row["store_graph_mismatch"]:
        return "—"
    page = Path(package_dir) / "argument-graph.html"
    if not page.exists():
        return "—"
    rel = os.path.relpath(page, out_md.parent)
    return f"[graph]({rel})"


def _driver_lines(row: dict[str, Any]) -> list[str]:
    lines: list[str] = []
    for kind, label in (("support_drivers", "Largest local increases"), ("lowering_drivers", "Largest local decreases")):
        drivers = row[kind]
        if not drivers:
            continue
        lines.append(f"- {label}:")
        for d in drivers:
            reason = _truncate(d["reason"]) if d["reason"] else "(no recorded reasoning)"
            premise = " ".join(str(d["premise"]).split())
            conclusion = " ".join(str(d["conclusion"]).split())
            lines.append(f"  - {premise} {d['effect']:+.2f} → {conclusion}: {reason}")
    return lines


def render_markdown(rows: list[dict[str, Any]], *, nodes_path: Path, out_md: Path) -> str:
    lines: list[str] = []
    lines.append("# Portfolio Status Report")
    lines.append("")
    lines.append(f"Nodes source: `{nodes_path}` ({len(rows)} nodes)")
    lines.append("")
    lines.append("Posteriors are rounded to three decimals. Exact stored values are in the JSON report.")
    lines.append("Stored status alone does not qualify a score for ranking. "
                 "Scores without a declared scientific assessment scope are historical.")
    lines.append("A stale warning flags a changed or unverifiable graph or report. Withhold allocation until reassessment.")
    if any(row["support_drivers"] or row["lowering_drivers"] for row in rows):
        lines.append("")
        lines.append("Each arrow gives the change in the target node’s conditional probability "
                     "when the premise changes from false to true. These local differences "
                     "do not measure the change in the root posterior. An edge may be disconnected from the root.")
    lines.append("")
    lines.append("| node | state | coverage | posterior | graph |")
    lines.append("| --- | --- | --- | --- | --- |")
    for row in rows:
        posterior = _fmt_posterior(row["posterior_value"])
        if row["store_graph_mismatch"]:
            posterior += " ⚠ stale?"
        if row.get("grounding_warning"):
            posterior += " ⚠ grounding unresolved"
        lines.append(
            f"| `{row['node_id']}` | {row['lifecycle_state'] or '—'} "
            f"| {row['literature_coverage_status'] or '—'} "
            f"| {posterior} | {_graph_link(row, out_md)} |"
        )
    for row in rows:
        detail = _driver_lines(row)
        historical = row["posterior_value"] is not None and row.get("assessment_scope") != ASSESSMENT_SCOPE
        if (not historical and not detail and not row["thesis"] and not row["store_graph_mismatch"]
                and not row.get("grounding_warning") and not row.get("unknown_from_observations")):
            continue
        lines.append("")
        lines.append(f"## `{row['node_id']}`")
        lines.append("")
        if row["thesis"]:
            lines.append(_truncate(row["thesis"]))
            lines.append("")
        status_bits = [f"posterior {_fmt_posterior(row['posterior_value'])}"]
        if row["posterior_status"]:
            status_bits.append(f"status {row['posterior_status']}")
        if historical:
            status_bits.append("historical only, no scientific scope declared")
        if row["graph_root_belief"] is not None:
            status_bits.append(f"graph root belief {row['graph_root_belief']:.3f}")
        if row["store_graph_mismatch"]:
            status_bits.append("store/graph mismatch — re-extract before allocation")
        lines.append("- " + " · ".join(status_bits))
        if missing := row.get("unknown_from_observations"):
            criteria = ", ".join(label.replace("_", " ") for label in missing)
            lines.append(f"- Unknown from the recorded observations — {criteria}.")
        if row.get("grounding_warning"):
            lines.append(f"- ⚠ {row['grounding_warning']}")
        if row["store_graph_mismatch"]:
            lines.append(f"- ⚠ {row['graph_warning']}")
            if row["ir_ref"] and row["beliefs_ref"]:
                lines.append(f"- Original graph snapshot `{row['ir_ref']}`")
                lines.append(f"- Original belief snapshot `{row['beliefs_ref']}`")
            else:
                lines.append("- No original extraction snapshots were recorded.")
        lines.extend(detail)
        if row["package_ref"]:
            lines.append(f"- Machine ref: `{row['package_ref']}`")
    lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--nodes", required=True, type=Path, help="campaign nodes_latest.json")
    parser.add_argument(
        "--project-root", required=True, type=Path,
        help="absolute project root used to resolve project:// package refs",
    )
    parser.add_argument("--out-md", required=True, type=Path, help="markdown report path")
    parser.add_argument("--out-json", type=Path, default=None, help="machine-value JSON path")
    parser.add_argument("--top", type=int, default=2, help="local edges per direction (default 2)")
    parser.add_argument(
        "--worth-label", default="worth",
        help="root-claim label whose belief is the graph posterior (default: worth)",
    )
    args = parser.parse_args(argv)

    project_root = args.project_root.expanduser().resolve()
    if not project_root.is_dir():
        print(f"error: --project-root is not a directory: {project_root}", file=sys.stderr)
        return 2
    try:
        nodes = load_nodes(args.nodes)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"error: cannot load nodes: {exc}", file=sys.stderr)
        return 2

    warnings: list[str] = []
    rows = [
        collect_row(
            node,
            project_root=project_root,
            top=max(1, args.top),
            worth_label=args.worth_label,
            warnings=warnings,
        )
        for node in nodes
    ]

    out_md = args.out_md.expanduser().resolve()
    out_md.parent.mkdir(parents=True, exist_ok=True)
    out_md.write_text(render_markdown(rows, nodes_path=args.nodes, out_md=out_md), encoding="utf-8")
    if args.out_json is not None:
        out_json = args.out_json.expanduser().resolve()
        out_json.parent.mkdir(parents=True, exist_ok=True)
        out_json.write_text(
            json.dumps(
                {"nodes_source": str(args.nodes), "rows": rows, "warnings": warnings},
                indent=2,
                sort_keys=True,
            )
            + "\n",
            encoding="utf-8",
        )
    for warning in warnings:
        print(f"warning: {warning}", file=sys.stderr)
    print(f"wrote {out_md} ({len(rows)} nodes)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
