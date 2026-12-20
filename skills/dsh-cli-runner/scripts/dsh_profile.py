"""Validate DSH profile capabilities and compose a single tool-free route."""
from __future__ import annotations

import json
from pathlib import Path
import re

# Only the infrastructure needed for a single text request remains active.
# Unknown/new profile rows are disabled, never implicitly admitted.
ALLOWED_IDS = frozenset('timer llm session session-title user-questions agent agent-default-model llm-retry llm-pi-ai session-persistence-jsonl attachment-local working-directory session-projection storage storage-json storage-domain session-projection-cache subprocess tools system-prompt agent-loop headless-startup headless-runner'.split())
REQUIRED_IDS = frozenset('agent-instructions skill-filesystem plan-mode settings authorization credentials deepseek-account llm-deepseek llm-deepseek-account session-title-llm llm-pi-ai agent-default-model session-persistence-jsonl system-prompt tools agent-loop headless-startup headless-runner'.split())

REGISTRY_IDS = frozenset("timer llm session agent agent-default-model llm-pi-ai session-persistence-jsonl "
                         "session-data-persisted session-projection tools tool-registry-native system-prompt "
                         "agent-loop headless-startup headless-runner".split())
SKILLS_LIMIT = ("config/skillsUrls/items: transform callback validation and normalization "
                "are not executed or projected")


class RunError(Exception):
    pass

PROFILE_FIELDS = {
    "tools": {"mode"}, "system-prompt": {"includeHarnessIdentity", "includeRuntimeContext", "personaPrefix", "personaSuffix"},
    "llm-pi-ai": {"providers"}, "agent-default-model": {"provider", "model"},
    "session-persistence-jsonl": {"root", "compression"},
}
PLUGIN_NAMES = {"timer": "@deepseek-ai/cordis-plugin-timer", "subprocess": "@deepseek-ai/dsh-subprocess-local",
                "headless-startup": "@deepseek-ai/dsh-headless/startup", "headless-runner": "@deepseek-ai/dsh-headless"}


def incompatible(version, detail):
    # The first tested desktop build is used only to suggest the direction
    # of an update. Matching the version never grants admission.
    release = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?(?:\+[a-zA-Z0-9.-]+)?", version)
    older = release and (tuple(map(int, release.groups()[:3])), int(release[4]) if release[4] else float('inf')) < ((0, 2, 1), 2)
    update = "update the DSH client" if older else "update Nullius for this DSH protocol"
    return RunError(f"DSH {version}: {detail}; {update}")


def alternatives(schema):
    if isinstance(schema, dict):
        yield schema
        branches = schema.get("anyOf")
        if isinstance(branches, list):
            for branch in branches:
                yield from alternatives(branch)


def field(schema, key):
    return next((b[key] for b in alternatives(schema) if isinstance(b.get(key), dict)), {})


def allows(schema, kind):
    return any(b.get("type") in (kind, [kind, "null"]) for b in alternatives(schema))


def limitations(node):
    if isinstance(node, dict):
        if "limitations" in node:
            yield node
        for value in node.values():
            yield from limitations(value)
    elif isinstance(node, list):
        for item in node:
            yield from limitations(item)


def check_projection(catalog, definitions, version, code, stderr, registry):
    """The CLI reports projection loss in four places. Require them to agree."""
    entries = catalog["entries"]
    incomplete = [e for e in entries if e.get("status", "schema") not in ("schema", "absent")]
    diagnostics = catalog.get("diagnostics", [])
    limits = list(limitations(definitions))
    if catalog.get("complete") is True:
        if code or stderr or diagnostics != [] or incomplete or limits:
            raise incompatible(version, "contradictory headless schema diagnostics")
        return
    error = incompatible(version, "unverified incomplete headless profile schema")
    if (catalog.get("complete") is not False or code != 1 or not registry
            or len(incomplete) != 1 or len(limits) != 1):
        raise error
    entry = incomplete[0]
    path = f"/{entries.index(entry)}"
    warning = {"level": "warning", "path": path, "message": SKILLS_LIMIT}
    if (entry.get("id") != "upstream-skills" or entry.get("name") != "@deepseek-ai/dsh-upstream-skills"
            or entry.get("status") != "partial" or entry.get("path") != path
            or entry["id"] in REGISTRY_IDS or diagnostics != [warning]
            or stderr != f"dsh: warning: [{path}] {SKILLS_LIMIT}\n"):
        raise error
    ref = entry.get("configRef")
    if not isinstance(ref, str) or not ref.startswith("#/$defs/") or sum(e.get("configRef") == ref for e in entries) != 1:
        raise error
    urls = field(definitions.get(ref[8:]), "properties").get("skillsUrls")
    marker = field(urls, "items").get("x-cordis")
    if (not allows(urls, "array") or marker is not limits[0]
            or marker != {"type": "transform", "limitations": [SKILLS_LIMIT]}):
        raise error


def check_registry_fields(fields, version):
    providers = fields["llm-pi-ai"]["providers"]
    profile = field(field(providers, "additionalProperties"), "properties")
    models = profile.get("models")
    model = field(field(models, "items"), "properties")
    policies = [b["properties"] for b in alternatives(profile.get("retryPolicy"))
                if isinstance(b.get("properties"), dict)]
    native = fields["tool-registry-native"].get("allow")
    credential = profile.get("apiKeyEnv")
    binding = fields["headless-runner"]
    if not (allows(binding.get("task"), "string") and allows(binding.get("sessionId"), "string")
            and allows(binding.get("json"), "boolean")):
        raise incompatible(version, "unverified headless input or session binding")
    if not any(b.get("type") in ("array", ["array", "null"]) and allows(b.get("items"), "string")
               and b.get("default") == [] and b.get("minItems", 0) == 0 for b in alternatives(native)):
        raise incompatible(version, "unverified empty native tool allowlist")
    if not (allows(profile.get("baseURL"), "string")
            and any(b.get("const") == "openai-completions" for b in alternatives(profile.get("api")))
            and allows(credential, "string") and credential.get("x-cordis") == {"role": "credential-ref"}
            and allows(models, "array") and allows(model.get("id"), "string")
            and allows(model.get("maxTokens"), "integer")
            and "reasoningEfforts" in model and "reasoning" in profile):
        raise incompatible(version, "unverified provider, credential reference or request budget")
    if not allows(field(profile.get("compat"), "properties").get("supportsFinishReason"), "boolean"):
        raise incompatible(version, "missing finish-reason enforcement")
    if not any(any(b.get("const") == "normal" for b in alternatives(p.get("mode")))
               and any(b.get("type") in ("integer", ["integer", "null"]) and b.get("minimum") == 0
                       for b in alternatives(p.get("maxRetries"))) for p in policies):
        raise incompatible(version, "unverified no-retry policy")
    session = fields["session-persistence-jsonl"]
    if not (any(b.get("const") == "none" for b in alternatives(session["compression"]))
            and allows(session["root"], "string")
            and all(allows(fields["agent-default-model"][k], "string") for k in ("provider", "model"))
            and all(allows(fields["system-prompt"][k], "boolean" if k.startswith("include") else "string")
                    for k in PROFILE_FIELDS["system-prompt"])):
        raise incompatible(version, "unverified session storage, model selection or prompt isolation")


def profile_entries(schema, version, code=0, stderr=""):
    catalog = schema.get("x-cordis", {}) if isinstance(schema, dict) else {}
    entries = catalog.get("entries") if isinstance(catalog, dict) else None
    if not isinstance(entries, list) or catalog.get("profile") != "headless":
        raise incompatible(version, "missing headless profile schema")
    ids = [item.get("id") if isinstance(item, dict) else None for item in entries]
    if any(not isinstance(i, str) or not i for i in ids) or len(set(ids)) != len(ids):
        raise incompatible(version, "malformed or repeated headless profile IDs")
    missing = (REQUIRED_IDS | ALLOWED_IDS) - set(ids)
    if missing:
        raise incompatible(version, "isolation contract missing profile row(s): " + ", ".join(sorted(missing)))
    definitions = schema.get("$defs")
    if not isinstance(definitions, dict):
        raise incompatible(version, "missing headless configuration schema definitions")
    registry = bool({"tool-registry-native", "tool-registry-ptc", "session-data-persisted"} & set(ids))
    check_projection(catalog, definitions, version, code, stderr, registry)
    expected = dict(PLUGIN_NAMES)
    if registry:
        if not (REGISTRY_IDS | {"tool-registry-ptc", "working-directory-context", "deepseek-auth"}) <= set(ids) or {
                "tool-executor-native", "tool-executor-ptc"} & set(ids):
            raise incompatible(version, "missing or mixed native registry contract")
        expected["session"] = "@deepseek-ai/dsh-session-store"
    mode = None
    fields = {}
    for index, entry in enumerate(entries):
        name = entry["id"]
        if registry and (entry.get("path") != f"/{index}" or not isinstance(entry.get("name"), str)
                         or entry.get("status") not in ("schema", "absent", "partial")):
            raise incompatible(version, "unrecognized headless schema entry")
        if name in (REGISTRY_IDS if registry else ALLOWED_IDS) and entry.get("name") != expected.get(name, "@deepseek-ai/dsh-" + name):
            raise incompatible(version, f"unrecognized package for enabled row {name}")
        if name not in PROFILE_FIELDS and not (registry and name in {"tool-registry-native", "headless-runner"}):
            continue
        ref = entry.get("configRef", "")
        definition = definitions.get(ref[8:]) if isinstance(ref, str) and ref.startswith("#/$defs/") else None
        # Cordis exposes the object schema alongside its loader expression.
        properties = next((b["properties"] for b in alternatives(definition)
                           if isinstance(b.get("properties"), dict)), {})
        if registry and entry["status"] != "schema":
            raise incompatible(version, f"missing projected configuration for {name}")
        fields[name] = properties
        required = {"task","sessionId","json"} if name == "headless-runner" else PROFILE_FIELDS.get(name, {"allow"})
        missing_fields = required - properties.keys()
        if missing_fields:
            raise incompatible(version, f"missing headless configuration fields for {name}: " + ", ".join(sorted(missing_fields)))
        if name == "tools":
            mode = properties["mode"]
    if not isinstance(mode, dict):
        raise incompatible(version, "missing schema for tools.mode")
    if registry:
        if mode.get("anyOf") != [{"type": "null"}, {"$ref": "#/$defs/loaderExpression"}]:
            raise incompatible(version, "unknown tools.mode for native registry")
        check_registry_fields(fields, version)
        tools_profile = "native_registry"
    elif mode.get("default") == "native" and any(b.get("const") == "native" for b in alternatives(mode)):
        tools_profile = "native_mode"
    elif mode.get("anyOf") == [{"type": "null"}, {"$ref": "#/$defs/loaderExpression"}] and {
            "tool-executor-native", "tool-executor-ptc"} <= set(ids):
        implementation = next(e for e in entries if e["id"] == "tool-executor-native")
        if implementation.get("name") != "@deepseek-ai/dsh-tool-executor-native":
            raise incompatible(version, "unrecognized native executor package")
        tools_profile = "separate_executors"
    else:
        raise incompatible(version, "unknown tools.mode or tool executor isolation protocol")
    return entries, tools_profile


def overlay(entries: list[dict], run: Path, profile: dict, provider: str, model: str, persona: str, tools_profile: str) -> list[dict]:
    enabled = ALLOWED_IDS | ({'tool-executor-native'} if tools_profile == 'separate_executors' else set())
    if tools_profile == "native_registry":
        enabled = REGISTRY_IDS
        # pi-ai can infer a successful stop at EOF when this switch is off.
        # Other APIs reject this switch. An implicit API uses catalog defaults.
        if profile.get("api") == "openai-completions":
            profile = {**profile, "compat": {**profile.get("compat", {}), "supportsFinishReason": True}}
    rows = [{'id': item['id'], 'disabled': item['id'] not in enabled} for item in entries]
    if tools_profile == 'native_mode':
        rows.append({'id': 'tools', 'config': {'mode': 'native'}})
    if tools_profile == "native_registry":
        # An omitted allow list admits every registered tool.
        rows.append({"id": "tool-registry-native", "config": {"allow": []}})
    rows += [
        {'id': 'system-prompt', 'config': {'personaPrefix': persona, 'personaSuffix': '', 'includeHarnessIdentity': False, 'includeRuntimeContext': False}},
        {'id': 'llm-pi-ai', 'config': {'providers': {provider: profile}}},
        {'id': 'agent-default-model', 'config': {'provider': provider, 'model': model}},
        {'id': 'session-persistence-jsonl', 'config': {'root': str(run / 'home/sessions'), 'compression': 'none'}},
    ]
    return rows


def verify_composed(text, entries, rows):
    """Read the inert --dump-config tree. Never evaluate a Cordis !!js expression."""
    try:
        import yaml
    except ImportError as exc:
        raise RunError("native registry verification requires PyYAML") from exc

    class Loader(yaml.SafeLoader):
        def construct_mapping(self, node, deep=False):
            mapping = super().construct_mapping(node, deep)
            if len(mapping) != len(node.value):
                raise RunError("ambiguous composed profile mapping")
            return mapping

    Loader.add_constructor("tag:yaml.org,2002:js", lambda loader, node: ("js", loader.construct_scalar(node)))
    try:
        actual = yaml.load(text, Loader=Loader)
    except yaml.YAMLError as exc:
        raise RunError("malformed composed headless profile") from exc
    if not isinstance(actual, list) or len(actual) != len(entries):
        raise RunError("composed profile differs from schema inventory")
    configs = {row["id"]: row["config"] for row in rows if "config" in row}
    for entry, row in zip(entries, actual):
        name = entry["id"]
        if (not isinstance(row, dict) or row.get("id") != name or row.get("name") != entry["name"]
                or row.get("disabled") is not (name not in REGISTRY_IDS)):
            raise RunError("composed profile differs from isolated plugin selection")
        if name not in REGISTRY_IDS:
            continue
        allowed_keys = {"id", "name", "disabled", "config"}
        if name == "headless-runner":
            allowed_keys.add("inject")
        if row.keys() - allowed_keys:
            raise RunError("unverified attributes on an enabled DSH plugin")
        if name == "headless-runner":
            config = {key: ("js", "ctx.headlessStartup." + key) for key in ("task", "sessionId", "json")}
            if row.get("inject") != ["headlessStartup"] or row.get("config") != config:
                raise RunError("unrecognized headless task or session binding")
        elif json.dumps(row.get("config"), sort_keys=True) != json.dumps(configs.get(name), sort_keys=True):
            raise RunError(f"unexpected composed configuration for {name}")
