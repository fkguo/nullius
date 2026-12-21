#!/usr/bin/env python3
# CONTRACT-EXEMPT: CODE-01.1 sunset:2026-12-01 — kept as a single stable launcher facade: two external
# consumers pin this file by path (skills/derivation-verify/scripts/run_multi_backend.py and
# skills/idea-pairwise-match/scripts/run_panel.py), and review_one.py delegates into main() so there is
# exactly one orchestration path. Mechanical extraction into backend modules is deferred until a consumer
# actually needs modularity; splitting now would only churn the pinned path without any consumer benefit.
"""
run_multi_task.py

Run multiple reviewers using permitted family selectors or explicit model routes.
Choose a fresh output directory. Example with configured family selectors:
    python run_multi_task.py --out-dir ./review --system system.txt --prompt task.txt
        --models "$REVIEW_MODELS" --review-target artifact.txt --check-review-contract --check-convergence
"""

from __future__ import annotations

import argparse
import codecs
import contextlib
import itertools
import json
import os
import re
import select
import signal
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import math
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from typing import Any, Optional


_TRACE_LOCK = threading.Lock()
_PROCESS_LOCK = threading.RLock()
_ACTIVE_PROCESSES: set[subprocess.Popen] = set()
_STOP_REQUESTED = threading.Event()
# The main thread is between Popen() and registering the new runner; a stop
# signal arriving there is deferred until the runner is registered.
_MAIN_SPAWNING = False
_DEFERRED_STOP: list[int] = []
# A stop is in progress on the main thread; signals arriving while it sleeps
# through the grace period must not start another one inside it.
_STOPPING = False
_RE_MODEL_SLUG = re.compile(r"[^A-Za-z0-9._-]+")
_EXIT_NEEDS_USER_DECISION = 4
_DEFAULT_TIMEOUT_SECS = 0
_DEFAULT_MAX_ATTEMPTS = 3
_DEFAULT_BACKEND_TOOL_MODES = {
    "kimi": "none",
    "claude": "none",
    "gemini": "none",
    "opencode": "none",
}
# Metadata-only modeled modes: RECORDED in results (execution_tool_mode) and
# consulted for credit decisions, but NEVER forwarded to a runner command line.
# The codex runner has no --tool-mode flag — it always executes inside a
# read-only repository sandbox (read-capable, never writable), so its honest
# record is "review" while its command line must not carry the flag. Command
# building consults _resolve_backend_tool_mode only; recording and credit use
# _recorded_tool_mode, which falls back to this map.
_RECORDED_ONLY_BACKEND_TOOL_MODES = {
    "codex": "review",
}
_ALLOWED_BACKEND_TOOL_MODES = {
    "kimi": {"none"},
    "claude": {"none", "review"},
    "gemini": {"none", "review"},
    "opencode": {"none", "workspace"},
}
_GEMINI_OAUTH_BRIDGE_FILES = (
    "oauth_creds.json",
    "google_accounts.json",
)

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import runtime_capture_observation
from verify_review_freshness import MANIFEST_RELATIVE_PATH, PanelInputs
from review_contract import (
    check_review_contract_file,
    parse_review_report,
    check_two_phase_conformance,
    declared_criteria_categories,
    extract_review_criteria_block,
    first_verdict,
    sanitize_contract_text,
    sanitize_contract_output,
    sanitize_gemini_output,
    sanitize_gemini_text,
)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _append_jsonl(path: Path, obj: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(obj, sort_keys=True)
    # Thread-safe append for parallel agent execution.
    with _TRACE_LOCK:
        with path.open("a", encoding="utf-8") as f:
            f.write(line + "\n")


def _write_meta_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _write_json_file(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


class SeatBudget:
    """One review seat's runner-call cap and monotonic execution deadline."""

    def __init__(self, max_attempts: int, timeout_secs: int, progress_policy: Optional[dict[str, Any]] = None, context_tokens: Optional[int] = None):
        runtime_capture_observation._validate_context_tokens(context_tokens)
        self.context_tokens = context_tokens
        self.max_attempts = max_attempts
        self.timeout_secs = timeout_secs
        self.progress_policy = progress_policy or {}
        self.runner_invocations = 0
        self.started_at: Optional[float] = None
        self._lock = threading.Lock()

    def reserve(self) -> tuple[Optional[str], float]:
        with self._lock:
            now = time.monotonic()
            if self.started_at is None:
                self.started_at = now
            remaining = max(0.0, self.timeout_secs - (now - self.started_at)) if self.timeout_secs else 0.0
            if self.timeout_secs and remaining <= 0:
                return "deadline_exhausted", remaining
            if self.runner_invocations >= self.max_attempts:
                return "attempt_budget_exhausted", remaining
            self.runner_invocations += 1
            return None, remaining

    def snapshot(self) -> dict[str, Any]:
        elapsed = time.monotonic() - self.started_at if self.started_at is not None else 0.0
        return {
            "max_attempts": self.max_attempts,
            "runner_invocations": self.runner_invocations,
            "timeout_secs": self.timeout_secs,
            "hard_budget_secs": self.timeout_secs or None,
            "elapsed_secs": round(elapsed, 6),
        }


def _atomic_write_text(path: Path, text: str) -> None:
    """Write *text* to *path* atomically (temp file in the same dir + rename)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f"{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp_name, path)
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def _agent_skills_root(backend: Optional[str] = None) -> Path:
    """Host-neutral agent skills root holding the sibling runner skills.

    Prefer runners alongside this skill; otherwise honor an advertised host home
    (CLAUDE_CONFIG_DIR / CODEX_HOME) when set, else probe the known agent skill
    homes that actually exist, else fall back to this script's own install
    location (which also covers hosts not listed here). Explicit `--*-runner`
    flags override the result entirely.
    """
    # A checkout/plugin or selective copy install can carry its own runner.
    # Resolve each backend separately so one backend's presence is not required
    # to discover another, and a partial install can still use host runners.
    # Explicit command-line runner overrides still take precedence.
    sibling_root = Path(__file__).resolve().parents[3]
    backends = (backend,) if backend else ("claude", "codex", "gemini", "kimi", "opencode")
    if any((sibling_root / f"{name}-cli-runner" / "scripts" / f"run_{name}.sh").is_file()
           for name in backends):
        return sibling_root
    for env_var in ("CLAUDE_CONFIG_DIR", "CODEX_HOME"):
        val = os.environ.get(env_var, "").strip()
        if val:
            return (Path(val).expanduser() / "skills").resolve()
    for home in ("~/.claude", "~/.codex", "~/.config/opencode", "~/.kimi-code"):
        root = Path(home).expanduser() / "skills"
        if root.is_dir():
            return root.resolve()
    return Path(__file__).resolve().parents[3]


def _opencode_runner() -> Path:
    return _agent_skills_root("opencode") / "opencode-cli-runner" / "scripts" / "run_opencode.sh"


def _claude_runner() -> Path:
    return _agent_skills_root("claude") / "claude-cli-runner" / "scripts" / "run_claude.sh"


def _codex_runner() -> Path:
    return _agent_skills_root("codex") / "codex-cli-runner" / "scripts" / "run_codex.sh"


def _gemini_runner() -> Path:
    return _agent_skills_root("gemini") / "gemini-cli-runner" / "scripts" / "run_gemini.sh"


def _kimi_runner() -> Path:
    return _agent_skills_root("kimi") / "kimi-cli-runner" / "scripts" / "run_kimi.sh"


def _require_file(p: Path, *, label: str) -> None:
    if not p.is_file():
        raise FileNotFoundError(f"{label} not found: {p}")


def _require_prompt(path: Path, *, label: str) -> None:
    _require_file(path, label=label)
    with path.open(encoding="utf-8", errors="replace") as stream:
        if not any(chunk.strip() for chunk in iter(lambda: stream.read(65536), "")):
            raise ValueError(f"{label} is empty: {path}")


def _sha256_file(path: Path, *, chunk_size: int = 1024 * 1024) -> str:
    h = sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _truncate_utf8_bytes_prefix(src: Path, dst: Path, *, max_bytes: int) -> dict[str, Any]:
    raw_prefix: bytes
    with src.open("rb") as f:
        raw_prefix = f.read(max_bytes)
    text_prefix = raw_prefix.decode("utf-8", errors="ignore")
    encoded_prefix = text_prefix.encode("utf-8")
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_bytes(encoded_prefix)
    return {
        "source_prefix_bytes": len(raw_prefix),
        "source_prefix_sha256": sha256(raw_prefix).hexdigest(),
        "dropped_invalid_utf8_bytes": len(raw_prefix) - len(encoded_prefix),
    }


def _truncate_utf8_chars_prefix(src: Path, dst: Path, *, max_chars: int, read_chunk_size: int = 64 * 1024) -> None:
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    written = 0
    dst.parent.mkdir(parents=True, exist_ok=True)
    with src.open("rb") as fin, dst.open("w", encoding="utf-8") as fout:
        while written < max_chars:
            chunk = fin.read(read_chunk_size)
            if not chunk:
                tail = decoder.decode(b"", final=True)
                if tail:
                    remaining = max_chars - written
                    fout.write(tail[:remaining])
                break
            text = decoder.decode(chunk)
            if not text:
                continue
            remaining = max_chars - written
            if len(text) <= remaining:
                fout.write(text)
                written += len(text)
                continue
            fout.write(text[:remaining])
            break


def _detect_overflow_utf8_chars(src: Path, *, max_chars: int, read_chunk_size: int = 64 * 1024) -> bool:
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    seen = 0
    with src.open("rb") as fin:
        while True:
            chunk = fin.read(read_chunk_size)
            if not chunk:
                tail = decoder.decode(b"", final=True)
                seen += len(tail)
                return seen > max_chars
            text = decoder.decode(chunk)
            seen += len(text)
            if seen > max_chars:
                return True


def _apply_prompt_limit(
    src: Path,
    *,
    label: str,
    out_dir: Path,
    trace_path: Path,
    max_bytes: Optional[int],
    max_chars: Optional[int],
    overflow: str,
) -> Path:
    src_bytes = src.stat().st_size

    if max_bytes is not None:
        within = src_bytes <= max_bytes
        limit_meta = {"type": "bytes", "value": max_bytes}
        exceeds = not within
    else:
        limit_meta = {"type": "chars", "value": max_chars}
        exceeds = _detect_overflow_utf8_chars(src, max_chars=max_chars or 0)

    if not exceeds:
        info = {
            "label": label,
            "path": str(src),
            "bytes": src_bytes,
            "limit": limit_meta,
            "overflow": overflow,
            "action": "none",
        }
        _append_jsonl(trace_path, {"ts": _utc_now(), "event": "prompt_guard_file", **info})
        return src

    if overflow == "fail":
        info = {
            "label": label,
            "path": str(src),
            "bytes": src_bytes,
            "limit": limit_meta,
            "overflow": overflow,
            "action": "fail",
            "reason": "prompt exceeds configured limit",
        }
        _append_jsonl(trace_path, {"ts": _utc_now(), "event": "prompt_guard_violation", **info})
        raise ValueError(f"{label} exceeds configured prompt limit ({limit_meta['type']}={limit_meta['value']}): {src}")

    suffix = src.suffix or ".txt"
    # Never write a derived prefix over a caller's input or a previous observation.
    out_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=out_dir, prefix=f"{label}.truncated.", suffix=suffix, delete=False) as prefix:
        dst = Path(prefix.name)
    trunc_meta: dict[str, Any] = {}
    if max_bytes is not None:
        trunc_meta = _truncate_utf8_bytes_prefix(src, dst, max_bytes=max_bytes)
    else:
        _truncate_utf8_chars_prefix(src, dst, max_chars=max_chars or 0)

    dst_bytes = dst.stat().st_size
    info = {
        "label": label,
        "path": str(src),
        "bytes": src_bytes,
        "limit": limit_meta,
        "overflow": overflow,
        "action": "truncate",
        "truncated_path": str(dst),
        "truncated_bytes": dst_bytes,
        "truncated_sha256": _sha256_file(dst),
    }
    info.update(trunc_meta)
    _append_jsonl(trace_path, {"ts": _utc_now(), "event": "prompt_guard_truncate", **info})
    return dst


def _read_opencode_config() -> dict[str, Any]:
    config_path = Path.home() / ".config" / "opencode" / "opencode.json"
    if not config_path.exists():
        return {}
    try:
        parsed = json.loads(config_path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _get_available_models() -> list[str]:
    config = _read_opencode_config()
    models: list[str] = []

    default = config.get("model")
    if isinstance(default, str) and default.strip():
        models.append(default.strip())

    providers = config.get("provider")
    if not isinstance(providers, dict):
        # Some configs use "providers"; keep compatibility.
        providers = config.get("providers") if isinstance(config.get("providers"), dict) else {}

    for provider_name, provider_config in providers.items():
        if not isinstance(provider_name, str) or not isinstance(provider_config, dict):
            continue
        provider_models = provider_config.get("models")
        if not isinstance(provider_models, dict):
            continue
        for model_key in provider_models.keys():
            if not isinstance(model_key, str) or not model_key.strip():
                continue
            model_id = f"{provider_name}/{model_key}"
            if model_id not in models:
                models.append(model_id)

    if not models:
        # Do not guess a historical model name; delegate model resolution
        # to the backend CLI default.
        models.append("default")
    return models


def _is_blank_file(path: Path) -> bool:
    if not path.exists() or not path.is_file():
        return True
    try:
        return not bool(path.read_text(encoding="utf-8", errors="replace").strip())
    except Exception:
        return True


def _word_set(text: str) -> set[str]:
    return set(re.findall(r"\w+", text.casefold()))


def _compute_similarity(paths: list[Path]) -> dict[str, Any]:
    contents: list[str] = []
    for p in paths:
        if not p.exists():
            contents.append("")
            continue
        try:
            contents.append(p.read_text(encoding="utf-8", errors="replace").strip())
        except Exception:
            contents.append("")

    if len(contents) < 2:
        return {"similarity": "insufficient_data", "method": "jaccard"}

    word_sets = [_word_set(c) for c in contents]
    union = set.union(*word_sets) if word_sets else set()
    intersection = set.intersection(*word_sets) if word_sets else set()

    if not union:
        return {
            "similarity": 0.0,
            "method": "jaccard",
            "pairwise_mean": 0.0,
            "pairwise_min": 0.0,
            "pairwise_max": 0.0,
            "unique_words": 0,
            "intersection_words": 0,
            "n_texts": len(contents),
        }

    pairwise_scores: list[float] = []
    for left, right in itertools.combinations(word_sets, 2):
        pair_union = left | right
        if not pair_union:
            pairwise_scores.append(0.0)
            continue
        pairwise_scores.append(len(left & right) / len(pair_union))

    pairwise_mean = sum(pairwise_scores) / len(pairwise_scores) if pairwise_scores else 0.0
    return {
        "similarity": pairwise_mean,
        "method": "jaccard",
        "pairwise_mean": pairwise_mean,
        "pairwise_min": min(pairwise_scores) if pairwise_scores else 0.0,
        "pairwise_max": max(pairwise_scores) if pairwise_scores else 0.0,
        "global_intersection_over_union": len(intersection) / len(union),
        "unique_words": len(union),
        "intersection_words": len(intersection),
        "n_texts": len(contents),
    }


def _model_slug(model: str) -> str:
    slug = _RE_MODEL_SLUG.sub("_", model).strip("._-")
    return slug or "default"


def _normalize_model_arg(raw: str) -> Optional[str]:
    value = str(raw).strip()
    if not value or value.lower() == "default":
        return None
    return value


def _split_csv(raw: str) -> list[str]:
    return [x.strip() for x in str(raw).split(",") if x.strip()]


def _parse_backend_assignments(
    values: list[str],
    *,
    flag: str,
    allowed_backends: set[str],
    allow_none: bool = False,
) -> dict[str, Optional[str]]:
    parsed: dict[str, Optional[str]] = {}
    for raw in values:
        entry = str(raw).strip()
        if not entry:
            continue
        if "=" not in entry:
            raise ValueError(f"{flag} expects backend=value, got: {entry!r}")
        backend_raw, value_raw = entry.split("=", 1)
        backend = backend_raw.strip().lower()
        value = value_raw.strip()

        if backend not in allowed_backends:
            raise ValueError(f"{flag} has unknown backend: {backend!r}")
        if backend in parsed:
            raise ValueError(f"{flag} duplicate backend assignment: {backend!r}")

        if allow_none and value.lower() == "none":
            parsed[backend] = None
            continue
        if not value:
            raise ValueError(f"{flag} has empty value for backend: {backend!r}")
        parsed[backend] = value
    return parsed


def _mapping_to_assignment_list(
    obj: Any,
    *,
    field: str,
    source: Path,
    allow_none: bool,
) -> list[str]:
    if not isinstance(obj, dict):
        raise ValueError(f"{source}: '{field}' must be a JSON object mapping backend->value")
    out: list[str] = []
    for backend_raw, value in obj.items():
        if not isinstance(backend_raw, str) or not backend_raw.strip():
            raise ValueError(f"{source}: '{field}' has non-string/empty backend key")
        backend = backend_raw.strip().lower()
        if allow_none and value is None:
            out.append(f"{backend}=none")
            continue
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"{source}: '{field}.{backend}' must be a non-empty string")
        out.append(f"{backend}={value.strip()}")
    return out


def _expand_backend_prompt_json_entries(values: list[str]) -> tuple[list[str], list[str], list[str]]:
    prompt_entries: list[str] = []
    system_entries: list[str] = []
    output_entries: list[str] = []
    for raw in values:
        entry = str(raw).strip()
        if not entry:
            continue
        if not entry.startswith("@"):
            prompt_entries.append(entry)
            continue

        raw_path = entry[1:].strip()
        if not raw_path:
            raise ValueError("--backend-prompt @json requires a file path after '@'")
        json_path = Path(raw_path).expanduser().resolve()
        _require_file(json_path, label="backend prompt JSON config")

        try:
            payload = json.loads(json_path.read_text(encoding="utf-8"), object_pairs_hook=_unique_config_keys)
        except Exception as exc:
            raise ValueError(f"Failed to parse backend prompt JSON config {json_path}: {exc}") from exc
        if not isinstance(payload, dict):
            raise ValueError(f"{json_path}: root must be a JSON object")

        has_batch_keys = any(k in payload for k in ("prompt", "system", "output"))
        if has_batch_keys:
            extra_keys = [k for k in payload.keys() if k not in {"prompt", "system", "output"}]
            if extra_keys:
                raise ValueError(f"{json_path}: unsupported top-level keys: {','.join(sorted(map(str, extra_keys)))}")
            if "prompt" in payload:
                prompt_entries.extend(
                    _mapping_to_assignment_list(payload["prompt"], field="prompt", source=json_path, allow_none=False)
                )
            if "system" in payload:
                system_entries.extend(
                    _mapping_to_assignment_list(payload["system"], field="system", source=json_path, allow_none=True)
                )
            if "output" in payload:
                output_entries.extend(
                    _mapping_to_assignment_list(payload["output"], field="output", source=json_path, allow_none=False)
                )
        else:
            # Shorthand form: {"gemini": "/path/to/prompt.txt", ...}
            prompt_entries.extend(
                _mapping_to_assignment_list(payload, field="prompt", source=json_path, allow_none=False)
            )
    return prompt_entries, system_entries, output_entries


def _resolve_output_override_path(raw: str, *, out_dir: Path) -> Path:
    p = Path(raw).expanduser()
    return (out_dir / p).absolute()


REVIEW_RECEIPTS = ("trace.jsonl", "meta.json", "pre_review_freshness.json", "post_review_freshness.json")
_OUTPUT_SUFFIXES = ("", ".runtime-observation.json", ".attempts", ".partial", ".redacted-view.txt", ".unverified")
_OUTPUT_FAILURES = {"output_collision", "output_changed"}


def _require_fresh_outputs(outputs: list[Path], protected: set[Path | None]) -> None:
    """Reserve derived names too. Resolving a dangling symlink loses its existence."""
    claimed = {path.resolve() for path in protected if path is not None}
    for path in outputs:
        for suffix in _OUTPUT_SUFFIXES:
            item = Path(str(path) + suffix)
            resolved = item.resolve()
            if resolved in claimed:
                raise ValueError("each review output must be distinct from other outputs, inputs and receipts")
            if os.path.lexists(item):
                raise ValueError(f"review output already exists: {item}. Use a fresh output path.")
            claimed.add(resolved)


def _output_collision(path: Path, *, retry_empty: bool) -> bool:
    """Recheck immediately before dispatch in case another seat created an output."""
    for suffix in _OUTPUT_SUFFIXES:
        item = Path(str(path) + suffix)
        if not os.path.lexists(item):
            continue
        if retry_empty and not item.is_symlink():
            if suffix == ".attempts" and item.is_dir():
                continue
            if not suffix and item.is_file() and item.stat().st_nlink == 1 and _is_blank_file(item):
                continue
        return True
    return False


def _resolve_backend_tool_mode(backend: str, overrides: dict[str, str]) -> Optional[str]:
    """Command-line tool mode: what runners actually receive as --tool-mode.
    Backends absent here get no flag — do NOT add a backend whose runner has
    no --tool-mode argument (that breaks its dispatch); model such backends in
    _RECORDED_ONLY_BACKEND_TOOL_MODES instead."""
    if backend in overrides:
        return overrides[backend]
    return _DEFAULT_BACKEND_TOOL_MODES.get(backend)


def _recorded_tool_mode(backend: str, overrides: dict[str, str]) -> Optional[str]:
    """Tool mode for RECORDING and credit decisions: the command-line mode
    when one exists, else the metadata-only modeled mode. None = unmodeled,
    attests nothing."""
    mode = _resolve_backend_tool_mode(backend, overrides)
    if mode is not None:
        return mode
    return _RECORDED_ONLY_BACKEND_TOOL_MODES.get(backend)


def _load_default_gemini_oauth_auth() -> Optional[dict[str, Any]]:
    settings_path = Path.home() / ".gemini" / "settings.json"
    if not settings_path.is_file():
        return None
    try:
        payload = json.loads(settings_path.read_text(encoding="utf-8"))
    except Exception:
        return None

    security = payload.get("security")
    if not isinstance(security, dict):
        return None
    auth = security.get("auth")
    if not isinstance(auth, dict):
        return None
    selected_type = auth.get("selectedType")
    if not isinstance(selected_type, str) or not selected_type.startswith("oauth"):
        return None
    return auth


def _copy_default_gemini_oauth_support_files(home_root: Path) -> list[str]:
    source_root = Path.home() / ".gemini"
    target_root = home_root / ".gemini"
    copied: list[str] = []
    for name in _GEMINI_OAUTH_BRIDGE_FILES:
        src = source_root / name
        if not src.is_file():
            continue
        target_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.copy2(src, target_root / name)
        (target_root / name).chmod(0o600)
        copied.append(name)
    return copied


def _write_gemini_review_settings(home_root: Path) -> tuple[Path, dict[str, Any], Optional[dict[str, Any]]]:
    settings_payload: dict[str, Any] = {
        "mcp": {
            "allowed": [],
        },
        "mcpServers": {},
    }
    auth_bridge: Optional[dict[str, Any]] = None
    oauth_auth = _load_default_gemini_oauth_auth()
    if oauth_auth is not None:
        settings_payload["security"] = {"auth": oauth_auth}
        auth_bridge = {
            "selected_type": oauth_auth.get("selectedType"),
            "copied_files": _copy_default_gemini_oauth_support_files(home_root),
            "source": "default_user_home",
        }
    settings_path = home_root / ".gemini" / "settings.json"
    _write_json_file(settings_path, settings_payload)
    settings_path.parent.chmod(0o700)
    settings_path.chmod(0o600)
    return settings_path, settings_payload, auth_bridge


class AgentPlan:
    __slots__ = ("index", "backend", "requested_model", "runner_model", "runner_path")

    def __init__(
        self,
        *,
        index: int,
        backend: str,
        requested_model: str,
        runner_model: Optional[str],
        runner_path: Path,
    ) -> None:
        self.index = index
        self.backend = backend
        self.requested_model = requested_model
        self.runner_model = runner_model
        self.runner_path = runner_path


def _classify_model(model: str) -> tuple[str, Optional[str]]:
    m = model.strip()
    if not m or m == "default":
        return "opencode", None
    if m.startswith("claude/"):
        runner_model = m.split("/", 1)[1].strip()
        if not runner_model or runner_model == "default":
            return "claude", None
        return "claude", runner_model
    if m.startswith("codex/"):
        runner_model = m.split("/", 1)[1].strip()
        if not runner_model or runner_model == "default":
            return "codex", None
        return "codex", runner_model
    if m.startswith("gemini/"):
        runner_model = m.split("/", 1)[1].strip()
        if not runner_model or runner_model == "default":
            return "gemini", None
        return "gemini", runner_model
    if m.startswith("kimi/"):
        runner_model = m.split("/", 1)[1].strip()
        if not runner_model or runner_model == "default":
            return "kimi", None
        return "kimi", runner_model
    return "opencode", m


def _select_models(args: argparse.Namespace) -> list[str]:
    if args.models is not None:
        models = [m.strip() for m in args.models.split(",")]
        if not all(models):
            raise ValueError("--models requires a nonempty selector for each seat")
    elif args.model is not None:
        models = [args.model.strip()]
    else:
        if args.agents <= 0:
            raise ValueError("--agents must be a positive integer")
        pool = _get_available_models()
        models = [pool[i % len(pool)] for i in range(args.agents)]

    models = [m for m in models if m]
    if not models:
        raise ValueError("No models specified. Use --agents N, --models a,b,c, or --model default.")
    return models


def _build_plans(
    models: list[str],
    *,
    opencode_runner: Path,
    claude_runner: Path,
    codex_runner: Path,
    gemini_runner: Path,
    kimi_runner: Path,
) -> list[AgentPlan]:
    plans: list[AgentPlan] = []
    for i, model in enumerate(models):
        backend, runner_model = _classify_model(model)
        if backend == "opencode":
            runner_path = opencode_runner
        elif backend == "claude":
            runner_path = claude_runner
        elif backend == "codex":
            runner_path = codex_runner
        elif backend == "kimi":
            runner_path = kimi_runner
        else:
            runner_path = gemini_runner
        plans.append(
            AgentPlan(
                index=i,
                backend=backend,
                requested_model=model,
                runner_model=runner_model,
                runner_path=runner_path,
            )
        )
    return plans


def _validate_runners(plans: list[AgentPlan]) -> None:
    checked: set[Path] = set()
    labels = {
        "opencode": "OpenCode runner",
        "claude": "Claude runner",
        "codex": "Codex runner",
        "gemini": "Gemini runner",
        "kimi": "Kimi runner",
    }
    for plan in plans:
        if plan.runner_path in checked:
            continue
        _require_file(plan.runner_path, label=labels.get(plan.backend, "Runner"))
        checked.add(plan.runner_path)


def _build_cmd(
    *,
    plan: AgentPlan,
    system: Optional[Path],
    prompt: Path,
    out: Path,
    opencode_agent: Optional[str],
    opencode_variant: Optional[str],
    backend_tool_modes: dict[str, str],
    review_workspace_dir: Path,
    gemini_cli_home: Optional[str],
    timeout_secs: Optional[float] = None,
    progress_policy: Optional[dict[str, Any]] = None,
) -> list[str]:
    cmd = ["bash", str(plan.runner_path)]
    if system is not None:
        cmd.extend(["--system-prompt-file", str(system)])
    cmd.extend(
        [
            "--prompt-file",
            str(prompt),
            "--out",
            str(out),
        ]
    )
    if plan.runner_model:
        cmd.extend(["--model", plan.runner_model])
    # The launcher owns retries and backend replacement. Use only flags the
    # corresponding runner actually supports; Gemini has no attempt control.
    if plan.backend in {"claude", "codex"}:
        cmd.extend(["--max-retries", "1"])
    elif plan.backend in {"kimi", "opencode"}:
        if plan.backend == "opencode":
            # One initial request and up to two continuations of that same
            # session. Fresh retries and fallback belong to this launcher.
            cmd.extend(["--max-attempts", "3", "--continue-on-length", "2", "--no-retry", "--final-response-only"])
        else:
            cmd.extend(["--max-attempts", "1"])
        if timeout_secs is not None:
            cmd.extend(["--timeout-secs", str(max(1, math.ceil(timeout_secs)) if timeout_secs > 0 else 0)])
    if plan.backend == "claude":
        policy = progress_policy or {}
        if timeout_secs is not None:
            cmd.extend(["--timeout-secs", str(max(0, timeout_secs))])
        if policy.get("live_capture"):
            cmd.append("--live-capture")
        for name in ("expected_secs", "inactivity_secs", "inactivity_grace_secs"):
            if name in policy:
                cmd.extend(["--" + name.replace("_", "-"), str(policy[name])])
    if plan.backend in {"kimi", "opencode", "gemini"}:
        cmd.append("--no-fallback")
    tool_mode = _resolve_backend_tool_mode(plan.backend, backend_tool_modes)
    if tool_mode:
        cmd.extend(["--tool-mode", tool_mode])
    if plan.backend == "opencode":
        if opencode_agent:
            cmd.extend(["--agent", opencode_agent])
        if opencode_variant:
            cmd.extend(["--variant", opencode_variant])
        if tool_mode == "workspace":
            cmd.append("--start-server")
            cmd.extend(["--workspace-dir", str(review_workspace_dir)])
    if plan.backend == "gemini" and gemini_cli_home:
        cmd.extend(["--gemini-cli-home", gemini_cli_home])
    return cmd


def _resolve_gemini_review_profile(
    *,
    plan: AgentPlan,
    out_dir: Path,
    backend_tool_modes: dict[str, str],
    explicit_gemini_cli_home: Optional[str],
    home_stack: contextlib.ExitStack,
) -> tuple[Optional[str], Optional[dict[str, Any]]]:
    if plan.backend != "gemini":
        return None, None

    tool_mode = _resolve_backend_tool_mode(plan.backend, backend_tool_modes)
    profile: dict[str, Any] = {
        "tool_mode": tool_mode,
    }
    if explicit_gemini_cli_home:
        profile.update(
            {
                "source": "explicit",
                "home": "[user-supplied Gemini home]",
            }
        )
        return explicit_gemini_cli_home, profile

    if tool_mode != "review":
        profile["source"] = "default"
        return None, profile

    # Never honor TMPDIR here: it may point inside a project or its artifacts.
    # Register cleanup before copying authentication, including setup failures.
    home_root = Path(home_stack.enter_context(tempfile.TemporaryDirectory(prefix="nullius-gemini-", dir="/tmp"))).resolve()
    home_root.chmod(0o700)
    settings_path, settings_payload, auth_bridge = _write_gemini_review_settings(home_root)
    profile.update(
        {
            "source": "auto_isolated_review",
            "home": "[managed temporary Gemini home]",
            "settings_payload": {"mcp": {"allowed": []}, "mcpServers": {}},
        }
    )
    if auth_bridge is not None:
        profile["auth_bridge"] = auth_bridge
    return str(home_root), profile


class _ChildReapingError(RuntimeError):
    """A runner is not, or may no longer be, kept unreaped until its group is
    stopped. While SIGCHLD is ignored (an ignored SIGCHLD survives exec) the
    kernel reaps an exited child itself, and the number of the group it led
    may be reissued; nothing may be signalled by that number then."""


def _sigchld_ignored() -> bool:
    return signal.getsignal(signal.SIGCHLD) == signal.SIG_IGN


def _child_exited(pid: int, timeout: float | None) -> bool:
    """Whether the child has exited, waiting up to timeout seconds (None: no limit).

    Never reaps: an exited, unreaped child stays a zombie that keeps its pid,
    and with it the number of the process group it leads. Raises
    _ChildReapingError when the child may already have been reaped elsewhere.
    """
    if hasattr(select, "kqueue"):  # macOS CPython has no os.waitid
        queue = select.kqueue()
        try:
            try:
                queue.control([select.kevent(pid, select.KQ_FILTER_PROC,
                                             select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                             select.KQ_NOTE_EXIT)], 0, 0)
                exited = bool(queue.control(None, 1, timeout))
            except ProcessLookupError:
                exited = True  # a zombie, which the kernel refuses to watch, or a reaped pid
        finally:
            queue.close()
        # ESRCH does not tell a zombie from a reaped pid; only an unignored
        # SIGCHLD guarantees that an exited child is kept as a zombie.
        if exited and _sigchld_ignored():
            raise _ChildReapingError(f"runner {pid} exited while SIGCHLD is ignored")
        return exited
    flags = os.WEXITED | os.WNOWAIT
    try:
        if timeout is None:
            os.waitid(os.P_PID, pid, flags)
            return True
        deadline = time.monotonic() + timeout
        delay = 0.001
        while os.waitid(os.P_PID, pid, flags | os.WNOHANG) is None:
            left = deadline - time.monotonic()
            if left <= 0:
                return False
            time.sleep(min(delay, left))
            delay = min(2 * delay, 0.05)
    except ChildProcessError:  # ECHILD: not even a zombie is left
        raise _ChildReapingError(f"runner {pid} was reaped outside this supervisor") from None
    return True


def _signal_group(proc: subprocess.Popen, signum: int) -> bool:
    """Signal a runner's process group; False when nothing is left to signal.

    The group number is the runner's pid and names its group provably only
    while the runner is unreaped. A process leaves _ACTIVE_PROCESSES, under
    _PROCESS_LOCK, before anything reaps it, so a process found registered
    under that lock is unreaped. The standard library cannot break this:
    subprocess.Popen() runs subprocess._cleanup(), which polls only Popen
    objects that were garbage collected while their child still ran (they
    reach subprocess._active through Popen.__del__); a registered runner is
    referenced from _ACTIVE_PROCESSES, so it is never on that list. macOS
    answers EPERM for a group whose members have all exited while its leader
    is an unreaped zombie (Linux answers 0).
    """
    with _PROCESS_LOCK:
        if proc not in _ACTIVE_PROCESSES:
            return False
        try:
            os.killpg(proc.pid, signum)
        except (ProcessLookupError, PermissionError):
            return False
        return True


# Runner supervisors own separate CLI groups. Their TERM handlers get this
# long to stop those before SIGKILL; it ends early once nothing is left.
_STOP_GRACE_SECS = 2.0


def _group_has_live_member(proc: subprocess.Popen) -> bool:
    """Whether a registered runner's group has anything left to signal.
    killpg(pgid, 0) says so on macOS (EPERM once only the zombie leader is
    left); on Linux the zombie leader still counts there, so read /proc."""
    if not sys.platform.startswith("linux"):
        return _signal_group(proc, 0)
    with _PROCESS_LOCK:
        if proc not in _ACTIVE_PROCESSES:
            return False
        try:
            entries = os.listdir("/proc")
        except OSError:
            return _signal_group(proc, 0)
        for entry in entries:
            if entry.isdigit():
                try:
                    with open(f"/proc/{entry}/stat") as stream:
                        fields = stream.read().rsplit(")", 1)[1].split()
                except OSError:
                    continue
                if int(fields[2]) == proc.pid and fields[0] not in "ZX":
                    return True
        return False


def _stop_groups(processes: tuple[subprocess.Popen, ...]) -> None:
    """SIGTERM the runners' groups, wait until nothing in them is left to
    signal or _STOP_GRACE_SECS, then SIGKILL."""
    for proc in processes:
        _signal_group(proc, signal.SIGTERM)
    deadline = time.monotonic() + _STOP_GRACE_SECS
    while any(_group_has_live_member(proc) for proc in processes) and time.monotonic() < deadline:
        time.sleep(0.05)
    for proc in processes:
        _signal_group(proc, signal.SIGKILL)


def _stop_runners(signum: int) -> None:
    """Stop every registered runner's group, then exit with 128 + signum.

    Runs on the main thread only (the signal handler, or the deferred stop
    after a spawn); a repeated signal returns at once and lets the stop it
    interrupted finish."""
    global _STOPPING
    if _STOPPING:
        return
    _STOPPING = True
    _STOP_REQUESTED.set()
    # Hold the lock throughout: workers leave the registry under it before
    # reaping, so no process signalled here can be reaped meanwhile.
    with _PROCESS_LOCK:
        _stop_groups(tuple(_ACTIVE_PROCESSES))
    raise SystemExit(128 + signum)


def _reap(proc: subprocess.Popen) -> None:
    # Stop the group (descendants may outlive the runner), then leave the
    # registry: from then on nothing signals this group. Then reap.
    _stop_groups((proc,))
    with _PROCESS_LOCK:
        _ACTIVE_PROCESSES.discard(proc)
    proc.wait()


class _PipeReader:
    """Read a runner's stdout and stderr to end of file on helper threads.

    communicate() would reap the runner as soon as both pipes close, while the
    stop handler may still signal its group; reading here leaves the reap to
    _reap().
    """

    def __init__(self, proc: subprocess.Popen):
        self._text: dict[str, Any] = {}
        self._threads = [threading.Thread(target=self._read, args=(name, stream), daemon=True)
                         for name, stream in (("stdout", proc.stdout), ("stderr", proc.stderr))]
        for thread in self._threads:
            thread.start()

    def _read(self, name: str, stream: Any) -> None:
        with stream:
            try:
                self._text[name] = stream.read()
            except BaseException as exc:
                self._text[name] = exc

    def join(self, timeout: Optional[float]) -> bool:
        deadline = None if timeout is None else time.monotonic() + timeout
        for thread in self._threads:
            thread.join(None if deadline is None else max(0.0, deadline - time.monotonic()))
        return not any(thread.is_alive() for thread in self._threads)

    def result(self) -> tuple[str, str]:
        for value in self._text.values():
            if isinstance(value, BaseException):
                raise value
        return self._text["stdout"], self._text["stderr"]


def _stop_and_collect(proc: subprocess.Popen, reader: Optional[_PipeReader]) -> tuple[str, str]:
    # Known limit: a descendant that escaped the runner's group (setsid) but kept
    # stdout or stderr open is not reached by the group stop; the final reader join
    # then waits for its end of file (pre-existing on the timeout path).
    _reap(proc)  # stops the group first
    if reader is None:  # the reader threads could not start; nothing was read
        return "", ""
    reader.join(None)
    return reader.result()


def _run_with_timeout(cmd: list[str], *, timeout_secs: float, context_tokens: Optional[int] = None,
                      backend: Optional[str] = None) -> dict[str, Any]:
    global _MAIN_SPAWNING
    observation = runtime_capture_observation._prepare(cmd, context_tokens=context_tokens, backend=backend)
    on_main_thread = threading.current_thread() is threading.main_thread()
    if _sigchld_ignored():
        # main() sets SIGCHLD to its default on the main thread; a caller that
        # cannot (another thread) must do so before running reviews.
        raise _ChildReapingError(
            "SIGCHLD is ignored in this process, so the kernel would reap an exited runner "
            "and its process-group number could be reissued before the group is stopped; "
            "set SIGCHLD to SIG_DFL first")
    with _PROCESS_LOCK:
        if _STOP_REQUESTED.is_set():
            raise RuntimeError("Review execution interrupted")
        # Worker threads need no deferral: the handler waits for this lock.
        _MAIN_SPAWNING = on_main_thread
        try:
            proc = subprocess.Popen(
                cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, start_new_session=True,
            )
            runtime_capture_observation._bind(observation, proc)
            _ACTIVE_PROCESSES.add(proc)
        finally:
            _MAIN_SPAWNING = False
            if on_main_thread and _DEFERRED_STOP:
                _stop_runners(_DEFERRED_STOP[0])
    reader = None
    try:
        reader = _PipeReader(proc)
        deadline = time.monotonic() + timeout_secs if timeout_secs > 0 else None

        def left() -> Optional[float]:
            return None if deadline is None else max(0.0, deadline - time.monotonic())

        if _child_exited(proc.pid, left()):
            # Stop the group and reap now, while the readers keep draining:
            # a same-group descendant that inherited stdout or stderr holds
            # the pipes open until it is stopped.
            stdout, stderr = _stop_and_collect(proc, reader)
            observed = runtime_capture_observation._finish(observation, proc)
            session = ((observed or {}).get("capture") or {}).get("session_id")
            return {
                "observation": observed,
                "observed_sessions": [(backend, session)] if session else [],
                "timed_out": False,
                "exit_code": proc.returncode,
                "stdout": stdout,
                "stderr": stderr,
            }
        stdout, stderr = _stop_and_collect(proc, reader)
        return {
            "timed_out": True,
            "exit_code": None,
            "stdout": stdout,
            "stderr": stderr,
        }
    except _ChildReapingError:
        # The pid no longer names the runner's group: leave the registry so
        # that nothing, the stop handler included, signals by that number.
        with _PROCESS_LOCK:
            _ACTIVE_PROCESSES.discard(proc)
        raise
    except BaseException:
        _stop_and_collect(proc, reader)
        raise
    finally:
        runtime_capture_observation._discard(observation)
        with _PROCESS_LOCK:
            _ACTIVE_PROCESSES.discard(proc)


def _output_hashes(out: Path, proc: dict[str, Any]) -> dict[str, str | None]:
    """Bind the actual report and, when recorded, its original capture at runner exit."""
    if proc["exit_code"] != 0 or proc["timed_out"]:
        return {}
    observation = proc.get("observation")
    if not observation:
        # A runner without a supported capture may lack a signed observation.
        # Pin even absence so a later seat cannot supply the missing answer.
        return {str(out): sha256(out.read_bytes()).hexdigest() if out.is_file() else None}
    sidecar = Path(str(out) + ".runtime-observation.json")
    raw = sidecar.read_bytes()
    if json.loads(raw)["payload"] != observation:
        raise ValueError("review runtime observation changed before collection")
    hashes = {str(out): observation["report"]["sha256"], str(sidecar): sha256(raw).hexdigest()}
    capture = observation.get("capture")
    if capture:
        budget = out.parent / capture["budget_relative"]
        receipt = budget.read_bytes()
        if json.loads(receipt).get("runtime_observation") != json.loads(raw):
            raise ValueError("review capture changed before collection")
        hashes[str(budget)] = sha256(receipt).hexdigest()
        hashes.update({str(budget.parent / name): entry["sha256"] for name, entry in capture["files"].items()})
    return hashes


def _check_outputs(result: dict[str, Any]) -> bool:
    """A changed or missing original invalidates the seat, including earlier phases."""
    for name, expected in result.get("output_sha256", {}).items():
        path = Path(name)
        try:
            if expected is None and not os.path.lexists(path):
                continue
            if not path.is_symlink() and path.is_file() and sha256(path.read_bytes()).hexdigest() == expected:
                continue
        except OSError:
            pass
        result.update(success=False, runner_failure_reason="output_changed", failure_reason="output_changed",
                      failure_class="integrity", contract_ok=False, verdict=None, changed_output=name)
        return False
    return True


def _run_one(
    *,
    plan: AgentPlan,
    out_dir: Path,
    output_prefix: str,
    system: Optional[Path],
    prompt: Path,
    trace_path: Path,
    opencode_agent: Optional[str],
    opencode_variant: Optional[str],
    backend_tool_modes: dict[str, str],
    review_workspace_dir: Path,
    gemini_cli_home: Optional[str],
    gemini_review_profile: Optional[dict[str, Any]],
    timeout_secs: int,
    output_path: Optional[Path] = None,
    trace_phase: Optional[str] = None,
    seat_budget: Optional[SeatBudget] = None,
    retry_empty: bool = False,
) -> dict[str, Any]:
    out_path = output_path or (out_dir / f"{output_prefix}_{plan.index + 1}_{_model_slug(plan.requested_model)}.txt")
    # A same-seat retry may inherit its empty regular file. Never consume
    # an existing report, write through a link, or replace a prior observation.
    if _output_collision(out_path, retry_empty=retry_empty):
        return {"index": plan.index, "backend": plan.backend, "model": plan.requested_model,
                "runner_model": plan.runner_model, "exit_code": None, "timed_out": False,
                "success": False, "runner_failure_reason": "output_collision", "out": str(out_path)}
    out_path.parent.mkdir(parents=True, exist_ok=True)
    budget = seat_budget or SeatBudget(_DEFAULT_MAX_ATTEMPTS, timeout_secs)
    budget_failure, remaining = budget.reserve()
    if budget_failure is not None:
        _append_jsonl(trace_path, {
            "ts": _utc_now(), "event": "seat_budget_exhausted", "index": plan.index,
            "backend": plan.backend, "phase": trace_phase,
            "reason": budget_failure, "seat_budget": budget.snapshot(),
        })
        return {
            "index": plan.index, "backend": plan.backend, "model": plan.requested_model,
            "runner_model": plan.runner_model, "exit_code": None,
            "timed_out": budget_failure == "deadline_exhausted", "success": False,
            "budget_failure": budget_failure, "seat_budget": budget.snapshot(), "out": str(out_path),
        }
    cmd = _build_cmd(
        plan=plan,
        system=system,
        prompt=prompt,
        out=out_path,
        opencode_agent=opencode_agent,
        opencode_variant=opencode_variant,
        backend_tool_modes=backend_tool_modes,
        review_workspace_dir=review_workspace_dir,
        gemini_cli_home=gemini_cli_home,
        timeout_secs=remaining,
        progress_policy=budget.progress_policy,
    )

    start_event: dict[str, Any] = {
        "ts": _utc_now(),
        "event": f"agent_{plan.index}_start",
        "index": plan.index,
        "backend": plan.backend,
        "model": plan.requested_model,
        "cmd": ["[Gemini home]" if gemini_cli_home and part == gemini_cli_home else part for part in cmd],
    }
    if trace_phase is not None:
        start_event["phase"] = trace_phase
    _append_jsonl(trace_path, start_event)
    if gemini_review_profile is not None:
        _append_jsonl(
            trace_path,
            {
                "ts": _utc_now(),
                "event": f"agent_{plan.index}_gemini_profile",
                "index": plan.index,
                "backend": plan.backend,
                "model": plan.requested_model,
                "gemini_review_profile": gemini_review_profile,
            },
        )

    captures = plan.backend in {"claude", "kimi", "opencode"}
    prior_capture_runs = set(Path(str(out_path)+".attempts").glob("run.*")) if captures else set()
    try:
        proc = _run_with_timeout(cmd, timeout_secs=remaining, context_tokens=budget.context_tokens, backend=plan.backend)
        if gemini_cli_home:
            for stream in ("stdout", "stderr"):
                proc[stream] = proc[stream].replace(gemini_cli_home, "[Gemini home]")
            if out_path.is_file():
                output_text = out_path.read_text(encoding="utf-8")
                if gemini_cli_home in output_text:
                    # The original report is already runtime-observed. Redaction
                    # is a separately named diagnostic view, never original bytes.
                    _atomic_write_text(Path(str(out_path) + ".redacted-view.txt"),
                                       output_text.replace(gemini_cli_home, "[Gemini home]"))
        result = {
            "index": plan.index,
            "backend": plan.backend,
            "model": plan.requested_model,
            "runner_model": plan.runner_model,
            "output_sha256": _output_hashes(out_path, proc),
            "observed_sessions": proc.get("observed_sessions", []),
            "exit_code": proc["exit_code"],
            "timed_out": bool(proc["timed_out"]),
            "success": bool((not proc["timed_out"]) and proc["exit_code"] == 0),
            "out": str(out_path),
            "seat_budget": budget.snapshot(),
        }
        result["reported_model"] = None
        result["progress"] = {"capture_health": "unknown"}
        if captures:
            current_runs = set(Path(str(out_path)+".attempts").glob("run.*")) - prior_capture_runs
            if len(current_runs) == 1:
                capture_root = next(iter(current_runs))
                receipt_path = capture_root / "budget.json"
                if receipt_path.is_file():
                    receipt = json.loads(receipt_path.read_text())
                    attempts = receipt.get("attempts") or []
                    if attempts:
                        attempt = attempts[-1]
                        result["reported_model"] = attempt.get("reported_model")
                        result["runner_failure_reason"] = attempt.get("termination_reason")
                        progress_path = capture_root / str(attempt.get("progress") or "")
                        if progress_path.is_file():
                            result["progress"] = json.loads(progress_path.read_text())
                        result["capture_receipt"] = str(receipt_path)
        if result.get("runner_failure_reason") == "hard_budget_exhausted":
            result["timed_out"] = True
        if plan.backend == "opencode" and not proc["timed_out"]:
            if proc["exit_code"] == 15:
                result["runner_failure_reason"] = "response_token_limit"
            elif proc["exit_code"] == 124:
                result.update(runner_failure_reason="hard_budget_exhausted", timed_out=True)
            elif proc["exit_code"] == 125:
                result["runner_failure_reason"] = "attempt_budget_exhausted"
        # The Claude runner rejects a lane that loaded the operator's memory (exit 78). That is a
        # configuration fault of this machine, not a backend outage and not review content.
        if not result.get("success") and "claude lane rejected" in proc.get("stderr", "").lower():
            result["runner_failure_reason"] = "not_hermetic"
        if not result.get("success") and not result.get("runner_failure_reason"):
            diagnostics = proc.get("stderr", "").lower()
            if "deterministic error" in diagnostics:
                result["runner_failure_reason"] = (
                    "deterministic_quota" if any(x in diagnostics for x in ("quota", "usage limit", "out of usage")) else
                    "deterministic_permission" if any(x in diagnostics for x in ("permission", "auto-rejecting", "forbidden")) else
                    "deterministic_auth" if any(x in diagnostics for x in ("api key", "unauthorized", "not eligible", "location")) else
                    "deterministic_usage")
            elif "no assistant content found" in diagnostics:
                result["runner_failure_reason"] = "incomplete_output"
            elif "unsupported assistant content shape" in diagnostics:
                result["runner_failure_reason"] = "unsupported_output"
            elif any(x in diagnostics for x in ("connection reset", "fetch failed", "connection refused")):
                result["runner_failure_reason"] = "transient_transport"
        if gemini_review_profile is not None:
            result["gemini_review_profile"] = gemini_review_profile
        event: dict[str, Any] = {
            "ts": _utc_now(),
            "event": f"agent_{plan.index}_end",
            "index": plan.index,
            "backend": plan.backend,
            "model": plan.requested_model,
            "exit_code": proc["exit_code"],
            "timed_out": result["timed_out"],
        }
        if trace_phase is not None:
            event["phase"] = trace_phase
        if proc["stdout"]:
            event["stdout_preview"] = proc["stdout"][:800]
        if proc["stderr"]:
            event["stderr_preview"] = proc["stderr"][:800]
        _append_jsonl(trace_path, event)
        return result
    except Exception as exc:
        error_event: dict[str, Any] = {
            "ts": _utc_now(),
            "event": f"agent_{plan.index}_error",
            "index": plan.index,
            "backend": plan.backend,
            "model": plan.requested_model,
            "error": str(exc),
        }
        if trace_phase is not None:
            error_event["phase"] = trace_phase
        _append_jsonl(trace_path, error_event)
        return {
            "index": plan.index,
            "backend": plan.backend,
            "model": plan.requested_model,
            "runner_model": plan.runner_model,
            "exit_code": 2,
            "success": False,
            "error": str(exc),
            "out": str(out_path),
            "seat_budget": budget.snapshot(),
        }


def _default_output_path(*, plan: AgentPlan, out_dir: Path, output_prefix: str) -> Path:
    return out_dir / f"{output_prefix}_{plan.index + 1}_{_model_slug(plan.requested_model)}.txt"


def _effective_output_path(
    *,
    plan: AgentPlan,
    out_dir: Path,
    output_prefix: str,
    output_overrides: dict[str, Path],
) -> Path:
    return output_overrides.get(plan.backend, _default_output_path(plan=plan, out_dir=out_dir, output_prefix=output_prefix))


def _effective_system_path(
    *,
    backend: str,
    default_system: Path,
    system_overrides: dict[str, Optional[Path]],
) -> Optional[Path]:
    return system_overrides.get(backend, default_system)


def _effective_prompt_path(
    *,
    backend: str,
    default_prompt: Path,
    prompt_overrides: dict[str, Path],
) -> Path:
    return prompt_overrides.get(backend, default_prompt)


# --- Two-phase review protocol (opt-in via --two-phase) ---
#
# Phase 1 sends the scope packet only (no diff) and requires a declared-review-
# criteria commitment; phase 2 sends the full packet plus the reviewer's own
# phase-1 criteria block, verbatim. Conformance of phase-2 BLOCKING findings to
# the phase-1 commitment is machine-checked after the run (informational, same
# handling as the single-phase review-contract check).

_TWO_PHASE_DIR_NAME = "two_phase"

_TWO_PHASE_PHASE1_INSTRUCTIONS = """\
=== TWO-PHASE REVIEW - PHASE 1: CRITERIA COMMITMENT ===

You are one reviewer in a two-phase review protocol. In this phase you see ONLY
the change scope below (title, intent, changed-file list). The diff is
deliberately withheld until phase 2.

Declare, in advance, the review criteria you commit to applying when you later
see the diff. Output exactly one block delimited by these two sentinel lines,
each alone on its own line:

<review_criteria>
{
  "categories": [
    {"name": "<short category id>", "blocking_criteria": "<one sentence: what makes a finding BLOCKING in this category>"}
  ],
  "severity_scale": "<one sentence binding your categories to the canonical BLOCKING/HIGH/LOW ladder — name all three levels>"
}
</review_criteria>

Rules:
- "categories" must be a non-empty array; every entry needs a non-empty "name"
  and a non-empty "blocking_criteria".
- "severity_scale" must be a non-empty sentence that binds to the canonical
  BLOCKING/HIGH/LOW ladder by naming all three levels (a private scale is
  rejected).
- Base the categories on the declared scope only. Do not guess diff content,
  do not review anything yet, and do not ask for the diff.
- Brief reasoning outside the block is fine; the content between the two
  sentinel lines must be a single valid JSON object.

=== CHANGE SCOPE (no diff) ===

"""

_TWO_PHASE_PHASE2_INSTRUCTIONS = """\
=== TWO-PHASE REVIEW - PHASE 2: REVIEW PER YOUR DECLARED CRITERIA ===

You previously committed to the review criteria below (your own phase-1
declaration, verbatim). Review the change packet against those criteria.

Rules:
- Tag every BLOCKING finding with one of your declared category names: in
  Markdown output start each bullet under "## Blockers" with "[<category>]";
  in JSON output prefix each "blocking_issues" string entry with "[<category>]"
  (or give the entry object a "category" field).
- If the diff reveals a problem class your declared criteria did not
  anticipate, you MAY add a category, but you MUST declare the revision
  explicitly in the review body (after the verdict line): in Markdown output
  add a line "CRITERIA_REVISION: <category>: <one-line reason>"; in JSON
  output add "criteria_revisions": [{"category": "...", "reason": "..."}].
- A BLOCKING finding whose category is neither declared in phase 1 nor covered
  by a criteria revision declaration fails the machine conformance check.
- Do not weaken or reinterpret your phase-1 blocking criteria.

"""

_TWO_PHASE_CRITERIA_HEADER = "=== YOUR PHASE-1 DECLARED REVIEW CRITERIA (verbatim) ===\n\n"
_TWO_PHASE_CRITERIA_FOOTER = "\n\n=== END OF DECLARED CRITERIA ===\n\n=== REVIEW PACKET ===\n\n"


def _phase1_output_path(final_out: Path) -> Path:
    return final_out.with_name(f"{final_out.stem}.phase1{final_out.suffix or '.txt'}")


def _run_two_phase_one(
    *,
    plan: AgentPlan,
    out_dir: Path,
    output_prefix: str,
    system: Optional[Path],
    prompt: Path,
    trace_path: Path,
    opencode_agent: Optional[str],
    opencode_variant: Optional[str],
    backend_tool_modes: dict[str, str],
    review_workspace_dir: Path,
    gemini_cli_home: Optional[str],
    gemini_review_profile: Optional[dict[str, Any]],
    timeout_secs: int,
    output_path: Optional[Path] = None,
    scope_prompt: Path,
    seat_budget: Optional[SeatBudget] = None,
    panel_inputs: Optional[PanelInputs] = None,
) -> dict[str, Any]:
    """Run one reviewer through the two-phase commit-then-review protocol.

    Phase 1 (scope packet, no diff) must yield a declared-review-criteria block;
    phase 2 (full packet + that block verbatim) writes the final output at the
    same path a single-phase run would use. Phase-1 failures skip phase 2 and
    mark the agent failed via ``two_phase.failure``.
    """
    final_out = output_path or _default_output_path(plan=plan, out_dir=out_dir, output_prefix=output_prefix)
    phase1_out = _phase1_output_path(final_out)
    slug = _model_slug(plan.requested_model)
    stage_dir = out_dir / _TWO_PHASE_DIR_NAME
    phase1_prompt_path = stage_dir / f"phase1_prompt_agent_{plan.index + 1}_{slug}.md"
    phase2_prompt_path = stage_dir / f"phase2_prompt_agent_{plan.index + 1}_{slug}.md"

    info: dict[str, Any] = {
        "enabled": True,
        "phase1_prompt": str(phase1_prompt_path),
        "phase1_out": str(phase1_out),
        "phase2_prompt": None,
        "phase1_exit_code": None,
        "phase1_timed_out": False,
        "criteria_ok": None,
        "criteria_errors": [],
        "declared_categories": [],
        "conformance_ok": None,
        "conformance_errors": [],
        "failure": None,
    }

    common: dict[str, Any] = dict(
        plan=plan,
        out_dir=out_dir,
        output_prefix=output_prefix,
        system=system,
        trace_path=trace_path,
        opencode_agent=opencode_agent,
        opencode_variant=opencode_variant,
        backend_tool_modes=backend_tool_modes,
        review_workspace_dir=review_workspace_dir,
        gemini_cli_home=gemini_cli_home,
        gemini_review_profile=gemini_review_profile,
        timeout_secs=timeout_secs,
        seat_budget=seat_budget or SeatBudget(_DEFAULT_MAX_ATTEMPTS, timeout_secs),
    )

    def _phase_failure(base: dict[str, Any], failure: str) -> dict[str, Any]:
        if base.get("runner_failure_reason") in _OUTPUT_FAILURES:
            failure = base["runner_failure_reason"]
        info["failure"] = base.get("budget_failure") or failure
        result = dict(base)
        result["out"] = str(final_out)
        result["success"] = False
        result["two_phase"] = info
        return result

    scope_text = scope_prompt.read_text(encoding="utf-8", errors="replace")
    _atomic_write_text(phase1_prompt_path, _TWO_PHASE_PHASE1_INSTRUCTIONS + scope_text)
    if panel_inputs is not None:
        panel_inputs.bind("phase1_prompt", phase1_prompt_path, index=plan.index)

    r1 = _run_one(prompt=phase1_prompt_path, output_path=phase1_out, trace_phase="phase1", **common)
    info["phase1_exit_code"] = r1.get("exit_code")
    info["phase1_timed_out"] = bool(r1.get("timed_out"))

    if not r1.get("success"):
        return _phase_failure(r1, "phase1_command_failed")
    if not _check_outputs(r1):
        return _phase_failure(r1, "output_changed")
    if _is_blank_file(phase1_out):
        return _phase_failure(r1, "phase1_empty_output")

    try:
        phase1_text = phase1_out.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        info.update(criteria_ok=False, criteria_errors=["criteria are not valid UTF-8"])
        return _phase_failure(r1, "phase1_criteria_invalid")
    criteria_block, criteria_obj, criteria_errors = extract_review_criteria_block(phase1_text)
    info["criteria_ok"] = len(criteria_errors) == 0
    info["criteria_errors"] = criteria_errors
    if criteria_obj is not None:
        info["declared_categories"] = declared_criteria_categories(criteria_obj)
    if criteria_errors or criteria_block is None:
        return _phase_failure(r1, "phase1_criteria_invalid")

    diff_text = prompt.read_text(encoding="utf-8", errors="replace")
    _atomic_write_text(
        phase2_prompt_path,
        _TWO_PHASE_PHASE2_INSTRUCTIONS
        + _TWO_PHASE_CRITERIA_HEADER
        + criteria_block.strip("\n")
        + _TWO_PHASE_CRITERIA_FOOTER
        + diff_text,
    )
    info["phase2_prompt"] = str(phase2_prompt_path)
    if panel_inputs is not None:
        panel_inputs.bind("phase1_criteria", phase1_out, index=plan.index)
        panel_inputs.bind("phase2_prompt", phase2_prompt_path, index=plan.index)

    r2 = _run_one(prompt=phase2_prompt_path, output_path=final_out, trace_phase="phase2", **common)
    r2["output_sha256"] = {**r1.get("output_sha256", {}), **r2.get("output_sha256", {})}
    r2["observed_sessions"] = r1.get("observed_sessions", []) + r2.get("observed_sessions", [])
    r2["two_phase"] = info
    return r2


def _finalize_two_phase_result(result: dict[str, Any], *, trace_path: Path) -> None:
    """Post-process one two-phase agent result (after _postprocess_result).

    Phase-1 failures override the generic failure_reason; successful runs get
    the phase-2 conformance check. Conformance failures are informational only
    (recorded in meta, never a fallback trigger), mirroring the single-phase
    review-contract check.
    """
    info = result.get("two_phase")
    if not isinstance(info, dict):
        return
    failure = info.get("failure")
    if failure:
        result["failure_reason"] = failure
        result["failure_class"] = _classify_failure(str(failure))
        result["success"] = False
    elif result.get("success"):
        phase1_path = Path(str(info.get("phase1_out", "")))
        phase2_path = Path(str(result.get("out", "")))
        try:
            phase1_text = phase1_path.read_text(encoding="utf-8")
            phase2_text = phase2_path.read_text(encoding="utf-8")
        except Exception as exc:
            info["conformance_ok"] = False
            info["conformance_errors"] = [f"failed to read phase outputs: {exc}"]
        else:
            if _execution_backend(result) == "gemini":
                phase2_text = sanitize_gemini_text(phase2_text)
            conformance_errors = check_two_phase_conformance(phase1_text, phase2_text)
            info["conformance_ok"] = len(conformance_errors) == 0
            info["conformance_errors"] = conformance_errors
    _append_jsonl(
        trace_path,
        {
            "ts": _utc_now(),
            "event": f"agent_{result.get('index')}_two_phase",
            "index": result.get("index"),
            "criteria_ok": info.get("criteria_ok"),
            "criteria_errors": info.get("criteria_errors"),
            "conformance_ok": info.get("conformance_ok"),
            "conformance_errors": info.get("conformance_errors"),
            "failure": info.get("failure"),
        },
    )


# --- Failure classification (infrastructure vs content) ---
#
# An INFRASTRUCTURE failure means the backend never delivered reviewable
# content: the CLI timed out, crashed (nonzero exit), or exited 0 with an empty
# output file — including a failed/empty phase-1 call in the two-phase
# protocol. These are retry/outage signals. A CONTENT failure means the backend
# answered but the answer failed a protocol check (e.g. an unparseable phase-1
# criteria block); re-running is a judgment call, not an outage signal. The
# distinction keeps a degraded run legible as "backend down", never mistaken
# for review disagreement (same pattern as derivation-verify's backend
# availability tracker).
_INFRASTRUCTURE_FAILURE_REASONS = {
    "timeout",
    "empty_output",
    "phase1_command_failed",
    "phase1_empty_output",
    "attempt_budget_exhausted",
    "deadline_exhausted",
}


def _classify_failure(failure_reason: Optional[str]) -> Optional[str]:
    if failure_reason is None:
        return None
    reason = str(failure_reason)
    if reason in {"not_hermetic", "output_collision"}:
        return "configuration"
    if reason == "output_changed":
        return "integrity"
    if reason == "response_token_limit":
        return "capacity"
    if reason in _INFRASTRUCTURE_FAILURE_REASONS or reason.startswith(("exit_code_", "deterministic_")) or reason in {
        "hard_budget_exhausted", "confirmed_inactivity", "user_cancelled", "transient_transport"
    }:
        return "infrastructure"
    # Everything else — e.g. phase1_criteria_invalid, and any unknown future
    # reason — is "content": misreading a disagreement as an outage would hide
    # review signal, which is the worse error.
    return "content"


def _unavailable_backend_summary(results: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Requested model specs whose every run this invocation failed at the
    infrastructure level (timeout / crash exit / empty output).

    A fallback-recovered run counts by its ORIGINAL failure (``fallback_reason``):
    the requested backend was still unreachable even if another backend covered
    for it. Specs listed here describe a backend outage, not review content."""
    reasons_by_spec: dict[str, list[Optional[str]]] = {}
    for r in results:
        requested = r.get("requested") if isinstance(r.get("requested"), dict) else {}
        spec = str(requested.get("model") or r.get("model") or "")
        if not spec:
            continue
        if r.get("variant") == "fallback":
            original_reason = r.get("fallback_reason")
        else:
            original_reason = r.get("failure_reason")
        reasons_by_spec.setdefault(spec, []).append(
            str(original_reason) if original_reason is not None else None
        )
    summary: list[dict[str, Any]] = []
    for spec in sorted(reasons_by_spec):
        reasons = reasons_by_spec[spec]
        if reasons and all(_classify_failure(reason) == "infrastructure" for reason in reasons):
            summary.append(
                {
                    "spec": spec,
                    "runs": len(reasons),
                    "failure_reasons": sorted({str(reason) for reason in reasons}),
                }
            )
    return summary


def _postprocess_result(
    result: dict[str, Any],
    *,
    check_review_contract: bool,
) -> dict[str, Any]:
    out_path = Path(str(result.get("out", "")))
    backend = str(result.get("resolved", {}).get("backend") or result.get("backend") or "")

    if not _check_outputs(result):
        return result
    command_success = bool(result.get("command_success", result.get("success", False)))
    # A failed launch has no observed final report. A file at that path may
    # belong to a different seat or contain a partial answer from this one.
    delivered = command_success and result.get("runner_failure_reason") not in _OUTPUT_FAILURES
    # Keep the exact observed output immutable. Normalization is an in-memory
    # contract view; result['out'] continues to identify the original report.
    try:
        view = out_path.read_text(encoding="utf-8") if delivered and out_path.is_file() else None
        unreadable = f"missing file: {out_path}" if delivered else "runner did not deliver a report"
    except UnicodeDecodeError:
        view = None
        unreadable = "review is not valid UTF-8"
    if check_review_contract and view is not None:
        view = sanitize_gemini_text(view) if backend == "gemini" else sanitize_contract_text(view)

    blank_output = _is_blank_file(out_path) if delivered else None
    result["blank_output"] = blank_output
    result["verdict"], errors = parse_review_report(view) if view is not None else (None, [unreadable])

    contract_ok: Optional[bool] = None
    contract_errors: list[str] = []
    if check_review_contract:
        contract_errors = errors
        contract_ok = len(contract_errors) == 0
    result["contract_ok"] = contract_ok
    if contract_errors:
        result["contract_errors"] = contract_errors
    elif "contract_errors" in result:
        result.pop("contract_errors", None)
    # An explicit label alone does not resolve an incomplete delivery.
    if contract_ok is False and view and not blank_output:
        result["contract_remedy"] = (
            "inspect the original and contract_errors. Withhold credit until the reviewer "
            "resolves missing evidence or contradictions. Request targeted clarification "
            "from the same model within budget if needed."
        )
    else:
        result.pop("contract_remedy", None)

    failure_reason: Optional[str] = None
    if result.get("budget_failure"):
        failure_reason = str(result["budget_failure"])
    elif bool(result.get("timed_out")):
        failure_reason = "hard_budget_exhausted"
    elif result.get("runner_failure_reason"):
        failure_reason = str(result["runner_failure_reason"])
    elif not command_success:
        failure_reason = f"exit_code_{result.get('exit_code', 'unknown')}"
    elif blank_output:
        failure_reason = "empty_output"
    # NOTE: contract_fail is informational only — does NOT trigger fallback.
    # The delivery status is distinct from review eligibility.

    result["failure_reason"] = failure_reason
    result["failure_class"] = _classify_failure(failure_reason)
    result["success"] = failure_reason is None
    return result


def _requested_backend(result: dict[str, Any]) -> str:
    req = result.get("requested")
    backend = req.get("backend") if isinstance(req, dict) else result.get("backend")
    return str(backend or "")


def _dual_review_summary(results: list[dict[str, Any]], roster: dict[str, Any] | None = None) -> Optional[dict[str, Any]]:
    """Two-reviewer diversity summary over the first two reviewers (by index)
    whose REQUESTED backends differ — any backend pair counts, not a fixed
    seat assignment. Diversity degrades when the RESOLVED backends coincide
    (e.g. one reviewer fell back onto the other's backend)."""
    reviewer_a: Optional[dict[str, Any]] = None
    reviewer_b: Optional[dict[str, Any]] = None
    for r in results:
        if reviewer_a is None:
            reviewer_a = r
            continue
        if _requested_backend(r) != _requested_backend(reviewer_a):
            reviewer_b = r
            break
    if reviewer_a is None or reviewer_b is None:
        return None

    a_resolved = reviewer_a.get("resolved", {}) if isinstance(reviewer_a.get("resolved"), dict) else {}
    b_resolved = reviewer_b.get("resolved", {}) if isinstance(reviewer_b.get("resolved"), dict) else {}
    a_family = _resolved_family(reviewer_a, roster)
    b_family = _resolved_family(reviewer_b, roster)
    diversity = ("unknown" if "unknown" in (a_family, b_family) else
                 "degraded" if a_family == b_family else "ok")
    route_diversity = "degraded" if a_resolved.get("backend") == b_resolved.get("backend") else "ok"

    return {
        "reviewer_a": {
            "requested": reviewer_a.get("requested"),
            "resolved": a_resolved,
            "variant": reviewer_a.get("variant"),
            "fallback_reason": reviewer_a.get("fallback_reason"),
        },
        "reviewer_b": {
            "requested": reviewer_b.get("requested"),
            "resolved": b_resolved,
            "variant": reviewer_b.get("variant"),
            "fallback_reason": reviewer_b.get("fallback_reason"),
        },
        "diversity": diversity,
        "route_diversity": route_diversity,
    }



# --- Third-party agents file (family -> runner -> model-string mapping) ---
#
# Single update point for which model families exist on this machine, which
# execution route serves each family, and which model string each route takes.
# Schema, discovery order, and degradation semantics: docs/AGENTS_FILE.md.
# Deliberately self-contained (no shared parser library); the checked-in
# template docs/examples/agents.example.json is the shared parsing fixture
# that keeps this parser aligned with derivation-verify's.

_AGENTS_FILENAME = "agents.json"
_AGENTS_RUNNERS = {"native", "codex", "opencode", "kimi", "gemini", "claude-cli"}
# Runner label -> this launcher's backend name. `native` maps to no backend:
# the host runs its own family in-process, never through a CLI launcher.
_AGENTS_RUNNER_BACKEND = {
    "codex": "codex",
    "opencode": "opencode",
    "kimi": "kimi",
    "gemini": "gemini",
    "claude-cli": "claude",
}
_AGENTS_RUNNER_BINARY = {
    "codex": "codex",
    "opencode": "opencode",
    "kimi": "kimi",
    "gemini": "gemini",
    "claude-cli": "claude",
}
_FAMILY_SPEC_PREFIX = "family:"


def _validate_agents_roster(obj: Any, *, source: Any) -> dict[str, Any]:
    if not isinstance(obj, dict):
        raise ValueError(f"{source}: agents file root must be a JSON object")
    # Unknown keys at any level are rejected, matching the other two
    # self-contained parsers of this contract (derivation-verify,
    # idea-pairwise-match): a misspelled field would otherwise be silently
    # treated as absent and change the run's semantics. Top-level "_notes"
    # is the one sanctioned comment carrier.
    unknown_top = sorted(set(obj) - {"version", "families", "policy", "_notes"})
    if unknown_top:
        raise ValueError(
            f"{source}: unknown top-level keys: {', '.join(unknown_top)} "
            "(expected only: version, families, policy, _notes)"
        )
    version = obj.get("version")
    if not isinstance(version, int) or isinstance(version, bool) or version != 1:
        raise ValueError(f"{source}: unsupported agents file version: {version!r} (expected the integer 1)")
    families = obj.get("families")
    if not isinstance(families, dict):
        raise ValueError(f"{source}: 'families' must be a JSON object")
    # One non-opencode CLI runner serves ONE model family (opencode is a multi-provider
    # gateway and may serve several). Two families on one dedicated runner, or two
    # families declaring the same (runner, model string), would make family attribution
    # ambiguous and could count one physical family twice in a cross-family gate — that
    # is a configuration contradiction, rejected here rather than guessed at later.
    runner_owner: dict[str, str] = {}
    seen_models: dict[tuple[str, str], str] = {}
    for name, fam in families.items():
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"{source}: family names must be non-empty strings")
        if name != name.strip().lower():
            # Family names travel through case-normalized channels (family: specs,
            # native family tags); a non-lowercase name would compare unequal to its
            # own normalized form and could label one physical family two ways.
            raise ValueError(f"{source}: family names must be lowercase: {name!r}")
        if not isinstance(fam, dict):
            raise ValueError(f"{source}: family {name!r} must be a JSON object")
        unknown_fam = sorted(set(fam) - {"runner", "models", "available", "notes"})
        if unknown_fam:
            raise ValueError(
                f"{source}: family {name!r} has unknown keys: {', '.join(unknown_fam)} "
                "(expected only: runner, models, available, notes)"
            )
        runner = fam.get("runner")
        if runner not in _AGENTS_RUNNERS:
            raise ValueError(
                f"{source}: family {name!r} has unknown runner {runner!r} "
                f"(expected one of: {', '.join(sorted(_AGENTS_RUNNERS))})"
            )
        if runner not in ("native", "opencode"):
            other = runner_owner.get(runner)
            if other is not None:
                raise ValueError(
                    f"{source}: families {other!r} and {name!r} both declare runner {runner!r}: "
                    "one dedicated execution route is one model family; merge them into one "
                    "family with multiple model tiers"
                )
            runner_owner[runner] = name
        models = fam.get("models", {})
        if not isinstance(models, dict):
            raise ValueError(f"{source}: family {name!r} 'models' must be a JSON object")
        for tier, value in models.items():
            if not isinstance(tier, str) or not tier.strip() or not isinstance(value, str) or not value.strip():
                raise ValueError(
                    f"{source}: family {name!r} model tiers must map non-empty strings to non-empty strings"
                )
            key = (str(runner), value.strip())
            other = seen_models.get(key)
            if other is not None and other != name:
                raise ValueError(
                    f"{source}: families {other!r} and {name!r} both declare model {value!r} "
                    f"on runner {runner!r}: one model string is one family"
                )
            seen_models[key] = name
        if "available" in fam and not isinstance(fam["available"], bool):
            raise ValueError(f"{source}: family {name!r} 'available' must be a boolean")
        if "notes" in fam and not isinstance(fam["notes"], str):
            raise ValueError(f"{source}: family {name!r} 'notes' must be a string")
    if "policy" in obj and not isinstance(obj["policy"], dict):
        raise ValueError(f"{source}: 'policy' must be a JSON object")
    policy = obj.get("policy") or {}
    unknown_policy = sorted(set(policy) - {"cross_family_minimum", "when_below_minimum"})
    if unknown_policy:
        raise ValueError(
            f"{source}: policy has unknown keys: {', '.join(unknown_policy)} "
            "(expected only: cross_family_minimum, when_below_minimum)"
        )
    minimum = policy.get("cross_family_minimum", 3)
    if isinstance(minimum, bool) or not isinstance(minimum, int) or minimum < 1:
        raise ValueError(f"{source}: policy.cross_family_minimum must be a positive integer")
    when_below = policy.get("when_below_minimum", "native_subagents")
    if when_below != "native_subagents":
        raise ValueError(
            f"{source}: policy.when_below_minimum must be \"native_subagents\" "
            "(the only value defined by schema version 1)"
        )
    return obj


def _find_agents_file(start: Path | None = None) -> tuple[Path | None, str]:
    """Identity and authorization remain active when optional review settings are off."""
    cur = (start or Path.cwd()).resolve()
    while True:
        if (cur / ".git").exists() or (cur / ".nullius/HARNESS").exists() or (cur / ".nullius/agents.json").is_file():
            candidate = cur / ".nullius" / _AGENTS_FILENAME
            if candidate.is_file():
                return candidate, "project"
            break
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    user_candidate = Path.home() / ".nullius" / _AGENTS_FILENAME
    if user_candidate.is_file():
        return user_candidate, "user"
    return None, "none"


def _unique_config_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError(f"duplicate configuration key {key!r}")
        obj[key] = value
    return obj


def _load_agents_file(explicit: str | None, *, start: Path | None = None) -> tuple[dict[str, Any] | None, str, Path | None]:
    """Load the agents file. Returns (roster or None, source, path or None).

    A missing file (no explicit path, nothing discovered) is the pure-native
    configuration and never an error. An explicit path that does not exist, or
    any file that fails to parse or validate, IS an input error: the run stops
    rather than silently continuing without the declared configuration."""
    if explicit:
        p = Path(explicit).expanduser().resolve()
        if not p.is_file():
            raise FileNotFoundError(f"--agents-file not found: {p}")
        roster = _validate_agents_roster(json.loads(p.read_text(encoding="utf-8"), object_pairs_hook=_unique_config_keys), source=p)
        return roster, "explicit", p
    found, source = _find_agents_file(start)
    if found is None:
        return None, "none", None
    roster = _validate_agents_roster(json.loads(found.read_text(encoding="utf-8"), object_pairs_hook=_unique_config_keys), source=found)
    return roster, source, found


def _resolve_family_spec(spec: str, roster: dict[str, Any] | None) -> str:
    """Resolve a family:<name>[:<tier>] spec into an explicit model spec via the
    agents file. Every failure is an explicit input error; a family spec is never
    silently reinterpreted, and an unusable family is never substituted."""
    body = spec[len(_FAMILY_SPEC_PREFIX):].strip()
    name, _, tier = body.partition(":")
    # Family names are lowercase by schema; normalize the request the same way.
    name = name.strip().lower()
    tier = tier.strip() or "default"
    if not name:
        raise ValueError(f"empty family spec: {spec!r}")
    if not roster:
        raise ValueError(
            f"model spec {spec!r} needs an agents file and none was found "
            "(pass --agents-file or create .nullius/agents.json; see docs/AGENTS_FILE.md)"
        )
    families = roster.get("families") or {}
    fam = families.get(name)
    if not isinstance(fam, dict):
        raise ValueError(
            f"agents file has no family {name!r} (declared: {', '.join(sorted(families)) or 'none'})"
        )
    if fam.get("available") is False:
        notes = str(fam.get("notes") or "").strip()
        raise ValueError(
            f"family {name!r} is declared unavailable in the agents file"
            + (f" ({notes})" if notes else "")
        )
    runner = str(fam.get("runner") or "")
    if runner == "native":
        raise ValueError(
            f"family {name!r} is declared native: it runs as the host's own subagents, "
            "not through this launcher"
        )
    if not _agents_runner_available(runner):
        raise ValueError(
            f"family {name!r} is declared available but its runner executable is not present "
            f"on this machine (runner {runner!r}); the family is honestly absent, never substituted"
        )
    models = fam.get("models") or {}
    model = models.get(tier)
    if not isinstance(model, str) or not model.strip():
        raise ValueError(
            f"family {name!r} has no model tier {tier!r} "
            f"(declared tiers: {', '.join(sorted(models)) or 'none'})"
        )
    model = model.strip()
    backend = _AGENTS_RUNNER_BACKEND[runner]
    if backend == "opencode":
        # OpenCode model strings already carry their provider/model prefix. A provider
        # segment that collides with a reserved launcher prefix would make _classify_model
        # re-route the agent to a DIFFERENT runner than the file declares — reject the
        # collision instead of silently overriding the declared runner.
        head = model.split("/", 1)[0].strip().lower()
        if head in ("claude", "codex", "gemini", "kimi") or model.lower().startswith(_FAMILY_SPEC_PREFIX):
            raise ValueError(
                f"family {name!r} declares opencode model {model!r} whose leading segment "
                "collides with a reserved launcher prefix (claude/, codex/, gemini/, kimi/, family:)"
            )
        return model
    return f"{backend}/{model}"


def _roster_family(backend: str, model: str, roster: dict[str, Any] | None) -> str:
    """Exact configured identity evidence only; route/provider/alias guesses
    cannot establish a model family. An agents file is a declaration, not a
    provider attestation. Keep unmatched and ambiguous identities unknown."""
    if not roster or not model:
        return "unknown"
    def normalize(value: str) -> str:
        value = value.strip()
        return value.split("/", 1)[1] if backend != "opencode" and value.startswith(backend + "/") else value
    m = normalize(model)
    hits = []
    for name, fam in (roster.get("families") or {}).items():
        if _AGENTS_RUNNER_BACKEND.get(str(fam.get("runner") or "")) != backend:
            continue
        if m in {normalize(str(v)) for v in (fam.get("models") or {}).values()}:
            hits.append(name)
    return hits[0] if len(hits) == 1 else "unknown"


def authorize_model(spec: str, *, start: Path | None = None, agents_file: str | None = None,
                    host_family: str | None = None) -> str:
    """Resolve one destination and enforce restrictions from every applicable file.

    Conservative matches only *deny* a route. They never grant family credit.
    """
    spec = spec.strip()
    if not spec or "," in spec:
        raise ValueError("expected one nonempty model spec")
    roster, _, selected = _load_agents_file(agents_file, start=start)
    layers = [roster] if roster else []
    discovered, _ = _find_agents_file(start)
    for path in {discovered, Path.home() / ".nullius" / _AGENTS_FILENAME}:
        if path and path != selected and path.is_file():
            layers.append(_load_agents_file(str(path))[0])
    selector = spec.startswith(_FAMILY_SPEC_PREFIX)
    resolved = _resolve_family_spec(spec, roster) if selector else spec
    if "," in resolved:
        raise ValueError("a family tier must select exactly one model")
    backend, model = _classify_model(resolved)
    host = (host_family or "").strip().lower()
    blocked = {name for layer in layers for name, fam in layer["families"].items()
               if fam.get("available") is False}
    names = {backend}
    if selector:
        names.add(spec.split(":")[1].strip().lower())
    parts = (model or "").lower().split("/")
    for layer in layers:
        for name, fam in layer["families"].items():
            route = _AGENTS_RUNNER_BACKEND.get(fam["runner"])
            configured = {v.strip().lower() for v in fam.get("models", {}).values()}
            # A dedicated runner cannot serve several independent families.
            if ((route == backend and backend != "opencode")
                    or resolved.lower() in configured
                    or (model and model.lower() in configured)
                    or any(v.rsplit("/", 1)[-1] == parts[-1] for v in configured)):
                names.add(name)
    for label in blocked | ({host} if host else set()):
        if any(re.match(re.escape(label) + r"(?:$|[-_.:])", part) for part in parts):
            names.add(label)
    if blocked & names:
        raise ValueError(f"model {spec!r} routes to an unavailable family: {sorted(blocked & names)}")
    if host in names:
        raise ValueError(f"model {spec!r} matches the declared host family {host!r}")
    return resolved


def _agents_runner_available(runner: str) -> bool:
    if runner == "native":
        return True
    binary = _AGENTS_RUNNER_BINARY.get(runner)
    return bool(binary and shutil.which(binary))


def _usable_families(roster: dict[str, Any]) -> list[str]:
    """Families that count as usable on this machine: declared available
    (`available` absent or true) AND the runner's executable actually exists
    (`native` always passes). Everything else is honestly absent."""
    out: list[str] = []
    for name in sorted(roster.get("families") or {}):
        fam = roster["families"][name]
        if not isinstance(fam, dict) or fam.get("available") is False:
            continue
        if _agents_runner_available(str(fam.get("runner") or "")):
            out.append(name)
    return out


def _execution_backend(result: dict[str, Any]) -> str:
    """Backend that actually ran the lane: the post-fallback resolved backend
    when present, the requested backend otherwise. Independence, tool-mode,
    and family decisions must use this, never the requested backend — a lane
    recovered through fallback executed somewhere else."""
    resolved = result.get("resolved") if isinstance(result.get("resolved"), dict) else {}
    return str(resolved.get("backend") or result.get("backend") or "")


def _execution_model(result: dict[str, Any]) -> str:
    """Model that actually ran, from the resolved record. A fallback that used
    a backend's default model records ``model: None`` — that stays empty here:
    substituting the originally REQUESTED model would attribute the execution
    to the requested family (a lane that ran elsewhere masquerading as its
    original family). Only results with no resolved record at all fall back
    to the requested model field."""
    resolved = result.get("resolved") if isinstance(result.get("resolved"), dict) else None
    if resolved is not None:
        return str(resolved.get("model") or "")
    return str(result.get("model") or "")


def _resolved_family(result: dict[str, Any], roster: dict[str, Any] | None) -> str:
    return _roster_family(_execution_backend(result),
                          str(result.get("reported_model") or _execution_model(result)), roster)


def _lane_exclusion_reason(
    result: dict[str, Any],
    backend_tool_modes: dict[str, str] | None,
    contaminated_indices: set[int] | None,
) -> Optional[str]:
    """Single eligibility decision for independence / comparison / convergence
    credit, computed from the lane's EXECUTION backend (post-fallback) and the
    dispatcher's explicit contamination marks. Returns the exclusion reason, or
    None for an eligible lane.

    Read-only source access is NOT an exclusion: source-grounded review
    requires reading the real code, and a read-only browsing lane keeps full
    independence credit. What excludes a lane:
    - the dispatcher marked the lane --contaminated (ambient context carried
      another workstream's conclusions): AMBIENT_CONTEXT_CONTAMINATED;
    - the resolved record has no execution model (a fallback that ran on a
      backend's default): family unattested, ``model_unattributed``;
    - the resolved tool mode is ``workspace`` (writable working copy —
      discovery-grade, violates the reviewer read-only rule).
    Sealed derivation requires an enforced boundary around frozen inputs,
    including any verified upstream dependencies. A tool-mode label alone
    cannot establish what was visible to the reviewer.
    """
    if result.get("input_freshness", "FRESH") != "FRESH":
        return "input_freshness:" + str(result["input_freshness"])
    if result.get("contract_ok") is False:
        return "contract_invalid"
    if result.get("partial"):
        return "partial_output"
    if result.get("input_truncated"):
        return "truncated_input"
    if contaminated_indices and int(result.get("index", -1)) in contaminated_indices:
        return "AMBIENT_CONTEXT_CONTAMINATED"
    resolved = result.get("resolved") if isinstance(result.get("resolved"), dict) else None
    if resolved is not None and not resolved.get("model") and result.get("variant") == "fallback":
        # A fallback that ran on a backend's default model has no recorded
        # execution model: its family is unattested (on a multi-family
        # provider the backend label could pair with a real family into a
        # false cross-family claim). No credit without attestation — the
        # dispatcher regains credit by passing an explicit fallback model.
        return "model_unattributed"
    tool_mode = _recorded_tool_mode(_execution_backend(result), backend_tool_modes or {})
    if tool_mode == "workspace":
        return "tool_mode:workspace"
    return None


def _execution_spec(r: dict[str, Any]) -> str:
    backend = _execution_backend(r)
    model = _execution_model(r)
    if not model and r.get("variant") != "fallback":
        model = str(r.get("model") or "")  # diagnostic request label, never identity evidence
    return f"{backend}/{model}" if model and "/" not in model else (model or backend)


def _resolve_contaminated_selectors(
    selectors: list[str],
    *,
    plans: list["AgentPlan"],
    family_spec_by_index: dict[int, str],
    roster: dict[str, Any] | None,
) -> set[int]:
    """Resolve --contaminated selectors to lane indices BEFORE execution, and
    refuse the run when any selector matches nothing. A dispatcher-declared
    contamination that silently fails to bind would leave the lane counted as
    independent — the exact fail-open this flag exists to prevent — so an
    unmatched or misspelled selector is an input error, not a no-op.

    A selector matches a lane through any of: the model spec as given on the
    command line (including the ``family:<name>[:<tier>]`` form), the resolved
    model spec, the backend name, the resolved family name, or the
    ``backend/model`` composite.
    """
    lane_keys: dict[int, set[str]] = {}
    for plan in plans:
        model = plan.requested_model
        keys = {model, plan.backend}
        if model and "/" not in model:
            keys.add(f"{plan.backend}/{model}")
        raw_arg = family_spec_by_index.get(plan.index)
        if raw_arg is not None:
            keys.add(raw_arg)
        family = _roster_family(plan.backend, model, roster)
        if family != "unknown":
            keys.add(family)
        lane_keys[plan.index] = {k for k in keys if k}

    matched: set[int] = set()
    unmatched: list[str] = []
    for sel in selectors:
        hits = {i for i, keys in lane_keys.items() if sel in keys}
        if hits:
            matched |= hits
        else:
            unmatched.append(sel)
    if unmatched:
        available = "; ".join(
            f"lane {i}: {', '.join(sorted(lane_keys[i]))}" for i in sorted(lane_keys)
        )
        raise ValueError(
            "--contaminated selector(s) matched no lane: "
            + ", ".join(repr(s) for s in unmatched)
            + f". Accepted per-lane keys — {available}"
        )
    return matched


def _independence_summary(
    results: list[dict[str, Any]],
    roster: dict[str, Any] | None,
    backend_tool_modes: dict[str, str] | None = None,
    contaminated_indices: set[int] | None = None,
) -> dict[str, Any]:
    """Independence record for the run's outputs: which families actually
    produced output, at which independence level, and — when an agents file is
    in force — how that compares to the declared availability and the
    cross-family minimum. A degraded round must be visible as degraded; the
    launcher itself never blocks on this (falling back to the host's native
    subagent panel is the calling skill's move, per policy.when_below_minimum).

    Excluded lanes (see _lane_exclusion_reason) keep their outputs in the run,
    retained diagnostically, but earn zero independence credit — and the
    caller must also withhold comparison and convergence credit from them.
    """
    non_independent: list[dict[str, Any]] = []
    independent_families: set[str] = set()
    # Repeated attempts within one seat remain a single execution. No seat
    # sharing an observed session with another can count as independent.
    owners: dict[tuple[str, str], set[int]] = {}
    for seat, r in enumerate(results):
        for backend, session in r.get("observed_sessions", []):
            owners.setdefault((backend, session), set()).add(seat)
    reused = {seat for seats in owners.values() if len(seats) > 1 for seat in seats}
    for seat, r in enumerate(results):
        family = _resolved_family(r, roster)
        spec = _execution_spec(r)
        reason = ("not_completed" if not r.get("success") else
                  _lane_exclusion_reason(r, backend_tool_modes, contaminated_indices))
        if reason is None and seat in reused:
            reason = "shared_session"
        if reason is None and r.get("contract_ok") is not True:
            reason = "contract_unchecked"
        if reason is None and family == "unknown":
            reason = "family_unknown"
        r["family_evidence"] = {
            "family": family,
            "source": "roster_exact_model" if family != "unknown" else "unknown",
            "model": r.get("reported_model") or _execution_model(r) or None,
            "reported_by_cli": bool(r.get("reported_model")),
        }
        r["independence_evidence"] = {
            "model_family": r["family_evidence"],
            "session": ("shared" if seat in reused else
                        "no_observed_reuse" if r.get("observed_sessions") else "unobserved"),
            "tool_exposure": _recorded_tool_mode(_execution_backend(r), backend_tool_modes or {}),
            "input_framing": "contaminated" if contaminated_indices and int(r.get("index", -1)) in contaminated_indices else "not_machine_verified",
            "method": "not_machine_verified",
        }
        r["completed_eligible"] = reason is None
        if reason is not None:
            non_independent.append(
                {
                    "index": r.get("index"),
                    "family": family,
                    "spec": spec,
                    "reason": reason,
                }
            )
            continue
        independent_families.add(family)
    participating = sorted(independent_families)
    if len(participating) >= 2:
        level = "cross_family"
    elif len(participating) == 1:
        level = "single_family"
    else:
        level = "none"
    # The field set is identical on every path. Without an agents file the
    # declaration-relative fields are null — "nothing was declared", which is
    # different from an empty list ("everything declared participated").
    info: dict[str, Any] = {
        "level": level,
        "participating_families": participating,
        "completed_eligible_count": sum(bool(r.get("completed_eligible")) for r in results),
        "machine_below_minimum": None,
        "declared_available_families": None,
        "absent_families": None,
        "cross_family_minimum": None,
        "below_minimum": None,
        "when_below_minimum": None,
        "non_independent_lanes": non_independent,
    }
    if roster:
        declared = sorted(roster.get("families") or {})
        usable = _usable_families(roster)
        policy = roster.get("policy") or {}
        minimum = policy.get("cross_family_minimum", 3)
        info.update(
            {
                "declared_available_families": usable,
                "absent_families": [f for f in declared if f not in participating],
                "cross_family_minimum": int(minimum),
                "below_minimum": len(participating) < int(minimum),
                "machine_below_minimum": len(usable) < int(minimum),
                "when_below_minimum": str(policy.get("when_below_minimum", "native_subagents")),
            }
        )
    return info


_CONFIG_FILENAME = "review-swarm.json"

# Keys in the project config that map to simple CLI args (string/bool/number).
# list/dict-valued keys (backend_system, backend_prompt, backend_output) need special handling.
_CONFIG_SIMPLE_KEYS: dict[str, str] = {
    "models": "models",
    "model": "model",
    "agents": "agents",
    "output_prefix": "output_prefix",
    "fallback_mode": "fallback_mode",
    "fallback_order": "fallback_order",
    "fallback_target_backends": "fallback_target_backends",
    "fallback_codex_model": "fallback_codex_model",
    "fallback_claude_model": "fallback_claude_model",
    "check_review_contract": "check_review_contract",
    "check_convergence": "check_convergence",
    "convergence_threshold": "convergence_threshold",
    "max_prompt_bytes": "max_prompt_bytes",
    "max_prompt_chars": "max_prompt_chars",
    "max_prompt_overflow": "max_prompt_overflow",
    "gemini_cli_home": "gemini_cli_home",
    "timeout_secs": "timeout_secs",
    "max_attempts": "max_attempts",
    # NOTE: two_phase / scope_prompt are deliberately NOT config-mergeable.
    # The two-phase protocol is a per-invocation, explicit CLI opt-in; a
    # project config must never silently flip a default run into two-phase
    # (or break plain runs via a dangling scope_prompt).
}


def _find_project_config(start: Path | None = None) -> Path | None:
    """Find review-swarm.json by walking up from *start* (default: CWD)
    to find the nearest managed project or git root, then checking:
      1. .nullius/review-swarm.json  (research project managed by nullius)
    Disabled when REVIEW_SWARM_NO_AUTO_CONFIG=1 (e.g. in tests)."""
    if os.environ.get("REVIEW_SWARM_NO_AUTO_CONFIG"):
        return None
    cur = (start or Path.cwd()).resolve()
    while True:
        if (cur / ".git").exists() or (cur / ".nullius").is_dir():
            candidate = cur / ".nullius" / _CONFIG_FILENAME
            if os.path.lexists(candidate):
                return candidate
            return None
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    return None


def _load_project_config(explicit_path: str | None) -> dict[str, Any]:
    """Read the resolved path also recorded in the trace and final metadata."""
    if explicit_path is None:
        return {}
    p = Path(explicit_path)
    if not p.is_file():
        raise FileNotFoundError(f"--config file not found: {p}")
    cfg = json.loads(p.read_text(encoding="utf-8"), object_pairs_hook=_unique_config_keys)
    if not isinstance(cfg, dict):
        raise ValueError(f"--config must be a JSON object, got {type(cfg).__name__}")
    print(f"review-swarm: loaded config from {p}", file=sys.stderr)
    return cfg


def _apply_config_defaults(args: argparse.Namespace, cfg: dict[str, Any], parser: argparse.ArgumentParser) -> None:
    """Merge project config into args where CLI didn't explicitly set a value.
    CLI args always win over config file values."""
    if not cfg:
        return
    explicit = {arg.split("=", 1)[0] for arg in sys.argv[1:] if arg.startswith("--")}
    # A choice on the command line replaces its entire mutually exclusive
    # group, including options expressed in a different unit.
    for group in ({"--model", "--models", "--agents"}, {"--max-prompt-bytes", "--max-prompt-chars"}):
        if explicit & group:
            explicit.update(group)
        elif len({flag[2:].replace("-", "_") for flag in group} & cfg.keys()) > 1:
            parser.error(f"mutually exclusive configuration options: {', '.join(sorted(group))}")
    actions = {action.dest: action for action in parser._actions}
    for cfg_key, attr in _CONFIG_SIMPLE_KEYS.items():
        flag = "--" + attr.replace("_", "-")
        if cfg_key not in cfg or flag in explicit:
            continue
        action = actions[attr]
        value = cfg[cfg_key]
        expected = action.type or (bool if isinstance(action.default, bool) else str)
        if (type(value) is not expected and not (expected is float and type(value) is int)
                or (action.choices is not None and value not in action.choices)):
            parser.error(f"invalid configured {cfg_key}: expected {expected.__name__} within CLI constraints")
        setattr(args, attr, value)
    # Dict-valued: backend_system, backend_prompt, backend_output
    for dict_key, attr in [
        ("backend_system", "backend_system"),
        ("backend_prompt", "backend_prompt"),
        ("backend_output", "backend_output"),
        ("backend_tool_mode", "backend_tool_mode"),
    ]:
        if dict_key not in cfg:
            continue
        mapping = cfg[dict_key]
        if not isinstance(mapping, dict):
            parser.error(f"{dict_key} must be an object")
        existing = getattr(args, attr, []) or []
        # Only inject config entries that aren't already set by CLI.
        existing_backends = set()
        for entry in existing:
            if "=" in entry:
                existing_backends.add(entry.split("=", 1)[0].strip().lower())
        for backend, value in mapping.items():
            if backend.lower() not in existing_backends:
                if value is None and dict_key == "backend_system":
                    value = "none"
                if not isinstance(value, str) or not value.strip():
                    parser.error(f"invalid {dict_key} for {backend}")
                existing.append(f"{backend}={value}")
        setattr(args, attr, existing)

def _parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    ap.add_argument("--out-dir", required=True, type=Path, help="Output directory for outputs + trace.")
    ap.add_argument(
        "--contaminated",
        action="append",
        default=[],
        metavar="SELECTOR",
        help="Mark a lane's environment as ambient-contaminated (repeatable): its output is "
             "retained diagnostically but earns zero independence, comparison, or convergence "
             "credit (disposition AMBIENT_CONTEXT_CONTAMINATED in meta.json independence). "
             "A selector matches by the model spec as given (including family:<name>[:<tier>]), "
             "the resolved model spec, the backend name, the resolved family name, or "
             "backend/model. A selector that matches no lane aborts the run before execution — "
             "a declared contamination must never silently fail to bind.",
    )
    ap.add_argument(
        "--config",
        default=None,
        help=(
            "Path to project config JSON file. "
            "If omitted, auto-discovers .nullius/review-swarm.json at the nearest managed project or git root."
        ),
    )
    ap.add_argument("--host-family", help="Refuse this family on primary and fallback routes.")
    ap.add_argument(
        "--agents-file",
        default=None,
        help=(
            "Path to a third-party agents file (family -> runner -> model mapping; "
            "see docs/AGENTS_FILE.md). If omitted, auto-discovers "
            ".nullius/agents.json from the git root, then ~/.nullius/agents.json; "
            "a missing file is the pure-native configuration, never an error. "
            "REVIEW_SWARM_NO_AUTO_CONFIG only suppresses optional review settings."
        ),
    )
    ap.add_argument(
        "--opencode-runner",
        default=None,
        type=Path,
        help="Optional override path to the OpenCode runner script.",
    )
    ap.add_argument(
        "--claude-runner",
        default=None,
        type=Path,
        help="Optional override path to the Claude runner script.",
    )
    ap.add_argument(
        "--codex-runner",
        default=None,
        type=Path,
        help="Optional override path to the Codex runner script.",
    )
    ap.add_argument(
        "--gemini-runner",
        default=None,
        type=Path,
        help="Optional override path to the Gemini runner script.",
    )
    ap.add_argument(
        "--kimi-runner",
        default=None,
        type=Path,
        help="Optional override path to the Kimi runner script.",
    )
    ap.add_argument("--system", required=True, type=Path, help="System prompt file.")
    ap.add_argument("--prompt", required=True, type=Path, help="User prompt file.")
    ap.add_argument("--review-target", type=Path, action="append", default=[], metavar="FILE",
                    help="Track a target file's bytes for freshness. Repeatable. Does not send the file to reviewers.")
    ap.add_argument("--assembled-review", action="store_true", help=argparse.SUPPRESS)

    model_group = ap.add_mutually_exclusive_group()
    model_group.add_argument(
        "--agents",
        type=int,
        default=2,
        help="Number of agents to run (default: 2). Rotates through available OpenCode models.",
    )
    model_group.add_argument(
        "--models",
        default=None,
        help=(
            "Comma-separated model specs. "
            "OpenCode: provider/model or default. "
            "Other CLIs: claude/<model|default>, codex/<model|default>, gemini/<model|default>. "
            "Overrides --agents."
        ),
    )
    model_group.add_argument(
        "--model",
        default=None,
        help="Single OpenCode model for one agent. Use 'default' (or omit) to use OpenCode CLI default.",
    )
    ap.add_argument("--output-prefix", default="agent", help="Output filename prefix (default: agent).")

    ap.add_argument(
        "--agent",
        default="",
        help="Optional OpenCode agent name (e.g., sisyphus, oracle).",
    )
    ap.add_argument(
        "--variant",
        default="",
        help="Optional OpenCode model variant.",
    )
    ap.add_argument(
        "--gemini-cli-home",
        default="",
        help="Optional GEMINI_CLI_HOME override passed to gemini-cli-runner.",
    )
    ap.add_argument(
        "--backend-prompt",
        action="append",
        default=[],
        metavar="BACKEND=PATH|@CONFIG.json",
        help=(
            "Per-backend prompt override. Repeatable. "
            "Example: --backend-prompt gemini=/tmp/gemini_prompt.txt. "
            "Batch mode: --backend-prompt @overrides.json."
        ),
    )
    ap.add_argument(
        "--backend-system",
        action="append",
        default=[],
        metavar="BACKEND=PATH|none",
        help=(
            "Per-backend system override. Repeatable. "
            "Use 'none' to omit --system-prompt-file for that backend."
        ),
    )
    ap.add_argument(
        "--backend-output",
        action="append",
        default=[],
        metavar="BACKEND=PATH",
        help=(
            "Per-backend output path override. Repeatable. "
            "Relative paths are resolved under --out-dir."
        ),
    )
    ap.add_argument(
        "--backend-tool-mode",
        action="append",
        default=[],
        metavar="BACKEND=MODE",
        help=(
            "Per-backend tool-mode override. Repeatable. "
            "Supported: kimi=none, claude=none|review, gemini=none|review, opencode=none|workspace."
        ),
    )
    ap.add_argument(
        "--timeout-secs",
        type=int,
        default=_DEFAULT_TIMEOUT_SECS,
        help="Explicit hard deadline per review seat across phases/retries/fallback; default: no hard budget (0).",
    )
    ap.add_argument("--context-tokens", type=int, default=None, help="Caller token window bound into the original runtime observation.")
    ap.add_argument("--claude-live-capture", action="store_true", help="Opt into durable Claude events and partial answer; a terminal result is required.")
    ap.add_argument("--expected-secs", type=float, default=1200, help="Soft expected review duration (default: 1200); does not kill generation.")
    ap.add_argument("--inactivity-secs", type=float, default=0, help="Opt-in Claude stream inactivity diagnostic; unknown capture never terminates (default: disabled).")
    ap.add_argument("--inactivity-grace-secs", type=float, default=30, help="Further observable-inactivity grace before termination (default: 30).")
    ap.add_argument(
        "--max-attempts", type=int, default=_DEFAULT_MAX_ATTEMPTS,
        help="Total runner subprocess invocations per review seat, including phases, retries, and fallback (default: 3).",
    )
    ap.add_argument(
        "--retry-empty-output",
        type=int,
        default=0,
        metavar="N",
        help=(
            "Orchestrator-level re-runs for an agent whose runner exited 0 but wrote an "
            "empty output file (default: 0 — disabled, so existing callers of this "
            "launcher keep their behavior; review_one.py passes 1 explicitly). When "
            "enabled, retries run before fallback is considered and before the agent is "
            "recorded as empty_output. In two-phase mode a phase-1 empty output "
            "(phase1_empty_output) is classified as an infrastructure failure but is NOT "
            "auto-retried by this flag, and --two-phase rejects fallback — recover it "
            "with a manual same-model rerun."
        ),
    )

    guard = ap.add_mutually_exclusive_group()
    guard.add_argument("--max-prompt-bytes", type=int, help="Optional per-file max prompt size in bytes.")
    guard.add_argument("--max-prompt-chars", type=int, help="Optional per-file max prompt size in Unicode characters.")
    ap.add_argument(
        "--max-prompt-overflow",
        choices=["fail", "truncate"],
        default="fail",
        help="Fail on overflow (default), or truncate for diagnostic use without review credit.",
    )

    ap.add_argument(
        "--check-convergence",
        action="store_true",
        help="Report lexical similarity, verdict agreement and quorum. Does not decide acceptance.",
    )
    ap.add_argument(
        "--convergence-threshold",
        type=float,
        default=0.7,
        help="Diagnostic Jaccard threshold only (default: 0.7). Does not affect verdicts or convergence.",
    )
    ap.add_argument(
        "--check-review-contract",
        action="store_true",
        help="Validate strict review contract on each agent output after sanitization.",
    )
    ap.add_argument(
        "--two-phase",
        action="store_true",
        help=(
            "Opt-in two-phase review protocol: phase 1 sends the scope packet "
            "(--scope-prompt, no diff) and requires a declared-review-criteria block; "
            "phase 2 sends the full prompt plus the reviewer's own phase-1 criteria. "
            "Default single-phase behavior is unchanged when this flag is absent."
        ),
    )
    ap.add_argument(
        "--scope-prompt",
        default="",
        help=(
            "Scope packet file for two-phase phase 1 (change title, intent, "
            "changed-file list; no diff). Required with --two-phase."
        ),
    )
    ap.add_argument(
        "--fallback-mode",
        choices=["off", "ask", "auto"],
        default="off",
        help="Fallback behavior when a target backend output is invalid.",
    )
    ap.add_argument(
        "--fallback-order",
        default="codex,claude",
        help="Comma-separated fallback backend order for auto mode.",
    )
    ap.add_argument(
        "--fallback-target-backends",
        default="",
        help=(
            "Comma-separated backends allowed to trigger fallback. No default: "
            "required (explicitly chosen) whenever --fallback-mode is ask or auto."
        ),
    )
    ap.add_argument(
        "--fallback-codex-model",
        default="",
        help="Codex fallback model. Omit/default to use Codex CLI default.",
    )
    ap.add_argument(
        "--fallback-claude-model",
        default="",
        help="Claude fallback model. Omit/default to use Claude CLI default.",
    )

    parallel_group = ap.add_mutually_exclusive_group()
    parallel_group.add_argument(
        "--parallel",
        dest="parallel",
        action="store_true",
        default=True,
        help="Run agents in parallel (default).",
    )
    parallel_group.add_argument(
        "--no-parallel",
        dest="parallel",
        action="store_false",
        help="Run agents sequentially.",
    )

    args = ap.parse_args()

    # Load project config and apply as defaults (CLI args always win).
    if args.config is not None and not args.config.strip():
        ap.error("--config requires a file")
    source = Path(args.config).expanduser() if args.config else _find_project_config()
    args.config = str(source.absolute()) if source else None
    try:
        cfg = _load_project_config(args.config)
    except (ValueError, OSError) as exc:
        ap.error(str(exc))
    _apply_config_defaults(args, cfg, ap)

    return args


def main() -> int:
    """Own temporary authentication until every worker has stopped."""
    global _STOPPING
    old_handlers: dict[int, Any] = {}
    _STOP_REQUESTED.clear()
    _DEFERRED_STOP.clear()
    _STOPPING = False

    def stop(signum: int, _frame: Any) -> None:
        if _MAIN_SPAWNING:
            _STOP_REQUESTED.set()
            _DEFERRED_STOP.append(signum)
            return
        _stop_runners(signum)

    old_sigchld = None
    try:
        if threading.current_thread() is threading.main_thread():
            # Keep every exited runner a zombie until it is reaped here: an
            # ignored SIGCHLD survives exec and would let the kernel reap it at
            # once. The caller's disposition comes back only once no runner is
            # registered any more: a runner left registered by a stop stays
            # unreaped, so its group number stays protected, until this process
            # exits.
            old_sigchld = signal.signal(signal.SIGCHLD, signal.SIG_DFL)
            for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
                old_handlers[signum] = signal.signal(signum, stop)
        with contextlib.ExitStack() as home_stack:
            return _main(home_stack)
    finally:
        if old_sigchld is not None:
            with _PROCESS_LOCK:
                if not _ACTIVE_PROCESSES:
                    signal.signal(signal.SIGCHLD, old_sigchld)
        for signum, handler in old_handlers.items():
            signal.signal(signum, handler)


def _main(home_stack: contextlib.ExitStack) -> int:
    args = _parse_args()

    out_dir = args.out_dir.expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    # review_one owns the preflight receipt and may have logged prompt
    # limits before entering this launcher. Its other outputs must be fresh.
    trace = out_dir / "trace.jsonl"
    if (any(os.path.lexists(out_dir / name) for name in REVIEW_RECEIPTS
            if not args.assembled_review or name not in ("pre_review_freshness.json", "trace.jsonl"))
            or (args.assembled_review and os.path.lexists(trace)
                and (trace.is_symlink() or not trace.is_file() or trace.stat().st_nlink != 1))
            or (not args.assembled_review and (os.path.lexists(out_dir / MANIFEST_RELATIVE_PATH)
                                              or (out_dir / "inputs").is_symlink()))
            or (args.two_phase and os.path.lexists(out_dir / _TWO_PHASE_DIR_NAME))):
        print("ERROR: a review already exists here. Use a fresh --out-dir.", file=sys.stderr)
        return 2
    trace_path = out_dir / "trace.jsonl"
    meta_path = out_dir / "meta.json"

    opencode_runner = args.opencode_runner.expanduser().resolve() if args.opencode_runner else _opencode_runner()
    claude_runner = args.claude_runner.expanduser().resolve() if args.claude_runner else _claude_runner()
    codex_runner = args.codex_runner.expanduser().resolve() if args.codex_runner else _codex_runner()
    gemini_runner = args.gemini_runner.expanduser().resolve() if args.gemini_runner else _gemini_runner()
    kimi_runner = args.kimi_runner.expanduser().resolve() if args.kimi_runner else _kimi_runner()

    system_prompt = args.system.expanduser().absolute()
    user_prompt = args.prompt.expanduser().absolute()
    explicit_gemini_cli_home = None
    if str(args.gemini_cli_home).strip():
        explicit_gemini_cli_home = str(Path(str(args.gemini_cli_home)).expanduser().resolve())
    fallback_order = _split_csv(args.fallback_order)
    fallback_targets = set(_split_csv(args.fallback_target_backends))
    fallback_codex_model = _normalize_model_arg(args.fallback_codex_model)
    fallback_claude_model = _normalize_model_arg(args.fallback_claude_model)
    allowed_backends = {"opencode", "claude", "codex", "gemini", "kimi"}
    backend_prompt_overrides: dict[str, Path] = {}
    backend_system_overrides: dict[str, Optional[Path]] = {}
    backend_output_overrides: dict[str, Path] = {}
    backend_tool_modes: dict[str, str] = {}
    scope_prompt: Optional[Path] = None
    review_workspace_dir = Path.cwd().resolve()
    agents_roster: Optional[dict[str, Any]] = None
    agents_source = "none"
    agents_path: Optional[Path] = None
    family_spec_by_index: dict[int, str] = {}

    try:
        runtime_capture_observation._validate_context_tokens(args.context_tokens)
        if args.max_prompt_bytes is not None and args.max_prompt_bytes <= 0:
            raise ValueError("--max-prompt-bytes must be a positive integer")
        if args.max_prompt_chars is not None and args.max_prompt_chars <= 0:
            raise ValueError("--max-prompt-chars must be a positive integer")
        if any(not math.isfinite(x) or x < 0 for x in (args.expected_secs, args.inactivity_secs)) or not math.isfinite(args.inactivity_grace_secs) or args.inactivity_grace_secs <= 0:
            raise ValueError("progress estimates/thresholds must be finite and nonnegative; inactivity grace must be positive")
        if args.timeout_secs < 0:
            raise ValueError("--timeout-secs must be >= 0")
        if args.max_attempts < 1:
            raise ValueError("--max-attempts must be >= 1")
        if args.retry_empty_output < 0:
            raise ValueError("--retry-empty-output must be >= 0")
        if not (0.0 <= args.convergence_threshold <= 1.0):
            raise ValueError("--convergence-threshold must be between 0 and 1")
        if args.fallback_mode != "off" and not fallback_order:
            raise ValueError("--fallback-order must contain at least one backend when fallback is enabled")
        unknown_order = [b for b in fallback_order if b not in allowed_backends]
        if unknown_order:
            raise ValueError(f"Unknown fallback backend(s): {','.join(unknown_order)}")
        unknown_targets = [b for b in fallback_targets if b not in allowed_backends]
        if unknown_targets:
            raise ValueError(f"Unknown fallback target backend(s): {','.join(unknown_targets)}")

        if args.two_phase:
            if args.max_attempts < 2:
                raise ValueError("--two-phase requires at least two attempts per seat")
            if not str(args.scope_prompt or "").strip():
                raise ValueError("--two-phase requires --scope-prompt (scope packet without the diff)")
            if args.fallback_mode != "off":
                raise ValueError(
                    "--two-phase does not support --fallback-mode ask/auto; "
                    "rerun the failed reviewer same-model instead"
                )
            scope_prompt = Path(str(args.scope_prompt)).expanduser().absolute()
            _require_prompt(scope_prompt, label="Scope prompt")
        elif str(args.scope_prompt or "").strip():
            raise ValueError("--scope-prompt requires --two-phase")

        if args.fallback_mode != "off" and not fallback_targets:
            raise ValueError(
                "--fallback-mode ask/auto requires explicit --fallback-target-backends "
                "(comma-separated backends allowed to trigger fallback; there is no default target)"
            )

        prompt_entries, prompt_json_system_entries, prompt_json_output_entries = _expand_backend_prompt_json_entries(
            args.backend_prompt
        )
        raw_backend_prompt_overrides = _parse_backend_assignments(
            prompt_entries,
            flag="--backend-prompt",
            allowed_backends=allowed_backends,
            allow_none=False,
        )
        raw_backend_system_overrides = _parse_backend_assignments(
            [*prompt_json_system_entries, *args.backend_system],
            flag="--backend-system",
            allowed_backends=allowed_backends,
            allow_none=True,
        )
        raw_backend_output_overrides = _parse_backend_assignments(
            [*prompt_json_output_entries, *args.backend_output],
            flag="--backend-output",
            allowed_backends=allowed_backends,
            allow_none=False,
        )
        raw_backend_tool_modes = _parse_backend_assignments(
            args.backend_tool_mode,
            flag="--backend-tool-mode",
            allowed_backends=set(_ALLOWED_BACKEND_TOOL_MODES),
            allow_none=False,
        )

        for backend, raw in raw_backend_prompt_overrides.items():
            p = Path(str(raw)).expanduser().absolute()
            _require_prompt(p, label=f"{backend} backend prompt override")
            backend_prompt_overrides[backend] = p

        for backend, raw in raw_backend_system_overrides.items():
            if raw is None:
                if backend == "claude":
                    raise ValueError("--backend-system claude=none is not supported")
                backend_system_overrides[backend] = None
                continue
            p = Path(str(raw)).expanduser().absolute()
            _require_prompt(p, label=f"{backend} backend system override")
            backend_system_overrides[backend] = p

        for backend, raw in raw_backend_output_overrides.items():
            backend_output_overrides[backend] = _resolve_output_override_path(str(raw), out_dir=out_dir)

        for backend, raw in raw_backend_tool_modes.items():
            mode = str(raw).strip().lower()
            allowed_modes = _ALLOWED_BACKEND_TOOL_MODES[backend]
            if mode not in allowed_modes:
                raise ValueError(
                    f"--backend-tool-mode {backend}=... must be one of: {','.join(sorted(allowed_modes))}"
                )
            backend_tool_modes[backend] = mode

        _require_prompt(system_prompt, label="System prompt")
        _require_prompt(user_prompt, label="User prompt")
        for target in args.review_target:
            _require_file(target.expanduser(), label="Review target")

        agents_roster, agents_source, agents_path = _load_agents_file(args.agents_file)
        models = _select_models(args)
        resolved_models: list[str] = []
        for i, m in enumerate(models):
            if m.startswith(_FAMILY_SPEC_PREFIX):
                family_spec_by_index[i] = m
            resolved_models.append(authorize_model(m, agents_file=args.agents_file, host_family=args.host_family))
        models = resolved_models
        plans = _build_plans(
            models,
            opencode_runner=opencode_runner,
            claude_runner=claude_runner,
            codex_runner=codex_runner,
            gemini_runner=gemini_runner,
            kimi_runner=kimi_runner,
        )
        backend_counts: dict[str, int] = {}
        if args.assembled_review:
            if (len(plans) != 1 or args.review_target or args.two_phase or args.fallback_mode != "off"
                    or not (out_dir / MANIFEST_RELATIVE_PATH).is_file()
                    or system_prompt != out_dir / "inputs" / "system.md"
                    or user_prompt != out_dir / "inputs" / "packet.md"):
                raise ValueError("assembled review requires the original single-seat packet and manifest")
            if backend_output_overrides or backend_prompt_overrides or backend_system_overrides or args.max_prompt_overflow != "fail":
                raise ValueError("assembled review cannot replace or truncate its system prompt or packet, or redirect output")
        for plan in plans:
            backend_counts[plan.backend] = backend_counts.get(plan.backend, 0) + 1
        colliding = sorted([b for b, c in backend_counts.items() if c > 1 and b in backend_output_overrides])
        if colliding:
            raise ValueError(
                "--backend-output does not support repeated backend assignments in one run: "
                + ",".join(colliding)
            )
        outputs = [_effective_output_path(plan=plan, out_dir=out_dir, output_prefix=args.output_prefix,
                                          output_overrides=backend_output_overrides).absolute()
                   for plan in plans]
        if args.two_phase:
            outputs += [_phase1_output_path(path) for path in outputs]
        if args.fallback_mode == "auto":
            outputs += [path.with_name(f"{path.stem}.fallback-{i + 1}-{backend}{path.suffix}")
                        for path in outputs for i, backend in enumerate(fallback_order)]
        if args.two_phase and any((out_dir / _TWO_PHASE_DIR_NAME) in path.resolve().parents for path in outputs):
            raise ValueError("review output collides with the two-phase prompt directory")
        if args.agent and _resolve_backend_tool_mode("opencode", backend_tool_modes) != "workspace" and (
                "opencode" in backend_counts or (args.fallback_mode == "auto" and "opencode" in fallback_order)):
            raise ValueError("--agent requires explicit OpenCode workspace mode")
        protected = {system_prompt, user_prompt, scope_prompt, *backend_prompt_overrides.values(),
                     *backend_system_overrides.values(), *(p.expanduser().resolve() for p in args.review_target),
                     meta_path, trace_path, out_dir / MANIFEST_RELATIVE_PATH,
                     out_dir / "pre_review_freshness.json", out_dir / "post_review_freshness.json"}
        _require_fresh_outputs(outputs, protected)
        _validate_runners(plans)
        contaminated_lane_indices = (
            _resolve_contaminated_selectors(
                list(args.contaminated or []),
                plans=plans,
                family_spec_by_index=family_spec_by_index,
                roster=agents_roster,
            )
            if args.contaminated
            else set()
        )
        if args.fallback_mode == "auto":
            runner_checks = {
                "opencode": (opencode_runner, "OpenCode runner"),
                "claude": (claude_runner, "Claude runner"),
                "codex": (codex_runner, "Codex runner"),
                "gemini": (gemini_runner, "Gemini runner"),
                "kimi": (kimi_runner, "Kimi runner"),
            }
            for b in fallback_order:
                fallback_model = {"codex": fallback_codex_model, "claude": fallback_claude_model}.get(b)
                fallback_spec = "default" if b == "opencode" else f"{b}/{fallback_model or 'default'}"
                authorize_model(fallback_spec, agents_file=args.agents_file, host_family=args.host_family)
                p, label = runner_checks[b]
                _require_file(p, label=label)
    except Exception as exc:
        _append_jsonl(trace_path, {"ts": _utc_now(), "event": "input_error", "error": str(exc)})
        print(f"ERROR: {exc}", file=sys.stderr)
        _write_meta_json(
            meta_path,
            {
                "schema_version": 1,
                "created_at": _utc_now(),
                "status": "input_error",
                "error": str(exc),
                # Which agents file was in force when the input was rejected (None when
                # the failure happened before/without one) — a family: spec rejection is
                # diagnosable from the meta alone, and the independence block hands the
                # calling skill its degradation signal (declared-available families,
                # below-minimum flag) without a second run. No agents ran: level "none".
                "agents_file": {"path": str(agents_path) if agents_path else None, "source": agents_source},
                "independence": _independence_summary([], agents_roster),
                "paths": {"trace": str(trace_path)},
            },
        )
        return 2

    truncated_inputs: set[Path] = set()
    if args.max_prompt_bytes is not None or args.max_prompt_chars is not None:
        _append_jsonl(
            trace_path,
            {
                "ts": _utc_now(),
                "event": "prompt_guard_config",
                "max_prompt_bytes": args.max_prompt_bytes,
                "max_prompt_chars": args.max_prompt_chars,
                "overflow": args.max_prompt_overflow,
            },
        )

        inputs_dir = out_dir / "inputs"

        def limited(path: Path, label: str) -> Path:
            effective = _apply_prompt_limit(
                path, label=label, out_dir=inputs_dir, trace_path=trace_path,
                max_bytes=args.max_prompt_bytes, max_chars=args.max_prompt_chars,
                overflow=args.max_prompt_overflow,
            )
            if effective != path:
                truncated_inputs.add(effective)
            return effective

        try:
            system_prompt = limited(system_prompt, "system")
            user_prompt = limited(user_prompt, "prompt")
            if scope_prompt is not None:
                scope_prompt = limited(scope_prompt, "scope")
            for backend, override_prompt in list(backend_prompt_overrides.items()):
                backend_prompt_overrides[backend] = limited(override_prompt, f"{backend}_prompt")
            for backend, override_system in list(backend_system_overrides.items()):
                if override_system is not None:
                    backend_system_overrides[backend] = limited(override_system, f"{backend}_system")
        except Exception as exc:
            _append_jsonl(trace_path, {"ts": _utc_now(), "event": "prompt_guard_error", "error": str(exc)})
            print(f"ERROR: {exc}", file=sys.stderr)
            _write_meta_json(
                meta_path,
                {
                    "schema_version": 1,
                    "created_at": _utc_now(),
                    "status": "prompt_guard_error",
                    "error": str(exc),
                    "agents_file": {"path": str(agents_path) if agents_path else None, "source": agents_source},
                    "independence": _independence_summary([], agents_roster),
                    "paths": {"trace": str(trace_path)},
                },
            )
            return 2

    results: list[dict[str, Any]] = []
    run_specs: list[tuple[AgentPlan, Optional[Path], Path, Path, Optional[str], Optional[dict[str, Any]]]] = []
    for plan in plans:
        plan_gemini_cli_home, plan_gemini_review_profile = _resolve_gemini_review_profile(
            plan=plan,
            out_dir=out_dir,
            backend_tool_modes=backend_tool_modes,
            explicit_gemini_cli_home=explicit_gemini_cli_home,
            home_stack=home_stack,
        )
        run_specs.append(
            (
                plan,
                _effective_system_path(
                    backend=plan.backend,
                    default_system=system_prompt,
                    system_overrides=backend_system_overrides,
                ),
                _effective_prompt_path(
                    backend=plan.backend,
                    default_prompt=user_prompt,
                    prompt_overrides=backend_prompt_overrides,
                ),
                _effective_output_path(
                    plan=plan,
                    out_dir=out_dir,
                    output_prefix=args.output_prefix,
                    output_overrides=backend_output_overrides,
                ),
                plan_gemini_cli_home,
                plan_gemini_review_profile,
            )
        )

    # review_one owns the richer source/diff manifest for its assembled packet.
    panel_inputs = PanelInputs(out_dir, _atomic_write_text)
    if args.assembled_review:
        try:
            pre = json.loads((out_dir / "pre_review_freshness.json").read_text(encoding="utf-8"))
            if pre["status"] != "FRESH" or not pre["manifest_sha256"]:
                raise ValueError("missing fresh assembled packet")
            panel_inputs.digest = pre["manifest_sha256"]
        except (OSError, ValueError, KeyError, TypeError) as exc:
            print(f"ERROR: invalid assembled review preflight: {exc}", file=sys.stderr)
            return 86
    else:
        for target in args.review_target:
            panel_inputs.bind("declared_target", target.expanduser().absolute())
        panel_inputs.bind("scope_prompt", scope_prompt)
        for plan, plan_system, plan_prompt, *_ in run_specs:
            panel_inputs.bind("system_prompt", plan_system, index=plan.index, backend=plan.backend)
            panel_inputs.bind("user_prompt", plan_prompt, index=plan.index, backend=plan.backend)
        pre = panel_inputs.check(before=True)
        if pre["status"] != "FRESH":
            _write_meta_json(meta_path, {"schema_version": 1, "status": "input_error",
                                        "review_input_freshness": pre, "agents": []})
            print(f"ERROR: review input freshness: {pre}", file=sys.stderr)
            return 86

    config_event: dict[str, Any] = {
        "ts": _utc_now(),
        "event": "config",
        "config_path": args.config,
        "n_agents": len(plans),
        "models": [p.requested_model for p in plans],
        "backends": [p.backend for p in plans],
        "agents_file": {"path": str(agents_path) if agents_path else None, "source": agents_source},
        "agent_name": args.agent or None,
        "variant": args.variant or None,
        "parallel": bool(args.parallel),
        "timeout_secs": int(args.timeout_secs),
        "max_attempts": int(args.max_attempts),
        "check_review_contract": bool(args.check_review_contract),
        "fallback_mode": args.fallback_mode,
        "fallback_order": fallback_order,
        "fallback_targets": sorted(fallback_targets),
        "backend_prompt_overrides": {k: str(v) for k, v in backend_prompt_overrides.items()},
        "backend_system_overrides": {k: (str(v) if v is not None else None) for k, v in backend_system_overrides.items()},
        "backend_output_overrides": {k: str(v) for k, v in backend_output_overrides.items()},
        "backend_tool_modes": {
            backend: _resolve_backend_tool_mode(backend, backend_tool_modes)
            for backend in sorted({plan.backend for plan in plans} & set(_DEFAULT_BACKEND_TOOL_MODES))
        },
        "gemini_review_profiles": [
            {
                "index": plan.index,
                "requested_model": plan.requested_model,
                **profile,
            }
            for plan, _, _, _, _, profile in run_specs
            if plan.backend == "gemini" and profile is not None
        ],
    }
    if family_spec_by_index:
        config_event["family_specs"] = {str(i): family_spec_by_index[i] for i in sorted(family_spec_by_index)}
    if args.two_phase:
        config_event["two_phase"] = True
        config_event["scope_prompt"] = str(scope_prompt)
    _append_jsonl(trace_path, config_event)

    # Two-phase mode swaps the per-agent entrypoint; the single-phase call is
    # byte-for-byte identical to the historical behavior (empty extra kwargs).
    agent_fn = _run_two_phase_one if args.two_phase else _run_one
    two_phase_extra = {"scope_prompt": scope_prompt, "panel_inputs": panel_inputs} if args.two_phase else {}
    progress_policy = {"live_capture": bool(args.claude_live_capture), "expected_secs": args.expected_secs,
                       "inactivity_secs": args.inactivity_secs, "inactivity_grace_secs": args.inactivity_grace_secs}
    seat_budgets = {plan.index: SeatBudget(int(args.max_attempts), int(args.timeout_secs), progress_policy, args.context_tokens) for plan in plans}

    if args.parallel:
        max_workers = min(len(plans), 32)
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            futures = {
                executor.submit(
                    agent_fn,
                    plan=plan,
                    out_dir=out_dir,
                    output_prefix=args.output_prefix,
                    system=plan_system,
                    prompt=plan_prompt,
                    trace_path=trace_path,
                    opencode_agent=args.agent or None,
                    opencode_variant=args.variant or None,
                    backend_tool_modes=backend_tool_modes,
                    review_workspace_dir=review_workspace_dir,
                    gemini_cli_home=plan_gemini_cli_home,
                    gemini_review_profile=plan_gemini_review_profile,
                    timeout_secs=int(args.timeout_secs),
                    seat_budget=seat_budgets[plan.index],
                    output_path=plan_out,
                    **two_phase_extra,
                ): (plan, plan_out)
                for plan, plan_system, plan_prompt, plan_out, plan_gemini_cli_home, plan_gemini_review_profile in run_specs
            }
            for future in as_completed(futures):
                plan, plan_out = futures[future]
                try:
                    results.append(future.result())
                except Exception as exc:
                    _append_jsonl(
                        trace_path,
                        {
                            "ts": _utc_now(),
                            "event": f"agent_{plan.index}_error",
                            "index": plan.index,
                            "backend": plan.backend,
                            "model": plan.requested_model,
                            "error": str(exc),
                        },
                    )
                    results.append(
                        {
                            "index": plan.index,
                            "backend": plan.backend,
                            "model": plan.requested_model,
                            "runner_model": plan.runner_model,
                            "exit_code": 2,
                            "success": False,
                            "error": str(exc),
                            "out": str(plan_out),
                        }
                    )
    else:
        for plan, plan_system, plan_prompt, plan_out, plan_gemini_cli_home, plan_gemini_review_profile in run_specs:
            results.append(
                agent_fn(
                    plan=plan,
                    out_dir=out_dir,
                    output_prefix=args.output_prefix,
                    system=plan_system,
                    prompt=plan_prompt,
                    trace_path=trace_path,
                    opencode_agent=args.agent or None,
                    opencode_variant=args.variant or None,
                    backend_tool_modes=backend_tool_modes,
                    review_workspace_dir=review_workspace_dir,
                    gemini_cli_home=plan_gemini_cli_home,
                    gemini_review_profile=plan_gemini_review_profile,
                    timeout_secs=int(args.timeout_secs),
                    seat_budget=seat_budgets[plan.index],
                    output_path=plan_out,
                    **two_phase_extra,
                )
            )

    results.sort(key=lambda x: x["index"])

    for r in results:
        requested = {"backend": str(r.get("backend")), "model": r.get("model")}
        r["requested"] = requested
        r["resolved"] = {"backend": requested["backend"], "model": r.get("runner_model")}
        r.setdefault("reported_model", None)
        r["variant"] = "canonical"
        r["fallback_reason"] = None
        r["command_success"] = bool(r.get("success", False))
        family_spec = family_spec_by_index.get(int(r.get("index", -1)))
        if family_spec is not None:
            r["family_spec"] = family_spec
        _postprocess_result(r, check_review_contract=bool(args.check_review_contract))

    if args.two_phase:
        for r in results:
            _finalize_two_phase_result(r, trace_path=trace_path)

    # Empty-output resilience: a runner that exits 0 but writes an empty file is
    # an infrastructure hiccup, not a review verdict. Re-run that agent (same
    # spec, same output path) up to --retry-empty-output times BEFORE fallback
    # is considered and before the agent is recorded as empty_output. Additive:
    # retried agents gain an "empty_output_retries" count in their result record.
    if int(args.retry_empty_output) > 0:
        spec_by_index = {spec[0].index: spec for spec in run_specs}
        for r in results:
            spec = spec_by_index.get(int(r.get("index", -1)))
            if spec is None:
                continue
            plan, plan_system, plan_prompt, plan_out, plan_gemini_cli_home, plan_gemini_review_profile = spec
            attempts = 0
            while attempts < int(args.retry_empty_output) and r.get("failure_reason") == "empty_output":
                attempts += 1
                _append_jsonl(
                    trace_path,
                    {
                        "ts": _utc_now(),
                        "event": "empty_output_retry",
                        "index": plan.index,
                        "backend": plan.backend,
                        "model": plan.requested_model,
                        "attempt": attempts,
                        "max_attempts": int(args.retry_empty_output),
                    },
                )
                # An empty phase 2 must reuse the exact frozen criteria and prompt.
                # Re-running phase 1 could change the basis of the comparison.
                retry_prompt = Path(r["two_phase"]["phase2_prompt"]) if args.two_phase else plan_prompt
                rerun = _run_one(
                    plan=plan,
                    out_dir=out_dir,
                    output_prefix=args.output_prefix,
                    system=plan_system,
                    prompt=retry_prompt,
                    trace_path=trace_path,
                    opencode_agent=args.agent or None,
                    opencode_variant=args.variant or None,
                    backend_tool_modes=backend_tool_modes,
                    review_workspace_dir=review_workspace_dir,
                    gemini_cli_home=plan_gemini_cli_home,
                    gemini_review_profile=plan_gemini_review_profile,
                    timeout_secs=int(args.timeout_secs),
                    seat_budget=seat_budgets[plan.index],
                    output_path=plan_out,
                    retry_empty=True,
                    **({"trace_phase": "phase2"} if args.two_phase else {}),
                )
                if rerun.get("budget_failure"):
                    attempts -= 1  # a denied launch is not a consumed retry
                    r["retry_denied"] = rerun["budget_failure"]
                    break
                r.setdefault("output_sha256", {}).update(rerun.get("output_sha256", {}))
                r.setdefault("observed_sessions", []).extend(rerun.get("observed_sessions", []))
                for field in ("reported_model", "progress", "runner_failure_reason", "capture_receipt"):
                    r[field] = rerun.get(field)
                r["command_success"] = bool(rerun.get("success", False))
                r["exit_code"] = rerun.get("exit_code")
                r["timed_out"] = bool(rerun.get("timed_out"))
                if "error" in rerun:
                    r["error"] = rerun["error"]
                r["out"] = rerun.get("out", r.get("out"))
                if "two_phase" in rerun:
                    r["two_phase"] = rerun["two_phase"]
                _postprocess_result(r, check_review_contract=bool(args.check_review_contract))
                if args.two_phase:
                    _finalize_two_phase_result(r, trace_path=trace_path)
            if attempts:
                r["empty_output_retries"] = attempts

    # An agent requested through a family: spec never falls back to another backend:
    # the caller asked for THAT family, and an unusable family is honestly absent,
    # never substituted. Rerun the same family or drop it explicitly instead.
    for r in results:
        if (
            r.get("failure_reason")
            and str((r.get("requested") or {}).get("backend")) in fallback_targets
            and int(r.get("index", -1)) in family_spec_by_index
        ):
            _append_jsonl(
                trace_path,
                {
                    "ts": _utc_now(),
                    "event": "fallback_skipped_family_spec",
                    "index": r.get("index"),
                    "family_spec": family_spec_by_index[int(r.get("index", -1))],
                    "reason": r.get("failure_reason"),
                },
            )
    fallback_candidates = [
        r
        for r in results
        if r.get("failure_reason") and r["failure_reason"] not in _OUTPUT_FAILURES
        and str((r.get("requested") or {}).get("backend")) in fallback_targets
        and int(r.get("index", -1)) not in family_spec_by_index
    ]
    needs_user_decision = False
    if fallback_candidates:
        _append_jsonl(
            trace_path,
            {
                "ts": _utc_now(),
                "event": "fallback_needed",
                "mode": args.fallback_mode,
                "targets": [r.get("index") for r in fallback_candidates],
                "reasons": {str(r.get("index")): r.get("failure_reason") for r in fallback_candidates},
            },
        )
        if args.fallback_mode == "ask":
            needs_user_decision = True
        elif args.fallback_mode == "auto":
            runner_map = {
                "opencode": opencode_runner,
                "claude": claude_runner,
                "codex": codex_runner,
                "gemini": gemini_runner,
                "kimi": kimi_runner,
            }
            for r in fallback_candidates:
                original_reason = r.get("failure_reason")
                out_path = Path(str(r.get("out", "")))
                recovered = False
                for fallback_index, backend in enumerate(fallback_order):
                    if backend == "opencode":
                        model = None
                        requested_model = "default"
                    elif backend == "codex":
                        model = fallback_codex_model
                        requested_model = f"codex/{model or 'default'}"
                    elif backend == "claude":
                        model = fallback_claude_model
                        requested_model = f"claude/{model or 'default'}"
                    elif backend == "gemini":
                        model = None
                        requested_model = "gemini/default"
                    elif backend == "kimi":
                        model = None
                        requested_model = "kimi/default"
                    else:
                        _append_jsonl(trace_path, {"ts": _utc_now(), "event": "fallback_backend_unknown", "backend": backend})
                        continue

                    plan = AgentPlan(
                        index=int(r["index"]),
                        backend=backend,
                        requested_model=requested_model,
                        runner_model=model,
                        runner_path=runner_map[backend],
                    )
                    fallback_gemini_cli_home, fallback_gemini_review_profile = _resolve_gemini_review_profile(
                        plan=plan,
                        out_dir=out_dir,
                        backend_tool_modes=backend_tool_modes,
                        explicit_gemini_cli_home=explicit_gemini_cli_home,
                        home_stack=home_stack,
                    )
                    _append_jsonl(
                        trace_path,
                        {
                            "ts": _utc_now(),
                            "event": "fallback_attempt",
                            "index": r.get("index"),
                            "from_backend": (r.get("resolved") or {}).get("backend"),
                            "to_backend": backend,
                            "to_model": model,
                            "reason": original_reason,
                        },
                    )
                    fb_system = _effective_system_path(
                        backend=backend, default_system=system_prompt, system_overrides=backend_system_overrides)
                    fb_prompt = _effective_prompt_path(
                        backend=backend, default_prompt=user_prompt, prompt_overrides=backend_prompt_overrides)
                    panel_inputs.bind("system_prompt", fb_system, index=plan.index, backend=backend)
                    panel_inputs.bind("user_prompt", fb_prompt, index=plan.index, backend=backend)
                    fb = _run_one(
                        plan=plan,
                        out_dir=out_dir,
                        output_prefix=args.output_prefix,
                        system=fb_system,
                        prompt=fb_prompt,
                        trace_path=trace_path,
                        opencode_agent=args.agent or None,
                        opencode_variant=args.variant or None,
                        backend_tool_modes=backend_tool_modes,
                        review_workspace_dir=review_workspace_dir,
                        gemini_cli_home=fallback_gemini_cli_home,
                        gemini_review_profile=fallback_gemini_review_profile,
                        timeout_secs=int(args.timeout_secs),
                        seat_budget=seat_budgets[plan.index],
                        output_path=out_path.with_name(f"{out_path.stem}.fallback-{fallback_index + 1}-{backend}{out_path.suffix}"),
                    )
                    if not fb.get("budget_failure"):
                        r["resolved"] = {"backend": backend, "model": model}
                        r["variant"] = "fallback"
                        r["fallback_reason"] = original_reason
                    r["command_success"] = bool(fb.get("success", False))
                    r["exit_code"] = fb.get("exit_code")
                    # The fallback attempt's own timeout state must replace the
                    # original attempt's: leaving a stale timed_out=True makes
                    # _postprocess_result re-classify a successful recovery as
                    # a timeout (same field copy the empty-output retry does).
                    r["timed_out"] = bool(fb.get("timed_out", False))
                    if fb.get("budget_failure"):
                        r["budget_failure"] = fb["budget_failure"]
                    else:
                        r.pop("budget_failure", None)
                    r["runner_failure_reason"] = fb.get("runner_failure_reason")
                    r.setdefault("output_sha256", {}).update(fb.get("output_sha256", {}))
                    r.setdefault("observed_sessions", []).extend(fb.get("observed_sessions", []))
                    r["capture_receipt"] = fb.get("capture_receipt")
                    r["reported_model"] = fb.get("reported_model")
                    r["progress"] = fb.get("progress")
                    r["out"] = fb.get("out", r.get("out"))
                    _postprocess_result(r, check_review_contract=bool(args.check_review_contract))
                    if r.get("failure_reason") in _OUTPUT_FAILURES:
                        break
                    if r.get("success"):
                        recovered = True
                        break

                if not recovered:
                    _append_jsonl(
                        trace_path,
                        {
                            "ts": _utc_now(),
                            "event": "fallback_failed",
                            "index": r.get("index"),
                            "reason": original_reason,
                        },
                    )

    freshness = panel_inputs.check(before=False)

    # Every result records the tool mode its EXECUTION backend ran under
    # (post-fallback): the command-line mode when one exists, else the
    # metadata-only modeled mode (codex: "review"). None = unmodeled,
    # attests nothing. Credit decisions below use the same resolution.
    for r in results:
        r["seat_budget"] = seat_budgets[int(r["index"])].snapshot()
        _check_outputs(r)
        r["input_freshness"] = freshness["status"]
        backend = _execution_backend(r)
        r["execution_tool_mode"] = _recorded_tool_mode(backend, backend_tool_modes)
        # Check the actual post-fallback inputs. A clipped default is irrelevant
        # for a seat using a complete backend override (and vice versa).
        r["input_truncated"] = bool(truncated_inputs.intersection((
            scope_prompt,
            _effective_system_path(backend=backend, default_system=system_prompt, system_overrides=backend_system_overrides),
            _effective_prompt_path(backend=backend, default_prompt=user_prompt, prompt_overrides=backend_prompt_overrides),
        )))

    # Independence is decided before convergence/comparison so excluded lanes
    # (workspace tool mode, dispatcher-declared contamination) receive zero
    # credit everywhere: they are filtered out of the convergence similarity
    # set and never occupy a dual-review comparison seat. Their outputs stay
    # in the run record for diagnosis.
    independence = _independence_summary(
        results,
        agents_roster,
        backend_tool_modes=backend_tool_modes,
        contaminated_indices=contaminated_lane_indices,
    )
    _append_jsonl(trace_path, {"ts": _utc_now(), "event": "independence", **independence})

    def _contract_invalid(r: dict[str, Any]) -> bool:
        # Unchecked reports are excluded separately.
        return r.get("contract_ok") is False

    def _credit_eligible(r: dict[str, Any]) -> bool:
        # A failed lane produced no reviewable output: it can no more occupy
        # a comparison seat or enter the similarity set than an excluded one.
        # A contract-invalid lane HAS output but has not finished delivering.
        return bool(r.get("completed_eligible"))

    credit_results = [r for r in results if _credit_eligible(r)]

    convergence_info = None
    if args.check_convergence:
        excluded_non_independent = sorted(
            _execution_spec(r)
            for r in results
            if r.get("success") and not _credit_eligible(r) and not _contract_invalid(r)
        )
        excluded_contract_invalid = sorted(
            _execution_spec(r)
            for r in results
            if r.get("success") and _contract_invalid(r)
        )
        output_files = [
            Path(r["out"])
            for r in credit_results
            if r.get("success") and Path(r["out"]).exists() and not _is_blank_file(Path(r["out"]))
        ]
        similarity = _compute_similarity(output_files)

        sim_value = similarity.get("similarity", 0)
        quorum_satisfied = len(independence["participating_families"]) >= (independence["cross_family_minimum"] or 1)
        verdicts = {r.get("verdict") for r in credit_results}
        complete = (len(plans) >= 2 and len(credit_results) == len(plans)
                    and len(set(output_files)) == len(plans))
        agreement = complete and len(verdicts) == 1 and None not in verdicts
        approved = agreement and verdicts == {"VERDICT: READY"}
        rejected = agreement and verdicts == {"VERDICT: NOT_READY"}
        convergence_info = {
            "threshold": args.convergence_threshold,
            "similarity": similarity,
            "lexical_threshold_met": None if isinstance(sim_value, str) else sim_value >= args.convergence_threshold,
            "panel_complete": complete,
            "review_consensus": ("incomplete" if not complete else "approved" if approved else
                                 "rejected" if rejected else "disagreement"),
            "scientific_acceptance": "not_assessed",
            "converged": approved and quorum_satisfied,
            "verdict_agreement": agreement,
            "quorum_satisfied": quorum_satisfied,
            "evaluated_outputs": [str(p) for p in output_files],
            # Successful lanes whose output was withheld from the similarity
            # set (zero convergence credit) — visible, never silent.
            "excluded_non_independent": excluded_non_independent,
            # Successful lanes withheld because the delivery failed the
            # review-output contract and requires clarification.
            "excluded_contract_invalid": excluded_contract_invalid,
        }
        _append_jsonl(trace_path, {"ts": _utc_now(), "event": "convergence_check", **convergence_info})

    success_count = sum(1 for r in results if r.get("success", False))
    meta: dict[str, Any] = {
        "schema_version": 1,
        "created_at": _utc_now(),
        "progress_policy": progress_policy,
        "config_path": args.config,
        "hard_budget_secs": int(args.timeout_secs) or None,
        "n_agents": len(plans),
        "success_count": success_count,
        "failure_count": len(plans) - success_count,
        "models": [p.requested_model for p in plans],
        "agents": results,
        # Which agents file was in force and which families actually produced
        # output, at which independence level. A run below the cross-family
        # minimum is allowed but must be visible as degraded, never silent.
        "agents_file": {"path": str(agents_path) if agents_path else None, "source": agents_source},
        "independence": independence,
        # Requested specs whose runs ALL failed at the infrastructure level
        # (timeout / crash exit / empty output): a degraded run reads as a
        # backend outage, never as review disagreement.
        "unavailable_backends": _unavailable_backend_summary(results),
        "paths": {
            "trace": str(trace_path),
            "outputs": [r.get("out", "") for r in results],
        },
    }
    meta["review_input_freshness"] = freshness
    if convergence_info is not None:
        meta["convergence"] = convergence_info
    if args.two_phase:
        meta["two_phase"] = {
            "enabled": True,
            "scope_prompt": str(scope_prompt),
        }
    # Comparison seats are selected among credit-eligible lanes only: a
    # contaminated or workspace-mode lane never occupies a diversity seat.
    dual_summary = _dual_review_summary(credit_results, agents_roster)
    if dual_summary is not None:
        meta.update(dual_summary)
        paths = meta.get("paths", {})
        if isinstance(paths, dict):
            a_req = (dual_summary.get("reviewer_a") or {}).get("requested") or {}
            b_req = (dual_summary.get("reviewer_b") or {}).get("requested") or {}
            a_idx = next((r["index"] for r in credit_results if r.get("requested") == a_req), None)
            b_idx = next((r["index"] for r in credit_results if r.get("requested") == b_req), None)
            if isinstance(a_idx, int):
                paths["reviewer_a_output"] = results[a_idx].get("out")
            if isinstance(b_idx, int):
                paths["reviewer_b_output"] = results[b_idx].get("out")

    # Similarity and comparison also read files. Never publish an earlier
    # consensus if an original changed while assembling those views.
    if any(r.get("success") and not _check_outputs(r) for r in results):
        _write_meta_json(meta_path, {"schema_version": 1, "status": "output_changed",
                                    "error": "review evidence changed during aggregation"})
        return 2
    _write_meta_json(meta_path, meta)

    if needs_user_decision:
        print(
            "One or more fallback targets produced invalid output.\n"
            f"Re-run with --fallback-mode auto --fallback-order {','.join(fallback_order)} "
            "or --fallback-mode off.",
            file=sys.stderr,
        )
        return _EXIT_NEEDS_USER_DECISION
    if success_count == 0:
        return 2
    if success_count < len(plans):
        return 1
    if freshness["status"] != "FRESH":
        print(f"ERROR: review input freshness: {freshness}", file=sys.stderr)
        return 86
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
