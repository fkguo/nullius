#!/usr/bin/env python3
# CONTRACT-EXEMPT: CODE-01.1 sunset:2026-10-31 Pre-existing writeback authority; this change only binds the literature runtime gate.
"""Write an extracted posterior back to the idea store via the thin RPC caller.

Contract (idea-engine ``bin/idea-rpc.mjs``): a single JSON object on stdin,

    {"method": "node.set_posterior",
     "params": {"campaign_id": ..., "node_id": ..., "idempotency_key": ...,
                "posterior": {"value": ..., "evidence_count": ...,
                              "assessment_scope": "scientific_merit",
                              "gaia_package_ref": ..., "extraction": ..., "status": ...},
                "literature_coverage": {"status": ..., "survey_ref": ...,
                                        "close_prior_matrix_ref": ..., "report_ref": ...}},
     "store_root": ..., "project_root": ...}

and a single JSON-RPC response on stdout. A matching result confirms the
write or its replay. An engine rejection exits 1. If the result cannot be
verified, check the store or retry with the same materials and key.

Before anything is sent, the close-prior survey, matrix, and report are
validated. ``coverage_incomplete`` can write only provisional posterior
guidance and cannot claim allocation eligibility unless exploratory allocation
is explicit. Then ``gaia_package_ref`` is verified against the project on disk:
the ``project://`` reference must resolve under the project root
(``--project-root``, or the nearest ancestor of the store root containing
``.nullius/``) and its ``#sha256:`` pin must match the exact bytes of the
package's current compiled IR. A reference nobody could follow — or one whose graph changed
after extraction — is refused with the refresh command instead of being
archived into the store.

The script checks the extraction against the live graph and beliefs, then
pins the five input files by content. The default idempotency key covers
the complete extraction, target revision, and coverage record. A retry
replays the earlier response. A new write must target the current revision.

Standard library only; the RPC caller is invoked as a subprocess.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import uuid
from decimal import Decimal
from pathlib import Path
from urllib.parse import unquote

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from validate_close_prior_gate import (  # noqa: E402
    literature_coverage_from_gate,
    validate_gate,
    validate_graph_consistency,
)
from posterior_materials import coverage_materials  # noqa: E402
from run_infer_and_extract import ASSESSMENT_SCOPE, extract_posterior  # noqa: E402
from normalize_report_links import (  # noqa: E402
    normalize_file as report_links_need_normalization,
    report_link_issues,
)
from normalize_report_posteriors import (  # noqa: E402
    POSTERIOR_VALUE_RE,
    normalize_file as report_posteriors_need_normalization,
    rounded_posterior,
)
from idea_package_contract import (  # noqa: E402
    audit_evidence_families,
    compiled_ir_pin,
    load_compiled_ir,
    require_authored_infer_rationales,
    require_idea_specific_reasoning_claims,
    require_unique_exported_root,
    resource_field,
)

REQUIRED_POSTERIOR_FIELDS = ("value", "evidence_count", "gaia_package_ref")
GRAPH_REFERENCE_RE = re.compile(
    r"(?<![a-z0-9])(?:graph|gaia_package_ref)[ \t*_`]*[:：=][ \t*_`]*"
    r"(project://[^\s`*<>]+)", re.IGNORECASE,
)

# The package reference must be machine-portable AND pin the exact compiled IR
# bytes: project://<project-relative path>#sha256:<64 lowercase hex>, resolved against
# the enclosing project root (the nearest ancestor with .nullius/). Research
# projects sync across machines, so machine-absolute forms (file:// URIs,
# bare paths) are refused — they go stale the moment the project lands on
# another machine, while the relative path plus the content pin stay valid.
# The engine itself types gaia_package_ref as format "uri" (node.set_posterior
# / idea_node_v1), which the project:// form satisfies. Full-string match;
# the first path character must not be "/" (no absolute smuggling).
REF_PIN_RE = re.compile(r"project://[^\s#/][^\s#]*#sha256:[0-9a-f]{64}$")


def validate_posterior(posterior: dict) -> dict:
    """Keep exactly the contract fields; reject malformed values."""
    if not isinstance(posterior, dict):
        raise ValueError("posterior JSON must be an object")
    if any(resource_field(key) for key in posterior):
        raise ValueError("keep verification estimates outside the scientific posterior")
    if "assessment_scope" in posterior and (
        posterior["assessment_scope"] != ASSESSMENT_SCOPE
        or not isinstance(posterior.get("extraction"), dict)
    ):
        raise ValueError("assessment_scope requires a scientific extraction")
    misplaced = {
        "allocation_eligible", "exploratory_allocation", "literature_coverage",
        "coverage_status", "posterior_status",
    }.intersection(posterior)
    if misplaced:
        raise ValueError(
            f"unexpected coverage fields {sorted(misplaced)} in posterior JSON. "
            "Supply allocation and readiness decisions in the close-prior matrix"
        )
    missing = [k for k in REQUIRED_POSTERIOR_FIELDS if k not in posterior]
    if missing:
        raise ValueError(f"posterior JSON missing fields: {missing}")
    value = posterior["value"]
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not 0.0 <= float(value) <= 1.0
    ):
        raise ValueError(f"posterior value must be in [0, 1], got {value!r}")
    evidence_count = posterior["evidence_count"]
    if (
        isinstance(evidence_count, bool)
        or not isinstance(evidence_count, int)
        or evidence_count < 0
    ):
        raise ValueError(
            f"evidence_count must be a non-negative integer, got "
            f"{evidence_count!r}"
        )
    ref = posterior["gaia_package_ref"]
    if not isinstance(ref, str) or not ref.strip():
        raise ValueError("gaia_package_ref must be a non-empty string")
    if ref.startswith("exploration-only:"):
        raise ValueError(
            "exploration-only posteriors (extracted over allowed "
            "discipline violations) are not writable to the idea store; "
            "fix the graph and re-extract"
        )
    if not REF_PIN_RE.fullmatch(ref):
        raise ValueError(
            "gaia_package_ref must pin the compiled graph as "
            f"project://<project-relative path>#sha256:<64 lowercase hex>, got {ref!r}. "
            "Machine-absolute forms (file:// URIs, bare paths) are refused: "
            "research projects sync across machines and an absolute path "
            "goes stale there — re-extract with the current "
            "run_infer_and_extract.py, which emits the portable form"
        )
    split_package_ref(ref)  # reject path escapes early, before any I/O
    return {
        "value": float(value),
        "evidence_count": evidence_count,
        "gaia_package_ref": ref,
        **({"assessment_scope": posterior["assessment_scope"]} if "assessment_scope" in posterior else {}),
        **({"extraction": posterior["extraction"]} if "extraction" in posterior else {}),
    }


def split_package_ref(ref: str) -> tuple[str, str]:
    """Split a validated ref into (decoded relative path, pin fragment).

    Rejects empty, ``.``, and ``..`` segments: the reference must stay INSIDE the
    project root it is resolved against.
    """
    body = ref[len("project://"):]
    encoded_path, _, pin = body.partition("#")
    # Mirror the extractor's encoding exactly: quote(safe='/') emits only
    # unreserved characters, '%', and '/'. Hand-written refs with raw URI
    # metacharacters (':', '[', '^', ...) would pass a looser check here
    # but throw inside the engine's URL parsing — refuse them locally with
    # a usable message instead.
    if not re.fullmatch(r"[A-Za-z0-9._~%/-]+", encoded_path):
        raise ValueError(
            f"gaia_package_ref path {encoded_path!r} contains characters "
            "outside the percent-encoded form the extractor emits; "
            "re-extract with run_infer_and_extract.py rather than writing "
            "the reference by hand"
        )
    rel = unquote(encoded_path)
    segments = rel.split("/")
    if any(segment in ("", ".", "..") for segment in segments):
        raise ValueError(
            f"gaia_package_ref path {rel!r} contains empty, '.', or '..' "
            "segments; the reference must name a directory inside the "
            "project root"
        )
    return rel, pin


def find_project_root(start: Path) -> Path | None:
    """Nearest ancestor of ``start`` (inclusive) containing ``.nullius/``.

    Same rule as the extractor: ``.nullius/`` is the project-root marker,
    and it is what makes a ``project://`` reference resolvable on any
    machine the project is synced to.
    """
    for candidate in (start, *start.parents):
        if (candidate / ".nullius").is_dir():
            return candidate
    return None


def verify_package_ref(ref: str, project_root: Path) -> dict:
    """Check the reference resolves under this project and matches its pin.

    A reference that does not resolve, or whose pin disagrees with the
    package's current compiled state, is refused with the refresh command —
    writing it to the store would archive a locator that no reader can
    follow.
    """
    rel, pin = split_package_ref(ref)
    package_dir = project_root / rel
    ir_path = package_dir / ".gaia" / "ir.json"
    try:
        resolved_ir_path = ir_path.resolve(strict=True)
        resolved_ir_path.relative_to(project_root.resolve(strict=True))
        resolved_ir_path.relative_to(package_dir.resolve(strict=True))
    except (OSError, ValueError) as exc:
        raise ValueError(
            f"gaia_package_ref does not resolve inside the project root: "
            f"{ir_path} is missing or escapes "
            f"project root {project_root}. If the package moved or the "
            "reference is stale, re-run run_infer_and_extract.py on the "
            "package to produce a fresh posterior and reference; if the "
            "reference was extracted against a different root (nested "
            "projects), pass that root via --project-root"
        ) from exc
    if not resolved_ir_path.is_file():
        raise ValueError(f"gaia_package_ref target is not a file: {ir_path}")
    try:
        ir_bytes = resolved_ir_path.read_bytes()
        ir_doc = load_compiled_ir(ir_bytes)
    except (OSError, ValueError) as exc:
        raise ValueError(f"could not read {resolved_ir_path}: {exc}") from exc
    current_pin = compiled_ir_pin(ir_bytes)
    if current_pin != pin:
        raise ValueError(
            f"gaia_package_ref pin {pin!r} does not match the package's "
            f"current compiled state (exact IR pin {current_pin!r}) at "
            f"{package_dir}. The "
            "graph changed after extraction — re-run "
            "run_infer_and_extract.py so the posterior and its reference "
            "come from the same compiled graph"
        )
    require_unique_exported_root(ir_doc)
    require_idea_specific_reasoning_claims(ir_doc)
    require_authored_infer_rationales(ir_doc)
    audit_evidence_families(ir_doc)
    return ir_doc


def derive_idempotency_key(
    campaign_id: str, node_id: str, posterior: dict, coverage: dict
) -> str:
    """Every stored input, including evidence versions, defines the intent."""
    basis = json.dumps(
        [campaign_id, node_id, posterior, coverage],
        sort_keys=True, ensure_ascii=True, separators=(",", ":"), allow_nan=False,
    )
    digest = hashlib.sha256(basis.encode("utf-8")).hexdigest()[:32]
    return f"idea-posterior-{digest}"


def _payload_hash(params: dict) -> str:
    """Engine request hash for this method's fixed ASCII keys and one probability."""
    def encode(value):
        if isinstance(value, dict):
            return "{" + ",".join(json.dumps(k) + ":" + encode(value[k]) for k in sorted(value)) + "}"
        if type(value) is float:
            # ECMAScript uses fixed point down to 1e-6 and unpadded exponents below.
            if value == 0:
                return "0"
            if 0 < value < 1e-6:
                return repr(value).replace("e-0", "e-")
            return format(Decimal(repr(value)), "f").removesuffix(".0")
        return json.dumps(value, ensure_ascii=False, allow_nan=False)

    payload = {k: v for k, v in params.items() if k != "idempotency_key"}
    return "sha256:" + hashlib.sha256(encode(payload).encode()).hexdigest()


def _validate_write_receipt(result: dict, params: dict) -> None:
    """Match this extraction and its exact target, including on historical replay."""
    if not isinstance(result, dict) or result.get("campaign_id") != params["campaign_id"]:
        raise ValueError("missing result or wrong campaign")
    if not isinstance(result.get("budget_snapshot"), dict):
        raise ValueError("incomplete write result")
    receipt = result.get("idempotency")
    if (not isinstance(receipt, dict)
            or receipt.get("idempotency_key") != params["idempotency_key"]
            or type(receipt.get("is_replay")) is not bool
            or receipt.get("payload_hash") != _payload_hash(params)):
        raise ValueError("wrong request identity or replay metadata")
    node = result.get("node")
    expected = params["posterior"]
    lifecycle = "admitted" if expected["status"] == "current" else "needs_refresh"
    if (not isinstance(node, dict) or node.get("node_id") != params["node_id"]
            or not isinstance(node.get("idea_id"), str)
            or not re.fullmatch(r"[0123456789abcdefghjkmnpqrstvwxyz]{8}", node["idea_id"])
            or type(node.get("revision")) is not int
            or node["revision"] != expected["extraction"]["revision"] + 1
            or node.get("lifecycle_state") != lifecycle):
        raise ValueError("wrong node, revision or lifecycle")
    stored = node.get("posterior")
    if (not isinstance(stored, dict) or not isinstance(node.get("updated_at"), str) or not node["updated_at"]
            or stored.get("updated_at") != node["updated_at"]
            or type(stored.get("value")) not in (int, float)
            or type(stored.get("evidence_count")) is not int):
        raise ValueError("missing or invalid stored posterior")
    # Node serializes boundary probabilities 0.0 and 1.0 as JSON integers.
    summary = {**stored, "value": float(stored["value"])}
    del summary["updated_at"]
    actual = [summary, node.get("literature_coverage")]
    requested = [expected, params["literature_coverage"]]
    if json.dumps(actual, sort_keys=True) != json.dumps(requested, sort_keys=True):
        raise ValueError("stored posterior or coverage differs from the request")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--posterior-json",
        default="-",
        help="file with the extracted posterior JSON, or - for stdin "
        "(default: -; pipe run_infer_and_extract.py output straight in)",
    )
    parser.add_argument("--campaign-id", required=True)
    parser.add_argument("--node-id", required=True)
    parser.add_argument(
        "--store-root", required=True, help="idea store root directory"
    )
    parser.add_argument(
        "--literature-survey-json",
        required=True,
        help="literature_survey_v1 or equivalent close-prior survey artifact",
    )
    parser.add_argument(
        "--close-prior-matrix-json",
        required=True,
        help="close-prior matrix artifact used by the posterior report",
    )
    parser.add_argument(
        "--posterior-report-md",
        required=True,
        help="posterior_report_v1.md containing the human close-prior matrix",
    )
    parser.add_argument(
        "--allow-exploratory-allocation",
        action="store_true",
        help="allow a coverage_incomplete matrix with exploratory_allocation=true to be allocation eligible",
    )
    parser.add_argument(
        "--project-root",
        default=None,
        help="project root the project:// package reference resolves "
        "against (default: the nearest ancestor of --store-root "
        "containing .nullius/)",
    )
    parser.add_argument(
        "--idea-rpc",
        required=True,
        help="path to the idea-engine RPC caller "
        "(packages/idea-engine/bin/idea-rpc.mjs)",
    )
    parser.add_argument(
        "--runner",
        default="node",
        help="interpreter for the RPC caller (default: node)",
    )
    key_group = parser.add_mutually_exclusive_group()
    key_group.add_argument(
        "--idempotency-key",
        default=None,
        help="override the deterministic idempotency key",
    )
    key_group.add_argument(
        "--new-write",
        action="store_true",
        help="mint a unique idempotency key for this invocation, so the "
        "store can distinguish another attempt at the current node revision. "
        "To retry THIS write after a failure, "
        "reuse the key printed on stderr via --idempotency-key rather "
        "than passing --new-write again",
    )
    args = parser.parse_args(argv)

    if args.posterior_json == "-":
        raw = sys.stdin.read()
        source = "stdin"
    else:
        path = Path(args.posterior_json)
        if not path.is_file():
            sys.stderr.write(f"error: posterior JSON not found: {path}\n")
            return 2
        raw = path.read_text(encoding="utf-8")
        source = str(path)

    try:
        submitted = json.loads(raw)
        posterior = validate_posterior(submitted)
    except (json.JSONDecodeError, ValueError) as exc:
        sys.stderr.write(f"error: invalid posterior JSON from {source}: {exc}\n")
        return 2

    if args.project_root:
        project_root = Path(args.project_root).resolve()
        if not project_root.is_dir():
            sys.stderr.write(f"error: project root not found: {project_root}\n")
            return 2
    else:
        project_root = find_project_root(Path(args.store_root).resolve())
        if project_root is None:
            sys.stderr.write(
                "error: no project root found: no ancestor of "
                f"{Path(args.store_root).resolve()} contains .nullius/. "
                "The package and literature-ledger references resolve against the project root; "
                "pass --project-root explicitly if the store lives outside "
                "a nullius project.\n"
            )
            return 2
    try:
        materials = coverage_materials(
            project_root, Path(args.literature_survey_json),
            Path(args.close_prior_matrix_json), Path(args.posterior_report_md),
        )
        survey = json.loads(materials["survey_ref"].data)
        matrix = json.loads(materials["close_prior_matrix_ref"].data)
        report_text = materials["report_ref"].data.decode("utf-8")
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"error: close-prior gate input could not be read: {exc}\n")
        return 2
    gate_problems = validate_gate(
        survey,
        matrix,
        report_text,
        allow_exploratory=args.allow_exploratory_allocation,
        project_root=project_root,
    )
    if gate_problems:
        sys.stderr.write("error: close-prior gate failed:\n")
        for problem in gate_problems:
            sys.stderr.write(f"  - {problem}\n")
        return 2
    try:
        literature_coverage = literature_coverage_from_gate(matrix, materials, archive=True)
        compiled_ir = verify_package_ref(
            posterior["gaia_package_ref"], project_root
        )
    except ValueError as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 2
    consistency_problems = validate_graph_consistency(
        matrix, compiled_ir
    )
    if consistency_problems:
        sys.stderr.write("error: close-prior/Gaia consistency gate failed:\n")
        for problem in consistency_problems:
            sys.stderr.write(f"  - {problem}\n")
        return 2

    report_path = Path(args.posterior_report_md).resolve()
    try:
        posterior_report_needs_normalization = report_posteriors_need_normalization(report_path, check=True)
    except ValueError as exc:
        sys.stderr.write(f"error: posterior report has invalid human posterior display: {exc}\n")
        return 2
    if posterior_report_needs_normalization:
        sys.stderr.write(
            "error: posterior report display values are not rounded for human readers. Run:\n"
            f"  python3 {SCRIPT_DIR / 'normalize_report_posteriors.py'} {report_path}\n"
        )
        return 2
    if report_links_need_normalization(report_path, project_root, check=True):
        sys.stderr.write(
            "error: posterior report links are not normalized/clickable from the report location. "
            "Run:\n"
            f"  python3 {SCRIPT_DIR / 'normalize_report_links.py'} "
            f"--project-root {project_root} {report_path}\n"
        )
        return 2
    link_issues = report_link_issues(report_path, project_root)
    if link_issues:
        sys.stderr.write("error: posterior report contains broken local links:\n")
        for issue in link_issues:
            sys.stderr.write(f"  - {issue}\n")
        return 2

    rpc_path = Path(args.idea_rpc)
    if not rpc_path.is_file():
        sys.stderr.write(
            f"error: RPC caller not found: {rpc_path}\n"
            "Point --idea-rpc at the idea-engine thin RPC caller "
            "(packages/idea-engine/bin/idea-rpc.mjs).\n"
        )
        return 2

    try:
        extraction = posterior.get("extraction")
        if not isinstance(extraction, dict):
            raise ValueError("missing extraction record. Re-extract with --campaign-id, --node-id and --revision")
        rel, _ = split_package_ref(posterior["gaia_package_ref"])
        actual = extract_posterior(
            project_root / rel, "worth", project_root,
            campaign_id=args.campaign_id, node_id=args.node_id,
            revision=extraction.get("revision"), materials=materials,
        )
        # Compare at machine precision. The root ID, file pins, extractor
        # version and input revision travel with both recomputed quantities.
        if (posterior["value"] != actual["value"]
                or posterior.get("assessment_scope") != actual["assessment_scope"]
                or posterior["evidence_count"] != actual["evidence_count"]
                or posterior["gaia_package_ref"] != actual["gaia_package_ref"]
                or json.dumps(extraction, sort_keys=True) != json.dumps(actual["extraction"], sort_keys=True)):
            raise ValueError("posterior value, evidence count or extraction inputs do not match. Re-extract from the reviewed package")
        expected_display = rounded_posterior(str(actual["value"]))
        display_values = [m["value"] for m in POSTERIOR_VALUE_RE.finditer(report_text)]
        if any(value != expected_display for value in display_values):
            raise ValueError("posterior report display does not match the extracted value")
        for declared_ref in GRAPH_REFERENCE_RE.findall(report_text):
            if declared_ref.rstrip(".,;)。_") != actual["gaia_package_ref"]:
                raise ValueError("posterior report graph reference does not match the extracted graph")
        if not display_values:
            sys.stderr.write("warning: no explicit Posterior value field. Narrative text was not compared to the extracted score.\n")
        status = "current" if literature_coverage["status"] == "saturated" else "provisional"
        if "status" in submitted and submitted["status"] != status:
            raise ValueError("posterior status conflicts with the coverage decision")
        for item in materials.values():
            item.preserve()
        # A declaration about the reviewed assessment, not a second inference
        # or proof that a reviewer independently checked its meaning.
        posterior = {**actual, "status": status}
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 2

    key = args.idempotency_key or derive_idempotency_key(
        args.campaign_id, args.node_id, posterior, literature_coverage
    )
    if args.new_write:
        # Keep the deterministic digest as prefix (auditable content family),
        # salt per invocation so the store treats it as a distinct write.
        key = f"{key}-fresh-{uuid.uuid4().hex[:12]}"
    request = {
        "method": "node.set_posterior",
        "params": {
            "campaign_id": args.campaign_id,
            "node_id": args.node_id,
            "idempotency_key": key,
            "posterior": posterior,
            "literature_coverage": literature_coverage,
        },
        "store_root": args.store_root,
        "project_root": str(project_root),
    }

    # Emit the key BEFORE the write attempt: if the caller dies after the
    # store committed but before the response was read, this line is the
    # only record that allows retrying THAT write via --idempotency-key —
    # a --new-write salt is minted in-process and cannot be re-derived.
    print(f"using idempotency key {key}", file=sys.stderr, flush=True)

    try:
        proc = subprocess.run(
            [args.runner, str(rpc_path)],
            input=json.dumps(request),
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        # A real engine rejection has an error envelope AND a nonzero exit.
        try:
            response = json.loads(proc.stdout)
        except json.JSONDecodeError:
            response = None
        if isinstance(response, dict) and response.get("jsonrpc") == "2.0":
            error = response.get("error")
            if ("result" not in response and isinstance(error, dict)
                    and type(error.get("code")) is int and isinstance(error.get("message"), str)):
                sys.stderr.write(f"error: store rejected the write: {json.dumps(error)}\n")
                return 1
        if proc.returncode != 0:
            raise ValueError(f"RPC caller exited {proc.returncode}")
        if (not isinstance(response, dict) or response.get("jsonrpc") != "2.0"
                or "error" in response or type(response.get("id")) not in (int, str)):
            raise ValueError("invalid JSON-RPC success envelope")
        _validate_write_receipt(response.get("result"), request["params"])
    except (OSError, ValueError, OverflowError, subprocess.TimeoutExpired) as exc:
        sys.stderr.write(
            f"error: write outcome unknown ({exc}). Check the store or retry the same "
            f"extraction and materials with the same --idempotency-key {key}.\n"
        )
        return 2

    print(json.dumps(response, indent=2, sort_keys=True))
    if response["result"]["idempotency"]["is_replay"]:
        # Replay is correct for a retry of the same write, but silent replay
        # is a trap when the intent was a fresh write of content identical
        # to an earlier one (live-project regression, 2026-07): the store
        # returns the archived response and no new revision appears.
        sys.stderr.write(
            "WARNING: the store REPLAYED an earlier identical write "
            f"(idempotency key {key}); no new revision was created, and "
            "the node summary above shows the store state as of that "
            "earlier write. For a new assessment, re-extract at the "
            "current revision. --new-write cannot bypass that check.\n"
        )
    else:
        sys.stderr.write(f"posterior written (idempotency key {key})\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
