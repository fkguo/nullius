---
name: dsh-cli-runner
description: Dispatch a bounded file-prompt task through the local DeepSeek Harness (dsh) headless CLI to an explicitly selected provider/model. Use for reviews, drafting or analysis from another host; captures raw sessions, rejects incomplete output and supports explicit output/reasoning budgets without silently changing models.
---

# DSH CLI Runner

Use the installed DeepSeek Harness as a transport to the requested model. Running
through DSH does not make that model DeepSeek or establish model-family independence.
If already running in DSH, prefer the host's native task facilities.

## Dispatch

Requires Python 3.10+ and DeepSeek Harness Desktop using its
installed macOS `dsh` launcher. Resolve `dsh` on PATH, or select that executable
with `--cli-entry`. The runner checks the public version/profile schema in a
fresh `DSH_HOME` and binds the launcher, application archive, Electron executable
and runtime metadata by hash. Run `run_dsh.sh --check-client` to check the installed
launcher and its headless profile offline.

The runner selects the tool interface from the installed schema. Desktop
0.2.1-rc.2 uses native mode and 0.2.2-rc.3 uses a separate native executor.
Desktop 0.3.0-rc.4 uses a native tool registry with an explicit empty allowlist
and a persisted session data service. This interface also requires PyYAML
(`python3 -m pip install PyYAML`) to read the composed profile without evaluating
loader expressions.

The registry check admits one specific incomplete projection. DSH can report a
transform on `upstream-skills` at `skillsUrls/items` and exit 1. The diagnostic,
plugin, field and schema limitation must agree, and the composed profile must
disable that plugin. Other incomplete schemas, additional warnings and unknown
tool interfaces stop the call. Update an older client if it lacks the required
profile. For an unfamiliar protocol on a newer client, check for a runner update.

Before dispatch, fix the task scope, acceptance criteria, time budget and output
budget. Put the question and relevant source in a UTF-8 prompt file; for independent
review, omit the author's conclusions and other reviewers' reports. This runner
performs one attempt with no model fallback or provider retries.

Provide a JSON object containing **one provider profile**, rather than a whole DSH
configuration. Use the installed catalog or current provider documentation for its
endpoint, model capacities and supported reasoning levels. For example, a catalog
route whose model needs no overrides can use:

```json
{
  "apiKeyEnv": "SELECTED_PROVIDER_API_KEY",
  "models": [{"id": "selected-model-id"}]
}
```

Export the referenced credential in the calling environment without printing it.
Use a plain endpoint without credentials, query parameters or fragments.
Keep credentials out of configuration files. Inline keys, headers and loader
expressions are unsupported. Use the explicit `models` list alone. The runner
rejects `modelOverrides`, custom chat template arguments, and overrides that
disable finish reasons. For an explicit `"api": "openai-completions"`
the registry configuration forces `supportsFinishReason` on. If you omit
`api`, the installed catalog determines the protocol and its defaults. This runner never reads or copies the user's managed credential
store. An authorized caller may resolve exactly the selected reference outside
the runner. Do not copy all credentials or send inputs to an unrequested provider.

```bash
bash /path/to/dsh-cli-runner/scripts/run_dsh.sh \
  --provider selected-catalog-route \
  --model selected-model-id \
  --provider-config-file /absolute/path/provider.json \
  --system-prompt-file /absolute/path/system.md \
  --prompt-file /absolute/path/task.md \
  --out /absolute/path/fresh-result.md \
  --timeout-secs 600
```

The deadline above is an example; choose it for the actual task. It must be finite
and positive. `--system-prompt-file` is optional. `--dry-run` checks inputs and writes
the dispatch configuration and receipt without a model request or requiring a key.
The probes run without credentials. On registry builds they also check
`--dump-config` against the generated patch, including the provider, retry
policy, prompts, session path and enabled plugins.
It does not establish provider availability. Output paths must be fresh; previous
deliveries are never overwritten.

## Isolation and capture

The runner invokes `dsh --profile headless --patch <generated-overlay> <task>` using
an argv list, without shell evaluation. DSH's headless interface takes a positional
task; it has no prompt-file flag. The wrapper reads the file and supplies it as one
argument with a `Task:` prefix. If argv/environment exceed the platform budget,
it refuses before dispatch. Split the task explicitly; never trim source silently.

Each call has a fresh working directory and a private home for both `HOME` and
`DSH_HOME` under
`OUT.attempts/run.*` (or `--trace-dir DIR`). Only an explicit infrastructure allowlist remains enabled. Model tools,
ambient instruction/skill loaders, settings/credential stores, auxiliary title
generation, telemetry and unknown profile rows are disabled. Only the dispatch
receives the selected credential alongside the isolated environment. Embed all
inputs in the prompt. Registry builds also disable working-directory context and
require the recorded system and user messages to match the explicit inputs.
Use literal system text without DSH template variables. Earlier clients may
record a runtime snapshot of the empty directory.
Workspace tools, file-writing tasks, custom plugins and automatic continuation
are outside this runner's interface. Tool isolation is not an OS sandbox.

Retained evidence includes stdout/stderr, a plaintext uncompressed session log,
the exact dispatch configuration, input hashes, runtime identity, requested route,
effective request configuration, response metadata and a terminal receipt. These
files contain prompts and model reasoning; keep them in an authorized private
location outside the source repository. Receipts never include credential values.

Exit 0 requires all of: a successful child exit, exactly one fresh root-session v4 log (`session.v4.jsonl`) with contiguous events
and the isolated working directory, exactly one request with the selected route
and no exposed tools, one normal completed turn, current provider replay metadata
and a matching normal stream finish, one nonblank committed final assistant message,
and stdout equal to that entire final text. Failed attempts or retry records are
refused. Runtime bytes are rechecked and the deadline is checked again before
atomic output publication. On registry builds the log must show one step and
matching request context. A reported `responseModel` must equal the selected
model. The receipt includes the request count, tool exposure and usage when
available. Missing usage or zero reported output tokens on a nonempty response
produce `null` usage. The session log preserves the raw counters. The raw log retains streaming
chunks and `--out` contains the complete final text.
The receipt's configured route/response ID are transport observations, not an
independent attestation of upstream model weights. Completed execution does not
establish the substantive correctness of a review or calculation.

Failure leaves `--out` absent. Usable stdout stays in the run's `output.partial`,
and raw records remain available even if only reasoning was produced. Timeout or
cancellation terminates the locally created process group; remote provider
cancellation is not attested. Exit 1 denotes failure/preflight refusal; argument
syntax errors use argparse's exit 2. No failure or unavailable review counts as a pass.

## Output limits

`--max-tokens N` explicitly sets the selected model entry's `maxTokens`, which DSH
uses as a request default. Verify the effective value in the receipt. Catalog
capacity metadata alone is not proof of a request budget or actual emitted length.
`--reasoning LEVEL` requires that level in the selected model's explicit
`reasoningEfforts` map and configures the provider default. Do not guess supported
levels or silently lower them. Provider usage may include reasoning tokens.

Client-side caps can be raised within the provider's supported limit; service-side
hard limits cannot be bypassed by this wrapper. A `max-tokens`/length terminal,
transport termination and deadline are distinct failures. Partition large tasks
into independently complete inputs with an explicit coverage list and bounded
call count. Do not call a partial response complete. The installed headless CLI supports `--session-id`, but this runner deliberately
creates one fresh session per bounded task and accepts no resume option. A
continuation needs a separately verified session workflow and the original task's
remaining budget; a session handle does not preserve process-local tool variables.

The runner is independently usable. Adding it to a skill catalog does not register
it as a review-swarm backend or install it into a running host.

Primary API references: [DSH CLI](https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/cli),
[headless driver](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/bundle/headless),
[pi-ai adapter](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/llm-pi-ai/README.md).
The installed version and public profile/session contracts define this wrapper's
executable contract; a source checkout or an upstream page may describe another
version. Hook bridge code in another checkout is not evidence that the installed
profile contains or enables it.
