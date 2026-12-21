Command, script and asset paths in this reference are relative to the `review-swarm` skill directory. Markdown links are relative to this reference. Cross-section names follow the routes in [SKILL.md](../SKILL.md).

## Model selection

Before dispatch, inspect the user's `~/.nullius/agents.json`, applicable project
`.nullius/agents.json`, any explicit `--agents-file`, and the user's instructions.
The explicit roster, project roster and user roster are searched in that order
for model selection. Unavailable declarations from applicable layers remain
binding for primary and fallback routes. A project model mapping cannot re-enable
a family disabled by the user. Check the actual resolved model and the runner.

- Prefer `family:<name>[:<tier>]` from the selected roster. Omitted tiers use the
  configured default tier. Absent, disabled, native-only or unavailable families
  cannot be replaced silently. Record unavailable seats separately.
- For panels, pass the list through `--models`. For one assembled review, pass
  `--model "family:${REVIEW_FAMILY:?}" --use-project-config` after checking the
  optional project review settings. The user and project roster restrictions
  also apply with those optional settings disabled.
- Direct routes include `claude/...`, `codex/...`, `gemini/...`, `kimi/...` and
  OpenCode `provider/model`. `--agents N` draws from the OpenCode configuration.
  An explicit route or alternate model spelling cannot override a disabled family.
- Use `--host-family FAMILY` on either entry to refuse matching destinations,
  including fallback routes. This is a conservative exclusion check. Only exact
  and unambiguous identity evidence can earn family credit. An unrecognized alias
  or external provider default still needs human verification.

### Default-model policy (hard rule)

For an authorized route whose model is omitted or set to `default`,
**do not inject historical model names**. The CLI uses its own default.
An opaque default cannot prove compliance with a required model or establish
family identity. Use an explicitly authorized model when identity matters.

Read [`references/fallback-and-outages.md`](fallback-and-outages.md) when a backend is unavailable, a fallback must be chosen or recorded, or a packet approaches the prompt-size limit (the `Fallback policy`, `Backend outage handling` and `Prompt-size guardrail` sections, moved there verbatim).
