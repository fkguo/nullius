import { z } from 'zod';
import { SHORT_ID_JSON_PATTERN, type ToolBehaviourHintTable } from '@nullius/shared';

const NonEmptyString = z.string().min(1);
// Handle ids (seed_id, campaign_id, …) are short ids, not UUIDs. The regex emits
// `{ "type": "string", "pattern": SHORT_ID_JSON_PATTERN }` via zodToMcpInputSchema,
// which is what ListTools clients see in the inventory.
const ShortIdString = z.string().regex(new RegExp(SHORT_ID_JSON_PATTERN));
const UriString = z.string().url();
const LooseObject = z.record(z.string(), z.unknown());

const SeedSchema = z.object({
  seed_id: ShortIdString.optional(),
  seed_type: NonEmptyString,
  content: NonEmptyString,
  source_uris: z.array(UriString).optional(),
  tags: z.array(NonEmptyString).optional(),
  metadata: LooseObject.optional(),
}).strict();

const CampaignCharterSchema = z.object({
  campaign_name: NonEmptyString.optional(),
  domain: NonEmptyString,
  scope: z.string().min(10),
  approval_gate_ref: NonEmptyString,
  objectives: z.array(NonEmptyString).optional(),
  constraints: z.array(NonEmptyString).optional(),
  notes: z.string().optional(),
  extensions: LooseObject.optional(),
}).strict();

const SeedPackSchema = z.object({
  seeds: z.array(SeedSchema).min(1),
  created_at: z.string().datetime().optional(),
  extensions: LooseObject.optional(),
}).strict();

// Every dimension optional: declare only what this deployment actually
// meters. An undeclared dimension is absent from budget snapshots and
// rejects topups (mirrors budget_envelope_v1.schema.json).
const BudgetEnvelopeSchema = z.object({
  max_tokens: z.number().int().min(1).optional(),
  max_cost_usd: z.number().min(0).optional(),
  max_wall_clock_s: z.number().min(0).optional(),
  max_nodes: z.number().int().min(1).optional(),
  max_steps: z.number().int().min(1).optional(),
  extensions: LooseObject.optional(),
}).strict();

const BudgetTopupSchema = z.object({
  add_tokens: z.number().int().min(1).optional(),
  add_cost_usd: z.number().positive().optional(),
  add_wall_clock_s: z.number().positive().optional(),
  add_steps: z.number().int().min(1).optional(),
  add_nodes: z.number().int().min(1).optional(),
}).strict().refine(
  value => Object.keys(value).length > 0,
  'At least one topup dimension is required',
);

const AbstractProblemRegistrySchema = z.object({
  entries: z.array(z.object({
    abstract_problem_type: NonEmptyString,
    description: z.string().min(10),
    known_solution_families: z.array(NonEmptyString).min(1),
    prerequisite_checklist: z.array(NonEmptyString),
    reference_uris: z.array(UriString).min(1),
  }).strict()).min(1),
}).strict();

/**
 * Tool risk classification (B-10).
 *
 * - `read` — pure query; no state mutation.
 * - `write` — mutates state but is reversible (e.g. pause is undone by
 *   resume) OR idempotent via `idempotency_key`. Default classification
 *   for stateful tools.
 * - `destructive` — irreversible or high-consequence. Requires the caller
 *   to pass `_confirm: true` in tool args; the request is rejected
 *   otherwise. Per MEMORY Batch 9 rule, only mark `destructive` when
 *   `_confirm` is genuinely needed; downgrade to `write` if the action is
 *   reversible.
 */
export type IdeaToolRiskLevel = 'read' | 'write' | 'destructive';

export interface IdeaToolDef {
  name: string;
  /** Human-readable display name. */
  title?: string;
  description: string;
  schema: z.ZodTypeAny;
  rpcMethod: string;
  riskLevel: IdeaToolRiskLevel;
}

/**
 * Source-of-truth raw spec list. Destructive entries get their `_confirm`
 * field injected by `applyRiskLevelToSchema` below so the Zod parse layer
 * handles both validation (must be `true`) and field acceptance (the
 * surrounding `.strict()` would otherwise reject `_confirm` as unknown).
 */
const RAW_IDEA_TOOLS: IdeaToolDef[] = [
  {
    name: 'idea_campaign_init',
    title: 'Create idea campaign',
    description: 'Create an idea campaign. The entire seed batch must fit budget.max_nodes when specified.',
    schema: z.object({
      charter: CampaignCharterSchema,
      seed_pack: SeedPackSchema,
      budget: BudgetEnvelopeSchema,
      abstract_problem_registry: AbstractProblemRegistrySchema.optional(),
      idempotency_key: NonEmptyString,
    }).strict(),
    rpcMethod: 'campaign.init',
    // New state but idempotent via `idempotency_key`; not destructive.
    riskLevel: 'write',
  },
  {
    name: 'idea_campaign_status',
    title: 'Idea campaign status',
    description: 'Get the current status of an idea campaign.',
    schema: z.object({ campaign_id: ShortIdString }).strict(),
    rpcMethod: 'campaign.status',
    riskLevel: 'read',
  },
  {
    name: 'idea_campaign_topup',
    title: 'Top up campaign budget',
    description: 'Add budget to an existing campaign without creating a new runtime authority path.',
    schema: z.object({
      campaign_id: ShortIdString,
      topup: BudgetTopupSchema,
      idempotency_key: NonEmptyString,
    }).strict(),
    rpcMethod: 'campaign.topup',
    // Adds budget; idempotent and not destructive.
    riskLevel: 'write',
  },
  {
    name: 'idea_campaign_pause',
    title: 'Pause idea campaign',
    description: 'Pause an active or budget-exhausted campaign.',
    schema: z.object({
      campaign_id: ShortIdString,
      idempotency_key: NonEmptyString,
    }).strict(),
    rpcMethod: 'campaign.pause',
    // Reversible by `idea_campaign_resume` → not destructive per the
    // MEMORY Batch-9 downgrade rule.
    riskLevel: 'write',
  },
  {
    name: 'idea_campaign_resume',
    title: 'Resume idea campaign',
    description: 'Resume a paused or early-stopped campaign when budget remains.',
    schema: z.object({
      campaign_id: ShortIdString,
      idempotency_key: NonEmptyString,
    }).strict(),
    rpcMethod: 'campaign.resume',
    riskLevel: 'write',
  },
  {
    name: 'idea_campaign_complete',
    title: 'Complete idea campaign',
    description: 'Mark a campaign complete and close further campaign mutation.',
    schema: z.object({
      campaign_id: ShortIdString,
      idempotency_key: NonEmptyString,
    }).strict(),
    rpcMethod: 'campaign.complete',
    // Irreversible terminal state — the description itself says
    // "close further campaign mutation". Requires explicit `_confirm: true`.
    riskLevel: 'destructive',
  },
];

/**
 * B-10: marker field name that the server strips after Zod parse.
 * Exported for the server / test layer to keep both sides in sync.
 */
export const CONFIRM_FIELD = '_confirm' as const;

/**
 * Inject `_confirm: z.literal(true)` into destructive tool schemas. The
 * surrounding schemas use `.strict()`, so adding `_confirm` via `.extend()`
 * keeps the strict-unknown contract intact while making `_confirm` an
 * explicit required field of the validated input.
 *
 * Two effects:
 *   - Validation: `_confirm` must be present and `=== true`, otherwise the
 *     Zod parse rejects with a structured error.
 *   - Inventory: the JSON schema exposed via `ListTools` includes
 *     `_confirm` in `required`, so clients see the gate without needing
 *     out-of-band documentation.
 *
 * The server strips `_confirm` from the parsed params before forwarding to
 * `rpc.call(...)` (see `server.ts`), so the idea-engine backend does not
 * observe the confirmation field.
 */
function applyRiskLevelToSchema(spec: IdeaToolDef): IdeaToolDef {
  if (spec.riskLevel !== 'destructive') return spec;
  if (!(spec.schema instanceof z.ZodObject)) {
    // All current spec schemas are `z.object(...).strict()`. If a future
    // schema is not a ZodObject (e.g. a discriminated union), the author
    // must thread `_confirm` through that schema explicitly.
    throw new Error(
      `applyRiskLevelToSchema: destructive tool "${spec.name}" must use a top-level z.object(...) schema`,
    );
  }
  const augmented = (spec.schema as z.ZodObject<Record<string, z.ZodTypeAny>>)
    .extend({
      [CONFIRM_FIELD]: z.literal(true, {
        message: `${spec.name} is a destructive operation; pass _confirm: true to execute.`,
      }),
    })
    .strict();
  return { ...spec, schema: augmented };
}

export const IDEA_TOOLS: IdeaToolDef[] = RAW_IDEA_TOOLS.map(applyRiskLevelToSchema);

const IDEMPOTENCY_KEY_REASON =
  'Writes the local idea store; a repeat with the same idempotency_key and arguments returns the stored result.';

/**
 * Behaviour hints behind the listed MCP annotations, alongside each tool's
 * riskLevel (rules in @nullius/shared tool-annotations.ts). The engine runs
 * in-process on the local store, so no tool reaches the network.
 */
export const IDEA_TOOL_HINTS: ToolBehaviourHintTable = {
  idea_campaign_init: { idempotent: true, openWorld: false, reason: IDEMPOTENCY_KEY_REASON },
  idea_campaign_status: { openWorld: false, reason: 'Reads the campaign from the local idea store.' },
  // topup/pause/resume rewrite the campaign's budget and status in place
  // (topup can also resume an exhausted campaign); riskLevel stays 'write'
  // so no _confirm gate is added.
  idea_campaign_topup: { destructive: true, idempotent: true, openWorld: false, reason: `Updates budget and status in place. ${IDEMPOTENCY_KEY_REASON}` },
  idea_campaign_pause: { destructive: true, idempotent: true, openWorld: false, reason: `Updates status in place. ${IDEMPOTENCY_KEY_REASON}` },
  idea_campaign_resume: { destructive: true, idempotent: true, openWorld: false, reason: `Updates status in place. ${IDEMPOTENCY_KEY_REASON}` },
  idea_campaign_complete: {
    idempotent: true,
    openWorld: false,
    reason: 'Sets the terminal completed state in the local idea store; a repeat with the same idempotency_key and arguments returns the stored result.',
  },
};
