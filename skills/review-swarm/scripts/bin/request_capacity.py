"""Bind bounded requests to conservative bytes or actual observed usage.

The window is caller configured. Supported captures can supply measured
usage and reject observed compaction before a capacity verdict.
"""
from __future__ import annotations

import json
import hashlib
import sys
from pathlib import Path

_CAPTURE_BIN = Path(__file__).resolve().parent
if str(_CAPTURE_BIN) not in sys.path:
    sys.path.insert(0, str(_CAPTURE_BIN))
from runtime_capture_observation import captured_session_id, verify_capture_observation
from complete_assistant_text import validate_stream_report

PROTOCOL_RESERVE = 8192
OUTPUT_RESERVE = 32768


def request_budgets(context_tokens: int = 200000, context_bytes: int | None = None) -> dict:
    if type(context_tokens) is not int or context_tokens <= PROTOCOL_RESERVE + OUTPUT_RESERVE:
        raise ValueError("unavailable: invalid configured request token window")
    if context_bytes is None:
        context_bytes = min(160000, context_tokens - PROTOCOL_RESERVE - OUTPUT_RESERVE)
    if type(context_bytes) is not int or context_bytes < 12000:
        raise ValueError("unavailable: invalid configured request byte budget")
    return {"context_tokens": context_tokens, "context_bytes": context_bytes}


def validate_request_bytes(system: str, prompt: str, budgets: dict) -> int:
    bound = len(system.encode("utf-8")) + len(prompt.encode("utf-8")) + PROTOCOL_RESERVE
    if bound > budgets["context_bytes"]:
        raise ValueError("unavailable: complete original request exceeds configured byte budget; no truncation")
    return bound


def _per_call_usage(stream: Path) -> list[dict]:
    """Window occupancy of each model call in one stream: the result event sums all calls of a
    multi-turn session, so each call's own usage is read instead. A call's usage is the larger of its
    message_start and message_delta values field by field (a provider may send zero in the delta to mean
    "unchanged"); a call with no input count at all is refused rather than counted as empty."""
    keys = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")
    observed, current = [], None
    # Only "\n" ends a captured event: U+2028, U+2029 and U+0085 may stand unescaped inside event JSON.
    for line in stream.read_text(encoding="utf-8").split("\n"):
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        inner = event.get("event") if isinstance(event, dict) and event.get("type") == "stream_event" else None
        if not isinstance(inner, dict) or event.get("parent_tool_use_id") is not None:
            continue
        message = inner.get("message") if inner.get("type") == "message_start" else None
        usage = (message or {}).get("usage") if inner.get("type") == "message_start" else inner.get("usage") if inner.get("type") == "message_delta" else None
        if inner.get("type") == "message_start":
            current = {k: 0 for k in keys}
        if not isinstance(usage, dict) or current is None:
            continue
        for k in keys:
            n = usage.get(k, 0)
            if n is None:
                n = 0
            if type(n) is not int or n < 0:
                raise ValueError("unavailable: invalid per-call usage in the original capture")
            current[k] = max(current[k], n)
        if inner.get("type") == "message_delta":
            inputs = sum(current[k] for k in keys[:3])
            if inputs <= 0:
                raise ValueError("unavailable: a model call in the original capture reports no input usage")
            observed.append({"input_tokens": inputs, "output_tokens": current["output_tokens"]})
            current = None
    return observed


def validate_request_capacity(system: str, prompt: str, invocation: dict, budgets: dict, *, expected_working_directory: str | Path | None = None, usage_per_call: bool = False, above_byte_budget: bool = False) -> dict:
    """With usage_per_call, a multi-turn session (e.g. a comparator reading frozen files) is bounded by
    each model call's own usage; without per-call records it falls back to the summed result usage.
    With above_byte_budget, a complete request larger than the conservative byte budget is admitted only
    on observed token usage within the configured window (and no observed compaction): the byte budget
    is a conservative upper bound, observed usage is the measurement."""
    if above_byte_budget:
        bound = len(system.encode("utf-8")) + len(prompt.encode("utf-8")) + PROTOCOL_RESERVE
    else:
        bound = validate_request_bytes(system, prompt, budgets)
    if type(invocation.get("exit_code")) is not int or invocation["exit_code"] != 0:
        raise ValueError("unavailable: actual request invocation did not complete successfully")
    output = Path(invocation["output"])
    observations = []
    capture_root = None
    receipt_path = None
    expected_backend = None
    meta_path = output.parent / "meta.json"
    if meta_path.is_file():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        agents = meta.get("agents", [])
        if len(agents) != 1 or agents[0].get("success") is not True or Path(agents[0].get("out", "")).resolve() != output.resolve():
            raise ValueError("unavailable: request capture belongs to another or failed invocation")
        expected_backend = agents[0].get("backend")
        receipt = agents[0].get("capture_receipt")
        if receipt:
            receipt_path = Path(receipt)
            capture_root = Path(receipt).parent
            if not Path(receipt).is_file() or not capture_root.resolve().is_relative_to(output.parent.resolve()):
                raise ValueError("unavailable: original capture receipt is missing or outside this invocation")
            budget = json.loads(Path(receipt).read_text(encoding="utf-8"))
            original_hashes = sorted(hashlib.sha256(text.encode("utf-8")).hexdigest() for text in (system, prompt))
            attempts = budget.get("attempts")
            if (budget.get("status") != "completed" or type(budget.get("runner_exit_code")) is not int
                    or budget["runner_exit_code"] != 0 or not isinstance(budget.get("input_sha256"), list)
                    or sorted(budget["input_sha256"]) != original_hashes or not isinstance(attempts, list)
                    or not any(isinstance(a, dict) and a.get("status") == "exited" and type(a.get("exit_code")) is int and a["exit_code"] == 0 for a in attempts)):
                raise ValueError("unavailable: capacity receipt is not the exact successful original request")
    original_hashes = sorted(hashlib.sha256(text.encode("utf-8")).hexdigest() for text in (system, prompt))
    observation = verify_capture_observation(receipt_path, output, original_hashes,
        str(expected_working_directory) if expected_working_directory is not None else None,
        expected_context_tokens=budgets["context_tokens"], expected_backend=expected_backend)
    event_files = list(capture_root.glob("*.events.jsonl")) if capture_root else []
    result_files = []
    stream = None
    session_id = None
    open_code_usage = None
    open_code_missing_usage = False
    if capture_root is not None:
        complete = (observation.get("complete_output") if expected_backend == "opencode"
                    else validate_stream_report(capture_root, output.read_bytes().decode("utf-8")))
        if not isinstance(complete, dict):
            raise ValueError("unavailable: missing complete report observation")
        if observation.get("complete_output") != complete:
            raise ValueError("unavailable: complete output is not bound by the original runtime observation")
        session_id = captured_session_id(capture_root, complete)
        if complete.get("protocol") == "complete_assistant_text_v1":
            result_files = [capture_root / complete["terminal"]]
            stream = capture_root / complete["events"]
        elif complete.get("protocol") == "opencode_review_stream_json":
            open_code_usage = complete["step_usage"]
            open_code_missing_usage = any(step is None or not step["input_tokens"] for step in open_code_usage)
            observations = [step for step in open_code_usage if step is not None]
        elif complete.get("protocol") != "kimi_prompt_stream_json":
            raise ValueError("unavailable: unsupported complete-output capture protocol")
        # Native prompt completion is the observed local process exit. It
        # supplies neither provider token usage nor a context-compaction witness;
        # the conservative configured bound remains mandatory below.
    for file in event_files:
        for line in file.read_text(encoding="utf-8").splitlines():
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "system" and "compact" in str(event.get("subtype", "")).lower():
                raise ValueError("unavailable: original request context was observably compacted")
    if usage_per_call and stream is not None:
        observations = _per_call_usage(stream)
    for file in result_files if not observations else []:
        event = json.loads(file.read_text(encoding="utf-8"))
        if event.get("type") != "result" or event.get("is_error") is not False:
            continue
        usage = event.get("usage", {})
        fields = [usage.get(k, 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")]
        emitted = usage.get("output_tokens", 0)
        if any(type(n) is not int or n < 0 for n in fields) or type(emitted) is not int or emitted <= 0 or sum(fields) <= 0:
            continue
        observations.append({"input_tokens": sum(fields), "output_tokens": emitted})
    if any(item.get("window_tokens", item["input_tokens"] + item["output_tokens"]) > budgets["context_tokens"] for item in observations):
        raise ValueError("unavailable: observed request usage exceeds configured token window")
    if open_code_missing_usage:
        if len(open_code_usage) > 1:
            raise ValueError("unavailable: multi-step OpenCode request has no complete per-step token usage witness")
        observations = []  # Known overages were rejected above; use the original byte bound for a single step.
    if above_byte_budget and not observations:
        raise ValueError("unavailable: request above the byte budget has no observed token usage witness")
    if not observations and bound + OUTPUT_RESERVE > budgets["context_tokens"]:
        raise ValueError("unavailable: larger original request has no observed token capacity witness")
    session = {}
    if session_id is not None:
        session["session_identity"] = [expected_backend, session_id]
    return {**budgets, **session, "conservative_input_bound": bound, "observed_usage": observations,
            "capacity_evidence": "observed_usage" if observations else "conservative_configured_bound",
            "compaction_witness": "captured_claude_events" if event_files else "unavailable",
            "usage_scope": "per_call" if observations and (open_code_usage is not None or usage_per_call and stream is not None) else "result" if result_files else "unavailable",
            "capture_stream": str(stream) if stream is not None else None}
