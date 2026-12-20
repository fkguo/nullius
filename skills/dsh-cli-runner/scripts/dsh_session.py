"""Strict admission of current tool-free v4 session evidence."""
from pathlib import Path
from dsh_profile import RunError


def safe_time(value):
    return type(value) is int and abs(value) < 2**53


def validate_stream_content(stream: list, content: list) -> None:
    """Cross-check compact streamed text and final blocks against committed text."""
    starts: dict[int, str] = {}
    ends: dict[int, dict] = {}
    chunks: dict[int, list[str]] = {}
    for item in stream:
        if not isinstance(item, dict):
            raise RunError('malformed packed stream entry')
        if item.get('type') in {'text-chunks', 'reasoning-chunks'}:
            index = item.get('index')
            texts = item.get('texts')
            if type(index) is not int or index not in starts or index in ends or not isinstance(texts, list) or any(not isinstance(v, str) for v in texts):
                raise RunError('malformed or out-of-order compact stream text')
            dt = item.get("dt")
            timestamp = item.get("time0")
            if (set(item) != {"type", "index", "time0", "dt", "texts"} or not safe_time(timestamp)
                    or item["type"] != starts[index] + "-chunks" or not isinstance(dt, list)
                    or len(dt) + 1 != len(texts)):
                raise RunError("contradictory stream type or timing")
            for gap in dt:
                if not safe_time(gap) or not safe_time(timestamp + gap):
                    raise RunError("invalid compact stream time")
                timestamp += gap
            chunks.setdefault(index, []).extend(texts)
            continue
        if (item.get("type") != "chunk" or set(item) != {"type", "time", "chunk"}
                or not safe_time(item.get("time")) or not isinstance(item.get("chunk"), dict)):
            raise RunError('unsupported packed stream entry')
        chunk = item['chunk']
        kind = chunk.get('type')
        index = chunk.get('index')
        if kind == 'block-start':
            if type(index) is not int or index != len(starts) or index in starts or chunk.get('blockType') not in {'text', 'reasoning'}:
                raise RunError('invalid tool-free stream block start')
            starts[index] = chunk['blockType']
        elif kind in {'text-delta', 'reasoning-delta'}:
            delta = chunk.get("text", chunk.get("delta"))
            if (type(index) is not int or index not in starts or index in ends or not isinstance(delta, str)
                    or kind != starts[index] + "-delta" or ("delta" in chunk and "text" in chunk)):
                raise RunError('invalid stream text delta')
            chunks.setdefault(index, []).append(delta)
        elif kind == 'block-end':
            block = chunk.get('block')
            if type(index) is not int or index not in starts or index in ends or not isinstance(block, dict) or block.get('type') != starts[index] or not isinstance(block.get('text'), str):
                raise RunError('invalid tool-free stream block end')
            if ''.join(chunks.get(index, [])) != block['text']:
                raise RunError('stream deltas contradict final block text')
            ends[index] = block
        elif kind not in {'usage', 'finish'}:
            raise RunError('unsupported tool-free stream chunk')
    if sorted(starts) != list(range(len(content))) or sorted(ends) != list(range(len(content))) or [ends[i] for i in range(len(content))] != content:
        raise RunError('stream content contradicts committed assistant message')


def check_usage(data, cap):
    chunks = [item["chunk"] for item in data["stream"] if item["type"] == "chunk"]
    records = [c.get("usage") for c in chunks if c["type"] == "usage"]
    if not records and "usage" not in data:
        return None
    usage = data.get("usage")
    if (not isinstance(usage, dict) or records != [usage] or len(chunks) < 2 or chunks[-2]["type"] != "usage"
            or not {"inputTokens", "outputTokens"} <= usage.keys()
            or usage.keys() - {"inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"}
            or any(type(n) is not int or n < 0 for n in usage.values())
            or any(type(n) is not int for n in records[0].values())):
        raise RunError("invalid or inconsistent token usage")
    total = sum(usage.get(k, 0) for k in ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"))
    if usage.get("totalTokens", total) != total or (cap is not None and usage["outputTokens"] > cap):
        raise RunError("token usage contradicts total or requested output cap")
    # The adapter initializes counters to zero even if the service omits usage.
    return usage if usage["outputTokens"] else None


def check_registry_events(events, task, persona):
    """Check the physical v4 record of the one input submitted by dsh-headless."""
    header = events[0]
    if set(header) != {"type", "version", "id", "createdAt", "isSeeded", "delegationDepth", "cwd"}:
        raise RunError("unexpected fields on fresh session header")
    sequence = ["agent/inbox/spliced", "turn/start", "agent/inbox/spliced", "step/start",
                "system/message", "user/message", "request/header", "request/context",
                "assistant/message", "step/end", "turn/end"]
    if [e["type"] for e in events[1:]] != sequence:
        raise RunError("unexpected event sequence for a single registry request")
    ids = set()
    for event in events[1:]:
        kind = event["type"]
        if (event.keys() - {"type", "seq", "time", "data", "surfaceOp"} or type(event.get("time")) is not int
                or not header["createdAt"] <= event["time"] <= 2**53 - 1):
            raise RunError("malformed registry session event")
        if kind.endswith("/message"):
            message = event["data"] if kind == "user/message" else event["data"]["message"]
            mid = message.get("id")
            if (event.get("surfaceOp") != "append" or not isinstance(mid, str) or not mid.strip() or mid in ids):
                raise RunError("expected distinct appended messages")
            ids.add(mid)
        elif "surfaceOp" in event:
            raise RunError("unexpected session surface change")
    data = {e["type"]: e["data"] for e in events[1:]}
    system = data["system/message"]["message"]
    expected = [{"type": "text", "text": persona.strip()}] if persona.strip() else []
    user = data["user/message"]
    if (system.get("role") != "system" or system.get("source", {}).get("kind") != "system-prompt"
            or system.get("content") != expected or user.get("role") != "user"
            or user.get("source") != {"kind": "user"} or user.get("content") != [{"type": "text", "text": task}]):
        raise RunError("session instructions or task differ from explicit inputs")
    if (type(events[1]["data"].get("start")) is not int or type(events[3]["data"].get("start")) is not int
            or type(events[3]["data"].get("removedCount")) is not int
            or events[1]["data"] != {"target": "next-turn", "start": 0, "inserted": [user]}
            or events[3]["data"] != {"target": "next-turn", "start": 0, "inserted": [], "removedCount": 1}):
        raise RunError("unexpected inbox requests")
    if (data["request/context"].keys() - {"provider", "model", "contextWindow", "systemPromptUpdate"}
            or data["request/header"].keys() - {"header", "reason", "startsSeries"}
            or data["request/header"].get("reason") != "initial"
            or data["request/header"].get("startsSeries", True) is not True
            or data["step/end"] != {"turn": 1, "step": 1}):
        raise RunError("inconsistent initial request or step completion")


def check_replay(replay, content):
    """The adapter projects one replay descriptor per committed block."""
    blocks = replay.get("blocks")
    if set(replay) != {"response", "blocks"} or not isinstance(blocks, list) or len(blocks) != len(content):
        raise RunError("missing or inconsistent provider replay blocks")
    for block, original in zip(blocks, content):
        if not isinstance(block, dict) or block.get("type") != original["type"]:
            raise RunError("replay block type differs from committed content")
        allowed = {"textSignature": str} if block["type"] == "text" else {"thinkingSignature": str, "redacted": bool}
        if any(type(value) is not allowed.get(key) for key, value in block.items() if key != "type"):
            raise RunError("invalid replay metadata")


def check_request(events, provider, model, task):
    """A canonical header can be reused. Require one step and one actual exchange."""
    types = [e["type"] for e in events]
    exchange = ["turn/start", "step/start", "system/message", "user/message", "request/header",
                "request/context", "assistant/message", "step/end", "turn/end"]
    core = [t for t in types if t not in ("model/selection", "agent/inbox/spliced", "session/title")]
    minimal = ["turn/start", "request/header", "assistant/message", "turn/end"]
    if core != exchange and (task is not None or core != minimal):
        raise RunError("unexpected request, retry, tool, step or session event sequence")
    if types.count("model/selection") > 1 or types.count("session/title") > 1 or types[-1] != "turn/end":
        raise RunError("unexpected model selection, title or nonterminal turn end")
    data = {e["type"]: e["data"] for e in events}
    for kind in ("turn/start", "turn/end", "assistant/message", "step/start", "system/message", "step/end"):
        if kind in data:
            row = data[kind]
            if type(row.get("turn")) is not int or row["turn"] != 1:
                raise RunError("unexpected turn identity")
            if not kind.startswith("turn/") and (type(row.get("step")) is not int or row["step"] != 1):
                raise RunError("unexpected step identity")
    if data["turn/end"].get("reason") != {"kind": "completed"}:
        raise RunError("DSH turn did not complete normally")
    for kind in ("model/selection", "request/context"):
        if kind in data and (data[kind].get("provider"), data[kind].get("model")) != (provider, model):
            raise RunError("model selection or effective context differs from request")
    return data


def check_events(events: list[dict], provider: str, model: str, cap: int | None, effort: str | None,
                 expected_cwd: str | None = None, *, task=None, persona="", api=None) -> tuple[str, dict]:
    if len(events) < 5 or any(not isinstance(event, dict) for event in events):
        raise RunError("malformed session event")
    header = events[0]
    if header.get("type") != "session" or type(header.get("version")) is not int or header["version"] != 4:
        raise RunError("missing or unsupported session log header")
    if type(header.get("createdAt")) is not int or header["createdAt"] < 0:
        raise RunError("session creation timestamp is missing or invalid")
    if (not isinstance(header.get("id"), str) or not header["id"].strip()
            or not isinstance(header.get("cwd"), str) or not Path(header["cwd"]).is_absolute()
            or header.get("isSeeded") is not False or type(header.get("delegationDepth")) is not int
            or header["delegationDepth"] != 0 or header.keys() & {"parentSession", "origin", "agentPreset"}):
        raise RunError("session header is not a complete fresh root session")
    if expected_cwd is not None and header["cwd"] != expected_cwd:
        raise RunError("session working directory differs from isolated workspace")
    for seq, event in enumerate(events[1:]):
        if (type(event.get("seq")) is not int or event["seq"] != seq or not isinstance(event.get("type"), str)
                or not isinstance(event.get("data"), dict)):
            raise RunError("malformed session event sequence")
    if task is not None:
        check_registry_events(events, task, persona)
    data = check_request(events[1:], provider, model, task)
    request = data["request/header"]["header"]
    config = request.get("config", {})
    defaults = request.get("adapterDefaults", {})
    if (request.keys() - {"config", "tools", "adapterDefaults"} or not isinstance(defaults, dict)
            or defaults.keys() - {"maxTokens", "reasoningEffort"}
            or any(k not in config or v is not True for k, v in defaults.items())
            or config.keys() - {"provider", "model", "reasoningEffort", "maxTokens"}
            or ("maxTokens" in config and (type(config["maxTokens"]) is not int or config["maxTokens"] <= 0))
            or ("reasoningEffort" in config and (not isinstance(config["reasoningEffort"], str)
                                                or not config["reasoningEffort"].strip()))):
        raise RunError("unexpected or malformed effective request controls")
    # DSH omits the empty tool catalog from canonical headers.
    if request.get("tools", []) != [] or (config.get("provider"), config.get("model")) != (provider, model):
        raise RunError("unexpected model route or exposed tools")
    if cap is not None and (type(config.get("maxTokens")) is not int or config["maxTokens"] != cap):
        raise RunError("requested output cap was not applied")
    if effort is not None and config.get("reasoningEffort") != effort:
        raise RunError("requested reasoning level was not applied")

    assistant = data["assistant/message"]
    if assistant.keys() - {"turn", "step", "message", "stream", "usage"}:
        raise RunError("interrupted or unsupported assistant settlement")
    message = assistant["message"]
    if not isinstance(message, dict) or message.get("role") != "assistant":
        raise RunError("model message role is not assistant")
    source = message.get("source", {})
    if source.get("kind") != "model" or (source.get("provider"), source.get("model")) != (provider, model):
        raise RunError("assistant message route differs from request")
    response = source.get("replayState", {}).get("response", {})
    optional = {"responseModel", "responseId", "providerThinkingLevel", "prefixDigest"}
    if (response.keys() - optional - {"kind", "version", "api", "provider", "model", "stopReason"}
            or any(not isinstance(response[k], str) or not response[k].strip() for k in optional & response.keys())):
        raise RunError("unexpected or malformed response metadata")
    if (response.get("kind") != "pi-ai" or type(response.get("version")) is not int or response["version"] != 2
            or not isinstance(response.get("api"), str) or not response["api"]
            or (api is not None and response["api"] != api) or response.get("stopReason") != "stop"
            or (response.get("provider"), response.get("model")) != (provider, model)
            or response.get("responseModel", model) != model):
        raise RunError("assistant message lacks a matching route and normal provider stop")
    stream = assistant.get("stream", [])
    content = message.get("content")
    if not isinstance(content, list) or not isinstance(stream, list) or not stream:
        raise RunError("missing assistant content or stream")
    validate_stream_content(stream, content)
    if task is not None or "blocks" in source["replayState"]:
        check_replay(source["replayState"], content)
    finishes = [item for item in stream if item.get("chunk", {}).get("type") == "finish"]
    if (len(finishes) != 1 or stream[-1] is not finishes[0]
            or set(finishes[0]["chunk"]) != {"type", "reason", "replayState"}
            or finishes[0]["chunk"].get("reason") != {"kind": "stop"}
            or finishes[0]["chunk"].get("replayState") != source.get("replayState")):
        raise RunError("committed assistant stream lacks a matching normal finish")
    usage = check_usage(assistant, cap)
    text = "".join(b["text"] for b in content if b["type"] == "text")
    if not text.strip():
        raise RunError("no complete nonblank assistant text")
    metadata = {k: response.get(k) for k in ("provider", "model", "api", "responseId", "responseModel", "stopReason")}
    return text, {"requests": [config], "request_count": 1, "tools_exposed": [], "usage": usage,
                  "response_metadata": [metadata], "provider_attestation": "unknown", "assistant_messages": 1}
