import { z } from 'zod';
import { PaperSchema, PaperSummarySchema } from './paper.js';

// ─────────────────────────────────────────────────────────────────────────────
// Citation Network Params
// ─────────────────────────────────────────────────────────────────────────────

export const CitationNetworkParamsSchema = z.object({
  recid: z.string().min(1),
  depth: z.number().int().nonnegative().optional().default(2),
  direction: z.enum(['refs', 'citations', 'both']).optional().default('both'),
  limit_per_layer: z.number().int().min(1).optional().default(20),
  max_api_calls: z.number().int().min(1).optional().default(10),
});

export type CitationNetworkParams = z.infer<typeof CitationNetworkParamsSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Network Node Schema
// ─────────────────────────────────────────────────────────────────────────────

export const NetworkNodeSchema = z.object({
  recid: z.string(),
  title: z.string(),
  authors: z.array(z.string()),
  year: z.number().optional(),
  citation_count: z.number().optional(),
  depth: z.number().int().nonnegative(),
  pagerank: z.number().nonnegative(),
});

export type NetworkNode = z.infer<typeof NetworkNodeSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Edge Schema
// ─────────────────────────────────────────────────────────────────────────────

const CitationDirectionSchema = z.enum(['refs', 'citations']);

export const EdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
  type: z.enum(['cites', 'cited_by']),
  discovered_via: z.array(CitationDirectionSchema).min(1),
});

export type Edge = z.infer<typeof EdgeSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Citation Network Result Schema
// ─────────────────────────────────────────────────────────────────────────────

const count = z.number().int().nonnegative();
const unavailable = z.object({ status: z.literal('unavailable'), error: z.string() });
const notRequested = z.object({
  status: z.literal('not_requested'),
  reason: z.enum(['budget_exhausted', 'layer_limit', 'depth_limit', 'no_candidates']),
});
const returned = z.object({ status: z.literal('returned') });

export const CitationNetworkSchema = z.object({
  // Preserve provider-specific evidence such as the acquisition record and
  // additional identifiers alongside the checked paper fields.
  center: PaperSchema.passthrough(),
  nodes: z.array(NetworkNodeSchema),
  edges: z.array(EdgeSchema),
  key_papers: z.array(PaperSummarySchema.passthrough()),
  lookups: z.array(z.object({
    recid: z.string(), direction: CitationDirectionSchema,
  }).and(z.discriminatedUnion('status', [
    unavailable, notRequested,
    returned.extend({ returned_count: count, unresolved_count: count, truncated_by_limit: z.boolean() }),
  ]))),
  key_paper_lookup: z.object({ missing_recids: z.array(z.string()) })
    .and(z.discriminatedUnion('status', [unavailable, notRequested, returned])),
  api_calls_used: count,
  api_calls_skipped: count,
  cache_hits: count,
});

export type CitationNetwork = z.infer<typeof CitationNetworkSchema>;
