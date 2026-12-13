import { TOOL_SPECS as ZOTERO_MCP_TOOL_SPECS } from '@nullius/zotero-mcp/tooling';
import {
  invalidParams,
} from '@nullius/shared';
import { hepImportFromZotero } from '../../core/zotero/tools.js';
import { HEP_IMPORT_FROM_ZOTERO } from '../../tool-names.js';
import { getHepToolRiskLevel } from '../../tool-risk.js';
import type { ToolSpec } from './types.js';
import { HepImportFromZoteroToolSchema } from './projectSchemas.js';

function isZoteroIntegrationEnabled(): boolean {
  const raw = process.env.HEP_ENABLE_ZOTERO;
  if (raw === undefined) return true;
  const v = raw.trim().toLowerCase();
  if (v === '') return true;
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  throw invalidParams('Invalid HEP_ENABLE_ZOTERO (expected 0/1/true/false/yes/no/on/off)', {
    raw,
    normalized: v,
  });
}

const ZOTERO_INTEGRATION_ENABLED = isZoteroIntegrationEnabled();

const RAW_ZOTERO_TOOL_SPECS: Omit<ToolSpec, 'riskLevel'>[] = ZOTERO_INTEGRATION_ENABLED
  ? [
      {
        name: HEP_IMPORT_FROM_ZOTERO,
    title: 'Map Zotero items to INSPIRE',
        tier: 'core',
        exposure: 'standard',
        description:
          'Map Zotero items to INSPIRE recids (Zotero item → identifiers → INSPIRE recid), writing `zotero_map_v1.json` + the requests/responses of its INSPIRE lookups into output_dir inside project_root. Requires Zotero Local API; checks DOI or arXiv against INSPIRE (network), including when the item also supplies a record number. A missing secondary arXiv match is marked unverified.',
        zodSchema: HepImportFromZoteroToolSchema,
        handler: async (params, ctx) => {
          const raw = ctx.rawArgs ?? {};
          const concurrencyProvided = Object.prototype.hasOwnProperty.call(raw, 'concurrency');
          const result = await hepImportFromZotero({
            output_dir: params.output_dir,
            collection_key: params.collection_key,
            item_keys: params.item_keys,
            limit: params.limit,
            start: params.start,
            concurrency: params.concurrency,
            budget_hints: { concurrency_provided: concurrencyProvided },
          });
          return result;
        },
      },
      ...ZOTERO_MCP_TOOL_SPECS.map(
        (spec): Omit<ToolSpec, 'riskLevel'> => ({
          name: spec.name,
          title: spec.title,
          tier: 'consolidated',
          exposure: spec.exposure,
          description: (() => {
            const d = String(spec.description ?? '').trim();
            if (!d) return d;
            const needsLocal = !/\blocal-only\b/i.test(d);
            if (!needsLocal || spec.name === 'zotero_add') return d;
            const base = d.replace(/\.\s*$/, '');
            return `${base} (local-only).`;
          })(),
          zodSchema: spec.zodSchema,
          handler: spec.handler as unknown as ToolSpec['handler'],
        })
      ),
    ]
  : [];

export const ZOTERO_TOOL_SPECS: ToolSpec[] = RAW_ZOTERO_TOOL_SPECS.map(spec => ({
  ...spec,
  riskLevel: getHepToolRiskLevel(spec.name),
}));
